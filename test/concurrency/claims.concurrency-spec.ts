import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Agent, request } from 'undici';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../../src/app.module.js';
import { ClaimsService } from '../../src/claims/claims.service.js';
import { configureApp } from '../../src/app.setup.js';
import { loadConfig } from '../../src/config/config.js';
import { ConfirmationRepository } from '../../src/confirmation/confirmation.repository.js';
import { runMigrations } from '../../src/database/migrator.js';
import { createPromotionScheduler } from '../../src/scheduler/scheduler.module.js';
import { expectInvariants } from '../support/invariants.js';
import { startPostgres } from '../support/postgres.js';

const HOUR = 3_600_000;
const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();

interface ClaimBody {
  claim_id: string;
  status: string;
}

/**
 * API real (Nest + Postgres en Testcontainers) escuchando en un puerto local, y
 * peticiones HTTP reales con undici. No hay worker: los cupos tomados quedan HELD,
 * que es justo el estado que el invariante 1 tiene que acotar.
 */
describe('Reclamos simultáneos (concurrencia)', () => {
  let db: Awaited<ReturnType<typeof startPostgres>>;
  let app: INestApplication;
  let baseUrl: string;
  // Las 2.000 peticiones se lanzan a la vez; undici las reparte en hasta 200 sockets
  // keep-alive. Más sockets simultáneos desbordan la cola de aceptación del loopback
  // (en Windows, ECONNREFUSED) sin cambiar lo que se prueba: el cuello real es el
  // pool de Postgres de la API (20 conexiones), muy por debajo.
  const agent = new Agent({ connections: 200 });

  beforeAll(async () => {
    db = await startPostgres();
    await runMigrations(db.pool);
    const config = loadConfig({
      DATABASE_URL: db.container.getConnectionUri(),
      LOG_LEVEL: 'silent',
    });
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule.forRoot(config)],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    configureApp(app);
    await app.init();

    // Backlog amplio para aceptar la ráfaga completa de conexiones.
    const server = app.getHttpServer() as Server;
    await new Promise<void>((resolve) =>
      server.listen({ port: 0, host: '127.0.0.1', backlog: 4_096 }, resolve),
    );
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  // Después de cada caso, la base entera cumple los invariantes de integridad.
  afterEach(async () => {
    await expectInvariants(db.pool);
  });

  afterAll(async () => {
    await agent.close();
    await app?.close();
    await db?.stop();
  });

  async function createPromotion(totalSlots: number): Promise<string> {
    const res = await request(`${baseUrl}/promotions`, {
      method: 'POST',
      dispatcher: agent,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'CT concurrencia',
        total_slots: totalSlots,
        starts_at: iso(-HOUR),
        ends_at: iso(HOUR),
      }),
    });
    expect(res.statusCode).toBe(201);
    return ((await res.body.json()) as { id: string }).id;
  }

  async function claim(
    promotionId: string,
    userId: string,
  ): Promise<{ status: number; body: ClaimBody }> {
    const res = await request(`${baseUrl}/promotions/${promotionId}/claims`, {
      method: 'POST',
      dispatcher: agent,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ user_id: userId }),
    });
    return {
      status: res.statusCode,
      body: (await res.body.json()) as ClaimBody,
    };
  }

  /** Verificación del invariante del plan: cupos ocupados de la promoción. */
  async function occupiedSlots(promotionId: string): Promise<number> {
    const { rows } = await db.pool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM slots
        WHERE promotion_id = $1 AND status IN ('HELD', 'CONFIRMED')`,
      [promotionId],
    );
    return rows[0]?.count ?? 0;
  }

  async function claimsByStatus(promotionId: string) {
    const { rows } = await db.pool.query<{ status: string; count: number }>(
      `SELECT status, count(*)::int AS count FROM claims
        WHERE promotion_id = $1 GROUP BY status ORDER BY status`,
      [promotionId],
    );
    return Object.fromEntries(rows.map((r) => [r.status, r.count]));
  }

  /**
   * Mide los cupos ocupados cada pocos ms mientras corre la ráfaga, para comprobar
   * que el tope se cumple en todo momento y no solo al final.
   */
  function sampleOccupied(promotionId: string) {
    let max = 0;
    let samples = 0;
    let running = true;
    const loop = (async () => {
      while (running) {
        max = Math.max(max, await occupiedSlots(promotionId));
        samples++;
        await new Promise((r) => setTimeout(r, 5));
      }
    })();
    return async () => {
      running = false;
      await loop;
      return { max, samples };
    };
  }

  it('CT-01: 2.000 usuarios distintos sobre 5 cupos: exactamente 5 ocupados y 1.995 WAITLISTED', async () => {
    const promotionId = await createPromotion(5);
    const stopSampling = sampleOccupied(promotionId);

    let responses: Awaited<ReturnType<typeof claim>>[];
    let sampled: { max: number; samples: number };
    try {
      responses = await Promise.all(
        Array.from({ length: 2_000 }, (_, i) =>
          claim(promotionId, `ct01-${i}`),
        ),
      );
    } finally {
      // Se detiene aunque falle la ráfaga, para no consultar un pool ya cerrado.
      sampled = await stopSampling();
    }

    // Respuestas HTTP: todas aceptadas, 5 con cupo.
    expect(responses.filter((r) => r.status !== 202)).toEqual([]);
    const byStatus = (status: string) =>
      responses.filter((r) => r.body.status === status).length;
    expect(byStatus('PENDING')).toBe(5);
    expect(byStatus('WAITLISTED')).toBe(1_995);
    expect(new Set(responses.map((r) => r.body.claim_id)).size).toBe(2_000);

    // Base de datos: nunca más de 5 ocupados, ni durante ni después.
    expect(sampled.samples).toBeGreaterThan(0);
    expect(sampled.max).toBeLessThanOrEqual(5);
    expect(await occupiedSlots(promotionId)).toBe(5);
    expect(await claimsByStatus(promotionId)).toEqual({
      PENDING: 5,
      WAITLISTED: 1_995,
    });

    // Cada cupo ocupado apunta a un reclamo PENDING distinto, con su mensaje en outbox.
    const { rows } = await db.pool.query<{ slots: number; outbox: number }>(
      `SELECT
         (SELECT count(DISTINCT s.claim_id)::int FROM slots s
            JOIN claims c ON c.id = s.claim_id
           WHERE s.promotion_id = $1 AND s.status = 'HELD' AND c.status = 'PENDING') AS slots,
         (SELECT count(*)::int FROM outbox o
            JOIN claims c ON c.id = o.claim_id
           WHERE c.promotion_id = $1) AS outbox`,
      [promotionId],
    );
    expect(rows[0]).toEqual({ slots: 5, outbox: 5 });
  });

  it('CT-02: un mismo usuario con 50 reclamos simultáneos deja una sola fila', async () => {
    const promotionId = await createPromotion(5);

    const responses = await Promise.all(
      Array.from({ length: 50 }, () => claim(promotionId, 'ct02-u1')),
    );

    // Uno crea el reclamo (202); el resto recibe el mismo reclamo (200).
    expect(responses.filter((r) => r.status === 202)).toHaveLength(1);
    expect(responses.filter((r) => r.status === 200)).toHaveLength(49);
    expect(new Set(responses.map((r) => r.body.claim_id)).size).toBe(1);

    const { rows } = await db.pool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM claims
        WHERE promotion_id = $1 AND user_id = 'ct02-u1'`,
      [promotionId],
    );
    expect(rows[0]?.count).toBe(1);
    expect(await occupiedSlots(promotionId)).toBe(1);
    const outbox = await db.pool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM outbox o
         JOIN claims c ON c.id = o.claim_id WHERE c.promotion_id = $1`,
      [promotionId],
    );
    expect(outbox.rows[0]?.count).toBe(1);
  });

  /** Ráfaga simultánea de reclamos de usuarios distintos, midiendo los ocupados durante. */
  async function burst(promotionId: string, prefix: string, count: number) {
    const stopSampling = sampleOccupied(promotionId);
    let responses: Awaited<ReturnType<typeof claim>>[];
    let sampled: { max: number; samples: number };
    try {
      responses = await Promise.all(
        Array.from({ length: count }, (_, i) =>
          claim(promotionId, `${prefix}-${i}`),
        ),
      );
    } finally {
      sampled = await stopSampling();
    }
    return { responses, sampled };
  }

  it('CT-05: 5.000 usuarios distintos sobre 500 cupos: exactamente 500 ocupados', async () => {
    const promotionId = await createPromotion(500);

    const { responses, sampled } = await burst(promotionId, 'ct05', 5_000);

    expect(responses.filter((r) => r.status !== 202)).toEqual([]);
    expect(responses.filter((r) => r.body.status === 'PENDING')).toHaveLength(
      500,
    );
    expect(sampled.max).toBeLessThanOrEqual(500);
    expect(await occupiedSlots(promotionId)).toBe(500);
    expect(await claimsByStatus(promotionId)).toEqual({
      PENDING: 500,
      WAITLISTED: 4_500,
    });
  });

  it('CT-06: 100 usuarios por el último cupo: uno solo lo obtiene', async () => {
    const promotionId = await createPromotion(1);

    const { responses, sampled } = await burst(promotionId, 'ct06', 100);

    expect(responses.filter((r) => r.status !== 202)).toEqual([]);
    expect(responses.filter((r) => r.body.status === 'PENDING')).toHaveLength(
      1,
    );
    expect(sampled.max).toBeLessThanOrEqual(1);
    expect(await claimsByStatus(promotionId)).toEqual({
      PENDING: 1,
      WAITLISTED: 99,
    });
  });

  describe('scheduler en paralelo', () => {
    const config = loadConfig({ LOG_LEVEL: 'silent' });
    const schedulers = (n: number) =>
      Array.from({ length: n }, () =>
        createPromotionScheduler(db.pool, config),
      );

    /**
     * Promoción con `slots` cupos, todos PENDING, y `waiting` personas en espera.
     * Rechaza los primeros `rejected` y deja su cuarentena ya vencida.
     */
    async function quarantinedWithWaitlist(
      prefix: string,
      slots: number,
      waiting: number,
      rejected: number,
    ) {
      const promotionId = await createPromotion(slots);
      const service = new ClaimsService(db.pool);
      const holders: string[] = [];
      for (let i = 0; i < slots; i++) {
        holders.push(
          (await service.claim(promotionId, `${prefix}-h${i}`)).claim.claim_id,
        );
      }
      const waitlist: string[] = [];
      for (let i = 0; i < waiting; i++) {
        waitlist.push(
          (await service.claim(promotionId, `${prefix}-w${i}`)).claim.claim_id,
        );
      }
      const confirmations = new ConfirmationRepository(db.pool);
      for (const id of holders.slice(0, rejected)) {
        expect(await confirmations.reject(id, 10)).toBe(true);
      }
      await db.pool.query(
        `UPDATE slots SET quarantine_until = now() - interval '1 second'
          WHERE promotion_id = $1 AND status = 'QUARANTINE'`,
        [promotionId],
      );
      return { promotionId, waitlist };
    }

    async function statuses(ids: string[]): Promise<string[]> {
      const { rows } = await db.pool.query<{ id: string; status: string }>(
        'SELECT id, status FROM claims WHERE id = ANY($1::uuid[])',
        [ids],
      );
      const byId = new Map(rows.map((r) => [r.id, r.status]));
      return ids.map((id) => byId.get(id) ?? 'MISSING');
    }

    it('CT-07: cinco schedulers a la vez sobre la misma cuarentena: una sola reasignación', async () => {
      const { promotionId, waitlist } = await quarantinedWithWaitlist(
        'ct07',
        1,
        3,
        1,
      );

      const results = await Promise.all(schedulers(5).map((s) => s.runCycle()));

      expect(results.reduce((sum, r) => sum + r.reassigned, 0)).toBe(1);
      expect(await statuses(waitlist)).toEqual([
        'PENDING',
        'WAITLISTED',
        'WAITLISTED',
      ]);
      const { rows } = await db.pool.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM outbox WHERE claim_id = $1`,
        [waitlist[0]],
      );
      expect(rows[0]?.count).toBe(1);
      expect(await occupiedSlots(promotionId)).toBe(1);
    });

    it('CT-08: varias cuarentenas que terminan a la vez se reasignan en orden de llegada', async () => {
      const { promotionId, waitlist } = await quarantinedWithWaitlist(
        'ct08',
        5,
        5,
        3,
      );

      await Promise.all(schedulers(3).map((s) => s.runCycle()));

      // Los tres primeros en llegar reciben los tres cupos; los demás siguen esperando.
      expect(await statuses(waitlist)).toEqual([
        'PENDING',
        'PENDING',
        'PENDING',
        'WAITLISTED',
        'WAITLISTED',
      ]);
      expect(await occupiedSlots(promotionId)).toBe(5);
    });
  });
});
