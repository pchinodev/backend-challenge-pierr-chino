import type { Pool, PoolClient } from 'pg';

/**
 * Ejecuta fn dentro de una transacción con un cliente dedicado del pool.
 * Hace COMMIT si fn termina bien y ROLLBACK si lanza; siempre devuelve el cliente al pool.
 *
 * Mientras el cliente está tomado, el pool no escucha sus errores: si Postgres corta la
 * conexión entre dos consultas (un reinicio, una conmutación), el cliente emite 'error'
 * y, sin un listener, eso sería una excepción no capturada que tumba el proceso. Aquí se
 * escucha y la conexión rota se descarta en vez de volver al pool.
 */
export async function withTransaction<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  const onConnectionError = (error: Error) => {
    broken = error;
  };
  client.on('error', onConnectionError);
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
    client.off('error', onConnectionError);
    client.release(broken);
  }
}
