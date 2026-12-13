-- Esquema inicial: promociones, reclamos, cupos, intentos con el proveedor y outbox.
-- Nunca editar esta migración una vez aplicada: los cambios van en una migración nueva.

CREATE FUNCTION set_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

-- Promociones ---------------------------------------------------------------

CREATE TABLE promotions (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text        NOT NULL,
  total_slots integer     NOT NULL,
  starts_at   timestamptz NOT NULL,
  ends_at     timestamptz NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT promotions_name_not_blank CHECK (btrim(name) <> ''),
  CONSTRAINT promotions_total_slots_positive CHECK (total_slots > 0),
  CONSTRAINT promotions_ends_after_starts CHECK (ends_at > starts_at)
);

-- Reclamos ------------------------------------------------------------------
-- id es el claim_ref que se envía al proveedor.
-- waitlist_seq da el orden de llegada (FIFO) de la lista de espera.

CREATE TABLE claims (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  promotion_id     uuid        NOT NULL REFERENCES promotions (id),
  user_id          text        NOT NULL,
  status           text        NOT NULL,
  waitlist_seq     bigint      GENERATED ALWAYS AS IDENTITY,
  failure_reason   text,
  needs_review     boolean     NOT NULL DEFAULT false,
  processing_until timestamptz,
  attempts         integer     NOT NULL DEFAULT 0,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT claims_status_valid
    CHECK (status IN ('PENDING', 'CONFIRMED', 'WAITLISTED', 'FAILED')),
  CONSTRAINT claims_user_id_not_blank CHECK (btrim(user_id) <> ''),
  CONSTRAINT claims_attempts_non_negative CHECK (attempts >= 0),
  -- Invariante 2: un reclamo por persona y promoción, incluidos los FAILED.
  CONSTRAINT claims_one_per_user UNIQUE (promotion_id, user_id),
  -- Destino de la FK compuesta de slots: el cupo y su reclamo son de la misma promoción.
  CONSTRAINT claims_id_promotion_unique UNIQUE (id, promotion_id)
);

CREATE TRIGGER claims_set_updated_at
  BEFORE UPDATE ON claims
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Cupos ---------------------------------------------------------------------
-- Invariante 1: una fila por cupo; crear una promoción inserta exactamente total_slots filas.

CREATE TABLE slots (
  id               bigint      PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  promotion_id     uuid        NOT NULL REFERENCES promotions (id),
  status           text        NOT NULL DEFAULT 'FREE',
  claim_id         uuid        UNIQUE,
  quarantine_until timestamptz,
  CONSTRAINT slots_status_valid
    CHECK (status IN ('FREE', 'HELD', 'CONFIRMED', 'QUARANTINE')),
  -- HELD y CONFIRMED tienen reclamo; FREE y QUARANTINE no.
  CONSTRAINT slots_claim_matches_status
    CHECK ((status IN ('HELD', 'CONFIRMED')) = (claim_id IS NOT NULL)),
  -- Solo QUARANTINE tiene fecha de fin de cuarentena.
  CONSTRAINT slots_quarantine_matches_status
    CHECK ((status = 'QUARANTINE') = (quarantine_until IS NOT NULL)),
  CONSTRAINT slots_claim_same_promotion
    FOREIGN KEY (claim_id, promotion_id) REFERENCES claims (id, promotion_id)
);

-- Intentos con el proveedor -------------------------------------------------
-- Invariante 9: toda llamada al proveedor queda registrada.
-- http_status es NULL cuando no hubo respuesta (timeout o error de red).

CREATE TABLE claim_attempts (
  id          bigint      PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  claim_id    uuid        NOT NULL REFERENCES claims (id),
  kind        text        NOT NULL,
  http_status integer,
  outcome     text        NOT NULL,
  error       text,
  duration_ms integer     NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT claim_attempts_kind_valid CHECK (kind IN ('POST', 'GET')),
  CONSTRAINT claim_attempts_duration_non_negative CHECK (duration_ms >= 0)
);

CREATE INDEX claim_attempts_claim_idx ON claim_attempts (claim_id, created_at);

-- Outbox --------------------------------------------------------------------
-- Se escribe en la misma transacción que el reclamo; el worker lo consume.

CREATE TABLE outbox (
  id           bigint      PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  claim_id     uuid        NOT NULL REFERENCES claims (id),
  type         text        NOT NULL,
  payload      jsonb       NOT NULL,
  available_at timestamptz NOT NULL DEFAULT now(),
  attempts     integer     NOT NULL DEFAULT 0,
  locked_until timestamptz,
  processed_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT outbox_attempts_non_negative CHECK (attempts >= 0)
);

-- Índices parciales ---------------------------------------------------------

-- Tomar un cupo libre de la promoción (FOR UPDATE SKIP LOCKED).
CREATE INDEX slots_free_idx ON slots (promotion_id) WHERE status = 'FREE';

-- Encontrar los cupos cuya cuarentena venció.
CREATE INDEX slots_quarantine_idx ON slots (quarantine_until) WHERE status = 'QUARANTINE';

-- Cabeza de la lista de espera de una promoción, en orden de llegada.
CREATE INDEX claims_waitlist_idx ON claims (promotion_id, waitlist_seq) WHERE status = 'WAITLISTED';

-- Mensajes del outbox pendientes de procesar.
CREATE INDEX outbox_pending_idx ON outbox (available_at) WHERE processed_at IS NULL;
