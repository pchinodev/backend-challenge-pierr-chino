import { afterEach, describe, expect, it, vi } from 'vitest';
import { PromotionScheduler } from './promotion.scheduler.js';

function fakes() {
  const calls: string[] = [];
  const waitlist = {
    expiredQuarantineSlots: vi.fn(() => {
      calls.push('expiredQuarantineSlots');
      return Promise.resolve([
        { slotId: '1', promotionId: 'p1' },
        { slotId: '2', promotionId: 'p1' },
        { slotId: '3', promotionId: 'p2' },
      ]);
    }),
    releaseQuarantinedSlot: vi.fn((slotId: string) => {
      calls.push(`release:${slotId}`);
      const results = {
        '1': { kind: 'REASSIGNED', claimId: 'c1' },
        '2': { kind: 'FREED' },
        '3': { kind: 'SKIPPED' },
      } as const;
      return Promise.resolve(results[slotId as '1' | '2' | '3']);
    }),
    promotionsWithFreeSlotsAndWaitlist: vi.fn(() => {
      calls.push('promotionsWithFreeSlotsAndWaitlist');
      return Promise.resolve(['p5']);
    }),
    fillFreeSlots: vi.fn((promotionId: string) => {
      calls.push(`fill:${promotionId}`);
      return Promise.resolve([
        { promotionId, slotId: '8', claimId: 'c8' },
        { promotionId, slotId: '9', claimId: 'c9' },
      ]);
    }),
    expireWaitlists: vi.fn(() => {
      calls.push('expireWaitlists');
      return Promise.resolve([
        { promotionId: 'p3', expired: 2 },
        { promotionId: 'p4', expired: 1 },
      ]);
    }),
  };
  const confirmations = {
    requeueStalePending: vi.fn((staleMs: number) => {
      calls.push(`requeue:${staleMs}`);
      return Promise.resolve([{ claimId: 'c9', promotionId: 'p1' }]);
    }),
  };
  return { calls, waitlist, confirmations };
}

describe('PromotionScheduler', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('un ciclo: fin de cuarentena, cupos libres con espera, vencimiento y reencolado, con sus conteos', async () => {
    const { calls, waitlist, confirmations } = fakes();
    const scheduler = new PromotionScheduler(waitlist, confirmations, {
      intervalMs: 1_000,
      stalePendingMs: 300_000,
    });

    await expect(scheduler.runCycle()).resolves.toEqual({
      reassigned: 1,
      freed: 1,
      filled: 2,
      expired: 3,
      requeued: 1,
    });
    expect(calls).toEqual([
      'expiredQuarantineSlots',
      'release:1',
      'release:2',
      'release:3',
      'promotionsWithFreeSlotsAndWaitlist',
      'fill:p5',
      'expireWaitlists',
      'requeue:300000',
    ]);
    expect(waitlist.releaseQuarantinedSlot).toHaveBeenCalledWith('3', 'p2');
  });

  it('repite el ciclo cada intervalo y un error no detiene el bucle', async () => {
    vi.useFakeTimers();
    const { waitlist, confirmations } = fakes();
    waitlist.expiredQuarantineSlots.mockRejectedValueOnce(
      new Error('Postgres caído'),
    );
    const scheduler = new PromotionScheduler(waitlist, confirmations, {
      intervalMs: 1_000,
      stalePendingMs: 0,
    });

    scheduler.start();
    await vi.advanceTimersByTimeAsync(0);
    // El primer ciclo falló antes de llegar al barrido.
    expect(waitlist.expireWaitlists).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1_000);
    expect(waitlist.expireWaitlists).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(waitlist.expireWaitlists).toHaveBeenCalledTimes(2);

    await scheduler.stop();
  });

  it('no superpone ciclos y stop() espera el ciclo en curso', async () => {
    vi.useFakeTimers();
    const { waitlist, confirmations } = fakes();
    let finish: () => void = () => undefined;
    waitlist.expireWaitlists.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve([]);
        }),
    );
    const scheduler = new PromotionScheduler(waitlist, confirmations, {
      intervalMs: 10,
      stalePendingMs: 0,
    });

    scheduler.start();
    await vi.advanceTimersByTimeAsync(100);
    // El ciclo sigue en curso: no empezó otro aunque pasaron varios intervalos.
    expect(waitlist.expiredQuarantineSlots).toHaveBeenCalledTimes(1);

    let stopped = false;
    const stopping = scheduler.stop().then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false);

    finish();
    await stopping;
    expect(stopped).toBe(true);
    expect(confirmations.requeueStalePending).toHaveBeenCalledTimes(1);
    expect(waitlist.expiredQuarantineSlots).toHaveBeenCalledTimes(1);
  });
});
