import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { type DynamicModule, Module } from '@nestjs/common';
import { LoggerModule } from 'nestjs-pino';
import type { AppConfig } from '../config/config.js';

export const REQUEST_ID_HEADER = 'x-request-id';
const REQUEST_ID_PATTERN = /^[\w.:-]{1,128}$/;

/**
 * Usa el x-request-id que trae la petición si es razonable; si no, genera uno.
 * En ambos casos lo devuelve en la respuesta para poder correlacionar logs.
 */
export function resolveRequestId(
  req: IncomingMessage,
  res: ServerResponse,
): string {
  const header = req.headers[REQUEST_ID_HEADER];
  const received = Array.isArray(header) ? header[0] : header;
  const id =
    received && REQUEST_ID_PATTERN.test(received) ? received : randomUUID();
  res.setHeader(REQUEST_ID_HEADER, id);
  return id;
}

/** Logs JSON con pino, compartidos por la API y el worker. */
@Module({})
export class LoggingModule {
  static forRoot(config: AppConfig, service: 'api' | 'worker'): DynamicModule {
    return {
      module: LoggingModule,
      imports: [
        LoggerModule.forRoot({
          pinoHttp: {
            level: config.logLevel,
            base: { service },
            genReqId: resolveRequestId,
            customProps: (req) => ({ request_id: req.id }),
            // Los sondeos de salud llegan cada pocos segundos: no se registran.
            autoLogging: {
              ignore: (req) => req.url?.startsWith('/health') ?? false,
            },
            redact: ['req.headers.authorization', 'req.headers.cookie'],
          },
        }),
      ],
    };
  }
}
