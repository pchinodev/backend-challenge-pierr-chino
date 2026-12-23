# Cupos limitados

Backend de promociones con N cupos, uno por persona. Cada cupo se confirma con un proveedor externo lento (2 a 8 s) y poco confiable, y la apertura de una promoción trae un pico de 300 req/s durante 2 minutos.

Lo que garantiza, en orden de prioridad:

1. **Nunca asigna más cupos que el total**, ni siquiera tras un reinicio, y tolera las fallas del proveedor.
2. **Lista de espera FIFO y cuarentena** de los cupos rechazados, con reasignación automática.
3. **Reporte** de la promoción.

La respuesta al usuario no espera al proveedor: el reclamo se registra y la confirmación ocurre en segundo plano. Fuera del pico responde en milisegundos; bajo el pico de 300 req/s, la medición en este equipo no alcanzó el p95 bajo 1 s (ver "Límites conocidos").

## Cómo levantarlo

Requisitos: Docker 24 o superior con Docker Compose v2.20 o superior (por `include`). Para correr las pruebas, además, Node.js 24.

**1. Cargar la imagen del proveedor (una sola vez).** La imagen no se versiona: copia `provider-image.tar` del sandbox a la carpeta `provider/` y cárgala.

```bash
docker load -i provider/provider-image.tar     # crea cupos-provider:1.0
```

Opcional: verifica la huella antes de cargarla (`sha256sum provider/provider-image.tar`, o `Get-FileHash provider/provider-image.tar -Algorithm SHA256` en PowerShell). Debe ser `5d7d398a1a13085743a90351c96218a2b9a00502ff6c4afd32b265155253e734`.

**2. Levantar todo.**

```bash
docker compose up --build
```

No hace falta ninguna configuración adicional ni archivo `.env`: todas las variables tienen valores por defecto. La API corre las migraciones al arrancar.

| Servicio | Dirección |
| --- | --- |
| Página de reclamo | <http://localhost:3000/> |
| API | <http://localhost:3000> |
| Swagger UI | <http://localhost:3000/docs> |
| Documento OpenAPI | <http://localhost:3000/docs/openapi.json> |
| Health checks | <http://localhost:3000/health/live> y <http://localhost:3000/health/ready> |
| Proveedor (sandbox) | <http://localhost:9000> (desde los contenedores, `http://provider:9000`) |

**3. Probarlo a mano.**

```bash
# Crear una promoción de 3 cupos, vigente hasta 2030
curl -s -X POST http://localhost:3000/promotions -H 'content-type: application/json' \
  -d '{"name":"Demo","total_slots":3,"starts_at":"2026-01-01T00:00:00Z","ends_at":"2030-01-01T00:00:00Z"}'

# Reclamar (responde 202 con PENDING, o WAITLISTED si no quedan cupos)
curl -s -X POST http://localhost:3000/promotions/<promotion_id>/claims \
  -H 'content-type: application/json' -d '{"user_id":"u-1"}'

# Consultar el reclamo y el reporte
curl -s http://localhost:3000/claims/<claim_id>
curl -s http://localhost:3000/promotions/<promotion_id>/report
```

Para detenerlo: `docker compose down` (conserva los datos) o `docker compose down -v` (los borra).

## API

Documentada en Swagger con ejemplos en cada operación. La API habla JSON en snake_case, como el proveedor.

| Método | Ruta | Qué hace |
| --- | --- | --- |
| POST | `/promotions` | Crea una promoción con `total_slots` cupos y vigencia de `starts_at` a `ends_at` |
| POST | `/promotions/{id}/claims` | Reclama un cupo con `user_id`. 202 si se creó (PENDING o WAITLISTED); 200 con el mismo reclamo si la persona ya tenía uno; 409 si ese reclamo está FAILED o la promoción no está vigente; 404 si la promoción no existe |
| GET | `/claims/{id}` | Estado del reclamo: PENDING, CONFIRMED, WAITLISTED o FAILED |
| POST | `/claims/{id}/approve` | Aprobación manual de un reclamo cuyo cupo quedó en NEEDS_APPROVAL porque el proveedor no respondió: reclamo y cupo a CONFIRMED sin llamar al proveedor. 409 si el cupo no espera aprobación; 404 si el reclamo no existe |
| GET | `/promotions/{id}/report` | Confirmados, pendientes (incluidos los reasignados tras una cuarentena y los que esperan aprobación), en espera, fallidos, cupos en cuarentena y cupos a la espera de aprobación manual |
| GET | `/health/live`, `/health/ready` | Proceso vivo; base de datos disponible |

