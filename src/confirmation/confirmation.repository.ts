import type { Pool } from 'pg';
import { CONFIRM_CLAIM_MESSAGE } from '../claims/outbox.js';
import { withTransaction } from '../database/transaction.js';
import type { ProviderCallResult } from '../provider/provider.client.js';
import type { LastAttempt } from './next-step.js';

/**
 * Cambios de estado de reclamos y cupos durante la confirmación.
 * Todo cambio de un reclamo exige que siga PENDING (invariante 6): aplicar dos veces
 * el mismo resultado, o uno que llega tarde, no hace nada.
 */
export class ConfirmationRepository {
  constructor(private readonly pool: Pool) {}

  /**
   * Invariante 5: concesión exclusiva sobre el reclamo antes de llamar al proveedor.
   * Devuelve false si el reclamo ya no está PENDING, otro worker tiene la concesión o
   * su cupo espera aprobación manual (ya no se llama al proveedor por él).
   */
  async winLease(claimId: string, leaseMs: number): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `UPDATE claims c
          SET processing_until = now() + make_interval(secs => $2::double precision / 1000)
        WHERE c.id = $1
          AND c.status = 'PENDING'
          AND (c.processing_until IS NULL OR c.processing_until < now())
          AND NOT EXISTS (
            SELECT 1 FROM slots s
             WHERE s.claim_id = c.id AND s.status = 'NEEDS_APPROVAL')`,
      [claimId, leaseMs],
    );
    return rowCount === 1;
  }

  /** Suelta la concesión para que la próxima entrega pueda tomarla de inmediato. */
  async releaseLease(claimId: string): Promise<void> {
    await this.pool.query(
      `UPDATE claims SET processing_until = NULL
        WHERE id = $1 AND status = 'PENDING'`,
      [claimId],
    );
  }

  async lastAttempt(claimId: string): Promise<LastAttempt | undefined> {
    const { rows } = await this.pool.query<LastAttempt>(
      `SELECT kind, outcome FROM claim_attempts
        WHERE claim_id = $1
        ORDER BY created_at DESC, id DESC
        LIMIT 1`,
      [claimId],
    );
    return rows[0];
  }

  /**
   * Llamadas seguidas sin respuesta del proveedor (http_status NULL: timeout o error
   * de red) desde la última que sí tuvo respuesta. Se deduce de claim_attempts, así
   * sobrevive a reinicios del worker.
   */
  async unansweredStreak(claimId: string): Promise<number> {
    const { rows } = await this.pool.query<{ streak: number }>(
      `SELECT count(*)::int AS streak
         FROM claim_attempts
        WHERE claim_id = $1
          AND http_status IS NULL
          AND id > COALESCE(
                (SELECT max(id) FROM claim_attempts
                  WHERE claim_id = $1 AND http_status IS NOT NULL), 0)`,
      [claimId],
    );
    return rows[0]?.streak ?? 0;
  }

  /** Invariante 9: toda llamada al proveedor queda registrada. */
  async recordAttempt(
    claimId: string,
    kind: 'POST' | 'GET',
    result: ProviderCallResult<string>,
  ): Promise<void> {
    await withTransaction(this.pool, async (client) => {
      await client.query(
        `INSERT INTO claim_attempts (claim_id, kind, http_status, outcome, error, duration_ms)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          claimId,
          kind,
          result.httpStatus,
          result.outcome,
          result.error ?? null,
          result.durationMs,
        ],
      );
      await client.query(
        'UPDATE claims SET attempts = attempts + 1 WHERE id = $1',
        [claimId],
      );
    });
  }

  /** Reclamo y cupo a CONFIRMED. Devuelve false si el reclamo ya no estaba PENDING. */
  async confirm(claimId: string): Promise<boolean> {
    return withTransaction(this.pool, async (client) => {
      const claim = await client.query(
        `UPDATE claims SET status = 'CONFIRMED', processing_until = NULL
          WHERE id = $1 AND status = 'PENDING'`,
        [claimId],
      );
      if (claim.rowCount !== 1) return false;
      await client.query(
        `UPDATE slots SET status = 'CONFIRMED'
          WHERE claim_id = $1 AND status IN ('HELD', 'NEEDS_APPROVAL')`,
        [claimId],
      );
      return true;
    });
  }

  /**
   * Rechazo de negocio: reclamo a FAILED y su cupo a QUARANTINE por quarantineMinutes.
   * Es el único camino a FAILED desde la confirmación (invariante 7).
   */
  async reject(claimId: string, quarantineMinutes: number): Promise<boolean> {
    return withTransaction(this.pool, async (client) => {
      const claim = await client.query(
        `UPDATE claims
            SET status = 'FAILED', failure_reason = 'REJECTED', processing_until = NULL
          WHERE id = $1 AND status = 'PENDING'`,
        [claimId],
      );
      if (claim.rowCount !== 1) return false;
      await client.query(
        `UPDATE slots
            SET status = 'QUARANTINE',
                claim_id = NULL,
                quarantine_until = now() + make_interval(secs => $2::double precision * 60)
          WHERE claim_id = $1 AND status IN ('HELD', 'NEEDS_APPROVAL')`,
        [claimId, quarantineMinutes],
      );
      return true;
    });
  }

  /**
   * Red de seguridad: reencola los PENDING sin actividad desde hace más de staleMs y
   * sin mensaje vivo en el outbox (por ejemplo, si un mensaje se perdiera).
   * No reencola los marcados para revisión (400 del proveedor), los que esperan
   * aprobación manual (cupo NEEDS_APPROVAL) ni los que tienen una concesión vigente. "Actividad" es claims.updated_at: el trigger lo mueve en cada
   * concesión, intento registrado y cambio de estado, y aquí también, para que el mismo
   * reclamo no se reencole en el ciclo siguiente.
   * Un duplicado por una carrera entre dos schedulers es inofensivo: la concesión
   * (invariante 5) deja una sola llamada al proveedor.
   *
   * @returns los reclamos reencolados.
   */
  async requeueStalePending(
    staleMs: number,
    limit = 100,
  ): Promise<{ claimId: string; promotionId: string }[]> {
    const { rows } = await this.pool.query<{
      claim_id: string;
      promotion_id: string;
    }>(
      `WITH stale AS (
         SELECT c.id
           FROM claims c
          WHERE c.status = 'PENDING'
            AND NOT c.needs_review
            AND c.updated_at < now() - make_interval(secs => $1::double precision / 1000)
            AND (c.processing_until IS NULL OR c.processing_until < now())
            AND NOT EXISTS (
              SELECT 1 FROM slots s
               WHERE s.claim_id = c.id AND s.status = 'NEEDS_APPROVAL')
            AND NOT EXISTS (
              SELECT 1 FROM outbox o
               WHERE o.claim_id = c.id
                 AND o.processed_at IS NULL
                 AND o.dead_lettered_at IS NULL)
          ORDER BY c.updated_at
          LIMIT $2
          FOR UPDATE OF c SKIP LOCKED
       ), touched AS (
         UPDATE claims c SET updated_at = now()
           FROM stale s
          WHERE c.id = s.id AND c.status = 'PENDING'
         RETURNING c.id, c.user_id, c.promotion_id
       )
       INSERT INTO outbox (claim_id, type, payload)
       SELECT id, $3, jsonb_build_object(
                'claim_id', id, 'user_id', user_id, 'promotion_id', promotion_id)
         FROM touched
       RETURNING claim_id, payload->>'promotion_id' AS promotion_id`,
      [staleMs, limit, CONFIRM_CLAIM_MESSAGE],
    );
    return rows.map((row) => ({
      claimId: row.claim_id,
      promotionId: row.promotion_id,
    }));
  }

  /** 400 del proveedor: error nuestro. El reclamo sigue PENDING, marcado para revisión. */
  async markNeedsReview(claimId: string): Promise<void> {
    await this.pool.query(
      `UPDATE claims SET needs_review = true, processing_until = NULL
        WHERE id = $1 AND status = 'PENDING'`,
      [claimId],
    );
  }

  /**
   * El proveedor no responde: el cupo pasa de HELD a NEEDS_APPROVAL y queda retenido
   * para su reclamo, que sigue PENDING (un error técnico nunca produce FAILED,
   * invariante 7). Desde ahí solo sale por aprobación manual.
   * Devuelve false si el reclamo ya no estaba PENDING o su cupo no estaba HELD.
   */
  async holdForApproval(claimId: string): Promise<boolean> {
    return withTransaction(this.pool, async (client) => {
      const claim = await client.query(
        `UPDATE claims SET processing_until = NULL
          WHERE id = $1 AND status = 'PENDING'`,
        [claimId],
      );
      if (claim.rowCount !== 1) return false;
      const slot = await client.query(
        `UPDATE slots SET status = 'NEEDS_APPROVAL'
          WHERE claim_id = $1 AND status = 'HELD'`,
        [claimId],
      );
      return slot.rowCount === 1;
    });
  }
}
