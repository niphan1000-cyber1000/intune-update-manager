# ADR-0007: WUfB Deployment Integrity, Entra Device Object Identifiers, and Audience Verification

## Status
Accepted (2026-12-13)

## Context
Microsoft Graph Windows Update for Business Deployment Service (WUfB DS) separates update selection, deployment creation, and audience targeting across distinct resources:
1. Microsoft Entra device objects returned by `/groups/{id}/transitiveMembers/microsoft.graph.device` expose both `id` (Entra Device Object ID) and `deviceId` (device registration identifier). `#microsoft.graph.windowsUpdates.azureADDevice` audience membership requires the Entra Device Object ID (`id`), never a fallback to `deviceId`.
2. Naive substring search across `/admin/windows/updates/catalog/entries` risks picking the wrong Windows edition/version (for example `"Windows 11"` matching 23H2, 24H2, and 25H2 simultaneously) or deploying entries past `deployableUntilDateTime`.
3. `POST /beta/admin/windows/updates/deployments` returning HTTP `201` only creates an untargeted deployment resource; Windows Update does not offer content to endpoints until `POST .../audience/updateAudienceById` assigns valid `azureADDevice` members and read-back confirms content, audience, and non-excluded targeting.

## Decision
1. **Strict Entra Device Object Identifier Extraction (`graphDeployer.ts`):**
   - Query `/groups/{id}/transitiveMembers/microsoft.graph.device?$select=id` and accept **only** `d.id`. Reject any group payload with missing `id` (`422 DEPLOYMENT_AUDIENCE_INVALID_IDENTIFIER`) rather than falling back to `deviceId`.
   - Submit `memberEntityType: '#microsoft.graph.windowsUpdates.azureADDevice'` to `updateAudienceById`.
2. **Exact Catalog Entry Resolution & Pre-Flight Verification:**
   - Require `@odata.type` to match `#microsoft.graph.windowsUpdates.featureUpdateCatalogEntry` or `#microsoft.graph.windowsUpdates.qualityUpdateCatalogEntry`.
   - Enforce exact version / build / KB matching, verify `deployableUntilDateTime` has not elapsed (`422 CATALOG_ENTRY_EXPIRED`), reject ambiguous multiple matches (`422 CATALOG_ENTRY_AMBIGUOUS`), and issue a direct `GET /beta/admin/windows/updates/catalog/entries/{id}` check prior to creating a deployment.
3. **Deployment Content, Audience & Exclusion Read-Back Verification:**
   - After `updateAudienceById`, read back:
     - `GET /beta/admin/windows/updates/deployments/{id}`: assert matching `id`, matching `content.catalogEntry.id`, matching `@odata.type`, and non-faulted state.
     - `GET /beta/admin/windows/updates/deployments/{id}/audience/members`: assert every expected Entra device object ID is present.
     - `GET /beta/admin/windows/updates/deployments/{id}/audience/exclusions`: assert zero targeted devices appear in exclusions.
4. **Partial-Failure Compensation & Honest State Reconciliation:**
   - If audience assignment or read-back verification fails, issue a compensating `DELETE /beta/admin/windows/updates/deployments/{id}` and persist a `graph-deploy-compensation` event in `system_events`.
   - `deploymentRecovery.ts` reuses `verifyWufbDeploymentAndAudience()` so interrupted deployments missing an assigned audience are never reconciled as `Deployed`.
5. **Lifecycle State Distinction:**
   - Distinguish API orchestration states (`Created`, `Audience Assigned`, `Verified`, `Offering`, `Succeeded`, `Failed`, `Unknown`) rather than conflating Graph `201`/`202` acceptance with completed OS patch installation.

## Consequences
- Prevents targeting wrong Entra identifiers or mismatched/expired Windows Update catalog items in production tenants.
- Any contract regression in WUfB catalog resolution, device identifier selection, audience read-back, or compensating rollback fails Gate 3 (`vitest run`) cleanly before release.
