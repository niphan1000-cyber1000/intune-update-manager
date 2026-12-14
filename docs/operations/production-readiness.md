# Intune Update Manager — Production Readiness & Operations Runbook

**Version:** 1.0.0 (Production Release Candidate)  
**Target Environment:** Microsoft Azure (Container Apps, PostgreSQL Flexible Server, Azure Key Vault)  
**Authoritative Upstream:** Microsoft Intune via Microsoft Graph API  

---

## 1. Executive Architecture Overview

```
                      +---------------------------------------+
                      |       Azure Front Door / CDN          |
                      |   (TLS 1.3 Termination, WAF Policies) |
                      +-------------------+-------------------+
                                          |
                                          v
                      +---------------------------------------+
                      |         Azure Container Apps          |
                      |  (Node.js 22 Alpine, Non-Root USER)   |
                      |  - Single-Origin React SPA + Express  |
                      |  - Ephemeral Pods with Rolling Deploy |
                      +---------+-------------------+---------+
                                |                   |
           +--------------------+                   +--------------------+
           | Private DNS VNet Link                                       | HTTPS Outbound
           v                                                             v
+-----------------------------+                             +-----------------------------+
| Azure Database for Postgres |                             | Microsoft Graph REST API    |
| (Flexible Server 16, HA)    |                             | (Throttled, Retried, CB)   |
| - Private Subnet Delegation |                             | - Device Management         |
| - SSL/TLS require_secure    |                             | - Update Ring Policies      |
| - 30-Day Automated Backups  |                             | - Compliance Telemetry      |
+-----------------------------+                             +-----------------------------+
```

---

## 2. Production Pre-Flight Checklist

Before tagging or deploying any image to Azure Container Registry (ACR) or deploying an Azure Container Apps revision, the release pipeline must execute:

```bash
npm run production:gate
```

This enforces the following 8 Quality Gates:

| Gate | Name | Criteria | Failure Action |
|---|---|---|---|
| **1** | Static SAST & Secret Scan | Zero committed private keys, zero `VITE_` private leaks, zero `dangerouslySetInnerHTML`/`eval` | Pipeline aborted immediately |
| **2** | TypeScript Strict Compile | `tsc --noEmit` returns exit code 0 | Pipeline aborted |
| **3** | Automated Regression Suite | 100+ Unit, Integration, and E2E Vitest tests pass with 0 failures | Pipeline aborted |
| **4** | High-Concurrency SLA Benchmark | 300 requests across 20 concurrent connections: p95 < 500ms, 0% error rate | Pipeline aborted |
| **5** | Production Artifact Build | Vite SPA (`dist/index.html`) + esbuild server bundle (`server.mjs`) compiled | Pipeline aborted |
| **6** | Terraform Azure IaC Gate | HCL validation, Private Endpoints, Key Vault RBAC, storage deny ACLs | Pipeline aborted |
| **7** | DR Authenticated Cryptography | AES-256-GCM + scrypt (N=32768) encryption, decryption, and tamper rejection | Pipeline aborted |
| **8** | Container & Runtime Hardening | `USER node`, package managers removed from runtime stage, valid `.env.example` | Pipeline aborted |

---

## 3. Zero-Mock Production Safety Guarantee

In `NODE_ENV=production`, the application strictly enforces:

1. **No In-Memory Fallbacks:**
   - If `DATABASE_URL` is missing, unconfigured, or cannot reach PostgreSQL, the server aborts startup immediately with a non-zero exit code.
   - In-memory mock repositories and synthetic device generators are disabled.
2. **Mandatory Secure Session Secret:**
   - Default or preview session secrets (e.g., `dev-insecure-secret`, `change-me`, `development-secret`) are rejected on startup.
   - `SESSION_SECRET` must contain at least 32 cryptographically random bytes.
3. **Strict HTTPS & Origin Binding:**
   - `APP_URL` must use `https://`.
   - `TRUST_PROXY_HOPS` must be set to match the Azure ingress architecture.
