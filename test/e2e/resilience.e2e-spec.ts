import { beforeAll, describe, expect, it } from 'vitest';
import {
  api,
  claimNow,
  compose,
  expectWithinSlots,
  pollUntil,
  POLL_TIMEOUT_MS,
  sleep,
  user,
  waitAllFinal,
  waitForApi,
} from './support/e2e.js';

/**
 * Fallas de infraestructura contra el sistema levantado. Los reclamos se observan solo
 * por la API pública; docker compose se usa para provocar la falla.
 * Los casos corren en orden (un archivo a la vez) porque detienen servicios compartidos.
 */
describe('Resiliencia (E2E)', () => {
  beforeAll(async () => {
    await waitForApi();
  });

  it('FT-05: con el proveedor detenido el reclamo sigue PENDING; al volver llega a estado final', async () => {
    const promotionId = await api.createPromotion(1);
    let claimId: string;

    compose('stop', 'provider');
    try {
      // El reclamo se acepta igual y al instante: la API no depende del proveedor.
      claimId = await claimNow(promotionId, user('ft05', 1), 'PENDING');

      // Durante 10 s, cada 500 ms: sigue PENDING (un error técnico nunca da FAILED).
      const until = Date.now() + 10_000;
      while (Date.now() < until) {
        expect((await api.getClaim(claimId)).status).toBe('PENDING');
        await sleep(500);
      }
    } finally {
      compose('start', 'provider');
    }

    const [final] = await waitAllFinal(promotionId, [claimId]);
    expect(['CONFIRMED', 'FAILED']).toContain(final?.status);
  });

  it('FT-06: reiniciar API y worker a mitad del proceso no pierde reclamos ni supera los cupos', async () => {
    // Vigencia corta: al vencer, los que siguen en espera pasan a FAILED y todo llega
    // a estado final dentro del sondeo.
    const promotionId = await api.createPromotion(5, 12_000);
    const ids: string[] = [];
    for (let n = 1; n <= 20; n++) {
      const res = await api.claim(promotionId, user('ft06', n));
      expect(res.status, JSON.stringify(res.body)).toBe(202);
      expect(res.elapsedMs).toBeLessThan(1_000);
      ids.push((res.body as { claim_id: string }).claim_id);
    }
    const before = await api.report(promotionId);
    expect(before).toMatchObject({ pending: 5, waitlisted: 15 });

    // A mitad del proceso: el worker tiene llamadas al proveedor en curso.
    compose('restart', 'api', 'worker');
    await waitForApi();

    const finals = await waitAllFinal(promotionId, ids);

    // Ningún reclamo perdido: los 20 existen y están en estado final.
    expect(finals).toHaveLength(20);
    const report = await api.report(promotionId);
    expectWithinSlots(report);
    expect(report.confirmed).toBeLessThanOrEqual(5);
    expect(report.confirmed + report.failed).toBe(20);
    expect(report.confirmed).toBe(
      finals.filter((c) => c.status === 'CONFIRMED').length,
    );
  });

  it('FT-09: reiniciar el proveedor (pierde sus datos) no impide llegar a estado final', async () => {
    const promotionId = await api.createPromotion(5);
    const ids: string[] = [];
    for (let n = 1; n <= 5; n++) {
      ids.push(await claimNow(promotionId, user('ft09', n), 'PENDING'));
    }

    // A mitad del proceso: llamadas en curso se cortan y el sandbox olvida lo registrado.
    await sleep(1_000);
    compose('restart', 'provider');

    const finals = await waitAllFinal(promotionId, ids);

    expect(finals).toHaveLength(5);
    const report = await api.report(promotionId);
    expectWithinSlots(report);
    expect(report.confirmed + report.failed).toBe(5);
  });

  it('FT-10: con Postgres detenido la API responde 503 en ready y error en reclamos; al volver todo llega a estado final', async () => {
    const promotionId = await api.createPromotion(3);
    const ids: string[] = [];
    for (let n = 1; n <= 3; n++) {
      ids.push(await claimNow(promotionId, user('ft10', n), 'PENDING'));
    }

    compose('stop', 'postgres');
    try {
      // La API sigue viva, pero se declara no lista.
      await pollUntil('que /health/ready responda 503', async () =>
        (await api.get('/health/ready')).status === 503 ? true : undefined,
      );
      expect((await api.get('/health/live')).status).toBe(200);

      // Un reclamo sin base se rechaza con un error del servidor: nunca un 2xx falso.
      const res = await api.claim(promotionId, user('ft10', 'sin-base'));
      expect(res.status).toBeGreaterThanOrEqual(500);
    } finally {
      compose('start', 'postgres');
    }

    await waitForApi();
    // Un mensaje que el worker estaba procesando cuando cayó la base queda reservado
    // hasta que vence su reserva (22 s): el sondeo la espera además de los 30 s.
    const finals = await waitAllFinal(
      promotionId,
      ids,
      22_000 + POLL_TIMEOUT_MS,
    );
    expect(finals).toHaveLength(3);
    const report = await api.report(promotionId);
    expectWithinSlots(report);
    // El reclamo hecho sin base no quedó registrado.
    expect(report.confirmed + report.failed).toBe(3);
  });

  it('FT-11: matar el worker (SIGKILL) con confirmaciones en curso no pierde reclamos', async () => {
    const promotionId = await api.createPromotion(3);
    const ids: string[] = [];
    for (let n = 1; n <= 3; n++) {
      ids.push(await claimNow(promotionId, user('ft11', n), 'PENDING'));
    }

    // El worker ya tomó los mensajes y ganó las concesiones; muere sin apagarse.
    await sleep(1_000);
    compose('kill', 'worker');
    for (const id of ids) {
      expect(['PENDING', 'CONFIRMED', 'FAILED']).toContain(
        (await api.getClaim(id)).status,
      );
    }
    compose('start', 'worker');

    // Los mensajes tomados vuelven a entregarse cuando vence su reserva (2 × timeout
    // del proveedor + 2 s = 22 s) y la concesión ya venció: el sondeo espera esa
    // reserva además de los 30 s habituales.
    const finals = await waitAllFinal(
      promotionId,
      ids,
      22_000 + POLL_TIMEOUT_MS,
    );
    expect(finals).toHaveLength(3);
    const report = await api.report(promotionId);
    expectWithinSlots(report);
    expect(report.confirmed + report.failed).toBe(3);
  });
});
