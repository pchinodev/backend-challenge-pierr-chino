import { z } from 'zod';

const LOG_LEVELS = [
  'fatal',
  'error',
  'warn',
  'info',
  'debug',
  'trace',
  'silent',
] as const;

// Una variable vacía cuenta como no definida, para que aplique su valor por defecto.
const optional = <T extends z.ZodType>(schema: T) =>
  z.preprocess((value) => (value === '' ? undefined : value), schema);

const entero = (min: number, max: number, porDefecto: number) =>
  optional(
    z.coerce
      .number({ error: 'debe ser un número' })
      .int('debe ser un entero')
      .min(min, `debe ser mayor o igual a ${min}`)
      .max(max, `debe ser menor o igual a ${max}`)
      .default(porDefecto),
  );

const url = (porDefecto: string) =>
  optional(z.url({ error: 'debe ser una URL válida' }).default(porDefecto));

const configSchema = z.object({
  PORT: entero(1, 65_535, 3000),
  // Procesos de la API que comparten el puerto (node:cluster). 1 = un solo proceso.
  API_WORKERS: entero(1, 32, 1),
  DATABASE_URL: url('postgres://cupos:cupos@localhost:5432/cupos'),
  PROVIDER_URL: url('http://localhost:9000'),
  PROVIDER_TIMEOUT_MS: entero(1, 120_000, 10_000),
  // Acepta decimales (por ejemplo 0.1) para acortar la cuarentena en pruebas.
  QUARANTINE_MINUTES: optional(
    z.coerce
      .number({ error: 'debe ser un número' })
      .positive('debe ser mayor que 0')
      .max(10_080, 'debe ser menor o igual a 10080 (una semana)')
      .default(10),
  ),
  WORKER_CONCURRENCY: entero(1, 1_000, 20),
  WORKER_POLL_MS: entero(10, 60_000, 300),
  // Backoff exponencial con jitter ante 503 o resultados ambiguos; tope de 2 min.
  WORKER_RETRY_BASE_MS: entero(1, 60_000, 1_000),
  WORKER_RETRY_MAX_MS: entero(1, 120_000, 120_000),
  // Llamadas seguidas sin respuesta del proveedor (timeout o error de red) tras las que
  // el worker deja de reintentar y el cupo pasa a NEEDS_APPROVAL (aprobación manual).
  WORKER_MAX_UNANSWERED: entero(1, 1_000, 10),
  // Ciclo del scheduler: fin de cuarentena, barrido de vencimiento y reencolado.
  SCHEDULER_INTERVAL_MS: entero(100, 3_600_000, 2_000),
  LOG_LEVEL: optional(
    z
      .enum(LOG_LEVELS, { error: `debe ser uno de: ${LOG_LEVELS.join(', ')}` })
      .default('info'),
  ),
});

export type AppConfig = Readonly<{
  port: number;
  apiWorkers: number;
  databaseUrl: string;
  providerUrl: string;
  providerTimeoutMs: number;
  quarantineMinutes: number;
  workerConcurrency: number;
  workerPollMs: number;
  workerRetryBaseMs: number;
  workerRetryMaxMs: number;
  workerMaxUnanswered: number;
  schedulerIntervalMs: number;
  logLevel: (typeof LOG_LEVELS)[number];
}>;

export class ConfigError extends Error {
  constructor(readonly problemas: string[]) {
    super(
      `Configuración inválida:\n${problemas.map((p) => `  - ${p}`).join('\n')}`,
    );
    this.name = 'ConfigError';
  }
}

/** Lee y valida las variables de entorno. Lanza ConfigError si alguna es inválida. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const result = configSchema.safeParse(env);
  if (!result.success) {
    throw new ConfigError(
      result.error.issues.map(
        (issue) => `${issue.path.join('.')}: ${issue.message}`,
      ),
    );
  }
  const c = result.data;
  return Object.freeze({
    port: c.PORT,
    apiWorkers: c.API_WORKERS,
    databaseUrl: c.DATABASE_URL,
    providerUrl: c.PROVIDER_URL.replace(/\/+$/, ''),
    providerTimeoutMs: c.PROVIDER_TIMEOUT_MS,
    quarantineMinutes: c.QUARANTINE_MINUTES,
    workerConcurrency: c.WORKER_CONCURRENCY,
    workerPollMs: c.WORKER_POLL_MS,
    workerRetryBaseMs: c.WORKER_RETRY_BASE_MS,
    workerRetryMaxMs: c.WORKER_RETRY_MAX_MS,
    workerMaxUnanswered: c.WORKER_MAX_UNANSWERED,
    schedulerIntervalMs: c.SCHEDULER_INTERVAL_MS,
    logLevel: c.LOG_LEVEL,
  });
}

/**
 * Carga la configuración al arrancar un proceso; si es inválida, informa en stderr
 * y termina el proceso con código 1 antes de abrir conexiones.
 */
export function loadConfigOrExit(): AppConfig {
  try {
    return loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`${error.message}\n`);
      process.exit(1);
    }
    throw error;
  }
}
