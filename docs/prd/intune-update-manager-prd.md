# Product Requirements & Acceptance Criteria — Intune Update Manager

## 1. Product Vision
Provide IT Administrators a unified control plane to monitor Windows 10/11 patch compliance, diagnose update failures, govern deployment rings, enforce change approvals, and export audit-ready reports.

## 2. Functional Requirements & Acceptance Criteria

### FR-1: Authentication & RBAC
- **AC-1.1**: In production (`NODE_ENV=production`), unauthenticated requests to `/api/*` (except `/api/health`, `/api/auth/entra/*`) return `401`, and demo auth endpoints return `403`.
- **AC-1.2**: Entra ID OIDC callback verifies PKCE, `state`, `nonce`, `tid`, `iss`, and `aud` before creating a session.
- **AC-1.3**: RBAC enforces 3 roles (`Global Update Administrator`, `Intune Policy Operator`, `Compliance Auditor`). Auditors cannot mutate policies, notifications, settings, or trigger syncs (`403`).

### FR-2: Honest Microsoft Graph Connectivity & Sync
- **AC-2.1**: `/api/system/status` exposes granular flags: `configured`, `authenticated`, `connected`, `syncing`, `healthy`, `dataSource`, `storageMode`, and `lastSyncedAt`.
- **AC-2.2**: Graph client handles `@odata.nextLink` pagination, `429 Retry-After`, timeouts, and circuit-breaker tripping.

### FR-3: Policy Governance & Conflict Detection
- **AC-3.1**: Creating or modifying rings detects overlaps between non-zero Ring feature deferrals and active WUfB DS Feature policies on the same Entra group.
- **AC-3.2**: Change Requests capture Impact Analysis, enforce Separation of Duties during approval, support `Idempotency-Key` on deployment, and maintain versioned rollback records.

### FR-4: Reporting & Audit Trail
- **AC-4.1**: Every auth, policy, RBAC, sync, and export action writes an append-only audit log entry.
- **AC-4.2**: CSV and Excel (`.xlsx`) exports neutralize spreadsheet formula-injection characters (`=`, `+`, `-`, `@`, `\t`, `\r`).
