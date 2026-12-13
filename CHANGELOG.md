# Changelog

## [0.3.0] - 2026-12-12 — Production Remediation (R0 – R3)
### R0 — Production Safety
- Migrated IaC from GCP to Azure Container Apps + Azure PostgreSQL Flexible Server + Key Vault (`infra/terraform/main.tf`).
- Disabled mock data fallbacks and demo authentication in production (`NODE_ENV=production`) and live Graph mode (`INTUNE_DATA_SOURCE=graph`).
- Enforced startup configuration validation, mandatory PostgreSQL migrations in production, Separation of Duties without bypass, and `Idempotency-Key` protection on deployments/rollbacks.

### R1 — Graph Correctness
- Resolved real Entra ID group assignments and transitive device memberships (`syncWorker.ts`), Entra Group ID conflict detection, delta `@odata.deltaLink` + `@removed` + HTTP 410 recovery, distributed sync locking (`distributed_locks`), real compliance trend snapshots, Graph write read-back verification, and HTTP 501 gate on unimplemented live Driver Update mutations.

### R2 — Data Governance
- Wrapped policy/CR/settings/RBAC writes and `audit_logs` inserts inside atomic PostgreSQL transactions (`repository.withAuditTransaction`) with automatic rollback on audit failure.
- Added ordered SQL migrations (`server/db/migrations/001..003`), SHA-256 checksum validation, advisory lock, and `--status` CLI (`server/db/migrate.ts`).
- Replaced raw audit deletion with atomic cold-archiving (`audit_logs_archive`, encrypted `.jsonl.gz.enc` export, `retention_runs`) and admin governance endpoints.
- Upgraded `scripts/dr-backup.sh` and `dr-restore.sh` to AES-256-CBC PBKDF2 encryption + Azure Blob Storage and added `scripts/dr-verify.sh` / `server/db/drVerify.ts` RPO/RTO verification.

### R3 — Release Engineering
- Added Terraform Quality Gate (`scripts/terraform-gate.sh`), static security/SAST scanner (`scripts/security-scan.sh`), full-stack E2E tests (`tests/e2e/governance.e2e.test.ts`), k6 + Node concurrent load benchmarks (`scripts/load-benchmark.ts`), Azure Monitor alerts (`infra/terraform/monitoring.tf`, `infra/monitoring/prometheus-alerts.yml`), and OIDC Azure Container Apps deployment workflow (`.github/workflows/azure-deploy.yml`).

## [0.2.0] - 2026-12-10 — Enterprise Security & Governance Hardening
### Security (P0)
- **Closed Demo Login Privilege Escalation**: Disabled demo auth in production/Graph mode; restricted `/api/auth/demo-login` to least-privilege `Compliance Auditor` and added `scrypt`-verified Sandbox Admin claim/elevation flow.
- **Entra ID OIDC + PKCE**: Added `server/services/entraAuth.ts` supporting Authorization Code + PKCE (`S256`) and JWKS `id_token` verification via `jose`.
- **Trusted Proxy IP & API Hardening**: Replaced raw `X-Forwarded-For` parsing with `req.ip` via `TRUST_PROXY_HOPS`, added `helmet`, `express-rate-limit`, `X-Correlation-Id`, centralized Zod validation, CSRF origin checks, and sanitized error handling.
- **Persistent Session & Audit Foundations**: Expanded `server/db/schema.sql` and added `pg` connection pool + repository (`server/db/pool.ts`, `server/db/repository.ts`).

### Enterprise Operations (P1)
- **Resilient Microsoft Graph Client**: Implemented pagination (`@odata.nextLink`), token caching, `429 Retry-After` exponential backoff, timeouts, and circuit breaker (`server/services/graphClient.ts`).
- **Device Sync Worker**: Added `server/services/syncWorker.ts` tracking sync jobs, freshness timestamps, and honest connection states (`configured`, `authenticated`, `connected`, `syncing`, `healthy`).
- **Policy Change Approval Governance**: Added Change Requests, Impact Analysis, Separation of Duties approvals, `Idempotency-Key` deployments, policy versioning, and configuration rollback.
- **Phase 0 Docs & Quality Gates**: Added `/docs/` architecture/ADR/PRD/security specs, Vitest unit & integration tests, and `.github/workflows/ci.yml`.

## [0.1.0] - 2026-12-10 — Initial Phase 1 Console
- Initial full-stack Intune Update Manager UI, REST API, mock dataset, and CSV/XLSX exports.
