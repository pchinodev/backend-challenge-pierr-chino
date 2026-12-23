# Plan de pruebas

El plan cubre 75 casos en 7 tipos de prueba; todos son automatizados y se lanzan con un solo comando (de k6 para performance, de `npm` para el resto) o desde GitHub Actions. Cada caso apunta al caso de uso (CU) que verifica, así se ve que los 16 casos de uso quedan cubiertos.

## Alcance y criterios

**Dentro del alcance:** la API propia, el outbox relay, RabbitMQ, el worker de confirmación, el scheduler, la base de datos y la integración con el proveedor sandbox. **Fuera:** el proveedor en sí (es de un tercero).

**Criterios de entrada:**

- El código compila y pasa el lint.
- Docker está disponible (lo necesitan integración, servicio, E2E, concurrencia y performance).
- La imagen del proveedor está cargada, como indica `PROVIDER_README.md`.

**Criterios de salida (para entregar):**

- 100 % de casos unitarios, de integración, de servicio y de concurrencia en verde.
- Casos funcionales E2E en verde.
- Cobertura mínima de 80 % de líneas en el módulo de dominio.
- Si se ejecuta performance: p95 menor a 1 s y menos de 1 % de errores en el pico.
- Ningún caso de concurrencia muestra más cupos ocupados que el total.

## Entorno y ejecución

Cada tipo de prueba tiene su propio comando, para correrlos por separado en local y por etapas en CI. Las pruebas con base de datos levantan un Postgres desechable con Testcontainers, así no dependen de datos previos.

| Tipo | Herramientas | Comando | Requisitos | En CI |
| --- | --- | --- | --- | --- |
| Unitarias (UT) | Jest, mocks, reloj falso de Jest | `npm run test:unit` | Solo Node | Cada push |
| Integración (IT) | Jest, Testcontainers (Postgres y RabbitMQ), nock (proveedor simulado) | `npm run test:int` | Docker | Cada push |
| Servicio (ST) | Supertest, jest-openapi, swagger-cli | `npm run test:api` | Docker | Cada push |
| Funcionales E2E (FT) | Jest + Supertest contra el sistema levantado con compose | `npm run test:e2e` | `docker compose` arriba con el override de pruebas | Pull request y manual |
| Concurrencia (CT) | Jest + `Promise.all` con undici, verificación por SQL | `npm run test:concurrency` | Docker (CT-01 y CT-02, con Testcontainers); `docker compose` arriba (CT-03 y CT-04) | Pull request y manual |
| Performance (PT) | k6 en un contenedor | `docker compose -f docker-compose.yml -f docker-compose.test.yml --profile perf run --rm k6` | `docker compose` arriba | Solo manual |
| Regresión (RT) | GitHub Actions | Se dispara solo | — | Siempre |

**Override de pruebas** (`docker-compose.test.yml`): acorta la cuarentena con `QUARANTINE_MINUTES=0.1` (6 s), baja el intervalo del scheduler a 1 s, acorta las demoras de reintento (en la fase 1, sin RabbitMQ, con `WORKER_RETRY_MAX_MS=5000`; con RabbitMQ, con RETRY\_DELAYS\_MS) y expone Postgres para las verificaciones por SQL. Se usa así:

```bash
docker compose -f docker-compose.yml -f docker-compose.test.yml up -d --build
npm run test:e2e
npm run test:concurrency
docker compose down -v
```

**Datos de prueba:** cada caso crea su propia promoción con pocos cupos (de 1 a 5) y usuarios con id único (`u-<caso>-<n>`), de modo que los casos no se pisan entre sí y pueden correr en cualquier orden.

## Casos unitarios

Probamos la lógica de dominio aislada, sin base de datos ni red; corren en segundos con `npm run test:unit`.

