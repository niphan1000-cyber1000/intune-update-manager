# Security Summary

**Reviewed Files**: 14
**Issues Resolved**: 6

### Issues Resolved
| Area | File | Line | What Was Happening | Impact | Status | How It Was Fixed |
|---|---|---|---|---|---|---|
| Demo Login Privilege Escalation | `server/routes/api.ts` | 154 | `/api/auth/demo-login` accepted client-supplied `memberId` values to issue `Global Update Administrator` tokens without verification and was active regardless of environment. | Critical | Fixed | Disabled demo auth in `production` / `graph` mode; locked `/api/auth/demo-login` to least-privilege `Compliance Auditor`; added `scrypt`-hashed Sandbox Admin claim & elevation routes. |
| Misleading Graph Live Status | `server/services/graphAdapter.ts` | 48 | `activeMode` reported `microsoft-graph-live` solely from env var presence without verifying Graph API connectivity. | High | Fixed | Split health flags (`configured`, `authenticated`, `connected`, `syncing`, `healthy`) and required verified connectivity probe before reporting `microsoft-graph-live`. |
| Ephemeral Single-Instance Sessions | `server/middleware/auth.ts` | 64 | Sessions lived only in an in-memory `Map` and could not persist or revoke across server instances. | High | Fixed | Migrated session persistence to `repository` backed by PostgreSQL `user_sessions` (when `DATABASE_URL` is configured) with `HttpOnly` cookie & revocation support. |
| Capped In-Memory Audit Log | `server/routes/api.ts` | 41 | Audit events were stored in a 250-item capped array in mock memory. | High | Fixed | Added append-only `repository.appendAuditLog` writing parameterized `INSERT` statements to PostgreSQL `audit_logs` plus correlation IDs. |
| Spoofable Client IP | `server/routes/api.ts` | 29 | `getClientIp()` trusted the first value of `X-Forwarded-For` directly. | Medium | Fixed | Switched to Express-resolved `req.ip` governed by `TRUST_PROXY_HOPS`. |
| Missing RBAC on Notification Ack | `server/routes/api.ts` | 735 | `PATCH /api/notifications/:id/acknowledge` only checked authentication, allowing read-only Auditors to mutate alert state. | Medium | Fixed | Added `requireRole(['Global Update Administrator', 'Intune Policy Operator'])`, Zod validation, and audit logging. |

### Safeguards Verified
| Area | File | How It's Protected |
|---|---|---|
| API Keys & Entra Secrets | `server/services/graphClient.ts`, `server/services/entraAuth.ts` | Microsoft Entra ID credentials, JWKS verification, and Graph access tokens remain strictly on the server via `process.env`. |
| Outbound URL Allowlist | `server/services/graphClient.ts` | Validates all Graph base URLs and `@odata.nextLink` URLs against `graph.microsoft.com` / sovereign Microsoft Graph hosts only. |
| Input Validation & Headers | `server/schemas/validation.ts`, `server.ts` | All mutating endpoints validate payloads with centralized Zod schemas, enforce `helmet` headers, rate limiting, and CSRF origin checks. |
| Database Queries | `server/db/repository.ts` | Uses parameterized PostgreSQL `$1, $2` queries exclusively. |

## PoC Verification

### 1. Demo Login Privilege Escalation Blocked
#### Summary
| Field | Value |
|---|---|
| Issue Type | Broken Access Control / Unauthenticated Role Selection |
| Impact | Critical |
| Affected File | `server/routes/api.ts:193` |
| Test Scenario | `POST /api/auth/demo-login` with body `{"memberId":"usr-001","role":"Global Update Administrator"}` |

#### How It Was Fixed
Removed client-controlled `memberId` / `role` lookup from `/api/auth/demo-login`, disabled demo routes when `NODE_ENV=production`, and forced least-privilege `Compliance Auditor` issuance unless elevated via `scrypt`-verified admin passcode.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Payload arrives at `POST /api/auth/demo-login` (`server/routes/api.ts`) | Checked against `isDemoModeAllowed()` |
| 2 | `createLeastPrivilegeDemoSession()` ignores request body and selects `Compliance Auditor` (`server/middleware/auth.ts`) | Auditor token issued |
| 3 | Subsequent `POST /api/policies/rings` hits `requireRole(['Global Update Administrator', 'Intune Policy Operator'])` | **403 Forbidden** |

#### Conclusion
**Fix Verified** - An unauthenticated caller can no longer obtain Administrator privileges via `/api/auth/demo-login`, and demo authentication is completely disabled in production mode.

### 2. Self-Approval Bypass Blocked (Separation of Duties)
#### Summary
| Field | Value |
|---|---|
| Issue Type | Missing Business-Logic Authorization Control |
| Impact | High |
| Affected File | `server/routes/api.ts:622` |
| Test Scenario | Requester sends `POST /api/change-requests/:id/approve` without `dualControlOverride` |

#### How It Was Fixed
Added Separation of Duties check comparing `cr.requestedByEmail` against `req.sessionUser.email` on approval requests.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Approval request enters `POST /api/change-requests/:id/approve` | Role checked (`Global Update Administrator`) |
| 2 | `cr.requestedByEmail === req.sessionUser?.email` evaluates true without dual-control override | Logged to Audit Trail as `Denied (RBAC)` |
| 3 | Response returned | **403 SEPARATION_OF_DUTIES** |

#### Conclusion
**Fix Verified** - Change requests cannot be silently self-approved without explicit dual-control governance.
