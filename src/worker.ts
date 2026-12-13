import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';
import { loadConfigOrExit } from './config/config.js';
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

  // Por ahora el worker solo arranca y espera; el consumo del outbox llega en un paso posterior.
  // El temporizador mantiene vivo el proceso hasta recibir una señal de parada.
  const keepAlive = setInterval(() => undefined, 60_000);

  let stopping = false;
  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    if (stopping) return;
    stopping = true;
    logger.log(`Señal ${signal} recibida: deteniendo el worker`, 'Bootstrap');
    clearInterval(keepAlive);
    await app.close();
    process.exit(0);
  };
  process.once('SIGTERM', (signal) => void shutdown(signal));
  process.once('SIGINT', (signal) => void shutdown(signal));

  logger.log(
    `Worker iniciado (concurrencia ${config.workerConcurrency}, sondeo cada ${config.workerPollMs} ms)`,
    'Bootstrap',
  );
}

await bootstrap();
