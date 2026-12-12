# Security Design & Threat Model — Intune Update Manager

## 1. Trust Boundaries
1. **Browser <-> API Server**: Untrusted client boundary. All inputs validated with centralized Zod schemas (`server/schemas/validation.ts`).
2. **API Server <-> Entra ID / Graph API**: Confidential client boundary. Client secrets, signing keys, and Graph access tokens remain strictly in server memory / Key Vault (`process.env`).
3. **API Server <-> PostgreSQL**: Parameterized SQL queries (`$1, $2...`) via `pg` Pool; zero dynamic SQL string interpolation.

## 2. Security Controls Implemented
| Threat | Mitigation | Implementation |
| :--- | :--- | :--- |
| Demo Login Privilege Escalation | Demo auth disabled in `production` & `graph` mode; demo login locked to least-privilege `Compliance Auditor`; elevation requires server-side `scrypt` passcode verification | `server/routes/api.ts`, `server/middleware/auth.ts` |
| Session Hijacking / Multi-instance Drift | HMAC-SHA256 signed sessions backed by PostgreSQL `user_sessions` (when `DATABASE_URL` set); `HttpOnly; Secure; SameSite` cookie support | `server/middleware/auth.ts`, `server/db/repository.ts` |
| Client IP Spoofing | Ignores raw `X-Forwarded-For` header slicing; uses Express `req.ip` governed by `TRUST_PROXY_HOPS` | `server.ts`, `server/routes/api.ts` |
| Brute Force & DoS | `express-rate-limit` on `/api/*` and strict auth rate limit on `/api/auth/*`; 1 MB JSON limit | `server.ts` |
| Security Headers & XSS | `helmet` HTTP security headers; React safe text bindings; zero `dangerouslySetInnerHTML` | `server.ts` |
| CSRF on State Changes | Verifies `Origin` / `Referer` against `Host` or `X-Requested-With` header on mutating routes | `server/middleware/auth.ts` |
| CSV / Excel Formula Injection | Neutralizes leading `=`, `+`, `-`, `@`, `\t`, `\r` in both CSV and `.xlsx` exports | `server/routes/api.ts`, `server/services/xlsxBuilder.ts` |
| Internal Error Leakage | Centralized error middleware logs internal stack with `X-Correlation-Id` and returns sanitized error JSON | `server.ts` |
