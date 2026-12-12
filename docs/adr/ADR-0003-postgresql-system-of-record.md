# ADR-0003: PostgreSQL as System of Record & Persistent Sessions / Audit Trail

- **Status**: Accepted
- **Date**: 2026-12-10

## Context
In-memory `Map` session stores and capped 250-row in-memory audit arrays do not survive container restarts, cannot scale across multiple App Service instances, and do not satisfy enterprise audit retention requirements.

## Decision
1. Expand `server/db/schema.sql` with persistent relational tables for `user_sessions`, `admin_credentials`, `graph_sync_jobs`, `policy_deployment_history`, `policy_versions`, `change_requests`, `approval_records`, `system_events`, and `notification_delivery`.
2. Implement `server/db/pool.ts` and `server/db/repository.ts` using parameterized `pg` queries whenever `DATABASE_URL` is configured.
3. Explicitly surface `storageMode` (`postgresql` vs `in-memory-preview`) in `/api/system/status` so operators never mistake ephemeral preview storage for durable database persistence.

## Consequences
- Supports horizontal multi-instance scaling with shared session and audit state.
- Preserves zero-config preview startup when `DATABASE_URL` is omitted during Phase 1 evaluation.
