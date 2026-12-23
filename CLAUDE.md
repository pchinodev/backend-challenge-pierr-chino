# CLAUDE.md

Contexto para sesiones de Claude Code en este repositorio.

## Qué es

Backend de promociones con N cupos (uno por persona). Cada cupo se confirma con un proveedor externo lento (2 a 8 s) y poco confiable. Pico de 300 req/s durante 2 min al abrir una promoción.

Requisitos del reto, en orden de prioridad (si falta tiempo, se recorta desde abajo):

1. Nunca asignar más cupos que el total, incluso tras un reinicio, y manejar las fallas del proveedor.
2. Lista de espera FIFO y cuarentena de cupos rechazados.
3. Reporte de la promoción.

Otros obligatorios: respuesta al usuario en menos de 1 s; todo se levanta con `docker compose up` sin configuración adicional; API documentada en Swagger/OpenAPI con ejemplos.

## Comandos

```bash
npm run build             # compila a dist/
npm run lint
npm run test:unit         # sin dependencias externas
npm run test:int          # Testcontainers (requiere Docker)
npm run test:api          # servicio: Supertest + validación OpenAPI
npm run test:e2e          # contra el sistema levantado con compose
npm run test:concurrency  # CT-01 y CT-02 con Testcontainers (requiere Docker)
docker compose up --build # todo el sistema; requiere cargar antes la imagen del proveedor
```

Antes de cada commit: `npm run lint && npm run build && npm run test:unit`.

Las pruebas corren con Vitest (NestJS 12 es solo ESM; Jest no se usa): `vi.fn()`, imports explícitos desde `vitest` y un proyecto por tipo en `vitest.config.ts`. Ubicación según el tipo: unitarias junto al código (`src/**/*.spec.ts`), integración en `test/integration/*.int-spec.ts`, servicio en `test/service/*.api-spec.ts`, E2E en `test/e2e/*.e2e-spec.ts` y concurrencia en `test/concurrency/*.concurrency-spec.ts`. Los imports relativos terminan en `.js`.

## Arquitectura

Monolito modular desplegado como dos procesos desde la misma imagen: la API (`src/main.ts`, en `API_WORKERS` procesos con `node:cluster`; el supervisor está en `src/api-cluster.ts`) y el worker (`src/worker.ts`). PostgreSQL es la única fuente de verdad. Fase 1: el worker consume la tabla `outbox` directamente desde Postgres, detrás de la interfaz `ConfirmationQueue`. Fase 2 (opcional, solo si el núcleo está terminado): un relay publica el outbox en RabbitMQ y el worker consume de ahí, detrás de la misma interfaz.

```
src/config/        variables de entorno validadas al arrancar (config.ts)
src/logging/       logs JSON con nestjs-pino y x-request-id
src/health/        /health/live y /health/ready
src/database/      pool, withTransaction y migrador (corre al arrancar la API)
src/promotions/    crear promoción (inserta N filas en slots)
src/provider/      cliente HTTP y clasificación de respuestas (provider-outcome.ts)
src/confirmation/  ConfirmationQueue (puerto) y worker
src/scheduler/     ciclo del worker (SCHEDULER_INTERVAL_MS): fin de cuarentena, cupos FREE con espera, barrido de vencimiento, reencolado de PENDING
migrations/        SQL versionado; nunca editar una migración ya aplicada, crear una nueva
```

Estados de un reclamo: `PENDING` (ocupa un cupo), `CONFIRMED`, `WAITLISTED`, `FAILED` (definitivo).
Estados de un cupo: `FREE`, `HELD`, `CONFIRMED`, `QUARANTINE` (con `quarantine_until`), `NEEDS_APPROVAL` (el proveedor no respondió `WORKER_MAX_UNANSWERED` veces seguidas; retenido para su reclamo PENDING hasta `POST /claims/{id}/approve`).

## Invariantes que no se negocian

No los "simplifiques" aunque parezca más limpio. Cada uno resuelve un requisito o una carrera concreta.