| ID | CU | Caso | Pasos | Resultado esperado |
| --- | --- | --- | --- | --- |
| UT-01 | CU-09 | Clasificar confirmación del proveedor | 1. Simular 200 con status CONFIRMED. 2. Pasarla al clasificador. | Resultado `CONFIRMED` |
| UT-02 | CU-10 | Clasificar rechazo del proveedor | 1. Simular 422 con status REJECTED. 2. Pasarla al clasificador. | Resultado `REJECTED` |
| UT-03 | CU-11 | Clasificar fallas técnicas | 1. Simular timeout, 500, 503 y error de conexión. 2. Clasificar cada una. | 503 → `RETRYABLE`; timeout, 500 y error de conexión → `AMBIGUOUS` (se consulta con `GET`); nunca `REJECTED` |
| UT-04 | CU-11 | Respuesta desconocida | 1. Simular un código o cuerpo no documentado. 2. Clasificar. | `AMBIGUOUS`, nunca `REJECTED`, y se registra un log de error |
| UT-05 | CU-11 | Política de backoff | 1. Calcular la cola de reintento que corresponde a los intentos 1 a 10. | Intento 1 → 5 s, 2 → 30 s, 3 en adelante → 2 min; nunca se rinde por número de intentos |
| UT-06 | CU-11 | Circuit breaker | 1. Simular N fallas seguidas. 2. Intentar otra llamada. 3. Avanzar el reloj falso. | Se abre y no llama; tras el periodo deja pasar una prueba y se cierra si responde |
| UT-07 | CU-09, CU-10, CU-14 | Transiciones válidas e inválidas | 1. Aplicar cada transición del diagrama. 2. Intentar CONFIRMED→PENDING y FAILED→PENDING. | Las del diagrama pasan; las demás lanzan error de dominio |
| UT-08 | CU-10 | Fin de la cuarentena | 1. Fijar el reloj. 2. Rechazar un cupo con `QUARANTINE_MINUTES=10`. | `quarantine_until` = ahora + 10 min |
| UT-09 | — | Configuración | 1. Arrancar sin `QUARANTINE_MINUTES`. 2. Arrancar con `abc` y con `-1`. | Por defecto 10; valores inválidos detienen el arranque con mensaje claro |
| UT-10 | CU-05 | Regla de vigencia | 1. Evaluar reclamos antes de `starts_at`, dentro y después de `ends_at`. | Solo se acepta el de dentro |
| UT-11 | CU-01, CU-02 | Validación de entrada | 1. Validar `user_id` vacío, `total_slots` ≤ 0 y `ends_at` anterior a `starts_at`. | Cada caso devuelve error de validación con el campo indicado |

## Casos de integración

Probamos los repositorios, el worker y el scheduler contra un Postgres real (Testcontainers) y un proveedor simulado con nock, que puede tardar, fallar o rechazar a voluntad. Se ejecutan con `npm run test:int`. RabbitMQ también corre en Testcontainers, con las demoras de reintento acortadas a milisegundos. El relay y el scheduler se invocan paso a paso desde la prueba (un ciclo por llamada) para que el resultado no dependa de tiempos.

