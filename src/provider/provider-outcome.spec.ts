import { describe, expect, it } from 'vitest';
import {
  classifyGetResponse,
  classifyPostResponse,
  type ProviderResponse,
} from './provider-outcome.js';

const http = (status: number, body: unknown = null): ProviderResponse => ({
  kind: 'response',
  status,
  body,
});
const timeout: ProviderResponse = { kind: 'timeout' };
const networkError: ProviderResponse = { kind: 'network_error' };

describe('classifyPostResponse', () => {
  it('UT-01: 200 CONFIRMED se clasifica como CONFIRMED', () => {
    expect(
      classifyPostResponse(
        http(200, { claim_ref: 'c-1', status: 'CONFIRMED' }),
      ),
    ).toBe('CONFIRMED');
  });

  it('UT-02: 422 REJECTED se clasifica como REJECTED', () => {
    expect(
      classifyPostResponse(http(422, { claim_ref: 'c-1', status: 'REJECTED' })),
    ).toBe('REJECTED');
  });

  it('UT-03: las fallas técnicas nunca son REJECTED', () => {
    const fallas = [timeout, networkError, http(500), http(503)];
    for (const falla of fallas) {
      expect(classifyPostResponse(falla)).not.toBe('REJECTED');
    }
  });

  it('UT-03: 503 es RETRYABLE (no se registró; reenviar es seguro)', () => {
    expect(
      classifyPostResponse(http(503, { error: 'service unavailable' })),
    ).toBe('RETRYABLE');
  });

  it('UT-03: timeout, error de red y 500 son AMBIGUOUS (se consulta con GET)', () => {
    expect(classifyPostResponse(timeout)).toBe('AMBIGUOUS');
    expect(classifyPostResponse(networkError)).toBe('AMBIGUOUS');
    expect(classifyPostResponse(http(500))).toBe('AMBIGUOUS');
  });

  it.each([201, 202, 404, 429, 502, 504])(
    'UT-04: el código no documentado %i es AMBIGUOUS',
    (status) => {
      expect(classifyPostResponse(http(status))).toBe('AMBIGUOUS');
    },
  );

  it('UT-04: un cuerpo no documentado es AMBIGUOUS, nunca un rechazo', () => {
    expect(classifyPostResponse(http(200, 'no es json'))).toBe('AMBIGUOUS');
    expect(classifyPostResponse(http(200, { status: 'REJECTED' }))).toBe(
      'AMBIGUOUS',
    );
    expect(classifyPostResponse(http(409, { error: 'conflict' }))).toBe(
      'AMBIGUOUS',
    );
    expect(classifyPostResponse(http(409, null))).toBe('AMBIGUOUS');
  });

  it('UT-12: 409 aplica el estado ya registrado, igual que un 200 y un 422', () => {
    expect(
      classifyPostResponse(
        http(409, { claim_ref: 'c-1', status: 'CONFIRMED' }),
      ),
    ).toBe('CONFIRMED');
    expect(
      classifyPostResponse(http(409, { claim_ref: 'c-1', status: 'REJECTED' })),
    ).toBe('REJECTED');
  });

  it('UT-13: 400 se clasifica como NON_RETRYABLE', () => {
    expect(
      classifyPostResponse(
        http(400, { error: 'claim_ref, user_id and promo_id are required' }),
      ),
    ).toBe('NON_RETRYABLE');
  });
});

// El plan no tiene un UT propio para el GET; estos casos son la base de IT-29 e IT-30.
describe('classifyGetResponse (IT-29, IT-30)', () => {
  it('200 devuelve el estado guardado', () => {
    expect(classifyGetResponse(http(200, { status: 'CONFIRMED' }))).toBe(
      'CONFIRMED',
    );
    expect(classifyGetResponse(http(200, { status: 'REJECTED' }))).toBe(
      'REJECTED',
    );
  });

  it('404 es NOT_FOUND', () => {
    expect(classifyGetResponse(http(404, { error: 'not found' }))).toBe(
      'NOT_FOUND',
    );
  });

  it('200 con un estado inválido es UNKNOWN', () => {
    expect(classifyGetResponse(http(200, { status: 'PENDING' }))).toBe(
      'UNKNOWN',
    );
    expect(classifyGetResponse(http(200, null))).toBe('UNKNOWN');
  });

  it.each([400, 500, 503])('el código %i es UNKNOWN', (status) => {
    expect(classifyGetResponse(http(status))).toBe('UNKNOWN');
  });

  it('timeout y error de red son UNKNOWN', () => {
    expect(classifyGetResponse(timeout)).toBe('UNKNOWN');
    expect(classifyGetResponse(networkError)).toBe('UNKNOWN');
  });
});
