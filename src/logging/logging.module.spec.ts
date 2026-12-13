import type { IncomingMessage, ServerResponse } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { resolveRequestId } from './logging.module.js';

function call(header?: string | string[]) {
  const req = {
    headers: header === undefined ? {} : { 'x-request-id': header },
  };
  const res = { setHeader: vi.fn() };
  const id = resolveRequestId(
    req as IncomingMessage,
    res as unknown as ServerResponse,
  );
  return { id, res };
}

describe('resolveRequestId', () => {
  it('reutiliza el x-request-id recibido y lo devuelve en la respuesta', () => {
    const { id, res } = call('abc-123');
    expect(id).toBe('abc-123');
    expect(res.setHeader).toHaveBeenCalledWith('x-request-id', 'abc-123');
  });

  it('genera un UUID si la petición no trae x-request-id', () => {
    const { id, res } = call();
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.setHeader).toHaveBeenCalledWith('x-request-id', id);
  });

  it('ignora un x-request-id con caracteres no permitidos o demasiado largo', () => {
    expect(call('<script>').id).not.toBe('<script>');
    expect(call('a'.repeat(200)).id).toHaveLength(36);
  });
});
