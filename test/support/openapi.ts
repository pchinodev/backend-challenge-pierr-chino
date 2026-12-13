import type { OpenAPIObject } from '@nestjs/swagger';
import { Ajv } from 'ajv';
import addFormatsModule from 'ajv-formats';
import { expect } from 'vitest';

// ajv-formats es CommonJS: según cómo se resuelva, la función llega directa o en .default.
const addFormats = ((addFormatsModule as { default?: unknown }).default ??
  addFormatsModule) as (ajv: Ajv) => Ajv;

/**
 * Valida el cuerpo de una respuesta contra el esquema que nuestro OpenAPI declara
 * para esa ruta, método y código. Falla si el documento no declara la respuesta.
 */
export function expectToMatchOpenApi(
  doc: OpenAPIObject,
  path: string,
  method: 'get' | 'post' | 'put' | 'patch' | 'delete',
  status: number,
  body: unknown,
): void {
  const operation = doc.paths[path]?.[method];
  expect(
    operation,
    `${method.toUpperCase()} ${path} no está en OpenAPI`,
  ).toBeDefined();
  const response = operation?.responses[String(status)] as
    { content?: Record<string, { schema?: object }> } | undefined;
  const schema = response?.content?.['application/json']?.schema;
  expect(
    schema,
    `OpenAPI no declara un ${status} JSON para ${method.toUpperCase()} ${path}`,
  ).toBeDefined();

  // OpenAPI 3.0 usa palabras como example o nullable: strict desactivado.
  const ajv = new Ajv({ strict: false, allErrors: true });
  addFormats(ajv);
  const validate = ajv.compile({ ...schema, components: doc.components });
  const valid = validate(body);
  expect(validate.errors ?? [], JSON.stringify(body)).toEqual([]);
  expect(valid).toBe(true);
}
