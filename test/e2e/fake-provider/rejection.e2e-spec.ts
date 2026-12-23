import { beforeAll, describe, expect, it } from 'vitest';
import { api, claimNow, pollUntil, user, waitForApi } from '../support/e2e.js';

/** Proveedor falso publicado en el host por el perfil fake-provider. */
const FAKE_URL = (
  process.env.E2E_FAKE_PROVIDER_URL ?? 'http://localhost:9100'
).replace(/\/+$/, '');

async function callsReceived(claimId: string): Promise<number> {
  const res = await fetch(`${FAKE_URL}/__calls/${claimId}`);
  return ((await res.json()) as { calls: number }).calls;
}

/**
 * FT-03 con el proveedor falso (rechazo determinista por user_id "reject…"). Requiere el
 * sistema levantado con PROVIDER_URL=http://fake-provider:9000 y --profile fake-provider
 * (ver docker-compose.test.yml). Se corre con `npm run test:e2e:fake`.
 */
describe('Rechazo, cuarentena y reasignación (E2E, proveedor falso)', () => {
  beforeAll(async () => {
    await waitForApi();
    const health = await fetch(`${FAKE_URL}/health`).catch(() => undefined);
    expect(
      health?.status,
      `El proveedor falso no responde en ${FAKE_URL}: levanta el perfil fake-provider`,
    ).toBe(200);
  });

  it('FT-03: el rechazo deja el cupo en cuarentena y al terminar pasa a u2 sin volver a reclamar', async () => {
    const promotionId = await api.createPromotion(1);
    const u1 = await claimNow(
      promotionId,
      `reject-${user('ft03', 1)}`,
      'PENDING',
    );
    const u2 = await claimNow(promotionId, user('ft03', 2), 'WAITLISTED');

    await pollUntil('que el proveedor rechace a u1', async () =>
      (await api.getClaim(u1)).status === 'FAILED' ? true : undefined,
    );
    const rejectedAt = Date.now();
    // El worker habló con el proveedor falso, no con el sandbox.
    expect(await callsReceived(u1)).toBeGreaterThanOrEqual(1);

    // Reporte durante la cuarentena: 1 cupo en cuarentena y u2 todavía esperando.
    expect(await api.report(promotionId)).toEqual({
      promotion_id: promotionId,
      total_slots: 1,
      confirmed: 0,
      pending: 0,
      waitlisted: 1,
      failed: 1,
      quarantined_slots: 1,
      awaiting_approval_slots: 0,
    });

    // Al terminar la cuarentena (6 s), u2 recibe el cupo sin volver a reclamar.
    const reassigned = await pollUntil(
      'que u2 salga de la espera',
      async () => {
        const claim = await api.getClaim(u2);
        return claim.status === 'WAITLISTED' ? undefined : claim;
      },
    );
    // PENDING, o ya CONFIRMED si el proveedor falso respondió antes del sondeo.
    expect(['PENDING', 'CONFIRMED']).toContain(reassigned.status);
    // La cuarentena se respetó: no se reasignó antes de tiempo (margen de 1 s).
    expect(Date.now() - rejectedAt).toBeGreaterThanOrEqual(5_000);

    await pollUntil('que u2 quede CONFIRMED', async () =>
      (await api.getClaim(u2)).status === 'CONFIRMED' ? true : undefined,
    );
    expect(await callsReceived(u2)).toBeGreaterThanOrEqual(1);
    expect(await api.report(promotionId)).toMatchObject({
      confirmed: 1,
      failed: 1,
      waitlisted: 0,
      quarantined_slots: 0,
    });
  });
});
