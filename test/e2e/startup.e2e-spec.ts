import { describe, expect, it } from 'vitest';
import { api, compose, waitForApi } from './support/e2e.js';

interface ComposeService {
  Service: string;
  State: string;
  Health?: string;
}

/** `docker compose ps --format json` da un objeto por línea (o un arreglo, según la versión). */
function services(): ComposeService[] {
  const out = compose('ps', '--format', 'json').trim();
  if (out.startsWith('[')) return JSON.parse(out) as ComposeService[];
  return out
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as ComposeService);
}

/**
 * FT-07, parte automatizable: el sistema levantado con compose responde sin configuración
 * extra. Los pasos de clonar en una carpeta limpia y cargar la imagen del proveedor se
 * hacen a mano antes de la entrega (ver pruebas.md).
 */
describe('Arranque (E2E)', () => {
  it('FT-07: todos los servicios arriba, health checks en 200 y Swagger publicado', async () => {
    await waitForApi();

    const byName = new Map(services().map((s) => [s.Service, s]));
    for (const name of ['postgres', 'api', 'worker', 'provider']) {
      expect(byName.get(name)?.State, `servicio ${name}`).toBe('running');
    }
    expect(byName.get('postgres')?.Health).toBe('healthy');
    expect(byName.get('api')?.Health).toBe('healthy');

    const live = await api.get('/health/live');
    expect(live).toMatchObject({ status: 200, body: { status: 'ok' } });
    const ready = await api.get('/health/ready');
    expect(ready).toMatchObject({
      status: 200,
      body: { status: 'ok', database: 'up' },
    });

    const docs = await api.get('/docs');
    expect(docs.status).toBe(200);
    expect(String(docs.body)).toMatch(/swagger/i);
    const openapi = await api.get('/docs/openapi.json');
    expect(openapi.status).toBe(200);
    expect((openapi.body as { openapi: string }).openapi).toMatch(/^3\./);
  });
});
