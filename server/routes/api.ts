import crypto from 'crypto';
import express, { type Request, type Response } from 'express';
import {
  detectPolicyConflicts,
  mockStore,
  recomputeDerivedMetrics,
} from '../data/mockIntuneStore.ts';
import {
  createSessionForMember,
  extractBearerToken,
  requireAuth,
  requireRole,
  revokeSession,
  type AuthenticatedRequest,
} from '../middleware/auth.ts';
import { getGraphIntegrationStatus } from '../services/graphAdapter.ts';
import { buildXlsxBuffer } from '../services/xlsxBuilder.ts';
import type {
  AdminRole,
  AuditLogEntry,
  DeploymentGroupType,
  DriverUpdatePolicy,
  FeatureUpdatePolicy,
  QualityUpdatePolicy,
  UpdateRingPolicy,
} from '../types.ts';

export const apiRouter = express.Router();

function getClientIp(req: Request): string {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.length > 0) {
    return fwd.split(',')[0].trim();
  }
  return req.ip || '127.0.0.1';
}

function appendAuditLog(
  req: AuthenticatedRequest,
  entry: Omit<AuditLogEntry, 'id' | 'timestamp' | 'actorName' | 'actorEmail' | 'actorRole' | 'sourceIp' | 'dataSource'>
): AuditLogEntry {
  const graphStatus = getGraphIntegrationStatus();
  const actor = req.sessionUser ?? {
    displayName: 'System',
    email: 'system@contoso-th.com',
    role: 'Global Update Administrator' as AdminRole,
  };

  const log: AuditLogEntry = {
    id: `aud-${crypto.randomBytes(4).toString('hex')}`,
    timestamp: new Date().toISOString(),
    actorName: actor.displayName,
    actorEmail: actor.email,
    actorRole: actor.role,
    sourceIp: getClientIp(req),
    dataSource: graphStatus.activeMode,
    ...entry,
  };

  mockStore.auditLogs.unshift(log);
  if (mockStore.auditLogs.length > 250) {
    mockStore.auditLogs.pop();
  }
  return log;
}

function buildMeta() {
  const graphStatus = getGraphIntegrationStatus();
  return {
    dataSource: graphStatus.activeMode,
    readOnlyDemoMode: mockStore.settings.readOnlyDemoMode,
    disclaimer: graphStatus.disclaimer,
    generatedAt: new Date().toISOString(),
  };
}

function enforceWriteSafeguards(
  req: AuthenticatedRequest,
  res: Response,
  targetType: AuditLogEntry['targetType'],
  targetName: string,
  actionLabel: string
): boolean {
  if (mockStore.settings.readOnlyDemoMode) {
    appendAuditLog(req, {
      action: actionLabel,
      targetType,
      targetName,
      result: 'Blocked (Read-Only)',
      details: 'Write blocked because Global Read-Only Demonstration Mode is enabled.',
    });
    res.status(403).json({
      error:
        'Read-Only Demonstration Mode is active. Disable Read-Only Mode in Administration -> Settings (requires Global Update Administrator role) to test sandbox policy changes.',
      code: 'READ_ONLY_MODE_ACTIVE',
    });
    return false;
  }

  if (mockStore.settings.requireChangeConfirmation && req.body?.confirmed !== true) {
    res.status(400).json({
      error: 'Explicit administrative confirmation is required before applying policy modifications.',
      code: 'CONFIRMATION_REQUIRED',
    });
    return false;
  }

  return true;
}

/* ===========================
   AUTHENTICATION & SESSION
   =========================== */

apiRouter.post('/auth/demo-login', (req: Request, res: Response) => {
  const requestedMemberId = typeof req.body?.memberId === 'string' ? req.body.memberId : 'usr-001';
  const validMember = mockStore.rbacMembers.find((m) => m.id === requestedMemberId);
  const memberId = validMember ? validMember.id : mockStore.rbacMembers[0].id;
  const { token, user } = createSessionForMember(memberId);

  const authReq = req as AuthenticatedRequest;
  authReq.sessionUser = user;
  appendAuditLog(authReq, {
    action: 'Signed in (Phase 1 Entra ID Demo Session)',
    targetType: 'Authentication',
    targetName: user.email,
    result: 'Success',
    details: `Established least-privilege session with role ${user.role}.`,
  });

  res.json({
    token,
    user,
    availableProfiles: mockStore.rbacMembers.map((m) => ({
      id: m.id,
      displayName: m.displayName,
      email: m.email,
      role: m.role,
      department: m.department,
    })),
    meta: buildMeta(),
  });
});

apiRouter.get('/auth/session', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  res.json({
    user: req.sessionUser,
    availableProfiles: mockStore.rbacMembers.map((m) => ({
      id: m.id,
      displayName: m.displayName,
      email: m.email,
      role: m.role,
      department: m.department,
    })),
    meta: buildMeta(),
  });
});

apiRouter.post('/auth/logout', (req: Request, res: Response) => {
  const token = extractBearerToken(req);
  revokeSession(token);
  res.json({ ok: true });
});

/* ===========================
   SYSTEM STATUS & SETTINGS
   =========================== */

