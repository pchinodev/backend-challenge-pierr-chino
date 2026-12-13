import type { Pool } from 'pg';
import { CONFIRM_CLAIM_MESSAGE } from '../claims/claims.service.js';
import type {
  ConfirmationMessage,
  ConfirmationQueue,
} from './confirmation-queue.js';

interface OutboxRow {
  id: string;
  claim_id: string;
  payload: { user_id: string; promotion_id: string };
  attempts: number;
}

/**
 * ConfirmationQueue sobre la tabla outbox (fase 1).
 * Un mensaje tomado queda reservado hasta locked_until; si su consumidor muere sin
 * resolverlo, vuelve a estar disponible cuando ese plazo vence.
 */
export class OutboxConfirmationQueue implements ConfirmationQueue {
  constructor(
    private readonly pool: Pool,
    /** Cuánto dura la reserva de un mensaje tomado. */
    private readonly lockMs: number,
  ) {}

  async poll(max: number): Promise<ConfirmationMessage[]> {
    if (max <= 0) return [];
    // SKIP LOCKED: dos consumidores nunca toman el mismo mensaje a la vez.
    const { rows } = await this.pool.query<OutboxRow>(
      `UPDATE outbox o
          SET locked_until = now() + make_interval(secs => $2::double precision / 1000),
              attempts = o.attempts + 1
        WHERE o.id IN (
          SELECT id FROM outbox
           WHERE type = $3
             AND processed_at IS NULL
             AND dead_lettered_at IS NULL
             AND available_at <= now()
             AND (locked_until IS NULL OR locked_until < now())
           ORDER BY available_at, id
           LIMIT $1
           FOR UPDATE SKIP LOCKED)
        RETURNING o.id, o.claim_id, o.payload, o.attempts`,
      [max, this.lockMs, CONFIRM_CLAIM_MESSAGE],
    );
    return rows.map((row) => ({
      id: row.id,
      claimId: row.claim_id,
      userId: row.payload.user_id,
      promotionId: row.payload.promotion_id,
      deliveries: row.attempts,
    }));
  }

  async ack(message: ConfirmationMessage): Promise<void> {
    await this.pool.query(
      `UPDATE outbox SET processed_at = now(), locked_until = NULL
        WHERE id = $1 AND processed_at IS NULL`,
      [message.id],
    );
  }

  async retryLater(
    message: ConfirmationMessage,
    delayMs: number,
    reason: string,
  ): Promise<void> {
    await this.pool.query(
      `UPDATE outbox
          SET available_at = now() + make_interval(secs => $2::double precision / 1000),
              locked_until = NULL,
              last_error = $3
        WHERE id = $1 AND processed_at IS NULL`,
      [message.id, delayMs, reason],
    );
  }

  async deadLetter(
    message: ConfirmationMessage,
    reason: string,
  ): Promise<void> {
    await this.pool.query(
      `UPDATE outbox
          SET dead_lettered_at = now(), locked_until = NULL, last_error = $2
        WHERE id = $1 AND processed_at IS NULL`,
      [message.id, reason],
    );
  }
}
