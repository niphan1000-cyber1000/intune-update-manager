# Disaster Recovery & Business Continuity Runbook (Azure Architecture)

## 1. Recovery Objectives
- **RPO (Recovery Point Objective):** 15 minutes (Azure Database for PostgreSQL Flexible Server automated backups + Point-in-Time Restore + geo-redundant backup replication; Microsoft Intune tenant state remains authoritative upstream in Microsoft Graph).
- **RTO (Recovery Time Objective):** 30 minutes / 1800 seconds (Azure Container Apps revision deployment + Azure PostgreSQL PITR or encrypted logical restore + automated `dr-verify.sh` validation).

## 2. Automated Backups, Encryption & Retention
- **Managed Database:** Terraform provisions Azure PostgreSQL Flexible Server 16 inside a dedicated VNet delegated subnet (`snet-postgres`, `public_network_access_enabled = false`, `privatelink.postgres.database.azure.com`) with `require_secure_transport = ON`, Zone-Redundant HA in production, 30-day backup retention, and `geo_redundant_backup_enabled = true`.
- **Encrypted Offsite Backups (R2.4 / R4.1):** Run `./scripts/dr-backup.sh` with `DATABASE_URL` and `BACKUP_ENCRYPTION_KEY` exported. The script creates an ephemeral custom-format `pg_dump`, encrypts it using authenticated **AES-256-GCM + scrypt (N=32768)** with header AAD binding (`IUMDRGCM`) via `scripts/dr-crypto.mjs` into `.dump.enc`, shreds the temporary plaintext dump, generates `.sha256` and `.manifest.json` artifacts, and uploads them to the private `dr-backups` container in Azure Blob Storage via Private Endpoint when `AZURE_STORAGE_ACCOUNT` is set.
- **Transactional Audit & Cold Archiving (R2.1 / R2.3):** Every state mutation and its audit record commit atomically inside a PostgreSQL transaction. Execute `npm run db:maintenance` daily (or invoke `POST /api/admin/retention/run` as `Global Update Administrator`) to:
  - Move aged `audit_logs` (`> AUDIT_LOG_RETENTION_DAYS`, default 365d) atomically into `audit_logs_archive`.
  - Export aged `audit_logs_archive` (`> AUDIT_ARCHIVE_DAYS`, default 2555d / 7 years) into gzipped AES-256-GCM encrypted JSONL archives in `ARCHIVE_DIR` before purging.
  - Purge expired `user_sessions`, `oidc_auth_states`, `distributed_locks`, and aged `system_events`.

## 3. Restore & Automated DR Verification Drill (R2.5)
1. Provision or select an isolated recovery target (`DR_TARGET_DATABASE_URL`) or Azure PostgreSQL Flexible Server PITR clone.
2. Execute the end-to-end DR verification drill (decrypts `.dump.enc`, validates `.sha256`, restores via `pg_restore --single-transaction`, applies/validates versioned migrations, checks critical tables, and enforces RPO <= 15m and RTO <= 1800s):
   ```bash
   DR_TARGET_DATABASE_URL="postgres://..." \
   BACKUP_ENCRYPTION_KEY="..." \
   ./scripts/dr-verify.sh ./backups/intune_um_<TIMESTAMP>.dump.enc
   ```
3. To run standalone verification against an already-restored database:
   ```bash
   DATABASE_URL="postgres://..." npm run dr:verify
   DATABASE_URL="postgres://..." npm run db:migrate:status
   ```
4. Validate `/api/health/ready` returns HTTP `200` with `databaseHealthy: true`.
5. Trigger a full Microsoft Graph reconciliation sync (`POST /api/sync/trigger` as `Global Update Administrator` or `Intune Policy Operator`) to resynchronize latest endpoint telemetry from Microsoft Intune.

## 4. Credential & Secret Compromise Rotation
1. **Session Key Compromise:** Rotate `SESSION_SECRET` (>= 32 random bytes) in Azure Key Vault / Container App secrets and restart; all existing HMAC cookies are invalidated immediately.
2. **Entra ID Client Secret Rotation:** Create a new secret in Microsoft Entra App Registration, update `AZURE_CLIENT_SECRET` in Azure Key Vault, restart Container App revisions, then delete the old secret in Entra ID.
3. **Database or Backup Key Compromise:** Rotate PostgreSQL user credentials in Azure PostgreSQL Flexible Server / Key Vault, rotate `BACKUP_ENCRYPTION_KEY`, inspect `audit_logs` + `audit_logs_archive` + `policy_deployment_history`, and revoke active rows in `user_sessions` (`UPDATE user_sessions SET revoked_at = NOW()`).

## 5. Circuit Breaker & Upstream Graph Outage Recovery
- If Microsoft Graph returns repeated HTTP `429` or `5xx` errors, the server circuit breaker automatically opens (`OPEN`) for 30 seconds while distributed sync locks (`distributed_locks`) prevent duplicate concurrent jobs across Azure Container App replicas.
- Monitor `GET /api/system/telemetry`, `GET /api/admin/data-governance`, and `/api/metrics` (`intune_um_http_requests_total`, `intune_um_rbac_denials_total`).