1. **Tope físico de cupos.** Crear una promoción inserta exactamente N filas en `slots`. No uses contadores para decidir si hay cupo.
2. **Un reclamo por persona.** La restricción `UNIQUE (promotion_id, user_id)` en `claims` incluye a los FAILED.
3. **Orden de un reclamo:** (a) buscar el reclamo existente de esa persona: si existe, devolverlo con 200, o 409 si está FAILED; (b) validar la vigencia; (c) en UNA transacción: insertar el reclamo, tomar un cupo FREE con `FOR UPDATE SKIP LOCKED` y, si queda PENDING, escribir su mensaje en `outbox`. Sin cupo, queda WAITLISTED.
4. **`SKIP LOCKED` solo para cupos libres** (cualquiera sirve). Para la lista de espera NO: la reasignación tras una cuarentena toma `pg_advisory_xact_lock(<promoción>)` y luego la cabeza con `ORDER BY waitlist_seq LIMIT 1 FOR UPDATE` sin `SKIP LOCKED`. Saltarse una fila bloqueada rompería el orden de llegada. El barrido de vencimiento toma el mismo candado.
5. **Concesión por reclamo.** Antes de llamar al proveedor, el worker gana la concesión con un UPDATE condicional sobre `processing_until` (`status = 'PENDING' AND (processing_until IS NULL OR processing_until < now())`). Si no la gana, descarta el mensaje: es un duplicado.
6. **Resultados idempotentes.** Todo cambio de estado de un reclamo lleva `WHERE status = 'PENDING'` (o el estado de origen esperado).
7. **Un error técnico nunca produce FAILED.** Solo un rechazo de negocio del proveedor (422, o 409 con `REJECTED`) lleva a FAILED + cuarentena. Tras `WORKER_MAX_UNANSWERED` llamadas seguidas sin respuesta (timeout o error de red, contadas en `claim_attempts`), el cupo pasa a `NEEDS_APPROVAL` y el reclamo sigue PENDING; ni la concesión ni el reencolado lo vuelven a tomar.
8. **Vencimiento sin bloquear la promoción.** Cada reclamo valida `now() < ends_at` dentro de su transacción; el cierre es un barrido que se repite en cada ciclo del scheduler (WAITLISTED pasa a FAILED). Tras el vencimiento, los PENDING se siguen confirmando y los cupos que salen de cuarentena quedan FREE, sin reasignar.
9. **Toda llamada al proveedor queda registrada** en `claim_attempts`.

## Contrato del proveedor (`provider/api_provider.yaml`)

`POST /v1/confirmations` con `{ claim_ref, user_id, promo_id }`. `claim_ref` = id del reclamo (UUID). Desde los contenedores: `http://provider:9000`.

| Respuesta | Acción del worker |
| --- | --- |
| 200 `CONFIRMED` | Reclamo y cupo a CONFIRMED |
| 422 `REJECTED` | Reclamo a FAILED; cupo a QUARANTINE por `QUARANTINE_MINUTES` |
| 409 con `status` (`CONFIRMED` o `REJECTED`) | El `claim_ref` ya estaba registrado: aplicar ese estado |
| 503 | No se registró: reintentar con backoff (reenviar es seguro) |
| Timeout o error de red | Ambiguo: tras la demora, `GET /v1/confirmations/{claim_ref}`; 200 (`{ status }`) aplica el estado, 404 reenvía el POST. Tras `WORKER_MAX_UNANSWERED` seguidas: cupo a `NEEDS_APPROVAL` y mensaje apartado |
| 400 | Error nuestro: no reintentar; marcar `needs_review` y apartar el mensaje |

Cualquier otro código no documentado se trata como ambiguo. La imagen es `cupos-provider:1.0` (`docker load -i provider/provider-image.tar`, una sola vez). La clasificación vive en `src/provider/provider-outcome.ts` y está cubierta por pruebas unitarias. El sandbox pierde sus datos al reiniciarse.

## Convenciones

- TypeScript estricto; SQL explícito con `pg` (sin ORM). Las consultas con bloqueos van en el servicio o repositorio dueño de esa tabla.
- La API habla JSON en snake_case (`total_slots`, `user_id`), como el proveedor.
- Cada endpoint lleva decoradores de Swagger con ejemplos.
- Mensajes de error, comentarios y documentación en español.
- Las pruebas nombran el caso del plan que cubren (por ejemplo, `IT-17: ...`). Cada funcionalidad nueva llega con sus pruebas.
- Commits pequeños, uno por paso funcional, en formato convencional (`feat:`, `fix:`, `test:`, `docs:`, `chore:`).

## No hacer

- No modificar `provider/docker-compose.yml` ni `provider/api_provider.yaml`: son copias exactas del sandbox.
- No versionar `.env`, credenciales, la imagen del proveedor ni los PDF (enunciado y documentación del proveedor). De `provider/` solo se versionan `docker-compose.yml` y `api_provider.yaml`.
- No mencionar en código, README ni commits el nombre de la empresa del reto.
- No agregar funcionalidades fuera del enunciado sin que estén en el plan.
