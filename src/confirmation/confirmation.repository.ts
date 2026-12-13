import type { Pool } from 'pg';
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
   * Devuelve false si el reclamo ya no está PENDING u otro worker tiene la concesión.
   */
  async winLease(claimId: string, leaseMs: number): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `UPDATE claims
          SET processing_until = now() + make_interval(secs => $2::double precision / 1000)
        WHERE id = $1
          AND status = 'PENDING'
          AND (processing_until IS NULL OR processing_until < now())`,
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
          WHERE claim_id = $1 AND status = 'HELD'`,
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
          WHERE claim_id = $1 AND status = 'HELD'`,
        [claimId, quarantineMinutes],
      );
      return true;
    });
  }

  /** 400 del proveedor: error nuestro. El reclamo sigue PENDING, marcado para revisión. */
  async markNeedsReview(claimId: string): Promise<void> {
    await this.pool.query(
      `UPDATE claims SET needs_review = true, processing_until = NULL
        WHERE id = $1 AND status = 'PENDING'`,
      [claimId],
    );
  }
}
