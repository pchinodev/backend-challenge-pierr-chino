/**
 * Proveedor falso para FT-03, con el mismo contrato que provider/api_provider.yaml.
 * Solo se levanta con el perfil "fake-provider" de docker-compose.test.yml.
 *
 * El sandbox real decide al azar entre confirmar y rechazar, sin forma de forzarlo
 * (probado a mano: ni user_id, ni promo_id, ni headers cambian el resultado). Este
 * proveedor es determinista:
 * - user_id que empieza con "reject" → 422 REJECTED.
 * - cualquier otro → 200 CONFIRMED.
 * - claim_ref ya registrado → 409 con el estado guardado (como el sandbox).
 * Responde tras FAKE_PROVIDER_DELAY_MS (300 ms por defecto).
 *
 * Además expone GET /__calls/{claim_ref} para que la prueba compruebe que el worker
 * realmente habló con este proveedor. Node 24 lo ejecuta sin compilar (solo tipos borrables).
 */
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';

type Status = 'CONFIRMED' | 'REJECTED';

const port = Number(process.env.PORT ?? 9000);
const delayMs = Number(process.env.FAKE_PROVIDER_DELAY_MS ?? 300);
const confirmations = new Map<string, Status>();
const calls = new Map<string, number>();

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    return undefined;
  }
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

async function confirm(req: IncomingMessage, res: ServerResponse) {
  const body = (await readJson(req)) as Record<string, unknown> | undefined;
  const claimRef = body?.claim_ref;
  const userId = body?.user_id;
  if (!isText(claimRef) || !isText(userId) || !isText(body?.promo_id)) {
    send(res, 400, { error: 'claim_ref, user_id y promo_id son obligatorios' });
    return;
  }
  calls.set(claimRef, (calls.get(claimRef) ?? 0) + 1);
  await new Promise((resolve) => setTimeout(resolve, delayMs));

  const stored = confirmations.get(claimRef);
  if (stored) {
    send(res, 409, { claim_ref: claimRef, status: stored });
    return;
  }
  const status: Status = userId.startsWith('reject') ? 'REJECTED' : 'CONFIRMED';
  confirmations.set(claimRef, status);
  send(res, status === 'CONFIRMED' ? 200 : 422, {
    claim_ref: claimRef,
    status,
  });
}

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const [, first, second, claimRef] = url.pathname.split('/');

  if (req.method === 'POST' && url.pathname === '/v1/confirmations') {
    confirm(req, res).catch(() => send(res, 500, { error: 'error interno' }));
    return;
  }
  if (
    req.method === 'GET' &&
    first === 'v1' &&
    second === 'confirmations' &&
    claimRef
  ) {
    const status = confirmations.get(claimRef);
    if (status) send(res, 200, { claim_ref: claimRef, status });
    else send(res, 404, { error: 'not found' });
    return;
  }
  if (req.method === 'GET' && first === '__calls' && second) {
    send(res, 200, { claim_ref: second, calls: calls.get(second) ?? 0 });
    return;
  }
  if (req.method === 'GET' && url.pathname === '/health') {
    send(res, 200, { status: 'ok' });
    return;
  }
  send(res, 404, { error: 'not found' });
});

server.listen(port, () => {
  console.log(`Proveedor falso escuchando en el puerto ${port}`);
});
process.on('SIGTERM', () => server.close(() => process.exit(0)));
