-- Cupo a la espera de aprobación manual (NEEDS_APPROVAL).
-- Cuando el proveedor no responde (timeout o error de red) WORKER_MAX_UNANSWERED veces
-- seguidas, el worker deja de reintentar: el cupo sigue retenido por su reclamo, que
-- sigue PENDING, hasta que alguien lo aprueba a mano (POST /claims/{id}/approve).

ALTER TABLE slots
  DROP CONSTRAINT slots_status_valid,
  DROP CONSTRAINT slots_claim_matches_status;

ALTER TABLE slots
  ADD CONSTRAINT slots_status_valid
    CHECK (status IN ('FREE', 'HELD', 'CONFIRMED', 'QUARANTINE', 'NEEDS_APPROVAL')),
  -- HELD, NEEDS_APPROVAL y CONFIRMED tienen reclamo; FREE y QUARANTINE no.
  ADD CONSTRAINT slots_claim_matches_status
    CHECK ((status IN ('HELD', 'NEEDS_APPROVAL', 'CONFIRMED')) = (claim_id IS NOT NULL));
