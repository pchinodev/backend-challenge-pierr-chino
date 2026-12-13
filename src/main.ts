import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';
import type { Pool } from 'pg';
import { AppModule } from './app.module.js';
import { configureApp } from './app.setup.js';
import { loadConfigOrExit } from './config/config.js';
import { PG_POOL } from './database/database.module.js';
import { runMigrations } from './database/migrator.js';

async function bootstrap(): Promise<void> {
  const config = loadConfigOrExit();

  const app = await NestFactory.create(AppModule.forRoot(config), {
    bufferLogs: true,
  });
  const logger = app.get(Logger);
  app.useLogger(logger);

  // El esquema queda al día antes de aceptar tráfico; si una migración falla, la API no arranca.
  await runMigrations(app.get<Pool>(PG_POOL), undefined, {
    log: (message) => logger.log(message, 'Migrator'),
  });

  configureApp(app);
  app.enableShutdownHooks();

  await app.listen(config.port);
  logger.log(`API escuchando en el puerto ${config.port}`, 'Bootstrap');
}

await bootstrap();
