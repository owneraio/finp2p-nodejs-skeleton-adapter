-- +goose Up
-- +goose ENVSUB ON
-- +goose StatementBegin
-- Retry state of an operation whose service method failed transiently (TransientError).
-- NULL until the first transient failure; kept after the operation completes.
ALTER TABLE ${LEDGER_SCHEMA?LEDGER_SCHEMA env var is required}.operations
  ADD COLUMN IF NOT EXISTS retry_attempts INTEGER,
  ADD COLUMN IF NOT EXISTS last_error TEXT,
  ADD COLUMN IF NOT EXISTS next_attempt_at TIMESTAMPTZ;
-- +goose StatementEnd
-- +goose ENVSUB OFF

-- +goose Down
-- +goose ENVSUB ON
-- +goose StatementBegin
ALTER TABLE ${LEDGER_SCHEMA?LEDGER_SCHEMA env var is required}.operations
  DROP COLUMN IF EXISTS retry_attempts,
  DROP COLUMN IF EXISTS last_error,
  DROP COLUMN IF EXISTS next_attempt_at;
-- +goose StatementEnd
-- +goose ENVSUB OFF
