# Plan de pruebas QA – Backend Challenge Pierr Chino

## 1. Tipos de pruebas

Las 76 pruebas unitarias ejecutadas fueron aprobadas. Las siguientes validaciones complementarias están pendientes de evidenciar. P0: crítica; P1: alta; P2: complementaria.

| Tipo | Prioridad | Objetivo |
|---|---|---|
| Integración | P0 | PostgreSQL real y transacciones |
| Servicios API | P1 | Endpoints y validaciones HTTP |
| Contrato | P0 | OpenAPI y proveedor externo |
| Funcionales y E2E | P0 | Reglas de negocio y flujos completos |
| Concurrencia | P0 | Nunca superar N cupos |
| Carga y rendimiento | P0 | 300 req/s y respuesta inferior a 1 s |
| Estrés, picos y resistencia | P2 | Saturación y estabilidad |
| Resiliencia y recuperación | P0 | Fallas y reinicios |
| Idempotencia | P0 | Evitar duplicados |
| Integridad y atomicidad | P0 | Consistencia y rollback |
| Transición de estados | P0 | Estados válidos y prohibidos |
| FIFO | P0 | Orden de lista de espera |
| Valores límite y negativas | P1 | Límites temporales y entradas inválidas |
| Seguridad | P1 | Controles básicos |
| Configuración y observabilidad | P1 | Variables, logs y health checks |
| Despliegue y smoke testing | P0 | Arranque reproducible |
| Regresión y aceptación | P0 | Cumplimiento integral del reto |

## 2. Pruebas de integración

| ID | Escenario | Resultado esperado |
|---|---|---|
| INT-01 | Crear promoción con 100 cupos | Exactamente 100 slots |
| INT-02 | Reclamar con disponibilidad | Claim PENDING y slot HELD |
| INT-03 | Reclamar sin disponibilidad | WAITLISTED |
| INT-04 | Reclamo duplicado | Un solo registro |
| INT-05 | Registrar claim y outbox | Ambos persistidos |
| INT-06 | Falla al insertar outbox | Rollback completo |
| INT-07 | Falla al actualizar cupo | Sin registro parcial |
| INT-08 | Proveedor confirma | Claim y slot CONFIRMED |
| INT-09 | Proveedor rechaza | FAILED y QUARANTINE |
| INT-10 | Fin de cuarentena con espera | Reasignación FIFO |
| INT-11 | Fin de cuarentena sin espera | FREE |
| INT-12 | Vencimiento | WAITLISTED a FAILED |
| INT-13 | Dos workers procesan un claim | Una concesión vigente |
| INT-14 | Falla al confirmar | Sin inconsistencias |
| INT-15 | Reporte tras múltiples operaciones | Conteos correctos |
| INT-16 | Migraciones sobre base vacía | Tablas, índices y restricciones correctos |
| INT-17 | Dos transacciones retienen mismo cupo | Sin duplicidad |
| INT-18 | Expira concesión | Recuperación segura |

Herramientas: Vitest, Testcontainers, PostgreSQL y Docker.

## 3. Pruebas de servicios API

### POST /promotions

- API-01–02: crear promoción válida y con un solo cupo.
- API-03–06: cero, negativos, decimales y texto no numérico: error de validación.
- API-07–09: fechas inválidas, fin anterior o igual al inicio: rechazo.
- API-10–12: campos omitidos, body vacío y JSON malformado: error controlado.
- API-13: cantidad excesiva: validar límite documentado.
- API-14: zonas horarias diferentes: interpretación consistente.

### POST /promotions/{id}/claims

| ID | Escenario | Esperado |
|---|---|---|
| API-15 | Cupos disponibles | 202 PENDING |
| API-16 | Sin cupos | 202 WAITLISTED |
| API-17 | Repetir PENDING | 200 mismo claim |
| API-18 | Repetir CONFIRMED | 200 mismo claim |
| API-19 | Repetir WAITLISTED | 200 mismo claim |
| API-20 | Repetir FAILED | 409 |
| API-21 | Promoción inexistente | 404 según contrato |
| API-22 | Antes del inicio | 409 |
| API-23 | Después del vencimiento | 409 |
| API-24–27 | user_id vacío, nulo, omitido o tipo incorrecto | Error de validación |
| API-28 | ID inválido | Error controlado |
| API-29 | Repetición después del vencimiento | Estado existente |
| API-30 | Usuario en dos promociones | Reclamos independientes |

### GET /claims/{id}

