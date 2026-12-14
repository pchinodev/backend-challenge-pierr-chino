import type NockType from 'nock';
import type pg from 'pg';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from 'vitest';
import { ClaimsService } from '../../src/claims/claims.service.js';
import { WaitlistRepository } from '../../src/claims/waitlist.repository.js';
import { loadConfig } from '../../src/config/config.js';
import { createConfirmationWorker } from '../../src/confirmation/confirmation.module.js';
import { ConfirmationRepository } from '../../src/confirmation/confirmation.repository.js';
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

const testConfig = () =>
  loadConfig({
    PROVIDER_URL: PROVIDER,
    // Aquí no se prueban timeouts: holgura para que una respuesta simulada nunca corte.
    PROVIDER_TIMEOUT_MS: '5000',
    QUARANTINE_MINUTES: '10',
    WORKER_CONCURRENCY: '5',
    WORKER_POLL_MS: '20',
    WORKER_RETRY_BASE_MS: '1',
    WORKER_RETRY_MAX_MS: '10',
    SCHEDULER_INTERVAL_MS: '100',
    LOG_LEVEL: 'silent',
  });

interface ProviderBody {
  claim_ref: string;
}

describe('Scheduler: cuarentena, vencimiento y reencolado (integración)', () => {
  let db: Awaited<ReturnType<typeof startPostgres>>;
  // nock se importa después de levantar Postgres: al cargarse intercepta todo http,
  // incluido el socket con el que Testcontainers habla con Docker.
  let nock: typeof NockType;
  let promotions: PromotionsService;
  let claims: ClaimsService;
  let waitlist: WaitlistRepository;
  let confirmations: ConfirmationRepository;

  beforeAll(async () => {
    db = await startPostgres();
    await runMigrations(db.pool);
    promotions = new PromotionsService(db.pool);
    claims = new ClaimsService(db.pool);
    waitlist = new WaitlistRepository(db.pool);
    confirmations = new ConfirmationRepository(db.pool);
    nock = (await import('nock')).default;
    nock.disableNetConnect();
    nock.enableNetConnect((host) => !host.startsWith('provider.test'));
  });

  // El scheduler recorre toda la base: cada caso empieza vacío para que sus conteos sean exactos.
  beforeEach(async () => {
    await db.pool.query(
      'TRUNCATE claim_attempts, outbox, slots, claims, promotions',
    );
  });

  afterEach(async () => {
    nock.cleanAll();
    // Cada escenario deja la base íntegra (cupos, reclamos y outbox coherentes).
    await expectInvariants(db.pool);
  });

  afterAll(async () => {
    nock?.enableNetConnect();
    nock?.restore();
    await db?.stop();
  });

  const scheduler = (stalePendingMs?: number) =>
    createPromotionScheduler(
      db.pool,
      testConfig(),
      stalePendingMs === undefined ? {} : { stalePendingMs },
    );

  const makeWorker = () => {
    const config = testConfig();
    return createConfirmationWorker(
      db.pool,
      new ProviderClient(config),
      config,
    );
  };

  const provider = () => nock(PROVIDER);
  const forClaim = (claimId: string) => (body: ProviderBody) =>
    body.claim_ref === claimId;

  /** Promoción vigente con n cupos. */
  async function promotion(totalSlots: number): Promise<string> {
    const created = await promotions.create({
      name: 'IT scheduler',
      total_slots: totalSlots,
      starts_at: iso(-HOUR),
      ends_at: iso(HOUR),
    });
    return created.id;
  }

  async function claim(
    promotionId: string,
    userId: string,
    expected: 'PENDING' | 'WAITLISTED',
  ): Promise<string> {
    const result = await claims.claim(promotionId, userId);
    expect(result.claim.status).toBe(expected);
    return result.claim.claim_id;
  }

  /** Rechazo de negocio como lo aplica el worker; su mensaje queda resuelto. */
  async function reject(claimId: string): Promise<void> {
    expect(await confirmations.reject(claimId, 10)).toBe(true);
    await db.pool.query(
      'UPDATE outbox SET processed_at = now() WHERE claim_id = $1',
      [claimId],
    );
  }

  /** "Avanza el reloj" hasta el fin de las cuarentenas de la promoción. */
  async function endQuarantine(promotionId: string, agoMs = 1_000) {
    await db.pool.query(
      `UPDATE slots
          SET quarantine_until = now() - make_interval(secs => $2::double precision / 1000)
        WHERE promotion_id = $1 AND status = 'QUARANTINE'`,
      [promotionId, agoMs],
    );
  }

  /** "Avanza el reloj" más allá de ends_at. */
  async function expirePromotion(promotionId: string, agoMs = 1_000) {
    await db.pool.query(
      `UPDATE promotions
          SET starts_at = now() - interval '2 hours',
              ends_at = now() - make_interval(secs => $2::double precision / 1000)
        WHERE id = $1`,
      [promotionId, agoMs],
    );
  }

  async function claimRow(claimId: string) {
    const { rows } = await db.pool.query<{
      status: string;
      failure_reason: string | null;
    }>('SELECT status, failure_reason FROM claims WHERE id = $1', [claimId]);
    return rows[0];
  }

  const statusOf = async (claimId: string) => (await claimRow(claimId))?.status;

  async function slotsOf(promotionId: string) {
    const { rows } = await db.pool.query<{
      id: string;
      status: string;
      claim_id: string | null;
      quarantine_until: Date | null;
    }>(
      `SELECT id, status, claim_id, quarantine_until
         FROM slots WHERE promotion_id = $1 ORDER BY id`,
      [promotionId],
    );
    return rows;
  }

  async function liveMessagesOf(claimId: string) {
    const { rows } = await db.pool.query<{
      payload: Record<string, string>;
    }>(
      `SELECT payload FROM outbox
        WHERE claim_id = $1 AND processed_at IS NULL AND dead_lettered_at IS NULL`,
      [claimId],
    );
    return rows;
  }

  /** Un cupo con cuarentena vencida y dos personas en espera (u2 antes que u3). */
  async function quarantineWithWaitlist() {
    const promotionId = await promotion(1);
    const u1 = await claim(promotionId, 'u1', 'PENDING');
    const u2 = await claim(promotionId, 'u2', 'WAITLISTED');
    const u3 = await claim(promotionId, 'u3', 'WAITLISTED');
    await reject(u1);
    await endQuarantine(promotionId);
    const [slot] = await slotsOf(promotionId);
    return { promotionId, slotId: slot?.id as string, u1, u2, u3 };
  }

  it('IT-10: al terminar la cuarentena el cupo pasa al primero en espera', async () => {
    const { promotionId, slotId, u2, u3 } = await quarantineWithWaitlist();

    await expect(scheduler().runCycle()).resolves.toEqual({
      reassigned: 1,
      freed: 0,
      filled: 0,
      expired: 0,
      requeued: 0,
    });

    expect(await statusOf(u2)).toBe('PENDING');
    expect(await statusOf(u3)).toBe('WAITLISTED');
    expect(await slotsOf(promotionId)).toEqual([
      { id: slotId, status: 'HELD', claim_id: u2, quarantine_until: null },
    ]);
    expect(await liveMessagesOf(u2)).toEqual([
      {
        payload: { claim_id: u2, user_id: 'u2', promotion_id: promotionId },
      },
    ]);
    expect(await liveMessagesOf(u3)).toEqual([]);
  });

  it('IT-11: cuarentena vencida sin nadie en espera: el cupo queda FREE', async () => {
    const promotionId = await promotion(1);
    const u1 = await claim(promotionId, 'u1', 'PENDING');
    await reject(u1);
    await endQuarantine(promotionId);

    await expect(scheduler().runCycle()).resolves.toMatchObject({
      reassigned: 0,
      freed: 1,
    });

    const [slot] = await slotsOf(promotionId);
    expect(slot).toMatchObject({
      status: 'FREE',
      claim_id: null,
      quarantine_until: null,
    });
    // Un cupo libre se toma con el flujo normal de reclamo.
    await claim(promotionId, 'u9', 'PENDING');
  });

  it('IT-12: el proveedor rechaza el cupo reasignado: FAILED y el cupo vuelve a cuarentena', async () => {
    const { promotionId, slotId, u2, u3 } = await quarantineWithWaitlist();
    await scheduler().runCycle();
    expect(await statusOf(u2)).toBe('PENDING');

    provider()
      .post('/v1/confirmations', forClaim(u2))
      .reply(422, { claim_ref: u2, status: 'REJECTED' });
    await makeWorker().tick();

    expect(await claimRow(u2)).toEqual({
      status: 'FAILED',
      failure_reason: 'REJECTED',
    });
    const [slot] = await slotsOf(promotionId);
    expect(slot).toMatchObject({
      id: slotId,
      status: 'QUARANTINE',
      claim_id: null,
    });
    expect(slot?.quarantine_until?.getTime()).toBeGreaterThan(Date.now());

    // Al terminar esta nueva cuarentena, el cupo sigue el orden: ahora le toca a u3.
    await endQuarantine(promotionId);
    await scheduler().runCycle();
    expect(await statusOf(u3)).toBe('PENDING');
  });

  it('IT-13: al vencer, WAITLISTED a FAILED, PENDING intacto y el cupo de cuarentena queda FREE', async () => {
    const promotionId = await promotion(2);
    const u1 = await claim(promotionId, 'u1', 'PENDING');
    const u2 = await claim(promotionId, 'u2', 'PENDING');
    const u3 = await claim(promotionId, 'u3', 'WAITLISTED');
    const u4 = await claim(promotionId, 'u4', 'WAITLISTED');
    await reject(u2);
    await expirePromotion(promotionId);

    await expect(scheduler().runCycle()).resolves.toEqual({
      reassigned: 0,
      freed: 0,
      filled: 0,
      expired: 2,
      requeued: 0,
    });
    for (const waiting of [u3, u4]) {
      expect(await claimRow(waiting)).toEqual({
        status: 'FAILED',
        failure_reason: 'EXPIRED',
      });
    }
    expect(await statusOf(u1)).toBe('PENDING');
    expect((await slotsOf(promotionId)).map((s) => s.status).sort()).toEqual([
      'HELD',
      'QUARANTINE',
    ]);
    // El PENDING sigue teniendo su mensaje: se seguirá confirmando.
    expect(await liveMessagesOf(u1)).toHaveLength(1);

    // Termina la cuarentena después del vencimiento: el cupo queda libre, sin reasignar.
    await endQuarantine(promotionId);
    await expect(scheduler().runCycle()).resolves.toMatchObject({
      reassigned: 0,
      freed: 1,
    });
    expect((await slotsOf(promotionId)).map((s) => s.status).sort()).toEqual([
      'FREE',
      'HELD',
    ]);
    expect(await statusOf(u1)).toBe('PENDING');

    // El barrido se repite en cada ciclo sin efectos de más.
    await expect(scheduler().runCycle()).resolves.toEqual({
      reassigned: 0,
      freed: 0,
      filled: 0,
      expired: 0,
      requeued: 0,
    });
  });

  it('IT-23: reencola un PENDING atascado, salvo needs_review o con mensaje vivo, y llega a estado final', async () => {
    const promotionId = await promotion(3);
    const lost = await claim(promotionId, 'u1', 'PENDING');
    const review = await claim(promotionId, 'u2', 'PENDING');
    const alive = await claim(promotionId, 'u3', 'PENDING');
    // u1: su mensaje se perdió (resuelto sin que el reclamo llegara a estado final).
    await db.pool.query(
      'UPDATE outbox SET processed_at = now() WHERE claim_id = $1',
      [lost],
    );
    // u2: un 400 del proveedor lo marcó para revisión y apartó su mensaje.
    await confirmations.markNeedsReview(review);
    await db.pool.query(
      'UPDATE outbox SET dead_lettered_at = now() WHERE claim_id = $1',
      [review],
    );

    // Con el umbral real (5 min) nada está atascado todavía.
    expect((await scheduler().runCycle()).requeued).toBe(0);

    // Con umbral 0 solo se reencola el que perdió su mensaje, y una sola vez.
    expect((await scheduler(0).runCycle()).requeued).toBe(1);
    expect(await liveMessagesOf(lost)).toEqual([
      { payload: { claim_id: lost, user_id: 'u1', promotion_id: promotionId } },
    ]);
    expect(await liveMessagesOf(review)).toEqual([]);
    expect(await liveMessagesOf(alive)).toHaveLength(1);
    expect((await scheduler(0).runCycle()).requeued).toBe(0);

    for (const claimId of [lost, alive]) {
      provider()
        .post('/v1/confirmations', forClaim(claimId))
        .reply(200, { claim_ref: claimId, status: 'CONFIRMED' });
    }
    await makeWorker().tick();

    expect(await statusOf(lost)).toBe('CONFIRMED');
    expect(await statusOf(alive)).toBe('CONFIRMED');
    expect(await statusOf(review)).toBe('PENDING');
  });

  it('IT-25: FIFO con la cabeza bloqueada: la reasignación espera y el cupo va a u2', async () => {
    const { promotionId, slotId, u2, u3 } = await quarantineWithWaitlist();

    const blocker: pg.PoolClient = await db.pool.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT id FROM claims WHERE id = $1 FOR UPDATE', [
        u2,
      ]);

      let settled = false;
      const release = waitlist
        .releaseQuarantinedSlot(slotId, promotionId)
        .finally(() => {
          settled = true;
        });

      await sleep(300);
      // Sin SKIP LOCKED: no salta a u3, espera a que se libere u2.
      expect(settled).toBe(false);
      expect(await statusOf(u3)).toBe('WAITLISTED');

      await blocker.query('COMMIT');
      await expect(release).resolves.toEqual({
        kind: 'REASSIGNED',
        claimId: u2,
      });
    } finally {
      blocker.release();
    }

    expect(await statusOf(u2)).toBe('PENDING');
    expect(await statusOf(u3)).toBe('WAITLISTED');
    expect((await slotsOf(promotionId))[0]?.claim_id).toBe(u2);
  });

  it('IT-26: un reclamo que entra en espera en el borde del vencimiento lo recoge el barrido siguiente', async () => {
    const promotionId = await promotion(1);
    await claim(promotionId, 'u1', 'PENDING');

    // Transacción de reclamo abierta antes del vencimiento (valida now() < ends_at).
    const late: pg.PoolClient = await db.pool.connect();
    let lateId: string | undefined;
    try {
      await late.query('BEGIN');
      const inserted = await late.query<{ id: string }>(
        `INSERT INTO claims (promotion_id, user_id, status)
         SELECT p.id, 'u2', 'WAITLISTED' FROM promotions p
          WHERE p.id = $1 AND now() >= p.starts_at AND now() < p.ends_at
         RETURNING id`,
        [promotionId],
      );
      lateId = inserted.rows[0]?.id;
      expect(lateId).toBeDefined();

      // Vence la promoción y corre el barrido antes del commit: no lo ve.
      await expirePromotion(promotionId);
      expect(await waitlist.expireWaitlists()).toEqual([]);

      await late.query('COMMIT');
    } finally {
      late.release();
    }

    // El barrido siguiente lo recoge.
    expect(await waitlist.expireWaitlists()).toEqual([
      { promotionId, expired: 1 },
    ]);
    expect(await claimRow(lateId as string)).toEqual({
      status: 'FAILED',
      failure_reason: 'EXPIRED',
    });
    const { rows } = await db.pool.query(
      `SELECT 1 FROM claims WHERE promotion_id = $1 AND status = 'WAITLISTED'`,
      [promotionId],
    );
    expect(rows).toHaveLength(0);
  });

  it('IT-27: un cupo que sale de cuarentena tras el vencimiento queda FREE aunque haya espera', async () => {
    const promotionId = await promotion(1);
    const u1 = await claim(promotionId, 'u1', 'PENDING');
    const u2 = await claim(promotionId, 'u2', 'WAITLISTED');
    const u3 = await claim(promotionId, 'u3', 'WAITLISTED');
    await reject(u1);
    // La cuarentena termina después de ends_at.
    await expirePromotion(promotionId, 2_000);
    await endQuarantine(promotionId, 1_000);
    const [slot] = await slotsOf(promotionId);

    // La reasignación sola (antes del barrido) ya se niega: revalida la vigencia.
    await expect(
      waitlist.releaseQuarantinedSlot(slot?.id as string, promotionId),
    ).resolves.toEqual({ kind: 'FREED' });
    expect(await statusOf(u2)).toBe('WAITLISTED');
    expect(await statusOf(u3)).toBe('WAITLISTED');
    expect(await liveMessagesOf(u2)).toEqual([]);
    expect((await slotsOf(promotionId))[0]?.status).toBe('FREE');

    // El ciclo completo deja a los que esperaban en FAILED, nunca PENDING.
    await scheduler().runCycle();
    expect(await statusOf(u2)).toBe('FAILED');
    expect(await statusOf(u3)).toBe('FAILED');
    expect((await slotsOf(promotionId))[0]?.status).toBe('FREE');
  });

  it('IT-33: un cupo que vuelve a FREE por un rollback se da al primero en espera, no a un reclamo nuevo', async () => {
    const promotionId = await promotion(1);

    // Un reclamo toma el único cupo y todavía no hace commit.
    const rolledBack: pg.PoolClient = await db.pool.connect();
    try {
      await rolledBack.query('BEGIN');
      const inserted = await rolledBack.query<{ id: string }>(
        `INSERT INTO claims (promotion_id, user_id, status)
         VALUES ($1, 'u1', 'WAITLISTED') RETURNING id`,
        [promotionId],
      );
      await rolledBack.query(
        `UPDATE slots SET status = 'HELD', claim_id = $2
          WHERE id = (SELECT id FROM slots WHERE promotion_id = $1 AND status = 'FREE'
                       LIMIT 1 FOR UPDATE SKIP LOCKED)`,
        [promotionId, inserted.rows[0]?.id],
      );

      // Mientras tanto, u2 y u3 saltan el cupo bloqueado (SKIP LOCKED) y quedan en espera.
      const u2 = await claim(promotionId, 'u2', 'WAITLISTED');
      const u3 = await claim(promotionId, 'u3', 'WAITLISTED');

      // El primer reclamo falla y hace rollback: el cupo vuelve a FREE con gente esperando.
      await rolledBack.query('ROLLBACK');
      expect((await slotsOf(promotionId))[0]?.status).toBe('FREE');

      await expect(scheduler().runCycle()).resolves.toMatchObject({
        filled: 1,
      });

      expect(await statusOf(u2)).toBe('PENDING');
      expect(await statusOf(u3)).toBe('WAITLISTED');
      expect((await slotsOf(promotionId))[0]).toMatchObject({
        status: 'HELD',
        claim_id: u2,
      });
      expect(await liveMessagesOf(u2)).toHaveLength(1);
      // Un reclamo nuevo ya no encuentra cupo: no se salta la fila.
      await claim(promotionId, 'u4', 'WAITLISTED');
    } finally {
      rolledBack.release();
    }
  });

  it('IT-33: en una promoción vencida no se reparten cupos libres', async () => {
    const promotionId = await promotion(1);
    const u1 = await claim(promotionId, 'u1', 'PENDING');
    const u2 = await claim(promotionId, 'u2', 'WAITLISTED');
    // El cupo queda libre (por ejemplo, tras una cuarentena) y la promoción vence.
    await reject(u1);
    await endQuarantine(promotionId);
    await expirePromotion(promotionId);
    const [slot] = await slotsOf(promotionId);
    await expect(
      waitlist.releaseQuarantinedSlot(slot?.id as string, promotionId),
    ).resolves.toEqual({ kind: 'FREED' });
    // Ahora sí: un cupo FREE y alguien en espera, pero la promoción ya venció.
    expect(await statusOf(u2)).toBe('WAITLISTED');

    await expect(waitlist.fillFreeSlots(promotionId)).resolves.toEqual([]);
    expect(await waitlist.promotionsWithFreeSlotsAndWaitlist()).not.toContain(
      promotionId,
    );
    expect(await statusOf(u2)).toBe('WAITLISTED');
    await scheduler().runCycle();
    expect(await statusOf(u2)).toBe('FAILED');
  });
});
