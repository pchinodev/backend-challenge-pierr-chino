import { defineConfig } from 'vitest/config';

// Un proyecto por tipo de prueba; cada script de npm elige el suyo con --project.
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          include: ['src/**/*.spec.ts'],
        },
      },
      {
        test: {
          name: 'integration',
          include: ['test/integration/**/*.int-spec.ts'],
          testTimeout: 60_000,
          hookTimeout: 120_000,
        },
      },
      {
        test: {
          name: 'service',
          include: ['test/service/**/*.api-spec.ts'],
          testTimeout: 30_000,
          hookTimeout: 120_000,
        },
      },
      {
        // Contra el sistema levantado con docker-compose.test.yml y el sandbox real.
        test: {
          name: 'e2e',
          include: ['test/e2e/*.e2e-spec.ts'],
          testTimeout: 120_000,
          hookTimeout: 60_000,
          fileParallelism: false,
        },
      },
      {
        // FT-03: el mismo sistema, con el worker apuntando al proveedor falso.
        test: {
          name: 'e2e-fake',
          include: ['test/e2e/fake-provider/*.e2e-spec.ts'],
          testTimeout: 120_000,
          hookTimeout: 60_000,
          fileParallelism: false,
        },
      },
      {
        test: {
          name: 'concurrency',
          include: ['test/concurrency/**/*.concurrency-spec.ts'],
          testTimeout: 120_000,
          hookTimeout: 120_000,
          fileParallelism: false,
        },
      },
    ],
  },
});
