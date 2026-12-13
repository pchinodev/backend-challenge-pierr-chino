import { describe, expect, it } from 'vitest';
import { nextStep } from './next-step.js';

describe('nextStep', () => {
  it('sin intentos previos, se envía el POST', () => {
    expect(nextStep(undefined)).toBe('POST');
  });

  it('tras un POST ambiguo, se consulta con GET antes de reenviar', () => {
    expect(nextStep({ kind: 'POST', outcome: 'AMBIGUOUS' })).toBe('GET');
  });

  it('si el GET tampoco dio una respuesta útil, se vuelve a consultar', () => {
    expect(nextStep({ kind: 'GET', outcome: 'UNKNOWN' })).toBe('GET');
  });

  it.each([
    ['POST', 'RETRYABLE'],
    ['GET', 'NOT_FOUND'],
    ['POST', 'CONFIRMED'],
    ['GET', 'CONFIRMED'],
  ] as const)('tras %s %s, se envía el POST', (kind, outcome) => {
    expect(nextStep({ kind, outcome })).toBe('POST');
  });
});
