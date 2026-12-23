import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { Pool } from 'pg';
import { PG_POOL } from '../database/database.module.js';
import { withTransaction } from '../database/transaction.js';
import type { CreatePromotionDto } from './dto/create-promotion.dto.js';
import type { PromotionReportDto } from './dto/promotion-report.dto.js';
import type { PromotionDto } from './dto/promotion.dto.js';

interface PromotionRow {
  id: string;
  name: string;
  total_slots: number;
  starts_at: Date;
  ends_at: Date;
  created_at: Date;
}

@Injectable()
export class PromotionsService {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  /**
   * Crea la promoción y exactamente total_slots cupos FREE en una sola transacción
   * (invariante 1): o queda todo, o no queda nada.
   */
  async create(input: CreatePromotionDto): Promise<PromotionDto> {
    const row = await withTransaction(this.pool, async (client) => {
      const { rows } = await client.query<PromotionRow>(
        `INSERT INTO promotions (name, total_slots, starts_at, ends_at)
         VALUES ($1, $2, $3, $4)
         RETURNING id, name, total_slots, starts_at, ends_at, created_at`,
        [input.name, input.total_slots, input.starts_at, input.ends_at],
      );
      const promotion = rows[0];
      if (!promotion) throw new Error('INSERT de la promoción sin filas');

      const slots = await client.query(
        `INSERT INTO slots (promotion_id)
         SELECT $1 FROM generate_series(1, $2::integer)`,
        [promotion.id, promotion.total_slots],
      );
      if (slots.rowCount !== promotion.total_slots) {
        throw new Error(
          `Se insertaron ${slots.rowCount} cupos en vez de ${promotion.total_slots}`,
        );
      }
      return promotion;
    });

    return {
      id: row.id,
      name: row.name,
      total_slots: row.total_slots,
      starts_at: row.starts_at.toISOString(),
      ends_at: row.ends_at.toISOString(),
      created_at: row.created_at.toISOString(),
    };
  }

  /**
   * Reporte de la promoción (CU-08). Una sola sentencia: todos los conteos salen de
   * la misma foto de la base. Los reclamos reasignados tras una cuarentena están
   * PENDING, así que cuentan en pending, igual que los que esperan aprobación manual. Lanza 404 si la promoción no existe.
   */
  async report(promotionId: string): Promise<PromotionReportDto> {
    const { rows } = await this.pool.query<PromotionReportDto>(
      `SELECT p.id AS promotion_id,
              p.total_slots,
              c.confirmed, c.pending, c.waitlisted, c.failed,
              s.quarantined_slots, s.awaiting_approval_slots
         FROM promotions p
        CROSS JOIN LATERAL (
          SELECT count(*) FILTER (WHERE status = 'CONFIRMED')::int  AS confirmed,
                 count(*) FILTER (WHERE status = 'PENDING')::int    AS pending,
                 count(*) FILTER (WHERE status = 'WAITLISTED')::int AS waitlisted,
                 count(*) FILTER (WHERE status = 'FAILED')::int     AS failed
            FROM claims WHERE promotion_id = p.id) c
        CROSS JOIN LATERAL (
          SELECT count(*) FILTER (WHERE status = 'QUARANTINE')::int     AS quarantined_slots,
                 count(*) FILTER (WHERE status = 'NEEDS_APPROVAL')::int AS awaiting_approval_slots
            FROM slots WHERE promotion_id = p.id) s
        WHERE p.id = $1`,
      [promotionId],
    );
    const report = rows[0];
    if (!report) throw promotionNotFound();
    return report;
  }
}

export function promotionNotFound(): NotFoundException {
  return new NotFoundException({
    statusCode: 404,
    error: 'Not Found',
    message: 'Promoción no encontrada',
  });
}
