# Changelog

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
