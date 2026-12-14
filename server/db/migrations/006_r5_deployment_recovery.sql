-- R5.3.4: Durable Deployment State Machine & Reconciliation
-- Widens change_requests.status and adds checkpoint columns so Graph API execution and PostgreSQL commits never diverge.

ALTER TABLE change_requests
  ALTER COLUMN status TYPE VARCHAR(64);

ALTER TABLE change_requests ADD COLUMN IF NOT EXISTS graph_policy_id VARCHAR(128);
ALTER TABLE change_requests ADD COLUMN IF NOT EXISTS deployment_attempts INT NOT NULL DEFAULT 0;
ALTER TABLE change_requests ADD COLUMN IF NOT EXISTS deployment_started_at TIMESTAMPTZ;
ALTER TABLE change_requests ADD COLUMN IF NOT EXISTS graph_applied_at TIMESTAMPTZ;
ALTER TABLE change_requests ADD COLUMN IF NOT EXISTS last_deployment_error TEXT;
ALTER TABLE change_requests ADD COLUMN IF NOT EXISTS recovery_notes TEXT;

CREATE INDEX IF NOT EXISTS idx_change_requests_recovery
  ON change_requests (status, deployment_started_at)
  WHERE status IN ('Deploying', 'Graph Applied', 'Deployment Failed', 'Rolling Back', 'Rollback Applied', 'Rollback Failed');
