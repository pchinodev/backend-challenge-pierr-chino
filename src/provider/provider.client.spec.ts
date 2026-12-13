import { Logger } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../config/config.js';
import { ProviderClient } from './provider.client.js';

const config = loadConfig({
  PROVIDER_URL: 'http://provider:9000/',
  PROVIDER_TIMEOUT_MS: '50',
});

const request = { claimRef: 'c-9f2a', userId: 'u-1029', promoId: 'promo-1' };

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

/** fetch que nunca responde y respeta la señal de cancelación, como el real. */
const hangingFetch = vi.fn(
  (_url: string | URL | Request, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      // AbortSignal.timeout aborta con un DOMException TimeoutError.
      init?.signal?.addEventListener('abort', () =>
        reject(init.signal?.reason as Error),
      );
    }),
);

describe('ProviderClient', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('UT-01: envía el POST del contrato y devuelve resultado, código y duración', async () => {
    const fetchFn = vi.fn(() =>
      Promise.resolve(json(200, { claim_ref: 'c-9f2a', status: 'CONFIRMED' })),
    );
    const client = new ProviderClient(config, fetchFn);

    const result = await client.confirm(request);

    expect(result).toMatchObject({ outcome: 'CONFIRMED', httpStatus: 200 });
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    const [url, init] = fetchFn.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe('http://provider:9000/v1/confirmations');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({
      claim_ref: 'c-9f2a',
      user_id: 'u-1029',
      promo_id: 'promo-1',
    });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('UT-03: un 503 devuelve RETRYABLE con su código', async () => {
    const client = new ProviderClient(config, () =>
      Promise.resolve(json(503, { error: 'service unavailable' })),
    );
    await expect(client.confirm(request)).resolves.toMatchObject({
      outcome: 'RETRYABLE',
      httpStatus: 503,
    });
  });

  it('UT-03: un timeout no lanza y devuelve AMBIGUOUS sin código', async () => {
    const client = new ProviderClient(config, hangingFetch);

    const result = await client.confirm(request);

    expect(result.outcome).toBe('AMBIGUOUS');
    expect(result.httpStatus).toBeNull();
    expect(result.error).toMatch(/50 ms/);
    expect(result.durationMs).toBeGreaterThanOrEqual(40);
  });

  it('UT-03: un error de red no lanza y devuelve AMBIGUOUS', async () => {
    const client = new ProviderClient(config, () =>
      Promise.reject(
        new TypeError('fetch failed', { cause: new Error('ECONNREFUSED') }),
      ),
    );

    const result = await client.confirm(request);

    expect(result).toMatchObject({ outcome: 'AMBIGUOUS', httpStatus: null });
    expect(result.error).toContain('ECONNREFUSED');
  });

  it('UT-04: un cuerpo que no es JSON no lanza', async () => {
    const client = new ProviderClient(config, () =>
      Promise.resolve(
        new Response('<html>bad gateway</html>', { status: 502 }),
      ),
    );
    await expect(client.confirm(request)).resolves.toMatchObject({
      outcome: 'AMBIGUOUS',
      httpStatus: 502,
    });
  });

  it('UT-04: una respuesta no documentada se registra como error', async () => {
    const logError = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const client = new ProviderClient(config, () =>
      Promise.resolve(json(418, { error: 'teapot' })),
    );

    await client.confirm(request);

    expect(logError).toHaveBeenCalledOnce();
    expect(logError.mock.calls[0]?.[0]).toMatchObject({
      method: 'POST',
      http_status: 418,
    });
  });

  it('UT-03: las fallas técnicas documentadas no se registran como error', async () => {
    const logError = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);

    await new ProviderClient(config, () =>
      Promise.resolve(json(503, { error: 'service unavailable' })),
    ).confirm(request);
    await new ProviderClient(config, hangingFetch).confirm(request);

    expect(logError).not.toHaveBeenCalled();
  });

  it('IT-29: consulta el GET con el claim_ref codificado', async () => {
    const fetchFn = vi.fn((_url: string | URL | Request) =>
      Promise.resolve(json(200, { status: 'REJECTED' })),
    );
    const client = new ProviderClient(config, fetchFn);

    await expect(client.getConfirmation('c/9 f')).resolves.toMatchObject({
      outcome: 'REJECTED',
      httpStatus: 200,
    });
    expect(fetchFn.mock.calls[0]?.[0]).toBe(
      'http://provider:9000/v1/confirmations/c%2F9%20f',
    );
  });

  it('IT-30: un 404 del GET es NOT_FOUND y un timeout es UNKNOWN', async () => {
    const notFound = new ProviderClient(config, () =>
      Promise.resolve(json(404, { error: 'not found' })),
    );
    await expect(notFound.getConfirmation('c-1')).resolves.toMatchObject({
      outcome: 'NOT_FOUND',
      httpStatus: 404,
    });

    const slow = new ProviderClient(config, hangingFetch);
    await expect(slow.getConfirmation('c-1')).resolves.toMatchObject({
      outcome: 'UNKNOWN',
      httpStatus: null,
    });
  });
});