4. **Mandatory Entra ID Credentials:**
   - `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, and `AZURE_CLIENT_SECRET` must be set.

---

## 4. Azure Key Vault & Secrets Matrix

All production secrets are stored in Azure Key Vault and injected into Azure Container Apps via Key Vault secret references (`key_vault_secret_id`):

| Variable Name | Description | Key Vault Secret Name | Rotation Cadence | Generation / Example |
|---|---|---|---|---|
| `DATABASE_URL` | PostgreSQL connection string | `intune-um-database-url` | 90 days | `postgres://user:pass@psql-server.postgres.database.azure.com:5432/intune_um?sslmode=require` |
| `SESSION_SECRET` | Cookie HMAC signing key | `intune-um-session-secret` | 90 days | `openssl rand -hex 32` |
| `BACKUP_ENCRYPTION_KEY` | AES-256-GCM DR backup key | `intune-um-backup-key` | 180 days | `openssl rand -base64 36` |
| `METRICS_SCRAPE_TOKEN` | Bearer token for Prometheus | `intune-um-metrics-token` | 180 days | `openssl rand -hex 24` |
| `ALERT_WEBHOOK_URL` | Enterprise SIEM alert webhook | `intune-um-alert-webhook` | On change | `https://siem.corp.domain/webhook/intune-um` |
| `AZURE_CLIENT_SECRET` | Entra ID App registration secret | `intune-um-azure-client-secret` | 180 days | Microsoft Entra Admin Center |

---

## 5. Health Probes & Zero-Downtime Deployment

Azure Container Apps must be configured with the following probe specifications:

### 5.1 Liveness Probe (`/api/health/live`)
- **Type:** HTTP GET `/api/health/live`
- **Initial Delay:** 10 seconds
- **Period:** 15 seconds
- **Timeout:** 3 seconds
- **Success Criteria:** HTTP 200 `{ "status": "alive" }`

### 5.2 Readiness Probe (`/api/health/ready`)
- **Type:** HTTP GET `/api/health/ready`
- **Initial Delay:** 5 seconds
- **Period:** 10 seconds
- **Timeout:** 5 seconds
- **Failure Threshold:** 3
- **Behavior:**
  - Returns HTTP 200 only when PostgreSQL is healthy, runtime configuration is valid, and session secrets meet production entropy standards.
  - Returns HTTP 503 during startup until migrations finish, during database connectivity degradation, and during graceful shutdown draining.

### 5.3 Graceful Shutdown Draining
When Azure Container Apps issues a `SIGTERM`:
1. Server marks itself as draining (`isServerDraining = true`), causing immediate HTTP 503 on `/api/health/ready` so Azure ingress stops routing new requests.
2. Background sync worker scheduler is stopped (`stopSyncScheduler()`).
3. Active idle keep-alive connections are closed (`server.closeIdleConnections()`).
4. In-flight requests are allowed to complete.
5. Database connection pool is closed cleanly (`await closePool()`).
6. A bounded 10-second timer ensures the process does not hang indefinitely.

---

## 6. Incident Response & Troubleshooting

### 6.1 Microsoft Graph 429 Throttling / Circuit Breaker Active
- **Symptom:** Graph calls fail, circuit breaker enters `OPEN` state, alert webhook dispatched.
- **Verification:** Query `GET /api/system/telemetry` or check Prometheus metric `intune_um_circuit_breaker_tripped_total`.
- **Mitigation:**
  - The system automatically parses RFC 7231 / numeric `Retry-After` headers and pauses requests.
  - Check if sync interval is set too aggressively in `SystemSettings` (minimum recommended: 300 seconds).

### 6.2 Anti-Brute-Force Lockout Triggered
- **Symptom:** Admin elevation or break-glass approval returns HTTP 429 with `ACCOUNT_LOCKED_OUT`.
- **Mitigation:**
  - Account/IP is locked out for 15 minutes after 5 consecutive failures.
  - Review `system_events` for event type `SECURITY_LOCKOUT`.
  - Check SIEM alert log for possible credential stuffing or unauthorized break-glass attempts.

