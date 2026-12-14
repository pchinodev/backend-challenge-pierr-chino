import { Module } from '@nestjs/common';
import type { Pool } from 'pg';
import { WaitlistRepository } from '../claims/waitlist.repository.js';
import { APP_CONFIG } from '../config/config.module.js';
import type { AppConfig } from '../config/config.js';
import { ConfirmationRepository } from '../confirmation/confirmation.repository.js';
import { PG_POOL } from '../database/database.module.js';
import {
  PromotionScheduler,
  STALE_PENDING_MS,
  type SchedulerOptions,
} from './promotion.scheduler.js';

/** Arma el scheduler con sus piezas (también lo usan las pruebas). */
export function createPromotionScheduler(
  pool: Pool,
  config: AppConfig,
  overrides: Partial<SchedulerOptions> = {},
): PromotionScheduler {
  return new PromotionScheduler(
    new WaitlistRepository(pool),
    new ConfirmationRepository(pool),
    {
      intervalMs: config.schedulerIntervalMs,
      stalePendingMs: STALE_PENDING_MS,
      ...overrides,
    },
  );
}

/** Scheduler del proceso worker: fin de cuarentena, vencimiento y reencolado. */
@Module({
  providers: [
    {
      provide: PromotionScheduler,
      inject: [PG_POOL, APP_CONFIG],
      useFactory: (pool: Pool, config: AppConfig) =>
        createPromotionScheduler(pool, config),
    },
  ],
  exports: [PromotionScheduler],
})
export class SchedulerModule {}
