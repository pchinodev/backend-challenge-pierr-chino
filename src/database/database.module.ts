import {
  Global,
  Inject,
  Logger,
  Module,
  type OnApplicationShutdown,
} from '@nestjs/common';
import pg from 'pg';
import { APP_CONFIG } from '../config/config.module.js';
import type { AppConfig } from '../config/config.js';

export const PG_POOL = Symbol('PG_POOL');

/** Pool de conexiones a PostgreSQL, compartido por toda la aplicación. */
@Global()
@Module({
  providers: [
    {
      provide: PG_POOL,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig): pg.Pool => {
        const pool = new pg.Pool({
          connectionString: config.databaseUrl,
          max: 20,
          connectionTimeoutMillis: 5_000,
          idleTimeoutMillis: 30_000,
        });
        // Un cliente inactivo que pierde la conexión emite 'error'; sin este manejador el proceso cae.
        pool.on('error', (error) => {
          new Logger('Database').error(
            `Error en una conexión inactiva del pool: ${error.message}`,
          );
        });
        return pool;
      },
    },
  ],
  exports: [PG_POOL],
})
export class DatabaseModule implements OnApplicationShutdown {
  constructor(@Inject(PG_POOL) private readonly pool: pg.Pool) {}

  async onApplicationShutdown(): Promise<void> {
    await this.pool.end();
  }
}
