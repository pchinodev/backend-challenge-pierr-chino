import { ConflictException, NotFoundException } from '@nestjs/common';
import type NockType from 'nock';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ClaimsService } from '../../src/claims/claims.service.js';
import { loadConfig } from '../../src/config/config.js';
import {
  confirmationTimings,
  createConfirmationWorker,
} from '../../src/confirmation/confirmation.module.js';
import { ConfirmationRepository } from '../../src/confirmation/confirmation.repository.js';
import type { ConfirmationWorker } from '../../src/confirmation/confirmation.worker.js';
import { OutboxConfirmationQueue } from '../../src/confirmation/outbox-confirmation-queue.js';
import { runMigrations } from '../../src/database/migrator.js';
import { PromotionsService } from '../../src/promotions/promotions.service.js';
import { ProviderClient } from '../../src/provider/provider.client.js';
import { createPromotionScheduler } from '../../src/scheduler/scheduler.module.js';
import { expectInvariants } from '../support/invariants.js';
import { startPostgres } from '../support/postgres.js';

const PROVIDER = 'http://provider.test';
const HOUR = 3_600_000;
const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Configuración de prueba: timeout corto y backoff de milisegundos. */
const testConfig = (env: Record<string, string> = {}) =>
  loadConfig({
    PROVIDER_URL: PROVIDER,
    PROVIDER_TIMEOUT_MS: '200',
    QUARANTINE_MINUTES: '10',
    WORKER_CONCURRENCY: '5',
    WORKER_POLL_MS: '20',
    WORKER_RETRY_BASE_MS: '1',
    WORKER_RETRY_MAX_MS: '10',
    LOG_LEVEL: 'silent',
    ...env,
  });

/**
 * Respuesta que nunca llega: el cliente corta por timeout. (Con .delay(), nock entrega
 * la respuesta después del abort y undici falla con una aserción interna.)
 */
const neverResponds = () => new Promise<never>(() => undefined);

interface ProviderBody {
  claim_ref: string;
  user_id: string;
  promo_id: string;
}

