import type { Pool, PoolClient } from 'pg';

/**
 * Ejecuta fn dentro de una transacción con un cliente dedicado del pool.
 * Hace COMMIT si fn termina bien y ROLLBACK si lanza; siempre devuelve el cliente al pool.
 */
export async function withTransaction<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      // Si ni el ROLLBACK funciona, la conexión está rota: se descarta en vez de reutilizarse.
      broken =
        rollbackError instanceof Error
          ? rollbackError
          : new Error(String(rollbackError));
    }
    throw error;
  } finally {
    client.release(broken);
  }
}