apiRouter.get('/system/status', requireAuth, (_req: AuthenticatedRequest, res: Response) => {
  res.json({
    graph: getGraphIntegrationStatus(),
    settings: mockStore.settings,
    meta: buildMeta(),
  });
});

apiRouter.patch(
  '/system/settings',
  requireAuth,
  (req: AuthenticatedRequest, res: Response) => {
    if (req.sessionUser?.role !== 'Global Update Administrator') {
      appendAuditLog(req, {
        action: 'Attempted System Settings Update',
        targetType: 'System Setting',
        targetName: 'Application Safeguards',
        result: 'Denied (RBAC)',
        details: `Role ${req.sessionUser?.role} is not permitted to modify system-wide safeguards.`,
      });
      res.status(403).json({ error: 'Only Global Update Administrators can change system safeguards.' });
      return;
    }

    const body = req.body ?? {};
    const updates: string[] = [];

    if (typeof body.readOnlyDemoMode === 'boolean') {
      mockStore.settings.readOnlyDemoMode = body.readOnlyDemoMode;
      updates.push(`readOnlyDemoMode=${body.readOnlyDemoMode}`);
    }
    if (typeof body.requireChangeConfirmation === 'boolean') {
      mockStore.settings.requireChangeConfirmation = body.requireChangeConfirmation;
      updates.push(`requireChangeConfirmation=${body.requireChangeConfirmation}`);
    }
    if (typeof body.autoDetectApiOverlap === 'boolean') {
      mockStore.settings.autoDetectApiOverlap = body.autoDetectApiOverlap;
      updates.push(`autoDetectApiOverlap=${body.autoDetectApiOverlap}`);
    }
    if (typeof body.complianceSlaTargetPercent === 'number' && body.complianceSlaTargetPercent >= 50 && body.complianceSlaTargetPercent <= 100) {
      mockStore.settings.complianceSlaTargetPercent = Math.round(body.complianceSlaTargetPercent);
      updates.push(`complianceSlaTargetPercent=${mockStore.settings.complianceSlaTargetPercent}`);
    }
    if (typeof body.staleDeviceThresholdDays === 'number' && body.staleDeviceThresholdDays >= 14 && body.staleDeviceThresholdDays <= 180) {
      mockStore.settings.staleDeviceThresholdDays = Math.round(body.staleDeviceThresholdDays);
      updates.push(`staleDeviceThresholdDays=${mockStore.settings.staleDeviceThresholdDays}`);
    }

    appendAuditLog(req, {
      action: 'Updated System Settings',
      targetType: 'System Setting',
      targetName: 'Application Safeguards',
      result: 'Success',
      details: updates.length > 0 ? `Modified: ${updates.join(', ')}` : 'No changes applied.',
    });

    res.json({ settings: mockStore.settings, meta: buildMeta() });
  }
);

/* ===========================
   DASHBOARD OVERVIEW
   =========================== */

