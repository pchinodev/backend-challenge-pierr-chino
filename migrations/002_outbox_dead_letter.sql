-- Mensajes apartados del outbox (dead letter) y motivo del último fallo.
-- Un mensaje apartado no se vuelve a entregar: requiere revisión manual.

ALTER TABLE outbox
  ADD COLUMN dead_lettered_at timestamptz,
  ADD COLUMN last_error       text;

-- Los mensajes apartados dejan de contar como pendientes.
DROP INDEX outbox_pending_idx;
CREATE INDEX outbox_pending_idx ON outbox (available_at)
  WHERE processed_at IS NULL AND dead_lettered_at IS NULL;
