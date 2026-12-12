# ADR-0002: Single-Tenant Microsoft Entra ID OIDC + PKCE & Production Demo Gate

- **Status**: Accepted
- **Date**: 2026-12-10

## Context
The initial prototype allowed unauthenticated callers to invoke `POST /api/auth/demo-login` with an arbitrary `memberId` to obtain a `Global Update Administrator` session token, creating a critical privilege escalation risk if exposed outside local demo environments.

## Decision
1. Implement **OAuth 2.0 / OpenID Connect Authorization Code Flow with PKCE (`S256`)** via `server/services/entraAuth.ts`, verifying `id_token` signatures against Entra ID JWKS (`jose`), validating `issuer`, `audience`, `tid === AZURE_TENANT_ID`, and `nonce`.
2. Strictly disable all demo authentication endpoints (`/api/auth/demo-login`, `/api/auth/elevate`, `/api/auth/claim-admin`) whenever `NODE_ENV === 'production'`, `ENABLE_DEMO_AUTH === 'false'`, or `INTUNE_DATA_SOURCE === 'graph'`.
3. In preview/demo mode, `POST /api/auth/demo-login` ignores client-supplied privileged roles/IDs and always initializes a **least-privilege `Compliance Auditor`** session. Elevating to administrative roles in preview requires verifying a server-side `scrypt`-hashed admin passcode (`DEMO_ADMIN_PASSCODE` or one-time bootstrap claim).

## Consequences
- Eliminates unauthenticated privilege escalation across both preview and production runtimes.
- Enforces single-tenant Entra ID SSO and Conditional Access / MFA in production.
