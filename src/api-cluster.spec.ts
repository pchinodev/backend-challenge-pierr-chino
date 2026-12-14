import type { Worker } from 'node:cluster';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiSupervisor, type ClusterLike } from './api-cluster.js';

/** Proceso hijo falso: muere al recibir SIGTERM, como uno real con shutdown hooks. */
function fakeWorker(pid: number) {
  const worker = Object.assign(new EventEmitter(), {
    dead: false,
    isDead() {
      return this.dead;
    },
    process: {
      pid,
      kill: vi.fn(() => {
        worker.dead = true;
        setImmediate(() => worker.emit('exit', 0, 'SIGTERM'));
      }),
    },
  });
  return worker;
}

function fakeCluster() {
  const emitter = new EventEmitter();
  const workers: Record<number, ReturnType<typeof fakeWorker>> = {};
  let nextPid = 100;
  const cluster = {
    fork: vi.fn(() => {
      const worker = fakeWorker(nextPid++);
      workers[worker.process.pid] = worker;
      return worker as unknown as Worker;
    }),
    on: (event: string, listener: (...args: unknown[]) => void) =>
      emitter.on(event, listener),
    get workers() {
      return workers as unknown as NodeJS.Dict<Worker>;
    },
  };
  /** Simula que un hijo murió solo (no por el apagado). */
  const crash = (pid: number) => {
    const worker = workers[pid];
    if (!worker) throw new Error(`no existe ${pid}`);
    worker.dead = true;
    delete workers[pid];
    emitter.emit('exit', worker, 1, null);
  };
  return {
    cluster: cluster as ClusterLike,
    fork: cluster.fork,
    workers,
    crash,
  };
}

const logger = () => ({ info: vi.fn(), error: vi.fn() });

describe('ApiSupervisor', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('crea tantos procesos como API_WORKERS', () => {
    const { cluster, fork } = fakeCluster();

    new ApiSupervisor(cluster, { workers: 3 }, logger()).start();

    expect(fork).toHaveBeenCalledTimes(3);
  });

  it('reemplaza un proceso que muere, tras la espera', () => {
    const { cluster, fork, crash } = fakeCluster();
    const log = logger();
    new ApiSupervisor(
      cluster,
      { workers: 2, restartDelayMs: 500 },
      log,
    ).start();

    crash(100);
    expect(fork).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(500);

    expect(fork).toHaveBeenCalledTimes(3);
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('100'));
  });

  it('al apagarse pasa SIGTERM a cada hijo, espera a que terminen y no los reemplaza', async () => {
    vi.useRealTimers();
    const { cluster, fork, workers } = fakeCluster();
    const supervisor = new ApiSupervisor(
      cluster,
      { workers: 2, restartDelayMs: 0 },
      logger(),
    );
    supervisor.start();
    const children = Object.values(workers);

    await supervisor.shutdown();

    for (const child of children) {
      expect(child.process.kill).toHaveBeenCalledWith('SIGTERM');
      expect(child.isDead()).toBe(true);
    }
    expect(fork).toHaveBeenCalledTimes(2);
  });
});
