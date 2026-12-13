import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { APP_CONFIG } from '../config/config.module.js';
import type { AppConfig } from '../config/config.js';
import {
  classifyGetResponse,
  classifyPostResponse,
  type GetOutcome,
  type PostOutcome,
  type ProviderResponse,
} from './provider-outcome.js';

/** Permite reemplazar fetch en pruebas. */
export const PROVIDER_FETCH = Symbol('PROVIDER_FETCH');

export interface ConfirmationRequest {
  /** Id del reclamo (UUID). */
  claimRef: string;
  userId: string;
  promoId: string;
}

export interface ProviderCallResult<O> {
  outcome: O;
  /** Código HTTP, o null si no hubo respuesta (timeout o error de red). */
  httpStatus: number | null;
  durationMs: number;
  /** Motivo cuando no hubo respuesta o el cuerpo no era JSON. */
  error?: string;
}

/**
 * Cliente HTTP del proveedor. Nunca lanza: toda falla queda clasificada en el
 * resultado, para que el worker decida y registre el intento.
 */
@Injectable()
export class ProviderClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly logger = new Logger(ProviderClient.name);

  constructor(
    @Inject(APP_CONFIG) config: AppConfig,
    @Optional() @Inject(PROVIDER_FETCH) fetchFn?: typeof fetch,
  ) {
    this.baseUrl = config.providerUrl;
    this.timeoutMs = config.providerTimeoutMs;
    this.fetchFn = fetchFn ?? globalThis.fetch.bind(globalThis);
  }

  /** POST /v1/confirmations */
  async confirm(
    request: ConfirmationRequest,
  ): Promise<ProviderCallResult<PostOutcome>> {
    const call = await this.call(`${this.baseUrl}/v1/confirmations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        claim_ref: request.claimRef,
        user_id: request.userId,
        promo_id: request.promoId,
      }),
    });
    const outcome = classifyPostResponse(call.response);
    if (outcome === 'AMBIGUOUS') this.logUndocumented('POST', call);
    return { ...call, outcome };
  }

  /** GET /v1/confirmations/{claim_ref} */
  async getConfirmation(
    claimRef: string,
  ): Promise<ProviderCallResult<GetOutcome>> {
    const call = await this.call(
      `${this.baseUrl}/v1/confirmations/${encodeURIComponent(claimRef)}`,
      { method: 'GET' },
    );
    const outcome = classifyGetResponse(call.response);
    if (outcome === 'UNKNOWN') this.logUndocumented('GET', call);
    return { ...call, outcome };
  }

  /**
   * Una respuesta fuera del contrato se registra como error (UT-04); el timeout y
   * el error de red son fallas técnicas esperadas y los registra el worker.
   */
  private logUndocumented(
    method: 'POST' | 'GET',
    call: { response: ProviderResponse; error?: string },
  ): void {
    if (call.response.kind !== 'response') return;
    this.logger.error(
      {
        method,
        http_status: call.response.status,
        body: call.response.body,
        ...(call.error ? { detail: call.error } : {}),
      },
      `Respuesta no documentada del proveedor en ${method}`,
    );
  }

  private async call(
    url: string,
    init: RequestInit,
  ): Promise<{
    response: ProviderResponse;
    httpStatus: number | null;
    durationMs: number;
    error?: string;
  }> {
    const start = performance.now();
    const elapsed = () => Math.round(performance.now() - start);
    // El mismo plazo cubre la conexión y la lectura del cuerpo.
    const signal = AbortSignal.timeout(this.timeoutMs);

    let status: number;
    let text: string;
    try {
      const res = await this.fetchFn(url, { ...init, signal });
      status = res.status;
      text = await res.text();
    } catch (error) {
      const timedOut = isTimeout(error) || signal.aborted;
      return {
        response: { kind: timedOut ? 'timeout' : 'network_error' },
        httpStatus: null,
        durationMs: elapsed(),
        error: timedOut
          ? `sin respuesta en ${this.timeoutMs} ms`
          : describeError(error),
      };
    }

    let body: unknown = null;
    let error: string | undefined;
    if (text.length > 0) {
      try {
        body = JSON.parse(text);
      } catch {
        error = 'el cuerpo de la respuesta no es JSON';
      }
    }
    return {
      response: { kind: 'response', status, body },
      httpStatus: status,
      durationMs: elapsed(),
      ...(error ? { error } : {}),
    };
  }
}

function isTimeout(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === 'TimeoutError' || error.name === 'AbortError')
  );
}

function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  // fetch de Node envuelve la causa real (ECONNREFUSED, ENOTFOUND...).
  const cause = (error as { cause?: unknown }).cause;
  return cause instanceof Error
    ? `${error.message}: ${cause.message}`
    : error.message;
}