apiRouter.get('/dashboard/overview', requireAuth, (_req: AuthenticatedRequest, res: Response) => {
  recomputeDerivedMetrics();
  const devices = mockStore.devices;
  const totalDevices = devices.length;
  const upToDate = devices.filter((d) => d.updateStatus === 'Up to date').length;
  const pendingUpdates = devices.filter(
    (d) =>
      d.updateStatus === 'Downloading' ||
      d.updateStatus === 'Pending install' ||
      d.updateStatus === 'Pending restart'
  ).length;
  const failedUpdates = devices.filter((d) => d.updateStatus === 'Failed').length;
  const staleDevices = devices.filter((d) => d.updateStatus === 'Stale (>90d)').length;
  const compliantDevices = devices.filter((d) => d.complianceStatus === 'Compliant').length;
  const compliancePercentage = totalDevices > 0 ? Number(((compliantDevices / totalDevices) * 100).toFixed(1)) : 0;
  const win11EligibleCount = devices.filter((d) => d.windowsEdition.startsWith('Windows 10') && d.windows11Eligible).length;

  // Intune Admin Center "Security update status" breakdown
  const securityBreakdown = [
    { key: 'Critical', count: devices.filter((d) => d.securityState === 'Critical').length, color: '#DC2626' },
    { key: 'Exposed', count: devices.filter((d) => d.securityState === 'Exposed').length, color: '#D97706' },
    { key: 'Current', count: devices.filter((d) => d.securityState === 'Current').length, color: '#16A34A' },
    { key: 'Unknown build', count: devices.filter((d) => d.securityState === 'Unknown build').length, color: '#64748B' },
    {
      key: 'Not checked in 90+ days',
      count: devices.filter((d) => d.securityState === 'Not checked in 90+ days').length,
      color: '#94A3B8',
    },
  ].map((item) => ({
    ...item,
    percent: totalDevices > 0 ? Number(((item.count / totalDevices) * 100).toFixed(1)) : 0,
  }));

  // Windows Version Distribution
  const versionMap = new Map<string, number>();
  for (const d of devices) {
    const label = `${d.windowsEdition.startsWith('Windows 11') ? 'Win 11' : 'Win 10'} ${d.windowsVersion}`;
    versionMap.set(label, (versionMap.get(label) ?? 0) + 1);
  }
  const versionDistribution = Array.from(versionMap.entries()).map(([version, count]) => ({
    version,
    count,
    percent: Number(((count / totalDevices) * 100).toFixed(1)),
  }));

  // Feature Update Readiness
  const featureCompliance = [
    { name: 'On Target Version', value: devices.filter((d) => d.windowsVersion === d.targetVersion).length, color: '#0284C7' },
    { name: 'Upgrade In Progress', value: devices.filter((d) => d.windowsVersion !== d.targetVersion && d.updateStatus !== 'Failed' && d.updateStatus !== 'Stale (>90d)').length, color: '#D97706' },
    { name: 'Blocked / Failed / Stale', value: devices.filter((d) => d.windowsVersion !== d.targetVersion && (d.updateStatus === 'Failed' || d.updateStatus === 'Stale (>90d)')).length, color: '#DC2626' },
  ];

  // 8-week deployment compliance trend
  const deploymentTrends = [
    { week: 'Oct 22', compliant: 78.4, upToDate: 74.2, failed: 7.1 },
    { week: 'Oct 29', compliant: 82.1, upToDate: 79.0, failed: 6.4 },
    { week: 'Nov 05', compliant: 86.5, upToDate: 84.3, failed: 4.8 },
    { week: 'Nov 12', compliant: 71.2, upToDate: 66.8, failed: 8.2 },
    { week: 'Nov 19', compliant: 85.7, upToDate: 82.1, failed: 5.4 },
    { week: 'Nov 26', compliant: 91.0, upToDate: 89.3, failed: 3.6 },
    { week: 'Dec 03', compliant: 92.8, upToDate: 91.4, failed: 3.1 },
    {
      week: 'Dec 10',
      compliant: compliancePercentage,
      upToDate: Number(((upToDate / totalDevices) * 100).toFixed(1)),
      failed: Number(((failedUpdates / totalDevices) * 100).toFixed(1)),
    },
  ];

  const activeAlertsCount = mockStore.notifications.filter((n) => !n.acknowledged).length;

  res.json({
    kpis: {
      totalDevices,
      upToDate,
      pendingUpdates,
      failedUpdates,
      staleDevices,
      compliantDevices,
      compliancePercentage,
      slaTargetPercent: mockStore.settings.complianceSlaTargetPercent,
      win11EligibleCount,
      activeAlertsCount,
    },
    securityBreakdown,
    versionDistribution,
    featureCompliance,
    deploymentTrends,
    ringSummaries: mockStore.deploymentGroups,
    policyConflicts: detectPolicyConflicts(),
    recentAlerts: mockStore.notifications.slice(0, 4),
    meta: buildMeta(),
  });
});

/* ===========================
   DEVICE INVENTORY
   =========================== */

apiRouter.get('/devices', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const search = typeof req.query.search === 'string' ? req.query.search.trim().toLowerCase() : '';
  const updateStatus = typeof req.query.updateStatus === 'string' ? req.query.updateStatus : 'all';
  const complianceStatus = typeof req.query.complianceStatus === 'string' ? req.query.complianceStatus : 'all';
  const deploymentGroup = typeof req.query.deploymentGroup === 'string' ? req.query.deploymentGroup : 'all';
  const osVersion = typeof req.query.osVersion === 'string' ? req.query.osVersion : 'all';

  let filtered = mockStore.devices;

  if (search) {
    filtered = filtered.filter(
      (d) =>
        d.deviceName.toLowerCase().includes(search) ||
        d.deviceId.toLowerCase().includes(search) ||
        d.assignedUser.toLowerCase().includes(search) ||
        d.userPrincipalName.toLowerCase().includes(search) ||
        d.department.toLowerCase().includes(search) ||
        d.osBuild.toLowerCase().includes(search)
    );
  }
  if (updateStatus !== 'all') {
    filtered = filtered.filter((d) => d.updateStatus === updateStatus);
  }
  if (complianceStatus !== 'all') {
    filtered = filtered.filter((d) => d.complianceStatus === complianceStatus);
  }
  if (deploymentGroup !== 'all') {
    filtered = filtered.filter((d) => d.deploymentGroup === deploymentGroup);
  }
  if (osVersion !== 'all') {
    filtered = filtered.filter((d) => d.windowsVersion === osVersion);
  }

  res.json({
    devices: filtered,
    totalCount: mockStore.devices.length,
    filteredCount: filtered.length,
    meta: buildMeta(),
  });
});

apiRouter.get('/devices/:id', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const device = mockStore.devices.find((d) => d.id === req.params.id);
  if (!device) {
    res.status(404).json({ error: 'Device not found in inventory.' });
    return;
  }
  res.json({ device, meta: buildMeta() });
});

/* ===========================
   UPDATE POLICIES & RINGS
   =========================== */

apiRouter.get('/policies', requireAuth, (_req: AuthenticatedRequest, res: Response) => {
  recomputeDerivedMetrics();
  res.json({
    updateRings: mockStore.updateRings,
    featurePolicies: mockStore.featurePolicies,
    qualityPolicies: mockStore.qualityPolicies,
    driverPolicies: mockStore.driverPolicies,
    conflicts: detectPolicyConflicts(),
    groups: mockStore.deploymentGroups,
    meta: buildMeta(),
  });
});