| ID | CU | Caso | Pasos | Resultado esperado |
| --- | --- | --- | --- | --- |
| IT-01 | CU-01 | Crear promoción | 1. Crear promoción con 5 cupos. 2. Consultar `slots`. | 5 filas FREE, ni una más |
| IT-02 | CU-02 | Reclamo con cupo | 1. Promoción de 2 cupos. 2. Reclamar con u1. | Reclamo PENDING y un cupo HELD con su id, en la misma transacción |
| IT-03 | CU-03 | Reclamo sin cupo | 1. Promoción de 1 cupo. 2. Reclamar con u1, u2 y u3. | u2 y u3 WAITLISTED, u2 con número de llegada menor que u3 |
| IT-04 | CU-04 | Reclamo duplicado | 1. Reclamar dos veces con u1. | Mismo id las dos veces; una sola fila en `claims` |
| IT-05 | CU-06 | Reclamo tras FAILED | 1. Llevar el reclamo de u1 a FAILED. 2. Reclamar otra vez con u1. | Rechazado; sigue habiendo una sola fila, en FAILED |
| IT-06 | CU-09 | Proveedor confirma | 1. nock responde confirmación. 2. Publicar el mensaje y esperar al worker. | Reclamo y cupo CONFIRMED; una sola llamada con el `claim_ref` correcto; mensaje con ack |
| IT-07 | CU-10 | Proveedor rechaza | 1. nock responde rechazo. 2. Publicar el mensaje y esperar al worker. | Reclamo FAILED; cupo QUARANTINE con `quarantine_until` correcto |
| IT-08 | CU-11 | Timeout y luego éxito | 1. nock: primera llamada supera el timeout, segunda confirma. 2. Publicar el mensaje. | Pasa por la cola de reintento y termina CONFIRMED tras 2 llamadas con el mismo `claim_ref` |
| IT-09 | CU-11 | Proveedor caído | 1. nock responde 503 siempre. 2. Publicar el mensaje y dejar pasar 5 reintentos. | Sigue PENDING y el cupo HELD; `attempt` = 5; el mensaje sigue en la escalera de reintento |
| IT-10 | CU-12 | Reasignación tras cuarentena | 1. Cupo en cuarentena vencida; u2 y u3 en espera. 2. Ejecutar el scheduler. | u2 PENDING con ese cupo y su mensaje en el outbox; u3 sigue WAITLISTED |
| IT-11 | CU-13 | Cuarentena sin espera | 1. Cupo en cuarentena vencida; nadie en espera. 2. Ejecutar el scheduler. | Cupo FREE |
| IT-12 | CU-14 | Rechazo de un cupo reasignado | 1. Partir de IT-10. 2. nock rechaza a u2. 3. Relay y worker procesan el mensaje. | u2 FAILED; el cupo vuelve a cuarentena |
| IT-13 | CU-15 | Vencimiento de la vigencia | 1. Promoción con un PENDING, dos WAITLISTED y un cupo en cuarentena. 2. Avanzar el reloj más allá de `ends_at`. 3. Ejecutar el scheduler. | WAITLISTED a FAILED; PENDING intacto; al terminar la cuarentena el cupo queda FREE sin reasignar |
| IT-14 | CU-16 | Dos consumidores a la vez | 1. Publicar 20 mensajes. 2. Dos workers con `prefetch` 5. | Cada `claim_ref` se procesa una sola vez; nunca más de 10 llamadas simultáneas |
| IT-15 | CU-16 | Worker muere a mitad | 1. Un worker recibe un mensaje y se cierra sin ack. 2. Otro worker está activo. | RabbitMQ reentrega el mensaje y el segundo worker lo resuelve |
| IT-16 | CU-08 | Reporte | 1. Sembrar reclamos en todos los estados y 2 cupos en cuarentena. 2. Pedir el reporte. | Conteos exactos por estado y 2 en cuarentena |
| IT-17 | CU-02 | Outbox en la misma transacción | 1. Reclamar con cupo y revisar `outbox`. 2. Repetir forzando un error antes del commit. | Primero: exactamente un mensaje `ConfirmClaim`. Segundo: ni reclamo ni mensaje |
| IT-18 | CU-02 | Relay publica | 1. Dejar 3 mensajes pendientes en `outbox`. 2. Ejecutar un ciclo del relay. | 3 mensajes en `claims.confirm` y los 3 marcados como publicados |
| IT-19 | CU-16 | Relay cae entre publicar y marcar | 1. Publicar un mensaje sin marcarlo. 2. Ejecutar el relay otra vez. 3. Dejar que el worker procese ambos. | Una sola llamada efectiva al proveedor; el duplicado se descarta porque el reclamo ya no está PENDING |
| IT-20 | CU-11 | RabbitMQ caído | 1. Detener el contenedor de RabbitMQ. 2. Reclamar con u1. 3. Levantar RabbitMQ y ejecutar el relay. | El reclamo se acepta igual; el mensaje espera en `outbox` y se publica al volver |
| IT-21 | CU-11 | Escalera de reintento | 1. nock responde 503 tres veces y luego confirma. 2. Publicar el mensaje. | Pasa por `retry.5s`, `retry.30s` y `retry.2m` (acortadas), con `attempt` creciente, y termina CONFIRMED |
| IT-22 | — | Mensaje inválido | 1. Publicar un mensaje malformado y otro de un reclamo inexistente. 2. Publicar un mensaje válido detrás. | Los dos primeros terminan en `claims.dlq`; el válido se procesa normal |
| IT-23 | CU-16 | Reencolado de PENDING atascados | 1. Dejar un PENDING sin mensaje en ninguna cola y sin actividad más allá del umbral. 2. Ejecutar el scheduler. | Se escribe un nuevo mensaje en `outbox` y el reclamo llega a estado final |

**Casos de carrera y bordes de tiempo.** Cubren duplicados simultáneos, el orden FIFO bajo bloqueo y el borde del vencimiento:

