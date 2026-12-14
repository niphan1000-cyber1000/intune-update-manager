import { isProductionEnvironment } from '../config/envValidation.ts';
import { repository } from '../db/repository.ts';
import type { PolicyChangeRequest, UpdateRingPolicy } from '../types.ts';
import { GraphApiError, graphClient } from './graphClient.ts';

/**
 * Live Microsoft Graph Policy Deployment, Verification & Rollback Dispatcher
 * Routes changes cleanly across the two Microsoft update planes:
 * - Intune Device Management: /deviceManagement/deviceConfigurations
 * - Windows Update for Business DS: /admin/windows/updates/deployments
 * - Entra ID Group Membership: /groups/{groupId}/members
 */

export class UnsupportedGraphOperationError extends Error {
  readonly status = 501;
  readonly code = 'GRAPH_OPERATION_UNSUPPORTED';

  constructor(message: string) {
    super(message);
    this.name = 'UnsupportedGraphOperationError';
  }
}

export type WufbDeploymentLifecycleState =
  | 'Created'
  | 'Audience Assigned'
  | 'Verified'
  | 'Scheduled'
  | 'Offering'
  | 'Paused'
  | 'Succeeded'
  | 'Failed'
  | 'Unknown';

export interface GraphExecutionResult {
  executedOnGraph: boolean;
  verifiedOnGraph: boolean;
  outcome: 'Succeeded' | 'Simulated (Mock Mode)';
  graphPolicyId?: string;
  deploymentLifecycleState?: WufbDeploymentLifecycleState;
  audienceVerified?: boolean;
  details: string;
}

function toGraphAutoMode(behavior?: string): string {
  switch (behavior) {
    case 'Auto install and restart without end-user control':
      return 'autoInstallAndRebootWithoutEndUserControl';
    case 'Notify download':
      return 'notifyDownload';
    case 'Reset to default':
      return 'userDefined';
    default:
      return 'autoInstallAndRebootAtScheduledTime';
  }
}

interface GraphRingResponse {
  id?: string;
  displayName?: string;
  qualityUpdatesDeferralPeriodInDays?: number;
  featureUpdatesDeferralPeriodInDays?: number;
  deadlineForQualityUpdatesInDays?: number;
  deadlineGracePeriodInDays?: number;
  qualityUpdatesPaused?: boolean;
}

async function verifyWithConsistencyRetry<T>(
  fn: () => Promise<T>,
  maxAttempts = 3
): Promise<T> {
  const isTestEnv = process.env.NODE_ENV === 'test';
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const isRetryableVerification =
        err instanceof GraphApiError &&
        (err.graphCode === 'GRAPH_VERIFICATION_FAILED' || err.status === 404);
      if (!isRetryableVerification || attempt >= maxAttempts) {
        throw err;
      }
      const delayMs = isTestEnv ? 5 : 450 * attempt;
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw new GraphApiError('Graph verification retries exhausted.', 502, 'GRAPH_VERIFICATION_FAILED');
}

async function verifyRingOnGraph(
  ringId: string,
  expected: {
    qualityUpdatesDeferralPeriodInDays?: number;
    featureUpdatesDeferralPeriodInDays?: number;
    deadlineForQualityUpdatesInDays?: number;
    qualityUpdatesPaused?: boolean;
  }
): Promise<void> {
  await verifyWithConsistencyRetry(async () => {
    const verified = await graphClient.request<GraphRingResponse>(
      `/deviceManagement/deviceConfigurations/${encodeURIComponent(ringId)}`
    );
    if (!verified || verified.id !== ringId) {
      throw new GraphApiError(
        `Graph read-back verification failed: Update Ring ${ringId} was not returned.`,
        502,
        'GRAPH_VERIFICATION_FAILED'
      );
    }
    const checks: Array<[keyof typeof expected, unknown, unknown]> = [
      [
        'qualityUpdatesDeferralPeriodInDays',
        expected.qualityUpdatesDeferralPeriodInDays,
        verified.qualityUpdatesDeferralPeriodInDays,
      ],
      [
        'featureUpdatesDeferralPeriodInDays',
        expected.featureUpdatesDeferralPeriodInDays,
        verified.featureUpdatesDeferralPeriodInDays,
      ],
      [
        'deadlineForQualityUpdatesInDays',
        expected.deadlineForQualityUpdatesInDays,
        verified.deadlineForQualityUpdatesInDays,
      ],
      ['qualityUpdatesPaused', expected.qualityUpdatesPaused, verified.qualityUpdatesPaused],
    ];
    for (const [field, want, got] of checks) {
      if (want !== undefined && got !== undefined && want !== got) {
        throw new GraphApiError(
          `Graph verification mismatch on ${String(field)}: expected ${String(want)}, observed ${String(got)}.`,
          502,
          'GRAPH_VERIFICATION_FAILED'
        );
      }
    }
  });
}

export interface GraphCatalogEntry {
  id?: string;
  displayName?: string;
  catalogName?: string;
  shortName?: string;
  version?: string;
  buildNumber?: string;
  releaseDateTime?: string;
  deployableUntilDateTime?: string;
  isExpeditable?: boolean;
  qualityUpdateCadence?: string;
  '@odata.type'?: string;
}

