import { NotFoundException } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ClaimsService } from '../../src/claims/claims.service.js';
import { WaitlistRepository } from '../../src/claims/waitlist.repository.js';
import { ConfirmationRepository } from '../../src/confirmation/confirmation.repository.js';
import { runMigrations } from '../../src/database/migrator.js';
import { PromotionsService } from '../../src/promotions/promotions.service.js';
import { startPostgres } from '../support/postgres.js';

const HOUR = 3_600_000;
const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();

describe('Reporte de la promoción (integración)', () => {
  let db: Awaited<ReturnType<typeof startPostgres>>;
  let promotions: PromotionsService;
  let claims: ClaimsService;
  let confirmations: ConfirmationRepository;
  let waitlist: WaitlistRepository;

  beforeAll(async () => {
    db = await startPostgres();
    await runMigrations(db.pool);
    promotions = new PromotionsService(db.pool);
    claims = new ClaimsService(db.pool);
    confirmations = new ConfirmationRepository(db.pool);
    waitlist = new WaitlistRepository(db.pool);
  });

  afterAll(async () => {
    await db?.stop();
  });

  async function promotion(totalSlots: number): Promise<string> {
    const created = await promotions.create({
      name: 'IT reporte',
      total_slots: totalSlots,
      starts_at: iso(-HOUR),
      ends_at: iso(HOUR),
    });
    return created.id;
  }

  async function claimAll(promotionId: string, users: string[]) {
    const ids: Record<string, string> = {};
    for (const user of users) {
      ids[user] = (await claims.claim(promotionId, user)).claim.claim_id;
    }
    return ids;
  }

  it('IT-16: conteos exactos por estado, con un reasignado en pendientes y 2 cupos en cuarentena', async () => {
    const promotionId = await promotion(5);
    // u1..u5 toman los 5 cupos; u6, u7 y u8 quedan en espera.
    const ids = await claimAll(promotionId, [
      'u1',
      'u2',
      'u3',
      'u4',
      'u5',
      'u6',
      'u7',
      'u8',
    ]);
    const id = (user: string) => ids[user] as string;

    // Las transiciones se aplican con el mismo código que el worker y el scheduler.
    expect(await confirmations.confirm(id('u1'))).toBe(true);
    for (const user of ['u2', 'u3', 'u4']) {
      expect(await confirmations.reject(id(user), 10)).toBe(true);
    }
    // Termina la cuarentena de uno de los 3 cupos: pasa a u6, primero en espera.
    const { rows } = await db.pool.query<{ id: string }>(
      `UPDATE slots SET quarantine_until = now() - interval '1 second'
        WHERE id = (SELECT id FROM slots
                     WHERE promotion_id = $1 AND status = 'QUARANTINE'
                     ORDER BY id LIMIT 1)
        RETURNING id`,
      [promotionId],
    );
    await expect(
      waitlist.releaseQuarantinedSlot(rows[0]?.id as string, promotionId),
    ).resolves.toEqual({ kind: 'REASSIGNED', claimId: id('u6') });

    // Otra promoción con reclamos propios no se mezcla en el reporte.
    const other = await promotion(1);
    await claimAll(other, ['u1', 'u2']);

    await expect(promotions.report(promotionId)).resolves.toEqual({
      promotion_id: promotionId,
      total_slots: 5,
      confirmed: 1, // u1
      pending: 2, // u5 y u6 (reasignado tras la cuarentena)
      waitlisted: 2, // u7 y u8
      failed: 3, // u2, u3 y u4
      quarantined_slots: 2,
      awaiting_approval_slots: 0,
    });
    await expect(promotions.report(other)).resolves.toEqual({
      promotion_id: other,
      total_slots: 1,
      confirmed: 0,
      pending: 1,
      waitlisted: 1,
      failed: 0,
      quarantined_slots: 0,
      awaiting_approval_slots: 0,
    });
  });

  it('IT-16: una promoción sin reclamos reporta todo en cero', async () => {
    const promotionId = await promotion(3);

    await expect(promotions.report(promotionId)).resolves.toEqual({
      promotion_id: promotionId,
      total_slots: 3,
      confirmed: 0,
      pending: 0,
      waitlisted: 0,
      failed: 0,
      quarantined_slots: 0,
      awaiting_approval_slots: 0,
    });
  });

  it('IT-16: una promoción inexistente lanza 404', async () => {
    await expect(
      promotions.report('00000000-0000-4000-8000-000000000000'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});
