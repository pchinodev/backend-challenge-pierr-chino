import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  MIGRATIONS_DIR,
  MigrationError,
  runMigrations,
} from '../../src/database/migrator.js';
import { startPostgres } from '../support/postgres.js';

/** Migraciones del repositorio, en orden. */
const MIGRATIONS = [
  '001_esquema_inicial',
  '002_outbox_dead_letter',
  '003_slot_needs_approval',
];

describe('Migraciones', () => {
  let db: Awaited<ReturnType<typeof startPostgres>>;
  let dbCounter = 0;

  beforeAll(async () => {
    db = await startPostgres();
  });

  afterAll(async () => {
    await db?.stop();
  });

  /** Crea una base vacía en el mismo contenedor, para aislar cada caso. */
  async function freshDatabaseUrl(): Promise<string> {
    const name = `migraciones_${++dbCounter}`;
    await db.pool.query(`CREATE DATABASE ${name}`);
    const url = new URL(db.container.getConnectionUri());
    url.pathname = `/${name}`;
    return url.toString();
  }

  async function freshDatabase(): Promise<pg.Pool> {
    return new pg.Pool({ connectionString: await freshDatabaseUrl(), max: 5 });
  }

  it('migrar dos veces no falla y la segunda vez no aplica nada', async () => {
    const pool = await freshDatabase();
    try {
      expect(await runMigrations(pool)).toEqual(MIGRATIONS);
      expect(await runMigrations(pool)).toEqual([]);

      const { rows } = await pool.query<{ version: string }>(
        'SELECT version FROM schema_migrations ORDER BY version',
      );
      expect(rows).toEqual(MIGRATIONS.map((version) => ({ version })));
    } finally {
      await pool.end();
    }
  });

  it('dos réplicas migrando a la vez aplican cada migración una sola vez', async () => {
    const url = await freshDatabaseUrl();
    const poolA = new pg.Pool({ connectionString: url, max: 5 });
    const poolB = new pg.Pool({ connectionString: url, max: 5 });
    try {
      const [a, b] = await Promise.all([
        runMigrations(poolA),
        runMigrations(poolB),
      ]);
      expect([...a, ...b]).toEqual(MIGRATIONS);
    } finally {
      await Promise.all([poolA.end(), poolB.end()]);
    }
  });

  it('crea las tablas y los índices parciales del esquema', async () => {
    const pool = await freshDatabase();
    try {
      await runMigrations(pool);

      const tables = await pool.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables
          WHERE table_schema = 'public' ORDER BY table_name`,
      );
      expect(tables.rows.map((r) => r.table_name)).toEqual([
        'claim_attempts',
        'claims',
        'outbox',
        'promotions',
        'schema_migrations',
        'slots',
      ]);

      const indexes = await pool.query<{ indexname: string; indexdef: string }>(
        `SELECT indexname, indexdef FROM pg_indexes
          WHERE indexname IN ('slots_free_idx', 'slots_quarantine_idx',
                              'claims_waitlist_idx', 'outbox_pending_idx')
          ORDER BY indexname`,
      );
      expect(indexes.rows).toHaveLength(4);
      for (const index of indexes.rows)
        expect(index.indexdef).toContain(' WHERE ');
    } finally {
      await pool.end();
    }
  });

  it('las restricciones de cupos y reclamos rechazan estados incoherentes', async () => {
    const pool = await freshDatabase();
    try {
      await runMigrations(pool);
      const {
        rows: [promo],
      } = await pool.query<{ id: string }>(
        `INSERT INTO promotions (name, total_slots, starts_at, ends_at)
         VALUES ('Prueba', 1, now(), now() + interval '1 hour') RETURNING id`,
      );
      const promotionId = promo!.id;

      // HELD sin reclamo y QUARANTINE sin fecha violan los CHECK de slots.
      await expect(
        pool.query(
          `INSERT INTO slots (promotion_id, status) VALUES ($1, 'HELD')`,
          [promotionId],
        ),
      ).rejects.toThrow(/slots_claim_matches_status/);
      await expect(
        pool.query(
          `INSERT INTO slots (promotion_id, status) VALUES ($1, 'QUARANTINE')`,
          [promotionId],
        ),
      ).rejects.toThrow(/slots_quarantine_matches_status/);
      // NEEDS_APPROVAL retiene el cupo: exige reclamo. Un estado desconocido no entra.
      await expect(
        pool.query(
          `INSERT INTO slots (promotion_id, status) VALUES ($1, 'NEEDS_APPROVAL')`,
          [promotionId],
        ),
      ).rejects.toThrow(/slots_claim_matches_status/);
      await expect(
        pool.query(
          `INSERT INTO slots (promotion_id, status) VALUES ($1, 'APPROVED')`,
          [promotionId],
        ),
      ).rejects.toThrow(/slots_status_valid/);

      // Un segundo reclamo de la misma persona viola claims_one_per_user, aunque el primero esté FAILED.
      await pool.query(
        `INSERT INTO claims (promotion_id, user_id, status) VALUES ($1, 'u-1', 'FAILED')`,
        [promotionId],
      );
      await expect(
        pool.query(
          `INSERT INTO claims (promotion_id, user_id, status) VALUES ($1, 'u-1', 'PENDING')`,
          [promotionId],
        ),
      ).rejects.toThrow(/claims_one_per_user/);

      // ends_at debe ser posterior a starts_at.
      await expect(
        pool.query(
          `INSERT INTO promotions (name, total_slots, starts_at, ends_at)
           VALUES ('Mal', 1, now(), now())`,
        ),
      ).rejects.toThrow(/promotions_ends_after_starts/);
    } finally {
      await pool.end();
    }
  });

  it('falla si una migración ya aplicada cambió de contenido', async () => {
    const pool = await freshDatabase();
    const dir = await mkdtemp(join(tmpdir(), 'migraciones-'));
    try {
      await writeFile(
        join(dir, '001_prueba.sql'),
        'CREATE TABLE prueba (id int);',
      );
      await runMigrations(pool, dir);

      await writeFile(
        join(dir, '001_prueba.sql'),
        'CREATE TABLE prueba (id bigint);',
      );
      await expect(runMigrations(pool, dir)).rejects.toThrow(MigrationError);
    } finally {
      await pool.end();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('una migración que falla se revierte completa y no queda registrada', async () => {
    const pool = await freshDatabase();
    const dir = await mkdtemp(join(tmpdir(), 'migraciones-'));
    try {
      await writeFile(
        join(dir, '001_rota.sql'),
        'CREATE TABLE a_medias (id int); SELECT * FROM tabla_que_no_existe;',
      );
      await expect(runMigrations(pool, dir)).rejects.toThrow(/001_rota/);

      const { rows } = await pool.query<{ exists: boolean }>(
        `SELECT to_regclass('a_medias') IS NOT NULL AS exists`,
      );
      expect(rows[0]?.exists).toBe(false);
      const applied = await pool.query('SELECT 1 FROM schema_migrations');
      expect(applied.rowCount).toBe(0);
    } finally {
      await pool.end();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('MIGRATIONS_DIR apunta a la carpeta migrations/ del repositorio', () => {
    expect(MIGRATIONS_DIR.replace(/\\/g, '/')).toMatch(/\/migrations$/);
  });
});