Cada respuesta lleva el header `x-request-id` (se reutiliza el recibido o se genera uno), que aparece en los logs JSON.

**Página de reclamo.** En `http://localhost:3000/` hay una página mínima donde una persona reclama un cupo y ve cambiar su estado sin recargar: consulta `GET /claims/{id}` cada segundo hasta CONFIRMED o FAILED. Acepta `?promo=<id>` para llegar con la promoción ya elegida. Usa solo la API pública y no forma parte del documento OpenAPI.

## Arquitectura

```
                 ┌──────────────────────────── PostgreSQL (única fuente de verdad) ───────────────────────────┐
                 │  promotions   slots (1 fila por cupo)   claims   outbox   claim_attempts                     │
                 └──────▲───────────────────────────────────────────▲────────────────────────▲─────────────────┘
                        │ 1 transacción:                             │ toma mensajes          │ resultados
                        │ reclamo + cupo + mensaje                   │ (SKIP LOCKED)          │ idempotentes
 cliente ──HTTP──▶  API (src/main.ts, N procesos)                   worker (src/worker.ts) ──────┘
                                                                    │  ├─ confirmación ──HTTP──▶ proveedor (2-8 s)
                                                                    │  └─ scheduler: cuarentenas, cupos libres con espera,
                                                                    │     vencimiento, reencolado de PENDING atascados
```

Un **monolito modular** (NestJS + TypeScript) que se despliega como **dos procesos desde la misma imagen**: la API y el worker. Así se escalan por separado (la API por tráfico, el worker por cuántas llamadas simultáneas se le quieren hacer al proveedor) sin repartir los datos. La API, a su vez, corre en `API_WORKERS` procesos que comparten el puerto (`node:cluster`): un primario corre las migraciones una vez, crea los hijos y reemplaza al que muera.

**Flujo de un reclamo.**

1. La API busca si la persona ya tiene un reclamo (si lo tiene, lo devuelve) y valida la vigencia.
2. En **una sola transacción** inserta el reclamo, toma un cupo libre con `SELECT … FOR UPDATE SKIP LOCKED` y escribe el mensaje de confirmación en la tabla `outbox`. Si no hay cupo, el reclamo queda WAITLISTED. Responde enseguida.
3. El worker toma el mensaje del outbox, llama al proveedor y guarda el resultado: CONFIRMED, o FAILED con el cupo en cuarentena si el proveedor lo rechaza.
4. El scheduler del worker (un ciclo cada 2 s) devuelve los cupos que terminan la cuarentena: se los da al primero en espera, que pasa a PENDING sin volver a reclamar, o los deja libres. También da a la lista de espera los cupos que quedaron libres, vence las listas de espera de las promociones cerradas y reencola los PENDING atascados.

**Por qué así.**