export interface WufbDeploymentReadbackResult {
  deploymentId: string;
  catalogEntryId: string;
  catalogType?: string;
  lifecycleState: WufbDeploymentLifecycleState;
  verifiedMemberIds: string[];
  excludedMemberIds: string[];
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function isCatalogEntryExpired(entry: GraphCatalogEntry, nowMs = Date.now()): boolean {
  if (!entry.deployableUntilDateTime) return false;
  const parsed = Date.parse(entry.deployableUntilDateTime);
  if (Number.isNaN(parsed)) return true;
  return parsed <= nowMs;
}

export function catalogEntryMatchesRequest(
  entry: GraphCatalogEntry,
  cr: PolicyChangeRequest,
  values: Record<string, unknown>,
  expectedCatalogType: string
): boolean {
  if (!entry.id || !entry.id.trim()) return false;
  if (entry['@odata.type'] !== expectedCatalogType) {
    return false;
  }

  if (cr.changeType === 'Create Quality Policy') {
    if (values.expediteEnabled && entry.isExpeditable === false) {
      return false;
    }

    const kbArticle = typeof values.kbArticle === 'string' ? values.kbArticle.trim() : '';
    const releaseId = typeof values.releaseId === 'string' ? values.releaseId.trim() : '';

    if (kbArticle) {
      const kbRegex = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(kbArticle)}(?:$|[^a-z0-9])`, 'i');
      const fields = [entry.id, entry.catalogName || '', entry.displayName || '', entry.shortName || ''];
      return fields.some((field) => kbRegex.test(field.trim()));
    }

    if (releaseId) {
      const targetLower = releaseId.toLowerCase();
      return [entry.id, entry.catalogName, entry.displayName, entry.shortName]
        .filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
        .some((field) => field.trim().toLowerCase() === targetLower);
    }

    return false;
  }

  // Create Feature Policy: strict exact match on version / buildNumber / exact displayName — never broad substring OR
  const targetVersion = typeof values.targetVersion === 'string' ? values.targetVersion.trim() : '';
  const buildNumber = typeof values.buildNumber === 'string' ? values.buildNumber.trim() : '';
  const releaseId = typeof values.releaseId === 'string' ? values.releaseId.trim() : '';

  if (buildNumber) {
    return (entry.buildNumber || '').trim().toLowerCase() === buildNumber.toLowerCase();
  }

  const selector = targetVersion || releaseId;
  if (!selector) {
    const policyLower = cr.targetPolicyName.trim().toLowerCase();
    return Boolean(policyLower && (entry.displayName || '').trim().toLowerCase() === policyLower);
  }

  const selectorLower = selector.toLowerCase();
  if (
    entry.id.trim().toLowerCase() === selectorLower ||
    (entry.version || '').trim().toLowerCase() === selectorLower ||
    (entry.displayName || '').trim().toLowerCase() === selectorLower
  ) {
    return true;
  }

  const featureTokenMatch = selector.match(/\b(\d{2}H[12])\b/i);
  if (featureTokenMatch) {
    const reqFeatureToken = featureTokenMatch[1].toLowerCase();
    const entryTokenMatch = `${entry.version || ''} ${entry.displayName || ''}`.match(/\b(\d{2}H[12])\b/i);
    if (!entryTokenMatch || entryTokenMatch[1].toLowerCase() !== reqFeatureToken) {
      return false;
    }

    const reqOsFamily = selectorLower.match(/\b(windows\s+(?:10|11))\b/)?.[1];
    const entryDisplayLower = (entry.displayName || '').trim().toLowerCase();
    const entryOsFamily = entryDisplayLower.match(/\b(windows\s+(?:10|11))\b/)?.[1];
    if (reqOsFamily && entryOsFamily && reqOsFamily !== entryOsFamily) {
      return false;
    }
    return true;
  }

  return false;
}

export async function resolveAndVerifyWufbCatalogEntry(
  cr: PolicyChangeRequest,
  values: Record<string, unknown>,
  expectedCatalogType: string
): Promise<string> {
  let catalogEntryId =
    typeof values.catalogEntryId === 'string' && values.catalogEntryId.trim()
      ? values.catalogEntryId.trim()
      : '';
  const isExplicit = Boolean(catalogEntryId);

  if (!catalogEntryId) {
    const catalogPage = await graphClient.fetchAllPages<GraphCatalogEntry>(
      '/admin/windows/updates/catalog/entries',
      10,
      { apiVersion: 'beta' }
    );
    if (catalogPage.truncated) {
      throw new GraphApiError(
        'Graph pagination was incomplete for Microsoft Update Catalog entries. Deployment is blocked.',
        502,
        'GRAPH_PAGINATION_INCOMPLETE'
      );
    }

    const matchedAll = catalogPage.items.filter((entry) =>
      catalogEntryMatchesRequest(entry, cr, values, expectedCatalogType)
    );
    const deployableMatches = matchedAll.filter((entry) => !isCatalogEntryExpired(entry));
    const expiredMatches = matchedAll.filter((entry) => isCatalogEntryExpired(entry));

    if (deployableMatches.length > 1) {
      const candidateList = deployableMatches
        .slice(0, 5)
        .map((c) => `${c.id} (${c.displayName || c.catalogName || 'unnamed'})`)
        .join(', ');
      throw new GraphApiError(
        `Multiple Microsoft Update Catalog entries matched "${cr.targetPolicyName}": ${candidateList}. Specify an exact catalogEntryId instead of selecting automatically.`,
        422,
        'CATALOG_ENTRY_AMBIGUOUS'
      );
    }

    if (deployableMatches.length === 0 && expiredMatches.length > 0) {
      throw new GraphApiError(
        `Matching Microsoft Update Catalog entry for "${cr.targetPolicyName}" has passed its deployableUntilDateTime and can no longer be deployed.`,
        422,
        'CATALOG_ENTRY_EXPIRED'
      );
    }

    if (deployableMatches.length === 0) {
      throw new GraphApiError(
        `Unable to resolve an exact, non-expired Microsoft Update Catalog Entry for "${cr.targetPolicyName}". Supply catalogEntryId or ensure the exact update exists in /beta/admin/windows/updates/catalog/entries.`,
        422,
        'CATALOG_ENTRY_NOT_RESOLVED'
      );
    }

    catalogEntryId = deployableMatches[0].id!.trim();
  }

  // Always GET the selected/supplied catalog entry directly before creating deployment
  const verifiedCatalog = await graphClient.request<GraphCatalogEntry>(
    `/admin/windows/updates/catalog/entries/${encodeURIComponent(catalogEntryId)}`,
    { apiVersion: 'beta' }
  );
  if (!verifiedCatalog || verifiedCatalog.id !== catalogEntryId) {
    throw new GraphApiError(
      `Catalog Entry GET verification failed for "${catalogEntryId}".`,
      422,
      'CATALOG_ENTRY_NOT_RESOLVED'
    );
  }
  if (verifiedCatalog['@odata.type'] !== expectedCatalogType) {
    throw new GraphApiError(
      `Catalog Entry "${catalogEntryId}" has type "${verifiedCatalog['@odata.type'] || 'unknown'}", expected "${expectedCatalogType}".`,
      422,
      'CATALOG_ENTRY_TYPE_MISMATCH'
    );
  }
  if (isExplicit && !catalogEntryMatchesRequest(verifiedCatalog, cr, values, expectedCatalogType)) {
    throw new GraphApiError(
      `Explicit catalog entry "${catalogEntryId}" does not match change request update version/criteria.`,
      422,
      'CATALOG_ENTRY_VERSION_MISMATCH'
    );
  }
  if (isCatalogEntryExpired(verifiedCatalog)) {
    throw new GraphApiError(
      `Catalog Entry "${catalogEntryId}" expired at ${verifiedCatalog.deployableUntilDateTime} and cannot be deployed.`,
      422,
      'CATALOG_ENTRY_EXPIRED'
    );
  }
  if (cr.changeType === 'Create Quality Policy' && values.expediteEnabled && verifiedCatalog.isExpeditable === false) {
    throw new GraphApiError(
      `Catalog Entry "${catalogEntryId}" does not support expedited quality rollout.`,
      422,
      'CATALOG_ENTRY_NOT_EXPEDITABLE'
    );
  }

  return catalogEntryId;
}

export async function verifyWufbDeploymentAndAudience(params: {
  deploymentId: string;
  expectedCatalogEntryId?: string;
  expectedCatalogType?: string;
  expectedDeviceObjectIds?: string[];
}): Promise<WufbDeploymentReadbackResult> {
  const { deploymentId, expectedCatalogEntryId, expectedCatalogType, expectedDeviceObjectIds } = params;

  const verifiedDep = await graphClient.request<{
    id?: string;
    state?: { effectiveValue?: string; requestedValue?: string };
    content?: { catalogEntry?: { id?: string; '@odata.type'?: string } };
  }>(`/admin/windows/updates/deployments/${encodeURIComponent(deploymentId)}`, {
    apiVersion: 'beta',
  });

  if (!verifiedDep || verifiedDep.id !== deploymentId) {
    throw new GraphApiError(
      `Graph read-back verification failed for WUfB deployment ${deploymentId}.`,
      502,
      'GRAPH_VERIFICATION_FAILED'
    );
  }

  const actualCatalogId = verifiedDep.content?.catalogEntry?.id?.trim() || '';
  if (expectedCatalogEntryId && actualCatalogId !== expectedCatalogEntryId) {
    throw new GraphApiError(
      `WUfB deployment ${deploymentId} catalog mismatch: expected ${expectedCatalogEntryId}, observed ${actualCatalogId || 'none'}.`,
      502,
      'GRAPH_VERIFICATION_FAILED'
    );
  }

  const actualCatalogType = verifiedDep.content?.catalogEntry?.['@odata.type'];
  if (expectedCatalogType && (!actualCatalogType || actualCatalogType !== expectedCatalogType)) {
    throw new GraphApiError(
      `WUfB deployment ${deploymentId} catalog type missing or mismatch: expected ${expectedCatalogType}, observed ${actualCatalogType || 'none'}.`,
      502,
      'GRAPH_VERIFICATION_FAILED'
    );
  }

  const rawState = (verifiedDep.state?.effectiveValue || verifiedDep.state?.requestedValue || '').toLowerCase();
  if (rawState === 'faulted' || rawState === 'archived') {
    throw new GraphApiError(
      `WUfB deployment ${deploymentId} entered unhealthy Graph state "${rawState}".`,
      502,
      'GRAPH_VERIFICATION_FAILED'
    );
  }

  const membersPage = await graphClient.fetchAllPages<{ id?: string }>(
    `/admin/windows/updates/deployments/${encodeURIComponent(deploymentId)}/audience/members`,
    10,
    { apiVersion: 'beta' }
  );
  if (membersPage.truncated) {
    throw new GraphApiError(
      `Graph pagination was incomplete for deployment ${deploymentId} audience members.`,
      502,
      'GRAPH_PAGINATION_INCOMPLETE'
    );
  }
  const verifiedMemberIds = Array.from(
    new Set(membersPage.items.map((m) => (m.id || '').trim()).filter(Boolean))
  );

  if (expectedDeviceObjectIds && expectedDeviceObjectIds.length > 0) {
    const memberSet = new Set(verifiedMemberIds);
    const expectedSet = new Set(expectedDeviceObjectIds);
    const missingIds = expectedDeviceObjectIds.filter((id) => !memberSet.has(id));
    const extraIds = verifiedMemberIds.filter((id) => !expectedSet.has(id));
    if (missingIds.length > 0 || extraIds.length > 0) {
      throw new GraphApiError(
        `WUfB deployment ${deploymentId} exact audience verification failed: missing (${missingIds.length}), extra unauthorized (${extraIds.length}).`,
        502,
        'GRAPH_VERIFICATION_FAILED'
      );
    }
  } else if (verifiedMemberIds.length === 0) {
    throw new GraphApiError(
      `WUfB deployment ${deploymentId} has zero verified audience members on Graph.`,
      502,
      'GRAPH_VERIFICATION_FAILED'
    );
  }

  const exclusionsPage = await graphClient.fetchAllPages<{ id?: string }>(
    `/admin/windows/updates/deployments/${encodeURIComponent(deploymentId)}/audience/exclusions`,
    10,
    { apiVersion: 'beta' }
  );
  if (exclusionsPage.truncated) {
    throw new GraphApiError(
      `Graph pagination was incomplete for deployment ${deploymentId} audience exclusions.`,
      502,
      'GRAPH_PAGINATION_INCOMPLETE'
    );
  }
  const excludedMemberIds = Array.from(
    new Set(exclusionsPage.items.map((e) => (e.id || '').trim()).filter(Boolean))
  );

  if (expectedDeviceObjectIds && expectedDeviceObjectIds.length > 0) {
    const excludedSet = new Set(excludedMemberIds);
    const blockedTargets = expectedDeviceObjectIds.filter((id) => excludedSet.has(id));
    if (blockedTargets.length > 0) {
      throw new GraphApiError(
        `WUfB deployment ${deploymentId} audience conflict: ${blockedTargets.length} targeted device(s) also appear in audience exclusions.`,
        502,
        'GRAPH_VERIFICATION_FAILED'
      );
    }
  }

  let lifecycleState: WufbDeploymentLifecycleState = 'Verified';
  if (rawState === 'scheduled') {
    lifecycleState = 'Scheduled';
  } else if (rawState === 'offering') {
    lifecycleState = 'Offering';
  } else if (rawState === 'paused') {
    lifecycleState = 'Paused';
  } else if (rawState === 'faulted' || rawState === 'archived') {
    lifecycleState = 'Failed';
  } else if (rawState === 'completed' || rawState === 'succeeded') {
    lifecycleState = 'Succeeded';
  } else {
    lifecycleState = 'Unknown';
  }

  return {
    deploymentId,
    catalogEntryId: actualCatalogId,
    catalogType: actualCatalogType,
    lifecycleState,
    verifiedMemberIds,
    excludedMemberIds,
  };
}

export async function executePolicyChangeOnGraph(
  cr: PolicyChangeRequest,
  actorEmail: string,
  targetRing?: UpdateRingPolicy,
  isRollback = false
): Promise<GraphExecutionResult> {
  const requestedMode = (process.env.INTUNE_DATA_SOURCE || 'mock').toLowerCase();
  const requireLiveGraph = requestedMode === 'graph' || isProductionEnvironment();

  if (!requireLiveGraph && !graphClient.isEntraConfigured()) {
    const details = isRollback
      ? `Rolled back ${cr.targetPolicyName} in sandbox store (mock mode).`
      : `Applied ${cr.changeType} on ${cr.targetPolicyName} in sandbox store (mock mode).`;
    await repository.recordPolicyDeployment({
      changeRequestId: cr.id,
      policyId: cr.targetPolicyId || cr.id,
      apiPlane: cr.impact.apiPlane,
      outcome: 'Simulated (Mock Mode)',
      details,
      executedBy: actorEmail,
    });
    return { executedOnGraph: false, verifiedOnGraph: false, outcome: 'Simulated (Mock Mode)', details };
  }

  if (requireLiveGraph && !graphClient.isEntraConfigured()) {
    const errMsg =
      'Microsoft Graph policy execution blocked: Entra ID credentials are not configured and mock fallback is disabled.';
    await repository.recordPolicyDeployment({
      changeRequestId: cr.id,
      policyId: cr.targetPolicyId || cr.id,
      apiPlane: cr.impact.apiPlane,
      outcome: 'Failed',
      details: errMsg,
      executedBy: actorEmail,
    });
    throw new GraphApiError(errMsg, 503);
  }

  if (cr.changeType === 'Approve Driver Batch' && requireLiveGraph) {
    throw new UnsupportedGraphOperationError(
      'Driver Update batch approval via Microsoft Graph WUfB Deployment Service is disabled until catalog approval integration is ready.'
    );
  }

  const values = isRollback ? cr.previousSnapshot : cr.payload;

  try {
    if (isRollback) {
      if (cr.changeType !== 'Modify Update Ring' || !cr.targetPolicyId || !values) {
        throw new UnsupportedGraphOperationError(
          `Automated Microsoft Graph rollback is not supported for "${cr.changeType}" without a target Update Ring ID and pre-change snapshot.`
        );
      }

      const body: Record<string, unknown> = {
        '@odata.type': '#microsoft.graph.windowsUpdateForBusinessConfiguration',
      };
      if (typeof values.featureUpdateDeferralDays === 'number') {
        body.featureUpdatesDeferralPeriodInDays = values.featureUpdateDeferralDays;
      }
      if (typeof values.qualityUpdateDeferralDays === 'number') {
        body.qualityUpdatesDeferralPeriodInDays = values.qualityUpdateDeferralDays;
      }
      if (typeof values.deadlineForQualityUpdatesDays === 'number') {
        body.deadlineForQualityUpdatesInDays = values.deadlineForQualityUpdatesDays;
      }
      if (typeof values.gracePeriodDays === 'number') {
        body.deadlineGracePeriodInDays = values.gracePeriodDays;
      }
      if (typeof values.status === 'string') {
        body.qualityUpdatesPaused = values.status === 'Paused';
      }
      if (typeof values.autoRestartBehavior === 'string') {
        body.automaticUpdateMode = toGraphAutoMode(values.autoRestartBehavior);
      } else if (targetRing?.autoRestartBehavior) {
        body.automaticUpdateMode = toGraphAutoMode(targetRing.autoRestartBehavior);
      }

      await graphClient.request(`/deviceManagement/deviceConfigurations/${encodeURIComponent(cr.targetPolicyId)}`, {
        method: 'PATCH',
        body,
      });

      await verifyRingOnGraph(cr.targetPolicyId, {
        qualityUpdatesDeferralPeriodInDays:
          typeof body.qualityUpdatesDeferralPeriodInDays === 'number'
            ? body.qualityUpdatesDeferralPeriodInDays
            : undefined,
        featureUpdatesDeferralPeriodInDays:
          typeof body.featureUpdatesDeferralPeriodInDays === 'number'
            ? body.featureUpdatesDeferralPeriodInDays
            : undefined,
        deadlineForQualityUpdatesInDays:
          typeof body.deadlineForQualityUpdatesInDays === 'number'
            ? body.deadlineForQualityUpdatesInDays
            : undefined,
        qualityUpdatesPaused:
          typeof body.qualityUpdatesPaused === 'boolean' ? body.qualityUpdatesPaused : undefined,
      });

      const details = `Rolled back & verified Intune WUfB Update Ring ${cr.targetPolicyId} via Microsoft Graph.`;
      await repository.recordPolicyDeployment({
        changeRequestId: cr.id,
        policyId: cr.targetPolicyId,
        apiPlane: 'Intune WUfB Ring API',
        outcome: 'Rolled Back',
        details,
        executedBy: actorEmail,
      });
      return {
        executedOnGraph: true,
        verifiedOnGraph: true,
        outcome: 'Succeeded',
        graphPolicyId: cr.targetPolicyId,
        details,
      };
    }

    if (cr.changeType === 'Modify Update Ring' && cr.targetPolicyId && values) {
      const body: Record<string, unknown> = {
        '@odata.type': '#microsoft.graph.windowsUpdateForBusinessConfiguration',
      };
      if (typeof values.featureUpdateDeferralDays === 'number') {
        body.featureUpdatesDeferralPeriodInDays = values.featureUpdateDeferralDays;
      }
      if (typeof values.qualityUpdateDeferralDays === 'number') {
        body.qualityUpdatesDeferralPeriodInDays = values.qualityUpdateDeferralDays;
      }
      if (typeof values.deadlineForQualityUpdatesDays === 'number') {
        body.deadlineForQualityUpdatesInDays = values.deadlineForQualityUpdatesDays;
      }
      if (typeof values.gracePeriodDays === 'number') {
        body.deadlineGracePeriodInDays = values.gracePeriodDays;
      }
      if (typeof values.status === 'string') {
        body.qualityUpdatesPaused = values.status === 'Paused';
      }
      if (targetRing?.autoRestartBehavior) {
        body.automaticUpdateMode = toGraphAutoMode(targetRing.autoRestartBehavior);
      }

      await graphClient.request(`/deviceManagement/deviceConfigurations/${encodeURIComponent(cr.targetPolicyId)}`, {
        method: 'PATCH',
        body,
      });

      await verifyRingOnGraph(cr.targetPolicyId, {
        qualityUpdatesDeferralPeriodInDays:
          typeof body.qualityUpdatesDeferralPeriodInDays === 'number'
            ? body.qualityUpdatesDeferralPeriodInDays
            : undefined,
        featureUpdatesDeferralPeriodInDays:
          typeof body.featureUpdatesDeferralPeriodInDays === 'number'
            ? body.featureUpdatesDeferralPeriodInDays
            : undefined,
        deadlineForQualityUpdatesInDays:
          typeof body.deadlineForQualityUpdatesInDays === 'number'
            ? body.deadlineForQualityUpdatesInDays
            : undefined,
        qualityUpdatesPaused:
          typeof body.qualityUpdatesPaused === 'boolean' ? body.qualityUpdatesPaused : undefined,
      });

      const details = `Patched & verified Intune WUfB Update Ring ${cr.targetPolicyId} via Microsoft Graph.`;
      await repository.recordPolicyDeployment({
        changeRequestId: cr.id,
        policyId: cr.targetPolicyId,
        apiPlane: 'Intune WUfB Ring API',
        outcome: 'Succeeded',
        details,
        executedBy: actorEmail,
      });
      return {
        executedOnGraph: true,
        verifiedOnGraph: true,
        outcome: 'Succeeded',
        graphPolicyId: cr.targetPolicyId,
        details,
      };
    }

    if (cr.changeType === 'Create Update Ring' && values) {
      const created = await graphClient.request<GraphRingResponse>('/deviceManagement/deviceConfigurations', {
        method: 'POST',
        body: {
          '@odata.type': '#microsoft.graph.windowsUpdateForBusinessConfiguration',
          displayName: cr.targetPolicyName,
          description: String(values.description || 'Managed by Intune Update Manager'),
          qualityUpdatesDeferralPeriodInDays: Number(values.qualityUpdateDeferralDays ?? 5),
          featureUpdatesDeferralPeriodInDays: Number(values.featureUpdateDeferralDays ?? 0),
          deadlineForQualityUpdatesInDays: Number(values.deadlineForQualityUpdatesDays ?? 5),
          deadlineGracePeriodInDays: Number(values.gracePeriodDays ?? 2),
          automaticUpdateMode: toGraphAutoMode(String(values.autoRestartBehavior || '')),
        },
      });
      const createdId = created?.id;
      if (!createdId) {
        throw new GraphApiError(
          'Graph verification failed: POST /deviceConfigurations did not return a policy id.',
          502,
          'GRAPH_VERIFICATION_FAILED'
        );
      }

      try {
        // R1.1: Assign target Entra group when resolved
        const groups = await repository.listDeploymentGroups();
        const matchedGroup = groups.find((g) => g.tier === cr.impact.targetGroup);
        const targetEntraGroupId =
          typeof values.assignedGroupId === 'string' && values.assignedGroupId.trim()
            ? values.assignedGroupId.trim()
            : matchedGroup?.entraGroupId;

        if (targetEntraGroupId && !['unassigned', 'all-devices'].includes(targetEntraGroupId.toLowerCase())) {
          await graphClient.request(`/deviceManagement/deviceConfigurations/${encodeURIComponent(createdId)}/assign`, {
            method: 'POST',
            body: {
              assignments: [
                {
                  target: {
                    '@odata.type': '#microsoft.graph.groupAssignmentTarget',
                    groupId: targetEntraGroupId,
                  },
                },
              ],
            },
          });
        }

        await verifyRingOnGraph(createdId, {
          qualityUpdatesDeferralPeriodInDays: Number(values.qualityUpdateDeferralDays ?? 5),
          featureUpdatesDeferralPeriodInDays: Number(values.featureUpdateDeferralDays ?? 0),
        });
      } catch (postCreateErr) {
        // Best-effort compensating delete to avoid leaving orphaned unassigned rings on Graph
        let compensated = false;
        try {
          await graphClient.request(`/deviceManagement/deviceConfigurations/${encodeURIComponent(createdId)}`, {
            method: 'DELETE',
          });
          compensated = true;
        } catch {
          compensated = false;
        }
        await repository.recordSystemEvent(
          compensated ? 'warning' : 'error',
          'graph-deploy-compensation',
          compensated
            ? `Rolled back orphaned Update Ring ${createdId} after assignment/verification failure.`
            : `Failed to roll back orphaned Update Ring ${createdId}; manual cleanup in Intune may be required.`,
          { changeRequestId: cr.id, createdRingId: createdId, compensated }
        );
        throw postCreateErr;
      }

      const details = `Created & verified Intune WUfB Update Ring "${cr.targetPolicyName}" (${createdId}) via Microsoft Graph.`;
      await repository.recordPolicyDeployment({
        changeRequestId: cr.id,
        policyId: createdId,
        apiPlane: 'Intune WUfB Ring API',
        outcome: 'Succeeded',
        details,
        executedBy: actorEmail,
      });
      return {
        executedOnGraph: true,
        verifiedOnGraph: true,
        outcome: 'Succeeded',
        graphPolicyId: createdId,
        details,
      };
    }

    if ((cr.changeType === 'Create Feature Policy' || cr.changeType === 'Create Quality Policy') && values) {
      if (!graphClient.isWufbBetaEnabled()) {
        throw new UnsupportedGraphOperationError(
          `WUfB Deployment Service "${cr.changeType}" requires Microsoft Graph Beta opt-in (ENABLE_WUFB_DS_BETA=true).`
        );
      }

      const groups = await repository.listDeploymentGroups();
      const matchedGroup = groups.find((g) => g.tier === cr.impact.targetGroup);
      const targetAudienceGroupId =
        typeof values.assignedGroupId === 'string' && values.assignedGroupId.trim()
          ? values.assignedGroupId.trim()
          : matchedGroup?.entraGroupId;

      if (
        !targetAudienceGroupId ||
        ['unassigned', 'all-devices'].includes(targetAudienceGroupId.toLowerCase())
      ) {
        throw new GraphApiError(
          `WUfB Deployment Service "${cr.changeType}" requires a valid target Entra Group ID for audience targeting.`,
          422,
          'DEPLOYMENT_AUDIENCE_REQUIRED'
        );
      }

      const expectedCatalogType =
        cr.changeType === 'Create Quality Policy'
          ? '#microsoft.graph.windowsUpdates.qualityUpdateCatalogEntry'
          : '#microsoft.graph.windowsUpdates.featureUpdateCatalogEntry';

      const catalogEntryId = await resolveAndVerifyWufbCatalogEntry(cr, values, expectedCatalogType);

      // R6.1: Strictly resolve Entra Device Object IDs (`id`), NEVER registration/hardware `deviceId`
      const memberDevices = await graphClient.fetchAllPages<{ id?: string; deviceId?: string }>(
        `/groups/${encodeURIComponent(targetAudienceGroupId)}/transitiveMembers/microsoft.graph.device?$select=id`,
        10
      );

      if (memberDevices.items.some((d) => typeof d.id !== 'string' || !d.id.trim())) {
        throw new GraphApiError(
          `Target Entra audience group "${targetAudienceGroupId}" returned device member(s) missing Microsoft Entra Object ID ("id"); refusing to fall back to hardware deviceId.`,
          422,
          'DEPLOYMENT_AUDIENCE_INVALID_IDENTIFIER'
        );
      }

      const entraDeviceObjectIds = Array.from(
        new Set(memberDevices.items.map((d) => String(d.id).trim()).filter(Boolean))
      );

      if (entraDeviceObjectIds.length === 0) {
        throw new GraphApiError(
          `Target Entra audience group "${targetAudienceGroupId}" contains zero Microsoft Entra device object IDs to target.`,
          422,
          'DEPLOYMENT_AUDIENCE_EMPTY'
        );
      }

      const created = await graphClient.request<{ id?: string }>('/admin/windows/updates/deployments', {
        method: 'POST',
        apiVersion: 'beta',
        body: {
          content: {
            '@odata.type': '#microsoft.graph.windowsUpdates.catalogContent',
            catalogEntry: {
              '@odata.type': expectedCatalogType,
              id: catalogEntryId,
            },
          },
          settings: {
            '@odata.type': '#microsoft.graph.windowsUpdates.deploymentSettings',
            ...(cr.changeType === 'Create Quality Policy' && values.expediteEnabled
              ? { expedite: { isExpedited: true } }
              : {}),
          },
        },
      });
      const deploymentId = created?.id;
      if (!deploymentId) {
        throw new GraphApiError(
          'Graph verification failed: POST /beta/admin/windows/updates/deployments did not return a deployment id.',
          502,
          'GRAPH_VERIFICATION_FAILED'
        );
      }

      let lifecycleState: WufbDeploymentLifecycleState = 'Created';
      try {
        await graphClient.request(
          `/admin/windows/updates/deployments/${encodeURIComponent(deploymentId)}/audience/updateAudienceById`,
          {
            method: 'POST',
            apiVersion: 'beta',
            body: {
              memberEntityType: '#microsoft.graph.windowsUpdates.azureADDevice',
              addMembers: entraDeviceObjectIds,
            },
          }
        );
        lifecycleState = 'Audience Assigned';

        const verificationResult = await verifyWithConsistencyRetry(() =>
          verifyWufbDeploymentAndAudience({
            deploymentId,
            expectedCatalogEntryId: catalogEntryId,
            expectedCatalogType,
            expectedDeviceObjectIds: entraDeviceObjectIds,
          })
        );

        lifecycleState = verificationResult.lifecycleState;
      } catch (postCreateErr) {
        let compensated = false;
        try {
          await graphClient.request(`/admin/windows/updates/deployments/${encodeURIComponent(deploymentId)}`, {
            method: 'DELETE',
            apiVersion: 'beta',
          });
          compensated = true;
        } catch {
          compensated = false;
        }
        await repository
          .recordSystemEvent(
            compensated ? 'warning' : 'error',
            'graph-deploy-compensation',
            compensated
              ? `Rolled back WUfB deployment ${deploymentId} after audience assignment or read-back verification failure.`
              : `Failed to roll back partial WUfB deployment ${deploymentId}; manual cleanup in Microsoft Graph WUfB DS is required.`,
            {
              changeRequestId: cr.id,
              deploymentId,
              catalogEntryId,
              expectedDeviceCount: entraDeviceObjectIds.length,
              compensated,
              lifecycleState,
            }
          )
          .catch(() => undefined);
        throw postCreateErr;
      }

      const details = `Created, assigned audience & verified WUfB DS ${cr.changeType} "${cr.targetPolicyName}" (deployment ${deploymentId}, catalog ${catalogEntryId}, ${entraDeviceObjectIds.length} Entra device object IDs, state=${lifecycleState}) via Microsoft Graph Beta.`;
      await repository.recordPolicyDeployment({
        changeRequestId: cr.id,
        policyId: deploymentId,
        apiPlane: 'WUfB Deployment Service (Graph)',
        outcome: 'Succeeded',
        details,
        executedBy: actorEmail,
      });
      return {
        executedOnGraph: true,
        verifiedOnGraph: true,
        outcome: 'Succeeded',
        graphPolicyId: deploymentId,
        deploymentLifecycleState: lifecycleState,
        audienceVerified: true,
        details,
      };
    }

    if (cr.changeType === 'Reassign Deployment Group' && values) {
      const deviceId = String(values.deviceId || '');
      const targetGroupId = String(values.targetGroupId || '');
      const [device, groups] = await Promise.all([
        repository.getDeviceById(deviceId),
        repository.listDeploymentGroups(),
      ]);
      const targetGroup = groups.find((g) => g.id === targetGroupId || g.entraGroupId === targetGroupId);
      if (!device || !targetGroup) {
        throw new GraphApiError('Device or target Entra deployment group could not be resolved.', 404);
      }
      const prevGroup = groups.find((g) => g.id === device.deploymentGroupId);

      // Resolve Entra directory object ID for the device
      const directorySearch = await graphClient.request<{ value?: Array<{ id: string }> }>(
        `/devices?$filter=deviceId eq '${encodeURIComponent(device.azureAdDeviceId)}'&$select=id`
      );
      const entraDeviceObjectId = directorySearch.value?.[0]?.id || device.azureAdDeviceId;

      if (prevGroup && prevGroup.entraGroupId !== targetGroup.entraGroupId) {
        try {
          await graphClient.request(
            `/groups/${encodeURIComponent(prevGroup.entraGroupId)}/members/${encodeURIComponent(entraDeviceObjectId)}/$ref`,
            { method: 'DELETE' }
          );
        } catch (delErr) {
          if (!(delErr instanceof GraphApiError && delErr.status === 404)) {
            throw delErr;
          }
        }
      }

      try {
        await graphClient.request(`/groups/${encodeURIComponent(targetGroup.entraGroupId)}/members/$ref`, {
          method: 'POST',
          body: {
            '@odata.id': `${graphClient.getBaseUrl()}/directoryObjects/${encodeURIComponent(entraDeviceObjectId)}`,
          },
        });
      } catch (addErr) {
        const isAlreadyMember =
          addErr instanceof GraphApiError &&
          addErr.status === 400 &&
          (addErr.graphMessage?.toLowerCase().includes('already exist') ||
            addErr.graphCode === 'Request_BadRequest');
        if (!isAlreadyMember) {
          throw addErr;
        }
      }

      // R1.5 + R4.3 Read-back membership verification with eventual-consistency retry
      await verifyWithConsistencyRetry(async () => {
        const membersCheck = await graphClient.request<{ value?: Array<{ id: string }> }>(
          `/groups/${encodeURIComponent(targetGroup.entraGroupId)}/members?$filter=id eq '${encodeURIComponent(entraDeviceObjectId)}'&$select=id`
        );
        const confirmed = Array.isArray(membersCheck.value)
          ? membersCheck.value.some((m) => m.id === entraDeviceObjectId)
          : false;
        if (!confirmed) {
          throw new GraphApiError(
            `Graph membership verification failed: device ${device.deviceName} was not found in Entra group ${targetGroup.entraGroupId}.`,
            502,
            'GRAPH_VERIFICATION_FAILED'
          );
        }
      });

      const details = `Moved & verified device ${device.deviceName} in Entra group ${targetGroup.entraGroupId}.`;
      await repository.recordPolicyDeployment({
        changeRequestId: cr.id,
        policyId: targetGroup.entraGroupId,
        apiPlane: 'Intune WUfB Ring API',
        outcome: 'Succeeded',
        details,
        executedBy: actorEmail,
      });
      return {
        executedOnGraph: true,
        verifiedOnGraph: true,
        outcome: 'Succeeded',
        graphPolicyId: targetGroup.entraGroupId,
        details,
      };
    }

    throw new UnsupportedGraphOperationError(
      `Live Microsoft Graph execution is not yet implemented for change type "${cr.changeType}". False-success fallback is disabled.`
    );
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : 'Microsoft Graph policy deployment error.';
    await repository.recordPolicyDeployment({
      changeRequestId: cr.id,
      policyId: cr.targetPolicyId || cr.id,
      apiPlane: cr.impact.apiPlane,
      outcome: 'Failed',
      details: errMsg,
      executedBy: actorEmail,
    });
    throw err;
  }
}