| ID | CU | Caso | Pasos | Resultado esperado |
| --- | --- | --- | --- | --- |
| IT-24 | CU-16 | Mismo mensaje en dos workers a la vez | 1. Publicar el mismo mensaje dos veces. 2. Dos workers lo reciben al mismo tiempo, con el proveedor demorando 3 s. | Una sola llamada al proveedor; el otro worker descarta el duplicado; una fila en `claim_attempts` |
| IT-25 | CU-12 | FIFO con la cabeza bloqueada | 1. u2 y u3 en espera, u2 con `waitlist_seq` menor. 2. Otra transacción mantiene bloqueada la fila de u2. 3. Ejecutar la reasignación y luego liberar el bloqueo. | La reasignación espera y le da el cupo a u2, nunca a u3 |
| IT-26 | CU-15 | Reclamo en el borde del vencimiento | 1. Un reclamo entra en espera justo antes de `ends_at` y hace commit después de que corrió el barrido. 2. Ejecutar el barrido otra vez. | El reclamo termina FAILED; ninguno queda en espera en una promoción vencida |
| IT-27 | CU-15 | Cupo que sale de cuarentena tras el vencimiento | 1. Cupo con cuarentena que termina después de `ends_at`, con personas en espera. 2. Ejecutar el scheduler. | El cupo queda FREE; nadie pasa a PENDING |
| IT-28 | CU-04 | Repetición después del vencimiento | 1. u1 tiene un reclamo PENDING. 2. Vence la promoción. 3. u1 reclama otra vez. | 200 con su reclamo existente, no 409 |

## Casos del contrato del proveedor

Verifican que el worker trate cada respuesta documentada del proveedor (v1.0) como dice la tabla de la arquitectura. Los UT corren con `npm run test:unit`, los IT con `npm run test:int` y el FT con `npm run test:e2e`.

| ID | Tipo | CU | Caso | Pasos | Resultado esperado |
| --- | --- | --- | --- | --- | --- |
| UT-12 | Unitaria | CU-09, CU-10 | Clasificar un 409 | 1. Simular 409 con `status` CONFIRMED. 2. Simular 409 con `status` REJECTED. | `CONFIRMED` y `REJECTED`, igual que un 200 y un 422 |
| UT-13 | Unitaria | — | Clasificar un 400 | 1. Simular 400 con campo `error`. | `NON_RETRYABLE`: no se reintenta |
| IT-29 | Integración | CU-11 | Timeout y el proveedor sí lo había registrado | 1. nock: el POST supera el timeout; el `GET` responde 200 CONFIRMED. 2. Publicar el mensaje. | CONFIRMED sin un segundo POST; dos filas en `claim_attempts` (POST y GET) |
| IT-30 | Integración | CU-11 | Timeout y el proveedor no lo había registrado | 1. nock: el POST supera el timeout; el `GET` responde 404; el segundo POST confirma. 2. Publicar el mensaje. | CONFIRMED tras reenviar el POST con el mismo `claim_ref` |
| IT-31 | Integración | CU-11 | Reenvío recibe 409 | 1. nock: el primer POST da 503; el segundo responde 409 con REJECTED. 2. Publicar el mensaje. | Reclamo FAILED y cupo en cuarentena |
| IT-32 | Integración | — | Proveedor responde 400 | 1. nock responde 400. 2. Publicar el mensaje. 3. Ejecutar el scheduler. | Mensaje en `claims.dlq`; reclamo PENDING marcado para revisión; el scheduler no lo reencola; métrica de error incrementada |
| IT-33 | Integración | CU-12 | Cupo libre por rollback con gente en espera | 1. Una transacción toma el único cupo sin hacer commit. 2. u2 y u3 reclaman y lo saltan (SKIP LOCKED): quedan en espera. 3. La transacción hace rollback. 4. Ejecutar el scheduler. 5. Repetir con la promoción vencida. | El cupo pasa a u2 (PENDING con mensaje); u3 sigue esperando; un reclamo nuevo ya no se salta la fila. Vencida: el cupo queda libre |
| IT-34 | Integración | CU-11 | Fallas intermitentes del proveedor | 1. nock: POST 503, POST 502 con HTML, GET 503, GET 404, POST sin respuesta, GET 200 CONFIRMED. | CONFIRMED; nunca FAILED; los 6 intentos registrados en orden |
| IT-35 | Integración | CU-16 | Worker muere tras la respuesta y antes de guardarla | 1. Reclamos sin intentos registrados. 2. nock responde 409 CONFIRMED a uno y 409 REJECTED a otro. | CONFIRMED y FAILED respectivamente, con un solo intento cada uno |
| IT-36 | Integración | CU-16 | La base corta todas las conexiones | 1. Worker en marcha con 4 reclamos. 2. `pg_terminate_backend` de todas las conexiones. | El worker se recupera y confirma los 4; nunca FAILED |
| IT-37 | Integración | CU-11 | El proveedor no responde de forma sostenida | 1. `WORKER_MAX_UNANSWERED=3`. 2. nock: POST y dos GET sin respuesta. 3. Duplicar el mensaje. 4. Ejecutar el scheduler. | Cupo NEEDS_APPROVAL y reclamo PENDING (nunca FAILED); mensaje apartado; el duplicado se descarta sin llamar al proveedor; el scheduler no lo reencola; el reporte lo cuenta en `awaiting_approval_slots` |
| IT-38 | Integración | CU-11 | Una respuesta reinicia la cuenta | 1. `WORKER_MAX_UNANSWERED=2`. 2. nock: POST 503, POST sin respuesta, GET 503, GET sin respuesta, GET 200 CONFIRMED. | CONFIRMED: nunca hubo dos llamadas seguidas sin respuesta y el 503 no cuenta |
| IT-39 | Integración | — | Aprobación manual | 1. Reclamo con su cupo en NEEDS_APPROVAL. 2. Dos aprobaciones a la vez. 3. Aprobar un PENDING con cupo HELD y un reclamo inexistente. | Una aprobación confirma reclamo y cupo sin llamar al proveedor y la otra recibe 409; el PENDING en curso recibe 409 y no cambia; el inexistente, 404 |
| FT-09 | Funcional E2E | CU-16 | El proveedor se reinicia | 1. Promoción de 5 cupos y 5 reclamos. 2. `docker compose restart provider` a mitad del proceso. 3. Esperar estados finales. | Todos llegan a estado final; cupos ocupados ≤ 5 |