- **Tope físico de cupos.** Crear una promoción inserta exactamente N filas en `slots`. Un reclamo solo puede tomar una fila libre; no hay contador que se desfase, así que es imposible ocupar más de N, aunque lleguen miles de reclamos a la vez o se reinicie todo a mitad del proceso. Las pruebas de concurrencia lo verifican con 2.000 reclamos sobre 5 cupos y 5.000 sobre 500, y la prueba de carga con 31.000 reclamos contra el sistema levantado.
- **Un reclamo por persona.** Restricción `UNIQUE (promotion_id, user_id)`, que incluye a los FAILED.
- **Postgres como única fuente de verdad y outbox transaccional.** El reclamo y su mensaje se escriben en la misma transacción: no existe un reclamo PENDING sin mensaje, ni un mensaje sin reclamo. No hay doble escritura entre una base y una cola.
- **FIFO real.** `SKIP LOCKED` sirve para cupos libres (cualquiera vale), pero no para la lista de espera: saltarse una fila bloqueada le daría el cupo a la persona equivocada. La reasignación tras una cuarentena toma `pg_advisory_xact_lock(promoción)` y luego la cabeza de la lista con `ORDER BY waitlist_seq LIMIT 1 FOR UPDATE`, sin `SKIP LOCKED`. El barrido de vencimiento toma el mismo candado. Un cupo que vuelve a FREE mientras hay gente esperando (porque un reclamo que lo había tomado hizo rollback) también se le da a la cabeza de la lista en el ciclo siguiente, para que un reclamo nuevo no se salte la fila.
- **Una sola llamada al proveedor por reclamo a la vez.** El outbox entrega "al menos una vez". Antes de llamar, el worker gana una concesión con un `UPDATE` condicional sobre `processing_until`; si no la gana, descarta el mensaje como duplicado. Todo cambio de estado exige el estado de origen (`WHERE status = 'PENDING'`), así que aplicar dos veces un resultado no hace nada.
- **Un error técnico nunca produce FAILED.** Solo un rechazo de negocio del proveedor lleva a FAILED y cuarentena. Los errores técnicos se reintentan con espera exponencial con jitter (tope de 2 minutos), y el cupo sigue retenido. Si el proveedor no responde (timeout o error de red) `WORKER_MAX_UNANSWERED` veces seguidas, el worker deja de reintentar: el cupo pasa a NEEDS_APPROVAL, retenido para su reclamo (que sigue PENDING), y espera una aprobación manual (`POST /claims/{id}/approve`). La cuenta se deduce de `claim_attempts` y se reinicia con cualquier respuesta del proveedor, incluido un 503.
- **Toda llamada al proveedor queda registrada** en `claim_attempts`. De ahí se deduce, también tras un reinicio, si la próxima llamada debe ser un GET (el POST anterior fue ambiguo) o un POST.
- **Vencimiento sin punto caliente.** No se bloquea la fila de la promoción (sería un cuello de botella a 300 req/s). Cada reclamo valida `now() < ends_at` en su transacción, y el cierre es un barrido que se repite en cada ciclo del scheduler: un reclamo que entra en espera en el último milisegundo lo recoge el barrido siguiente.
- **NestJS.** Módulos, inyección de dependencias y OpenAPI generado desde los decoradores (`@nestjs/swagger`). Lo lento es el proveedor, y eso queda fuera del request. Un solo proceso de Node no alcanzó los 300 req/s en la medición (cada reclamo valida, registra y hace de 6 a 9 viajes a la base), por eso la API corre en varios procesos con `API_WORKERS`.
- **SQL explícito con `pg`, sin ORM.** Los invariantes dependen de bloqueos concretos (`FOR UPDATE`, `SKIP LOCKED`, candados consultivos) que conviene ver escritos tal cual.

**Estructura.**

```
src/main.ts        arranque de la API; con API_WORKERS > 1, primario que migra y crea los procesos
src/api-cluster.ts supervisor de los procesos de la API (reemplazo y apagado)
src/worker.ts      arranque del worker y el scheduler
src/config/        variables de entorno validadas al arrancar
src/logging/       logs JSON (nestjs-pino) con x-request-id
src/health/        /health/live y /health/ready
src/database/      pool, transacciones y migrador
src/promotions/    crear promoción y reporte
src/claims/        reclamo, consulta, lista de espera y outbox
src/provider/      cliente HTTP y clasificación de respuestas del proveedor
src/confirmation/  cola de confirmaciones (puerto) y worker
src/scheduler/     fin de cuarentena, cupos libres con espera, barrido de vencimiento y reencolado
src/web/           página mínima de reclamo, servida en /
migrations/        SQL versionado
```

### Contrato con el proveedor

