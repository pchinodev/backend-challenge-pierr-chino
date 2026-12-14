import { Logger } from '@nestjs/common';
import type { WaitlistRepository } from '../claims/waitlist.repository.js';
import type { ConfirmationRepository } from '../confirmation/confirmation.repository.js';

/** Umbral sin actividad a partir del cual un PENDING se reencola: 5 minutos. */
export const STALE_PENDING_MS = 5 * 60_000;

export interface SchedulerOptions {
  /** Espera entre el fin de un ciclo y el inicio del siguiente. */
  intervalMs: number;
  /** Antigüedad mínima sin actividad para reencolar un PENDING. */
  stalePendingMs: number;
}

/** Lo que hizo un ciclo; útil para logs y pruebas. */
export interface CycleResult {
  reassigned: number;
  freed: number;
  /** Cupos FREE entregados a la lista de espera (tras el rollback de un reclamo). */
  filled: number;
  expired: number;
  requeued: number;
}

type WaitlistPort = Pick<
  WaitlistRepository,
  | 'expiredQuarantineSlots'
  | 'releaseQuarantinedSlot'
  | 'promotionsWithFreeSlotsAndWaitlist'
  | 'fillFreeSlots'
  | 'expireWaitlists'
>;
type RequeuePort = Pick<ConfirmationRepository, 'requeueStalePending'>;

/**
 * Tareas periódicas del proceso worker. Cada ciclo:
 * 1. Fin de cuarentena (invariante 4): reasigna el cupo a la cabeza de la lista de
 *    espera o lo deja FREE. Va antes que el barrido para que "vencida → FREE sin
 *    reasignar" lo decida la verificación de vigencia de la propia reasignación.
 * 2. Cupos FREE con gente en espera (tras el rollback de un reclamo): se dan a la
 *    lista en orden de llegada, para que un reclamo nuevo no se salte la fila.
 * 3. Barrido de vencimiento (invariante 8): WAITLISTED de promociones vencidas a FAILED.
 * 4. Reencolado de PENDING sin actividad y sin needs_review.
 * Los ciclos nunca se superponen; un error se registra y el ciclo siguiente reintenta.
 */
export class PromotionScheduler {
  private readonly logger = new Logger(PromotionScheduler.name);
  private running = false;
  private loop: Promise<void> | undefined;
  private wake: (() => void) | undefined;

  constructor(
    private readonly waitlist: WaitlistPort,
    private readonly confirmations: RequeuePort,
    private readonly options: SchedulerOptions,
  ) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    this.loop = this.run();
  }

  /** Deja de programar ciclos y espera a que termine el que está en curso. */
  async stop(): Promise<void> {
    this.running = false;
    this.wake?.();
    await this.loop;
  }

  /** Un ciclo completo. Lo usa el bucle y, paso a paso, las pruebas. */
  async runCycle(): Promise<CycleResult> {
    const result: CycleResult = {
      reassigned: 0,
      freed: 0,
      filled: 0,
      expired: 0,
      requeued: 0,
    };

    for (const {
      slotId,
      promotionId,
    } of await this.waitlist.expiredQuarantineSlots()) {
      const released = await this.waitlist.releaseQuarantinedSlot(
        slotId,
        promotionId,
      );
      if (released.kind === 'REASSIGNED') {
        result.reassigned++;
        this.logger.log(
          {
            promotion_id: promotionId,
            slot_id: slotId,
            claim_id: released.claimId,
          },
          'Fin de cuarentena: cupo reasignado al primero en espera',
        );
      } else if (released.kind === 'FREED') {
        result.freed++;
        this.logger.log(
          { promotion_id: promotionId, slot_id: slotId },
          'Fin de cuarentena: cupo libre',
        );
      }
    }

    for (const promotionId of await this.waitlist.promotionsWithFreeSlotsAndWaitlist()) {
      for (const { slotId, claimId } of await this.waitlist.fillFreeSlots(
        promotionId,
      )) {
        result.filled++;
        this.logger.warn(
          { promotion_id: promotionId, slot_id: slotId, claim_id: claimId },
          'Cupo libre con gente en espera: asignado al primero de la lista',
        );
      }
    }

    for (const {
      promotionId,
      expired,
    } of await this.waitlist.expireWaitlists()) {
      result.expired += expired;
      this.logger.log(
        { promotion_id: promotionId, expired },
        'Promoción vencida: reclamos en espera pasan a FAILED',
      );
    }

    const requeued = await this.confirmations.requeueStalePending(
      this.options.stalePendingMs,
    );
    result.requeued = requeued.length;
    for (const { claimId, promotionId } of requeued) {
      this.logger.warn(
        { promotion_id: promotionId, claim_id: claimId },
        'PENDING sin actividad: mensaje de confirmación reencolado',
      );
    }

    return result;
  }

  private async run(): Promise<void> {
    while (this.running) {
      try {
        await this.runCycle();
      } catch (error) {
        this.logger.error(
          { err: error },
          'Error en el ciclo del scheduler; se reintentará',
        );
      }
      if (!this.running) break;
      await this.sleep(this.options.intervalMs);
    }
  }

  /** Espera ms, o menos si se pide detener el scheduler. */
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
