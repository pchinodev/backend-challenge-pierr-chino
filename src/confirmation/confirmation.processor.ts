import { Logger } from '@nestjs/common';
import type { ProviderClient } from '../provider/provider.client.js';
import { backoffDelay } from './backoff.js';
import type {
  ConfirmationMessage,
  ConfirmationQueue,
} from './confirmation-queue.js';
import type { ConfirmationRepository } from './confirmation.repository.js';
import { nextStep } from './next-step.js';

export interface ProcessorOptions {
  /** Duración de la concesión sobre el reclamo (invariante 5). */
  leaseMs: number;
  quarantineMinutes: number;
  retryBaseMs: number;
  retryMaxMs: number;
}

/** Qué hacer con el mensaje después de hablar con el proveedor. */
type Decision =
  | { kind: 'CONFIRMED' }
  | { kind: 'REJECTED' }
  | { kind: 'RETRY'; reason: string }
  | { kind: 'REVIEW'; reason: string };

/** Resultado de procesar un mensaje; útil para logs y pruebas. */
export type ProcessResult =
  'CONFIRMED' | 'REJECTED' | 'RETRY' | 'REVIEW' | 'DUPLICATE' | 'ERROR';

/**
 * Procesa un mensaje ConfirmClaim aplicando la tabla "Contrato del proveedor".
 * Un error técnico nunca produce FAILED (invariante 7): solo un rechazo de negocio.
 */
export class ConfirmationProcessor {
  private readonly logger = new Logger(ConfirmationProcessor.name);

  constructor(
    private readonly queue: ConfirmationQueue,
    private readonly repository: ConfirmationRepository,
    private readonly provider: ProviderClient,
    private readonly options: ProcessorOptions,
  ) {}

  async process(message: ConfirmationMessage): Promise<ProcessResult> {
    const { claimId } = message;
    try {
      if (!(await this.repository.winLease(claimId, this.options.leaseMs))) {
        // Otro worker lo está procesando o el reclamo ya no está PENDING: duplicado.
        await this.queue.ack(message);
        this.logger.debug(
          { claim_id: claimId },
          'Mensaje duplicado descartado',
        );
        return 'DUPLICATE';
      }

      const decision = await this.callProvider(message);
      return await this.settle(message, decision);
    } catch (error) {
      // Falla nuestra (p. ej. Postgres): el mensaje vuelve cuando vence su reserva.
      this.logger.error(
        { claim_id: claimId, err: error },
        'Error procesando la confirmación; se reintentará',
      );
      await this.repository.releaseLease(claimId).catch(() => undefined);
      return 'ERROR';
    }
  }

  private async callProvider(message: ConfirmationMessage): Promise<Decision> {
    const { claimId } = message;

    if (nextStep(await this.repository.lastAttempt(claimId)) === 'GET') {
      // El POST anterior fue ambiguo: primero se pregunta si el proveedor lo registró.
      const get = await this.provider.getConfirmation(claimId);
      await this.repository.recordAttempt(claimId, 'GET', get);
      switch (get.outcome) {
        case 'CONFIRMED':
          return { kind: 'CONFIRMED' };
        case 'REJECTED':
          return { kind: 'REJECTED' };
        case 'UNKNOWN':
          return { kind: 'RETRY', reason: describe('GET', get) };
        case 'NOT_FOUND':
          // No lo registró: reenviar el POST es seguro.
          break;
      }
    }

    const post = await this.provider.confirm({
      claimRef: claimId,
      userId: message.userId,
      promoId: message.promotionId,
    });
    await this.repository.recordAttempt(claimId, 'POST', post);
    switch (post.outcome) {
      case 'CONFIRMED':
        return { kind: 'CONFIRMED' };
      case 'REJECTED':
        return { kind: 'REJECTED' };
      case 'RETRYABLE':
      case 'AMBIGUOUS':
        return { kind: 'RETRY', reason: describe('POST', post) };
      case 'NON_RETRYABLE':
        return { kind: 'REVIEW', reason: describe('POST', post) };
    }
  }

  private async settle(
    message: ConfirmationMessage,
    decision: Decision,
  ): Promise<ProcessResult> {
    const { claimId } = message;
    switch (decision.kind) {
      case 'CONFIRMED':
        await this.repository.confirm(claimId);
        await this.queue.ack(message);
        this.logger.log({ claim_id: claimId }, 'Reclamo confirmado');
        return 'CONFIRMED';

      case 'REJECTED':
        await this.repository.reject(claimId, this.options.quarantineMinutes);
        await this.queue.ack(message);
        this.logger.log(
          { claim_id: claimId },
          'Reclamo rechazado por el proveedor; cupo en cuarentena',
        );
        return 'REJECTED';

      case 'RETRY': {
        const delayMs = backoffDelay(
          message.deliveries,
          this.options.retryBaseMs,
          this.options.retryMaxMs,
        );
        await this.repository.releaseLease(claimId);
        await this.queue.retryLater(message, delayMs, decision.reason);
        this.logger.warn(
          {
            claim_id: claimId,
            deliveries: message.deliveries,
            delay_ms: delayMs,
            reason: decision.reason,
          },
          'Confirmación sin resultado; se reintentará',
        );
        return 'RETRY';
      }

      case 'REVIEW':
        await this.repository.markNeedsReview(claimId);
        await this.queue.deadLetter(message, decision.reason);
        this.logger.error(
          { claim_id: claimId, reason: decision.reason },
          'El proveedor rechazó la petición como inválida; mensaje apartado para revisión',
        );
        return 'REVIEW';
    }
  }
}

function describe(
  kind: 'POST' | 'GET',
  result: { httpStatus: number | null; outcome: string; error?: string },
): string {
  const status = result.httpStatus ?? 'sin respuesta';
  const detail = result.error ? `: ${result.error}` : '';
  return `${kind} ${status} (${result.outcome})${detail}`;
}