`POST /v1/confirmations` con `{ claim_ref, user_id, promo_id }`; `claim_ref` es el id del reclamo (UUID). Timeout por llamada: 10 s, por encima del rango normal de 2 a 8 s.

| Respuesta | Qué hace el worker |
| --- | --- |
| 200 `CONFIRMED` | Reclamo y cupo a CONFIRMED |
| 422 `REJECTED` | Reclamo a FAILED; cupo a cuarentena |
| 409 con `status` | El `claim_ref` ya estaba registrado: aplica ese estado |
| 503 | No se registró: reintenta con espera creciente (reenviar es seguro) |
| Timeout, error de red o código no documentado | Ambiguo: tras la espera consulta `GET /v1/confirmations/{claim_ref}`; 200 aplica el estado, 404 reenvía el POST |
| `WORKER_MAX_UNANSWERED` llamadas seguidas sin respuesta | Deja de reintentar: cupo a NEEDS_APPROVAL, mensaje apartado; el reclamo sigue PENDING hasta la aprobación manual |
| 400 | Error nuestro: no reintenta; aparta el mensaje y marca el reclamo para revisión |

## Qué se descartó y por qué

- **Microservicios con una base por servicio.** El invariante principal ("nunca más de N") depende de que el reclamo, el cupo y el mensaje se escriban en una sola transacción. Con una base por servicio eso exigiría sagas o transacciones distribuidas, con estados intermedios donde un cupo puede quedar tomado dos veces o perdido, además de más despliegues y operación para un equipo pequeño y una carga de 300 req/s. El monolito modular conserva límites claros entre módulos y ya separa los dos procesos que sí conviene escalar por separado (API y worker).
- **Kafka.** Es un log de eventos: no tiene ack por mensaje ni reintentos con demora, y una llamada lenta al proveedor bloquea su partición. Está sobredimensionado para unas cientos de confirmaciones por promoción.
- **SQS.** Es el equivalente administrado en AWS, pero no se puede levantar en local con un `docker compose up` sin configuración: LocalStack exige cuenta y token, y ElasticMQ guarda en memoria. Queda como camino a producción detrás de la misma interfaz `ConfirmationQueue`.
- **RabbitMQ en la primera fase.** Da ack, `prefetch`, reintentos con demora y DLQ de forma nativa, y fue la opción del diseño. Se pospuso por el plazo: el núcleo se construyó con Postgres como cola, consumiendo el outbox con `FOR UPDATE SKIP LOCKED`, que basta para este volumen, evita un servicio más que operar y no exige un relay. El worker programa contra la interfaz `ConfirmationQueue`, así que sumar RabbitMQ (un relay que publique el outbox y un consumidor) no cambia la lógica de confirmación.
- **Llamar al proveedor dentro del request.** Rompe el límite de 1 s: el proveedor tarda hasta 8 s.
- **Redis con BullMQ.** Tiene el mismo problema de doble escritura (base y cola) y hay que configurar la persistencia de Redis.

## Supuestos

