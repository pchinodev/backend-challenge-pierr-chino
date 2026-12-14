import { type DynamicModule, Module } from '@nestjs/common';
import { ConfirmationModule } from './confirmation/confirmation.module.js';
import type { AppConfig } from './config/config.js';
import { ConfigModule } from './config/config.module.js';
import { DatabaseModule } from './database/database.module.js';
import { LoggingModule } from './logging/logging.module.js';
import { ProviderModule } from './provider/provider.module.js';
import { SchedulerModule } from './scheduler/scheduler.module.js';

/** Módulo raíz del proceso worker (sin servidor HTTP). */
@Module({})
export class WorkerModule {
  static forRoot(config: AppConfig): DynamicModule {
    return {
      module: WorkerModule,
      imports: [
        ConfigModule.forRoot(config),
        LoggingModule.forRoot(config, 'worker'),
        DatabaseModule,
        ProviderModule,
        ConfirmationModule,
        SchedulerModule,
      ],
    };
  }
}
