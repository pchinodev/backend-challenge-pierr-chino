import { EventEmitter } from 'node:events';
import type { Pool, PoolClient } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { withTransaction } from './transaction.js';

function fakePool(options: { failOn?: string } = {}) {
  const statements: string[] = [];
  // Como un cliente de pg: emite 'error' si la conexión se corta.
  const client = Object.assign(new EventEmitter(), {
    query: vi.fn((sql: string) => {
      statements.push(sql);
      if (sql === options.failOn)
        return Promise.reject(new Error(`falló ${sql}`));
      return Promise.resolve({ rows: [] });
    }),
    release: vi.fn(),
  });
  const pool = { connect: vi.fn(() => Promise.resolve(client)) };
  return { pool: pool as unknown as Pool, client, statements };
}

describe('withTransaction', () => {
  it('hace COMMIT y devuelve el resultado cuando fn termina bien', async () => {
    const { pool, client, statements } = fakePool();

    const result = await withTransaction(pool, async (tx: PoolClient) => {
      await tx.query('SELECT 1');
      return 42;
    });

    expect(result).toBe(42);
    expect(statements).toEqual(['BEGIN', 'SELECT 1', 'COMMIT']);
    expect(client.release).toHaveBeenCalledWith(undefined);
  });

  it('hace ROLLBACK y relanza el error cuando fn lanza', async () => {
    const { pool, client, statements } = fakePool();

    await expect(
      withTransaction(pool, () =>
        Promise.reject(new Error('fallo de negocio')),
      ),
    ).rejects.toThrow('fallo de negocio');

    expect(statements).toEqual(['BEGIN', 'ROLLBACK']);
    expect(client.release).toHaveBeenCalledWith(undefined);
  });

  it('descarta la conexión si el ROLLBACK también falla', async () => {
    const { pool, client } = fakePool({ failOn: 'ROLLBACK' });

    await expect(
      withTransaction(pool, () =>
        Promise.reject(new Error('fallo de negocio')),
      ),
    ).rejects.toThrow('fallo de negocio');

    expect(client.release).toHaveBeenCalledWith(expect.any(Error));
  });

  it('hace ROLLBACK si falla el COMMIT', async () => {
    const { pool, statements } = fakePool({ failOn: 'COMMIT' });

    await expect(
      withTransaction(pool, () => Promise.resolve(1)),
    ).rejects.toThrow('falló COMMIT');

    expect(statements).toEqual(['BEGIN', 'COMMIT', 'ROLLBACK']);
  });

  it('si la conexión se corta con el cliente tomado, no lanza una excepción no capturada y descarta la conexión', async () => {
    const { pool, client } = fakePool();
    const cut = new Error(
      'terminating connection due to administrator command',
    );

    // Sin listener, emit('error') lanzaría aquí mismo, como una excepción no capturada.
    const result = await withTransaction(pool, () => {
      client.emit('error', cut);
      return Promise.resolve('ok');
    });

    expect(result).toBe('ok');
    expect(client.release).toHaveBeenCalledWith(cut);
    // El listener se quita al devolver el cliente: no se acumulan entre transacciones.
    expect(client.listenerCount('error')).toBe(0);
  });
});
