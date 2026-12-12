-- Migration 003: R2 Data Governance — Audit Cold Archive, Retention Runs & Lock Cleanup Index

CREATE TABLE IF NOT EXISTS audit_logs_archive (
  id             VARCHAR(128) PRIMARY KEY,
  occurred_at    TIMESTAMPTZ NOT NULL,
  actor_name     VARCHAR(160) NOT NULL,
  actor_email    VARCHAR(255) NOT NULL,
  actor_role     VARCHAR(64) NOT NULL,
  action         VARCHAR(160) NOT NULL,
  target_type    VARCHAR(64) NOT NULL,
  target_name    VARCHAR(200) NOT NULL,
  result         VARCHAR(48) NOT NULL,
  details        TEXT NOT NULL,
  source_ip      VARCHAR(64),
  correlation_id VARCHAR(64),
  data_source    VARCHAR(32) NOT NULL,
  archived_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_archive_occurred_at ON audit_logs_archive (occurred_at DESC);

CREATE TABLE IF NOT EXISTS retention_runs (
  id                        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  executed_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  audit_archived_count      INT NOT NULL DEFAULT 0,
  archive_purged_count      INT NOT NULL DEFAULT 0,
  sessions_deleted          INT NOT NULL DEFAULT 0,
  oidc_states_deleted       INT NOT NULL DEFAULT 0,
  distributed_locks_deleted INT NOT NULL DEFAULT 0,
  system_events_deleted     INT NOT NULL DEFAULT 0,
  archive_export_path       TEXT,
  status                    VARCHAR(24) NOT NULL DEFAULT 'Succeeded'
);