### 6.3 Database Migration / Checksum Mismatch
- **Symptom:** Server startup fails with `[Database Migration Error] Migration checksum mismatch`.
- **Root Cause:** A historical migration file (`server/db/migrations/00*.sql`) was altered after being applied to production.
- **Remediation:** Never modify applied migrations. Revert the file and create a new sequential migration `004_*.sql`.

---

## 7. Compliance, RBAC & Audit Trail

- **Role-Based Access Control:**
  - `Global Update Administrator`: Full control, settings mutation, dual-control approval, cold archive retention.
  - `Intune Policy Operator`: Change request creation, policy editing, sync trigger.
  - `Security Auditor`: Read-only access to policies, rings, and audit logs.
- **Immutable Dual-Control:**
  - Self-approval is rejected (`CANNOT_APPROVE_OWN_CHANGE_REQUEST`).
  - Emergency break-glass approval requires a dedicated passphrase (`DEMO_ADMIN_PASSCODE` in staging, Key Vault secret in prod), justification, and dispatches a high-priority operational alert.
- **Export Sanitization:**
  - All CSV and Excel exports are sanitized against formula injection (`=`, `+`, `-`, `@`, `\t`, `\r`, `|`, `%`).

---

## 8. Terraform Remote State Backend & Secret Governance (R5.3.2)

1. **Bootstrap State Storage (`infra/terraform/bootstrap`):**
   - Stores Terraform state in a dedicated geo-redundant Azure Storage Account (`GRS`) with `https_traffic_only_enabled = true`, `infrastructure_encryption_enabled = true`, `shared_access_key_enabled = false`, and `network_rules { default_action = "Deny" }`.
   - Blob versioning (`versioning_enabled = true`) and 30-day blob/container soft-delete retention (`delete_retention_policy`, `container_delete_retention_policy`) enable point-in-time state recovery without losing lease history.
2. **RBAC & Locking:**
   - Main deployment (`infra/terraform/main.tf`) configures `backend "azurerm"` with `use_azuread_auth = true` and native Azure Blob Lease locking.
   - Access is granted strictly via Entra ID RBAC (`Storage Blob Data Contributor`) to authorized CI/CD OIDC principals and platform engineers; static storage keys are disabled.
3. **Secret & State Hygiene:**
   - `sensitive = true` in Terraform variables/outputs only masks CLI stdout — secrets still exist inside state JSON. Never commit `*.tfstate`, `*.tfstate.*`, `*.tfplan`, `*.tfvars`, or `backend.hcl` (enforced by `.gitignore` and `scripts/security-scan.sh`).
   - Initialize remote state via `terraform init -backend-config=backend.hcl` (seeded from `infra/terraform/backend.hcl.example`) and rotate any Key Vault secret externally if state access is ever broadened.

---

## 9. Private Azure Container Registry & VNet Build/Push/Pull Path (R5.3.3)

1. **Zero Public Ingress on ACR:**
   - `azurerm_container_registry.acr` uses `sku = "Premium"` with `public_network_access_enabled = false`, `admin_enabled = false`, `anonymous_pull_enabled = false`, `data_endpoint_enabled = true`, and `network_rule_bypass_option = "AzureServices"`.
   - Runtime pulls from `ca-intune-um-*` and `caj-intune-um-migrate-*` occur inside `snet-container-apps` over `pe-acr-intune-um-*` (`snet-private-endpoints`) and `privatelink.azurecr.io` using User-Assigned Managed Identity (`AcrPull`).
2. **CI/CD Build & Push Path (`deploy-azure`):**
   - Image builds and pushes execute on a VNet-connected runner inside `snet-ci-runner` (configured via GitHub Actions `vars.AZURE_PRIVATE_RUNNER`, defaulting to `self-hosted`).
   - Before `az acr login` and `docker push`, `.github/workflows/azure-deploy.yml` explicitly verifies `publicNetworkAccess == "Disabled"` and checks that `${ACR_NAME}.azurecr.io` resolves to an RFC 1918 Private Endpoint IP rather than a public endpoint.

---

## 10. Durable Deployment Recovery, Lease Renewal & Network Hardening (R5.3.4)

