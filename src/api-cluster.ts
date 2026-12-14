import type { Worker } from 'node:cluster';

/** Lo mínimo de node:cluster que usa el supervisor; las pruebas lo reemplazan. */
export interface ClusterLike {
  fork(): Worker;
  on(
    event: 'exit',
    listener: (worker: Worker, code: number, signal: string) => void,
  ): unknown;
  readonly workers?: NodeJS.Dict<Worker>;
}

export interface SupervisorLogger {
  info(message: string): void;
  error(message: string): void;
}

export interface SupervisorOptions {
  workers: number;
  /** Espera antes de reemplazar un proceso que murió, para no entrar en un bucle de caídas. */
  restartDelayMs?: number;
}

/**
 * Proceso primario de la API cuando API_WORKERS > 1: crea los procesos hijos, que
 * comparten el puerto, reemplaza al que muera y, al apagarse, les pasa SIGTERM y espera
 * a que terminen (cada hijo cierra sus conexiones con los shutdown hooks de Nest).
 * No atiende HTTP ni toca la base; las migraciones ya corrieron antes de llamarlo.
 */
export class ApiSupervisor {
  private shuttingDown = false;
  private readonly restartDelayMs: number;

  constructor(
    private readonly cluster: ClusterLike,
    private readonly options: SupervisorOptions,
    private readonly logger: SupervisorLogger,
  ) {
    this.restartDelayMs = options.restartDelayMs ?? 1_000;
  }

  start(): void {
    this.cluster.on('exit', (worker, code, signal) => {
      if (this.shuttingDown) return;
      this.logger.error(
        `Proceso de la API ${worker.process.pid} terminó (código ${code}, señal ${signal}); se reemplaza`,
      );
      setTimeout(() => {
        if (!this.shuttingDown) this.cluster.fork();
      }, this.restartDelayMs).unref();
    });
    for (let i = 0; i < this.options.workers; i++) this.cluster.fork();
    this.logger.info(`API con ${this.options.workers} procesos`);
  }

  /** Pasa SIGTERM a los hijos y resuelve cuando todos terminaron. */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    const alive = Object.values(this.cluster.workers ?? {}).filter(
      (w): w is Worker => w !== undefined && !w.isDead(),
    );
    await Promise.all(
      alive.map(
        (worker) =>
          new Promise<void>((resolve) => {
            worker.once('exit', () => resolve());
            worker.process.kill('SIGTERM');
          }),
      ),
    );
  }
}
