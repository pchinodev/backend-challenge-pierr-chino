import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../src/database/migrator.js';
import { PromotionsService } from '../../src/promotions/promotions.service.js';
import { startPostgres } from '../support/postgres.js';

describe('Promociones (integración)', () => {
  let db: Awaited<ReturnType<typeof startPostgres>>;
  let service: PromotionsService;

  beforeAll(async () => {
    db = await startPostgres();
    await runMigrations(db.pool);
    service = new PromotionsService(db.pool);
  });

  afterAll(async () => {
    await db?.stop();
  });

  async function slotsOf(promotionId: string) {
    const { rows } = await db.pool.query<{ status: string; count: number }>(
      `SELECT status, count(*)::int AS count
         FROM slots WHERE promotion_id = $1 GROUP BY status`,
      [promotionId],
    );
    return rows;
  }

  it('IT-01: crear una promoción con 5 cupos inserta 5 filas FREE, ni una más', async () => {
    const promotion = await service.create({
      name: 'IT-01',
      total_slots: 5,
      starts_at: '2026-12-01T00:00:00Z',
      ends_at: '2026-12-31T00:00:00Z',
    });

    expect(promotion).toMatchObject({ name: 'IT-01', total_slots: 5 });
    expect(await slotsOf(promotion.id)).toEqual([{ status: 'FREE', count: 5 }]);

    const { rows } = await db.pool.query<{ claim_id: string | null }>(
      'SELECT claim_id FROM slots WHERE promotion_id = $1',
      [promotion.id],
    );
    expect(rows.every((slot) => slot.claim_id === null)).toBe(true);
  });

  it('IT-01: cada promoción recibe sus propios cupos', async () => {
    const [a, b] = await Promise.all([
      service.create({
        name: 'IT-01 a',
        total_slots: 3,
        starts_at: '2026-12-01T00:00:00Z',
        ends_at: '2026-12-31T00:00:00Z',
      }),
      service.create({
        name: 'IT-01 b',
        total_slots: 7,
        starts_at: '2026-12-01T00:00:00Z',
        ends_at: '2026-12-31T00:00:00Z',
      }),
    ]);

    expect(await slotsOf(a.id)).toEqual([{ status: 'FREE', count: 3 }]);
    expect(await slotsOf(b.id)).toEqual([{ status: 'FREE', count: 7 }]);
  });

  it('IT-01: si la base rechaza la promoción no queda ni la promoción ni sus cupos', async () => {
    const before = await db.pool.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM slots',
    );

    // Fechas invertidas que no pasaron por la validación HTTP: las frena el CHECK.
    await expect(
      service.create({
        name: 'IT-01 inválida',
        total_slots: 4,
        starts_at: '2026-12-31T00:00:00Z',
        ends_at: '2026-12-01T00:00:00Z',
      }),
    ).rejects.toThrow(/promotions_ends_after_starts/);

    const after = await db.pool.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM slots',
    );
    expect(after.rows[0]?.count).toBe(before.rows[0]?.count);
    const { rowCount } = await db.pool.query(
      `SELECT 1 FROM promotions WHERE name = 'IT-01 inválida'`,
    );
    expect(rowCount).toBe(0);
  });
});
