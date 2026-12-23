import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from './config.js';

describe('loadConfig', () => {
  it('usa valores por defecto que permiten arrancar sin .env', () => {
    expect(loadConfig({})).toEqual({
      port: 3000,
      apiWorkers: 1,
      databaseUrl: 'postgres://cupos:cupos@localhost:5432/cupos',
      providerUrl: 'http://localhost:9000',
      providerTimeoutMs: 10_000,
      quarantineMinutes: 10,
      workerConcurrency: 20,
      workerPollMs: 300,
      workerRetryBaseMs: 1_000,
      workerRetryMaxMs: 120_000,
      workerMaxUnanswered: 10,
      schedulerIntervalMs: 2_000,
      logLevel: 'info',
    });
  });

  it('lee y convierte los valores de las variables de entorno', () => {
    const config = loadConfig({
      PORT: '8080',
      API_WORKERS: '3',
      DATABASE_URL: 'postgres://u:p@db:5432/x',
      PROVIDER_URL: 'http://provider:9000/',
      PROVIDER_TIMEOUT_MS: '2500',
      WORKER_CONCURRENCY: '5',
      WORKER_POLL_MS: '1000',
      WORKER_MAX_UNANSWERED: '3',
      SCHEDULER_INTERVAL_MS: '1000',
      LOG_LEVEL: 'debug',
    });
    expect(config).toMatchObject({
      port: 8080,
      apiWorkers: 3,
      databaseUrl: 'postgres://u:p@db:5432/x',
      providerUrl: 'http://provider:9000',
      providerTimeoutMs: 2500,
      workerConcurrency: 5,
      workerPollMs: 1000,
      workerMaxUnanswered: 3,
      schedulerIntervalMs: 1000,
      logLevel: 'debug',
    });
  });

  it('acepta decimales en QUARANTINE_MINUTES', () => {
    expect(loadConfig({ QUARANTINE_MINUTES: '0.1' }).quarantineMinutes).toBe(
      0.1,
    );
  });

  it('trata una variable vacía como no definida', () => {
    expect(loadConfig({ PORT: '' }).port).toBe(3000);
  });

  it.each([
    ['PORT', 'abc'],
    ['PORT', '70000'],
    ['API_WORKERS', '0'],
    ['DATABASE_URL', 'no es una url'],
    ['PROVIDER_URL', 'provider'],
    ['PROVIDER_TIMEOUT_MS', '0'],
    ['QUARANTINE_MINUTES', '-1'],
    ['QUARANTINE_MINUTES', '0'],
    ['WORKER_CONCURRENCY', '2.5'],
    ['WORKER_POLL_MS', '-300'],
    ['WORKER_RETRY_BASE_MS', '0'],
    ['WORKER_RETRY_MAX_MS', '120001'],
    ['WORKER_MAX_UNANSWERED', '0'],
    ['WORKER_MAX_UNANSWERED', '1.5'],
    ['SCHEDULER_INTERVAL_MS', '99'],
    ['SCHEDULER_INTERVAL_MS', 'abc'],
    ['LOG_LEVEL', 'verbose'],
  ])('rechaza %s=%s', (name, value) => {
    expect(() => loadConfig({ [name]: value })).toThrow(ConfigError);
  });

  it('informa todas las variables inválidas a la vez', () => {
    try {
      loadConfig({ PORT: 'x', LOG_LEVEL: 'y' });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      const problemas = (error as ConfigError).problemas;
      expect(problemas).toHaveLength(2);
      expect(problemas[0]).toMatch(/^PORT:/);
      expect(problemas[1]).toMatch(/^LOG_LEVEL:/);
    }
  });
});