describe('Worker de confirmación (integración)', () => {
  let db: Awaited<ReturnType<typeof startPostgres>>;
  // nock se importa después de levantar Postgres: al cargarse intercepta todo http,
  // incluido el socket con el que Testcontainers habla con Docker.
  let nock: typeof NockType;
  let promotions: PromotionsService;
  let claims: ClaimsService;

  beforeAll(async () => {
    db = await startPostgres();
    await runMigrations(db.pool);
    promotions = new PromotionsService(db.pool);
    claims = new ClaimsService(db.pool);
    nock = (await import('nock')).default;
    // Solo el proveedor queda simulado; Postgres y Docker siguen por la red real.
    nock.disableNetConnect();
    nock.enableNetConnect((host) => !host.startsWith('provider.test'));
  });

  afterEach(async () => {
    nock.cleanAll();
    // Cada caso empieza sin mensajes pendientes de casos anteriores.
    await db.pool.query(
      `UPDATE outbox SET processed_at = now()
        WHERE processed_at IS NULL AND dead_lettered_at IS NULL`,
    );
  });

  afterAll(async () => {
    // Se desactiva antes de detener el contenedor, que vuelve a hablar con Docker.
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

  /** Crea una promoción vigente con n cupos y n reclamos PENDING (uno por persona). */
  async function pendingClaims(n: number) {
    const promotion = await promotions.create({
      name: 'IT confirmación',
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

  async function onePendingClaim() {
    const { promotionId, claimIds } = await pendingClaims(1);
    return { promotionId, claimId: claimIds[0] as string };
  }

  async function claimState(claimId: string) {
    const { rows } = await db.pool.query<{
      status: string;
      needs_review: boolean;
      attempts: number;
      processing_until: Date | null;
    }>(
      `SELECT status, needs_review, attempts, processing_until
         FROM claims WHERE id = $1`,
      [claimId],
    );
    return rows[0];
  }

  /** El cupo que tuvo o tiene el reclamo (por promoción, porque en cuarentena pierde el claim_id). */
  async function slotOf(promotionId: string) {
    const { rows } = await db.pool.query<{
      status: string;
      claim_id: string | null;
      quarantine_secs: number | null;
    }>(
      `SELECT status, claim_id,
              extract(epoch FROM quarantine_until - now())::float AS quarantine_secs
         FROM slots WHERE promotion_id = $1`,
      [promotionId],
    );
    expect(rows).toHaveLength(1);
    return rows[0];
  }

  async function messagesOf(claimId: string) {
    const { rows } = await db.pool.query<{
      attempts: number;
      processed_at: Date | null;
      dead_lettered_at: Date | null;
      locked_until: Date | null;
      available_at: Date;
      created_at: Date;
      last_error: string | null;
    }>(
      `SELECT attempts, processed_at, dead_lettered_at, locked_until,
              available_at, created_at, last_error
         FROM outbox WHERE claim_id = $1 ORDER BY id`,
      [claimId],
    );
    return rows;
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

  const isStatus = (claimId: string, status: string) => async () =>
    (await claimState(claimId))?.status === status;

  const provider = () => nock(PROVIDER);
  const forClaim = (claimId: string) => (body: ProviderBody) =>
    body.claim_ref === claimId;

  it('IT-06: el proveedor confirma: reclamo y cupo CONFIRMED, una sola llamada y ack', async () => {
    const { promotionId, claimId } = await onePendingClaim();
    const seen: ProviderBody[] = [];
    const scope = provider()
      .post('/v1/confirmations', (body: ProviderBody) => {
        seen.push(body);
        return true;
      })
      .reply(200, { claim_ref: claimId, status: 'CONFIRMED' });

    await makeWorker().tick();

    expect(scope.isDone()).toBe(true);
    expect(seen).toEqual([
      { claim_ref: claimId, user_id: 'u0', promo_id: promotionId },
    ]);
    expect(await claimState(claimId)).toMatchObject({
      status: 'CONFIRMED',
      processing_until: null,
    });
    expect(await slotOf(promotionId)).toMatchObject({
      status: 'CONFIRMED',
      claim_id: claimId,
    });
    const [message] = await messagesOf(claimId);
    expect(message?.processed_at).not.toBeNull();
    expect(await attemptsOf(claimId)).toEqual([
      { kind: 'POST', http_status: 200, outcome: 'CONFIRMED' },
    ]);
  });

  it('IT-07: el proveedor rechaza: reclamo FAILED y cupo en cuarentena por QUARANTINE_MINUTES', async () => {
    const { promotionId, claimId } = await onePendingClaim();
    provider()
      .post('/v1/confirmations', forClaim(claimId))
      .reply(422, { claim_ref: claimId, status: 'REJECTED' });

    await makeWorker().tick();

    expect((await claimState(claimId))?.status).toBe('FAILED');
    const slot = await slotOf(promotionId);
    expect(slot).toMatchObject({ status: 'QUARANTINE', claim_id: null });
    // QUARANTINE_MINUTES = 10: unos 600 s desde ahora.
    expect(slot?.quarantine_secs).toBeGreaterThan(590);
    expect(slot?.quarantine_secs).toBeLessThanOrEqual(600);
    expect((await messagesOf(claimId))[0]?.processed_at).not.toBeNull();
  });

  it('IT-08: un timeout deja el reclamo PENDING, reprograma el mensaje y luego se confirma', async () => {
    const { promotionId, claimId } = await onePendingClaim();
    provider()
      .post('/v1/confirmations', forClaim(claimId))
      .reply(neverResponds);
    const worker = makeWorker();

    await worker.tick();

    // Error técnico: nunca FAILED (invariante 7). Concesión liberada y mensaje en espera.
    expect(await claimState(claimId)).toMatchObject({
      status: 'PENDING',
      processing_until: null,
    });
    expect((await slotOf(promotionId))?.status).toBe('HELD');
    const [message] = await messagesOf(claimId);
    expect(message).toMatchObject({ processed_at: null, locked_until: null });
    expect(message?.available_at.getTime()).toBeGreaterThanOrEqual(
      message?.created_at.getTime() ?? 0,
    );
    expect(message?.last_error).toMatch(/POST sin respuesta/);

    // Siguiente entrega: se consulta el estado con el mismo claim_ref.
    provider()
      .get(`/v1/confirmations/${claimId}`)
      .reply(200, { claim_ref: claimId, status: 'CONFIRMED' });
    await drainUntil(worker, isStatus(claimId, 'CONFIRMED'));

    expect((await slotOf(promotionId))?.status).toBe('CONFIRMED');
    expect(await attemptsOf(claimId)).toEqual([
      { kind: 'POST', http_status: null, outcome: 'AMBIGUOUS' },
      { kind: 'GET', http_status: 200, outcome: 'CONFIRMED' },
    ]);
  });

  it('IT-09: con el proveedor caído (503) sigue PENDING tras 5 reintentos y el mensaje sigue en la cola', async () => {
    const { promotionId, claimId } = await onePendingClaim();
    const scope = provider()
      .post('/v1/confirmations', forClaim(claimId))
      .times(5)
      .reply(503, { error: 'Service Unavailable' });
    const worker = makeWorker();

    await drainUntil(
      worker,
      async () => (await messagesOf(claimId))[0]?.attempts === 5,
    );

    expect(scope.isDone()).toBe(true);
    expect(await claimState(claimId)).toMatchObject({
      status: 'PENDING',
      attempts: 5,
      needs_review: false,
    });
    expect((await slotOf(promotionId))?.status).toBe('HELD');
    expect(await messagesOf(claimId)).toMatchObject([
      { attempts: 5, processed_at: null, dead_lettered_at: null },
    ]);
    const attempts = await attemptsOf(claimId);
    expect(attempts).toHaveLength(5);
    expect(attempts.every((a) => a.outcome === 'RETRYABLE')).toBe(true);
  });

  it('IT-14: dos workers con concurrencia 5 procesan 20 mensajes una sola vez y nunca más de 10 llamadas a la vez', async () => {
    const { claimIds } = await pendingClaims(20);
    const calls = new Map<string, number>();
    let inFlight = 0;
    let maxInFlight = 0;
    provider()
      .post('/v1/confirmations')
      .times(20)
      // nock 15 entrega la petición como un Request de fetch.
      .reply(async (req: Request) => {
        const { claim_ref } = (await req.json()) as ProviderBody;
        calls.set(claim_ref, (calls.get(claim_ref) ?? 0) + 1);
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await sleep(150);
        inFlight--;
        return [200, { claim_ref, status: 'CONFIRMED' }];
      });
    const env = { PROVIDER_TIMEOUT_MS: '2000' };
    const workers = [makeWorker(env), makeWorker(env)];

    workers.forEach((w) => w.start());
    try {
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        const { rows } = await db.pool.query<{ count: number }>(
          `SELECT count(*)::int AS count FROM claims
            WHERE id = ANY($1) AND status = 'CONFIRMED'`,
          [claimIds],
        );
        if (rows[0]?.count === 20) break;
        await sleep(50);
      }
    } finally {
      await Promise.all(workers.map((w) => w.stop()));
    }

    expect(calls.size).toBe(20);
    expect([...calls.values()].every((n) => n === 1)).toBe(true);
    expect(maxInFlight).toBeLessThanOrEqual(10);
    expect(maxInFlight).toBeGreaterThan(1);
  });

  it('IT-15: si un worker muere con el mensaje tomado, otro lo resuelve cuando vence la reserva', async () => {
    const { claimId } = await onePendingClaim();
    const config = testConfig();
    const { leaseMs, lockMs } = confirmationTimings(config);

    // "Worker muerto": toma el mensaje y la concesión y nunca responde.
    const deadQueue = new OutboxConfirmationQueue(db.pool, lockMs);
    expect(await deadQueue.poll(1)).toHaveLength(1);
    expect(
      await new ConfirmationRepository(db.pool).winLease(claimId, leaseMs),
    ).toBe(true);

    provider()
      .post('/v1/confirmations', forClaim(claimId))
      .reply(200, { claim_ref: claimId, status: 'CONFIRMED' });
    const survivor = makeWorker();

    // Mientras la reserva sigue vigente, nadie más lo toma.
    expect(await survivor.tick()).toBe(0);

    await drainUntil(survivor, isStatus(claimId, 'CONFIRMED'));
    expect(await attemptsOf(claimId)).toHaveLength(1);
  });

  it('IT-24: el mismo mensaje en dos workers a la vez genera una sola llamada; el duplicado se descarta', async () => {
    const { claimId } = await onePendingClaim();
    // Mensaje duplicado para el mismo reclamo.
    await db.pool.query(
      `INSERT INTO outbox (claim_id, type, payload)
       SELECT claim_id, type, payload FROM outbox WHERE claim_id = $1`,
      [claimId],
    );
    const scope = provider()
      .post('/v1/confirmations', forClaim(claimId))
      .delay(3_000)
      .reply(200, { claim_ref: claimId, status: 'CONFIRMED' });
    // Concurrencia 1: cada worker toma un mensaje distinto.
    const env = { PROVIDER_TIMEOUT_MS: '5000', WORKER_CONCURRENCY: '1' };
    const [a, b] = [makeWorker(env), makeWorker(env)];

    const taken = await Promise.all([a.tick(), b.tick()]);

    expect(taken).toEqual([1, 1]);
    expect(scope.isDone()).toBe(true);
    expect((await claimState(claimId))?.status).toBe('CONFIRMED');
    expect(await attemptsOf(claimId)).toHaveLength(1);
    const messages = await messagesOf(claimId);
    expect(messages).toHaveLength(2);
    expect(messages.every((m) => m.processed_at !== null)).toBe(true);
  });

  it('IT-29: timeout y el proveedor sí lo había registrado: CONFIRMED sin un segundo POST', async () => {
    const { claimId } = await onePendingClaim();
    const post = provider()
      .post('/v1/confirmations', forClaim(claimId))
      .reply(neverResponds);
    const get = provider()
      .get(`/v1/confirmations/${claimId}`)
      .reply(200, { claim_ref: claimId, status: 'CONFIRMED' });

    await drainUntil(makeWorker(), isStatus(claimId, 'CONFIRMED'));

    expect(post.isDone() && get.isDone()).toBe(true);
    expect(await attemptsOf(claimId)).toEqual([
      { kind: 'POST', http_status: null, outcome: 'AMBIGUOUS' },
      { kind: 'GET', http_status: 200, outcome: 'CONFIRMED' },
    ]);
  });

  it('IT-30: timeout y el proveedor no lo había registrado: reenvía el POST con el mismo claim_ref', async () => {
    const { claimId } = await onePendingClaim();
    const scope = provider()
      .post('/v1/confirmations', forClaim(claimId))
      .reply(neverResponds)
      .get(`/v1/confirmations/${claimId}`)
      .reply(404, { error: 'Not Found' })
      .post('/v1/confirmations', forClaim(claimId))
      .reply(200, { claim_ref: claimId, status: 'CONFIRMED' });

    await drainUntil(makeWorker(), isStatus(claimId, 'CONFIRMED'));

    expect(scope.isDone()).toBe(true);
    expect(await attemptsOf(claimId)).toEqual([
      { kind: 'POST', http_status: null, outcome: 'AMBIGUOUS' },
      { kind: 'GET', http_status: 404, outcome: 'NOT_FOUND' },
      { kind: 'POST', http_status: 200, outcome: 'CONFIRMED' },
    ]);
  });

  it('IT-31: tras un 503, el reenvío recibe 409 REJECTED: FAILED y cupo en cuarentena', async () => {
    const { promotionId, claimId } = await onePendingClaim();
    const scope = provider()
      .post('/v1/confirmations', forClaim(claimId))
      .reply(503, { error: 'Service Unavailable' })
      .post('/v1/confirmations', forClaim(claimId))
      .reply(409, { claim_ref: claimId, status: 'REJECTED' });

    await drainUntil(makeWorker(), isStatus(claimId, 'FAILED'));

    expect(scope.isDone()).toBe(true);
    expect((await slotOf(promotionId))?.status).toBe('QUARANTINE');
    expect(await attemptsOf(claimId)).toEqual([
      { kind: 'POST', http_status: 503, outcome: 'RETRYABLE' },
      { kind: 'POST', http_status: 409, outcome: 'REJECTED' },
    ]);
  });

  it('IT-32: un 400 aparta el mensaje y marca el reclamo para revisión, sin FAILED ni reencolado', async () => {
    const { promotionId, claimId } = await onePendingClaim();
    provider()
      .post('/v1/confirmations', forClaim(claimId))
      .reply(400, { error: 'Bad Request' });
    const worker = makeWorker();

    await worker.tick();

    expect(await claimState(claimId)).toMatchObject({
      status: 'PENDING',
      needs_review: true,
      processing_until: null,
    });
    expect((await slotOf(promotionId))?.status).toBe('HELD');
    const [message] = await messagesOf(claimId);
    expect(message?.dead_lettered_at).not.toBeNull();
    expect(message?.processed_at).toBeNull();
    expect(message?.last_error).toMatch(/POST 400/);

    // No se vuelve a entregar.
    await sleep(50);
    expect(await worker.tick()).toBe(0);
    expect(await attemptsOf(claimId)).toHaveLength(1);

    // El scheduler no lo reencola, aunque se considere atascado desde ya.
    const scheduler = createPromotionScheduler(db.pool, testConfig(), {
      stalePendingMs: 0,
    });
    await scheduler.runCycle();
    expect(await messagesOf(claimId)).toHaveLength(1);
    expect((await claimState(claimId))?.status).toBe('PENDING');
  });

  const isSlotStatus = (promotionId: string, status: string) => async () =>
    (await slotOf(promotionId))?.status === status;

  /** Lleva un reclamo a NEEDS_APPROVAL: un solo POST sin respuesta con WORKER_MAX_UNANSWERED=1. */
  async function claimAwaitingApproval() {
    const { promotionId, claimId } = await onePendingClaim();
    provider()
      .post('/v1/confirmations', forClaim(claimId))
      .reply(neverResponds);
    await drainUntil(
      makeWorker({ WORKER_MAX_UNANSWERED: '1' }),
      isSlotStatus(promotionId, 'NEEDS_APPROVAL'),
    );
    return { promotionId, claimId };
  }

  it('IT-37: tras WORKER_MAX_UNANSWERED llamadas sin respuesta seguidas, el cupo pasa a NEEDS_APPROVAL y no se reintenta más', async () => {
    const { promotionId, claimId } = await onePendingClaim();
    const scope = provider()
      .post('/v1/confirmations', forClaim(claimId))
      .reply(neverResponds)
      .get(`/v1/confirmations/${claimId}`)
      .times(2)
      .reply(neverResponds);
    const worker = makeWorker({ WORKER_MAX_UNANSWERED: '3' });

    await drainUntil(worker, isSlotStatus(promotionId, 'NEEDS_APPROVAL'));

    expect(scope.isDone()).toBe(true);
    expect(await attemptsOf(claimId)).toEqual([
      { kind: 'POST', http_status: null, outcome: 'AMBIGUOUS' },
      { kind: 'GET', http_status: null, outcome: 'UNKNOWN' },
      { kind: 'GET', http_status: null, outcome: 'UNKNOWN' },
    ]);
    // Error técnico: nunca FAILED (invariante 7). El cupo sigue retenido por su reclamo.
    expect(await claimState(claimId)).toMatchObject({
      status: 'PENDING',
      needs_review: false,
      processing_until: null,
    });
    expect(await slotOf(promotionId)).toMatchObject({
      status: 'NEEDS_APPROVAL',
      claim_id: claimId,
    });
    const [message] = await messagesOf(claimId);
    expect(message?.dead_lettered_at).not.toBeNull();
    expect(message?.processed_at).toBeNull();
    expect(message?.last_error).toMatch(
      /Sin respuesta del proveedor 3 veces seguidas/,
    );

    // No se vuelve a entregar.
    await sleep(50);
    expect(await worker.tick()).toBe(0);

    // Un mensaje duplicado se descarta sin llamar al proveedor (invariante 5).
    await db.pool.query(
      `INSERT INTO outbox (claim_id, type, payload)
       SELECT claim_id, type, payload FROM outbox WHERE claim_id = $1`,
      [claimId],
    );
    expect(await worker.tick()).toBe(1);
    expect(await attemptsOf(claimId)).toHaveLength(3);
    expect((await messagesOf(claimId))[1]?.processed_at).not.toBeNull();

    // El scheduler no lo reencola, aunque se considere atascado desde ya.
    const scheduler = createPromotionScheduler(db.pool, testConfig(), {
      stalePendingMs: 0,
    });
    await scheduler.runCycle();
    expect(await messagesOf(claimId)).toHaveLength(2);

    // El reporte lo cuenta en pending y en awaiting_approval_slots.
    await expect(promotions.report(promotionId)).resolves.toMatchObject({
      pending: 1,
      confirmed: 0,
      failed: 0,
      awaiting_approval_slots: 1,
    });
    await expectInvariants(db.pool);
  });

  it('IT-38: una respuesta del proveedor reinicia la cuenta de llamadas sin respuesta y el 503 no cuenta', async () => {
    const { promotionId, claimId } = await onePendingClaim();
    // Con tope 2, dos llamadas sin respuesta seguidas lo apartarían; aquí nunca son seguidas.
    const scope = provider()
      .post('/v1/confirmations', forClaim(claimId))
      .reply(503, { error: 'Service Unavailable' })
      .post('/v1/confirmations', forClaim(claimId))
      .reply(neverResponds)
      .get(`/v1/confirmations/${claimId}`)
      .reply(503, { error: 'Service Unavailable' })
      .get(`/v1/confirmations/${claimId}`)
      .reply(neverResponds)
      .get(`/v1/confirmations/${claimId}`)
      .reply(200, { claim_ref: claimId, status: 'CONFIRMED' });

    await drainUntil(
      makeWorker({ WORKER_MAX_UNANSWERED: '2' }),
      isStatus(claimId, 'CONFIRMED'),
    );

    expect(scope.isDone()).toBe(true);
    expect((await slotOf(promotionId))?.status).toBe('CONFIRMED');
    expect(await attemptsOf(claimId)).toEqual([
      { kind: 'POST', http_status: 503, outcome: 'RETRYABLE' },
      { kind: 'POST', http_status: null, outcome: 'AMBIGUOUS' },
      { kind: 'GET', http_status: 503, outcome: 'UNKNOWN' },
      { kind: 'GET', http_status: null, outcome: 'UNKNOWN' },
      { kind: 'GET', http_status: 200, outcome: 'CONFIRMED' },
    ]);
    await expectInvariants(db.pool);
  });

  it('IT-39: la aprobación manual confirma el reclamo y su cupo NEEDS_APPROVAL sin llamar al proveedor', async () => {
    const { promotionId, claimId } = await claimAwaitingApproval();
    expect(await attemptsOf(claimId)).toHaveLength(1);

    // Dos aprobaciones a la vez: una confirma y la otra recibe 409.
    const results = await Promise.allSettled([
      claims.approve(claimId),
      claims.approve(claimId),
    ]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(fulfilled[0]?.value).toEqual({
      claim_id: claimId,
      status: 'CONFIRMED',
    });
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toBeInstanceOf(ConflictException);

    expect(await claimState(claimId)).toMatchObject({
      status: 'CONFIRMED',
      processing_until: null,
    });
    expect(await slotOf(promotionId)).toMatchObject({
      status: 'CONFIRMED',
      claim_id: claimId,
    });
    // Sin llamadas nuevas al proveedor.
    expect(await attemptsOf(claimId)).toHaveLength(1);
    await expect(promotions.report(promotionId)).resolves.toMatchObject({
      confirmed: 1,
      pending: 0,
      awaiting_approval_slots: 0,
    });
    await expectInvariants(db.pool);
  });

  it('IT-39: solo se aprueba un cupo NEEDS_APPROVAL: 409 para un PENDING en curso y 404 si el reclamo no existe', async () => {
    const { promotionId, claimId } = await onePendingClaim();

    // PENDING con su cupo HELD: todavía está en manos del proveedor.
    await expect(claims.approve(claimId)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect((await claimState(claimId))?.status).toBe('PENDING');
    expect((await slotOf(promotionId))?.status).toBe('HELD');

    await expect(
      claims.approve('00000000-0000-4000-8000-000000000000'),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expectInvariants(db.pool);
  });
});
