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

export interface GraphExecutionResult {
  executedOnGraph: boolean;
  verifiedOnGraph: boolean;
  outcome: 'Succeeded' | 'Simulated (Mock Mode)';
  graphPolicyId?: string;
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

async function verifyWithConsistencyRetry(
  fn: () => Promise<void>,
  maxAttempts = 3
): Promise<void> {
  const isTestEnv = process.env.NODE_ENV === 'test';
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await fn();
      return;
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

      let catalogEntryId =
        typeof values.catalogEntryId === 'string' && values.catalogEntryId.trim()
          ? values.catalogEntryId.trim()
          : '';

      if (!catalogEntryId) {
        const searchTerms = [
          typeof values.kbArticle === 'string' ? values.kbArticle : '',
          typeof values.targetVersion === 'string' ? values.targetVersion : '',
          typeof values.releaseId === 'string' ? values.releaseId : '',
          cr.targetPolicyName,
        ]
          .map((t) => t.trim().toLowerCase())
          .filter(Boolean);

        const catalogPage = await graphClient.fetchAllPages<{
          id?: string;
          displayName?: string;
          '@odata.type'?: string;
        }>('/admin/windows/updates/catalog/entries', 5, { apiVersion: 'beta' });

        const matchedEntry = catalogPage.items.find((entry) => {
          if (!entry.id) return false;
          if (entry['@odata.type'] && entry['@odata.type'] !== expectedCatalogType) {
            return false;
          }
          const haystack = `${entry.id} ${entry.displayName || ''}`.toLowerCase();
          return searchTerms.some((term) => haystack.includes(term));
        });
        catalogEntryId = matchedEntry?.id?.trim() || '';
      }

      if (!catalogEntryId) {
        throw new GraphApiError(
          `Unable to resolve a verified Microsoft Update Catalog Entry ID for "${cr.targetPolicyName}". Supply catalogEntryId or ensure the update exists in /beta/admin/windows/updates/catalog/entries.`,
          422,
          'CATALOG_ENTRY_NOT_RESOLVED'
        );
      }

      // Resolve Entra device IDs from target security group (including nested groups) for audience targeting
      const memberDevices = await graphClient.fetchAllPages<{ id?: string; deviceId?: string }>(
        `/groups/${encodeURIComponent(targetAudienceGroupId)}/transitiveMembers/microsoft.graph.device?$select=id,deviceId`,
        10
      );
      const azureAdDeviceIds = Array.from(
        new Set(
          memberDevices.items
            .map((d) => (d.deviceId || d.id || '').trim())
            .filter(Boolean)
        )
      );

      if (azureAdDeviceIds.length === 0) {
        throw new GraphApiError(
          `Target Entra audience group "${targetAudienceGroupId}" contains zero Azure AD device IDs to target.`,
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

      try {
        await graphClient.request(
          `/admin/windows/updates/deployments/${encodeURIComponent(deploymentId)}/audience/updateAudienceById`,
          {
            method: 'POST',
            apiVersion: 'beta',
            body: {
              memberEntityType: 'microsoft.graph.windowsUpdates.azureADDevice',
              addMembers: azureAdDeviceIds,
            },
          }
        );

        await verifyWithConsistencyRetry(async () => {
          const verifiedDep = await graphClient.request<{
            id?: string;
            content?: { catalogEntry?: { id?: string } };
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
        });
      } catch (postCreateErr) {
        try {
          await graphClient.request(`/admin/windows/updates/deployments/${encodeURIComponent(deploymentId)}`, {
            method: 'DELETE',
            apiVersion: 'beta',
          });
        } catch {
          // Best-effort cleanup of untargeted deployment
        }
        throw postCreateErr;
      }

      const details = `Deployed & verified WUfB DS ${cr.changeType} "${cr.targetPolicyName}" (deployment ${deploymentId}, catalog ${catalogEntryId}, ${azureAdDeviceIds.length} targeted devices) via Microsoft Graph Beta.`;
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
