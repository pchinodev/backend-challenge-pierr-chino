import type { Pool, PoolClient } from 'pg';
import { withTransaction } from '../database/transaction.js';
import { quarantineDecision } from '../scheduler/quarantine-decision.js';
import { enqueueConfirmation } from './outbox.js';

export interface ExpiredQuarantineSlot {
  slotId: string;
  promotionId: string;
}

export type ReleaseResult =
  /** El cupo pasó a la cabeza de la lista de espera, que quedó PENDING. */
  | { kind: 'REASSIGNED'; claimId: string }
  /** El cupo quedó FREE: nadie esperaba o la promoción ya venció. */
  | { kind: 'FREED' }
  /** Ya no estaba en cuarentena vencida: otro ciclo lo procesó. */
  | { kind: 'SKIPPED' };

export interface ExpiredWaitlist {
  promotionId: string;
  /** Reclamos WAITLISTED que pasaron a FAILED. */
  expired: number;
}

/**
 * Lista de espera y fin de cuarentena (invariantes 4 y 8).
 *
 * Todo cambio sobre la lista de espera de una promoción se serializa con
 * pg_advisory_xact_lock(promoción): la reasignación y el barrido de vencimiento no
 * compiten entre sí. La cabeza se toma SIN SKIP LOCKED: saltarse una fila bloqueada le
 * daría el cupo a la persona equivocada y rompería el orden de llegada.
 */
export class WaitlistRepository {
  constructor(private readonly pool: Pool) {}

  /** Cupos cuya cuarentena ya terminó, los más antiguos primero. */
  async expiredQuarantineSlots(limit = 100): Promise<ExpiredQuarantineSlot[]> {
    const { rows } = await this.pool.query<{
      id: string;
      promotion_id: string;
    }>(
      `SELECT id, promotion_id FROM slots
        WHERE status = 'QUARANTINE' AND quarantine_until <= now()
        ORDER BY quarantine_until, id
        LIMIT $1`,
      [limit],
    );
    return rows.map((row) => ({
      slotId: row.id,
      promotionId: row.promotion_id,
    }));
  }

  /**
   * Fin de la cuarentena de un cupo, en una transacción: si la promoción sigue
   * vigente y hay alguien en espera, el cupo pasa a la cabeza de la lista (PENDING,
   * cupo HELD y mensaje en outbox); si no, el cupo queda FREE.
   */
  async releaseQuarantinedSlot(
    slotId: string,
    promotionId: string,
  ): Promise<ReleaseResult> {
    return withTransaction(this.pool, async (client) => {
      await lockPromotion(client, promotionId);

      // Se revalida con el candado tomado: otro scheduler pudo procesarlo ya.
      const slot = await client.query(
        `SELECT id FROM slots
          WHERE id = $1 AND promotion_id = $2
            AND status = 'QUARANTINE' AND quarantine_until <= now()
          FOR UPDATE`,
        [slotId, promotionId],
      );
      if (slot.rowCount !== 1) return { kind: 'SKIPPED' };

      // La vigencia se revalida en esta misma transacción (invariante 8).
      const promotion = await client.query<{ active: boolean }>(
        'SELECT now() < ends_at AS active FROM promotions WHERE id = $1',
        [promotionId],
      );
      const active = promotion.rows[0]?.active === true;

      // Solo se busca la cabeza si se podría reasignar: tras el vencimiento no se bloquea a nadie.
      const head = active ? await waitlistHead(client, promotionId) : undefined;

      const decision = quarantineDecision({
        active,
        hasHead: head !== undefined,
      });
      if (decision === 'FREE' || head === undefined) {
        await client.query(
          `UPDATE slots SET status = 'FREE', quarantine_until = NULL
            WHERE id = $1 AND status = 'QUARANTINE'`,
          [slotId],
        );
        return { kind: 'FREED' };
      }

      await client.query(
        `UPDATE slots SET status = 'HELD', claim_id = $2, quarantine_until = NULL
          WHERE id = $1 AND status = 'QUARANTINE'`,
        [slotId, head.id],
      );
      await client.query(
        `UPDATE claims SET status = 'PENDING'
          WHERE id = $1 AND status = 'WAITLISTED'`,
        [head.id],
      );
      await enqueueConfirmation(client, {
        claimId: head.id,
        userId: head.user_id,
        promotionId,
      });
      return { kind: 'REASSIGNED', claimId: head.id };
    });
  }

  /**
   * Barrido de vencimiento (invariante 8): en las promociones vencidas, los WAITLISTED
   * pasan a FAILED. Se repite en cada ciclo: un reclamo que entró en espera justo antes
   * de ends_at y hizo commit después de un barrido lo recoge el siguiente.
   * Los PENDING no se tocan: se siguen confirmando.
   */
  async expireWaitlists(): Promise<ExpiredWaitlist[]> {
    const { rows } = await this.pool.query<{ promotion_id: string }>(
      `SELECT DISTINCT c.promotion_id
         FROM claims c
         JOIN promotions p ON p.id = c.promotion_id
        WHERE c.status = 'WAITLISTED' AND p.ends_at <= now()`,
    );

    const result: ExpiredWaitlist[] = [];
    for (const { promotion_id: promotionId } of rows) {
      const expired = await withTransaction(this.pool, async (client) => {
        await lockPromotion(client, promotionId);
        const updated = await client.query(
          `UPDATE claims SET status = 'FAILED', failure_reason = 'EXPIRED'
            WHERE promotion_id = $1 AND status = 'WAITLISTED'
              AND EXISTS (SELECT 1 FROM promotions p
                           WHERE p.id = $1 AND p.ends_at <= now())`,
          [promotionId],
        );
        return updated.rowCount ?? 0;
      });
      if (expired > 0) result.push({ promotionId, expired });
    }
    return result;
  }
}

/** Serializa los cambios de la lista de espera de una promoción hasta el fin de la transacción. */
async function lockPromotion(
  client: PoolClient,
  promotionId: string,
): Promise<void> {
  await client.query(
    'SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))',
    [promotionId],
  );
}

/**
 * Cabeza de la lista de espera, bloqueada. Sin SKIP LOCKED (invariante 4): si otra
 * transacción tiene la fila, se espera a que termine en vez de saltarla.
 */
async function waitlistHead(
  client: PoolClient,
  promotionId: string,
): Promise<{ id: string; user_id: string } | undefined> {
  const { rows } = await client.query<{ id: string; user_id: string }>(
    `SELECT id, user_id FROM claims
      WHERE promotion_id = $1 AND status = 'WAITLISTED'
      ORDER BY waitlist_seq
      LIMIT 1
      FOR UPDATE`,
    [promotionId],
  );
  return rows[0];
}
