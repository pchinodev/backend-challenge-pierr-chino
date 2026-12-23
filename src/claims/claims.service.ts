import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Pool } from 'pg';
import { PG_POOL } from '../database/database.module.js';
import { withTransaction } from '../database/transaction.js';
import type { ClaimResponseDto, ClaimStatus } from './dto/claim.dto.js';
import { enqueueConfirmation } from './outbox.js';

export { CONFIRM_CLAIM_MESSAGE } from './outbox.js';

export interface ClaimResult {
  /** true si el reclamo se creó en esta llamada (202); false si ya existía (200). */
  created: boolean;
  claim: ClaimResponseDto;
}

interface ClaimRow {
  id: string;
  status: ClaimStatus;
}

@Injectable()
export class ClaimsService {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  /**
   * Reclama un cupo siguiendo el invariante 3:
   * (a) si la persona ya tiene reclamo, se devuelve (409 si está FAILED), aunque la promoción haya vencido;
   * (b) 404 si la promoción no existe, 409 si no está vigente;
   * (c) en una transacción: reclamo + cupo FREE (SKIP LOCKED) + mensaje en outbox, o WAITLISTED si no hay cupo.
   */
  async claim(promotionId: string, userId: string): Promise<ClaimResult> {
    const existing = await this.findExisting(promotionId, userId);
    if (existing) return existing;

    await this.assertActive(promotionId);

    const created = await withTransaction(this.pool, async (client) => {
      // La vigencia se valida otra vez aquí, con el now() de la transacción.
      // ON CONFLICT: si otro request de la misma persona ganó, espera su commit y no inserta.
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO claims (promotion_id, user_id, status)
         SELECT p.id, $2, 'WAITLISTED' FROM promotions p
          WHERE p.id = $1 AND now() >= p.starts_at AND now() < p.ends_at
         ON CONFLICT (promotion_id, user_id) DO NOTHING
         RETURNING id`,
        [promotionId, userId],
      );
      const claimId = inserted.rows[0]?.id;
      if (!claimId) return undefined;

      // Cualquier cupo libre sirve: SKIP LOCKED evita hacer fila detrás de otro reclamo.
      const free = await client.query<{ id: string }>(
        `SELECT id FROM slots
          WHERE promotion_id = $1 AND status = 'FREE'
          LIMIT 1
          FOR UPDATE SKIP LOCKED`,
        [promotionId],
      );
      const slotId = free.rows[0]?.id;
      if (!slotId) {
        // Sin cupo: queda WAITLISTED; waitlist_seq ya fija su orden de llegada.
        return { claim_id: claimId, status: 'WAITLISTED' as const };
      }

      // El reclamo se insertó antes porque la FK de slots exige que exista.
      await client.query(
        `UPDATE slots SET status = 'HELD', claim_id = $2
          WHERE id = $1 AND status = 'FREE'`,
        [slotId, claimId],
      );
      await client.query(
        `UPDATE claims SET status = 'PENDING'
          WHERE id = $1 AND status = 'WAITLISTED'`,
        [claimId],
      );
      await enqueueConfirmation(client, { claimId, userId, promotionId });
      return { claim_id: claimId, status: 'PENDING' as const };
    });

    if (created) return { created: true, claim: created };

    // No se insertó: o chocó con otro request de la misma persona, o venció entre (b) y (c).
    const raced = await this.findExisting(promotionId, userId);
    if (raced) return raced;
    throw notActive();
  }

  /** Estado actual de un reclamo (CU-07). Lanza 404 si no existe. */
  async findById(claimId: string): Promise<ClaimResponseDto> {
    const { rows } = await this.pool.query<ClaimRow>(
      'SELECT id, status FROM claims WHERE id = $1',
      [claimId],
    );
    const row = rows[0];
    if (!row) throw claimNotFound();
    return { claim_id: row.id, status: row.status };
  }

  /**
   * Aprobación manual de un reclamo cuyo cupo quedó en NEEDS_APPROVAL porque el
   * proveedor no respondió: reclamo y cupo a CONFIRMED, sin llamar al proveedor.
   * Lanza 404 si el reclamo no existe y 409 si su cupo no espera aprobación.
   */
  async approve(claimId: string): Promise<ClaimResponseDto> {
    const approved = await withTransaction(this.pool, async (client) => {
      // Bloquea el cupo: una aprobación concurrente del mismo reclamo espera y no lo encuentra.
      const slot = await client.query(
        `UPDATE slots SET status = 'CONFIRMED'
          WHERE claim_id = $1 AND status = 'NEEDS_APPROVAL'`,
        [claimId],
      );
      if (slot.rowCount !== 1) return false;
      const claim = await client.query(
        `UPDATE claims SET status = 'CONFIRMED', processing_until = NULL
          WHERE id = $1 AND status = 'PENDING'`,
        [claimId],
      );
      if (claim.rowCount !== 1) {
        // Un cupo NEEDS_APPROVAL siempre es de un PENDING; si no, no se toca nada.
        throw new Error(
          `Cupo NEEDS_APPROVAL de un reclamo que no está PENDING: ${claimId}`,
        );
      }
      return true;
    });
    if (approved) return { claim_id: claimId, status: 'CONFIRMED' };

    await this.findById(claimId); // 404 si no existe
    throw new ConflictException({
      statusCode: 409,
      error: 'Conflict',
      message: 'El reclamo no está a la espera de aprobación manual',
    });
  }

  /** Paso (a): el reclamo existente de la persona, o undefined. Lanza 409 si está FAILED. */
  private async findExisting(
    promotionId: string,
    userId: string,
  ): Promise<ClaimResult | undefined> {
    const { rows } = await this.pool.query<ClaimRow>(
      'SELECT id, status FROM claims WHERE promotion_id = $1 AND user_id = $2',
      [promotionId, userId],
    );
    const row = rows[0];
    if (!row) return undefined;
    const claim = { claim_id: row.id, status: row.status };
    if (row.status === 'FAILED') throw new ConflictException(claim);
    return { created: false, claim };
  }

  /** Paso (b): 404 si la promoción no existe, 409 si no está vigente. */
  private async assertActive(promotionId: string): Promise<void> {
    const { rows } = await this.pool.query<{ active: boolean }>(
      `SELECT now() >= starts_at AND now() < ends_at AS active
         FROM promotions WHERE id = $1`,
      [promotionId],
    );
    const row = rows[0];
    if (!row) {
      throw new NotFoundException({
        statusCode: 404,
        error: 'Not Found',
        message: 'Promoción no encontrada',
      });
    }
    if (!row.active) throw notActive();
  }
}

export function claimNotFound(): NotFoundException {
  return new NotFoundException({
    statusCode: 404,
    error: 'Not Found',
    message: 'Reclamo no encontrado',
  });
}

function notActive(): ConflictException {
  return new ConflictException({
    statusCode: 409,
    error: 'Conflict',
    message: 'La promoción no está vigente',
  });
}