## Casos de servicio (API y contrato)

Probamos la API por HTTP como la vería un cliente: la app NestJS arranca en memoria con Supertest, Postgres de Testcontainers y el proveedor simulado. Cada respuesta se valida contra nuestro OpenAPI con jest-openapi. Se ejecutan con `npm run test:api`.

| ID | CU | Caso | Pasos | Resultado esperado |
| --- | --- | --- | --- | --- |
| ST-01 | CU-01 | Crear promoción válida | 1. `POST /promotions` con cupos y vigencia. | 201; cuerpo conforme al esquema |
| ST-02 | CU-01 | Crear promoción inválida | 1. `POST /promotions` sin `total_slots` y con fechas invertidas. | 400 con el campo que falla |
| ST-03 | CU-02 | Reclamo responde rápido aunque el proveedor tarde | 1. Proveedor simulado con 8 s de demora. 2. `POST /promotions/{id}/claims`. 3. Medir el tiempo. | 202 con id y PENDING en menos de 1 s |
| ST-04 | CU-03 | Reclamo sin cupos | 1. Agotar los cupos. 2. Reclamar con un usuario nuevo. | 202 con WAITLISTED |
| ST-05 | CU-04 | Reclamo duplicado | 1. Reclamar dos veces con u1. | Segunda respuesta 200 con el mismo id; si el reclamo está FAILED, 409 con su estado |
| ST-06 | CU-05 | Promoción inexistente o fuera de vigencia | 1. Reclamar en un id que no existe. 2. Reclamar en una promoción vencida. | 404 y 409, sin crear reclamos |
| ST-07 | CU-07 | Consultar reclamo | 1. `GET /claims/{id}` existente. 2. `GET /claims/{id}` inexistente. | 200 con el estado; 404 |
| ST-08 | CU-08 | Reporte | 1. Sembrar estados. 2. `GET /promotions/{id}/report`. | 200; conteos correctos y esquema válido |
| ST-09 | — | Documentación OpenAPI | 1. `GET /docs/openapi.json`. 2. Validar con swagger-parser (el motor de swagger-cli). 3. Revisar que cada operación tenga ejemplo en parámetros, cuerpo y respuestas. | Documento válido y con ejemplos, como pide el reto |
| ST-10 | CU-09, CU-10 | Contrato con el proveedor | 1. Capturar las llamadas que hace nuestro cliente. 2. Validarlas contra `api_provider.yaml`. 3. Pasar respuestas de ejemplo del mismo archivo al clasificador. | Peticiones conformes al contrato; cada respuesta documentada se clasifica |
| ST-11 | — | Métricas | 1. Hacer 3 reclamos. 2. `GET /metrics`. | Formato Prometheus válido; `claims_total` refleja los 3 reclamos y existe el histograma de latencia |
| ST-12 | — | Health checks | 1. `GET /health/ready` con todo arriba. 2. Detener RabbitMQ y repetir. 3. `GET /health/live`. | 200; luego 503 indicando RabbitMQ; `live` sigue en 200 |
| ST-13 | — | Seguridad básica | 1. `user_id` con SQL, con Unicode y con más de 200 caracteres. 2. Ids con SQL o de 5.000 caracteres en la ruta. 3. JSON malformado. 4. Cuerpo de más de 100 KB. | SQL y Unicode se guardan literales; 400, 404 y 413 controlados, sin stack, SQL ni credenciales en la respuesta |
| ST-15 | — | Aprobación manual | 1. Cupo en NEEDS_APPROVAL. 2. `POST /claims/{id}/approve` dos veces. 3. Aprobar un PENDING en curso, un id inexistente y uno que no es UUID. | 200 CONFIRMED y luego 409; 409 sin cambios; 404 y 404; respuestas conformes al OpenAPI |
| ST-14 | — | Página de reclamo | 1. `GET /`. 2. `GET /docs/openapi.json`. | HTML con el formulario, que usa solo `POST /promotions/{id}/claims` y `GET /claims/{id}` y pinta con `textContent`; la ruta no figura en el OpenAPI |