apiRouter.post(
  '/policies/rings',
  requireAuth,
  requireRole(['Global Update Administrator', 'Intune Policy Operator']),
  (req: AuthenticatedRequest, res: Response) => {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (name.length < 3 || name.length > 140) {
      res.status(400).json({ error: 'Ring name must be between 3 and 140 characters.' });
      return;
    }

    if (!enforceWriteSafeguards(req, res, 'Update Ring', name, 'Create Update Ring Policy')) return;

    const deploymentGroup: DeploymentGroupType =
      req.body.deploymentGroup === 'Pilot' ||
      req.body.deploymentGroup === 'Production' ||
      req.body.deploymentGroup === 'Critical Systems'
        ? req.body.deploymentGroup
        : 'Production';

    const matchedGroup = mockStore.deploymentGroups.find((g) => g.tier === deploymentGroup);
    const qualityDeferral = Math.min(30, Math.max(0, Number(req.body.qualityUpdateDeferralDays ?? 5)));
    const featureDeferral = Math.min(365, Math.max(0, Number(req.body.featureUpdateDeferralDays ?? 0)));
    const deadlineQuality = Math.min(30, Math.max(1, Number(req.body.deadlineForQualityUpdatesDays ?? 5)));
    const deadlineFeature = Math.min(30, Math.max(2, Number(req.body.deadlineForFeatureUpdatesDays ?? 14)));
    const gracePeriod = Math.min(7, Math.max(0, Number(req.body.gracePeriodDays ?? 2)));

    const newRing: UpdateRingPolicy = {
      id: `ring-${crypto.randomBytes(4).toString('hex')}`,
      name,
      description:
        typeof req.body.description === 'string'
          ? req.body.description.trim().slice(0, 400)
          : 'Custom enterprise Windows Update ring.',
      apiPlane: 'Intune WUfB Ring API',
      deploymentGroup,
      assignedGroupId: matchedGroup?.entraGroupId ?? 'aad-grp-002-production',
      qualityUpdateDeferralDays: qualityDeferral,
      featureUpdateDeferralDays: featureDeferral,
      deadlineForQualityUpdatesDays: deadlineQuality,
      deadlineForFeatureUpdatesDays: deadlineFeature,
      gracePeriodDays: gracePeriod,
      autoRestartBehavior:
        req.body.autoRestartBehavior === 'Auto install and restart without end-user control' ||
        req.body.autoRestartBehavior === 'Notify download' ||
        req.body.autoRestartBehavior === 'Reset to default'
          ? req.body.autoRestartBehavior
          : 'Auto install and restart at maintenance time',
      activeHoursStart: typeof req.body.activeHoursStart === 'string' ? req.body.activeHoursStart : '08:00',
      activeHoursEnd: typeof req.body.activeHoursEnd === 'string' ? req.body.activeHoursEnd : '18:00',
      allowWindows11Upgrade: Boolean(req.body.allowWindows11Upgrade ?? true),
      status: 'Active',
      assignedDevices: matchedGroup?.deviceCount ?? 0,
      complianceRate: matchedGroup?.compliancePercent ?? 100,
      lastModified: new Date().toISOString(),
      modifiedBy: req.sessionUser?.email ?? 'admin@contoso-th.com',
    };

    mockStore.updateRings.unshift(newRing);
    recomputeDerivedMetrics();

    appendAuditLog(req, {
      action: 'Created Update Ring Policy',
      targetType: 'Update Ring',
      targetName: newRing.name,
      result: 'Success',
      details: `Group: ${newRing.deploymentGroup}, Quality Deferral: ${qualityDeferral}d, Feature Deferral: ${featureDeferral}d, Deadline: ${deadlineQuality}d.`,
    });

    res.status(201).json({ policy: newRing, conflicts: detectPolicyConflicts(), meta: buildMeta() });
  }
);

