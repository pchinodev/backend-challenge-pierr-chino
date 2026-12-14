import { beforeAll, describe, expect, it } from 'vitest';
import {
  api,
  claimNow,
  FINAL,
  pollUntil,
  sleep,
  user,
  waitAllFinal,
  waitForApi,
} from './support/e2e.js';

/**
 * Flujos de punta a punta contra el sistema levantado con docker-compose.test.yml y el
 * sandbox real del proveedor. Solo se usa la API pública. El sandbox confirma o
 * rechaza al azar, así que los casos aceptan ambos estados finales donde corresponde.
 */
describe('Flujos de punta a punta (E2E)', () => {
  beforeAll(async () => {
    await waitForApi();
  });

  it('FT-01: flujo feliz: respuestas inmediatas en PENDING y cada reclamo llega a estado final', async () => {
    const promotionId = await api.createPromotion(3);
    const ids: string[] = [];
    for (const n of [1, 2, 3]) {
      ids.push(await claimNow(promotionId, user('ft01', n), 'PENDING'));
    }

    // Cada sondeo revisa además que nunca haya más de 3 cupos ocupados.
    const finals = await waitAllFinal(promotionId, ids);

    for (const claim of finals) expect(FINAL).toContain(claim.status);
    const report = await api.report(promotionId);
    expect(report).toMatchObject({
      total_slots: 3,
      pending: 0,
      waitlisted: 0,
      confirmed: finals.filter((c) => c.status === 'CONFIRMED').length,
      failed: finals.filter((c) => c.status === 'FAILED').length,
    });
  });

  it('FT-02: con un solo cupo, u1 queda PENDING y u2 WAITLISTED', async () => {
    const promotionId = await api.createPromotion(1);

    const u1 = await claimNow(promotionId, user('ft02', 1), 'PENDING');
    const u2 = await claimNow(promotionId, user('ft02', 2), 'WAITLISTED');

    expect(await api.getClaim(u1)).toMatchObject({ claim_id: u1 });
    // u2 espera mientras u1 retiene el cupo (puede salir de la espera solo si u1 es
    // rechazado y pasa la cuarentena de 6 s; aquí se consulta enseguida).
    expect(await api.getClaim(u2)).toEqual({
      claim_id: u2,
      status: 'WAITLISTED',
    });
    const report = await api.report(promotionId);
    expect(report.waitlisted).toBe(1);
    expect(report.confirmed + report.pending).toBe(1);
  });

  it('FT-04: al vencer, el que esperaba pasa a FAILED, u1 sigue hasta estado final y u3 recibe 409', async () => {
    // Vigencia de 5 s y no de 20 s: así nada puede reasignarse antes del vencimiento.
    // Un rechazo tarda al menos 2 s y la cuarentena dura 6 s, de modo que el cupo de
    // u1 nunca sale de cuarentena con la promoción vigente y u2 siempre termina FAILED,
    // sea cual sea la respuesta del sandbox. Con 20 s el resultado dependería del azar.
    const endsAt = Date.now() + 5_000;
    const promotionId = await api.createPromotion(1, 5_000);
    const u1 = await claimNow(promotionId, user('ft04', 1), 'PENDING');
    const u2 = await claimNow(promotionId, user('ft04', 2), 'WAITLISTED');

    // u3 reclama una sola vez, ya vencida la promoción: 409 sin crear el reclamo.
    // (Reclamar antes del vencimiento lo dejaría en espera y luego FAILED por el barrido.)
    await sleep(Math.max(0, endsAt - Date.now()) + 1_000);
    const late = await api.claim(promotionId, user('ft04', 3));
    expect(late.status).toBe(409);
    expect(late.body).toMatchObject({
      message: 'La promoción no está vigente',
    });

    // El barrido del scheduler pasa a u2 a FAILED.
    await pollUntil('que u2 pase a FAILED', async () =>
      (await api.getClaim(u2)).status === 'FAILED' ? true : undefined,
    );
    // u1 no se toca por el vencimiento: sigue hasta su estado final.
    const [final] = await waitAllFinal(promotionId, [u1]);
    expect(FINAL).toContain(final?.status);

    const report = await api.report(promotionId);
    expect(report).toMatchObject({ waitlisted: 0, pending: 0 });
    // Ni u3 ni nadie más: solo los dos reclamos de antes del vencimiento.
    expect(report.confirmed + report.failed).toBe(2);
  });
});
