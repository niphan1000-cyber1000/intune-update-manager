-- Per-user limit on visible devices (Intune device categories and/or deployment groups).
-- NULL means no limit. Entra role syncs never write this column.
ALTER TABLE rbac_assignments ADD COLUMN IF NOT EXISTS device_scope JSONB;
