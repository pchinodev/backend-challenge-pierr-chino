import { ServiceUnavailableException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { describe, expect, it, vi } from 'vitest';
import { PG_POOL } from '../database/database.module.js';
import { HealthController } from './health.controller.js';

async function controllerWith(query: () => Promise<unknown>) {
  const moduleRef = await Test.createTestingModule({
    controllers: [HealthController],
    providers: [{ provide: PG_POOL, useValue: { query: vi.fn(query) } }],
  }).compile();
  return moduleRef.get(HealthController);
}

describe('HealthController', () => {
  it('live responde ok sin consultar la base', async () => {
    const query = vi.fn();
    const controller = await controllerWith(query);
    expect(controller.live()).toEqual({ status: 'ok' });
    expect(query).not.toHaveBeenCalled();
  });

  it('ready responde ok cuando la base contesta', async () => {
    const controller = await controllerWith(() =>
      Promise.resolve({ rows: [{}] }),
    );
    await expect(controller.ready()).resolves.toEqual({
      status: 'ok',
      database: 'up',
    });
  });

  it('ready responde 503 cuando la base no contesta', async () => {
    const controller = await controllerWith(() =>
      Promise.reject(new Error('ECONNREFUSED')),
    );
    await expect(controller.ready()).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });
});
