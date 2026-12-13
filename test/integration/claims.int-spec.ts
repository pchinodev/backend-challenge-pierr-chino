import { ConflictException } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ClaimsService,
  CONFIRM_CLAIM_MESSAGE,
} from '../../src/claims/claims.service.js';
import { runMigrations } from '../../src/database/migrator.js';
import { PromotionsService } from '../../src/promotions/promotions.service.js';
import { startPostgres } from '../support/postgres.js';

const HOUR = 3_600_000;
const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();

describe('Reclamos (integración)', () => {
  let db: Awaited<ReturnType<typeof startPostgres>>;
  let promotions: PromotionsService;
  let claims: ClaimsService;

  beforeAll(async () => {
    db = await startPostgres();
    await runMigrations(db.pool);
    promotions = new PromotionsService(db.pool);
    claims = new ClaimsService(db.pool);
  });

  afterAll(async () => {
    await db?.stop();
  });

  /** Promoción vigente desde hace una hora y por una hora más. */
  const activePromotion = (totalSlots: number, name = 'IT reclamos') =>
    promotions.create({
      name,
      total_slots: totalSlots,
      starts_at: iso(-HOUR),
      ends_at: iso(HOUR),
    });

  /** Mueve la vigencia de una promoción al pasado. */
  const expire = (promotionId: string) =>
    db.pool.query(
      `UPDATE promotions SET starts_at = now() - interval '2 hours',
                             ends_at   = now() - interval '1 hour'
        WHERE id = $1`,
      [promotionId],
    );

  async function claimRows(promotionId: string) {
    const { rows } = await db.pool.query<{
      id: string;
      user_id: string;
      status: string;
      waitlist_seq: string;
    }>(
      `SELECT id, user_id, status, waitlist_seq FROM claims
        WHERE promotion_id = $1 ORDER BY waitlist_seq`,
      [promotionId],
    );
    return rows;
  }

  async function slotRows(promotionId: string) {
    const { rows } = await db.pool.query<{
      status: string;
      claim_id: string | null;
    }>(
      'SELECT status, claim_id FROM slots WHERE promotion_id = $1 ORDER BY id',
      [promotionId],
    );
    return rows;
  }

  async function outboxRows(promotionId: string) {
    const { rows } = await db.pool.query<{
      claim_id: string;
      type: string;
      payload: unknown;
    }>(
      `SELECT o.claim_id, o.type, o.payload FROM outbox o
         JOIN claims c ON c.id = o.claim_id
        WHERE c.promotion_id = $1`,
      [promotionId],
    );
    return rows;
  }

  /** Lleva un reclamo a FAILED y su cupo a QUARANTINE, como lo haría el worker. */
  async function markFailed(claimId: string) {
    await db.pool.query(
      `UPDATE slots SET status = 'QUARANTINE', claim_id = NULL,
                        quarantine_until = now() + interval '5 minutes'
        WHERE claim_id = $1`,
      [claimId],
    );
    await db.pool.query(`UPDATE claims SET status = 'FAILED' WHERE id = $1`, [
      claimId,
    ]);
  }

  it('IT-02: con cupo, el reclamo queda PENDING y un cupo HELD con su id', async () => {
    const promotion = await activePromotion(2);

    const result = await claims.claim(promotion.id, 'u1');

    expect(result.created).toBe(true);
    expect(result.claim.status).toBe('PENDING');
    expect(await claimRows(promotion.id)).toMatchObject([
      { id: result.claim.claim_id, user_id: 'u1', status: 'PENDING' },
    ]);
    const slots = await slotRows(promotion.id);
    expect(slots.filter((s) => s.status === 'HELD')).toEqual([
      { status: 'HELD', claim_id: result.claim.claim_id },
    ]);
    expect(slots.filter((s) => s.status === 'FREE')).toHaveLength(1);
  });

  it('IT-03: sin cupo, los siguientes quedan WAITLISTED en orden de llegada', async () => {
    const promotion = await activePromotion(1);

    const u1 = await claims.claim(promotion.id, 'u1');
    const u2 = await claims.claim(promotion.id, 'u2');
    const u3 = await claims.claim(promotion.id, 'u3');

    expect(u1.claim.status).toBe('PENDING');
    expect(u2).toMatchObject({
      created: true,
      claim: { status: 'WAITLISTED' },
    });
    expect(u3).toMatchObject({
      created: true,
      claim: { status: 'WAITLISTED' },
    });

    const rows = await claimRows(promotion.id);
    const seq = (user: string) =>
      BigInt(rows.find((r) => r.user_id === user)?.waitlist_seq ?? -1);
    expect(seq('u2')).toBeLessThan(seq('u3'));
    expect(await slotRows(promotion.id)).toEqual([
      { status: 'HELD', claim_id: u1.claim.claim_id },
    ]);
    // Solo el reclamo PENDING genera mensaje de confirmación.
    expect(await outboxRows(promotion.id)).toHaveLength(1);
  });

  it('IT-04: reclamar dos veces devuelve el mismo reclamo y deja una sola fila', async () => {
    const promotion = await activePromotion(3);

    const first = await claims.claim(promotion.id, 'u1');
    const second = await claims.claim(promotion.id, 'u1');

    expect(first.created).toBe(true);
    expect(second).toEqual({ created: false, claim: first.claim });
    expect(await claimRows(promotion.id)).toHaveLength(1);
    expect(
      (await slotRows(promotion.id)).filter((s) => s.status === 'HELD'),
    ).toHaveLength(1);
  });

  it('IT-04: dos reclamos simultáneos de la misma persona chocan en la restricción única y devuelven el mismo', async () => {
    const promotion = await activePromotion(3);

    const results = await Promise.all(
      Array.from({ length: 5 }, () => claims.claim(promotion.id, 'u1')),
    );

    const ids = new Set(results.map((r) => r.claim.claim_id));
    expect(ids.size).toBe(1);
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(await claimRows(promotion.id)).toHaveLength(1);
    expect(
      (await slotRows(promotion.id)).filter((s) => s.status === 'HELD'),
    ).toHaveLength(1);
    expect(await outboxRows(promotion.id)).toHaveLength(1);
  });

  it('IT-05: tras FAILED, reclamar otra vez se rechaza con 409 y su estado', async () => {
    const promotion = await activePromotion(2);
    const first = await claims.claim(promotion.id, 'u1');
    await markFailed(first.claim.claim_id);

    const error = await claims.claim(promotion.id, 'u1').then(
      () => undefined,
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(ConflictException);
    expect((error as ConflictException).getResponse()).toEqual({
      claim_id: first.claim.claim_id,
      status: 'FAILED',
    });
    expect(await claimRows(promotion.id)).toMatchObject([
      { id: first.claim.claim_id, status: 'FAILED' },
    ]);
  });

  it('IT-17: con cupo, se escribe exactamente un mensaje ConfirmClaim en outbox', async () => {
    const promotion = await activePromotion(1);

    const result = await claims.claim(promotion.id, 'u1');

    expect(await outboxRows(promotion.id)).toEqual([
      {
        claim_id: result.claim.claim_id,
        type: CONFIRM_CLAIM_MESSAGE,
        payload: {
          claim_id: result.claim.claim_id,
          user_id: 'u1',
          promotion_id: promotion.id,
        },
      },
    ]);
  });

  it('IT-17: si falla antes del commit no quedan ni reclamo ni mensaje, y el cupo sigue FREE', async () => {
    const promotion = await activePromotion(1);
    // Falla forzada al escribir en outbox, el último paso antes del commit.
    await db.pool.query(`
      CREATE FUNCTION it17_fail() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.payload->>'user_id' = 'it17-falla' THEN
          RAISE EXCEPTION 'falla forzada IT-17';
        END IF;
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER it17_fail BEFORE INSERT ON outbox
        FOR EACH ROW EXECUTE FUNCTION it17_fail();
    `);
    try {
      await expect(claims.claim(promotion.id, 'it17-falla')).rejects.toThrow(
        /falla forzada IT-17/,
      );
    } finally {
      await db.pool.query(`
        DROP TRIGGER it17_fail ON outbox;
        DROP FUNCTION it17_fail();
      `);
    }

    expect(await claimRows(promotion.id)).toEqual([]);
    expect(await outboxRows(promotion.id)).toEqual([]);
    expect(await slotRows(promotion.id)).toEqual([
      { status: 'FREE', claim_id: null },
    ]);
  });

  it('IT-28: repetir después del vencimiento devuelve el reclamo existente, no 409', async () => {
    const promotion = await activePromotion(2);
    const first = await claims.claim(promotion.id, 'u1');
    await expire(promotion.id);

    const again = await claims.claim(promotion.id, 'u1');

    expect(again).toEqual({
      created: false,
      claim: { claim_id: first.claim.claim_id, status: 'PENDING' },
    });
  });

  it('IT-28: una persona nueva en una promoción vencida recibe 409 y no se crea reclamo', async () => {
    const promotion = await activePromotion(2);
    await expire(promotion.id);

    await expect(claims.claim(promotion.id, 'u2')).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(await claimRows(promotion.id)).toEqual([]);
  });

  it('IT-28: una promoción que aún no empieza recibe 409', async () => {
    const promotion = await promotions.create({
      name: 'IT futura',
      total_slots: 1,
      starts_at: iso(HOUR),
      ends_at: iso(2 * HOUR),
    });

    await expect(claims.claim(promotion.id, 'u1')).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(await claimRows(promotion.id)).toEqual([]);
  });
});
