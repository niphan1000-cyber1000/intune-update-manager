-- Intune Update Manager — PostgreSQL Relational Schema (Phase 2/3 Production Persistence)
-- Designed for parameterized queries via node-postgres / Drizzle / Prisma

CREATE TABLE IF NOT EXISTS deployment_groups (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entra_group_id    UUID NOT NULL UNIQUE,
  name              VARCHAR(160) NOT NULL,
  tier              VARCHAR(40) NOT NULL CHECK (tier IN ('Pilot', 'Production', 'Critical Systems')),
  description       TEXT NOT NULL,
  maintenance_window VARCHAR(120) NOT NULL,
  owner_email       VARCHAR(255) NOT NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS update_rings (
  id                              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  intune_policy_id                VARCHAR(128),
  name                            VARCHAR(160) NOT NULL,
  description                     TEXT NOT NULL DEFAULT '',
  api_plane                       VARCHAR(64) NOT NULL,
  deployment_group_id             UUID REFERENCES deployment_groups(id) ON DELETE SET NULL,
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
  updated_at                      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS managed_devices (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  intune_device_id      VARCHAR(128) NOT NULL UNIQUE,
  azure_ad_device_id    VARCHAR(128) NOT NULL,
  device_name           VARCHAR(128) NOT NULL,
  assigned_user         VARCHAR(160) NOT NULL,
  user_principal_name   VARCHAR(255) NOT NULL,
  department            VARCHAR(120) NOT NULL,
  windows_edition       VARCHAR(80) NOT NULL,
  windows_version       VARCHAR(32) NOT NULL,
  os_build              VARCHAR(40) NOT NULL,
  target_version        VARCHAR(32) NOT NULL,
  last_check_in         TIMESTAMPTZ NOT NULL,
  update_status         VARCHAR(40) NOT NULL,
  compliance_status     VARCHAR(32) NOT NULL,
  security_state        VARCHAR(40) NOT NULL,
  deployment_group_id   UUID REFERENCES deployment_groups(id) ON DELETE SET NULL,
  pending_updates_count INT NOT NULL DEFAULT 0,
  last_error_code       VARCHAR(32),
  last_error_message    TEXT,
  bitlocker_encrypted   BOOLEAN NOT NULL DEFAULT TRUE,
  windows11_eligible    BOOLEAN NOT NULL DEFAULT TRUE,
  synced_from_graph_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS device_update_history (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  device_id       UUID NOT NULL REFERENCES managed_devices(id) ON DELETE CASCADE,
  kb_number       VARCHAR(32) NOT NULL,
  title           VARCHAR(255) NOT NULL,
  category        VARCHAR(64) NOT NULL,
  installed_at    TIMESTAMPTZ NOT NULL,
  result          VARCHAR(32) NOT NULL,
  error_code      VARCHAR(32)
);

CREATE TABLE IF NOT EXISTS feature_update_policies (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  graph_deployment_id VARCHAR(128),
  name                VARCHAR(160) NOT NULL,
  description         TEXT NOT NULL DEFAULT '',
  api_plane           VARCHAR(64) NOT NULL,
  target_version      VARCHAR(64) NOT NULL,
  rollout_mode        VARCHAR(40) NOT NULL,
  offer_start_date    DATE NOT NULL,
  deployment_group_id UUID REFERENCES deployment_groups(id) ON DELETE SET NULL,
  status              VARCHAR(24) NOT NULL DEFAULT 'Active',
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS quality_update_policies (
  id                        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  graph_policy_id           VARCHAR(128),
  name                      VARCHAR(160) NOT NULL,
  description               TEXT NOT NULL DEFAULT '',
  api_plane                 VARCHAR(64) NOT NULL,
  release_id                VARCHAR(64) NOT NULL,
  kb_article                VARCHAR(32) NOT NULL,
  expedite_enabled          BOOLEAN NOT NULL DEFAULT FALSE,
  days_until_forced_reboot  INT NOT NULL DEFAULT 2,
  deployment_group_id       UUID REFERENCES deployment_groups(id) ON DELETE SET NULL,
  status                    VARCHAR(24) NOT NULL DEFAULT 'Active',
  updated_at                TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS driver_update_policies (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  graph_policy_id       VARCHAR(128),
  name                  VARCHAR(160) NOT NULL,
  description           TEXT NOT NULL DEFAULT '',
  api_plane             VARCHAR(64) NOT NULL,
  approval_method       VARCHAR(32) NOT NULL CHECK (approval_method IN ('Automatic', 'Manual Review')),
  deferral_days         INT NOT NULL DEFAULT 7,
  deployment_group_id   UUID REFERENCES deployment_groups(id) ON DELETE SET NULL,
  status                VARCHAR(24) NOT NULL DEFAULT 'Active',
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS rbac_assignments (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entra_object_id  UUID NOT NULL UNIQUE,
  display_name     VARCHAR(160) NOT NULL,
  email            VARCHAR(255) NOT NULL UNIQUE,
  role             VARCHAR(64) NOT NULL CHECK (role IN ('Global Update Administrator', 'Intune Policy Operator', 'Compliance Auditor')),
  department       VARCHAR(120) NOT NULL,
  mfa_enabled      BOOLEAN NOT NULL DEFAULT TRUE,
  last_sign_in     TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  occurred_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  actor_name   VARCHAR(160) NOT NULL,
  actor_email  VARCHAR(255) NOT NULL,
  actor_role   VARCHAR(64) NOT NULL,
  action       VARCHAR(160) NOT NULL,
  target_type  VARCHAR(64) NOT NULL,
  target_name  VARCHAR(200) NOT NULL,
  result       VARCHAR(48) NOT NULL,
  details      TEXT NOT NULL,
  source_ip    INET,
  data_source  VARCHAR(32) NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_devices_compliance ON managed_devices (compliance_status, update_status);
CREATE INDEX IF NOT EXISTS idx_devices_group ON managed_devices (deployment_group_id);
CREATE INDEX IF NOT EXISTS idx_audit_logs_occurred_at ON audit_logs (occurred_at DESC);
