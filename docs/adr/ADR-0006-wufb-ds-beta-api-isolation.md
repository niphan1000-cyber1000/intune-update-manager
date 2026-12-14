# ADR-0006: Microsoft Graph v1.0 vs. Beta API Plane Isolation (WUfB Deployment Service)

## Status
Accepted (2026-12-13)

## Context
Intune Update Manager integrates across three Microsoft cloud endpoints:
1. **Intune Device Management** (`/deviceManagement/managedDevices`, `/deviceManagement/deviceConfigurations`) — generally available on Microsoft Graph **v1.0**.
2. **Microsoft Entra ID Directory** (`/organization`, `/groups/{id}/transitiveMembers`, `/users/{id}/transitiveMemberOf`) — generally available on Microsoft Graph **v1.0**.
3. **Windows Update for Business Deployment Service (WUfB DS)** (`/admin/windows/updates/deployments`, `/admin/windows/updates/updatePolicies`, `/admin/windows/updates/catalog/entries`) — currently published on Microsoft Graph **beta**.

Sending WUfB DS requests to `/v1.0` results in `404 Resource Not Found`, while switching the entire `graphClient` globally to `/beta` would unnecessarily expose stable v1.0 Intune/Entra operations to beta contract churn.

## Decision
1. **Per-Request API Version Routing (`graphClient.ts`):** Keep `/v1.0` as the strict default for Intune Device Management and Entra ID endpoints, and isolate all WUfB Deployment Service calls via explicit `{ apiVersion: 'beta' }` routing (`getBetaBaseUrl()`).
2. **Explicit Production Feature Flag (`ENABLE_WUFB_DS_BETA`):** Gate live WUfB DS sync and mutations behind `ENABLE_WUFB_DS_BETA=true` in production (`NODE_ENV=production`), failing closed with `501 GRAPH_OPERATION_UNSUPPORTED` when disabled.
3. **Validated Deployment Contracts (`graphDeployer.ts`):** Require resolved catalog entry IDs (`/admin/windows/updates/catalog/entries` or explicit `catalogEntryId`) and resolved target Entra security group device audiences (`audience/updateAudienceById`) with compensating cleanup before recording success.

## Consequences
- Intune Update Rings and Device Inventory remain strictly on supported Microsoft Graph v1.0 endpoints.
- **Enterprise Architecture vs. Microsoft Supportability:** Even with an enterprise-grade application architecture, unit tests, and staging drills, Microsoft does **not** grant full production support/SLA guarantees or breaking-change immunity to `/beta` APIs (`ENABLE_WUFB_DS_BETA`).
- Organizations that forbid Graph Beta APIs in production must keep `ENABLE_WUFB_DS_BETA=false` (the production default) until formal risk register approval is granted or Microsoft promotes `/admin/windows/updates/*` to v1.0.
- Teams opting into `ENABLE_WUFB_DS_BETA=true` must also pass all WUfB contract & audience verification gates defined in **ADR-0007**.
