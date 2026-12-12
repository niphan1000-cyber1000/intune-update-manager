# Disaster Recovery & Business Continuity Runbook

## 1. Recovery Objectives
- **RPO (Recovery Point Objective):** 15 minutes (Cloud SQL Point-in-Time Recovery + WAL archiving; Microsoft Intune tenant state remains authoritative upstream in Microsoft Graph).
- **RTO (Recovery Time Objective):** 30 minutes (automated Cloud Run container deployment + Terraform infrastructure + database restore).

## 2. Automated Backups & Retention
- **Managed Database:** Terraform enables automated daily PostgreSQL backups (`02:00 UTC`), 30-day transaction log retention (`point_in_time_recovery_enabled = true`), and deletion protection.
- **On-Demand Logical Backups:** Run `./scripts/dr-backup.sh` with `DATABASE_URL` exported to produce a custom-format archive and `.sha256` integrity digest.
- **Data Retention Maintenance:** Execute `npm run db:maintenance` daily via scheduled job to purge expired `user_sessions`, expired `oidc_auth_states`, and aged `system_events` / `audit_logs` per `AUDIT_LOG_RETENTION_DAYS` and `SYSTEM_EVENT_RETENTION_DAYS`.

## 3. Restore Procedure
1. Provision or select target PostgreSQL instance (`DATABASE_URL`).
2. Verify checksum and restore snapshot:
   ```bash
   ./scripts/dr-restore.sh ./backups/intune_um_<TIMESTAMP>.dump
   ```
3. Validate `/api/health/ready` returns HTTP `200` with `databaseHealthy: true`.
4. Trigger a full Microsoft Graph reconciliation sync (`POST /api/sync/trigger` as `Global Update Administrator` or `Intune Policy Operator`) to resynchronize latest endpoint telemetry from Microsoft Intune.

## 4. Credential & Secret Compromise Rotation
1. **Session Key Compromise:** Rotate `SESSION_SECRET` (>= 32 random bytes) in Secret Manager and redeploy; all existing HMAC cookies are invalidated immediately.
2. **Entra ID Client Secret Rotation:** Create a new secret in Microsoft Entra App Registration, update `AZURE_CLIENT_SECRET` in Secret Manager, restart instances, then delete the old secret in Entra ID.
3. **Database Compromise:** Rotate PostgreSQL user credentials in Cloud SQL / Secret Manager, audit `audit_logs` and `policy_deployment_history`, and revoke active rows in `user_sessions` (`UPDATE user_sessions SET revoked_at = NOW()`).

## 5. Circuit Breaker & Upstream Graph Outage Recovery
- If Microsoft Graph returns repeated HTTP `429` or `5xx` errors, the server circuit breaker automatically opens (`OPEN`) for 30 seconds to prevent cascading failures while serving last-known PostgreSQL inventory read-only.
- Monitor `GET /api/system/telemetry` (`Global Update Administrator` / `Intune Policy Operator`) and `/api/metrics` (`intune_um_http_requests_total`, `intune_um_rbac_denials_total`).
