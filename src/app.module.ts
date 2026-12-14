import { type DynamicModule, Module } from '@nestjs/common';
import { ClaimsModule } from './claims/claims.module.js';
import type { AppConfig } from './config/config.js';
import { ConfigModule } from './config/config.module.js';
import { DatabaseModule } from './database/database.module.js';
import { HealthController } from './health/health.controller.js';
import { LoggingModule } from './logging/logging.module.js';
import { PromotionsModule } from './promotions/promotions.module.js';
import { WebController } from './web/web.controller.js';

/** Módulo raíz de la API HTTP. */
@Module({})
export class AppModule {
  static forRoot(config: AppConfig): DynamicModule {
    return {
      module: AppModule,
      imports: [
        ConfigModule.forRoot(config),
        LoggingModule.forRoot(config, 'api'),
        DatabaseModule,
        PromotionsModule,
        ClaimsModule,
      ],
      controllers: [HealthController, WebController],
    };
  }
}
