import { Module } from '@nestjs/common';
import type { Pool } from 'pg';
import { APP_CONFIG } from '../config/config.module.js';
import type { AppConfig } from '../config/config.js';
import { PG_POOL } from '../database/database.module.js';
import { ProviderClient } from '../provider/provider.client.js';
import { ProviderModule } from '../provider/provider.module.js';
import {
  CONFIRMATION_QUEUE,
  type ConfirmationQueue,
} from './confirmation-queue.js';
import { ConfirmationProcessor } from './confirmation.processor.js';
import { ConfirmationRepository } from './confirmation.repository.js';
import { ConfirmationWorker } from './confirmation.worker.js';
import { OutboxConfirmationQueue } from './outbox-confirmation-queue.js';

/**
 * Plazos derivados del timeout del proveedor.
 * - Concesión: cubre hasta dos llamadas por entrega (GET y luego POST) más un margen.
 * - Reserva del mensaje: algo más larga que la concesión, para que un mensaje cuyo
 *   worker murió reaparezca con la concesión ya vencida y no se descarte como duplicado.
 */
export function confirmationTimings(config: AppConfig): {
  leaseMs: number;
  lockMs: number;
} {
  const leaseMs = 2 * config.providerTimeoutMs + 1_000;
  return { leaseMs, lockMs: leaseMs + 1_000 };
}

/** Arma el worker de confirmación con sus piezas (también lo usan las pruebas). */
export function createConfirmationWorker(
  pool: Pool,
  provider: ProviderClient,
  config: AppConfig,
  queue: ConfirmationQueue = new OutboxConfirmationQueue(
    pool,
    confirmationTimings(config).lockMs,
  ),
): ConfirmationWorker {
  const processor = new ConfirmationProcessor(
    queue,
    new ConfirmationRepository(pool),
    provider,
    {
      leaseMs: confirmationTimings(config).leaseMs,
      quarantineMinutes: config.quarantineMinutes,
      retryBaseMs: config.workerRetryBaseMs,
      retryMaxMs: config.workerRetryMaxMs,
      maxUnanswered: config.workerMaxUnanswered,
    },
  );
  return new ConfirmationWorker(queue, processor, {
    concurrency: config.workerConcurrency,
    pollMs: config.workerPollMs,
  });
}

/** Confirmación asíncrona de reclamos con el proveedor (proceso worker). */
@Module({
  imports: [ProviderModule],
  providers: [
    {
      provide: CONFIRMATION_QUEUE,
      inject: [PG_POOL, APP_CONFIG],
      useFactory: (pool: Pool, config: AppConfig): ConfirmationQueue =>
        new OutboxConfirmationQueue(pool, confirmationTimings(config).lockMs),
    },
    {
      provide: ConfirmationWorker,
      inject: [PG_POOL, ProviderClient, APP_CONFIG, CONFIRMATION_QUEUE],
      useFactory: (
        pool: Pool,
        provider: ProviderClient,
        config: AppConfig,
        queue: ConfirmationQueue,
      ) => createConfirmationWorker(pool, provider, config, queue),
    },
  ],
  exports: [ConfirmationWorker],
})
export class ConfirmationModule {}