- API-31–34: consultar PENDING, CONFIRMED, WAITLISTED y FAILED: estado correcto.
- API-35–36: ID inexistente o inválido: error controlado.
- API-37: consultar durante procesamiento: estado consistente.

### GET /promotions/{id}/report

- API-38–43: promoción nueva, pendientes, confirmados, espera, fallidos y cuarentena: conteos correctos.
- API-44: después de reasignación: conteos actualizados.
- API-45: promoción inexistente: 404.
- API-46: promoción vencida: información histórica consistente.
- API-47: reporte durante concurrencia: sin combinaciones imposibles.

## 4. Pruebas de contrato

| ID | Respuesta del proveedor | Resultado esperado |
|---|---|---|
| CT-01 | 200 CONFIRMED | Confirmar |
| CT-02 | 422 REJECTED | FAILED y cuarentena |
| CT-03–04 | 409 CONFIRMED o REJECTED | Aplicar estado registrado |
| CT-05 | 503 | PENDING y reintento |
| CT-06 | 400 | Revisión manual, cupo retenido |
| CT-07–08 | Timeout o desconexión | Reconciliar mediante GET |
| CT-09–10 | GET 200 CONFIRMED o REJECTED | Aplicar estado |
| CT-11 | GET 404 | Reenviar mismo claim_ref |
| CT-12–16 | 502 HTML, 500, JSON inválido, status ausente o desconocido | Error técnico controlado |
| CT-17–18 | GET 503 o timeout | Reintentar reconciliación |
| CT-19 | Respuesta antes del timeout | Aplicar resultado |
| CT-20 | Respuesta tras perder concesión | No sobrescribir resultado aplicado |

CT-21–27: verificar endpoints, campos obligatorios, códigos HTTP, esquemas, enums, ejemplos y estructura de errores contra OpenAPI.

## 5. Pruebas de concurrencia

| ID | Cupos | Solicitudes | Escenario |
|---|---:|---:|---|
| CON-01 | 1 | 2 | Último cupo |
| CON-02 | 1 | 100 | Último cupo en avalancha |
| CON-03 | 10 | 100 | Usuarios diferentes |
| CON-04 | 100 | 1000 | Usuarios diferentes |
| CON-05 | 500 | 5000 | Avalancha |
| CON-06 | 10 | 100 | Mismo usuario |
| CON-07 | 10 | 1000 | Usuarios repetidos y diferentes |
| CON-08 | 10 | 100 | Múltiples instancias API |
| CON-09 | 10 | 100 | Múltiples workers |
| CON-10 | 10 | 100 | Reinicio del worker |
| CON-11 | 10 | 100 | Caída del proveedor |
| CON-12 | 10 | 100 | Vencimiento simultáneo |
| CON-13 | 10 | 100 | Reasignación y nuevos reclamos |
| CON-14 | 5 | 100 | Fin simultáneo de cuarentenas |
| CON-15 | 1 | 100 | Dos schedulers |
| CON-16 | 10 | 100 | Reencolado simultáneo |
| CON-17 | 100 | 100 | Contención y rollback |

Invariantes: FREE + HELD + CONFIRMED + QUARANTINE = TOTAL; cupos ocupados <= N; máximo un claim por usuario y promoción. Verificar durante y después de la ejecución. Herramientas: Vitest, k6, JMeter y PostgreSQL.

## 6. Rendimiento

| ID | Carga | Duración |
|---|---|---|
| PERF-01 | 50 req/s | 1 min |
| PERF-02 | 100 req/s | 1 min |
| PERF-03 | 200 req/s | 2 min |
| PERF-04 | 300 req/s | 2 min |
| PERF-05 | 300 req/s | 5 min |
| PERF-06 | 300 req/s con proveedor lento | 2 min |
| PERF-07 | 300 req/s con proveedor 503 | 2 min |
| PERF-08 | 300 req/s sin cupos | 2 min |

300 req/s durante 120 segundos = 36 000 solicitudes.

Estrés: 500, 750 y 1000 req/s; incremento progresivo y recuperación al reducir carga. Picos: 0 a 300 req/s, 50 a 500 req/s, ráfaga de 1000 reclamos, ráfagas consecutivas y último cupo. Resistencia: 100 y 300 req/s durante 30 minutos; carga variable durante 60 minutos.

Medir throughput, promedio, p90, p95, p99, máximo, errores inesperados, solicitudes descartadas, sobreasignación, duplicados y pérdida de reclamos. Un p95 inferior a 1 s no demuestra que todas las solicitudes cumplan el límite.

## 7. Resiliencia y recuperación