En ST-03 y ST-11 se revisa también que cada respuesta traiga el header `x-request-id` y que el mismo id aparezca en los logs del reclamo.

## Casos funcionales de punta a punta

Probamos el sistema completo tal como se entrega: backend, Postgres y el proveedor sandbox levantados con `docker compose` y el override de pruebas. Las pruebas solo usan la API pública y esperan los estados finales con sondeo (cada 500 ms, hasta 30 s). Se ejecutan con `npm run test:e2e`.

| ID | CU | Caso | Pasos | Resultado esperado |
| --- | --- | --- | --- | --- |
| FT-01 | CU-01, CU-02, CU-07, CU-09 | Flujo feliz | 1. Crear promoción de 3 cupos. 2. Reclamar con u1, u2 y u3. 3. Consultar cada reclamo hasta estado final. | Respuestas inmediatas en PENDING; terminan en CONFIRMED o FAILED según el proveedor, nunca más de 3 ocupados |
| FT-02 | CU-03 | Lista de espera | 1. Promoción de 1 cupo. 2. Reclamar con u1 y u2. | u1 PENDING; u2 WAITLISTED |
| FT-03 | CU-10, CU-12 | Rechazo, cuarentena y reasignación | 1. Promoción de 1 cupo. 2. u1 reclama y el proveedor lo rechaza. 3. u2 reclama y queda en espera. 4. Ver el reporte. 5. Esperar 6 s. | Reporte con 1 en cuarentena; luego u2 pasa a PENDING sin volver a reclamar |
| FT-04 | CU-15, CU-05 | Vencimiento | 1. Promoción de 1 cupo con vigencia de 5 s (con 20 s, un rechazo de u1 más los 6 s de cuarentena podría reasignar el cupo a u2 antes del vencimiento, según el azar del sandbox). 2. u1 y u2 reclaman. 3. Esperar al vencimiento. 4. u3 intenta reclamar. | u2 pasa a FAILED; u1 sigue hasta estado final; u3 recibe 409 |
| FT-05 | CU-11 | Proveedor detenido | 1. `docker compose stop provider`. 2. u1 reclama. 3. Esperar 10 s. 4. `docker compose start provider`. | u1 sigue PENDING mientras el proveedor está caído; al volver, llega a estado final |
| FT-06 | CU-16 | Reinicio del backend | 1. Promoción de 5 cupos y 20 reclamos. 2. `docker compose restart api worker` a mitad del proceso. 3. Esperar estados finales. | Ningún reclamo perdido; cupos ocupados ≤ 5 |
| FT-07 | — | Arranque desde cero | 1. Clonar el repo en una carpeta limpia. 2. Cargar la imagen del proveedor. 3. `docker compose up`. 4. Llamar al healthcheck y a `/docs`. | Todo arriba sin configuración extra, como exige el reto |
| FT-08 | CU-02, CU-11 | RabbitMQ detenido | 1. `docker compose stop rabbitmq`. 2. u1 y u2 reclaman. 3. Esperar 10 s. 4. `docker compose start rabbitmq`. | Los reclamos se aceptan en menos de 1 s aunque RabbitMQ esté caído; al volver, llegan a estado final |
| FT-10 | CU-16 | Postgres detenido | 1. 3 reclamos PENDING. 2. `docker compose stop postgres`. 3. Revisar `/health/ready`, `/health/live` y un reclamo nuevo. 4. `docker compose start postgres`. | `ready` 503 y `live` 200 durante la caída; el reclamo nuevo recibe 5xx y no se registra; al volver, los 3 llegan a estado final |
| FT-11 | CU-16 | Worker muere de golpe | 1. 3 reclamos PENDING. 2. `docker compose kill worker` (SIGKILL) con confirmaciones en curso. 3. `docker compose start worker`. | Ninguno se pierde ni falla por la caída; llegan a estado final cuando vence la reserva de sus mensajes (22 s) |

