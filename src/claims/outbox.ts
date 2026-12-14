import type { PoolClient } from 'pg';

/** Tipo del mensaje que pide confirmar un reclamo con el proveedor. */
export const CONFIRM_CLAIM_MESSAGE = 'ConfirmClaim';

export interface ConfirmClaimPayload {
  claimId: string;
  userId: string;
  promotionId: string;
}

/**
 * Escribe el mensaje ConfirmClaim de un reclamo PENDING en el outbox.
 * Debe correr en la misma transacción que deja el reclamo PENDING: así el mensaje
 * existe si y solo si el cambio de estado hizo commit.
 */
export async function enqueueConfirmation(
  client: PoolClient,
  { claimId, userId, promotionId }: ConfirmClaimPayload,
): Promise<void> {
  await client.query(
    `INSERT INTO outbox (claim_id, type, payload)
     VALUES ($1, $2, jsonb_build_object(
       'claim_id', $1::uuid, 'user_id', $3::text, 'promotion_id', $4::uuid))`,
    [claimId, CONFIRM_CLAIM_MESSAGE, userId, promotionId],
  );
}