apiRouter.patch(
  '/policies/rings/:id',
  requireAuth,
  requireRole(['Global Update Administrator', 'Intune Policy Operator']),
  (req: AuthenticatedRequest, res: Response) => {
    const ring = mockStore.updateRings.find((r) => r.id === req.params.id);
    if (!ring) {
      res.status(404).json({ error: 'Update ring not found.' });
      return;
    }

    if (!enforceWriteSafeguards(req, res, 'Update Ring', ring.name, 'Update Ring Configuration')) return;

    if (typeof req.body.qualityUpdateDeferralDays === 'number') {
      ring.qualityUpdateDeferralDays = Math.min(30, Math.max(0, Math.round(req.body.qualityUpdateDeferralDays)));
    }
    if (typeof req.body.featureUpdateDeferralDays === 'number') {
      ring.featureUpdateDeferralDays = Math.min(365, Math.max(0, Math.round(req.body.featureUpdateDeferralDays)));
    }
    if (typeof req.body.deadlineForQualityUpdatesDays === 'number') {
      ring.deadlineForQualityUpdatesDays = Math.min(30, Math.max(1, Math.round(req.body.deadlineForQualityUpdatesDays)));
    }
    if (typeof req.body.gracePeriodDays === 'number') {
      ring.gracePeriodDays = Math.min(7, Math.max(0, Math.round(req.body.gracePeriodDays)));
    }
    if (req.body.status === 'Active' || req.body.status === 'Paused') {
      ring.status = req.body.status;
    }
    if (
      req.body.autoRestartBehavior === 'Auto install and restart at maintenance time' ||
      req.body.autoRestartBehavior === 'Auto install and restart without end-user control' ||
      req.body.autoRestartBehavior === 'Notify download' ||
      req.body.autoRestartBehavior === 'Reset to default'
    ) {
      ring.autoRestartBehavior = req.body.autoRestartBehavior;
    }

    ring.lastModified = new Date().toISOString();
    ring.modifiedBy = req.sessionUser?.email ?? ring.modifiedBy;

    appendAuditLog(req, {
      action: 'Modified Update Ring Policy',
      targetType: 'Update Ring',
      targetName: ring.name,
      result: 'Success',
      details: `Status: ${ring.status}, Quality Deferral: ${ring.qualityUpdateDeferralDays}d, Feature Deferral: ${ring.featureUpdateDeferralDays}d, Deadline: ${ring.deadlineForQualityUpdatesDays}d.`,
    });

    res.json({ policy: ring, conflicts: detectPolicyConflicts(), meta: buildMeta() });
  }
);

apiRouter.post(
  '/policies/feature',
  requireAuth,
  requireRole(['Global Update Administrator', 'Intune Policy Operator']),
  (req: AuthenticatedRequest, res: Response) => {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (name.length < 3 || name.length > 140) {
      res.status(400).json({ error: 'Policy name must be between 3 and 140 characters.' });
      return;
    }
    if (!enforceWriteSafeguards(req, res, 'Feature Policy', name, 'Create Feature Update Policy')) return;

    const deploymentGroup: DeploymentGroupType =
      req.body.deploymentGroup === 'Pilot' ||
      req.body.deploymentGroup === 'Production' ||
      req.body.deploymentGroup === 'Critical Systems'
        ? req.body.deploymentGroup
        : 'Production';
    const grp = mockStore.deploymentGroups.find((g) => g.tier === deploymentGroup);

    const newPolicy: FeatureUpdatePolicy = {
      id: `feat-${crypto.randomBytes(4).toString('hex')}`,
      name,
      description: typeof req.body.description === 'string' ? req.body.description.trim().slice(0, 400) : '',
      apiPlane: 'WUfB Deployment Service (Graph)',
      targetVersion: typeof req.body.targetVersion === 'string' ? req.body.targetVersion : 'Windows 11, version 24H2',
      rolloutMode:
        req.body.rolloutMode === 'Immediate' || req.body.rolloutMode === 'Scheduled Offer'
          ? req.body.rolloutMode
          : 'Gradual Rollout',
      offerStartDate: typeof req.body.offerStartDate === 'string' ? req.body.offerStartDate : '2026-12-15',
      assignedGroupId: grp?.entraGroupId ?? 'aad-grp-002-production',
      deploymentGroup,
      status: 'Active',
      succeededCount: 0,
      inProgressCount: grp?.deviceCount ?? 0,
      failedCount: 0,
      lastModified: new Date().toISOString(),
    };

    mockStore.featurePolicies.unshift(newPolicy);
    appendAuditLog(req, {
      action: 'Created Feature Update Policy',
      targetType: 'Feature Policy',
      targetName: newPolicy.name,
      result: 'Success',
      details: `Target: ${newPolicy.targetVersion}, Group: ${newPolicy.deploymentGroup}, Mode: ${newPolicy.rolloutMode}.`,
    });

    res.status(201).json({ policy: newPolicy, conflicts: detectPolicyConflicts(), meta: buildMeta() });
  }
);

apiRouter.post(
  '/policies/quality',
  requireAuth,
  requireRole(['Global Update Administrator', 'Intune Policy Operator']),
  (req: AuthenticatedRequest, res: Response) => {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (name.length < 3 || name.length > 140) {
      res.status(400).json({ error: 'Policy name must be between 3 and 140 characters.' });
      return;
    }
    if (!enforceWriteSafeguards(req, res, 'Quality Policy', name, 'Create Quality Update Policy')) return;

    const deploymentGroup: DeploymentGroupType =
      req.body.deploymentGroup === 'Pilot' ||
      req.body.deploymentGroup === 'Production' ||
      req.body.deploymentGroup === 'Critical Systems'
        ? req.body.deploymentGroup
        : 'Pilot';
    const grp = mockStore.deploymentGroups.find((g) => g.tier === deploymentGroup);

    const newPolicy: QualityUpdatePolicy = {
      id: `qual-${crypto.randomBytes(4).toString('hex')}`,
      name,
      description: typeof req.body.description === 'string' ? req.body.description.trim().slice(0, 400) : '',
      apiPlane: Boolean(req.body.expediteEnabled) ? 'WUfB Deployment Service (Graph)' : 'Intune WUfB Ring API',
      releaseId: typeof req.body.releaseId === 'string' ? req.body.releaseId.trim() : '2026.12 B',
      kbArticle: typeof req.body.kbArticle === 'string' ? req.body.kbArticle.trim() : 'KB5053598',
      expediteEnabled: Boolean(req.body.expediteEnabled),
      daysUntilForcedReboot: Math.min(14, Math.max(0, Number(req.body.daysUntilForcedReboot ?? 2))),
      assignedGroupId: grp?.entraGroupId ?? 'aad-grp-001-pilot',
      deploymentGroup,
      status: 'Active',
      installedCount: 0,
      pendingCount: grp?.deviceCount ?? 0,
      failedCount: 0,
      lastModified: new Date().toISOString(),
    };

    mockStore.qualityPolicies.unshift(newPolicy);
    appendAuditLog(req, {
      action: 'Created Quality Update Policy',
      targetType: 'Quality Policy',
      targetName: newPolicy.name,
      result: 'Success',
      details: `Release: ${newPolicy.releaseId} (${newPolicy.kbArticle}), Expedite: ${newPolicy.expediteEnabled}, Reboot Deadline: ${newPolicy.daysUntilForcedReboot}d.`,
    });

    res.status(201).json({ policy: newPolicy, meta: buildMeta() });
  }
);

