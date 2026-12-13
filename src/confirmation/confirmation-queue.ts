/** Token de inyección del puerto ConfirmationQueue. */
export const CONFIRMATION_QUEUE = Symbol('CONFIRMATION_QUEUE');

/** Pedido de confirmar un reclamo con el proveedor (mensaje ConfirmClaim). */
export interface ConfirmationMessage {
  /** Id del mensaje en la cola. */
  id: string;
  claimId: string;
  userId: string;
  promotionId: string;
  /** Veces que se entregó este mensaje, contando la actual (desde 1). */
  deliveries: number;
}

/**
 * Puerto de la cola de confirmaciones. Fase 1: tabla outbox en Postgres.
 * Fase 2 (opcional): RabbitMQ, detrás de esta misma interfaz.
 */
export interface ConfirmationQueue {
  /** Toma hasta max mensajes disponibles y los reserva para este consumidor. */
  poll(max: number): Promise<ConfirmationMessage[]>;
  /** El mensaje quedó resuelto: no se vuelve a entregar. */
  ack(message: ConfirmationMessage): Promise<void>;
  /** Devuelve el mensaje a la cola para entregarlo de nuevo tras delayMs. */
  retryLater(
    message: ConfirmationMessage,
    delayMs: number,
    reason: string,
  ): Promise<void>;
  /** Aparta el mensaje: no se vuelve a entregar y queda para revisión. */
  deadLetter(message: ConfirmationMessage, reason: string): Promise<void>;
}
