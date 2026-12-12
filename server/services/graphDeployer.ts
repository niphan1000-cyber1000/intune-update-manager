import { isProductionEnvironment } from '../config/envValidation.ts';
import { repository } from '../db/repository.ts';
import type { PolicyChangeRequest, UpdateRingPolicy } from '../types.ts';
import { GraphApiError, graphClient } from './graphClient.ts';

/**
 * Live Microsoft Graph Policy Deployment & Rollback Dispatcher
 * Routes changes cleanly across the two Microsoft update planes:
 * - Intune Device Management: /deviceManagement/deviceConfigurations
 * - Windows Update for Business DS: /admin/windows/updates/deployments
 */

export class UnsupportedGraphOperationError extends Error {
  readonly status = 501;
  readonly code = 'GRAPH_OPERATION_UNSUPPORTED';

  constructor(message: string) {
    super(message);
    this.name = 'UnsupportedGraphOperationError';
  }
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

export async function executePolicyChangeOnGraph(
  cr: PolicyChangeRequest,
  actorEmail: string,
  targetRing?: UpdateRingPolicy,
  isRollback = false
): Promise<{ executedOnGraph: boolean; outcome: 'Succeeded' | 'Simulated (Mock Mode)'; details: string }> {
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
    return { executedOnGraph: false, outcome: 'Simulated (Mock Mode)', details };
  }

  if (!graphClient.isEntraConfigured()) {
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

      const details = `Rolled back Intune WUfB Update Ring ${cr.targetPolicyId} via Microsoft Graph.`;
      await repository.recordPolicyDeployment({
        changeRequestId: cr.id,
        policyId: cr.targetPolicyId,
        apiPlane: 'Intune WUfB Ring API',
        outcome: 'Rolled Back',
        details,
        executedBy: actorEmail,
      });
      return { executedOnGraph: true, outcome: 'Succeeded', details };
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

      const details = `Patched Intune WUfB Update Ring ${cr.targetPolicyId} via Microsoft Graph.`;
      await repository.recordPolicyDeployment({
        changeRequestId: cr.id,
        policyId: cr.targetPolicyId,
        apiPlane: 'Intune WUfB Ring API',
        outcome: 'Succeeded',
        details,
        executedBy: actorEmail,
      });
      return { executedOnGraph: true, outcome: 'Succeeded', details };
    }

    if (cr.changeType === 'Create Update Ring' && values) {
      await graphClient.request('/deviceManagement/deviceConfigurations', {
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
      const details = `Created Intune WUfB Update Ring "${cr.targetPolicyName}" via Microsoft Graph.`;
      await repository.recordPolicyDeployment({
        changeRequestId: cr.id,
        policyId: cr.targetPolicyId || cr.id,
        apiPlane: 'Intune WUfB Ring API',
        outcome: 'Succeeded',
        details,
        executedBy: actorEmail,
      });
      return { executedOnGraph: true, outcome: 'Succeeded', details };
    }

    if ((cr.changeType === 'Create Feature Policy' || cr.changeType === 'Create Quality Policy') && values) {
      await graphClient.request('/admin/windows/updates/deployments', {
        method: 'POST',
        body: {
          content: {
            '@odata.type': '#microsoft.graph.windowsUpdates.catalogContent',
            catalogEntry: {
              '@odata.type':
                cr.changeType === 'Create Quality Policy'
                  ? '#microsoft.graph.windowsUpdates.qualityUpdateCatalogEntry'
                  : '#microsoft.graph.windowsUpdates.featureUpdateCatalogEntry',
              displayName: cr.targetPolicyName,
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
      const details = `Deployed WUfB DS ${cr.changeType} "${cr.targetPolicyName}" via Microsoft Graph.`;
      await repository.recordPolicyDeployment({
        changeRequestId: cr.id,
        policyId: cr.targetPolicyId || cr.id,
        apiPlane: 'WUfB Deployment Service (Graph)',
        outcome: 'Succeeded',
        details,
        executedBy: actorEmail,
      });
      return { executedOnGraph: true, outcome: 'Succeeded', details };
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