apiRouter.patch(
  '/policies/driver/:id',
  requireAuth,
  requireRole(['Global Update Administrator', 'Intune Policy Operator']),
  (req: AuthenticatedRequest, res: Response) => {
    const policy: DriverUpdatePolicy | undefined = mockStore.driverPolicies.find((d) => d.id === req.params.id);
    if (!policy) {
      res.status(404).json({ error: 'Driver update policy not found.' });
      return;
    }
    if (!enforceWriteSafeguards(req, res, 'Driver Policy', policy.name, 'Update Driver Approval Policy')) return;

    if (req.body.approvalMethod === 'Automatic' || req.body.approvalMethod === 'Manual Review') {
      policy.approvalMethod = req.body.approvalMethod;
    }
    if (req.body.status === 'Active' || req.body.status === 'Paused') {
      policy.status = req.body.status;
    }
    if (req.body.approvePendingDrivers === true && policy.pendingReviewCount > 0) {
      policy.approvedDriversCount += policy.pendingReviewCount;
      policy.pendingReviewCount = 0;
    }
    policy.lastModified = new Date().toISOString();

    appendAuditLog(req, {
      action: 'Updated Driver Update Policy',
      targetType: 'Driver Policy',
      targetName: policy.name,
      result: 'Success',
      details: `Approval Method: ${policy.approvalMethod}, Status: ${policy.status}, Approved Drivers: ${policy.approvedDriversCount}.`,
    });

    res.json({ policy, meta: buildMeta() });
  }
);

/* ===========================
   DEPLOYMENT GROUPS
   =========================== */

apiRouter.get('/groups', requireAuth, (_req: AuthenticatedRequest, res: Response) => {
  recomputeDerivedMetrics();
  const groupsWithDevices = mockStore.deploymentGroups.map((group) => ({
    ...group,
    devices: mockStore.devices.filter((d) => d.deploymentGroupId === group.id),
  }));
  res.json({ groups: groupsWithDevices, meta: buildMeta() });
});

apiRouter.patch(
  '/groups/reassign-device',
  requireAuth,
  requireRole(['Global Update Administrator', 'Intune Policy Operator']),
  (req: AuthenticatedRequest, res: Response) => {
    const deviceId = typeof req.body?.deviceId === 'string' ? req.body.deviceId : '';
    const targetGroupId = typeof req.body?.targetGroupId === 'string' ? req.body.targetGroupId : '';

    const device = mockStore.devices.find((d) => d.id === deviceId);
    const targetGroup = mockStore.deploymentGroups.find((g) => g.id === targetGroupId);
    if (!device || !targetGroup) {
      res.status(404).json({ error: 'Device or target deployment group not found.' });
      return;
    }

    if (
      !enforceWriteSafeguards(
        req,
        res,
        'Deployment Group',
        `${device.deviceName} -> ${targetGroup.name}`,
        'Reassign Device Deployment Group'
      )
    ) {
      return;
    }

    const previousGroup = device.deploymentGroup;
    device.deploymentGroupId = targetGroup.id;
    device.deploymentGroup = targetGroup.tier;
    device.ringName = targetGroup.ringName;
    recomputeDerivedMetrics();

    appendAuditLog(req, {
      action: 'Reassigned Device to Deployment Group',
      targetType: 'Deployment Group',
      targetName: `${device.deviceName} -> ${targetGroup.name}`,
      result: 'Success',
      details: `Moved ${device.deviceName} from ${previousGroup} to ${targetGroup.tier} (${targetGroup.entraGroupId}).`,
    });

    res.json({ device, groups: mockStore.deploymentGroups, meta: buildMeta() });
  }
);

/* ===========================
   COMPLIANCE & REMEDIATION
   =========================== */