FT-03 necesita forzar un rechazo del proveedor. Probado a mano, el sandbox decide al azar (en 28 llamadas: rechazos, 503 y algunas sin respuesta en 20 s) y no hay forma de forzarlo: ni `user_id`, ni `promo_id`, ni headers cambian el resultado. Por eso FT-03 corre contra un proveedor falso determinista (`test/e2e/fake-provider/`), en el perfil `fake-provider` de `docker-compose.test.yml`: rechaza los `user_id` que empiezan con `reject`.

```bash
PROVIDER_URL=http://fake-provider:9000 docker compose -f docker-compose.yml -f docker-compose.test.yml --profile fake-provider up -d --build
npm run test:e2e:fake
```

FT-07 automatiza las verificaciones sobre el sistema levantado (servicios arriba, health checks y Swagger); clonar en una carpeta limpia y cargar la imagen se hace a mano antes de la entrega.

## Casos de concurrencia y performance

La concurrencia demuestra la regla número uno del reto; la performance respalda el diseño para el pico de 300 req/s. CT-01 y CT-02 levantan la API y Postgres con Testcontainers, sin depender del compose; CT-03, CT-04 y la performance corren contra el sistema levantado con compose. Todas verifican al final la base por SQL, no solo las respuestas HTTP.

**Concurrencia** (`npm run test:concurrency`):

| ID | CU | Caso | Pasos | Resultado esperado |
| --- | --- | --- | --- | --- |
| CT-01 | CU-02, CU-03 | Avalancha sobre pocos cupos | 1. Promoción de 5 cupos. 2. 2.000 usuarios distintos reclaman a la vez. 3. Contar por SQL. | Exactamente 5 cupos ocupados y 1.995 WAITLISTED |
| CT-02 | CU-04 | Mismo usuario en paralelo | 1. u1 envía 50 reclamos simultáneos. | Una sola fila de reclamo para u1 |
| CT-03 | CU-16 | Avalancha con reinicio | 1. Repetir CT-01. 2. `docker compose restart worker` a mitad. 3. Esperar estados finales. | Cupos ocupados nunca superan 5 en ningún momento |
| CT-04 | CU-16 | Varias réplicas | 1. `docker compose up -d --scale worker=3`. 2. Repetir CT-01. 3. Revisar la tabla de intentos. | Invariante cumplido y cada `claim_ref` enviado una vez por intento |
| CT-05 | CU-02, CU-03 | Avalancha grande | 1. Promoción de 500 cupos. 2. 5.000 usuarios distintos reclaman a la vez. | Exactamente 500 ocupados (también durante la ráfaga) y 4.500 WAITLISTED |
| CT-06 | CU-02, CU-03 | Último cupo | 1. Promoción de 1 cupo. 2. 100 usuarios reclaman a la vez. | Uno solo PENDING |
| CT-07 | CU-12 | Schedulers en paralelo | 1. Cuarentena vencida con 3 en espera. 2. 5 ciclos del scheduler a la vez. | Una sola reasignación, al primero, con un solo mensaje |
| CT-08 | CU-12 | Varias cuarentenas a la vez | 1. 3 cupos con cuarentena vencida y 5 en espera. 2. 3 ciclos del scheduler a la vez. | Los 3 primeros en llegar pasan a PENDING; los otros 2 siguen esperando |

La verificación del invariante, después de cada caso:

```sql
SELECT count(*) FROM slots
WHERE promotion_id = $1 AND status IN ('HELD', 'CONFIRMED');
-- debe ser <= total_slots
```

**Invariantes por SQL** (`test/support/invariants.ts`): al terminar cada caso de concurrencia, del scheduler y de resiliencia se verifica toda la base: cupos = `total_slots`; ningún reclamo duplicado por persona; HELD ↔ PENDING y cupo CONFIRMED ↔ reclamo CONFIRMED; WAITLISTED y FAILED sin cupo; nunca más ocupados que el total; ningún mensaje de un reclamo en espera; `waitlist_seq` sin repetir.

**Performance** (k6, manual):

| ID | CU | Caso | Pasos | Resultado esperado |
| --- | --- | --- | --- | --- |
| PT-01 | CU-02, CU-03 | Pico de apertura | 1. Promoción de 500 cupos. 2. k6 a 300 req/s constantes durante 2 min, un `user_id` único por petición. 3. Verificar el invariante por SQL. | p95 y p99 menores a 1 s, cero errores y cero iteraciones descartadas, cupos ocupados ≤ 500 |
| PT-02 | CU-09, CU-10 | Vaciado de la cola | 1. Al terminar PT-01, medir cuánto tardan los 500 PENDING en llegar a estado final. | Todos llegan a estado final; el tiempo queda registrado en el README |

