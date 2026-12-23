import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';

/** URL de la API levantada con compose (override de pruebas). */
export const BASE_URL = (
  process.env.E2E_BASE_URL ?? 'http://localhost:3000'
).replace(/\/+$/, '');

/** Sondeo: cada 500 ms, hasta 30 s. */
export const POLL_INTERVAL_MS = 500;
export const POLL_TIMEOUT_MS = 30_000;

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

/** Id corto y único por ejecución, para que los usuarios no choquen entre corridas. */
export const RUN_ID = Date.now().toString(36);

/** Usuario único del caso: u-<caso>-<corrida>-<n>. */
export const user = (testCase: string, n: number | string) =>
  `u-${testCase}-${RUN_ID}-${n}`;

export const sleep = (ms: number) =>
  new Promise<void>((r) => setTimeout(r, ms));

export type ClaimStatus = 'PENDING' | 'CONFIRMED' | 'WAITLISTED' | 'FAILED';
export const FINAL: readonly ClaimStatus[] = ['CONFIRMED', 'FAILED'];

export interface Claim {
  claim_id: string;
  status: ClaimStatus;
}

export interface Report {
  promotion_id: string;
  total_slots: number;
  confirmed: number;
  pending: number;
  waitlisted: number;
  failed: number;
  quarantined_slots: number;
  awaiting_approval_slots: number;
}

async function call(
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
): Promise<{ status: number; body: unknown; elapsedMs: number }> {
  const started = performance.now();
  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10_000),
  });
  const text = await res.text();
  const elapsedMs = performance.now() - started;
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Respuesta no JSON (por ejemplo, la página de Swagger): se devuelve el texto.
  }
  return { status: res.status, body: parsed, elapsedMs };
}

export const api = {
  get: (path: string) => call('GET', path),

  /** Crea una promoción por la API: vigente desde hace 1 min hasta endsInMs desde ahora. */
  async createPromotion(totalSlots: number, endsInMs = 3_600_000) {
    const now = Date.now();
    const res = await call('POST', '/promotions', {
      name: `E2E ${RUN_ID}`,
      total_slots: totalSlots,
      starts_at: new Date(now - 60_000).toISOString(),
      ends_at: new Date(now + endsInMs).toISOString(),
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return (res.body as { id: string }).id;
  },

  claim: (promotionId: string, userId: string) =>
    call('POST', `/promotions/${promotionId}/claims`, { user_id: userId }),

  async getClaim(claimId: string): Promise<Claim> {
    const res = await call('GET', `/claims/${claimId}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body as Claim;
  },

  async report(promotionId: string): Promise<Report> {
    const res = await call('GET', `/promotions/${promotionId}/report`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body as Report;
  },
};

/**
 * Reclama y exige una respuesta inmediata (202 en menos de 1 s) con el estado esperado.
 * Devuelve el claim_id.
 */
export async function claimNow(
  promotionId: string,
  userId: string,
  expected: ClaimStatus,
): Promise<string> {
  const res = await api.claim(promotionId, userId);
  expect(res.status, JSON.stringify(res.body)).toBe(202);
  expect((res.body as Claim).status).toBe(expected);
  expect(res.elapsedMs).toBeLessThan(1_000);
  return (res.body as Claim).claim_id;
}

/**
 * Repite check cada 500 ms hasta que devuelva un valor distinto de undefined, o falla
 * a los 30 s. Un error en un intento (por ejemplo, la API reiniciándose) cuenta como
 * "todavía no", salvo que sea una aserción fallida: esa se propaga de inmediato.
 */
export async function pollUntil<T>(
  description: string,
  check: () => Promise<T | undefined>,
  timeoutMs = POLL_TIMEOUT_MS,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  for (;;) {
    try {
      const value = await check();
      if (value !== undefined) return value;
      lastError = undefined;
    } catch (error) {
      if (isAssertionError(error)) throw error;
      lastError = error;
    }
    if (Date.now() >= deadline) {
      const detail = lastError instanceof Error ? `: ${lastError.message}` : '';
      throw new Error(
        `Tiempo agotado (${timeoutMs / 1000} s) esperando ${description}${detail}`,
      );
    }
    await sleep(POLL_INTERVAL_MS);
  }
}

function isAssertionError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AssertionError';
}

/** El invariante del reto visto desde el reporte: nunca más cupos ocupados que el total. */
export function expectWithinSlots(report: Report): void {
  expect(
    report.confirmed + report.pending,
    `ocupados ${report.confirmed} + ${report.pending} > ${report.total_slots}`,
  ).toBeLessThanOrEqual(report.total_slots);
  expect(report.quarantined_slots).toBeLessThanOrEqual(
    report.total_slots - report.confirmed - report.pending,
  );
}

/**
 * Espera a que todos los reclamos lleguen a estado final, revisando en cada sondeo
 * que la promoción no supere sus cupos. Devuelve el estado final de cada uno.
 */
export async function waitAllFinal(
  promotionId: string,
  claimIds: string[],
  timeoutMs = POLL_TIMEOUT_MS,
): Promise<Claim[]> {
  return pollUntil(
    `que ${claimIds.length} reclamos lleguen a estado final`,
    async () => {
      expectWithinSlots(await api.report(promotionId));
      const claims = await Promise.all(claimIds.map((id) => api.getClaim(id)));
      return claims.every((c) => FINAL.includes(c.status)) ? claims : undefined;
    },
    timeoutMs,
  );
}

/** Espera a que la API vuelva a responder /health/ready con 200. */
export async function waitForApi(timeoutMs = POLL_TIMEOUT_MS): Promise<void> {
  await pollUntil(
    'que la API esté lista',
    async () =>
      (await api.get('/health/ready')).status === 200 ? true : undefined,
    timeoutMs,
  );
}

/** docker compose con los mismos archivos con que se levantó el sistema de pruebas. */
export function compose(...args: string[]): string {
  return execFileSync(
    'docker',
    [
      'compose',
      '-f',
      'docker-compose.yml',
      '-f',
      'docker-compose.test.yml',
      ...args,
    ],
    { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
}