apiRouter.get('/compliance', requireAuth, (_req: AuthenticatedRequest, res: Response) => {
  recomputeDerivedMetrics();
  const nonCompliantDevices = mockStore.devices.filter((d) => d.complianceStatus !== 'Compliant');
  const failedDevices = mockStore.devices.filter((d) => d.updateStatus === 'Failed');
  const staleDevices = mockStore.devices.filter((d) => d.daysSinceCheckIn >= mockStore.settings.staleDeviceThresholdDays);

  // Aggregate failure error codes
  const errorMap = new Map<string, { code: string; count: number; message: string; devices: string[] }>();
  for (const d of failedDevices) {
    const code = d.lastErrorCode || '0x80240001';
    const existing = errorMap.get(code);
    if (existing) {
      existing.count += 1;
      existing.devices.push(d.deviceName);
    } else {
      errorMap.set(code, {
        code,
        count: 1,
        message: d.lastErrorMessage || 'Windows Update agent error.',
        devices: [d.deviceName],
      });
    }
  }

  // Department compliance breakdown
  const deptMap = new Map<string, { department: string; total: number; compliant: number; failed: number }>();
  for (const d of mockStore.devices) {
    const entry = deptMap.get(d.department) ?? { department: d.department, total: 0, compliant: 0, failed: 0 };
    entry.total += 1;
    if (d.complianceStatus === 'Compliant') entry.compliant += 1;
    if (d.updateStatus === 'Failed') entry.failed += 1;
    deptMap.set(d.department, entry);
  }

  const departmentCompliance = Array.from(deptMap.values()).map((d) => ({
    ...d,
    compliancePercent: Number(((d.compliant / d.total) * 100).toFixed(1)),
  }));

  res.json({
    summary: {
      totalDevices: mockStore.devices.length,
      compliantCount: mockStore.devices.length - nonCompliantDevices.length,
      nonCompliantCount: nonCompliantDevices.filter((d) => d.complianceStatus === 'Non-compliant').length,
      gracePeriodCount: nonCompliantDevices.filter((d) => d.complianceStatus === 'In grace period').length,
      failedCount: failedDevices.length,
      staleCount: staleDevices.length,
      slaTargetPercent: mockStore.settings.complianceSlaTargetPercent,
    },
    nonCompliantDevices,
    errorCodeBreakdown: Array.from(errorMap.values()),
    departmentCompliance,
    policyConflicts: detectPolicyConflicts(),
    meta: buildMeta(),
  });
});

/* ===========================
   REPORTS & REAL CSV/XLSX EXPORT
   =========================== */

function buildReportRows(reportType: string): { title: string; rows: Record<string, string | number>[] } {
  switch (reportType) {
    case 'failed':
      return {
        title: 'Failed_Updates_Report',
        rows: mockStore.devices
          .filter((d) => d.updateStatus === 'Failed' || d.updateStatus === 'Stale (>90d)')
          .map((d) => ({
            'Device Name': d.deviceName,
            'Device ID': d.deviceId,
            'Assigned User': d.assignedUser,
            Department: d.department,
            'Deployment Group': d.deploymentGroup,
            'Windows Edition': d.windowsEdition,
            'OS Build': d.osBuild,
            'Update Status': d.updateStatus,
            'Error Code': d.lastErrorCode || 'N/A (Stale Check-In)',
            'Diagnostic Details': d.lastErrorMessage || `No check-in for ${d.daysSinceCheckIn} days`,
            'Last Check-In (UTC)': d.lastCheckIn,
          })),
      };
    case 'versions':
      return {
        title: 'Windows_Version_Distribution_Report',
        rows: mockStore.devices.map((d) => ({
          'Device Name': d.deviceName,
          Department: d.department,
          'Windows Edition': d.windowsEdition,
          'Current Version': d.windowsVersion,
          'OS Build': d.osBuild,
          'Target Version': d.targetVersion,
          'Windows 11 Eligible': d.windows11Eligible ? 'Yes' : 'No',
          'BitLocker Encrypted': d.bitLockerEncrypted ? 'Yes' : 'No',
          'Update Ring': d.ringName,
        })),
      };
    case 'history':
      return {
        title: 'Device_Update_History_Report',
        rows: mockStore.devices.flatMap((d) =>
          d.updateHistory.map((h) => ({
            'Device Name': d.deviceName,
            'Assigned User': d.assignedUser,
            'Deployment Group': d.deploymentGroup,
            'KB / Package': h.kbNumber,
            'Update Title': h.title,
            Category: h.category,
            Result: h.result,
            'Error Code': h.errorCode || '',
            'Timestamp (UTC)': h.installedAt,
          }))
        ),
      };
    case 'compliance':
    default:
      return {
        title: 'Update_Compliance_Report',
        rows: mockStore.devices.map((d) => ({
          'Device Name': d.deviceName,
          'Intune Device ID': d.deviceId,
          'Assigned User': d.assignedUser,
          Department: d.department,
          'Deployment Group': d.deploymentGroup,
          'Windows Edition': d.windowsEdition,
          'Windows Version': d.windowsVersion,
          'OS Build': d.osBuild,
          'Update Status': d.updateStatus,
          'Compliance Status': d.complianceStatus,
          'Security State': d.securityState,
          'Pending Updates': d.pendingUpdatesCount,
          'Last Check-In (UTC)': d.lastCheckIn,
        })),
      };
  }
}

