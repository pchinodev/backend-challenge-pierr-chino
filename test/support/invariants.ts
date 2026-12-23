import type pg from 'pg';
import { expect } from 'vitest';

/**
 * Invariantes de integridad entre promociones, cupos, reclamos y outbox. Cada consulta
 * devuelve las violaciones que encuentra; todas deben estar vacías.
 * Sirven durante y después de cualquier escenario: no dependen de que el sistema esté quieto.
 */
const CHECKS: Record<string, string> = {
  // Invariante 1: el tope es físico; cada promoción tiene exactamente total_slots filas.
  'cupos distintos de total_slots': `
    SELECT p.id, p.total_slots, count(s.id) AS slots
      FROM promotions p LEFT JOIN slots s ON s.promotion_id = p.id
     GROUP BY p.id, p.total_slots
    HAVING count(s.id) <> p.total_slots`,

  // Invariante 2: un reclamo por persona y promoción.
  'reclamos duplicados por persona': `
    SELECT promotion_id, user_id, count(*) AS total
      FROM claims GROUP BY promotion_id, user_id HAVING count(*) > 1`,

  // Un cupo HELD o NEEDS_APPROVAL pertenece a un PENDING, y uno CONFIRMED a un CONFIRMED.
  'cupo ocupado con un reclamo en otro estado': `
    SELECT s.id AS slot_id, s.status AS slot_status, c.id AS claim_id, c.status
      FROM slots s JOIN claims c ON c.id = s.claim_id
     WHERE (s.status IN ('HELD', 'NEEDS_APPROVAL') AND c.status <> 'PENDING')
        OR (s.status = 'CONFIRMED' AND c.status <> 'CONFIRMED')`,

  // Un PENDING retiene exactamente un cupo HELD o NEEDS_APPROVAL; un CONFIRMED, uno CONFIRMED.
  'reclamo sin su cupo': `
    SELECT c.id, c.status, count(s.id) AS slots
      FROM claims c LEFT JOIN slots s ON s.claim_id = c.id
     WHERE c.status IN ('PENDING', 'CONFIRMED')
     GROUP BY c.id, c.status
    HAVING count(s.id) <> 1
        OR bool_or(CASE c.status
                     WHEN 'PENDING' THEN s.status NOT IN ('HELD', 'NEEDS_APPROVAL')
                     ELSE s.status <> 'CONFIRMED' END)`,

  // WAITLISTED y FAILED no retienen cupo.
  'reclamo en espera o fallido con cupo': `
    SELECT c.id, c.status, s.id AS slot_id
      FROM claims c JOIN slots s ON s.claim_id = c.id
     WHERE c.status IN ('WAITLISTED', 'FAILED')`,

  // Nunca más cupos ocupados que el total.
  'más ocupados que el total': `
    SELECT p.id, p.total_slots,
           count(s.id) FILTER (WHERE s.status IN ('HELD', 'NEEDS_APPROVAL', 'CONFIRMED')) AS ocupados
      FROM promotions p JOIN slots s ON s.promotion_id = p.id
     GROUP BY p.id, p.total_slots
    HAVING count(s.id) FILTER (WHERE s.status IN ('HELD', 'NEEDS_APPROVAL', 'CONFIRMED')) > p.total_slots`,

  // Un reclamo en espera nunca tuvo mensaje: solo se encola al quedar PENDING.
  'mensaje en outbox de un reclamo en espera': `
    SELECT o.id, o.claim_id
      FROM outbox o JOIN claims c ON c.id = o.claim_id
     WHERE c.status = 'WAITLISTED'`,

  // waitlist_seq fija el orden de llegada: no puede repetirse.
  'waitlist_seq repetido': `
    SELECT waitlist_seq, count(*) FROM claims
     GROUP BY waitlist_seq HAVING count(*) > 1`,
};

/** Devuelve las violaciones por invariante (vacío si todo está bien). */
export async function findViolations(
  pool: pg.Pool,
): Promise<Record<string, unknown[]>> {
  const violations: Record<string, unknown[]> = {};
  for (const [name, sql] of Object.entries(CHECKS)) {
    const { rows } = await pool.query(sql);
    if (rows.length > 0) violations[name] = rows;
  }
  return violations;
}

/** Falla con el detalle de cada invariante roto. */
export async function expectInvariants(pool: pg.Pool): Promise<void> {
  expect(await findViolations(pool)).toEqual({});
}