**Carga (PT-01)**: `docker compose -f docker-compose.yml -f docker-compose.test.yml --profile perf run --rm k6` corre `test/perf/peak.js`. Además del p95, exige p99 bajo 1 s, cero errores y cero iteraciones descartadas, y revisa el invariante en el reporte final.

El corazón del script de k6 (`test/perf/peak.js`):

```javascript
export const options = {
  scenarios: {
    pico: {
      executor: 'constant-arrival-rate',
      rate: 300, timeUnit: '1s', duration: '2m',
      preAllocatedVUs: 200,
    },
  },
  thresholds: {
    http_req_duration: ['p(95)<1000'],
    http_req_failed: ['rate<0.01'],
  },
};
```

## Regresión y automatización en CI

La regresión es la suite completa corriendo sola en cada cambio: si algo que funcionaba se rompe, el pipeline lo marca antes de integrarlo.

| ID | Caso | Pasos | Resultado esperado |
| --- | --- | --- | --- |
| RT-01 | Pipeline en cada push y pull request | 1. Hacer push. 2. GitHub Actions corre lint, UT, IT y ST. | Todo en verde; un fallo bloquea el merge |
| RT-02 | Suite de sistema en pull request | 1. Abrir un pull request. 2. El job levanta compose y corre FT y CT. | Todo en verde |
| RT-03 | Bug corregido con prueba | 1. Al corregir un bug, escribir antes la prueba que lo reproduce. 2. Verificar que falla sin el arreglo y pasa con él. | La prueba queda en la suite con el número del issue en su nombre |

**Scripts en `package.json`:**

```json
{
  "scripts": {
    "lint": "eslint .",
    "test:unit": "jest --selectProjects unit --coverage",
    "test:int": "jest --selectProjects integration --runInBand",
    "test:api": "jest --selectProjects service --runInBand",
    "test:e2e": "jest --selectProjects e2e --runInBand",
    "test:concurrency": "jest --selectProjects concurrency --runInBand",
    "test": "npm run test:unit && npm run test:int && npm run test:api"
  }
}
```

**Pipeline** (`.github/workflows/ci.yml`, resumido):

```yaml
on: [push, pull_request]
jobs:
  fast:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 22, cache: npm }
      - run: npm ci
      - run: npm run lint
      - run: npm test
  system:
    if: github.event_name == 'pull_request'
    needs: fast
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm ci
      - run: docker load -i provider/<imagen>.tar
      - run: docker compose -f docker-compose.yml -f docker-compose.test.yml up -d --build --wait
      - run: npm run test:e2e && npm run test:concurrency
      - if: always()
        run: docker compose logs > compose.log
```

El job `system` depende de poder cargar la imagen del proveedor en el runner; si pesa demasiado para el repo, ese job se corre en local antes de entregar y se deja documentado en el README.

## Riesgos y dependencias del proveedor

Varios casos dependen de cómo se comporta el sandbox, y eso solo lo dirá su documentación.

- [x] **Forzar un rechazo en E2E (FT-03).** Ni la documentación ni `PROVIDER_README.md` lo permiten y, probado a mano, el resultado es aleatorio. Resuelto con un proveedor falso en el perfil `fake-provider`, solo para FT-03; FT-01 y el resto corren contra el sandbox real.
- [x] **Idempotencia del `claim_ref`.** Resuelta: el proveedor responde 409 con el estado registrado y no crea otra confirmación. Cubierta por IT-29 a IT-31.
- [x] **Códigos de error.** Resueltos: 200, 422, 409, 400, 404 y 503 están documentados y mapeados (UT-01 a UT-04, UT-12 y UT-13).
- [ ] **Límites de tasa.** No están documentados. Se fija un `prefetch` prudente y se ajusta midiendo contra el sandbox.
- [ ] **Estado en proceso.** No está documentado qué responde el `GET` mientras el proveedor aún procesa. La demora antes de consultar (5 s o más) reduce el riesgo; se verifica contra el sandbox.
- [ ] **Tamaño de la imagen del proveedor (RT-02).** Decide si la suite de sistema corre en GitHub Actions o solo en local.

Otro riesgo, propio: las pruebas con tiempos (cuarentena, vencimiento) pueden volverse inestables. Se mitiga con el reloj falso en UT e IT, y con sondeo con tiempo límite en vez de esperas fijas en FT.
