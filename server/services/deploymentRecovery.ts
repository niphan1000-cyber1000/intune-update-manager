import crypto from 'crypto';
import { isProductionEnvironment } from '../config/envValidation.ts';
import { repository } from '../db/repository.ts';
import type {
  AdminRole,
  AuditLogEntry,
  DataSourceMode,
  FeatureUpdatePolicy,
  PolicyChangeRequest,
  PolicyConflictWarning,
  UpdateRingPolicy,
} from '../types.ts';
import { getGraphIntegrationStatus } from './graphAdapter.ts';
import { GraphApiError, graphClient } from './graphClient.ts';
import {
  type GraphExecutionResult,
  verifyWufbDeploymentAndAudience,
} from './graphDeployer.ts';

export interface LockLeaseOptions {
  lockOwner?: string;
  ttlSeconds?: number;
  renewIntervalMs?: number;
}

export type LockLeaseResult<T> =
  | { acquired: false }
  | { acquired: true; result: T };

const DEFAULT_CR_LOCK_TTL_SECONDS = 180;
const DEFAULT_CR_LOCK_RENEW_MS = 45_000;

/**
 * Acquires a distributed PostgreSQL lease lock and renews it on a background heartbeat interval
 * so slow Microsoft Graph retries never cause lock expiration while this worker is still active.
 */
