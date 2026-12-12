# Repository Structure

## Current Integrated Structure (Single-Deployable Full-Stack App)
```text
intune-update-manager/
├── .github/workflows/ci.yml        # Automated typecheck, tests, build, security checks
├── docs/
│   ├── architecture/
│   │   ├── architecture-blueprint.md
│   │   └── repository-structure.md
│   ├── adr/
│   │   ├── ADR-0001-api-plane-separation.md
│   │   ├── ADR-0002-entra-id-oidc-pkce-auth.md
│   │   ├── ADR-0003-postgresql-system-of-record.md
│   │   ├── ADR-0004-graph-sync-worker-resilience.md
│   │   └── ADR-0005-policy-change-approval-governance.md
│   ├── prd/
│   │   └── intune-update-manager-prd.md
│   └── security/
│       └── security-design.md
├── server/
│   ├── db/
│   │   ├── pool.ts                 # PostgreSQL connection pool & health check
│   │   ├── repository.ts           # Parameterized DB + preview fallback repository
│   │   └── schema.sql              # Full enterprise relational schema
│   ├── data/
│   │   └── mockIntuneStore.ts      # Phase 1 isolated demonstration dataset
│   ├── middleware/
│   │   └── auth.ts                 # Persistent session store, RBAC, CSRF origin guard
│   ├── schemas/
│   │   └── validation.ts           # Centralized Zod input schemas
│   ├── services/
│   │   ├── entraAuth.ts            # Entra ID OIDC Authorization Code + PKCE + JWKS
│   │   ├── graphAdapter.ts         # Integration status & token acquisition
│   │   ├── graphClient.ts          # Graph API client (pagination, 429 retry, circuit breaker)
│   │   ├── syncWorker.ts           # Background / manual sync orchestrator & freshness
│   │   └── xlsxBuilder.ts          # Zero-dependency OpenXML workbook generator
│   ├── routes/
│   │   └── api.ts                  # Hardened Express API routes
│   └── types.ts                    # Shared domain types
├── src/
│   ├── components/                 # Preserved React 19 + Tailwind enterprise UI
│   ├── services/apiClient.ts       # Typed frontend API client
│   ├── App.tsx
│   └── index.css
├── tests/
│   ├── unit/                       # Graph client & policy conflict unit tests
│   └── integration/                # Supertest API, RBAC, validation & security tests
├── server.ts                       # Hardened Express server (Helmet, Rate Limit, Correlation ID)
├── .env.example
├── CHANGELOG.md
└── README.md
```

## Target Monorepo Evolution (Phase 4+ Multi-Service Scale)
When splitting into independently scaled Azure App Service and Container Apps Jobs deployments, move `src/` -> `apps/web/`, `server/routes/` -> `apps/api/`, `server/services/syncWorker.ts` -> `apps/worker/`, and extract shared schemas/clients into `packages/{contracts,domain,database,graph-client,auth,audit}`.
