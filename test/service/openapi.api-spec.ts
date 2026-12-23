import SwaggerParserModule from '@apidevtools/swagger-parser';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../../src/app.module.js';
import { configureApp } from '../../src/app.setup.js';
import { loadConfig } from '../../src/config/config.js';

// swagger-parser es CommonJS: según cómo se resuelva, la clase llega directa o en .default.
const SwaggerParser = ((SwaggerParserModule as { default?: unknown }).default ??
  SwaggerParserModule) as typeof SwaggerParserModule;

const DOCS_JSON = '/docs/openapi.json';
const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;

interface MediaType {
  example?: unknown;
  examples?: Record<string, unknown>;
}
interface Operation {
  parameters?: {
    name: string;
    in: string;
    example?: unknown;
    examples?: Record<string, unknown>;
    schema?: { example?: unknown };
  }[];
  requestBody?: { content?: Record<string, MediaType> };
  responses: Record<string, { content?: Record<string, MediaType> }>;
}
interface OpenApiDocument {
  openapi: string;
  paths: Record<string, Partial<Record<(typeof METHODS)[number], Operation>>>;
}

const hasExample = (media: MediaType | undefined) =>
  media?.example !== undefined || Object.keys(media?.examples ?? {}).length > 0;

describe('Documentación OpenAPI (servicio)', () => {
  let app: INestApplication;
  let doc: OpenApiDocument;

  beforeAll(async () => {
    // Solo se lee el documento: la base no se usa y el pool no llega a conectarse.
    const config = loadConfig({ LOG_LEVEL: 'silent' });
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule.forRoot(config)],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    configureApp(app);
    await app.init();

    const res = await request(app.getHttpServer() as App).get(DOCS_JSON);
    expect(res.status).toBe(200);
    doc = res.body as OpenApiDocument;
  });

  afterAll(async () => {
    await app?.close();
  });

  const operations = () =>
    Object.entries(doc.paths).flatMap(([path, item]) =>
      METHODS.flatMap((method) => {
        const operation = item[method];
        return operation
          ? [{ name: `${method.toUpperCase()} ${path}`, operation }]
          : [];
      }),
    );

  it('ST-09: el documento servido es OpenAPI válido', async () => {
    expect(doc.openapi).toMatch(/^3\./);
    // validate() resuelve las referencias sobre el objeto: se le pasa una copia.
    await expect(
      SwaggerParser.validate(structuredClone(doc) as never),
    ).resolves.toBeDefined();
  });

  it('ST-09: documenta todas las rutas de la API', () => {
    expect(
      operations()
        .map((o) => o.name)
        .sort(),
    ).toEqual([
      'GET /claims/{id}',
      'GET /health/live',
      'GET /health/ready',
      'GET /promotions/{id}/report',
      'POST /claims/{id}/approve',
      'POST /promotions',
      'POST /promotions/{id}/claims',
    ]);
  });

  it('ST-09: cada operación tiene ejemplos en parámetros, cuerpo y respuestas', () => {
    const missing: string[] = [];
    for (const { name, operation } of operations()) {
      for (const param of operation.parameters ?? []) {
        // @nestjs/swagger deja el ejemplo de un parámetro en su schema; ambas formas son válidas.
        const example =
          param.example ?? param.schema?.example ?? param.examples;
        if (example === undefined) {
          missing.push(`${name}: parámetro ${param.in} ${param.name}`);
        }
      }
      const body = operation.requestBody?.content?.['application/json'];
      if (operation.requestBody && !hasExample(body)) {
        missing.push(`${name}: cuerpo de la petición`);
      }
      const responses = Object.entries(operation.responses);
      if (!responses.some(([, r]) => r.content)) {
        missing.push(`${name}: ninguna respuesta con contenido`);
      }
      for (const [code, response] of responses) {
        if (
          response.content &&
          !hasExample(response.content['application/json'])
        ) {
          missing.push(`${name}: respuesta ${code}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });
});
