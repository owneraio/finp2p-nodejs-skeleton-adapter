-- +goose Up
-- +goose ENVSUB ON
-- +goose StatementBegin
-- Detail under status. 'retrying': the operation is in_progress and its last attempt
-- failed transiently (TransientError), so it is waiting to run again. NULL otherwise;
-- cleared when the operation completes.
ALTER TABLE ${LEDGER_SCHEMA?LEDGER_SCHEMA env var is required}.operations
  ADD COLUMN IF NOT EXISTS sub_status TEXT
  CONSTRAINT operations_sub_status_check CHECK (sub_status IN ('retrying'));
-- +goose StatementEnd
-- +goose ENVSUB OFF

-- +goose Down
-- +goose ENVSUB ON
-- +goose StatementBegin
ALTER TABLE ${LEDGER_SCHEMA?LEDGER_SCHEMA env var is required}.operations
  DROP COLUMN IF EXISTS sub_status;
-- +goose StatementEnd
-- +goose ENVSUB OFF