| Situación | Cómo se resolvió |
| --- | --- |
| Misma persona reclama de nuevo | Si su reclamo está PENDING, CONFIRMED o WAITLISTED: 200 con el reclamo existente. Si está FAILED: 409 con su estado, porque es definitivo. El reclamo existente se busca antes de validar la vigencia, así que una repetición responde igual después del vencimiento |
| Reclamo fuera de vigencia (antes o después) | 409, sin crear registro. La vigencia se valida en la misma transacción que asigna el cupo |
| Vence la vigencia | Los WAITLISTED pasan a FAILED; los PENDING se siguen confirmando; un cupo que sale de cuarentena queda libre, sin reasignar |
| Cupo reasignado tras una cuarentena | El primero en espera pasa a PENDING con su propio `claim_ref`; la reasignación revalida la vigencia. En el reporte cuenta como pendiente |
| Rechazo del proveedor (422, o 409 con REJECTED) | Decisión de negocio: reclamo FAILED y cupo en cuarentena por `QUARANTINE_MINUTES` |
| 503, timeout o error de red | Error técnico: el reclamo sigue PENDING y se reintenta con espera exponencial con jitter de hasta 2 minutos. Nunca produce FAILED. El 503 se reintenta sin límite |
| El proveedor no responde de forma sostenida | Tras `WORKER_MAX_UNANSWERED` llamadas seguidas sin respuesta (por defecto 10), el cupo pasa a NEEDS_APPROVAL y no se vuelve a llamar al proveedor por ese reclamo. Queda retenido hasta que alguien lo apruebe con `POST /claims/{id}/approve`, que confirma reclamo y cupo. No hay rechazo manual: un cupo sin aprobar queda retenido. El reencolado no lo toca |
| El proveedor responde 200 con `status: REJECTED` | Lo observamos en el sandbox, aunque el contrato no lo documenta. Se trata como ambiguo y se resuelve con el GET, así que nunca se confirma por error |
| Código no documentado | Ambiguo, igual que un timeout: se consulta con GET antes de reenviar |
| 400 del proveedor | Error nuestro (petición inválida): reintentar no sirve. El mensaje se aparta, se registra un error y el reclamo queda PENDING marcado para revisión, reteniendo su cupo. El reencolado no lo toca |
| El proveedor se reinicia | Pierde sus datos (lo dice su documentación). Un `claim_ref` ya registrado puede volver a dar 404 y se reenvía. Es una limitación del sandbox |
| PENDING sin actividad | Red de seguridad: el scheduler reencola los PENDING sin actividad durante más de 5 minutos, sin mensaje vivo y sin marca de revisión |
| Formato del `claim_ref` | El UUID del reclamo: único aunque se reinicie nuestra base o la del proveedor |
| Identidad del usuario | `user_id` es un texto libre en el body; sin autenticación, como indica el enunciado |
| Duración de la cuarentena | `QUARANTINE_MINUTES`, por defecto 10; acepta decimales para las pruebas |

## Variables de entorno

Todas son opcionales. Se validan al arrancar: un valor inválido detiene el proceso con un mensaje que dice qué variable falla.

| Variable | Por defecto | Qué controla |
| --- | --- | --- |
| `PORT` | `3000` | Puerto de la API |
| `API_WORKERS` | `1` (en compose, `3`) | Procesos de la API que comparten el puerto (`node:cluster`). Cada uno abre hasta 20 conexiones a Postgres |
| `DATABASE_URL` | `postgres://cupos:cupos@localhost:5432/cupos` (en compose, el servicio `postgres`) | Conexión a PostgreSQL |
| `PROVIDER_URL` | `http://localhost:9000` (en compose, `http://provider:9000`) | URL del proveedor |
| `PROVIDER_TIMEOUT_MS` | `10000` | Timeout de cada llamada al proveedor |
| `QUARANTINE_MINUTES` | `10` | Duración de la cuarentena de un cupo rechazado; acepta decimales (`0.1` = 6 s) |
| `WORKER_CONCURRENCY` | `20` | Máximo de confirmaciones en curso por worker (llamadas simultáneas al proveedor) |
| `WORKER_POLL_MS` | `300` | Espera entre sondeos del outbox cuando no hay mensajes |
| `WORKER_RETRY_BASE_MS` | `1000` | Base de la espera exponencial entre reintentos |
| `WORKER_RETRY_MAX_MS` | `120000` | Tope de la espera entre reintentos |
| `WORKER_MAX_UNANSWERED` | `10` | Llamadas seguidas sin respuesta del proveedor tras las que el cupo pasa a NEEDS_APPROVAL (aprobación manual) |
| `SCHEDULER_INTERVAL_MS` | `2000` | Ciclo del scheduler (cuarentenas, vencimiento y reencolado) |
| `LOG_LEVEL` | `info` | `fatal`, `error`, `warn`, `info`, `debug`, `trace` o `silent` |