export async function withDistributedLockLease<T>(
  lockName: string,
  fn: () => Promise<T>,
  options: LockLeaseOptions = {}
): Promise<LockLeaseResult<T>> {
  const lockOwner = options.lockOwner || `${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const ttlSeconds = Math.max(1, options.ttlSeconds ?? DEFAULT_CR_LOCK_TTL_SECONDS);
  const renewIntervalMs = Math.max(
    5,
    options.renewIntervalMs ?? Math.min(DEFAULT_CR_LOCK_RENEW_MS, Math.floor((ttlSeconds * 1000) / 3))
  );

  const acquired = await repository.acquireDistributedLock(lockName, lockOwner, ttlSeconds);
  if (!acquired) {
    return { acquired: false };
  }

  let lockLost = false;
  const heartbeat = setInterval(() => {
    repository
      .acquireDistributedLock(lockName, lockOwner, ttlSeconds)
      .then((renewed) => {
        if (!renewed && !lockLost) {
          lockLost = true;
          repository
            .recordSystemEvent(
              'warning',
              'distributed-lock-lease',
              `Lease renewal failed for lock "${lockName}" (owner ${lockOwner}).`,
              { lockName, lockOwner, ttlSeconds }
            )
            .catch(() => undefined);
        }
      })
      .catch(() => undefined);
  }, renewIntervalMs);

  if (typeof heartbeat.unref === 'function') {
    heartbeat.unref();
  }

  try {
    const result = await fn();
    return { acquired: true, result };
  } finally {
    clearInterval(heartbeat);
    await repository.releaseDistributedLock(lockName, lockOwner).catch(() => undefined);
  }
}

export interface RecoveryActorContext {
  email: string;
  displayName: string;
  role: AdminRole;
  sourceIp?: string;
}

function buildServiceAuditEntry(
  actor: RecoveryActorContext,
  dataSource: DataSourceMode,
  entry: Omit<AuditLogEntry, 'id' | 'timestamp' | 'actorName' | 'actorEmail' | 'actorRole' | 'sourceIp' | 'dataSource'>
): AuditLogEntry {
  return {
    id: `aud-${crypto.randomBytes(4).toString('hex')}`,
    timestamp: new Date().toISOString(),
    actorName: actor.displayName,
    actorEmail: actor.email,
    actorRole: actor.role,
    sourceIp: actor.sourceIp || '127.0.0.1',
    dataSource,
    ...entry,
  };
}

export async function persistDeployedChangeRequestLocally(params: {
  cr: PolicyChangeRequest;
  deployResult: GraphExecutionResult;
  actor: RecoveryActorContext;
  idempotencyKey?: string;
  requestHash?: string;
  correlationId?: string;
  recoveryNotes?: string;
}): Promise<{ changeRequest: PolicyChangeRequest; conflicts: PolicyConflictWarning[] }> {
  const { cr, deployResult, actor, idempotencyKey, requestHash, correlationId, recoveryNotes } = params;
  const graphStatus = getGraphIntegrationStatus();
  const updateRings = await repository.listUpdateRings();
  const targetRing = cr.targetPolicyId ? updateRings.find((r) => r.id === cr.targetPolicyId) : undefined;
  const updatedCr: PolicyChangeRequest = structuredClone(cr);

  const conflicts = await repository.withAuditTransaction(async (tx) => {
    if (updatedCr.changeType === 'Modify Update Ring' && targetRing) {
      const nextRing: UpdateRingPolicy = { ...targetRing };
      updatedCr.previousSnapshot = updatedCr.previousSnapshot ?? { ...targetRing };
      if (typeof updatedCr.payload.featureUpdateDeferralDays === 'number') {
        nextRing.featureUpdateDeferralDays = updatedCr.payload.featureUpdateDeferralDays;
      }
      if (typeof updatedCr.payload.qualityUpdateDeferralDays === 'number') {
        nextRing.qualityUpdateDeferralDays = updatedCr.payload.qualityUpdateDeferralDays;
      }
      if (updatedCr.payload.status === 'Active' || updatedCr.payload.status === 'Paused') {
        nextRing.status = updatedCr.payload.status;
      }
      nextRing.lastModified = new Date().toISOString();
      nextRing.modifiedBy = actor.email;

      await repository.saveUpdateRing(nextRing, tx);
      await repository.addPolicyVersion(
        {
          policyId: nextRing.id,
          policyName: nextRing.name,
          snapshot: { ...nextRing },
          changedBy: nextRing.modifiedBy,
          changeRequestId: updatedCr.id,
        },
        tx
      );
    } else if (updatedCr.changeType === 'Create Update Ring') {
      const groups = await repository.listDeploymentGroups();
      const grp = groups.find((g) => g.tier === updatedCr.impact.targetGroup);
      const ringId =
        deployResult.graphPolicyId ||
        updatedCr.graphPolicyId ||
        updatedCr.targetPolicyId ||
        `ring-${crypto.randomBytes(4).toString('hex')}`;
      const createdRing: UpdateRingPolicy = {
        id: ringId,
        name: updatedCr.targetPolicyName,
        description: String(updatedCr.payload.description || 'Enterprise Windows Update ring'),
        apiPlane: 'Intune WUfB Ring API',
        deploymentGroup: updatedCr.impact.targetGroup,
        assignedGroupId:
          typeof updatedCr.payload.assignedGroupId === 'string' && updatedCr.payload.assignedGroupId
            ? updatedCr.payload.assignedGroupId
            : grp?.entraGroupId || 'aad-grp-002-production',
        qualityUpdateDeferralDays: Number(updatedCr.payload.qualityUpdateDeferralDays ?? 5),
        featureUpdateDeferralDays: Number(updatedCr.payload.featureUpdateDeferralDays ?? 0),
        deadlineForQualityUpdatesDays: Number(updatedCr.payload.deadlineForQualityUpdatesDays ?? 5),
        deadlineForFeatureUpdatesDays: Number(updatedCr.payload.deadlineForFeatureUpdatesDays ?? 14),
        gracePeriodDays: Number(updatedCr.payload.gracePeriodDays ?? 2),
        autoRestartBehavior:
          (updatedCr.payload.autoRestartBehavior as UpdateRingPolicy['autoRestartBehavior']) ||
          'Auto install and restart at maintenance time',
        activeHoursStart: String(updatedCr.payload.activeHoursStart || '08:00'),
        activeHoursEnd: String(updatedCr.payload.activeHoursEnd || '18:00'),
        allowWindows11Upgrade: updatedCr.payload.allowWindows11Upgrade !== false,
        status: 'Active',
        assignedDevices: grp?.deviceCount ?? 0,
        complianceRate: grp?.compliancePercent ?? 100,
        lastModified: new Date().toISOString(),
        modifiedBy: actor.email,
      };
      updatedCr.targetPolicyId = createdRing.id;
      await repository.saveUpdateRing(createdRing, tx);
      await repository.addPolicyVersion(
        {
          policyId: createdRing.id,
          policyName: createdRing.name,
          snapshot: { ...createdRing },
          changedBy: actor.email,
          changeRequestId: updatedCr.id,
        },
        tx
      );
    } else if (updatedCr.changeType === 'Create Feature Policy') {
      const groups = await repository.listDeploymentGroups();
      const grp = groups.find((g) => g.tier === updatedCr.impact.targetGroup);
      const policyId =
        deployResult.graphPolicyId ||
        updatedCr.graphPolicyId ||
        updatedCr.targetPolicyId ||
        `feat-${crypto.randomBytes(4).toString('hex')}`;
      updatedCr.targetPolicyId = policyId;
      await repository.saveFeaturePolicy(
        {
          id: policyId,
          name: updatedCr.targetPolicyName,
          description: String(updatedCr.payload.description || ''),
          apiPlane: 'WUfB Deployment Service (Graph)',
          targetVersion: String(updatedCr.payload.targetVersion || 'Windows 11, version 24H2'),
          rolloutMode: (updatedCr.payload.rolloutMode as FeatureUpdatePolicy['rolloutMode']) || 'Gradual Rollout',
          offerStartDate: String(updatedCr.payload.offerStartDate || new Date().toISOString().slice(0, 10)),
          assignedGroupId: grp?.entraGroupId || 'aad-grp-002-production',
          deploymentGroup: updatedCr.impact.targetGroup,
          status: 'Active',
          succeededCount: 0,
          inProgressCount: grp?.deviceCount ?? 0,
          failedCount: 0,
          lastModified: new Date().toISOString(),
        },
        tx
      );
    } else if (updatedCr.changeType === 'Create Quality Policy') {
      const groups = await repository.listDeploymentGroups();
      const grp = groups.find((g) => g.tier === updatedCr.impact.targetGroup);
      const policyId =
        deployResult.graphPolicyId ||
        updatedCr.graphPolicyId ||
        updatedCr.targetPolicyId ||
        `qual-${crypto.randomBytes(4).toString('hex')}`;
      updatedCr.targetPolicyId = policyId;
      await repository.saveQualityPolicy(
        {
          id: policyId,
          name: updatedCr.targetPolicyName,
          description: String(updatedCr.payload.description || ''),
          apiPlane: updatedCr.payload.expediteEnabled ? 'WUfB Deployment Service (Graph)' : 'Intune WUfB Ring API',
          releaseId: String(updatedCr.payload.releaseId || '2026.12 B'),
          kbArticle: String(updatedCr.payload.kbArticle || 'KB5053598'),
          expediteEnabled: Boolean(updatedCr.payload.expediteEnabled),
          daysUntilForcedReboot: Number(updatedCr.payload.daysUntilForcedReboot ?? 2),
          assignedGroupId: grp?.entraGroupId || 'aad-grp-001-pilot',
          deploymentGroup: updatedCr.impact.targetGroup,
          status: 'Active',
          installedCount: 0,
          pendingCount: grp?.deviceCount ?? 0,
          failedCount: 0,
          lastModified: new Date().toISOString(),
        },
        tx
      );
    } else if (updatedCr.changeType === 'Reassign Deployment Group') {
      const deviceId = String(updatedCr.payload.deviceId || '');
      const targetGroupId = String(updatedCr.payload.targetGroupId || '');
      if (deviceId && targetGroupId) {
        await repository.reassignDeviceGroup(deviceId, targetGroupId, tx);
      }
    }

    updatedCr.status = 'Deployed';
    updatedCr.deployedByEmail = actor.email;
    updatedCr.deployedAt = updatedCr.deployedAt || new Date().toISOString();
    updatedCr.graphPolicyId = deployResult.graphPolicyId || updatedCr.graphPolicyId || updatedCr.targetPolicyId;
    updatedCr.lastDeploymentError = undefined;
    if (recoveryNotes) {
      updatedCr.recoveryNotes = recoveryNotes;
    }
    if (idempotencyKey) {
      updatedCr.idempotencyKey = idempotencyKey;
    }

    await repository.updateChangeRequest(updatedCr, undefined, tx, {
      expectedStatuses: ['Deploying', 'Graph Applied'],
    });
    await repository.recordPolicyDeployment(
      {
        changeRequestId: updatedCr.id,
        policyId: updatedCr.graphPolicyId || updatedCr.targetPolicyId || updatedCr.id,
        apiPlane: updatedCr.impact.apiPlane,
        outcome: deployResult.outcome,
        details: recoveryNotes ? `${deployResult.details} (${recoveryNotes})` : deployResult.details,
        executedBy: actor.email,
      },
      tx
    );

    const conflictsAfter = await repository.detectPolicyConflicts();
    if (idempotencyKey && requestHash) {
      await repository.saveIdempotencyRecord(
        {
          idempotencyKey,
          operation: 'deploy-cr',
          resourceId: updatedCr.id,
          actorEmail: actor.email,
          requestHash,
          responseStatus: 200,
          responseBody: { changeRequest: updatedCr, conflicts: conflictsAfter },
        },
        tx
      );
    }

    return {
      result: conflictsAfter,
      audit: {
        entry: buildServiceAuditEntry(actor, graphStatus.activeMode, {
          action: recoveryNotes ? 'Reconciled Policy Deployment State' : 'Deployed Approved Policy Change',
          targetType: 'Update Ring',
          targetName: `${updatedCr.id}: ${updatedCr.targetPolicyName}`,
          result: 'Success',
          details:
            recoveryNotes ||
            `Applied approved configuration to ${updatedCr.impact.affectedDevicesCount} endpoints (${updatedCr.impact.targetGroup}).`,
        }),
        correlationId,
      },
    };
  });

  return { changeRequest: updatedCr, conflicts };
}

export async function persistRolledBackChangeRequestLocally(params: {
  cr: PolicyChangeRequest;
  actor: RecoveryActorContext;
  rollbackIdempotencyKey?: string;
  requestHash?: string;
  correlationId?: string;
  recoveryNotes?: string;
}): Promise<{ changeRequest: PolicyChangeRequest; conflicts: PolicyConflictWarning[] }> {
  const { cr, actor, rollbackIdempotencyKey, requestHash, correlationId, recoveryNotes } = params;
  const graphStatus = getGraphIntegrationStatus();
  const updateRings = await repository.listUpdateRings();
  const targetRing = cr.targetPolicyId ? updateRings.find((r) => r.id === cr.targetPolicyId) : undefined;
  const updatedCr: PolicyChangeRequest = structuredClone(cr);

  const conflicts = await repository.withAuditTransaction(async (tx) => {
    if (targetRing && updatedCr.previousSnapshot) {
      const revertedRing: UpdateRingPolicy = { ...targetRing };
      if (typeof updatedCr.previousSnapshot.featureUpdateDeferralDays === 'number') {
        revertedRing.featureUpdateDeferralDays = updatedCr.previousSnapshot.featureUpdateDeferralDays;
      }
      if (typeof updatedCr.previousSnapshot.qualityUpdateDeferralDays === 'number') {
        revertedRing.qualityUpdateDeferralDays = updatedCr.previousSnapshot.qualityUpdateDeferralDays;
      }
      if (updatedCr.previousSnapshot.status === 'Active' || updatedCr.previousSnapshot.status === 'Paused') {
        revertedRing.status = updatedCr.previousSnapshot.status;
      }
      revertedRing.lastModified = new Date().toISOString();
      revertedRing.modifiedBy = actor.email;

      await repository.saveUpdateRing(revertedRing, tx);
      await repository.addPolicyVersion(
        {
          policyId: revertedRing.id,
          policyName: revertedRing.name,
          snapshot: { ...revertedRing },
          changedBy: revertedRing.modifiedBy,
          changeRequestId: `${updatedCr.id}-rollback`,
        },
        tx
      );
    }

    updatedCr.status = 'Rolled Back';
    if (rollbackIdempotencyKey) {
      updatedCr.rollbackIdempotencyKey = rollbackIdempotencyKey;
    }
    updatedCr.rolledBackAt = updatedCr.rolledBackAt || new Date().toISOString();
    updatedCr.rollbackNotes =
      'Intune policy configuration reverted to pre-change snapshot. Note: OS-level updates already installed on endpoints require separate WUfB uninstall/recovery remediation.';
    updatedCr.lastDeploymentError = undefined;
    if (recoveryNotes) {
      updatedCr.recoveryNotes = recoveryNotes;
    }

    await repository.updateChangeRequest(updatedCr, undefined, tx, {
      expectedStatuses: ['Rolling Back', 'Rollback Applied'],
    });
    await repository.recordPolicyDeployment(
      {
        changeRequestId: updatedCr.id,
        policyId: updatedCr.targetPolicyId || updatedCr.id,
        apiPlane: updatedCr.impact.apiPlane,
        outcome: 'Rolled Back',
        details: recoveryNotes ? `${updatedCr.rollbackNotes} (${recoveryNotes})` : updatedCr.rollbackNotes,
        executedBy: actor.email,
      },
      tx
    );

    const conflictsAfter = await repository.detectPolicyConflicts();
    if (rollbackIdempotencyKey && requestHash) {
      await repository.saveIdempotencyRecord(
        {
          idempotencyKey: rollbackIdempotencyKey,
          operation: 'rollback-cr',
          resourceId: updatedCr.id,
          actorEmail: actor.email,
          requestHash,
          responseStatus: 200,
          responseBody: { changeRequest: updatedCr, conflicts: conflictsAfter },
        },
        tx
      );
    }

    return {
      result: conflictsAfter,
      audit: {
        entry: buildServiceAuditEntry(actor, graphStatus.activeMode, {
          action: recoveryNotes ? 'Reconciled Policy Rollback State' : 'Rolled Back Policy Configuration',
          targetType: 'Update Ring',
          targetName: `${updatedCr.id}: ${updatedCr.targetPolicyName}`,
          result: 'Success',
          details: recoveryNotes || updatedCr.rollbackNotes,
        }),
        correlationId,
      },
    };
  });

  return { changeRequest: updatedCr, conflicts };
}

interface GraphRingPayload {
  id?: string;
  displayName?: string;
  qualityUpdatesDeferralPeriodInDays?: number;
  featureUpdatesDeferralPeriodInDays?: number;
  deadlineForQualityUpdatesInDays?: number;
  deadlineGracePeriodInDays?: number;
  qualityUpdatesPaused?: boolean;
}

function ringMatchesExpectedValues(ring: GraphRingPayload, values: Record<string, unknown>): boolean {
  let comparedAny = false;
  if (typeof values.qualityUpdateDeferralDays === 'number') {
    comparedAny = true;
    if (ring.qualityUpdatesDeferralPeriodInDays !== values.qualityUpdateDeferralDays) return false;
  }
  if (typeof values.featureUpdateDeferralDays === 'number') {
    comparedAny = true;
    if (ring.featureUpdatesDeferralPeriodInDays !== values.featureUpdateDeferralDays) return false;
  }
  if (typeof values.deadlineForQualityUpdatesDays === 'number') {
    comparedAny = true;
    if (ring.deadlineForQualityUpdatesInDays !== values.deadlineForQualityUpdatesDays) return false;
  }
  if (typeof values.gracePeriodDays === 'number') {
    comparedAny = true;
    if (ring.deadlineGracePeriodInDays !== values.gracePeriodDays) return false;
  }
  if (typeof values.status === 'string') {
    comparedAny = true;
    const expectedPaused = values.status === 'Paused';
    if (typeof ring.qualityUpdatesPaused === 'boolean' && ring.qualityUpdatesPaused !== expectedPaused) {
      return false;
    }
  }
  return comparedAny;
}

async function probeDeployOnGraphReadOnly(cr: PolicyChangeRequest): Promise<{
  applied: boolean;
  graphPolicyId?: string;
  reason: string;
}> {
  const requestedMode = (process.env.INTUNE_DATA_SOURCE || 'mock').toLowerCase();
  const requireLiveGraph = requestedMode === 'graph' || isProductionEnvironment();

  if (!requireLiveGraph && !graphClient.isEntraConfigured()) {
    return {
      applied: false,
      reason: 'Worker interrupted during mock-mode deployment before completion; safe to retry.',
    };
  }

  if (cr.changeType === 'Modify Update Ring' && cr.targetPolicyId) {
    const ring = await graphClient.request<GraphRingPayload>(
      `/deviceManagement/deviceConfigurations/${encodeURIComponent(cr.targetPolicyId)}`
    );
    const matchesTarget = ringMatchesExpectedValues(ring, cr.payload);
    return matchesTarget
      ? {
          applied: true,
          graphPolicyId: cr.targetPolicyId,
          reason: `Verified live Microsoft Graph ring ${cr.targetPolicyId} matches CR payload; completing local state.`,
        }
      : {
          applied: false,
          reason: `Live Microsoft Graph ring ${cr.targetPolicyId} does not reflect CR payload; safe to retry deployment.`,
        };
  }

  if (cr.changeType === 'Create Update Ring') {
    if (cr.graphPolicyId) {
      try {
        const ring = await graphClient.request<GraphRingPayload>(
          `/deviceManagement/deviceConfigurations/${encodeURIComponent(cr.graphPolicyId)}`
        );
        if (ring?.id === cr.graphPolicyId) {
          return {
            applied: true,
            graphPolicyId: ring.id,
            reason: `Confirmed created ring ${ring.id} on Microsoft Graph; completing local state without duplicate creation.`,
          };
        }
      } catch (err) {
        if (!(err instanceof GraphApiError && err.status === 404)) throw err;
      }
    }

    const escapedDisplayName = cr.targetPolicyName.replace(/'/g, "''");
    const list = await graphClient.request<{ value?: GraphRingPayload[] }>(
      `/deviceManagement/deviceConfigurations?$filter=displayName eq '${encodeURIComponent(escapedDisplayName)}'&$select=id,displayName`
    );
    const match = (list.value || []).find((r) => r.displayName === cr.targetPolicyName);
    if (match?.id) {
      return {
        applied: true,
        graphPolicyId: match.id,
        reason: `Located existing Microsoft Graph ring "${cr.targetPolicyName}" (${match.id}); prevented duplicate creation.`,
      };
    }
    return {
      applied: false,
      reason: `Ring "${cr.targetPolicyName}" was not found on Microsoft Graph; safe to retry creation.`,
    };
  }

  if (cr.changeType === 'Create Feature Policy' || cr.changeType === 'Create Quality Policy') {
    if (cr.graphPolicyId) {
      try {
        const expectedCatalogType =
          cr.changeType === 'Create Quality Policy'
            ? '#microsoft.graph.windowsUpdates.qualityUpdateCatalogEntry'
            : '#microsoft.graph.windowsUpdates.featureUpdateCatalogEntry';
        const expectedCatalogId =
          typeof cr.payload.catalogEntryId === 'string' && cr.payload.catalogEntryId.trim()
            ? cr.payload.catalogEntryId.trim()
            : undefined;
        const verified = await verifyWufbDeploymentAndAudience({
          deploymentId: cr.graphPolicyId,
          expectedCatalogEntryId: expectedCatalogId,
          expectedCatalogType,
        });
        return {
          applied: true,
          graphPolicyId: verified.deploymentId,
          reason: `Confirmed WUfB deployment ${verified.deploymentId} (catalog ${verified.catalogEntryId || 'verified'}, ${verified.verifiedMemberIds.length} audience devices, state=${verified.lifecycleState}) on Microsoft Graph; completing local state.`,
        };
      } catch (err) {
        if (!(err instanceof GraphApiError && (err.status === 404 || err.graphCode === 'GRAPH_VERIFICATION_FAILED'))) {
          throw err;
        }
      }
    }
    return {
      applied: false,
      reason: `WUfB deployment "${cr.targetPolicyName}" could not verify both deployment content and assigned audience on Graph; safe to retry.`,
    };
  }

  return {
    applied: false,
    reason: 'Interrupted deployment had no confirmed remote Graph checkpoint; safe to retry.',
  };
}

export interface ReconcileResult {
  reconciled: boolean;
  outcome:
    | 'completed-deploy'
    | 'marked-deploy-failed'
    | 'completed-rollback'
    | 'marked-rollback-failed'
    | 'no-op';
  changeRequest: PolicyChangeRequest;
  conflicts?: PolicyConflictWarning[];
}

export async function reconcileSingleChangeRequest(
  crId: string,
  actor: RecoveryActorContext,
  correlationId?: string
): Promise<ReconcileResult | null> {
  const cr = await repository.getChangeRequest(crId);
  if (!cr) return null;

  if (cr.status === 'Graph Applied') {
    const deployResult: GraphExecutionResult = {
      executedOnGraph: true,
      verifiedOnGraph: true,
      outcome: 'Succeeded',
      graphPolicyId: cr.graphPolicyId || cr.targetPolicyId,
      details: `Reconciled pre-applied Microsoft Graph policy state (${cr.graphPolicyId || cr.targetPolicyId || cr.id}).`,
    };
    const { changeRequest, conflicts } = await persistDeployedChangeRequestLocally({
      cr,
      deployResult,
      actor,
      idempotencyKey: cr.idempotencyKey,
      correlationId,
      recoveryNotes: 'Reconciled Graph Applied checkpoint into PostgreSQL without re-running Graph mutation.',
    });
    return { reconciled: true, outcome: 'completed-deploy', changeRequest, conflicts };
  }

  if (cr.status === 'Rollback Applied') {
    const { changeRequest, conflicts } = await persistRolledBackChangeRequestLocally({
      cr,
      actor,
      rollbackIdempotencyKey: cr.rollbackIdempotencyKey,
      correlationId,
      recoveryNotes: 'Reconciled Rollback Applied checkpoint into PostgreSQL without re-running Graph rollback.',
    });
    return { reconciled: true, outcome: 'completed-rollback', changeRequest, conflicts };
  }

  if (cr.status === 'Deploying') {
    const probe = await probeDeployOnGraphReadOnly(cr);
    if (probe.applied) {
      const patchedCr: PolicyChangeRequest = {
        ...cr,
        graphPolicyId: probe.graphPolicyId || cr.graphPolicyId || cr.targetPolicyId,
        graphAppliedAt: cr.graphAppliedAt || new Date().toISOString(),
      };
      const deployResult: GraphExecutionResult = {
        executedOnGraph: true,
        verifiedOnGraph: true,
        outcome: 'Succeeded',
        graphPolicyId: patchedCr.graphPolicyId,
        details: probe.reason,
      };
      const { changeRequest, conflicts } = await persistDeployedChangeRequestLocally({
        cr: patchedCr,
        deployResult,
        actor,
        idempotencyKey: cr.idempotencyKey,
        correlationId,
        recoveryNotes: probe.reason,
      });
      return { reconciled: true, outcome: 'completed-deploy', changeRequest, conflicts };
    }

    const failedCr: PolicyChangeRequest = {
      ...cr,
      status: 'Deployment Failed',
      lastDeploymentError: probe.reason,
      recoveryNotes: probe.reason,
    };
    await repository.updateChangeRequest(failedCr, undefined, null, {
      expectedStatuses: ['Deploying'],
    });
    await repository.recordSystemEvent('warning', 'deployment-reconciliation', probe.reason, {
      changeRequestId: cr.id,
      previousStatus: cr.status,
      newStatus: 'Deployment Failed',
    });
    return { reconciled: true, outcome: 'marked-deploy-failed', changeRequest: failedCr };
  }

  if (cr.status === 'Rolling Back') {
    const requestedMode = (process.env.INTUNE_DATA_SOURCE || 'mock').toLowerCase();
    const requireLiveGraph = requestedMode === 'graph' || isProductionEnvironment();
    let rolledBackRemotely = false;
    let reason = 'Worker interrupted during rollback before confirmation; safe to retry rollback.';

    if ((requireLiveGraph || graphClient.isEntraConfigured()) && cr.targetPolicyId && cr.previousSnapshot) {
      const ring = await graphClient.request<GraphRingPayload>(
        `/deviceManagement/deviceConfigurations/${encodeURIComponent(cr.targetPolicyId)}`
      );
      if (ringMatchesExpectedValues(ring, cr.previousSnapshot)) {
        rolledBackRemotely = true;
        reason = `Verified live Microsoft Graph ring ${cr.targetPolicyId} matches pre-change snapshot; completing rollback locally.`;
      }
    }

    if (rolledBackRemotely) {
      const { changeRequest, conflicts } = await persistRolledBackChangeRequestLocally({
        cr,
        actor,
        rollbackIdempotencyKey: cr.rollbackIdempotencyKey,
        correlationId,
        recoveryNotes: reason,
      });
      return { reconciled: true, outcome: 'completed-rollback', changeRequest, conflicts };
    }

    const failedRollbackCr: PolicyChangeRequest = {
      ...cr,
      status: 'Rollback Failed',
      lastDeploymentError: reason,
      recoveryNotes: reason,
    };
    await repository.updateChangeRequest(failedRollbackCr, undefined, null, {
      expectedStatuses: ['Rolling Back'],
    });
    return { reconciled: true, outcome: 'marked-rollback-failed', changeRequest: failedRollbackCr };
  }

  return { reconciled: false, outcome: 'no-op', changeRequest: cr };
}

export async function reconcileStuckChangeRequests(
  actor: RecoveryActorContext = {
    email: 'system-reconciler@intune-update-manager.local',
    displayName: 'Deployment Recovery Reconciler',
    role: 'Global Update Administrator',
  }
): Promise<{ inspected: number; reconciled: number; errors: number }> {
  const candidates = await repository.listChangeRequestsNeedingRecovery();
  let reconciled = 0;
  let errors = 0;

  for (const candidate of candidates) {
    const lockName = `cr-mutation:${candidate.id}`;
    const lockActive = await repository.isDistributedLockActive(lockName).catch(() => true);
    if (lockActive) {
      continue;
    }

    try {
      const lease = await withDistributedLockLease(lockName, () =>
        reconcileSingleChangeRequest(candidate.id, actor)
      );
      if (lease.acquired && lease.result?.reconciled) {
        reconciled += 1;
      }
    } catch (err) {
      errors += 1;
      const msg = err instanceof Error ? err.message : String(err);
      await repository
        .recordSystemEvent(
          'error',
          'deployment-reconciliation',
          `Failed startup/background reconciliation for change request ${candidate.id}: ${msg}`,
          { changeRequestId: candidate.id, status: candidate.status }
        )
        .catch(() => undefined);
    }
  }

  return { inspected: candidates.length, reconciled, errors };
}
