import { describe, expect, it } from 'vitest';
import { backoffDelay } from './backoff.js';

const BASE = 1_000;
const MAX = 120_000;
const top = () => 0.999_999;

describe('backoffDelay', () => {
  it('el techo se duplica en cada entrega', () => {
    expect(backoffDelay(1, BASE, MAX, top)).toBe(999);
    expect(backoffDelay(2, BASE, MAX, top)).toBe(1_999);
    expect(backoffDelay(3, BASE, MAX, top)).toBe(3_999);
    expect(backoffDelay(4, BASE, MAX, top)).toBe(7_999);
  });

  it('nunca supera el tope de 2 minutos, ni con muchas entregas', () => {
    for (const deliveries of [8, 20, 31, 1_000]) {
      expect(backoffDelay(deliveries, BASE, MAX, top)).toBeLessThan(MAX);
    }
  });

  it('jitter completo: el valor está entre 0 y el techo', () => {
    expect(backoffDelay(5, BASE, MAX, () => 0)).toBe(0);
    expect(backoffDelay(5, BASE, MAX, () => 0.5)).toBe(8_000);
    for (let i = 0; i < 100; i++) {
      const delay = backoffDelay(3, BASE, MAX);
      expect(delay).toBeGreaterThanOrEqual(0);
      expect(delay).toBeLessThan(4_000);
    }
  });

  it('trata 0 entregas como la primera', () => {
    expect(backoffDelay(0, BASE, MAX, top)).toBe(999);
  });
});