`docker-compose.yml` deja cambiar desde el entorno `API_WORKERS`, `PROVIDER_TIMEOUT_MS`, `QUARANTINE_MINUTES`, `WORKER_CONCURRENCY`, `WORKER_POLL_MS`, `WORKER_MAX_UNANSWERED`, `SCHEDULER_INTERVAL_MS` y `LOG_LEVEL`.

**Cambiar la cuarentena.** Define `QUARANTINE_MINUTES` al levantar el sistema:

```bash
QUARANTINE_MINUTES=2 docker compose up -d          # bash
$env:QUARANTINE_MINUTES = "2"; docker compose up -d # PowerShell
```

O crea un archivo `.env` junto a `docker-compose.yml` con `QUARANTINE_MINUTES=2` (no se versiona). Compose recrea los contenedores con el nuevo valor. Para pruebas manuales rápidas sirve `QUARANTINE_MINUTES=0.1` (6 s); el override de pruebas ya lo trae.

## Pruebas

Corren con Vitest. Antes de cada commit: `npm run lint && npm run build && npm run test:unit`.

| Tipo | Comando | Qué necesita | Qué cubre |
| --- | --- | --- | --- |
| Unitarias | `npm run test:unit` | Nada | Clasificación de respuestas del proveedor, espera entre reintentos, configuración, decisiones del scheduler, transacciones con conexión cortada y supervisor de los procesos de la API |
| Integración | `npm run test:int` | Docker (Testcontainers) | Transacción de reclamo, worker con proveedor simulado (nock), cuarentena, reasignación FIFO (también tras un rollback), vencimiento, reencolado y reporte, contra un Postgres real. Resiliencia: proveedor intermitente, worker que muere antes de guardar y Postgres que corta todas las conexiones |
| Servicio | `npm run test:api` | Docker (Testcontainers) | Cada endpoint por HTTP, validado contra nuestro OpenAPI; el documento OpenAPI es válido y tiene ejemplos; seguridad básica (SQL e ids maliciosos, JSON malformado, cuerpo excesivo) y la página de reclamo |
| Concurrencia | `npm run test:concurrency` | Docker (Testcontainers) | 2.000 reclamos sobre 5 cupos y 5.000 sobre 500: nunca más ocupados que cupos, ni durante la ráfaga; 100 por el último cupo; 50 reclamos de la misma persona dejan una sola fila; varios schedulers en paralelo reasignan una sola vez y en orden de llegada |
| Punta a punta | `npm run test:e2e` | El sistema levantado con el override de pruebas | Flujo feliz, lista de espera, vencimiento, arranque y resiliencia: proveedor detenido y reiniciado, API y worker reiniciados, Postgres detenido y worker matado con SIGKILL |
| Carga | `docker compose -f docker-compose.yml -f docker-compose.test.yml --profile perf run --rm k6` | El sistema levantado con el override de pruebas | 300 reclamos por segundo durante 2 minutos (36.000): p95 y p99 bajo 1 s, cero errores y nunca más ocupados que cupos. Resultado medido en "Límites conocidos" |
| Punta a punta con proveedor falso | `npm run test:e2e:fake` | El sistema levantado con el perfil `fake-provider` | Rechazo, cuarentena y reasignación |

**Pruebas de punta a punta.** Usan solo la API pública y sondean cada 500 ms hasta 30 s. El override `docker-compose.test.yml` acorta la cuarentena a 6 s, corre el scheduler cada 1 s, baja el tope de reintentos a 5 s, expone Postgres (`POSTGRES_PORT`, por defecto 5432) y agrega los perfiles `fake-provider` y `perf` (k6).

```bash
docker compose -f docker-compose.yml -f docker-compose.test.yml up -d --build
npm run test:e2e
docker compose -f docker-compose.yml -f docker-compose.test.yml down -v
```

Algunos casos detienen, reinician o matan servicios (`provider`, `postgres`, `api`, `worker`), así que conviene correrlos sobre un sistema dedicado a las pruebas. Los dos casos que caen a mitad de una confirmación (Postgres detenido y worker matado) esperan hasta 52 s: los 30 s habituales más los 22 s que dura la reserva de un mensaje tomado.

