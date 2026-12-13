import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { Pool, PoolClient } from 'pg';

/** Carpeta migrations/ en la raíz: vale desde src/ (pruebas) y desde dist/ (imagen). */
export const MIGRATIONS_DIR = resolve(
  import.meta.dirname,
  '..',
  '..',
  'migrations',
);

/** Clave del candado consultivo que serializa las migraciones entre réplicas. */
export const MIGRATION_LOCK_KEY = 727_100_001;

const MIGRATION_FILE = /^\d{3,}_[\w-]+\.sql$/;

export interface MigrationLogger {
  log(message: string): void;
}

export interface Migration {
  version: string;
  sql: string;
  checksum: string;
}

export class MigrationError extends Error {
  override name = 'MigrationError';
}

/** Lee las migraciones de la carpeta, ordenadas por nombre (prefijo numérico). */
export async function readMigrations(dir: string): Promise<Migration[]> {
  const files = (await readdir(dir))
    .filter((f) => MIGRATION_FILE.test(f))
    .sort();
  return Promise.all(
    files.map(async (file) => {
      const sql = await readFile(join(dir, file), 'utf8');
      return {
        version: file.replace(/\.sql$/, ''),
        sql,
        checksum: createHash('sha256').update(sql).digest('hex'),
      };
    }),
  );
}

/**
 * Aplica las migraciones pendientes, cada una en su propia transacción.
 * Un candado consultivo de sesión impide que dos réplicas migren a la vez: la segunda
 * espera y luego encuentra todo aplicado. Falla si una migración ya aplicada cambió.
 * Devuelve las versiones aplicadas en esta ejecución.
 */
export async function runMigrations(
  pool: Pool,
  dir: string = MIGRATIONS_DIR,
  logger?: MigrationLogger,
): Promise<string[]> {
  const migrations = await readMigrations(dir);
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
    try {
      return await applyPending(client, migrations, logger);
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]);
    }
  } finally {
    client.release();
  }
}

async function applyPending(
  client: PoolClient,
  migrations: Migration[],
  logger?: MigrationLogger,
): Promise<string[]> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version    text        PRIMARY KEY,
      checksum   text        NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);

  const { rows } = await client.query<{ version: string; checksum: string }>(
    'SELECT version, checksum FROM schema_migrations',
  );
  const applied = new Map(rows.map((r) => [r.version, r.checksum]));

  const pending: Migration[] = [];
  for (const migration of migrations) {
    const checksum = applied.get(migration.version);
    if (checksum === undefined) {
      pending.push(migration);
    } else if (checksum !== migration.checksum) {
      throw new MigrationError(
        `La migración ${migration.version} ya está aplicada pero su contenido cambió. ` +
          'No se editan migraciones aplicadas: crea una nueva.',
      );
    }
  }

  for (const migration of pending) {
    await client.query('BEGIN');
    try {
      await client.query(migration.sql);
      await client.query(
        'INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)',
        [migration.version, migration.checksum],
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      const detail = error instanceof Error ? error.message : String(error);
      throw new MigrationError(
        `Falló la migración ${migration.version}: ${detail}`,
        {
          cause: error,
        },
      );
    }
    logger?.log(`Migración aplicada: ${migration.version}`);
  }

  if (pending.length === 0)
    logger?.log('Esquema al día: no hay migraciones pendientes');
  return pending.map((m) => m.version);
}
