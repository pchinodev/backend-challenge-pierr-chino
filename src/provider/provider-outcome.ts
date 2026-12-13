/**
 * Clasificación de las respuestas del proveedor según provider/api_provider.yaml
 * y la tabla "Contrato del proveedor" de CLAUDE.md. Funciones puras: no hacen I/O.
 */

/** Lo que se observó al llamar al proveedor, antes de interpretarlo. */
export type ProviderResponse =
  | { kind: 'response'; status: number; body: unknown }
  | { kind: 'timeout' }
  | { kind: 'network_error' };

/** Resultado de POST /v1/confirmations. */
export type PostOutcome =
  /** Confirmado (200, o 409 con CONFIRMED). */
  | 'CONFIRMED'
  /** Rechazo de negocio (422, o 409 con REJECTED): el único que lleva a FAILED. */
  | 'REJECTED'
  /** 503: no se registró; reenviar es seguro. */
  | 'RETRYABLE'
  /** 400: error nuestro; no reintentar. */
  | 'NON_RETRYABLE'
  /** Timeout, error de red o respuesta no documentada: consultar con GET. */
  | 'AMBIGUOUS';

/** Resultado de GET /v1/confirmations/{claim_ref}. */
export type GetOutcome =
  | 'CONFIRMED'
  | 'REJECTED'
  /** 404: el proveedor no lo registró; se puede reenviar el POST. */
  | 'NOT_FOUND'
  /** Cualquier otra cosa: no se sabe nada nuevo. */
  | 'UNKNOWN';

type ConfirmationStatus = 'CONFIRMED' | 'REJECTED';

/** Extrae `status` del cuerpo si es CONFIRMED o REJECTED. */
function bodyStatus(body: unknown): ConfirmationStatus | null {
  if (typeof body !== 'object' || body === null) return null;
  const status = (body as { status?: unknown }).status;
  return status === 'CONFIRMED' || status === 'REJECTED' ? status : null;
}

export function classifyPostResponse(response: ProviderResponse): PostOutcome {
  if (response.kind !== 'response') return 'AMBIGUOUS';

  switch (response.status) {
    case 200:
      // Un 200 que no dice CONFIRMED no es confiable: se resuelve con el GET.
      return bodyStatus(response.body) === 'CONFIRMED'
        ? 'CONFIRMED'
        : 'AMBIGUOUS';
    case 422:
      return 'REJECTED';
    case 409:
      // El claim_ref ya estaba registrado: vale el estado que devuelve.
      return bodyStatus(response.body) ?? 'AMBIGUOUS';
    case 503:
      return 'RETRYABLE';
    case 400:
      return 'NON_RETRYABLE';
    default:
      // Un código no documentado nunca produce FAILED (invariante 7).
      return 'AMBIGUOUS';
  }
}

export function classifyGetResponse(response: ProviderResponse): GetOutcome {
  if (response.kind !== 'response') return 'UNKNOWN';
  if (response.status === 404) return 'NOT_FOUND';
  if (response.status === 200) return bodyStatus(response.body) ?? 'UNKNOWN';
  return 'UNKNOWN';
}