- RES-01–09: proveedor caído, lento, 503 repetidos, desconexión durante POST, recuperación, respuesta perdida después de procesar, reinicio con pérdida de registros, errores intermitentes y 400 permanente. Mantener PENDING ante fallas técnicas, reconciliar y evitar duplicidad.
- REC-01: reiniciar API con pendientes.
- REC-02–04: reiniciar worker antes de llamar, durante llamada y después de respuesta antes de persistir.
- REC-05–06: reiniciar scheduler durante cuarentena y después del vencimiento.
- REC-07–08: reiniciar PostgreSQL y todos los contenedores.
- REC-09: detener abruptamente worker con concesión activa.
- REC-10: reiniciar después de confirmar cupos.
- REC-11: caída de API después del commit y antes de responder.

Esperado: persistencia, recuperación segura, sin pérdida ni sobreasignación.

## 8. Idempotencia

- IDEM-01–03: repetir reclamo, 100 solicitudes simultáneas del mismo usuario y reenvío tras timeout.
- IDEM-04–05: mensaje duplicado y dos workers.
- IDEM-06: repetir claim_ref ante proveedor.
- IDEM-07–08: scheduler procesa dos veces cuarentena y vencimiento.
- IDEM-09–11: mensaje antiguo sobre reclamo procesado, CONFIRMED o FAILED.
- IDEM-12: mismo usuario en promociones diferentes.

Esperado: un único efecto lógico, sin cambios indebidos de estados finales.

## 9. Integridad y atomicidad

Validar: cantidad de slots igual a total_slots; unicidad promotion_id/user_id; un solo reclamo activo por cupo; integridad referencial; PENDING asociado a HELD; CONFIRMED asociado a CONFIRMED; WAITLISTED sin cupo; FAILED sin asignación activa; cuarentena con fecha; secuencia única; outbox e intentos sin huérfanos; rollback completo; estados válidos; aislamiento entre promociones; persistencia; reporte consistente y mensajes no perdidos.

```sql
SELECT promotion_id, user_id, COUNT(*) AS total
FROM claims GROUP BY promotion_id, user_id HAVING COUNT(*) > 1;
```

```sql
SELECT p.id, p.total_slots, COUNT(s.id) AS actual_slots
FROM promotions p LEFT JOIN slots s ON s.promotion_id = p.id
GROUP BY p.id, p.total_slots HAVING COUNT(s.id) <> p.total_slots;
```

Ambas consultas deben devolver cero filas.

```sql
SELECT promotion_id,
 COUNT(*) FILTER (WHERE status = 'FREE') AS free,
 COUNT(*) FILTER (WHERE status = 'HELD') AS held,
 COUNT(*) FILTER (WHERE status = 'CONFIRMED') AS confirmed,
 COUNT(*) FILTER (WHERE status = 'QUARANTINE') AS quarantine,
 COUNT(*) AS total
FROM slots GROUP BY promotion_id;
```

## 10. Transición de estados

| Entidad | Inicial | Evento | Final |
|---|---|---|---|
| Claim | Sin reclamo | Disponibilidad | PENDING |
| Claim | Sin reclamo | Sin disponibilidad | WAITLISTED |
| Claim | WAITLISTED | Reasignación | PENDING |
| Claim | WAITLISTED | Vencimiento | FAILED |
| Claim | PENDING | Confirmación | CONFIRMED |
| Claim | PENDING | Rechazo | FAILED |
| Claim | PENDING | Error técnico o vencimiento | PENDING |
| Slot | FREE | Reclamo | HELD |
| Slot | HELD | Confirmación | CONFIRMED |
| Slot | HELD | Rechazo | QUARANTINE |
| Slot | HELD | Error técnico | HELD |
| Slot | QUARANTINE | Fin con espera y vigencia | HELD |
| Slot | QUARANTINE | Fin sin espera o vencida | FREE |

Prohibidas: CONFIRMED a FAILED o PENDING; FAILED a CONFIRMED o PENDING; WAITLISTED a CONFIRMED directamente; liberar cupo confirmado o reasignar antes del fin de cuarentena.

## 11. FIFO

Probar usuarios A, B, C en orden; primera y segunda reasignación; varios cupos simultáneos; cabeza bloqueada sin saltarla; rechazo del reasignado y nueva cuarentena; siguiente usuario; vencimiento; duplicado sin perder posición; nuevo reclamo durante reasignación; reinicio del scheduler; transacciones con distinto tiempo de commit; cupo libre tras rollback con usuarios esperando.

## 12. Valores límite

