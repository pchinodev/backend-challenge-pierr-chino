import 'reflect-metadata';
import cluster from 'node:cluster';
import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';
import pg, { type Pool } from 'pg';
import { pino } from 'pino';
import { ApiSupervisor } from './api-cluster.js';
import { AppModule } from './app.module.js';
import { configureApp } from './app.setup.js';
import { type AppConfig, loadConfigOrExit } from './config/config.js';
import { PG_POOL } from './database/database.module.js';
import { runMigrations } from './database/migrator.js';

/** Un proceso de la API: Nest escuchando en el puerto (compartido si hay varios). */
async function bootstrap(config: AppConfig, migrate: boolean): Promise<void> {
  const app = await NestFactory.create(AppModule.forRoot(config), {
    bufferLogs: true,
  });
  const logger = app.get(Logger);
  app.useLogger(logger);

  // El esquema queda al día antes de aceptar tráfico; si una migración falla, la API no arranca.
  if (migrate) {
    await runMigrations(app.get<Pool>(PG_POOL), undefined, {
      log: (message) => logger.log(message, 'Migrator'),
    });
  }

  configureApp(app);
  app.enableShutdownHooks();

  await app.listen(config.port);
  logger.log(`API escuchando en el puerto ${config.port}`, 'Bootstrap');
}

/**
 * Primario con API_WORKERS > 1: un solo hilo de Node no alcanza para el pico
 * (cada reclamo valida, registra y habla varias veces con Postgres), así que se
 * reparte entre varios procesos. Las migraciones corren aquí una sola vez, antes
 * de crear los hijos, para que ninguno acepte tráfico con el esquema viejo.
 */
async function primary(config: AppConfig): Promise<void> {
  const logger = pino({ level: config.logLevel, base: { service: 'api' } });

  const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 1 });
  pool.on('error', () => undefined);
  try {
    await runMigrations(pool, undefined, {
      log: (message) => logger.info({ context: 'Migrator' }, message),
    });
  } finally {
    await pool.end();
  }

  const supervisor = new ApiSupervisor(
    cluster,
    { workers: config.apiWorkers },
    {
      info: (message) => logger.info({ context: 'Cluster' }, message),
      error: (message) => logger.error({ context: 'Cluster' }, message),
    },
  );
  supervisor.start();

  const stop = () => {
    void supervisor.shutdown().then(() => process.exit(0));
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

const config = loadConfigOrExit();
if (config.apiWorkers > 1 && cluster.isPrimary) {
  await primary(config);
} else {
  await bootstrap(config, cluster.isPrimary);
}
