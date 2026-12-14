// PT-01: pico de apertura de una promoción, 300 reclamos por segundo durante 2 minutos
// (36.000 reclamos de personas distintas), contra el sistema levantado con compose.
//
//   docker compose -f docker-compose.yml -f docker-compose.test.yml up -d --build
//   docker compose -f docker-compose.yml -f docker-compose.test.yml --profile perf run --rm k6
//
// Variables: BASE_URL (por defecto http://api:3000, dentro de la red de compose),
// RATE (300), DURATION (2m), SLOTS (500).
import http from 'k6/http';
import { check } from 'k6';

const BASE_URL = __ENV.BASE_URL || 'http://api:3000';
const RATE = Number(__ENV.RATE || 300);
const DURATION = __ENV.DURATION || '2m';
const SLOTS = Number(__ENV.SLOTS || 500);
const JSON_HEADERS = { headers: { 'content-type': 'application/json' } };

export const options = {
  scenarios: {
    pico: {
      // Tasa de llegada fija: k6 agrega usuarios virtuales si la API se demora, así
      // la carga no baja cuando el sistema se pone lento (modelo abierto).
      executor: 'constant-arrival-rate',
      rate: RATE,
      timeUnit: '1s',
      duration: DURATION,
      preAllocatedVUs: 100,
      maxVUs: 1000,
    },
  },
  thresholds: {
    // Requisito del reto: respuesta al usuario en menos de 1 s.
    'http_req_duration{name:reclamo}': ['p(95)<1000', 'p(99)<1000'],
    // Ningún reclamo falla ni se descarta.
    'http_req_failed{name:reclamo}': ['rate==0'],
    dropped_iterations: ['count==0'],
    // Cada reclamo recibe 202 con PENDING o WAITLISTED, y el reporte final cuadra.
    checks: ['rate==1'],
  },
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

export function setup() {
  const now = Date.now();
  const res = http.post(
    `${BASE_URL}/promotions`,
    JSON.stringify({
      name: `PT-01 ${now}`,
      total_slots: SLOTS,
      starts_at: new Date(now - 60_000).toISOString(),
      ends_at: new Date(now + 3_600_000).toISOString(),
    }),
    JSON_HEADERS,
  );
  check(res, { 'promoción creada (201)': (r) => r.status === 201 });
  return { promotionId: res.json('id'), runId: now };
}

export default function (data) {
  const res = http.post(
    `${BASE_URL}/promotions/${data.promotionId}/claims`,
    JSON.stringify({ user_id: `perf-${data.runId}-${__VU}-${__ITER}` }),
    { ...JSON_HEADERS, tags: { name: 'reclamo' } },
  );
  check(res, {
    'reclamo aceptado (202)': (r) => r.status === 202,
    'PENDING o WAITLISTED': (r) =>
      ['PENDING', 'WAITLISTED'].includes(r.json('status')),
  });
}

export function teardown(data) {
  const report = http.get(`${BASE_URL}/promotions/${data.promotionId}/report`);
  const body = report.json();
  check(report, {
    'reporte (200)': (r) => r.status === 200,
    // El invariante del reto bajo carga: nunca más ocupados que cupos.
    'ocupados <= cupos': () =>
      body.confirmed + body.pending <= body.total_slots,
  });
  console.log(`Reporte final: ${JSON.stringify(body)}`);
}
