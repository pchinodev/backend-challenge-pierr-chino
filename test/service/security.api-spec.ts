import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../../src/app.module.js';
import { configureApp } from '../../src/app.setup.js';
import { loadConfig } from '../../src/config/config.js';
import { runMigrations } from '../../src/database/migrator.js';
import { startPostgres } from '../support/postgres.js';

const HOUR = 3_600_000;
const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();

/** Un error nunca expone detalles internos: ni stack, ni SQL, ni credenciales. */
function expectNoLeak(body: unknown): void {
  const text = JSON.stringify(body);
  expect(text).not.toMatch(/\bat \S+\.(ts|js):\d+/); // stack trace
  expect(text).not.toMatch(/stack/i);
  expect(text).not.toMatch(/postgres|password|cupos:cupos|SELECT |INSERT /i);
}

describe('Seguridad básica (servicio)', () => {
  let db: Awaited<ReturnType<typeof startPostgres>>;
  let app: INestApplication;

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
  });

  afterAll(async () => {
    await app?.close();
    await db?.stop();
  });

  const http = () => request(app.getHttpServer() as App);

  async function createPromotion(): Promise<string> {
    const res = await http()
      .post('/promotions')
      .send({
        name: 'ST seguridad',
        total_slots: 2,
        starts_at: iso(-HOUR),
        ends_at: iso(HOUR),
      });
    expect(res.status).toBe(201);
    return (res.body as { id: string }).id;
  }

  it('ST-13: un user_id con SQL se guarda como texto literal, sin ejecutarse', async () => {
    const promotionId = await createPromotion();
    const malicious = "x'); DROP TABLE claims; --";

    const res = await http()
      .post(`/promotions/${promotionId}/claims`)
      .send({ user_id: malicious });

    expect(res.status).toBe(202);
    const { rows } = await db.pool.query<{ user_id: string }>(
      'SELECT user_id FROM claims WHERE id = $1',
      [(res.body as { claim_id: string }).claim_id],
    );
    expect(rows[0]?.user_id).toBe(malicious);
    // La tabla sigue ahí y el mismo texto vuelve a reconocerse como la misma persona.
    const again = await http()
      .post(`/promotions/${promotionId}/claims`)
      .send({ user_id: malicious });
    expect(again.status).toBe(200);
  });

  it.each([
    ['/claims/', "1' OR '1'='1"],
    ['/promotions/', "1' OR '1'='1/report"],
    ['/claims/', 'a'.repeat(5_000)],
  ])(
    'ST-13: un id con SQL o demasiado largo en la ruta %s responde 404 sin detalles',
    async (prefix, id) => {
      const res = await http().get(`${prefix}${encodeURI(id)}`);
      expect(res.status).toBe(404);
      expectNoLeak(res.body);
    },
  );

  it('ST-13: un JSON malformado responde 400 sin detalles internos', async () => {
    const promotionId = await createPromotion();

    const res = await http()
      .post(`/promotions/${promotionId}/claims`)
      .set('content-type', 'application/json')
      .send('{"user_id": "u1",');

    expect(res.status).toBe(400);
    expectNoLeak(res.body);
  });

  it('ST-13: un cuerpo de más de 100 KB se rechaza con 413 sin detalles internos', async () => {
    const promotionId = await createPromotion();

    const res = await http()
      .post(`/promotions/${promotionId}/claims`)
      .send({ user_id: 'x'.repeat(200_000) });

    expect(res.status).toBe(413);
    expectNoLeak(res.body);
  });

  it('ST-13: un user_id de más de 200 caracteres responde 400 señalando el campo', async () => {
    const promotionId = await createPromotion();

    const res = await http()
      .post(`/promotions/${promotionId}/claims`)
      .send({ user_id: 'x'.repeat(201) });

    expect(res.status).toBe(400);
    expect(
      (res.body as { errors: { field: string }[] }).errors.map((e) => e.field),
    ).toContain('user_id');
  });

  it('ST-13: caracteres especiales y Unicode en user_id se guardan tal cual', async () => {
    const promotionId = await createPromotion();
    const userId = 'José-Ñandú 🎁 <script>alert(1)</script>';

    const res = await http()
      .post(`/promotions/${promotionId}/claims`)
      .send({ user_id: userId });

    expect(res.status).toBe(202);
    const { rows } = await db.pool.query<{ user_id: string }>(
      'SELECT user_id FROM claims WHERE id = $1',
      [(res.body as { claim_id: string }).claim_id],
    );
    expect(rows[0]?.user_id).toBe(userId);
    // La respuesta es JSON: el texto nunca se interpreta como HTML.
    expect(res.headers['content-type']).toMatch(/application\/json/);
  });
});
