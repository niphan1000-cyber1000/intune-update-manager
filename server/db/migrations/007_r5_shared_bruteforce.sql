-- R5.3.5: Shared Brute-Force Lockout & Auth Rate-Limit State Across Replicas
-- Moves anti-brute-force attempt counters & auth rate-limit buckets into PostgreSQL
-- so multiple Azure Container Apps replicas enforce identical lockout thresholds.

CREATE TABLE IF NOT EXISTS auth_lockouts (
  lockout_key      VARCHAR(255) PRIMARY KEY,
  failures         INT NOT NULL DEFAULT 0,
  first_failure_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_failure_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  locked_until     TIMESTAMPTZ,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_auth_lockouts_expires
  ON auth_lockouts (locked_until, last_failure_at);

CREATE TABLE IF NOT EXISTS rate_limit_buckets (
  bucket_key   VARCHAR(255) PRIMARY KEY,
  hits         INT NOT NULL DEFAULT 0,
  reset_at     TIMESTAMPTZ NOT NULL,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_rate_limit_buckets_reset
  ON rate_limit_buckets (reset_at);