1. **Three-Phase Change Request State Machine (`006_r5_deployment_recovery.sql`):**
   - Policy deployments transition atomically via conditional PostgreSQL updates: `Approved | Deployment Failed -> Deploying -> Graph Applied -> Deployed` (and symmetrically `Deployed | Rollback Failed -> Rolling Back -> Rollback Applied -> Rolled Back`).
   - If Microsoft Graph mutation succeeds but the subsequent PostgreSQL commit fails, the server persists checkpoint `Graph Applied` (returning HTTP `503 DEPLOYMENT_DB_COMMIT_FAILED_RECOVERY_REQUIRED`) instead of losing state or repeating non-idempotent Graph `POST` mutations.
   - Operators and startup reconciliation (`reconcileStuckChangeRequests()` via `POST /api/change-requests/:id/reconcile` or `POST /api/change-requests/reconcile`) inspect checkpoints read-only against live Microsoft Graph and complete local database state cleanly.
2. **Renewable Distributed Lock Leases (`withDistributedLockLease`):**
   - Approval, break-glass override, deploy, and rollback operations acquire `180s` PostgreSQL distributed locks renewed automatically every `45s`, preventing lock expiration during slow Graph retry backoffs.
3. **Outbound Webhook Validation & Pinned Transport:**
   - Outbound operational alert webhooks validate DNS records against private, loopback, CGNAT, and link-local ranges prior to connection, connect exclusively to validated public IP addresses with TLS SNI pinning, and reject HTTP `3xx` redirects without following (`Blocked (Redirect)`).
4. **Graph Sync & Telemetry Integrity:**
   - Truncated Graph delta/full syncs preserve cached device inventory (`Partial` status without advancing `@odata.deltaLink`), validate pagination URLs explicitly, separate Intune device compliance from Windows Update telemetry, and verify x64/arm64 Windows 11 hardware eligibility accurately.

---

## 11. Shared Anti-Brute-Force & Rate-Limit Counters Across Replicas (R5.3.5)

1. **PostgreSQL-Backed Lockout Table (`007_r5_shared_bruteforce.sql`):**
   - `auth_lockouts` stores per-identity/IP authentication failure counters (`failures`, `first_failure_at`, `last_failure_at`, `locked_until`) using database `NOW()` timestamps and atomic `INSERT ... ON CONFLICT (lockout_key) DO UPDATE` upserts.
   - Because all Azure Container Apps replicas share the same PostgreSQL row state, an attacker spreading failed passcode or break-glass attempts across multiple replicas still trips the exact 5-attempt / 15-minute lockout and triggers a single deduplicated SIEM operational alert.
2. **Distributed Auth & API Rate-Limit Buckets (`PostgresRateLimitStore`):**
   - `express-rate-limit` instances on `/api/auth` (`auth:` prefix) and `/api` (`api:` prefix) share atomic hit counters and sliding `reset_at` windows via `rate_limit_buckets`, eliminating per-replica bypasses without introducing a separate Redis dependency.
3. **Automatic Retention Hygiene (`server/db/maintenance.ts`):**
   - `runDataRetentionMaintenance()` prunes expired `auth_lockouts` rows (`locked_until <= NOW()` or stale unlocked windows) and expired `rate_limit_buckets` rows (`reset_at <= NOW()`) atomically alongside session and OIDC state cleanup.

---

## 12. Security Audit Remediation, Graph Beta Isolation & Staging Prerequisites

1. **Identity Governance & RBAC Hardening (`server/services/entraAuth.ts`, `server/routes/api.ts`):**
   - `syncEntraDirectoryRolesFromGraph()` queries `/groups/{id}/transitiveMembers/microsoft.graph.user` so nested security groups resolve accurately.
   - When both `ENTRA_ADMIN_GROUP_ID` and `ENTRA_OPERATOR_GROUP_ID` are fetched cleanly without pagination truncation, accounts previously synced via Entra (`Entra Graph Sync` / `Entra OIDC`) that are removed from both groups are demoted to `Compliance Auditor` and all active sessions are revoked immediately.
   - Setting `ENTRA_ALLOWED_GROUP_ID` restricts Entra OIDC sign-in exclusively to authorized security group members (or users with explicit App Role assignments), avoiding tenant-wide login exposure.
   - `AZURE_TENANT_ID` is standardized as a Tenant GUID everywhere so OIDC `tid` verification and Graph token acquisition never disagree.
   - `GET /api/admin/rbac` enforces `requireRole(['Global Update Administrator'])`.
