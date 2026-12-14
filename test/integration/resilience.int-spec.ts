import type NockType from 'nock';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ClaimsService } from '../../src/claims/claims.service.js';
import { loadConfig } from '../../src/config/config.js';
import { createConfirmationWorker } from '../../src/confirmation/confirmation.module.js';
import type { ConfirmationWorker } from '../../src/confirmation/confirmation.worker.js';
import { runMigrations } from '../../src/database/migrator.js';
import { PromotionsService } from '../../src/promotions/promotions.service.js';
import { ProviderClient } from '../../src/provider/provider.client.js';
import { expectInvariants } from '../support/invariants.js';
import { startPostgres } from '../support/postgres.js';

const PROVIDER = 'http://provider.test';
const HOUR = 3_600_000;
const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Respuesta que nunca llega: el cliente corta por su timeout. */
const neverResponds = () => new Promise<never>(() => undefined);

const testConfig = (env: Record<string, string> = {}) =>
  loadConfig({
    PROVIDER_URL: PROVIDER,
    PROVIDER_TIMEOUT_MS: '200',
    WORKER_CONCURRENCY: '5',
    WORKER_POLL_MS: '20',
    WORKER_RETRY_BASE_MS: '1',
    WORKER_RETRY_MAX_MS: '10',
    LOG_LEVEL: 'silent',
    ...env,
  });

interface ProviderBody {
  claim_ref: string;
}

/**
 * Resiliencia del worker frente a fallas combinadas del proveedor y de la base, con
 * Postgres real y el proveedor simulado con nock.
 */
