-- Intune Update Manager — PostgreSQL Relational Schema (Production Persistence)
-- Parameterized queries only via node-postgres (pg)

CREATE TABLE IF NOT EXISTS deployment_groups (
  id                 VARCHAR(128) PRIMARY KEY,
  entra_group_id     VARCHAR(128) NOT NULL UNIQUE,
  name               VARCHAR(160) NOT NULL,
  tier               VARCHAR(40) NOT NULL CHECK (tier IN ('Pilot', 'Production', 'Critical Systems')),
  description        TEXT NOT NULL DEFAULT '',
  ring_id            VARCHAR(128) NOT NULL DEFAULT '',
  ring_name          VARCHAR(200) NOT NULL DEFAULT '',
  maintenance_window VARCHAR(160) NOT NULL DEFAULT '',
  owner_email        VARCHAR(255) NOT NULL DEFAULT '',
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS update_rings (
  id                              VARCHAR(128) PRIMARY KEY,
  intune_policy_id                VARCHAR(128) UNIQUE,
  name                            VARCHAR(160) NOT NULL,
  description                     TEXT NOT NULL DEFAULT '',
  api_plane                       VARCHAR(64) NOT NULL,
  deployment_group                VARCHAR(40) NOT NULL CHECK (deployment_group IN ('Pilot', 'Production', 'Critical Systems')),
  assigned_group_id               VARCHAR(128) NOT NULL,
  quality_update_deferral_days    INT NOT NULL DEFAULT 7 CHECK (quality_update_deferral_days BETWEEN 0 AND 30),
  feature_update_deferral_days    INT NOT NULL DEFAULT 30 CHECK (feature_update_deferral_days BETWEEN 0 AND 365),
  deadline_quality_days           INT NOT NULL DEFAULT 5,
  deadline_feature_days           INT NOT NULL DEFAULT 14,
  grace_period_days               INT NOT NULL DEFAULT 2,
  auto_restart_behavior           VARCHAR(120) NOT NULL,
  active_hours_start              VARCHAR(10) NOT NULL DEFAULT '08:00',
  active_hours_end                VARCHAR(10) NOT NULL DEFAULT '18:00',
  allow_windows11_upgrade         BOOLEAN NOT NULL DEFAULT TRUE,
  status                          VARCHAR(24) NOT NULL DEFAULT 'Active',
  modified_by                     VARCHAR(255) NOT NULL,
  deleted_at                      TIMESTAMPTZ,
  updated_at                      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS managed_devices (
  id                    VARCHAR(128) PRIMARY KEY,
  intune_device_id      VARCHAR(128) NOT NULL UNIQUE,
  azure_ad_device_id    VARCHAR(128) NOT NULL DEFAULT '',
  device_name           VARCHAR(128) NOT NULL,
  assigned_user         VARCHAR(160) NOT NULL DEFAULT '',
  user_principal_name   VARCHAR(255) NOT NULL DEFAULT '',
  department            VARCHAR(120) NOT NULL DEFAULT 'General',
  windows_edition       VARCHAR(80) NOT NULL,
  windows_version       VARCHAR(32) NOT NULL,
  os_build              VARCHAR(64) NOT NULL,
  target_version        VARCHAR(32) NOT NULL,
  last_check_in            TIMESTAMPTZ,
  days_since_check_in      INT,
  update_status            VARCHAR(40) NOT NULL,
  compliance_status        VARCHAR(32) NOT NULL,
  security_state           VARCHAR(40) NOT NULL,
  deployment_group_id      VARCHAR(128) REFERENCES deployment_groups(id) ON DELETE SET NULL,
  deployment_group         VARCHAR(40) NOT NULL DEFAULT 'Unassigned',
  ring_name                VARCHAR(200) NOT NULL DEFAULT '',
  pending_updates_count    INT NOT NULL DEFAULT 0,
  last_error_code          VARCHAR(32),
  last_error_message       TEXT,
  bitlocker_encrypted      BOOLEAN,
  bitlocker_status         VARCHAR(24) NOT NULL DEFAULT 'Unknown',
  windows11_eligible       BOOLEAN,
  win11_eligibility_status VARCHAR(32) NOT NULL DEFAULT 'Unknown',
  hardware_readiness_json  JSONB,
  deleted_at               TIMESTAMPTZ,
  synced_from_graph_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS device_update_history (
  id              VARCHAR(128) PRIMARY KEY,
  device_id       VARCHAR(128) NOT NULL REFERENCES managed_devices(id) ON DELETE CASCADE,
  kb_number       VARCHAR(32) NOT NULL,
  title           VARCHAR(255) NOT NULL,
  category        VARCHAR(64) NOT NULL,
  installed_at    TIMESTAMPTZ NOT NULL,
  result          VARCHAR(32) NOT NULL,
  error_code      VARCHAR(32)
);

CREATE TABLE IF NOT EXISTS feature_update_policies (
  id                  VARCHAR(128) PRIMARY KEY,
  graph_deployment_id VARCHAR(128) UNIQUE,
  name                VARCHAR(160) NOT NULL,
  description         TEXT NOT NULL DEFAULT '',
  api_plane           VARCHAR(64) NOT NULL,
  target_version      VARCHAR(64) NOT NULL,
  rollout_mode        VARCHAR(40) NOT NULL,
  offer_start_date    VARCHAR(32) NOT NULL,
  offer_interval_days INT,
  devices_per_offer   INT,
  assigned_group_id   VARCHAR(128) NOT NULL,
  deployment_group    VARCHAR(40) NOT NULL,
  status              VARCHAR(24) NOT NULL DEFAULT 'Active',
  succeeded_count     INT NOT NULL DEFAULT 0,
  in_progress_count   INT NOT NULL DEFAULT 0,
  failed_count        INT NOT NULL DEFAULT 0,
  deleted_at          TIMESTAMPTZ,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS quality_update_policies (
  id                        VARCHAR(128) PRIMARY KEY,
  graph_policy_id           VARCHAR(128) UNIQUE,
  name                      VARCHAR(160) NOT NULL,
  description               TEXT NOT NULL DEFAULT '',
  api_plane                 VARCHAR(64) NOT NULL,
  release_id                VARCHAR(64) NOT NULL,
  kb_article                VARCHAR(64) NOT NULL,
  expedite_enabled          BOOLEAN NOT NULL DEFAULT FALSE,
  days_until_forced_reboot  INT NOT NULL DEFAULT 2,
  assigned_group_id         VARCHAR(128) NOT NULL,
  deployment_group          VARCHAR(40) NOT NULL,
  status                    VARCHAR(24) NOT NULL DEFAULT 'Active',
  installed_count           INT NOT NULL DEFAULT 0,
  pending_count             INT NOT NULL DEFAULT 0,
  failed_count              INT NOT NULL DEFAULT 0,
  deleted_at                TIMESTAMPTZ,
  updated_at                TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS driver_update_policies (
  id                     VARCHAR(128) PRIMARY KEY,
  graph_policy_id        VARCHAR(128) UNIQUE,
  name                   VARCHAR(160) NOT NULL,
  description            TEXT NOT NULL DEFAULT '',
  api_plane              VARCHAR(64) NOT NULL,
  approval_method        VARCHAR(32) NOT NULL CHECK (approval_method IN ('Automatic', 'Manual Review')),
  deferral_days          INT NOT NULL DEFAULT 7,
  assigned_group_id      VARCHAR(128) NOT NULL,
  deployment_group       VARCHAR(40) NOT NULL,
  approved_drivers_count INT NOT NULL DEFAULT 0,
  pending_review_count   INT NOT NULL DEFAULT 0,
  status                 VARCHAR(24) NOT NULL DEFAULT 'Active',
  deleted_at             TIMESTAMPTZ,
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS rbac_assignments (
  id               VARCHAR(128) PRIMARY KEY,
  entra_object_id  VARCHAR(128) NOT NULL UNIQUE,
  display_name     VARCHAR(160) NOT NULL,
  email            VARCHAR(255) NOT NULL UNIQUE,
  role             VARCHAR(64) NOT NULL CHECK (role IN ('Global Update Administrator', 'Intune Policy Operator', 'Compliance Auditor')),
  department       VARCHAR(120) NOT NULL,
  mfa_enabled      BOOLEAN NOT NULL DEFAULT TRUE,
  last_sign_in     TIMESTAMPTZ,
  sync_source      VARCHAR(32) NOT NULL DEFAULT 'Seeded',
  last_synced_at   TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS user_sessions (
  session_id   VARCHAR(128) PRIMARY KEY,
  user_id      VARCHAR(128) NOT NULL,
  user_json    JSONB NOT NULL,
  issued_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at   TIMESTAMPTZ NOT NULL,
  revoked_at   TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS oidc_auth_states (
  state         VARCHAR(128) PRIMARY KEY,
  nonce         VARCHAR(128) NOT NULL,
  code_verifier TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at    TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS admin_credentials (
  key           VARCHAR(64) PRIMARY KEY,
  password_hash TEXT NOT NULL,
  claimed_by    VARCHAR(255) NOT NULL,
  claimed_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS system_settings (
  key           VARCHAR(64) PRIMARY KEY,
  settings_json JSONB NOT NULL,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS operational_alerts (
  id                 VARCHAR(128) PRIMARY KEY,
  severity           VARCHAR(24) NOT NULL,
  category           VARCHAR(64) NOT NULL,
  title              VARCHAR(255) NOT NULL,
  message            TEXT NOT NULL,
  affected_count     INT NOT NULL DEFAULT 0,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  acknowledged       BOOLEAN NOT NULL DEFAULT FALSE,
  recommended_action TEXT NOT NULL DEFAULT '',
  related_module     VARCHAR(32) NOT NULL DEFAULT 'compliance'
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id             VARCHAR(128) PRIMARY KEY DEFAULT gen_random_uuid()::text,
  occurred_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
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
  prev_hash      CHAR(64),
  entry_hash     CHAR(64)
);

CREATE TABLE IF NOT EXISTS graph_sync_jobs (
  id              VARCHAR(64) PRIMARY KEY,
  sync_type       VARCHAR(32) NOT NULL,
  status          VARCHAR(32) NOT NULL,
  started_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at    TIMESTAMPTZ,
  devices_synced  INT NOT NULL DEFAULT 0,
  policies_synced INT NOT NULL DEFAULT 0,
  pages_fetched   INT NOT NULL DEFAULT 0,
  delta_token     TEXT,
  error_message   TEXT
);

CREATE TABLE IF NOT EXISTS change_requests (
  id                 VARCHAR(64) PRIMARY KEY,
  title              VARCHAR(200) NOT NULL,
  change_type        VARCHAR(64) NOT NULL,
  target_policy_id   VARCHAR(128),
  target_policy_name VARCHAR(200) NOT NULL,
  payload_json       JSONB NOT NULL,
  previous_snapshot  JSONB,
  impact_json        JSONB NOT NULL,
  status             VARCHAR(32) NOT NULL,
  requested_by_email VARCHAR(255) NOT NULL,
  requested_by_name  VARCHAR(160) NOT NULL,
  requested_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  approved_by_email  VARCHAR(255),
  approved_by_name   VARCHAR(160),
  approved_at        TIMESTAMPTZ,
  approval_notes     TEXT,
  idempotency_key    VARCHAR(128) UNIQUE,
  deployed_by_email  VARCHAR(255),
  deployed_at        TIMESTAMPTZ,
  rollback_notes     TEXT,
  rolled_back_at     TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS approval_records (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  change_request_id VARCHAR(64) NOT NULL REFERENCES change_requests(id) ON DELETE CASCADE,
  approver_email    VARCHAR(255) NOT NULL,
  approver_name     VARCHAR(160) NOT NULL,
  decision          VARCHAR(24) NOT NULL CHECK (decision IN ('Approved', 'Rejected')),
  notes             TEXT,
  decided_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS policy_versions (
  id                VARCHAR(64) PRIMARY KEY,
  policy_id         VARCHAR(128) NOT NULL,
  policy_name       VARCHAR(200) NOT NULL,
  version_number    INT NOT NULL,
  snapshot_json     JSONB NOT NULL,
  changed_by        VARCHAR(255) NOT NULL,
  change_request_id VARCHAR(64),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS policy_deployment_history (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  change_request_id VARCHAR(64) REFERENCES change_requests(id) ON DELETE SET NULL,
  policy_id         VARCHAR(128) NOT NULL,
  api_plane         VARCHAR(64) NOT NULL,
  outcome           VARCHAR(32) NOT NULL,
  details           TEXT NOT NULL,
  executed_by       VARCHAR(255) NOT NULL,
  executed_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS system_events (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  severity    VARCHAR(24) NOT NULL,
  category    VARCHAR(64) NOT NULL,
  message     TEXT NOT NULL,
  metadata    JSONB,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS notification_delivery (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  alert_id        VARCHAR(128) NOT NULL,
  channel         VARCHAR(40) NOT NULL,
  recipient       VARCHAR(255) NOT NULL,
  delivery_status VARCHAR(32) NOT NULL,
  sent_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_devices_compliance ON managed_devices (compliance_status, update_status);
CREATE INDEX IF NOT EXISTS idx_devices_group ON managed_devices (deployment_group_id);
CREATE INDEX IF NOT EXISTS idx_audit_logs_occurred_at ON audit_logs (occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_user_sessions_expires ON user_sessions (expires_at);
CREATE INDEX IF NOT EXISTS idx_oidc_auth_states_expires ON oidc_auth_states (expires_at);
CREATE INDEX IF NOT EXISTS idx_change_requests_status ON change_requests (status, requested_at DESC);
CREATE INDEX IF NOT EXISTS idx_policy_versions_policy_id ON policy_versions (policy_id, version_number DESC);

-- Idempotent forward-compatible column additions for existing databases
ALTER TABLE change_requests ADD COLUMN IF NOT EXISTS requested_by_id VARCHAR(128);
ALTER TABLE change_requests ADD COLUMN IF NOT EXISTS approved_by_id VARCHAR(128);
ALTER TABLE change_requests ADD COLUMN IF NOT EXISTS rollback_idempotency_key VARCHAR(128) UNIQUE;

-- R1.3: Persisted Microsoft Graph Delta Sync links/tokens
CREATE TABLE IF NOT EXISTS graph_sync_state (
  resource_key    VARCHAR(128) PRIMARY KEY,
  delta_link      TEXT,
  last_synced_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- R1.6: Distributed lease lock for multi-instance Graph sync coordination
CREATE TABLE IF NOT EXISTS distributed_locks (
  lock_name    VARCHAR(128) PRIMARY KEY,
  owner_id     VARCHAR(128) NOT NULL,
  acquired_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at   TIMESTAMPTZ NOT NULL
);

-- R1.4: Real recorded compliance trend snapshots (replaces hardcoded UI chart arrays)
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

-- R2.2: Versioned migration tracking
CREATE TABLE IF NOT EXISTS schema_migrations (
  version         VARCHAR(64) PRIMARY KEY,
  filename        VARCHAR(255) NOT NULL,
  checksum_sha256 CHAR(64) NOT NULL,
  execution_ms    INT NOT NULL DEFAULT 0,
  applied_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- R2.3: Cold Audit Archive & Retention Run History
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
  prev_hash      CHAR(64),
  entry_hash     CHAR(64),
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

-- R4.2: Durable Idempotency Ledger, Break-Glass Governance & RBAC Sync Provenance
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

ALTER TABLE change_requests ADD COLUMN IF NOT EXISTS break_glass_used BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE change_requests ADD COLUMN IF NOT EXISTS break_glass_ticket VARCHAR(64);
ALTER TABLE rbac_assignments ADD COLUMN IF NOT EXISTS sync_source VARCHAR(32) NOT NULL DEFAULT 'Seeded';
ALTER TABLE rbac_assignments ADD COLUMN IF NOT EXISTS last_synced_at TIMESTAMPTZ;
ALTER TABLE rbac_assignments ADD COLUMN IF NOT EXISTS device_scope JSONB;