**Invariantes.** Las pruebas de concurrencia, del scheduler y de resiliencia verifican al terminar cada caso, por SQL, que toda la base sea coherente: cupos igual a `total_slots`, un reclamo por persona, cada cupo ocupado con un reclamo PENDING o CONFIRMED, ningún reclamo en espera o fallido con cupo, y nunca más ocupados que el total (`test/support/invariants.ts`).

**Rechazo forzado (FT-03).** El sandbox decide al azar entre confirmar y rechazar, y no hay forma de forzarlo. Para probar el rechazo, la cuarentena y la reasignación de forma determinista hay un proveedor falso (`test/e2e/fake-provider/`) con el mismo contrato, que rechaza los `user_id` que empiezan con `reject`. Solo se levanta con su perfil, apuntando el sistema a él:

```bash
PROVIDER_URL=http://fake-provider:9000 docker compose -f docker-compose.yml -f docker-compose.test.yml --profile fake-provider up -d --build
npm run test:e2e:fake
```

En ese modo no corras `npm run test:e2e`: algunos casos detienen el sandbox real, que el sistema no estaría usando.

El plan completo de pruebas, con cada caso, está en [`pruebas.md`](pruebas.md).

## Límites conocidos

- **Pico de 300 req/s no validado en este equipo.** La API corre en varios procesos (`API_WORKERS`, 3 en compose), porque con un solo hilo de Node se saturaba un núcleo. Medido con k6 durante 2 minutos en un portátil de 4 CPU con Docker Desktop, donde k6, la API, Postgres y el worker comparten las mismas CPU:

  | API | Atendidas | p95 | Errores | Ocupados ≤ cupos |
  | --- | --- | --- | --- | --- |
  | 1 proceso | ~253 req/s | 4,87 s | 0 | Sí (309 + 185 ≤ 500) |
  | 3 procesos | ~269 req/s | 4,26 s | 0 | Sí (310 + 185 ≤ 500) |

  Con 3 procesos las 4 CPU quedan al 100 % (API ~175 %, Postgres ~180 %, k6 ~40 %): lo que se agota es la CPU de la máquina, compartida con el generador de carga, así que la medición no separa el costo del sistema del de k6. La corrección se sostiene bajo carga: ningún error y nunca más ocupados que cupos. Falta repetir la medición con k6 en otra máquina y la base con CPU propia. Si aun así no alcanza, el siguiente paso es juntar en una consulta la búsqueda del reclamo existente y la validación de vigencia (hoy son 6 viajes a la base por reclamo en espera y 9 por reclamo con cupo).
- **Capacidad del worker.** Con `WORKER_CONCURRENCY=20` y llamadas de hasta 8 s, un worker confirma del orden de 2,5 reclamos por segundo: 500 cupos tardan unos 200 s en confirmarse, sin contar reintentos. La confirmación no frena los reclamos: van por procesos distintos. Se acelera subiendo `WORKER_CONCURRENCY` o levantando más réplicas del worker (la concesión por reclamo evita llamadas duplicadas).
- **Orden de la lista de espera.** El FIFO sigue `waitlist_seq`, que se asigna al insertar el reclamo, no al hacer commit. Dos reclamos casi simultáneos pueden quedar en un orden que difiere en milisegundos del orden de llegada de sus peticiones HTTP.
- **Borde del vencimiento.** `now()` en Postgres es la hora de inicio de la transacción: un reclamo que empezó justo antes de `ends_at` puede terminar después. Si quedó en espera, el barrido siguiente lo pasa a FAILED; si tomó un cupo, se confirma normalmente.
- **Rollback con gente en espera.** Si un reclamo toma el último cupo y luego hace rollback, el cupo queda libre hasta el siguiente ciclo del scheduler (2 s), que se lo da al primero en espera. En esa ventana, un reclamo nuevo podría tomarlo.
- **Concesión por reclamo.** Dura 2 × `PROVIDER_TIMEOUT_MS` + 1 s (21 s), lo justo para las dos llamadas posibles de una entrega. Si un worker se demora más que eso, otro puede llamar al proveedor con el mismo `claim_ref`; es seguro porque el proveedor responde 409 con lo ya registrado y nuestros resultados se aplican una sola vez, salvo que el sandbox se haya reiniciado en medio y olvide lo registrado.
- **Postgres caído.** La API se declara no lista (`/health/ready` responde 503) y un reclamo responde 500 tras esperar hasta 5 s una conexión. Nada se registra a medias.

