import { Logger } from '@nestjs/common';
import type { ConfirmationQueue } from './confirmation-queue.js';
import type { ConfirmationProcessor } from './confirmation.processor.js';

export interface WorkerOptions {
  /** Máximo de mensajes en proceso a la vez (y por tanto de llamadas al proveedor). */
  concurrency: number;
  /** Espera entre sondeos cuando no hay mensajes o no hay capacidad. */
  pollMs: number;
}

/**
 * Bucle del worker: toma mensajes de la cola mientras haya capacidad y procesa
 * cada uno sin esperar a los demás, con a lo sumo `concurrency` en curso.
 */
export class ConfirmationWorker {
  private readonly logger = new Logger(ConfirmationWorker.name);
  private readonly inFlight = new Set<Promise<unknown>>();
  private running = false;
  private loop: Promise<void> | undefined;
  private wake: (() => void) | undefined;

  constructor(
    private readonly queue: ConfirmationQueue,
    private readonly processor: ConfirmationProcessor,
    private readonly options: WorkerOptions,
  ) {}

  /** Mensajes en proceso en este momento. */
  get busy(): number {
    return this.inFlight.size;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.loop = this.run();
  }

  /** Deja de tomar mensajes y espera a que terminen los que están en curso. */
  async stop(): Promise<void> {
    this.running = false;
    this.wake?.();
    await this.loop;
    await Promise.all([...this.inFlight]);
  }

  /** Un sondeo y espera a que se procesen los mensajes tomados. Para pruebas. */
  async tick(): Promise<number> {
    const taken = await this.dispatch();
    await Promise.all([...this.inFlight]);
    return taken;
  }

  private async run(): Promise<void> {
    while (this.running) {
      let taken = 0;
      try {
        taken = await this.dispatch();
      } catch (error) {
        this.logger.error({ err: error }, 'Error al sondear la cola');
      }
      if (!this.running) break;
      if (taken === 0 || this.inFlight.size >= this.options.concurrency) {
        await this.sleep(this.options.pollMs);
      }
    }
  }

  private async dispatch(): Promise<number> {
    const free = this.options.concurrency - this.inFlight.size;
    if (free <= 0) return 0;
    const messages = await this.queue.poll(free);
    for (const message of messages) {
      const task = this.processor.process(message).finally(() => {
        this.inFlight.delete(task);
        // Se liberó capacidad: no hace falta esperar el próximo sondeo.
        this.wake?.();
      });
      this.inFlight.add(task);
    }
    return messages.length;
  }

  /** Espera ms, o menos si se libera capacidad o se pide detener el worker. */
  private sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const timer = setTimeout(done, ms);
      this.wake = done;
      function done(): void {
        clearTimeout(timer);
        resolve();
      }
    }).finally(() => {
      this.wake = undefined;
    });
  }
}
