import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import pg from 'pg';

/** Postgres efímero para pruebas de integración, con la misma versión que el compose. */
export async function startPostgres(): Promise<{
  container: StartedPostgreSqlContainer;
  pool: pg.Pool;
  stop: () => Promise<void>;
}> {
  const container = await new PostgreSqlContainer('postgres:17-alpine').start();
  const pool = new pg.Pool({
    connectionString: container.getConnectionUri(),
    max: 10,
  });
  return {
    container,
    pool,
    stop: async () => {
      await pool.end();
      await container.stop();
    },
  };
}
