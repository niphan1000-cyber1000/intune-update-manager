-- Migration 002: R0/R1 Delta Sync State, Distributed Lease Locks, Compliance Snapshots & Dual-Control Columns

ALTER TABLE change_requests ADD COLUMN IF NOT EXISTS requested_by_id VARCHAR(128);
ALTER TABLE change_requests ADD COLUMN IF NOT EXISTS approved_by_id VARCHAR(128);
ALTER TABLE change_requests ADD COLUMN IF NOT EXISTS rollback_idempotency_key VARCHAR(128) UNIQUE;

CREATE TABLE IF NOT EXISTS graph_sync_state (
  resource_key    VARCHAR(128) PRIMARY KEY,
  delta_link      TEXT,
  last_synced_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS distributed_locks (
  lock_name    VARCHAR(128) PRIMARY KEY,
  owner_id     VARCHAR(128) NOT NULL,
  acquired_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at   TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS compliance_trend_snapshots (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  label             VARCHAR(40) NOT NULL,
  compliant_pct     NUMERIC(5,1) NOT NULL,
  up_to_date_pct    NUMERIC(5,1) NOT NULL,
  failed_pct        NUMERIC(5,1) NOT NULL,
  total_devices     INT NOT NULL DEFAULT 0,
  recorded_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_compliance_trend_recorded_at ON compliance_trend_snapshots (recorded_at DESC);