- Vigencia: 1 ms antes, exactamente y 1 ms después del inicio y vencimiento. Inicio inclusivo y fin exclusivo.
- Cuarentena: 9 min 59 s, exactamente 10 min y después; 0.1 min = 6 s; valores negativos o no numéricos rechazados. Nunca reasignar anticipadamente.
- Cupos: -1, 0, 1, 2, máximo permitido, máximo + 1 y 1.5. Validar límites según contrato.

## 13. Seguridad

SQL injection en user_id e identificadores; body excesivo; IDs largos; caracteres especiales; JSON malformado; errores sin stack trace ni credenciales; npm audit; secretos en repositorio; datos sensibles en logs; promociones excesivamente grandes; campos adicionales. La falta de autenticación es un supuesto del reto.

## 14. Configuración

Variables válidas, obligatorias ausentes, URL inválida, credenciales PostgreSQL incorrectas, timeout negativo, cuarentena decimal, puerto inválido, valores por defecto, intervalo del scheduler y política de reintentos inválidos.

## 15. Observabilidad

Verificar /health/live, /health/ready con PostgreSQL disponible y caído; logs de proveedor caído, claim_id, código de error, recuperación del scheduler, intentos, reasignación, revisión manual y formato estructurado. Validar métricas y RabbitMQ únicamente si están implementados.

## 16. End-to-End

| ID | Flujo |
|---|---|
| E2E-01 | Crear promoción, reclamar, confirmar, consultar |
| E2E-02 | Reclamar, rechazo y cuarentena |
| E2E-03 | Lista de espera, reasignación y confirmación |
| E2E-04 | Timeout, GET y confirmación sin duplicidad |
| E2E-05 | 503, reintento y confirmación |
| E2E-06 | Rechazo, cuarentena y liberación sin espera |
| E2E-07 | Lista de espera y vencimiento |
| E2E-08 | Reiniciar worker durante confirmación |
| E2E-09 | Reiniciar sistema y consultar estado |
| E2E-10 | 1000 reclamos y reporte sin sobreasignación |
| E2E-11 | Reasignación, segundo rechazo y nueva reasignación |
| E2E-12 | Vencimiento durante confirmación PENDING |
| E2E-13 | Error 400 y reinicio, revisión manual persistida |

Usar Docker Compose y proveedor simulado controlable para respuestas deterministas cuando sea necesario.

## 17. Despliegue y aceptación

Clonar en carpeta limpia; seguir README; docker compose up; migraciones automáticas; health checks; Swagger; crear promoción; reiniciar contenedores; reconstruir imágenes; ejecutar suite y GitHub Actions; conservar historial; verificar nombre y visibilidad pública del repositorio; ausencia de secretos, PDF restringido y menciones de la empresa; documentación de IA, arquitectura, descartes, variables, supuestos, limitaciones y carga de imagen del proveedor.

## 18. Riesgos técnicos a probar

- SKIP LOCKED: rollback puede dejar cupos libres con usuarios esperando.
- now() en PostgreSQL representa inicio de transacción; verificar límite de vigencia.
- BIGSERIAL no garantiza orden HTTP ni de commit; documentar criterio FIFO.
- Concesión de 30 s: worker antiguo puede continuar tras expirar; evaluar fencing.
- Reporte: consultas independientes pueden producir conteos inconsistentes.
- Reinicio del proveedor: pérdida de idempotencia externa, documentar limitación.
- Capacidad worker: 20 llamadas concurrentes de 8 s equivalen a 2.5 confirmaciones/s; 500 requieren aproximadamente 200 s sin reintentos.
- Nuevos reclamos frente a reasignación: no deben apropiarse del cupo de la lista de espera.

## 19. Prioridad antes de entregar

1. Compilación y lint.
2. Integración PostgreSQL y concurrencia.
3. Validación SQL de sobreasignación y duplicados.
4. Contrato del proveedor y reinicio del worker.
5. Cuarentena, FIFO y vencimiento.
6. Servicios API y carga de 300 req/s.
7. E2E y smoke test desde repositorio limpio.
8. README, Swagger y seguridad básica.
9. Estrés y resistencia si hay tiempo.

## 20. Veredicto actual

76/76 unitarias aprobadas. Certificación integral pendiente. Las tres evidencias prioritarias son 5000 reclamos sobre 500 cupos, reinicio del worker durante confirmación y 300 req/s durante dos minutos.

**Alcance:** catálogo propuesto a partir del plan y reporte Vitest; no son resultados ejecutados. No se ha inspeccionado el repositorio ni el contrato original. Los nombres SQL y códigos HTTP deben contrastarse con la implementación.