function escapeCsvCell(value: string | number): string {
  const str = String(value ?? '');
  // Neutralize CSV formula injection (Excel DDE/macro prefixes)
  const neutralized = /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
  if (/[",\n\r]/.test(neutralized)) {
    return `"${neutralized.replace(/"/g, '""')}"`;
  }
  return neutralized;
}

apiRouter.get('/reports/preview', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const type = typeof req.query.type === 'string' ? req.query.type : 'compliance';
  const { title, rows } = buildReportRows(type);
  res.json({ title, type, totalRows: rows.length, rows, meta: buildMeta() });
});

apiRouter.get('/reports/export', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const type = typeof req.query.type === 'string' ? req.query.type : 'compliance';
  const format = req.query.format === 'xlsx' ? 'xlsx' : 'csv';
  const { title, rows } = buildReportRows(type);
  const dateStamp = new Date().toISOString().slice(0, 10);
  const safeFilename = `${title}_${dateStamp}`;

  appendAuditLog(req, {
    action: `Exported ${title.replace(/_/g, ' ')} (${format.toUpperCase()})`,
    targetType: 'Report Export',
    targetName: `${safeFilename}.${format}`,
    result: 'Success',
    details: `Exported ${rows.length} rows in ${format.toUpperCase()} format.`,
  });

  if (format === 'xlsx') {
    const buffer = buildXlsxBuffer(rows, 'Intune Report');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${safeFilename}.xlsx"`);
    res.send(buffer);
    return;
  }

  const headers = rows.length > 0 ? Object.keys(rows[0]) : [];
  const csvLines = [
    headers.map(escapeCsvCell).join(','),
    ...rows.map((row) => headers.map((h) => escapeCsvCell(row[h])).join(',')),
  ];
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${safeFilename}.csv"`);
  res.send(`\uFEFF${csvLines.join('\r\n')}`);
});

/* ===========================
   NOTIFICATIONS & AUDIT LOGS
   =========================== */

apiRouter.get('/notifications', requireAuth, (_req: AuthenticatedRequest, res: Response) => {
  res.json({
    notifications: mockStore.notifications,
    unreadCount: mockStore.notifications.filter((n) => !n.acknowledged).length,
    meta: buildMeta(),
  });
});

apiRouter.patch('/notifications/:id/acknowledge', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const alert = mockStore.notifications.find((n) => n.id === req.params.id);
  if (!alert) {
    res.status(404).json({ error: 'Notification not found.' });
    return;
  }
  alert.acknowledged = Boolean(req.body?.acknowledged ?? true);
  res.json({ notification: alert, meta: buildMeta() });
});

apiRouter.get('/audit-logs', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const search = typeof req.query.search === 'string' ? req.query.search.trim().toLowerCase() : '';
  const resultFilter = typeof req.query.result === 'string' ? req.query.result : 'all';

  let logs = mockStore.auditLogs;
  if (search) {
    logs = logs.filter(
      (l) =>
        l.actorName.toLowerCase().includes(search) ||
        l.action.toLowerCase().includes(search) ||
        l.targetName.toLowerCase().includes(search) ||
        l.details.toLowerCase().includes(search)
    );
  }
  if (resultFilter !== 'all') {
    logs = logs.filter((l) => l.result === resultFilter);
  }

  res.json({ logs, totalCount: mockStore.auditLogs.length, meta: buildMeta() });
});

/* ===========================
   ADMINISTRATION / RBAC
   =========================== */

apiRouter.get('/admin/rbac', requireAuth, (_req: AuthenticatedRequest, res: Response) => {
  res.json({
    members: mockStore.rbacMembers,
    meta: buildMeta(),
  });
});

apiRouter.patch(
  '/admin/rbac/:memberId',
  requireAuth,
  (req: AuthenticatedRequest, res: Response) => {
    if (req.sessionUser?.role !== 'Global Update Administrator') {
      appendAuditLog(req, {
        action: 'Attempted RBAC Role Assignment Change',
        targetType: 'RBAC',
        targetName: req.params.memberId,
        result: 'Denied (RBAC)',
        details: `Role ${req.sessionUser?.role} cannot alter RBAC role assignments.`,
      });
      res.status(403).json({ error: 'Only Global Update Administrators can update RBAC role assignments.' });
      return;
    }

    const member = mockStore.rbacMembers.find((m) => m.id === req.params.memberId);
    if (!member) {
      res.status(404).json({ error: 'RBAC user record not found.' });
      return;
    }

    const newRole = req.body?.role as AdminRole;
    if (
      newRole !== 'Global Update Administrator' &&
      newRole !== 'Intune Policy Operator' &&
      newRole !== 'Compliance Auditor'
    ) {
      res.status(400).json({ error: 'Invalid RBAC role specified.' });
      return;
    }

    if (!enforceWriteSafeguards(req, res, 'RBAC', member.email, 'Modify RBAC Role')) return;

    const oldRole = member.role;
    member.role = newRole;

    appendAuditLog(req, {
      action: 'Updated RBAC Role Assignment',
      targetType: 'RBAC',
      targetName: member.email,
      result: 'Success',
      details: `Changed role from ${oldRole} to ${newRole}.`,
    });

    res.json({ member, meta: buildMeta() });
  }
);
