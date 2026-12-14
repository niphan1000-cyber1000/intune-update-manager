# Architecture Blueprint — Intune Update Manager

## 1. Executive Summary
Intune Update Manager is a single-tenant enterprise control plane for IT Administrators to monitor Windows 10/11 update compliance, diagnose Windows Update Agent errors, orchestrate Windows Update for Business (WUfB) deployment rings, enforce change-approval governance, and export audit-ready compliance reports.

## 2. System Context & Trust Boundaries

```text
+-----------------------------------------------------------------------+
|  Browser Client (React 19 + TypeScript + Tailwind CSS)                |
|  - Zero Microsoft client secrets or Graph tokens in browser memory    |
|  - Sends Authorization: Bearer / HttpOnly Session + X-Requested-With  |
+-----------------------------------+-----------------------------------+
                                    | HTTPS (TLS 1.2+)
                                    v
+-----------------------------------------------------------------------+
|  Express API Server (Node.js + TypeScript)                            |
|  - Helmet Security Headers, Rate Limiting, Correlation ID             |
|  - Entra ID OIDC + PKCE Auth / Single-Tenant Verification             |
|  - RBAC Enforcement + Separation of Duties (Approval Governance)      |
|  - Zod Schema Input Validation + Idempotency Keys                     |
+----------+------------------------+------------------------+----------+
           |                        |                        |
           v                        v                        v
+------------------+   +-------------------------+   +------------------+
| PostgreSQL       |   | Graph Sync Worker       |   | Immutable Audit  |
| System of Record |   | (Pagination, 429 Retry, |   | Trail & Events   |
| (pg Pool + SQL)  |   |  Circuit Breaker)       |   | (Append-only)    |
+------------------+   +------------+------------+   +------------------+
                                    |
                                    v
+-----------------------------------------------------------------------+
|  Microsoft Entra ID & Microsoft Graph API                             |
|  - Plane 1: Intune Device Management (/deviceManagement/*)            |
|  - Plane 2: WUfB Deployment Service (/admin/windows/updates/*)        |
+-----------------------------------------------------------------------+
```

## 3. Core Architectural Principles
1. **Honest Telemetry & Data Source Separation**: Live Graph mode (`microsoft-graph-live`) is never reported until Entra credentials are configured, tokens are acquired, and a live Graph probe succeeds. Connection states are tracked independently (`configured`, `authenticated`, `connected`, `syncing`, `healthy`).
2. **API Plane Separation**: Intune Update Rings (`deviceConfigurations`) and WUfB Deployment Service policies (`/admin/windows/updates/deployments`) are modeled separately with automatic conflict detection when Feature Deferral > 0 overlaps with a Feature Update policy.
3. **PostgreSQL as System of Record**: Devices, policies, policy versions, change requests, approval records, sync jobs, and append-only audit logs are persisted via parameterized PostgreSQL queries (`DATABASE_URL`), with an explicit non-production preview fallback when running without a database.
4. **Governance & Separation of Duties**: Production policy modifications flow through `Create Change Request -> Impact Analysis -> Independent Approval -> Idempotent Deployment -> Monitoring -> Configuration Rollback`.

## 4. Target Azure Enterprise Hosting Topology
- **Identity**: Microsoft Entra ID (Single-Tenant OIDC + PKCE + Tenant GUID Verification + `ENTRA_ALLOWED_GROUP_ID` Allowlist + Conditional Access + MFA)
- **Compute (Provisioned in Terraform)**: Azure Container Apps (`ca-intune-um-*`, min 2 replicas) + Azure Container Apps Job (`caj-intune-um-migrate-*`) for serialized pre-release DDL migrations
- **Database (Provisioned in Terraform)**: Azure Database for PostgreSQL Flexible Server (Private VNet Subnet + Private DNS, mandatory verified TLS, PITR backups, AES-256-GCM DR exports)
- **Container Registry & Secrets (Provisioned in Terraform)**: Private Azure Container Registry (`sku = "Premium"`, Private Endpoint, Managed Identity `AcrPull`) + Azure Key Vault (Private Endpoint + RBAC) + Private DR Storage Account
- **Network Edge & Observability (Target Production Cutover / Deferred Phase)**:
  - **Azure Front Door Premium WAF + Internal Container Apps Ingress (`internal_only_ingress = true`)**: Planned for external edge termination prior to internet-facing production exposure. Until Front Door WAF is provisioned, `internal_only_ingress` defaults to `false` (external Container Apps ingress with app-level Helmet, rate limiting, CSRF, and OIDC protections — **accepted staging/pipeline-validation risk; must be switched to `internal_only_ingress = true` behind WAF before production go-live**).
  - **Self-Hosted CI/CD Runner (`snet-ci-runner`)**: Subnets are provisioned in Terraform; VNet-integrated runner VM/VMSS registration and Docker push connectivity are an external operational prerequisite.
  - **Azure Monitor / Log Analytics**: Log Analytics workspace & diagnostic alerts are provisioned; full Application Insights APM dashboards remain a post-pipeline observability enhancement.

