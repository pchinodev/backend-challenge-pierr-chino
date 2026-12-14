/**
 * Qué pasa con un cupo cuya cuarentena terminó (CU-12, CU-13 y CU-15).
 * - REASSIGN: la promoción sigue vigente y hay alguien en espera: el cupo pasa a la
 *   cabeza de la lista, que queda PENDING sin volver a reclamar.
 * - FREE: nadie espera, o la promoción ya venció (tras el vencimiento no se reasigna).
 */
export type QuarantineDecision = 'REASSIGN' | 'FREE';

export function quarantineDecision(input: {
  /** La promoción sigue vigente (now() < ends_at) en la transacción. */
  active: boolean;
  /** Hay un reclamo WAITLISTED a la cabeza de la lista. */
  hasHead: boolean;
}): QuarantineDecision {
  return input.active && input.hasHead ? 'REASSIGN' : 'FREE';
}
