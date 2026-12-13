-- Intune Update Manager — R4.0 Data Integrity & Hardware Readiness Schema Migration
-- Eliminates misleading defaults on missing Graph telemetry and adds tri-state security/eligibility fields.

ALTER TABLE managed_devices
  ALTER COLUMN last_check_in DROP NOT NULL,
  ALTER COLUMN days_since_check_in DROP NOT NULL,
  ALTER COLUMN days_since_check_in DROP DEFAULT,
  ALTER COLUMN bitlocker_encrypted DROP NOT NULL,
  ALTER COLUMN bitlocker_encrypted DROP DEFAULT,
  ALTER COLUMN windows11_eligible DROP NOT NULL,
  ALTER COLUMN windows11_eligible DROP DEFAULT,
  ALTER COLUMN deployment_group SET DEFAULT 'Unassigned';

ALTER TABLE managed_devices
  ADD COLUMN IF NOT EXISTS bitlocker_status VARCHAR(24) NOT NULL DEFAULT 'Unknown',
  ADD COLUMN IF NOT EXISTS win11_eligibility_status VARCHAR(32) NOT NULL DEFAULT 'Unknown',
  ADD COLUMN IF NOT EXISTS hardware_readiness_json JSONB;

-- Backfill tri-state labels for previously persisted rows
UPDATE managed_devices
SET bitlocker_status = CASE
  WHEN bitlocker_encrypted IS TRUE THEN 'Encrypted'
  WHEN bitlocker_encrypted IS FALSE THEN 'Not Encrypted'
  ELSE 'Unknown'
END
WHERE bitlocker_status = 'Unknown' AND bitlocker_encrypted IS NOT NULL;

UPDATE managed_devices
SET win11_eligibility_status = CASE
  WHEN windows_edition LIKE 'Windows 11%' THEN 'Already Windows 11'
  WHEN windows11_eligible IS TRUE THEN 'Eligible'
  WHEN windows11_eligible IS FALSE THEN 'Not Eligible'
  ELSE 'Unknown'
END
WHERE win11_eligibility_status = 'Unknown';
