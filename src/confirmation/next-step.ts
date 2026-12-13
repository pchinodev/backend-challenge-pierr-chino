/** Último intento registrado en claim_attempts para un reclamo. */
export interface LastAttempt {
  kind: 'POST' | 'GET';
  outcome: string;
}

/**
 * Qué llamada hacer al proveedor en esta entrega, según el último intento.
 * Tras un resultado ambiguo (timeout, error de red, respuesta no documentada) no se
 * sabe si el proveedor registró el claim_ref: se consulta con GET antes de reenviar.
 * Se deduce de claim_attempts, así sobrevive a reinicios del worker.
 */
export function nextStep(last: LastAttempt | undefined): 'POST' | 'GET' {
  if (!last) return 'POST';
  if (last.kind === 'POST' && last.outcome === 'AMBIGUOUS') return 'GET';
  if (last.kind === 'GET' && last.outcome === 'UNKNOWN') return 'GET';
  return 'POST';
}