2. **Mandatory PostgreSQL TLS (`server/config/envValidation.ts`, `server/db/pool.ts`):**
   - `DATABASE_SSL_ALLOW_INSECURE_LOCAL=true`, `DATABASE_SSL_REJECT_UNAUTHORIZED=false`, and insecure `sslmode` values (`disable`, `allow`, `prefer`) are strictly rejected in production (`NODE_ENV=production`).
   - `pg.Pool` enforces `rejectUnauthorized: true` (and optional `DATABASE_SSL_CA` / `DATABASE_SSL_CA_PATH` certificate pinning) in production and whenever `sslmode=require|verify-ca|verify-full` or `DATABASE_SSL=true`.
3. **Graph v1.0 vs. Beta Isolation & WUfB Contract Integrity (`graphClient.ts`, `graphDeployer.ts`, ADR-0006, ADR-0007):**
   - Core Intune/Entra calls stay on `/v1.0`; WUfB Deployment Service endpoints route strictly through `/beta` and require explicit `ENABLE_WUFB_DS_BETA=true` opt-in in production.
   - **Enterprise Architecture vs. Microsoft Supportability Risk Register:** Even with an enterprise application architecture and verified contract tests, Microsoft Graph `/beta` endpoints are not covered by Microsoft's production SLA/contract-stability guarantee. `ENABLE_WUFB_DS_BETA` defaults to `false` in production until formal risk approval is granted or Microsoft promotes `/admin/windows/updates/*` to `/v1.0`.
   - **WUfB Targeting & Verification Integrity (ADR-0007):** Audience targeting strictly extracts Entra Device Object IDs (`id`), rejects missing `id` without falling back to registration `deviceId`, verifies catalog `@odata.type` + exact version/KB match + `deployableUntilDateTime` + direct catalog `GET`, and performs full read-back verification across deployment content, `audience/members`, and `audience/exclusions` with compensating `DELETE` on failure.
4. **Private Key Scanner Fix (`scripts/security-scan.sh`):**
   - Uses `grep -rnE -- "-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----"` without suppressing stderr so GNU `grep` option parsing cannot mask leaked key material.
5. **Production Ingress & Edge Policy (`infra/terraform/variables.tf`, `main.tf`):**
   - `internal_only_ingress` defaults to `true`, and `azurerm_container_app.app` enforces a Terraform `precondition` rejecting `internal_only_ingress = false` in `production` unless `waf_edge_protected = true` (Azure Front Door / App Gateway WAF verified).
   - Separate `staging.tfvars.example` and `production.tfvars.example` prevent staging exposure overrides from leaking into production.
6. **Pre-Go-Live Staging Verification & Self-Hosted Runner Prerequisites:**
   - **Self-Hosted VNet CI Runner:** Before running `.github/workflows/azure-deploy.yml`, register a hardened VNet-integrated Linux runner in `snet-ci-runner` (patched OS, Docker Engine, Azure CLI, OIDC federated credentials only, no static PATs/SP secrets).
   - **Live Staging Drills Required Before Customer Tenant Sign-Off:** Run `terraform plan` + `terraform apply` in Staging, verify Private DNS resolution (`privatelink.azurecr.io`, `privatelink.postgres.database.azure.com`, `privatelink.vaultcore.azure.net`), verify `caj-intune-um-migrate-*` execution, verify live Entra/Graph integration (including WUfB audience read-back if `ENABLE_WUFB_DS_BETA=true`), and execute an end-to-end PostgreSQL backup + `scripts/dr-restore.sh` + `npm run dr:verify` + Container App revision rollback drill.
