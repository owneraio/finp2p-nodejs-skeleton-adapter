-- The data feed's state (feed.PgFeedStore), so a restart does not fetch from a
-- source again before it is due: each source by name, each round it ran (the
-- round id is the source's cursor), and the last data the router accepted for
-- each item, as jsonb, which the next round diffs against.

-- +goose Up
-- +goose StatementBegin
-- +goose ENVSUB ON
CREATE TABLE ${LEDGER_SCHEMA?LEDGER_SCHEMA env var is required}.feed_sources(
  id BIGSERIAL PRIMARY KEY,
  source TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE ${LEDGER_SCHEMA?LEDGER_SCHEMA env var is required}.feed_rounds(
  id BIGSERIAL PRIMARY KEY,
  source_id BIGINT NOT NULL REFERENCES ${LEDGER_SCHEMA?LEDGER_SCHEMA env var is required}.feed_sources(id) ON DELETE CASCADE,
  state TEXT NOT NULL CHECK (state IN ('running', 'done', 'failed')),
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ,
  lease_until TIMESTAMPTZ,
  listed INTEGER NOT NULL DEFAULT 0,
  changed INTEGER NOT NULL DEFAULT 0,
  accepted INTEGER NOT NULL DEFAULT 0,
  rejected INTEGER NOT NULL DEFAULT 0,
  error TEXT
);
-- One running round per source, whatever the number of processes.
CREATE UNIQUE INDEX feed_rounds_one_running ON ${LEDGER_SCHEMA?LEDGER_SCHEMA env var is required}.feed_rounds(source_id) WHERE state = 'running';
CREATE INDEX feed_rounds_by_source ON ${LEDGER_SCHEMA?LEDGER_SCHEMA env var is required}.feed_rounds(source_id, id DESC);
CREATE TABLE ${LEDGER_SCHEMA?LEDGER_SCHEMA env var is required}.feed_items(
  source_id BIGINT NOT NULL REFERENCES ${LEDGER_SCHEMA?LEDGER_SCHEMA env var is required}.feed_sources(id) ON DELETE CASCADE,
  identifier_type TEXT NOT NULL,
  identifier_value TEXT NOT NULL,
  data_type TEXT NOT NULL,
  data JSONB NOT NULL,
  timestamp BIGINT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (source_id, identifier_type, identifier_value, data_type)
);
-- +goose ENVSUB OFF
-- +goose StatementEnd

-- +goose StatementBegin
DO $$
    DECLARE
-- +goose ENVSUB ON
        ledger_adapter_user TEXT := '${LEDGER_ADAPTER_USER:-}';
        ledger_adapter_schema TEXT := '${LEDGER_SCHEMA?LEDGER_SCHEMA env var is required}';
-- +goose ENVSUB OFF
        users_exist BOOLEAN;
    BEGIN
        SELECT EXISTS(
            SELECT 1 FROM pg_catalog.pg_roles
            WHERE rolname = ledger_adapter_user
        )
        INTO users_exist;

        IF users_exist THEN
            EXECUTE format('GRANT SELECT, UPDATE, DELETE, INSERT ON TABLE %I.feed_sources, %I.feed_rounds, %I.feed_items TO %I;', ledger_adapter_schema, ledger_adapter_schema, ledger_adapter_schema, ledger_adapter_user);
            EXECUTE format('GRANT USAGE ON SEQUENCE %I.feed_sources_id_seq, %I.feed_rounds_id_seq TO %I;', ledger_adapter_schema, ledger_adapter_schema, ledger_adapter_user);
        END IF;
    END $$;
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
-- +goose ENVSUB ON
DROP TABLE ${LEDGER_SCHEMA?LEDGER_SCHEMA env var is required}.feed_items;
DROP TABLE ${LEDGER_SCHEMA?LEDGER_SCHEMA env var is required}.feed_rounds;
DROP TABLE ${LEDGER_SCHEMA?LEDGER_SCHEMA env var is required}.feed_sources;
-- +goose ENVSUB OFF
-- +goose StatementEnd