## Pendientes

Lo que quedó fuera por el plazo, en el orden en que lo haría:

- **Validar el pico de 300 req/s fuera de este equipo**, con k6 en otra máquina y Postgres con CPU propia (ver "Límites conocidos"), y medir cuánto tarda en vaciarse la cola de confirmaciones después del pico (PT-02).
- **CI completa.** El pipeline corre lint, build y pruebas unitarias. Faltan integración, servicio y concurrencia (necesitan Docker en el runner) y un job aparte para las de punta a punta.
- **Circuit breaker.** Hoy, con el proveedor caído, cada reclamo reintenta con su propia espera creciente. Un circuit breaker dejaría de llamarlo mientras esté caído.
- **RabbitMQ (fase 2).** Un relay que publique el outbox y un consumidor detrás de `ConfirmationQueue`, con colas de reintento y DLQ.
- **Observabilidad.** Métricas Prometheus en `/metrics` (latencia, resultados del proveedor, backlog del outbox, cupos por estado), trazas con OpenTelemetry y un perfil de compose con Prometheus, Grafana y Jaeger. Hoy hay logs JSON con `x-request-id` y health checks.
- **Health check del worker** en compose; hoy solo lo tiene la API.
- **Transiciones como reglas de dominio.** Hoy cada cambio de estado se protege en SQL (`WHERE status = …`); faltan errores de dominio explícitos para transiciones inválidas.
- **Concurrencia contra el sistema levantado** (avalancha con reinicio del worker y varias réplicas: CT-03 y CT-04), y pruebas de estrés y de resistencia (500 a 1.000 req/s, 30 a 60 minutos).
- **Casos de `pruebas.md` sin automatizar.** Los que dependen de lo anterior: RabbitMQ y el relay (IT-18 a IT-20, FT-08), métricas (ST-11), circuit breaker (UT-06) y transiciones de dominio (UT-07). Además, ST-10 (llamadas validadas contra `api_provider.yaml`), IT-21 e IT-22. El plan describe la escalera de reintento 5 s / 30 s / 2 min (UT-05) e ST-12 con RabbitMQ; la fase 1 usa espera exponencial con jitter y no tiene RabbitMQ.
- **Auditoría de transiciones** (tabla `claim_events`), opcional en el enunciado.

## Uso de IA

Usé Claude Code (Anthropic) como asistente de programación durante el reto.

- **Lo que definí yo.** La interpretación del enunciado, el modelo de estados, la arquitectura y sus descartes, los invariantes y el plan de pruebas (casos y niveles). Los dejé escritos en `CLAUDE.md` y en `pruebas.md` para que el asistente trabajara dentro de esas reglas, con la instrucción de no "simplificar" ningún invariante.
- **Para qué lo usé.** Implementar paso a paso con plan previo (modo plan) y aprobación antes de escribir código, escribir las pruebas de cada paso con el id del caso que cubren, revisar el código contra el documento de diseño para encontrar brechas, y redactar documentación como este README.
- **Cómo lo verifiqué.** Revisé cada cambio. Ninguno se dio por terminado sin lint, build y las pruebas del nivel que corresponde en verde. Las decisiones con riesgo se comprobaron contra el sistema real, no solo contra lo que decía el asistente: por ejemplo, se probó a mano que el sandbox no permite forzar un rechazo antes de crear el proveedor falso, y así aparecieron dos comportamientos no documentados del proveedor (200 con `REJECTED` y llamadas que no responden).
- **Lo que no delegué.** Los commits y su historial, y la decisión final sobre cada cambio.
