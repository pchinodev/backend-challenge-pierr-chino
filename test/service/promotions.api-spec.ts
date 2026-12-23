import type { INestApplication } from '@nestjs/common';
import type { OpenAPIObject } from '@nestjs/swagger';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../../src/app.module.js';
import { configureApp } from '../../src/app.setup.js';
import { loadConfig } from '../../src/config/config.js';
import { ConfirmationRepository } from '../../src/confirmation/confirmation.repository.js';
import { runMigrations } from '../../src/database/migrator.js';
import { buildOpenApiDocument } from '../../src/swagger.js';
import { expectToMatchOpenApi } from '../support/openapi.js';
import { startPostgres } from '../support/postgres.js';

describe('POST /promotions (servicio)', () => {
  let db: Awaited<ReturnType<typeof startPostgres>>;
  let app: INestApplication;
  let doc: OpenAPIObject;

  const valid = {
    name: 'Promo navidad 2026',
    total_slots: 5,
    starts_at: '2026-12-20T00:00:00Z',
    ends_at: '2026-12-26T00:00:00Z',
  };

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

  const post = (body: unknown) =>
    request(app.getHttpServer() as App)
      .post('/promotions')
      .send(body as object);

  /** Campos señalados en un 400. */
  const failedFields = (body: unknown) =>
    (body as { errors: { field: string }[] }).errors.map((e) => e.field);

  it('ST-01: una promoción válida responde 201 conforme al esquema', async () => {
    const res = await post(valid);

    expect(res.status).toBe(201);
    expectToMatchOpenApi(doc, '/promotions', 'post', 201, res.body);
    expect(res.body).toMatchObject({
      name: 'Promo navidad 2026',
      total_slots: 5,
      starts_at: '2026-12-20T00:00:00.000Z',
      ends_at: '2026-12-26T00:00:00.000Z',
    });

    const { rows } = await db.pool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM slots
        WHERE promotion_id = $1 AND status = 'FREE'`,
      [(res.body as { id: string }).id],
    );
    expect(rows[0]?.count).toBe(5);
  });

  it('ST-02: sin total_slots responde 400 señalando total_slots', async () => {
    const sinCupos: Partial<typeof valid> = { ...valid };
    delete sinCupos.total_slots;
    const res = await post(sinCupos);

    expect(res.status).toBe(400);
    expectToMatchOpenApi(doc, '/promotions', 'post', 400, res.body);
    expect(failedFields(res.body)).toEqual(['total_slots']);
  });

  it('ST-02: con fechas invertidas responde 400 señalando ends_at', async () => {
    const res = await post({
      ...valid,
      starts_at: valid.ends_at,
      ends_at: valid.starts_at,
    });

    expect(res.status).toBe(400);
    expectToMatchOpenApi(doc, '/promotions', 'post', 400, res.body);
    expect(failedFields(res.body)).toEqual(['ends_at']);
    expect(JSON.stringify(res.body)).toContain(
      'ends_at debe ser posterior a starts_at',
    );
  });

  it('ST-02: fechas iguales también son inválidas', async () => {
    const res = await post({ ...valid, ends_at: valid.starts_at });
    expect(res.status).toBe(400);
    expect(failedFields(res.body)).toEqual(['ends_at']);
  });

  it.each([
    ['total_slots en 0', { total_slots: 0 }, 'total_slots'],
    ['total_slots sobre 100000', { total_slots: 100_001 }, 'total_slots'],
    ['total_slots decimal', { total_slots: 2.5 }, 'total_slots'],
    ['total_slots como texto', { total_slots: '5' }, 'total_slots'],
    ['name en blanco', { name: '   ' }, 'name'],
    [
      'fecha sin zona horaria',
      { starts_at: '2026-12-20T00:00:00' },
      'starts_at',
    ],
    ['fecha que no es ISO 8601', { ends_at: '26/12/2026' }, 'ends_at'],
    ['campo extra', { owner: 'x' }, 'owner'],
  ])(
    'ST-02: %s responde 400 señalando el campo',
    async (_caso, cambio, campo) => {
      const res = await post({ ...valid, ...cambio });

      expect(res.status).toBe(400);
      expectToMatchOpenApi(doc, '/promotions', 'post', 400, res.body);
      expect(failedFields(res.body)).toContain(campo);
    },
  );

  it('ST-02: un 400 no crea la promoción', async () => {
    const before = await db.pool.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM promotions',
    );
    await post({ ...valid, total_slots: 0 });
    const after = await db.pool.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM promotions',
    );
    expect(after.rows[0]?.count).toBe(before.rows[0]?.count);
  });

  const REPORT = '/promotions/{id}/report';
  const http = () => request(app.getHttpServer() as App);
  const getReport = (promotionId: string) =>
    http().get(`/promotions/${promotionId}/report`);

  /** Promoción vigente creada por la API. */
  async function activePromotion(totalSlots: number): Promise<string> {
    const now = Date.now();
    const res = await post({
      name: 'ST reporte',
      total_slots: totalSlots,
      starts_at: new Date(now - 3_600_000).toISOString(),
      ends_at: new Date(now + 3_600_000).toISOString(),
    });
    expect(res.status).toBe(201);
    return (res.body as { id: string }).id;
  }

  async function claimAs(promotionId: string, userId: string): Promise<string> {
    const res = await http()
      .post(`/promotions/${promotionId}/claims`)
      .send({ user_id: userId });
    expect(res.status).toBe(202);
    return (res.body as { claim_id: string }).claim_id;
  }

  it('ST-08: el reporte responde 200 con los conteos correctos y conforme al esquema', async () => {
    const promotionId = await activePromotion(3);
    const u1 = await claimAs(promotionId, 'st08-u1');
    const u2 = await claimAs(promotionId, 'st08-u2');
    await claimAs(promotionId, 'st08-u3');
    await claimAs(promotionId, 'st08-u4');
    await claimAs(promotionId, 'st08-u5');
    // u1 confirmado y u2 rechazado (su cupo a cuarentena), como lo hace el worker.
    const confirmations = new ConfirmationRepository(db.pool);
    expect(await confirmations.confirm(u1)).toBe(true);
    expect(await confirmations.reject(u2, 10)).toBe(true);

    const res = await getReport(promotionId);

    expect(res.status).toBe(200);
    expectToMatchOpenApi(doc, REPORT, 'get', 200, res.body);
    expect(res.body).toEqual({
      promotion_id: promotionId,
      total_slots: 3,
      confirmed: 1,
      pending: 1,
      waitlisted: 2,
      failed: 1,
      quarantined_slots: 1,
      awaiting_approval_slots: 0,
    });
  });

  it('ST-08: una promoción inexistente responde 404', async () => {
    const res = await getReport('00000000-0000-4000-8000-000000000000');

    expect(res.status).toBe(404);
    expectToMatchOpenApi(doc, REPORT, 'get', 404, res.body);
    expect(res.body).toEqual({
      statusCode: 404,
      error: 'Not Found',
      message: 'Promoción no encontrada',
    });
  });

  it('ST-08: un id que no es UUID responde 404', async () => {
    const res = await getReport('no-es-un-uuid');

    expect(res.status).toBe(404);
    expectToMatchOpenApi(doc, REPORT, 'get', 404, res.body);
  });
});
