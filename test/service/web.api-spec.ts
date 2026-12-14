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

describe('Página de reclamo (servicio)', () => {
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

  it('ST-14: GET / sirve la página de reclamo en HTML, que usa solo la API pública', async () => {
    const res = await http().get('/');

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/html/);
    expect(res.text).toContain('<form id="form">');
    expect(res.text).toContain("'/claims/'");
    expect(res.text).toContain("'/claims'");
    // El texto del usuario y de la API se pinta con textContent, nunca como HTML.
    expect(res.text).not.toContain('innerHTML');
  });

  it('ST-14: la página no aparece en el documento OpenAPI', async () => {
    const res = await http().get('/docs/openapi.json');

    expect(res.status).toBe(200);
    expect(Object.keys((res.body as { paths: object }).paths)).not.toContain(
      '/',
    );
  });
});