describe('Resiliencia del worker (integración)', () => {
  let db: Awaited<ReturnType<typeof startPostgres>>;
  let nock: typeof NockType;
  let promotions: PromotionsService;
  let claims: ClaimsService;

  beforeAll(async () => {
    db = await startPostgres();
    // Al cortar las conexiones (IT-36), el pool avisa por 'error' en las inactivas; la
    // aplicación hace lo mismo en DatabaseModule para no caerse.
    db.pool.on('error', () => undefined);
    await runMigrations(db.pool);
    promotions = new PromotionsService(db.pool);
    claims = new ClaimsService(db.pool);
    nock = (await import('nock')).default;
    nock.disableNetConnect();
    nock.enableNetConnect((host) => !host.startsWith('provider.test'));
  });

  afterEach(async () => {
    nock.cleanAll();
    await expectInvariants(db.pool);
    await db.pool.query(
      `UPDATE outbox SET processed_at = now()
        WHERE processed_at IS NULL AND dead_lettered_at IS NULL`,
    );
  });

  afterAll(async () => {
    nock?.enableNetConnect();
    nock?.restore();
    await db?.stop();
  });

  const makeWorker = (env: Record<string, string> = {}) => {
    const config = testConfig(env);
    return createConfirmationWorker(
      db.pool,
      new ProviderClient(config),
      config,
    );
  };

  const provider = () => nock(PROVIDER);
  const forClaim = (claimId: string) => (body: ProviderBody) =>
    body.claim_ref === claimId;

  async function pendingClaims(n: number) {
    const promotion = await promotions.create({
      name: 'IT resiliencia',
      total_slots: n,
      starts_at: iso(-HOUR),
      ends_at: iso(HOUR),
    });
    const ids: string[] = [];
    for (let i = 0; i < n; i++) {
      const result = await claims.claim(promotion.id, `u${i}`);
      expect(result.claim.status).toBe('PENDING');
      ids.push(result.claim.claim_id);
    }
    return { promotionId: promotion.id, claimIds: ids };
  }

  async function statusOf(claimId: string) {
    const { rows } = await db.pool.query<{ status: string }>(
      'SELECT status FROM claims WHERE id = $1',
      [claimId],
    );
    return rows[0]?.status;
  }

  async function attemptsOf(claimId: string) {
    const { rows } = await db.pool.query<{
      kind: string;
      http_status: number | null;
      outcome: string;
    }>(
      `SELECT kind, http_status, outcome FROM claim_attempts
        WHERE claim_id = $1 ORDER BY id`,
      [claimId],
    );
    return rows;
  }

  /** Repite ciclos del worker hasta que la condición se cumpla. */
  async function drainUntil(
    worker: ConfirmationWorker,
    done: () => Promise<boolean>,
    timeoutMs = 10_000,
  ) {
    const deadline = Date.now() + timeoutMs;
    while (!(await done())) {
      if (Date.now() > deadline) throw new Error('drainUntil: tiempo agotado');
      await worker.tick();
      await sleep(15);
    }
  }

  it('IT-34: fallas intermitentes del proveedor (503, 502 HTML, GET caído, timeout) terminan en una sola confirmación', async () => {
    const {
      claimIds: [claimId = ''],
    } = await pendingClaims(1);
    const posts = provider()
      .post('/v1/confirmations', forClaim(claimId))
      .reply(503, { error: 'service unavailable' })
      .post('/v1/confirmations', forClaim(claimId))
      .reply(502, '<html>Bad Gateway</html>', { 'content-type': 'text/html' })
      .post('/v1/confirmations', forClaim(claimId))
      .reply(neverResponds);
    const gets = provider()
      .get(`/v1/confirmations/${claimId}`)
      .reply(503, { error: 'service unavailable' })
      .get(`/v1/confirmations/${claimId}`)
      .reply(404, { error: 'not found' })
      .get(`/v1/confirmations/${claimId}`)
      .reply(200, { claim_ref: claimId, status: 'CONFIRMED' });

    await drainUntil(
      makeWorker(),
      async () => (await statusOf(claimId)) === 'CONFIRMED',
    );

    // Cada falla técnica dejó el reclamo PENDING; ninguna produjo FAILED.
    expect(posts.isDone() && gets.isDone()).toBe(true);
    expect(await attemptsOf(claimId)).toEqual([
      { kind: 'POST', http_status: 503, outcome: 'RETRYABLE' },
      { kind: 'POST', http_status: 502, outcome: 'AMBIGUOUS' },
      { kind: 'GET', http_status: 503, outcome: 'UNKNOWN' },
      { kind: 'GET', http_status: 404, outcome: 'NOT_FOUND' },
      { kind: 'POST', http_status: null, outcome: 'AMBIGUOUS' },
      { kind: 'GET', http_status: 200, outcome: 'CONFIRMED' },
    ]);
  });

  it('IT-35: el worker murió después de que el proveedor registró el reclamo y antes de guardarlo: el reenvío recibe 409 y se aplica', async () => {
    // Sin intentos registrados: el worker anterior cayó antes de anotar la respuesta.
    const {
      claimIds: [confirmed = '', rejected = ''],
    } = await pendingClaims(2);
    provider()
      .post('/v1/confirmations', forClaim(confirmed))
      .reply(409, { claim_ref: confirmed, status: 'CONFIRMED' })
      .post('/v1/confirmations', forClaim(rejected))
      .reply(409, { claim_ref: rejected, status: 'REJECTED' });

    await drainUntil(makeWorker(), async () => {
      const states = [await statusOf(confirmed), await statusOf(rejected)];
      return states[0] === 'CONFIRMED' && states[1] === 'FAILED';
    });

    expect(await attemptsOf(confirmed)).toEqual([
      { kind: 'POST', http_status: 409, outcome: 'CONFIRMED' },
    ]);
    expect(await attemptsOf(rejected)).toEqual([
      { kind: 'POST', http_status: 409, outcome: 'REJECTED' },
    ]);
  });

  it('IT-36: si la base corta todas las conexiones con el worker en marcha, el worker se recupera y confirma todo', async () => {
    const { claimIds } = await pendingClaims(4);
    // El proveedor confirma cada reclamo, también los reenvíos, y el GET de
    // reconciliación devuelve lo registrado. Respuestas fijas: con funciones, nock
    // demora la respuesta bajo undici.
    for (const claimId of claimIds) {
      provider()
        .persist()
        .post('/v1/confirmations', forClaim(claimId))
        .reply(200, { claim_ref: claimId, status: 'CONFIRMED' })
        .get(`/v1/confirmations/${claimId}`)
        .reply(200, { claim_ref: claimId, status: 'CONFIRMED' });
    }
    const worker = makeWorker({ PROVIDER_TIMEOUT_MS: '2000' });

    worker.start();
    try {
      // Con llamadas al proveedor en curso, la base corta todas las conexiones
      // (como en un reinicio o una conmutación de Postgres).
      await sleep(100);
      const { rows } = await db.pool.query<{ terminated: boolean }>(
        `SELECT pg_terminate_backend(pid) AS terminated FROM pg_stat_activity
          WHERE datname = current_database() AND pid <> pg_backend_pid()`,
      );
      expect(rows.length).toBeGreaterThan(0);

      const deadline = Date.now() + 20_000;
      for (;;) {
        // Una consulta puede caer en una conexión recién cortada: se reintenta.
        const states = await Promise.all(
          claimIds.map((id) => statusOf(id)),
        ).catch(() => [] as (string | undefined)[]);
        if (states.length > 0 && states.every((s) => s === 'CONFIRMED')) break;
        expect(states).not.toContain('FAILED');
        if (Date.now() > deadline) {
          throw new Error(`No se confirmaron todos: ${states.join(', ')}`);
        }
        await sleep(100);
      }
    } finally {
      await worker.stop();
    }
  });
});
