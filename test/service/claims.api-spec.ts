import type { INestApplication } from '@nestjs/common';
import type { OpenAPIObject } from '@nestjs/swagger';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../../src/app.module.js';
import { configureApp } from '../../src/app.setup.js';
import { loadConfig } from '../../src/config/config.js';
import { runMigrations } from '../../src/database/migrator.js';
import { buildOpenApiDocument } from '../../src/swagger.js';
import { expectToMatchOpenApi } from '../support/openapi.js';
import { startPostgres } from '../support/postgres.js';

const PATH = '/promotions/{id}/claims';
const HOUR = 3_600_000;
const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();

interface ClaimBody {
  claim_id: string;
  status: string;
}

describe('POST /promotions/{id}/claims (servicio)', () => {
  let db: Awaited<ReturnType<typeof startPostgres>>;
  let app: INestApplication;
  let doc: OpenAPIObject;

  beforeAll(async () => {
    db = await startPostgres();
    await runMigrations(db.pool);
    const config = loadConfig({
      DATABASE_URL: db.container.getConnectionUri(),
      LOG_LEVEL: 'silent',
    });
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule.forRoot(config)],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    configureApp(app);
    await app.init();
    doc = buildOpenApiDocument(app);
  });

  afterAll(async () => {
    await app?.close();
    await db?.stop();
  });

  const http = () => request(app.getHttpServer() as App);

  /** Crea una promoción vigente por la API y devuelve su id. */
  async function createPromotion(totalSlots: number): Promise<string> {
    const res = await http()
      .post('/promotions')
      .send({
        name: 'ST reclamos',
        total_slots: totalSlots,
        starts_at: iso(-HOUR),
        ends_at: iso(HOUR),
      });
    expect(res.status).toBe(201);
    return (res.body as { id: string }).id;
  }

  const claim = (promotionId: string, body: unknown) =>
    http()
      .post(`/promotions/${promotionId}/claims`)
      .send(body as object);

  const countClaims = async () => {
    const { rows } = await db.pool.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM claims',
    );
    return rows[0]?.count;
  };

  it('ST-03: el reclamo responde 202 PENDING en menos de 1 s, sin esperar al proveedor', async () => {
    // La API no llama al proveedor: lo hace el worker a partir del outbox.
    // Por eso la demora del proveedor (hasta 8 s) no afecta este tiempo.
    const promotionId = await createPromotion(5);

    const started = performance.now();
    const res = await claim(promotionId, { user_id: 'st03' });
    const elapsed = performance.now() - started;

    expect(res.status).toBe(202);
    expectToMatchOpenApi(doc, PATH, 'post', 202, res.body);
    expect(res.body).toMatchObject({ status: 'PENDING' });
    expect((res.body as ClaimBody).claim_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.headers['x-request-id']).toBeTruthy();
    expect(elapsed).toBeLessThan(1000);
  });

  it('ST-04: sin cupos, un usuario nuevo recibe 202 WAITLISTED', async () => {
    const promotionId = await createPromotion(1);
    expect((await claim(promotionId, { user_id: 'st04-a' })).status).toBe(202);

    const res = await claim(promotionId, { user_id: 'st04-b' });

    expect(res.status).toBe(202);
    expectToMatchOpenApi(doc, PATH, 'post', 202, res.body);
    expect(res.body).toMatchObject({ status: 'WAITLISTED' });
  });

  it('ST-05: reclamar dos veces responde 200 con el mismo id', async () => {
    const promotionId = await createPromotion(2);
    const first = await claim(promotionId, { user_id: 'st05' });

    const second = await claim(promotionId, { user_id: 'st05' });

    expect(first.status).toBe(202);
    expect(second.status).toBe(200);
    expectToMatchOpenApi(doc, PATH, 'post', 200, second.body);
    expect(second.body).toEqual(first.body);
  });

  it('ST-05: si el reclamo está FAILED responde 409 con su estado', async () => {
    const promotionId = await createPromotion(2);
    const first = await claim(promotionId, { user_id: 'st05-failed' });
    const claimId = (first.body as ClaimBody).claim_id;
    await db.pool.query(
      `UPDATE slots SET status = 'QUARANTINE', claim_id = NULL,
                        quarantine_until = now() + interval '5 minutes'
        WHERE claim_id = $1`,
      [claimId],
    );
    await db.pool.query(`UPDATE claims SET status = 'FAILED' WHERE id = $1`, [
      claimId,
    ]);

    const res = await claim(promotionId, { user_id: 'st05-failed' });

    expect(res.status).toBe(409);
    expectToMatchOpenApi(doc, PATH, 'post', 409, res.body);
    expect(res.body).toEqual({ claim_id: claimId, status: 'FAILED' });
  });

  it('ST-06: una promoción inexistente responde 404 sin crear reclamos', async () => {
    const before = await countClaims();

    const res = await claim('00000000-0000-4000-8000-000000000000', {
      user_id: 'st06',
    });

    expect(res.status).toBe(404);
    expectToMatchOpenApi(doc, PATH, 'post', 404, res.body);
    expect(res.body).toMatchObject({ message: 'Promoción no encontrada' });
    expect(await countClaims()).toBe(before);
  });

  it('ST-06: un id que no es UUID responde 404', async () => {
    const res = await claim('no-es-un-uuid', { user_id: 'st06' });

    expect(res.status).toBe(404);
    expectToMatchOpenApi(doc, PATH, 'post', 404, res.body);
  });

  it('ST-06: una promoción vencida responde 409 sin crear reclamos', async () => {
    const promotionId = await createPromotion(2);
    await db.pool.query(
      `UPDATE promotions SET starts_at = now() - interval '2 hours',
                             ends_at   = now() - interval '1 hour'
        WHERE id = $1`,
      [promotionId],
    );
    const before = await countClaims();

    const res = await claim(promotionId, { user_id: 'st06-vencida' });

    expect(res.status).toBe(409);
    expectToMatchOpenApi(doc, PATH, 'post', 409, res.body);
    expect(res.body).toMatchObject({ message: 'La promoción no está vigente' });
    expect(await countClaims()).toBe(before);
  });

  it.each([
    ['sin user_id', {}, 'user_id'],
    ['user_id en blanco', { user_id: '   ' }, 'user_id'],
    ['user_id que no es texto', { user_id: 42 }, 'user_id'],
    ['campo extra', { user_id: 'x', extra: 1 }, 'extra'],
  ])('%s responde 400 señalando el campo', async (_caso, body, campo) => {
    const promotionId = await createPromotion(1);

    const res = await claim(promotionId, body);

    expect(res.status).toBe(400);
    expectToMatchOpenApi(doc, PATH, 'post', 400, res.body);
    expect(
      (res.body as { errors: { field: string }[] }).errors.map((e) => e.field),
    ).toContain(campo);
  });

  const getClaim = (claimId: string) => http().get(`/claims/${claimId}`);

  it('ST-07: consultar un reclamo existente responde 200 con su estado actual', async () => {
    const promotionId = await createPromotion(1);
    const pending = (await claim(promotionId, { user_id: 'st07-a' }))
      .body as ClaimBody;
    const waitlisted = (await claim(promotionId, { user_id: 'st07-b' }))
      .body as ClaimBody;

    for (const expected of [pending, waitlisted]) {
      const res = await getClaim(expected.claim_id);
      expect(res.status).toBe(200);
      expectToMatchOpenApi(doc, '/claims/{id}', 'get', 200, res.body);
      expect(res.body).toEqual(expected);
    }

    // Refleja los cambios posteriores del worker.
    await db.pool.query(
      `UPDATE claims SET status = 'CONFIRMED' WHERE id = $1`,
      [pending.claim_id],
    );
    await db.pool.query(
      `UPDATE slots SET status = 'CONFIRMED' WHERE claim_id = $1`,
      [pending.claim_id],
    );
    const res = await getClaim(pending.claim_id);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      claim_id: pending.claim_id,
      status: 'CONFIRMED',
    });
  });

  it('ST-07: un reclamo inexistente responde 404', async () => {
    const res = await getClaim('00000000-0000-4000-8000-000000000000');

    expect(res.status).toBe(404);
    expectToMatchOpenApi(doc, '/claims/{id}', 'get', 404, res.body);
    expect(res.body).toEqual({
      statusCode: 404,
      error: 'Not Found',
      message: 'Reclamo no encontrado',
    });
  });

  it('ST-07: un id que no es UUID responde 404', async () => {
    const res = await getClaim('no-es-un-uuid');

    expect(res.status).toBe(404);
    expectToMatchOpenApi(doc, '/claims/{id}', 'get', 404, res.body);
    expect(res.body).toMatchObject({ message: 'Reclamo no encontrado' });
  });

  const approve = (claimId: string) =>
    http().post(`/claims/${claimId}/approve`).send();

  it('ST-15: aprobar un reclamo cuyo cupo está en NEEDS_APPROVAL responde 200 CONFIRMED', async () => {
    const promotionId = await createPromotion(1);
    const { claim_id } = (await claim(promotionId, { user_id: 'st15-a' }))
      .body as ClaimBody;
    // Como lo deja el worker cuando el proveedor no responde.
    await db.pool.query(
      `UPDATE slots SET status = 'NEEDS_APPROVAL' WHERE claim_id = $1`,
      [claim_id],
    );

    const res = await approve(claim_id);

    expect(res.status).toBe(200);
    expectToMatchOpenApi(doc, '/claims/{id}/approve', 'post', 200, res.body);
    expect(res.body).toEqual({ claim_id, status: 'CONFIRMED' });
    expect((await getClaim(claim_id)).body).toEqual({
      claim_id,
      status: 'CONFIRMED',
    });

    // Repetir la aprobación: ya no espera aprobación.
    const again = await approve(claim_id);
    expect(again.status).toBe(409);
    expectToMatchOpenApi(doc, '/claims/{id}/approve', 'post', 409, again.body);
  });

  it('ST-15: un reclamo que no espera aprobación responde 409; uno inexistente o un id inválido, 404', async () => {
    const promotionId = await createPromotion(1);
    const { claim_id } = (await claim(promotionId, { user_id: 'st15-b' }))
      .body as ClaimBody;

    const pending = await approve(claim_id);
    expect(pending.status).toBe(409);
    expect(pending.body).toEqual({
      statusCode: 409,
      error: 'Conflict',
      message: 'El reclamo no está a la espera de aprobación manual',
    });
    expect((await getClaim(claim_id)).body).toMatchObject({
      status: 'PENDING',
    });

    for (const id of [
      '00000000-0000-4000-8000-000000000000',
      'no-es-un-uuid',
    ]) {
      const res = await approve(id);
      expect(res.status).toBe(404);
      expectToMatchOpenApi(doc, '/claims/{id}/approve', 'post', 404, res.body);
      expect(res.body).toMatchObject({ message: 'Reclamo no encontrado' });
    }
  });
});
