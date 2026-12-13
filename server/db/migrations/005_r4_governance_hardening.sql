-- R4.2: Governance Hardening
-- Durable idempotency ledger, break-glass emergency log, audit hash chain, and RBAC sync provenance

CREATE TABLE IF NOT EXISTS idempotency_records (
  idempotency_key VARCHAR(128) PRIMARY KEY,
  operation       VARCHAR(64) NOT NULL,
  resource_id     VARCHAR(128) NOT NULL,
  actor_email     VARCHAR(255) NOT NULL,
  request_hash    CHAR(64) NOT NULL,
  response_status INT NOT NULL DEFAULT 200,
  response_json   JSONB NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at      TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '7 days')
);

CREATE INDEX IF NOT EXISTS idx_idempotency_records_expires ON idempotency_records (expires_at);

ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS prev_hash CHAR(64);
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS entry_hash CHAR(64);

ALTER TABLE audit_logs_archive ADD COLUMN IF NOT EXISTS prev_hash CHAR(64);
ALTER TABLE audit_logs_archive ADD COLUMN IF NOT EXISTS entry_hash CHAR(64);

CREATE TABLE IF NOT EXISTS break_glass_events (
  id                VARCHAR(64) PRIMARY KEY,
  change_request_id VARCHAR(64) REFERENCES change_requests(id) ON DELETE SET NULL,
  actor_id          VARCHAR(128) NOT NULL,
  actor_email       VARCHAR(255) NOT NULL,
  actor_role        VARCHAR(64) NOT NULL,
  incident_ticket   VARCHAR(64) NOT NULL,
  justification     TEXT NOT NULL,
  source_ip         VARCHAR(64),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_break_glass_created_at ON break_glass_events (created_at DESC);

ALTER TABLE rbac_assignments ADD COLUMN IF NOT EXISTS sync_source VARCHAR(32) NOT NULL DEFAULT 'Seeded';
ALTER TABLE rbac_assignments ADD COLUMN IF NOT EXISTS last_synced_at TIMESTAMPTZ;

ALTER TABLE change_requests ADD COLUMN IF NOT EXISTS break_glass_used BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE change_requests ADD COLUMN IF NOT EXISTS break_glass_ticket VARCHAR(64);
