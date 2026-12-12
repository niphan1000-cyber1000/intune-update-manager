# ADR-0004: Resilient Microsoft Graph Client & Background Sync Worker

- **Status**: Accepted
- **Date**: 2026-12-10

## Context
Enterprise Intune fleets return thousands of devices across paged Graph responses (`@odata.nextLink`) and are subject to Microsoft Graph throttling (`HTTP 429 Too Many Requests` with `Retry-After` headers) and transient `5xx` errors.

## Decision
1. Implement `server/services/graphClient.ts` with:
   - Server-side access token caching with 120-second expiry buffer.
   - Automatic `@odata.nextLink` pagination up to configurable safety bounds.
   - Respect for `Retry-After` headers on `429` plus jittered exponential backoff for `500/502/503/504`.
   - `AbortController` timeouts and a stateful Circuit Breaker (`CLOSED`, `OPEN`, `HALF_OPEN`).
2. Implement `server/services/syncWorker.ts` to execute Initial/Manual/Delta sync jobs, deduplicate devices by `intune_device_id`, track `lastSyncedAt` freshness, and expose separate connection states (`configured`, `authenticated`, `connected`, `syncing`, `healthy`).

## Consequences
- Prevents cascading failures and Graph API quota exhaustion.
- Ensures dashboard users always see accurate telemetry freshness timestamps.
