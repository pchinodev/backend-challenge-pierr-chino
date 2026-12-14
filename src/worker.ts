import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';
import { loadConfigOrExit } from './config/config.js';
import { ConfirmationWorker } from './confirmation/confirmation.worker.js';
import { PromotionScheduler } from './scheduler/promotion.scheduler.js';
import { WorkerModule } from './worker.module.js';

async function bootstrap(): Promise<void> {
  const config = loadConfigOrExit();

  const app = await NestFactory.createApplicationContext(
    WorkerModule.forRoot(config),
    {
      bufferLogs: true,
    },
  );
  const logger = app.get(Logger);
  app.useLogger(logger);

  // El bucle de sondeo mantiene vivo el proceso hasta recibir una señal de parada.
  const worker = app.get(ConfirmationWorker);
  worker.start();
  // Fin de cuarentena, barrido de vencimiento y reencolado, en ciclos.
  const scheduler = app.get(PromotionScheduler);
  scheduler.start();

  let stopping = false;
  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    if (stopping) return;
    stopping = true;
    logger.log(`Señal ${signal} recibida: deteniendo el worker`, 'Bootstrap');
    // Deja de tomar mensajes y espera los que están en curso (acotados por el timeout del proveedor).
    await scheduler.stop();
    await worker.stop();
    await app.close();
    process.exit(0);
  };
  process.once('SIGTERM', (signal) => void shutdown(signal));
  process.once('SIGINT', (signal) => void shutdown(signal));

  logger.log(
    `Worker iniciado (concurrencia ${config.workerConcurrency}, sondeo cada ${config.workerPollMs} ms, scheduler cada ${config.schedulerIntervalMs} ms)`,
    'Bootstrap',
  );
}

await bootstrap();
