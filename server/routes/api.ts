import crypto from 'crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import { isStrictNoMockFallback } from '../config/envValidation.ts';
import { isSameEntraGroupTarget } from '../data/mockIntuneStore.ts';
import { runDataRetentionMaintenance } from '../db/maintenance.ts';
import { getMigrationStatus } from '../db/migrate.ts';
import { verifyDatabaseHealth } from '../db/pool.ts';
import { ConflictError, repository } from '../db/repository.ts';
import {
  clearSessionCookie,
  createLeastPrivilegeDemoSession,
  createSessionForUser,
  extractSessionToken,
  hashPasscode,
  isDemoModeAllowed,
  requireAuth,
  requireRole,
  requireScope,
  revokeSessionToken,
  ROLE_SCOPES,
  setSessionCookie,
  verifyCsrfOnMutation,
  verifyPasscodeHash,
  verifyPlaintextSecretConstantTime,
  type AuthenticatedRequest,
} from '../middleware/auth.ts';
import {
  checkLockoutStatus,
  recordAuthFailure,
  recordAuthSuccess,
} from '../middleware/bruteForce.ts';
import {
  acknowledgeNotificationSchema,
  approveChangeRequestSchema,
  breakGlassApproveSchema,
  claimAdminSchema,
  createChangeRequestSchema,
  createFeaturePolicySchema,
  createQualityPolicySchema,
  createRingSchema,
  elevateSessionSchema,
  reassignGroupSchema,
  systemSettingsPatchSchema,
  updateDriverPolicySchema,
  updateDeviceScopeSchema,
  updateRbacSchema,
  updateRingSchema,
} from '../schemas/validation.ts';
import {
  createEntraAuthorizeUrl,
  exchangeAndVerifyEntraCallback,
  isEntraSsoConfigured,
  syncEntraDirectoryRolesFromGraph,
} from '../services/entraAuth.ts';
import { isScopeLimited, normalizeDeviceScope, scopeDevices } from '../services/deviceScope.ts';
import { dispatchOperationalAlert } from '../services/alertDispatcher.ts';
import { getGraphIntegrationStatus } from '../services/graphAdapter.ts';
import { GraphApiError, graphClient } from '../services/graphClient.ts';
import { executePolicyChangeOnGraph, UnsupportedGraphOperationError } from '../services/graphDeployer.ts';
import {
  persistDeployedChangeRequestLocally,
  persistRolledBackChangeRequestLocally,
  reconcileSingleChangeRequest,
  reconcileStuckChangeRequests,
  withDistributedLockLease,
} from '../services/deploymentRecovery.ts';
import { getSyncStatusSummary, runGraphSync } from '../services/syncWorker.ts';
import { getTelemetrySnapshot } from '../services/telemetry.ts';
import { buildXlsxBuffer } from '../services/xlsxBuilder.ts';
import type {
  DeploymentGroup,
  ManagedWindowsDevice,
  AdminRole,
  AuditLogEntry,
  BreakGlassEvent,
  DriverUpdatePolicy,
  FeatureUpdatePolicy,
  PolicyChangeRequest,
  QualityUpdatePolicy,
  SessionUser,
  UpdateRingPolicy,
} from '../types.ts';

export const apiRouter = express.Router();

function wrapAsyncHandler(fn: unknown) {
  if (typeof fn !== 'function' || fn.length === 4) return fn;
  return function wrappedHandler(req: Request, res: Response, next: NextFunction) {
    try {
      const result = (fn as (...args: unknown[]) => unknown)(req, res, next);
      if (result && typeof (result as Promise<unknown>).catch === 'function') {
        (result as Promise<unknown>).catch(next);
      }
      return result;
    } catch (err) {
      next(err);
    }
  };
}

for (const method of ['get', 'post', 'patch', 'put', 'delete'] as const) {
  const original = apiRouter[method].bind(apiRouter);
  (apiRouter[method] as unknown as (...args: unknown[]) => unknown) = (
    routePath: unknown,
    ...handlers: unknown[]
  ) => original(routePath as string, ...(handlers.map(wrapAsyncHandler) as never[]));
}

const IDEMPOTENCY_KEY_REGEX = /^[a-zA-Z0-9._:-]{8,128}$/;

function parseIdempotencyKey(req: Request): string | null {
  const raw = req.headers['idempotency-key'];
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return IDEMPOTENCY_KEY_REGEX.test(trimmed) ? trimmed : null;
}

function computeRequestHash(operation: string, resourceId: string, body: unknown): string {
  const canonical = JSON.stringify({ operation, resourceId, body: body ?? {} });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

// Enforce CSRF checks on all state-changing requests (inspects cookies/Origin directly)
apiRouter.use(verifyCsrfOnMutation);

/** Accounts limited to part of the fleet are read-only: a ring or policy also covers devices outside their scope. */
apiRouter.use(async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method) || req.path.startsWith('/auth/')) {
    next();
    return;
  }
  try {
    await requireAuth(req, res, async () => {
      if (!isScopeLimited(req.sessionUser)) {
        next();
        return;
      }
      await appendAuditLog(req, {
        action: `Blocked ${req.method} ${req.path}`,
        targetType: 'RBAC',
        targetName: req.sessionUser?.email ?? 'unknown',
        result: 'Denied (RBAC)',
        details: 'Account is limited to part of the device fleet and cannot make changes.',
      });
      res.status(403).json({
        error: 'This account is limited to part of the device fleet and has read-only access.',
        code: 'SCOPE_LIMITED_READ_ONLY',
      });
    });
  } catch (err) {
    next(err);
  }
});

function denyIfScopeLimited(req: AuthenticatedRequest, res: Response, what: string): boolean {
  if (!isScopeLimited(req.sessionUser)) return false;
  res.status(403).json({
    error: `${what} cover the whole fleet and are not available to accounts limited to part of it.`,
    code: 'SCOPE_LIMITED',
  });
  return true;
}

/** Group totals come from the whole fleet, so a limited account gets them recomputed from its own devices. */
function scopeGroupTotals(groups: DeploymentGroup[], devices: ManagedWindowsDevice[]): DeploymentGroup[] {
  return groups
    .map((group) => {
      const members = devices.filter((d) => d.deploymentGroupId === group.id);
      const compliant = members.filter((d) => d.complianceStatus === 'Compliant').length;
      return {
        ...group,
        deviceCount: members.length,
        upToDateCount: members.filter((d) => d.updateStatus === 'Up to date').length,
        pendingCount: members.filter((d) =>
          ['Downloading', 'Pending install', 'Pending restart'].includes(d.updateStatus)
        ).length,
        failedCount: members.filter((d) => d.updateStatus === 'Failed').length,
        compliancePercent: members.length ? Number(((compliant / members.length) * 100).toFixed(1)) : 100,
      };
    })
    .filter((group) => group.deviceCount > 0);
}

function getTrustedClientIp(req: Request): string {
  const ip = req.ip || req.socket?.remoteAddress || '127.0.0.1';
  return ip.replace(/^::ffff:/, '');
}

function buildAuditEntry(
  req: AuthenticatedRequest,
  entry: Omit<
    AuditLogEntry,
    'id' | 'timestamp' | 'actorName' | 'actorEmail' | 'actorRole' | 'sourceIp' | 'dataSource'
  >
): AuditLogEntry {
  const graphStatus = getGraphIntegrationStatus();
  const actor = req.sessionUser ?? {
    displayName: 'Anonymous',
    email: 'anonymous@unauthenticated',
    role: 'Compliance Auditor' as AdminRole,
  };

  return {
    id: `aud-${crypto.randomBytes(4).toString('hex')}`,
    timestamp: new Date().toISOString(),
    actorName: actor.displayName,
    actorEmail: actor.email,
    actorRole: actor.role,
    sourceIp: getTrustedClientIp(req),
    dataSource: graphStatus.activeMode,
    ...entry,
  };
}

async function appendAuditLog(
  req: AuthenticatedRequest,
  entry: Omit<
    AuditLogEntry,
    'id' | 'timestamp' | 'actorName' | 'actorEmail' | 'actorRole' | 'sourceIp' | 'dataSource'
  >
): Promise<AuditLogEntry> {
  const log = buildAuditEntry(req, entry);
  await repository.appendAuditLog(log, req.correlationId);
  return log;
}

async function buildMeta() {
  const graphStatus = getGraphIntegrationStatus();
  const [settings, syncSummary] = await Promise.all([
    repository.getSystemSettings(),
    getSyncStatusSummary(),
  ]);
  return {
    dataSource: graphStatus.activeMode,
    readOnlyDemoMode: settings.readOnlyDemoMode,
    storageMode: graphStatus.storageMode,
    demoModeAllowed: isDemoModeAllowed(),
    lastSyncedAt: syncSummary.lastSyncedAt,
    disclaimer: graphStatus.disclaimer,
    generatedAt: new Date().toISOString(),
  };
}

function isLiveGraphModeRequested(): boolean {
  return (process.env.INTUNE_DATA_SOURCE || 'mock').toLowerCase() === 'graph';
}

async function enforceWriteSafeguards(
  req: AuthenticatedRequest,
  res: Response,
  targetType: AuditLogEntry['targetType'],
  targetName: string,
  actionLabel: string,
  options?: { allowInLiveGraphGovernance?: boolean }
): Promise<boolean> {
  const settings = await repository.getSystemSettings();

  if (settings.readOnlyDemoMode) {
    await appendAuditLog(req, {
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

  // In live Graph tenant mode, require direct policy edits to go through Change Request Governance
  if (isLiveGraphModeRequested() && !options?.allowInLiveGraphGovernance) {
    await appendAuditLog(req, {
      action: actionLabel,
      targetType,
      targetName,
      result: 'Denied (RBAC)',
      details: 'Direct policy mutation blocked in live Graph mode; Change Request approval workflow is mandatory.',
    });
    res.status(403).json({
      error:
        'Direct policy edits are disabled in Live Graph mode. Submit a Change Request for dual-control approval and deployment.',
      code: 'GOVERNANCE_REQUIRED',
    });
    return false;
  }

  if (settings.requireChangeConfirmation && req.body?.confirmed !== true) {
    res.status(400).json({
      error: 'Explicit administrative confirmation is required before applying policy modifications.',
      code: 'CONFIRMATION_REQUIRED',
    });
    return false;
  }

  return true;
}

function parseBody<T>(
  schema: {
    safeParse: (d: unknown) => {
      success: boolean;
      data?: T;
      error?: { issues: Array<{ path: PropertyKey[]; message: string }> };
    };
  },
  req: Request,
  res: Response
): T | null {
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) {
    const firstIssue = parsed.error?.issues?.[0];
    const msg = firstIssue
      ? `${firstIssue.path.join('.') || 'input'}: ${firstIssue.message}`
      : 'Invalid request payload.';
    res.status(400).json({ error: msg, code: 'VALIDATION_ERROR' });
    return null;
  }
  return parsed.data as T;
}

/* ===========================
   AUTHENTICATION & ENTRA SSO
   =========================== */

apiRouter.get('/auth/entra/login', async (_req: Request, res: Response) => {
  if (!isEntraSsoConfigured()) {
    res.status(501).json({
      error:
        'Microsoft Entra ID SSO is not configured on this server. Set AZURE_TENANT_ID, AZURE_CLIENT_ID, and AZURE_CLIENT_SECRET.',
      code: 'ENTRA_NOT_CONFIGURED',
    });
    return;
  }
  try {
    const url = await createEntraAuthorizeUrl();
    res.redirect(url);
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Unable to initiate Microsoft Entra ID authentication.',
    });
  }
});

apiRouter.get('/auth/entra/callback', async (req: Request, res: Response) => {
  try {
    const oauthError = typeof req.query.error === 'string' ? req.query.error : '';
    if (oauthError) {
      await appendAuditLog(req as AuthenticatedRequest, {
        action: 'Microsoft Entra ID Sign-In Returned Error',
        targetType: 'Authentication',
        targetName: 'Entra OIDC Callback',
        result: 'Denied (RBAC)',
        details: `Upstream OIDC error code: ${oauthError}`,
      });
      res.status(401).json({ error: `Microsoft Entra ID sign-in rejected (${oauthError}).` });
      return;
    }

    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    if (!code || !state) {
      res.status(400).json({ error: 'Missing authorization code or state parameter.' });
      return;
    }

    const identity = await exchangeAndVerifyEntraCallback(code, state);
    const sessionUser: SessionUser = {
      id: identity.oid,
      displayName: identity.name,
      email: identity.email,
      role: identity.role,
      tenantName: 'Microsoft Entra ID Single-Tenant',
      tenantId: identity.tenantId,
      authMode: 'entra-id-oauth',
      scopes: ROLE_SCOPES[identity.role],
    };

    const { token } = await createSessionForUser(sessionUser);
    setSessionCookie(res, token);

    const authReq = req as AuthenticatedRequest;
    authReq.sessionUser = sessionUser;
    await appendAuditLog(authReq, {
      action: 'Signed in via Microsoft Entra ID OIDC (PKCE)',
      targetType: 'Authentication',
      targetName: identity.email,
      result: 'Success',
      details: `Single-tenant OIDC token verified for tenant ${identity.tenantId} with role ${identity.role}.`,
    });

    res.redirect('/');
  } catch (err) {
    await appendAuditLog(req as AuthenticatedRequest, {
      action: 'Failed Microsoft Entra ID Sign-In',
      targetType: 'Authentication',
      targetName: 'Entra OIDC Callback',
      result: 'Denied (RBAC)',
      details: err instanceof Error ? err.message : 'Token verification failed.',
    });
    res.status(401).json({
      error: err instanceof Error ? err.message : 'Microsoft Entra ID authentication failed.',
    });
  }
});

apiRouter.post('/auth/demo-login', async (req: Request, res: Response) => {
  if (!isDemoModeAllowed()) {
    res.status(403).json({
      error: 'Demo authentication is disabled in production and live Graph deployments. Sign in with Microsoft Entra ID SSO.',
      code: 'DEMO_AUTH_DISABLED',
    });
    return;
  }

  const { token, user } = await createLeastPrivilegeDemoSession();
  setSessionCookie(res, token);

  const authReq = req as AuthenticatedRequest;
  authReq.sessionUser = user;
  const members = await repository.listRbacMembers();
  await appendAuditLog(authReq, {
    action: 'Signed in (Least-Privilege Preview Session)',
    targetType: 'Authentication',
    targetName: user.email,
    result: 'Success',
    details: 'Issued default Compliance Auditor session. Elevation requires server-side passcode verification.',
  });

  res.json({
    token,
    user,
    availableProfiles: members.map((m) => ({
      id: m.id,
      displayName: m.displayName,
      email: m.email,
      role: m.role,
      department: m.department,
    })),
    meta: await buildMeta(),
  });
});

apiRouter.get('/auth/admin-bootstrap-status', requireAuth, async (_req: AuthenticatedRequest, res: Response) => {
  const demoAllowed = isDemoModeAllowed();
  const envPasscodeSet = Boolean(process.env.DEMO_ADMIN_PASSCODE?.trim());
  const claimedHash = await repository.getClaimedAdminHash();
  res.json({
    demoAllowed,
    envPasscodeConfigured: envPasscodeSet,
    claimed: Boolean(claimedHash),
    entraSsoConfigured: isEntraSsoConfigured(),
  });
});

apiRouter.post('/auth/claim-admin', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  if (!isDemoModeAllowed()) {
    res.status(403).json({ error: 'Sandbox admin claim is disabled in production.' });
    return;
  }
  if (process.env.DEMO_ADMIN_PASSCODE?.trim()) {
    res.status(409).json({ error: 'Server DEMO_ADMIN_PASSCODE is already configured via environment secrets.' });
    return;
  }

  const data = parseBody(claimAdminSchema, req, res);
  if (!data) return;

  const hash = hashPasscode(data.passcode);
  const created = await repository.setClaimedAdminHash(hash, req.sessionUser?.email || 'preview-admin');
  if (!created) {
    res.status(409).json({ error: 'Sandbox admin passcode has already been claimed.' });
    return;
  }

  const members = await repository.listRbacMembers();
  const adminMember = members.find((m) => m.role === 'Global Update Administrator') ?? members[0];
  const elevatedUser: SessionUser = {
    id: adminMember.id,
    displayName: adminMember.displayName,
    email: adminMember.email,
    role: 'Global Update Administrator',
    tenantName: 'Contoso Enterprise Thailand (Demo Tenant)',
    tenantId: '4f29a812-demo-4b7c-9e10-contosoth001',
    authMode: 'demo-session',
    scopes: ROLE_SCOPES['Global Update Administrator'],
  };

  const { token } = await createSessionForUser(elevatedUser);
  setSessionCookie(res, token);
  if (req.sessionToken) await revokeSessionToken(req.sessionToken);

  req.sessionUser = elevatedUser;
  await appendAuditLog(req, {
    action: 'Claimed Sandbox Administrator Passcode',
    targetType: 'Authentication',
    targetName: elevatedUser.email,
    result: 'Success',
    details: 'One-time scrypt passcode claim completed and session elevated to Global Update Administrator.',
  });

  res.json({ token, user: elevatedUser, meta: await buildMeta() });
});

apiRouter.post('/auth/elevate', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  if (!isDemoModeAllowed()) {
    res.status(403).json({ error: 'Demo elevation is disabled in production.' });
    return;
  }

  const clientIp = getTrustedClientIp(req);
  const lockoutKey = `elevate:${clientIp}:${req.sessionUser?.email || 'anonymous'}`;
  const lockout = await checkLockoutStatus(lockoutKey);
  if (lockout.isLocked) {
    res.setHeader('Retry-After', String(lockout.retryAfterSeconds));
    res.status(429).json({
      error: `Too many failed passcode elevation attempts. Locked out for ${lockout.retryAfterSeconds} seconds.`,
      code: 'AUTH_LOCKED_OUT',
      retryAfterSeconds: lockout.retryAfterSeconds,
    });
    return;
  }

  const data = parseBody(elevateSessionSchema, req, res);
  if (!data) return;

  const envPasscode = process.env.DEMO_ADMIN_PASSCODE?.trim();
  const claimedHash = await repository.getClaimedAdminHash();

  let verified = false;
  if (envPasscode) {
    verified = verifyPlaintextSecretConstantTime(data.passcode, envPasscode);
  } else if (claimedHash) {
    verified = verifyPasscodeHash(data.passcode, claimedHash);
  } else {
    res.status(412).json({
      error: 'No sandbox admin passcode has been claimed yet. Claim an initial sandbox admin passcode first.',
      code: 'ADMIN_NOT_CLAIMED',
    });
    return;
  }

  if (!verified) {
    const failRes = await recordAuthFailure(lockoutKey, {
      ip: clientIp,
      email: req.sessionUser?.email,
      endpoint: '/api/auth/elevate',
    });
    await appendAuditLog(req, {
      action: 'Failed Sandbox Admin Elevation',
      targetType: 'Authentication',
      targetName: req.sessionUser?.email || 'unknown',
      result: 'Denied (RBAC)',
      details: failRes.isLocked
        ? `Invalid passcode; account/IP locked out for ${failRes.retryAfterSeconds}s after repeated failures.`
        : `Invalid sandbox administrator passcode provided (${failRes.remainingAttempts} attempts remaining).`,
    });
    if (failRes.isLocked) {
      res.setHeader('Retry-After', String(failRes.retryAfterSeconds));
      res.status(429).json({
        error: `Too many failed elevation attempts. Locked out for ${failRes.retryAfterSeconds} seconds.`,
        code: 'AUTH_LOCKED_OUT',
        retryAfterSeconds: failRes.retryAfterSeconds,
      });
      return;
    }
    res.status(403).json({ error: 'Invalid sandbox administrator passcode.' });
    return;
  }

  await recordAuthSuccess(lockoutKey);

  const members = await repository.listRbacMembers();
  const targetMember =
    (data.memberId && members.find((m) => m.id === data.memberId)) ||
    (data.targetRole && members.find((m) => m.role === data.targetRole)) ||
    members[0];

  const elevatedUser: SessionUser = {
    id: targetMember.id,
    displayName: targetMember.displayName,
    email: targetMember.email,
    role: targetMember.role,
    tenantName: 'Contoso Enterprise Thailand (Demo Tenant)',
    tenantId: '4f29a812-demo-4b7c-9e10-contosoth001',
    authMode: 'demo-session',
    scopes: ROLE_SCOPES[targetMember.role],
  };

  const { token } = await createSessionForUser(elevatedUser);
  setSessionCookie(res, token);
  if (req.sessionToken) await revokeSessionToken(req.sessionToken);

  req.sessionUser = elevatedUser;
  await appendAuditLog(req, {
    action: `Elevated Preview Session (${elevatedUser.role})`,
    targetType: 'Authentication',
    targetName: elevatedUser.email,
    result: 'Success',
    details: `Verified sandbox passcode and switched persona to ${elevatedUser.displayName} (${elevatedUser.role}).`,
  });

  res.json({ token, user: elevatedUser, meta: await buildMeta() });
});

apiRouter.get('/auth/session', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const members = await repository.listRbacMembers();
  res.json({
    user: req.sessionUser,
    availableProfiles: members.map((m) => ({
      id: m.id,
      displayName: m.displayName,
      email: m.email,
      role: m.role,
      department: m.department,
    })),
    meta: await buildMeta(),
  });
});

apiRouter.post('/auth/logout', async (req: Request, res: Response) => {
  const { token } = extractSessionToken(req);
  await revokeSessionToken(token);
  clearSessionCookie(res);
  res.json({ ok: true });
});

/* ===========================
   SYSTEM STATUS, SYNC & SETTINGS
   =========================== */

/** Sync jobs report whole-fleet totals, which a limited account must not see. */
function sanitizeSyncFor(req: AuthenticatedRequest, sync: Awaited<ReturnType<typeof getSyncStatusSummary>>) {
  if (!isScopeLimited(req.sessionUser)) return sync;
  return {
    ...sync,
    recentJobs: sync.recentJobs.map((job) => ({ ...job, devicesSynced: 0, policiesSynced: 0, pagesFetched: 0 })),
    countsHidden: true,
  };
}

apiRouter.get('/system/status', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  await verifyDatabaseHealth();
  const [sync, settings, meta] = await Promise.all([
    getSyncStatusSummary(),
    repository.getSystemSettings(),
    buildMeta(),
  ]);
  res.json({
    graph: getGraphIntegrationStatus(),
    graphTelemetry: graphClient.getTelemetryMetrics(),
    sync: sanitizeSyncFor(req, sync),
    settings,
    meta,
  });
});

apiRouter.get(
  '/system/telemetry',
  requireAuth,
  requireRole(['Global Update Administrator', 'Intune Policy Operator']),
  async (_req: AuthenticatedRequest, res: Response) => {
    res.json({
      telemetry: getTelemetrySnapshot(),
      graphHealth: graphClient.getHealthSnapshot(),
      meta: await buildMeta(),
    });
  }
);

apiRouter.post(
  '/system/probe-graph',
  requireAuth,
  requireRole(['Global Update Administrator', 'Intune Policy Operator']),
  async (req: AuthenticatedRequest, res: Response) => {
    const connected = await graphClient.probeConnectivity();
    await appendAuditLog(req, {
      action: 'Probed Microsoft Graph Connectivity',
      targetType: 'System Setting',
      targetName: 'Microsoft Graph API',
      result: 'Success',
      details: connected
        ? 'Graph API connectivity probe succeeded.'
        : `Graph probe did not connect (${graphClient.getHealthSnapshot().lastError || 'unconfigured'}).`,
    });
    res.json({
      connected,
      graph: getGraphIntegrationStatus(),
      meta: await buildMeta(),
    });
  }
);

apiRouter.get('/sync/status', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  res.json({
    sync: sanitizeSyncFor(req, await getSyncStatusSummary()),
    health: graphClient.getHealthSnapshot(),
    meta: await buildMeta(),
  });
});

apiRouter.post(
  '/sync/trigger',
  requireAuth,
  requireRole(['Global Update Administrator', 'Intune Policy Operator']),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const job = await runGraphSync('Manual');
      await appendAuditLog(req, {
        action: 'Triggered Intune Device & Policy Sync',
        targetType: 'System Setting',
        targetName: job.id,
        result: 'Success',
        details: `Sync status: ${job.status}, devices: ${job.devicesSynced}, policies: ${job.policiesSynced}.`,
      });
      res.json({ job, sync: await getSyncStatusSummary(), meta: await buildMeta() });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to trigger Microsoft Graph sync.';
      if (msg.toLowerCase().includes('already in progress')) {
        res.status(409).json({ error: msg, code: 'SYNC_IN_PROGRESS' });
        return;
      }
      res.status(500).json({ error: msg, code: 'SYNC_TRIGGER_FAILED' });
    }
  }
);

apiRouter.patch(
  '/system/settings',
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    if (req.sessionUser?.role !== 'Global Update Administrator') {
      await appendAuditLog(req, {
        action: 'Attempted System Settings Update',
        targetType: 'System Setting',
        targetName: 'Application Safeguards',
        result: 'Denied (RBAC)',
        details: `Role ${req.sessionUser?.role} is not permitted to modify system-wide safeguards.`,
      });
      res.status(403).json({ error: 'Only Global Update Administrators can change system safeguards.' });
      return;
    }

    const body = parseBody(systemSettingsPatchSchema, req, res);
    if (!body) return;

    const patch: Partial<Awaited<ReturnType<typeof repository.getSystemSettings>>> = {};
    const updates: string[] = [];
    if (typeof body.readOnlyDemoMode === 'boolean') {
      patch.readOnlyDemoMode = body.readOnlyDemoMode;
      updates.push(`readOnlyDemoMode=${body.readOnlyDemoMode}`);
    }
    if (typeof body.requireChangeConfirmation === 'boolean') {
      patch.requireChangeConfirmation = body.requireChangeConfirmation;
      updates.push(`requireChangeConfirmation=${body.requireChangeConfirmation}`);
    }
    if (typeof body.autoDetectApiOverlap === 'boolean') {
      patch.autoDetectApiOverlap = body.autoDetectApiOverlap;
      updates.push(`autoDetectApiOverlap=${body.autoDetectApiOverlap}`);
    }
    if (typeof body.complianceSlaTargetPercent === 'number') {
      patch.complianceSlaTargetPercent = body.complianceSlaTargetPercent;
      updates.push(`complianceSlaTargetPercent=${body.complianceSlaTargetPercent}`);
    }
    if (typeof body.staleDeviceThresholdDays === 'number') {
      patch.staleDeviceThresholdDays = body.staleDeviceThresholdDays;
      updates.push(`staleDeviceThresholdDays=${body.staleDeviceThresholdDays}`);
    }

    const settings = await repository.withAuditTransaction(async (tx) => {
      const updated = await repository.updateSystemSettings(patch, tx);
      return {
        result: updated,
        audit: {
          entry: buildAuditEntry(req, {
            action: 'Updated System Settings',
            targetType: 'System Setting',
            targetName: 'Application Safeguards',
            result: 'Success',
            details: updates.length > 0 ? `Modified: ${updates.join(', ')}` : 'No changes applied.',
          }),
          correlationId: req.correlationId,
        },
      };
    });

    res.json({ settings, meta: await buildMeta() });
  }
);

/* ===========================
   DASHBOARD OVERVIEW
   =========================== */

apiRouter.get('/dashboard/overview', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const limited = isScopeLimited(req.sessionUser);
  const [allDevices, allGroups, allConflicts, allNotifications, settings, meta] = await Promise.all([
    repository.listDevices(),
    repository.listDeploymentGroups(),
    repository.detectPolicyConflicts(),
    repository.listNotifications(),
    repository.getSystemSettings(),
    buildMeta(),
  ]);
  const devices = scopeDevices(allDevices, req.sessionUser);
  const ringSummaries = limited ? scopeGroupTotals(allGroups, devices) : allGroups;
  // Conflicts, alerts and saved trend points are computed over the whole fleet, so a limited account gets none of them.
  const policyConflicts = limited ? [] : allConflicts;
  const notifications = limited ? [] : allNotifications;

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
  const unknownDevices = devices.filter((d) => d.updateStatus === 'Unknown' || d.complianceStatus === 'Unknown').length;
  const unassignedGroupDevices = devices.filter((d) => d.deploymentGroup === 'Unassigned').length;
  const compliantDevices = devices.filter((d) => d.complianceStatus === 'Compliant').length;
  const compliancePercentage = totalDevices > 0 ? Number(((compliantDevices / totalDevices) * 100).toFixed(1)) : 0;
  const win11EligibleCount = devices.filter((d) => d.windowsEdition.startsWith('Windows 10') && d.windows11Eligible === true).length;

  const pct = (cnt: number) => (totalDevices > 0 ? Number(((cnt / totalDevices) * 100).toFixed(1)) : 0);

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
  ].map((item) => ({ ...item, percent: pct(item.count) }));

  const versionMap = new Map<string, number>();
  for (const d of devices) {
    const label =
      d.windowsVersion === 'Unknown' || d.windowsEdition === 'Unknown'
        ? 'Unknown OS'
        : `${d.windowsEdition.startsWith('Windows 11') ? 'Win 11' : 'Win 10'} ${d.windowsVersion}`;
    versionMap.set(label, (versionMap.get(label) ?? 0) + 1);
  }
  const versionDistribution = Array.from(versionMap.entries()).map(([version, count]) => ({
    version,
    count,
    percent: pct(count),
  }));

  const featureCompliance = [
    {
      name: 'On Target Version',
      value: devices.filter(
        (d) =>
          d.windowsVersion !== 'Unknown' &&
          d.targetVersion !== 'Unassigned' &&
          d.windowsVersion === d.targetVersion
      ).length,
      color: '#0284C7',
    },
    {
      name: 'Upgrade In Progress',
      value: devices.filter(
        (d) =>
          d.windowsVersion !== 'Unknown' &&
          d.targetVersion !== 'Unassigned' &&
          d.windowsVersion !== d.targetVersion &&
          d.updateStatus !== 'Failed' &&
          d.updateStatus !== 'Stale (>90d)'
      ).length,
      color: '#D97706',
    },
    {
      name: 'Blocked / Failed / Stale',
      value: devices.filter(
        (d) =>
          d.windowsVersion !== 'Unknown' &&
          d.targetVersion !== 'Unassigned' &&
          d.windowsVersion !== d.targetVersion &&
          (d.updateStatus === 'Failed' || d.updateStatus === 'Stale (>90d)')
      ).length,
      color: '#DC2626',
    },
    {
      name: 'Telemetry Unknown',
      value: devices.filter(
        (d) => d.windowsVersion === 'Unknown' || d.targetVersion === 'Unassigned'
      ).length,
      color: '#64748B',
    },
  ];

  const recordedSnapshots = await repository.listComplianceTrendSnapshots(8);
  const currentTrendPoint = {
    week: new Date().toLocaleDateString('en-US', { month: 'short', day: '2-digit' }),
    compliant: compliancePercentage,
    upToDate: pct(upToDate),
    failed: pct(failedUpdates),
  };
  const deploymentTrends =
    !limited && recordedSnapshots.length > 0
      ? recordedSnapshots.map((s) => ({
          week: s.week,
          compliant: s.compliant,
          upToDate: s.upToDate,
          failed: s.failed,
        }))
      : totalDevices > 0
        ? [currentTrendPoint]
        : [];

  const activeAlertsCount = notifications.filter((n) => !n.acknowledged).length;

  res.json({
    kpis: {
      totalDevices,
      upToDate,
      pendingUpdates,
      failedUpdates,
      staleDevices,
      unknownDevices,
      unassignedGroupDevices,
      compliantDevices,
      compliancePercentage,
      slaTargetPercent: settings.complianceSlaTargetPercent,
      win11EligibleCount,
      activeAlertsCount,
    },
    securityBreakdown,
    versionDistribution,
    featureCompliance,
    deploymentTrends,
    ringSummaries,
    policyConflicts,
    recentAlerts: notifications.slice(0, 4),
    meta,
  });
});

/* ===========================
   DEVICE INVENTORY
   =========================== */

/** Shared by the device list and the inventory export so both always return the same rows. */
function filterDevices(devices: ManagedWindowsDevice[], query: Request['query']): ManagedWindowsDevice[] {
  const value = (key: string) => (typeof query[key] === 'string' ? (query[key] as string) : 'all');
  const search = typeof query.search === 'string' ? query.search.trim().toLowerCase() : '';
  return devices.filter(
    (d) =>
      (!search ||
        [d.deviceName, d.deviceId, d.assignedUser, d.userPrincipalName, d.department, d.osBuild].some((field) =>
          field.toLowerCase().includes(search)
        )) &&
      (value('updateStatus') === 'all' || d.updateStatus === value('updateStatus')) &&
      (value('complianceStatus') === 'all' || d.complianceStatus === value('complianceStatus')) &&
      (value('deploymentGroup') === 'all' || d.deploymentGroup === value('deploymentGroup')) &&
      (value('osVersion') === 'all' || d.windowsVersion === value('osVersion'))
  );
}

const DEVICE_SORT_KEYS = [
  'deviceName',
  'assignedUser',
  'osBuild',
  'deploymentGroup',
  'lastCheckIn',
  'updateStatus',
  'complianceStatus',
] as const;

/** Sorts a copy of the list. Devices without a value stay at the end in both directions. */
function sortDevices(devices: ManagedWindowsDevice[], query: Request['query']): ManagedWindowsDevice[] {
  const key = DEVICE_SORT_KEYS.find((k) => k === query.sort);
  if (!key) return devices;
  const direction = query.dir === 'desc' ? -1 : 1;
  return [...devices].sort((a, b) => {
    const left = a[key];
    const right = b[key];
    if (!left || !right) return Number(!left) - Number(!right);
    return (
      direction * left.localeCompare(right, 'en', { numeric: true }) || a.deviceName.localeCompare(b.deviceName, 'en')
    );
  });
}

apiRouter.get('/devices', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const allDevices = scopeDevices(await repository.listDevices(), req.sessionUser);
  const filtered = filterDevices(allDevices, req.query);

  const sorted = sortDevices(filtered, req.query);

  // Paging applies only when pageSize is sent, so existing API callers still receive every row.
  const requestedSize = Math.floor(Number(req.query.pageSize)) || 0;
  const pageSize = requestedSize > 0 ? Math.min(requestedSize, 200) : sorted.length;
  const totalPages = Math.max(1, Math.ceil(sorted.length / (pageSize || 1)));
  const page = Math.min(Math.max(1, Math.floor(Number(req.query.page)) || 1), totalPages);

  res.json({
    devices: sorted.slice((page - 1) * pageSize, page * pageSize),
    totalCount: allDevices.length,
    filteredCount: filtered.length,
    page,
    pageSize,
    totalPages,
    meta: await buildMeta(),
  });
});

apiRouter.get('/devices/:id', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const found = await repository.getDeviceById(String(req.params.id));
  const device = found && scopeDevices([found], req.sessionUser)[0];
  if (!device) {
    res.status(404).json({ error: 'Device not found in inventory.' });
    return;
  }
  res.json({ device, meta: await buildMeta() });
});

/* ===========================
   UPDATE POLICIES & RINGS
   =========================== */

apiRouter.get('/policies', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  if (denyIfScopeLimited(req, res, 'Update policies and rings')) return;
  const [
    updateRings,
    featurePolicies,
    qualityPolicies,
    driverPolicies,
    conflicts,
    groups,
    changeRequests,
    policyVersions,
    meta,
  ] = await Promise.all([
    repository.listUpdateRings(),
    repository.listFeaturePolicies(),
    repository.listQualityPolicies(),
    repository.listDriverPolicies(),
    repository.detectPolicyConflicts(),
    repository.listDeploymentGroups(),
    repository.listChangeRequests(),
    repository.listPolicyVersions(),
    buildMeta(),
  ]);

  res.json({
    updateRings,
    featurePolicies,
    qualityPolicies,
    driverPolicies,
    conflicts,
    groups,
    changeRequests,
    policyVersions,
    meta,
  });
});

apiRouter.patch(
  '/admin/rbac/:memberId/device-scope',
  requireAuth,
  requireRole(['Global Update Administrator']),
  async (req: AuthenticatedRequest, res: Response) => {
    const existing = (await repository.listRbacMembers()).find((m) => m.id === req.params.memberId);
    if (!existing) {
      res.status(404).json({ error: 'RBAC user record not found.' });
      return;
    }
    if (existing.id === req.sessionUser?.id || existing.email.trim().toLowerCase() === (req.sessionUser?.email ?? '').trim().toLowerCase()) {
      res.status(403).json({
        error: 'Separation of Duties: Administrators cannot modify their own device scope.',
        code: 'SEPARATION_OF_DUTIES',
      });
      return;
    }
    if (existing.role === 'Global Update Administrator') {
      res.status(400).json({
        error: 'Global Update Administrators cannot be limited to part of the fleet.',
        code: 'SCOPE_NOT_ALLOWED_FOR_ROLE',
      });
      return;
    }

    const parsed = parseBody(updateDeviceScopeSchema, req, res);
    if (!parsed) return;
    const scope = normalizeDeviceScope(parsed.deviceScope);

    if (
      !(await enforceWriteSafeguards(req, res, 'RBAC', existing.email, 'Modify RBAC Device Scope', {
        allowInLiveGraphGovernance: true,
      }))
    ) {
      return;
    }

    const updated = await repository.withAuditTransaction(async (tx) => {
      const member = await repository.updateRbacMemberDeviceScope(existing.id, scope, tx);
      if (!member) return { result: null };
      return {
        result: member,
        audit: {
          entry: buildAuditEntry(req, {
            action: 'Updated RBAC Device Scope',
            targetType: 'RBAC',
            targetName: member.email,
            result: 'Success',
            details: `Device scope changed from ${JSON.stringify(existing.deviceScope ?? null)} to ${JSON.stringify(scope)}.`,
          }),
          correlationId: req.correlationId,
        },
      };
    });
    if (!updated) {
      res.status(404).json({ error: 'RBAC user record not found.' });
      return;
    }
    res.json({ member: updated, meta: await buildMeta() });
  }
);

apiRouter.post(
  '/policies/rings',
  requireAuth,
  requireRole(['Global Update Administrator', 'Intune Policy Operator']),
  requireScope('DeviceManagementConfiguration.ReadWrite.All'),
  async (req: AuthenticatedRequest, res: Response) => {
    const parsed = parseBody(createRingSchema, req, res);
    if (!parsed) return;

    if (!(await enforceWriteSafeguards(req, res, 'Update Ring', parsed.name, 'Create Update Ring Policy'))) return;

    const groups = await repository.listDeploymentGroups();
    const matchedGroup = groups.find((g) => g.tier === parsed.deploymentGroup);
    const newRing: UpdateRingPolicy = {
      id: `ring-${crypto.randomBytes(4).toString('hex')}`,
      name: parsed.name,
      description: parsed.description,
      apiPlane: 'Intune WUfB Ring API',
      deploymentGroup: parsed.deploymentGroup,
      assignedGroupId: matchedGroup?.entraGroupId ?? 'aad-grp-002-production',
      qualityUpdateDeferralDays: parsed.qualityUpdateDeferralDays,
      featureUpdateDeferralDays: parsed.featureUpdateDeferralDays,
      deadlineForQualityUpdatesDays: parsed.deadlineForQualityUpdatesDays,
      deadlineForFeatureUpdatesDays: parsed.deadlineForFeatureUpdatesDays,
      gracePeriodDays: parsed.gracePeriodDays,
      autoRestartBehavior: parsed.autoRestartBehavior,
      activeHoursStart: parsed.activeHoursStart,
      activeHoursEnd: parsed.activeHoursEnd,
      allowWindows11Upgrade: parsed.allowWindows11Upgrade,
      status: 'Active',
      assignedDevices: matchedGroup?.deviceCount ?? 0,
      complianceRate: matchedGroup?.compliancePercent ?? 100,
      lastModified: new Date().toISOString(),
      modifiedBy: req.sessionUser?.email ?? 'admin@contoso-th.com',
    };

    await repository.withAuditTransaction(async (tx) => {
      await repository.saveUpdateRing(newRing, tx);
      await repository.addPolicyVersion(
        {
          policyId: newRing.id,
          policyName: newRing.name,
          snapshot: { ...newRing },
          changedBy: newRing.modifiedBy,
          changeRequestId: 'direct-sandbox',
        },
        tx
      );
      return {
        result: newRing,
        audit: {
          entry: buildAuditEntry(req, {
            action: 'Created Update Ring Policy',
            targetType: 'Update Ring',
            targetName: newRing.name,
            result: 'Success',
            details: `Group: ${newRing.deploymentGroup}, Quality Deferral: ${newRing.qualityUpdateDeferralDays}d, Feature Deferral: ${newRing.featureUpdateDeferralDays}d, Deadline: ${newRing.deadlineForQualityUpdatesDays}d.`,
          }),
          correlationId: req.correlationId,
        },
      };
    });

    res.status(201).json({
      policy: newRing,
      conflicts: await repository.detectPolicyConflicts(),
      meta: await buildMeta(),
    });
  }
);

apiRouter.patch(
  '/policies/rings/:id',
  requireAuth,
  requireRole(['Global Update Administrator', 'Intune Policy Operator']),
  requireScope('DeviceManagementConfiguration.ReadWrite.All'),
  async (req: AuthenticatedRequest, res: Response) => {
    const rings = await repository.listUpdateRings();
    const ring = rings.find((r) => r.id === req.params.id);
    if (!ring) {
      res.status(404).json({ error: 'Update ring not found.' });
      return;
    }

    const parsed = parseBody(updateRingSchema, req, res);
    if (!parsed) return;

    if (!(await enforceWriteSafeguards(req, res, 'Update Ring', ring.name, 'Update Ring Configuration'))) return;

    if (typeof parsed.qualityUpdateDeferralDays === 'number') {
      ring.qualityUpdateDeferralDays = parsed.qualityUpdateDeferralDays;
    }
    if (typeof parsed.featureUpdateDeferralDays === 'number') {
      ring.featureUpdateDeferralDays = parsed.featureUpdateDeferralDays;
    }
    if (typeof parsed.deadlineForQualityUpdatesDays === 'number') {
      ring.deadlineForQualityUpdatesDays = parsed.deadlineForQualityUpdatesDays;
    }
    if (typeof parsed.gracePeriodDays === 'number') {
      ring.gracePeriodDays = parsed.gracePeriodDays;
    }
    if (parsed.status) ring.status = parsed.status;
    if (parsed.autoRestartBehavior) ring.autoRestartBehavior = parsed.autoRestartBehavior;

    ring.lastModified = new Date().toISOString();
    ring.modifiedBy = req.sessionUser?.email ?? ring.modifiedBy;

    await repository.withAuditTransaction(async (tx) => {
      await repository.saveUpdateRing(ring, tx);
      await repository.addPolicyVersion(
        {
          policyId: ring.id,
          policyName: ring.name,
          snapshot: { ...ring },
          changedBy: ring.modifiedBy,
          changeRequestId: 'direct-sandbox',
        },
        tx
      );
      return {
        result: ring,
        audit: {
          entry: buildAuditEntry(req, {
            action: 'Modified Update Ring Policy',
            targetType: 'Update Ring',
            targetName: ring.name,
            result: 'Success',
            details: `Status: ${ring.status}, Quality Deferral: ${ring.qualityUpdateDeferralDays}d, Feature Deferral: ${ring.featureUpdateDeferralDays}d, Deadline: ${ring.deadlineForQualityUpdatesDays}d.`,
          }),
          correlationId: req.correlationId,
        },
      };
    });

    res.json({
      policy: ring,
      conflicts: await repository.detectPolicyConflicts(),
      meta: await buildMeta(),
    });
  }
);

apiRouter.post(
  '/policies/feature',
  requireAuth,
  requireRole(['Global Update Administrator', 'Intune Policy Operator']),
  requireScope('WindowsUpdates.ReadWrite.All'),
  async (req: AuthenticatedRequest, res: Response) => {
    const parsed = parseBody(createFeaturePolicySchema, req, res);
    if (!parsed) return;

    if (!(await enforceWriteSafeguards(req, res, 'Feature Policy', parsed.name, 'Create Feature Update Policy'))) return;

    const groups = await repository.listDeploymentGroups();
    const grp = groups.find((g) => g.tier === parsed.deploymentGroup);
    const newPolicy: FeatureUpdatePolicy = {
      id: `feat-${crypto.randomBytes(4).toString('hex')}`,
      name: parsed.name,
      description: parsed.description,
      apiPlane: 'WUfB Deployment Service (Graph)',
      targetVersion: parsed.targetVersion,
      rolloutMode: parsed.rolloutMode,
      offerStartDate: parsed.offerStartDate,
      assignedGroupId: grp?.entraGroupId ?? 'aad-grp-002-production',
      deploymentGroup: parsed.deploymentGroup,
      status: 'Active',
      succeededCount: 0,
      inProgressCount: grp?.deviceCount ?? 0,
      failedCount: 0,
      lastModified: new Date().toISOString(),
    };

    await repository.withAuditTransaction(async (tx) => {
      await repository.saveFeaturePolicy(newPolicy, tx);
      return {
        result: newPolicy,
        audit: {
          entry: buildAuditEntry(req, {
            action: 'Created Feature Update Policy',
            targetType: 'Feature Policy',
            targetName: newPolicy.name,
            result: 'Success',
            details: `Target: ${newPolicy.targetVersion}, Group: ${newPolicy.deploymentGroup}, Mode: ${newPolicy.rolloutMode}.`,
          }),
          correlationId: req.correlationId,
        },
      };
    });

    res.status(201).json({
      policy: newPolicy,
      conflicts: await repository.detectPolicyConflicts(),
      meta: await buildMeta(),
    });
  }
);

apiRouter.post(
  '/policies/quality',
  requireAuth,
  requireRole(['Global Update Administrator', 'Intune Policy Operator']),
  requireScope('WindowsUpdates.ReadWrite.All'),
  async (req: AuthenticatedRequest, res: Response) => {
    const parsed = parseBody(createQualityPolicySchema, req, res);
    if (!parsed) return;

    if (!(await enforceWriteSafeguards(req, res, 'Quality Policy', parsed.name, 'Create Quality Update Policy'))) return;

    const groups = await repository.listDeploymentGroups();
    const grp = groups.find((g) => g.tier === parsed.deploymentGroup);
    const newPolicy: QualityUpdatePolicy = {
      id: `qual-${crypto.randomBytes(4).toString('hex')}`,
      name: parsed.name,
      description: parsed.description,
      apiPlane: parsed.expediteEnabled ? 'WUfB Deployment Service (Graph)' : 'Intune WUfB Ring API',
      releaseId: parsed.releaseId,
      kbArticle: parsed.kbArticle,
      expediteEnabled: parsed.expediteEnabled,
      daysUntilForcedReboot: parsed.daysUntilForcedReboot,
      assignedGroupId: grp?.entraGroupId ?? 'aad-grp-001-pilot',
      deploymentGroup: parsed.deploymentGroup,
      status: 'Active',
      installedCount: 0,
      pendingCount: grp?.deviceCount ?? 0,
      failedCount: 0,
      lastModified: new Date().toISOString(),
    };

    await repository.withAuditTransaction(async (tx) => {
      await repository.saveQualityPolicy(newPolicy, tx);
      return {
        result: newPolicy,
        audit: {
          entry: buildAuditEntry(req, {
            action: 'Created Quality Update Policy',
            targetType: 'Quality Policy',
            targetName: newPolicy.name,
            result: 'Success',
            details: `Release: ${newPolicy.releaseId} (${newPolicy.kbArticle}), Expedite: ${newPolicy.expediteEnabled}, Reboot Deadline: ${newPolicy.daysUntilForcedReboot}d.`,
          }),
          correlationId: req.correlationId,
        },
      };
    });

    res.status(201).json({ policy: newPolicy, meta: await buildMeta() });
  }
);

apiRouter.patch(
  '/policies/driver/:id',
  requireAuth,
  requireRole(['Global Update Administrator', 'Intune Policy Operator']),
  requireScope('WindowsUpdates.ReadWrite.All'),
  async (req: AuthenticatedRequest, res: Response) => {
    if (isStrictNoMockFallback()) {
      res.status(501).json({
        error:
          'Driver Update approval mutations via Microsoft Graph WUfB Deployment Service are disabled until catalog write integration is complete.',
        code: 'DRIVER_UPDATES_DISABLED',
      });
      return;
    }

    const drivers = await repository.listDriverPolicies();
    const policy: DriverUpdatePolicy | undefined = drivers.find((d) => d.id === req.params.id);
    if (!policy) {
      res.status(404).json({ error: 'Driver update policy not found.' });
      return;
    }

    const parsed = parseBody(updateDriverPolicySchema, req, res);
    if (!parsed) return;

    if (!(await enforceWriteSafeguards(req, res, 'Driver Policy', policy.name, 'Update Driver Approval Policy'))) return;

    if (parsed.approvalMethod) policy.approvalMethod = parsed.approvalMethod;
    if (parsed.status) policy.status = parsed.status;
    if (parsed.approvePendingDrivers && policy.pendingReviewCount > 0) {
      policy.approvedDriversCount += policy.pendingReviewCount;
      policy.pendingReviewCount = 0;
    }
    policy.lastModified = new Date().toISOString();

    await repository.withAuditTransaction(async (tx) => {
      await repository.saveDriverPolicy(policy, tx);
      return {
        result: policy,
        audit: {
          entry: buildAuditEntry(req, {
            action: 'Updated Driver Update Policy',
            targetType: 'Driver Policy',
            targetName: policy.name,
            result: 'Success',
            details: `Approval Method: ${policy.approvalMethod}, Status: ${policy.status}, Approved Drivers: ${policy.approvedDriversCount}.`,
          }),
          correlationId: req.correlationId,
        },
      };
    });

    res.json({ policy, meta: await buildMeta() });
  }
);

/* ===========================
   CHANGE REQUEST GOVERNANCE & APPROVAL WORKFLOW
   =========================== */

apiRouter.get('/change-requests', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  if (denyIfScopeLimited(req, res, 'Change requests')) return;
  const [changeRequests, policyVersions, meta] = await Promise.all([
    repository.listChangeRequests(),
    repository.listPolicyVersions(),
    buildMeta(),
  ]);
  res.json({ changeRequests, policyVersions, meta });
});

apiRouter.post(
  '/change-requests',
  requireAuth,
  requireRole(['Global Update Administrator', 'Intune Policy Operator']),
  async (req: AuthenticatedRequest, res: Response) => {
    const parsed = parseBody(createChangeRequestSchema, req, res);
    if (!parsed) return;

    const idempotencyKey = parseIdempotencyKey(req);
    const reqHash = computeRequestHash('create-change-request', 'new', parsed);
    if (idempotencyKey) {
      const existingRec = await repository.getIdempotencyRecord(idempotencyKey);
      if (existingRec) {
        if (existingRec.operation === 'create-change-request' && existingRec.requestHash === reqHash) {
          res.status(existingRec.responseStatus).json({
            ...existingRec.responseBody,
            idempotentReplay: true,
            meta: await buildMeta(),
          });
          return;
        }
        res.status(409).json({
          error: 'Idempotency-Key has already been used for a different change request or payload.',
          code: 'IDEMPOTENCY_KEY_CONFLICT',
        });
        return;
      }
    }

    if (parsed.changeType === 'Approve Driver Batch' && isStrictNoMockFallback()) {
      res.status(501).json({
        error:
          'Driver Update batch approval via Microsoft Graph is disabled until catalog write integration is ready.',
        code: 'DRIVER_UPDATES_DISABLED',
      });
      return;
    }

    if (parsed.changeType === 'Modify Update Ring') {
      const ringPayload = updateRingSchema.omit({ confirmed: true }).strict().safeParse(parsed.payload);
      if (!ringPayload.success || Object.keys(ringPayload.data).length === 0) {
        res.status(400).json({
          error: ringPayload.success
            ? 'Modify Update Ring needs at least one setting to change.'
            : `Invalid ring settings: ${ringPayload.error.issues.map((i) => `${i.path.join('.') || 'payload'} ${i.message}`).join('; ')}`,
          code: 'INVALID_RING_PAYLOAD',
        });
        return;
      }
    }

    const [groups, featurePolicies, updateRings] = await Promise.all([
      repository.listDeploymentGroups(),
      repository.listFeaturePolicies(),
      repository.listUpdateRings(),
    ]);

    const existingRing = parsed.targetPolicyId
      ? updateRings.find((r) => r.id === parsed.targetPolicyId)
      : undefined;
    const grp = groups.find((g) =>
      existingRing ? isSameEntraGroupTarget(g.entraGroupId, existingRing.assignedGroupId) : g.tier === parsed.deploymentGroup
    );
    const affectedDevicesCount = grp?.deviceCount ?? 0;
    const targetEntraGroupId = existingRing?.assignedGroupId ?? grp?.entraGroupId;

    let conflictDetected = false;
    let conflictSummary: string | undefined;
    if (
      parsed.changeType === 'Modify Update Ring' &&
      typeof parsed.payload.featureUpdateDeferralDays === 'number' &&
      parsed.payload.featureUpdateDeferralDays > 0
    ) {
      const hasFeaturePolicy = featurePolicies.some(
        (fp) => fp.status === 'Active' && isSameEntraGroupTarget(fp.assignedGroupId, targetEntraGroupId)
      );
      if (hasFeaturePolicy) {
        conflictDetected = true;
        conflictSummary = `Non-zero feature deferral (${parsed.payload.featureUpdateDeferralDays}d) overlaps with active WUfB DS Feature Policy on Entra group ${targetEntraGroupId}.`;
      }
    }

    const cr: PolicyChangeRequest = {
      id: `cr-${crypto.randomBytes(4).toString('hex')}`,
      title: parsed.title,
      changeType: parsed.changeType,
      targetPolicyId: parsed.targetPolicyId,
      targetPolicyName: parsed.targetPolicyName,
      payload: parsed.payload,
      previousSnapshot: existingRing ? { ...existingRing } : undefined,
      impact: {
        targetGroup: parsed.deploymentGroup,
        affectedDevicesCount,
        apiPlane:
          parsed.changeType === 'Create Feature Policy' || parsed.changeType === 'Approve Driver Batch'
            ? 'WUfB Deployment Service (Graph)'
            : 'Intune WUfB Ring API',
        conflictDetected,
        conflictSummary,
      },
      status: 'Pending Approval',
      requestedById: req.sessionUser?.id,
      requestedByEmail: req.sessionUser?.email ?? 'operator@contoso-th.com',
      requestedByName: req.sessionUser?.displayName ?? 'Operator',
      requestedAt: new Date().toISOString(),
    };

    await repository.withAuditTransaction(async (tx) => {
      await repository.addChangeRequest(cr, tx);
      if (idempotencyKey) {
        await repository.saveIdempotencyRecord(
          {
            idempotencyKey,
            operation: 'create-change-request',
            resourceId: cr.id,
            actorEmail: req.sessionUser?.email ?? 'operator@contoso-th.com',
            requestHash: reqHash,
            responseStatus: 201,
            responseBody: { changeRequest: cr },
          },
          tx
        );
      }
      return {
        result: cr,
        audit: {
          entry: buildAuditEntry(req, {
            action: 'Submitted Policy Change Request',
            targetType: 'Update Ring',
            targetName: `${cr.id}: ${cr.title}`,
            result: 'Success',
            details: `Impact: ${cr.impact.affectedDevicesCount} devices (${cr.impact.targetGroup}). Conflict: ${cr.impact.conflictDetected}.`,
          }),
          correlationId: req.correlationId,
        },
      };
    });

    res.status(201).json({ changeRequest: cr, meta: await buildMeta() });
  }
);

apiRouter.post(
  '/change-requests/:id/approve',
  requireAuth,
  requireRole(['Global Update Administrator']),
  async (req: AuthenticatedRequest, res: Response) => {
    const crId = String(req.params.id);
    const parsed = parseBody(approveChangeRequestSchema, req, res);
    if (!parsed) return;

    const lease = await withDistributedLockLease(
      `cr-mutation:${crId}`,
      async () => {
        const cr = await repository.getChangeRequest(crId);
        if (!cr) {
          return { status: 404 as const, body: { error: 'Change request not found.' } };
        }
        if (cr.status !== 'Pending Approval') {
          return { status: 409 as const, body: { error: `Change request is already ${cr.status}.` } };
        }

        const actorEmail = (req.sessionUser?.email ?? '').trim().toLowerCase();
        const requesterEmail = (cr.requestedByEmail ?? '').trim().toLowerCase();
        const sameEmail = Boolean(actorEmail && requesterEmail && actorEmail === requesterEmail);
        const sameUserId = Boolean(cr.requestedById && req.sessionUser?.id && cr.requestedById === req.sessionUser.id);

        if (sameEmail || sameUserId) {
          await appendAuditLog(req, {
            action: 'Blocked Self-Approval (Separation of Duties)',
            targetType: 'Update Ring',
            targetName: cr.id,
            result: 'Denied (RBAC)',
            details: `Requester ${cr.requestedByEmail} cannot self-approve. Dual-control requires a distinct Global Update Administrator.`,
          });
          return {
            status: 403 as const,
            body: {
              error: 'Separation of Duties: A different Global Update Administrator must approve this change request.',
              code: 'SEPARATION_OF_DUTIES',
            },
          };
        }

        const nextCr: PolicyChangeRequest = {
          ...cr,
          status: parsed.decision,
          approvedById: req.sessionUser?.id,
          approvedByEmail: req.sessionUser?.email,
          approvedByName: req.sessionUser?.displayName,
          approvedAt: new Date().toISOString(),
          approvalNotes: parsed.notes,
        };

        try {
          await repository.withAuditTransaction(async (tx) => {
            await repository.updateChangeRequest(
              nextCr,
              {
                approverEmail: nextCr.approvedByEmail || 'admin@tenant',
                approverName: nextCr.approvedByName || 'Administrator',
                decision: parsed.decision,
                notes: parsed.notes,
              },
              tx,
              { expectedStatuses: ['Pending Approval'] }
            );
            return {
              result: nextCr,
              audit: {
                entry: buildAuditEntry(req, {
                  action: `${parsed.decision} Policy Change Request`,
                  targetType: 'Update Ring',
                  targetName: `${nextCr.id}: ${nextCr.title}`,
                  result: 'Success',
                  details: parsed.notes || `Decision ${parsed.decision} recorded by ${nextCr.approvedByEmail}.`,
                }),
                correlationId: req.correlationId,
              },
            };
          });
        } catch (err) {
          if (err instanceof ConflictError) {
            return { status: 409 as const, body: { error: err.message, code: err.code } };
          }
          throw err;
        }

        return {
          status: 200 as const,
          body: { changeRequest: nextCr, meta: await buildMeta() },
        };
      }
    );

    if (!lease.acquired) {
      res.status(409).json({
        error: 'A mutation is already in progress for this change request.',
        code: 'CHANGE_REQUEST_IN_FLIGHT',
      });
      return;
    }

    res.status(lease.result.status).json(lease.result.body);
  }
);

apiRouter.post(
  '/change-requests/:id/break-glass-approve',
  requireAuth,
  requireRole(['Global Update Administrator']),
  requireScope('AuditLog.Read.All'),
  async (req: AuthenticatedRequest, res: Response) => {
    const crId = String(req.params.id);
    const parsed = parseBody(breakGlassApproveSchema, req, res);
    if (!parsed) return;

    const settings = await repository.getSystemSettings();
    if (settings.readOnlyDemoMode) {
      await appendAuditLog(req, {
        action: 'Break-Glass Emergency Approval',
        targetType: 'Update Ring',
        targetName: crId,
        result: 'Blocked (Read-Only)',
        details: 'Write blocked because Global Read-Only Demonstration Mode is enabled.',
      });
      res.status(403).json({
        error:
          'Read-Only Demonstration Mode is active. Disable Read-Only Mode in Administration -> Settings (requires Global Update Administrator role) to test break-glass override.',
        code: 'READ_ONLY_MODE_ACTIVE',
      });
      return;
    }

    const clientIp = getTrustedClientIp(req);
    const bgLockoutKey = `break-glass:${clientIp}:${req.sessionUser?.email || 'admin'}`;
    const bgLockout = await checkLockoutStatus(bgLockoutKey);
    if (bgLockout.isLocked) {
      res.setHeader('Retry-After', String(bgLockout.retryAfterSeconds));
      res.status(429).json({
        error: `Break-glass emergency override locked out due to repeated failed attempts. Retry in ${bgLockout.retryAfterSeconds}s.`,
        code: 'AUTH_LOCKED_OUT',
        retryAfterSeconds: bgLockout.retryAfterSeconds,
      });
      return;
    }

    const configuredPassphrase = process.env.BREAK_GLASS_PASSPHRASE?.trim();
    const isProd = process.env.NODE_ENV === 'production';
    if (isProd && !configuredPassphrase) {
      res.status(500).json({
        error: 'Break-glass emergency approval is disabled because BREAK_GLASS_PASSPHRASE is not configured in production.',
        code: 'BREAK_GLASS_NOT_CONFIGURED',
      });
      return;
    }
    if (configuredPassphrase) {
      const provided = parsed.breakGlassPassphrase ?? '';
      if (!provided || !verifyPlaintextSecretConstantTime(provided, configuredPassphrase)) {
        const failRes = await recordAuthFailure(bgLockoutKey, {
          ip: clientIp,
          email: req.sessionUser?.email,
          endpoint: '/api/change-requests/break-glass-approve',
        });
        await appendAuditLog(req, {
          action: 'Denied Break-Glass Emergency Override',
          targetType: 'Update Ring',
          targetName: crId,
          result: 'Denied (RBAC)',
          details: failRes.isLocked
            ? `Invalid break-glass passphrase; locked out for ${failRes.retryAfterSeconds}s.`
            : `Invalid or missing break-glass emergency passphrase for incident ${parsed.incidentTicket} (${failRes.remainingAttempts} attempts remaining).`,
        });
        if (failRes.isLocked) {
          res.setHeader('Retry-After', String(failRes.retryAfterSeconds));
          res.status(429).json({
            error: `Break-glass override locked out for ${failRes.retryAfterSeconds}s after repeated failures.`,
            code: 'AUTH_LOCKED_OUT',
            retryAfterSeconds: failRes.retryAfterSeconds,
          });
          return;
        }
        res.status(403).json({
          error: 'Invalid or missing BREAK_GLASS_PASSPHRASE credential.',
          code: 'BREAK_GLASS_PASSPHRASE_INVALID',
        });
        return;
      }
      await recordAuthSuccess(bgLockoutKey);
    }

    const lease = await withDistributedLockLease(
      `cr-mutation:${crId}`,
      async () => {
        const cr = await repository.getChangeRequest(crId);
        if (!cr) {
          return { status: 404 as const, body: { error: 'Change request not found.' } };
        }
        if (cr.status !== 'Pending Approval') {
          return { status: 409 as const, body: { error: `Change request is already ${cr.status}.` } };
        }

        const actorEmail = req.sessionUser?.email ?? 'admin@tenant';
        const actorName = req.sessionUser?.displayName ?? 'Global Update Administrator';
        const nowIso = new Date().toISOString();

        const nextCr: PolicyChangeRequest = {
          ...cr,
          status: 'Approved',
          approvedById: req.sessionUser?.id,
          approvedByEmail: actorEmail,
          approvedByName: actorName,
          approvedAt: nowIso,
          approvalNotes: `[BREAK-GLASS ${parsed.incidentTicket}] ${parsed.justification}`,
          breakGlassUsed: true,
          breakGlassTicket: parsed.incidentTicket,
        };

        const breakGlassEvent: BreakGlassEvent = {
          id: `bg-${crypto.randomBytes(4).toString('hex')}`,
          changeRequestId: nextCr.id,
          actorId: req.sessionUser?.id ?? 'unknown',
          actorEmail,
          actorRole: req.sessionUser?.role ?? 'Global Update Administrator',
          incidentTicket: parsed.incidentTicket,
          justification: parsed.justification,
          sourceIp: getTrustedClientIp(req),
          createdAt: nowIso,
        };

        try {
          await repository.withAuditTransaction(async (tx) => {
            await repository.recordBreakGlassEvent(breakGlassEvent, tx);
            await repository.updateChangeRequest(
              nextCr,
              {
                approverEmail: actorEmail,
                approverName: actorName,
                decision: 'Approved',
                notes: nextCr.approvalNotes,
              },
              tx,
              { expectedStatuses: ['Pending Approval'] }
            );
            return {
              result: nextCr,
              audit: {
                entry: buildAuditEntry(req, {
                  action: 'Break-Glass Emergency Approval',
                  targetType: 'Update Ring',
                  targetName: `${nextCr.id}: ${nextCr.title}`,
                  result: 'Success',
                  details: `Ticket ${parsed.incidentTicket}: ${parsed.justification}`,
                }),
                correlationId: req.correlationId,
              },
            };
          });
        } catch (err) {
          if (err instanceof ConflictError) {
            return { status: 409 as const, body: { error: err.message, code: err.code } };
          }
          throw err;
        }

        await dispatchOperationalAlert({
          alertId: breakGlassEvent.id,
          severity: 'Critical',
          category: 'Break-Glass Governance Override',
          title: `Break-Glass emergency approval executed (${parsed.incidentTicket})`,
          message: `${actorEmail} bypassed dual-control approval on ${nextCr.id} (${nextCr.targetPolicyName}): ${parsed.justification}`,
          actorEmail,
        });

        return {
          status: 200 as const,
          body: { changeRequest: nextCr, breakGlassEvent, meta: await buildMeta() },
        };
      }
    );

    if (!lease.acquired) {
      res.status(409).json({
        error: 'A mutation is already in progress for this change request.',
        code: 'CHANGE_REQUEST_IN_FLIGHT',
      });
      return;
    }

    res.status(lease.result.status).json(lease.result.body);
  }
);

apiRouter.post(
  '/change-requests/:id/deploy',
  requireAuth,
  requireRole(['Global Update Administrator', 'Intune Policy Operator']),
  async (req: AuthenticatedRequest, res: Response) => {
    const crId = String(req.params.id);
    const idempotencyKey = parseIdempotencyKey(req);
    if (!idempotencyKey) {
      res.status(400).json({
        error: 'Idempotency-Key header (8-128 alphanumeric/._:- characters) is required for deployment.',
        code: 'IDEMPOTENCY_KEY_REQUIRED',
      });
      return;
    }

    const reqHash = computeRequestHash('deploy-cr', crId, req.body ?? {});
    const existingLedger = await repository.getIdempotencyRecord(idempotencyKey);
    if (existingLedger) {
      if (
        existingLedger.operation === 'deploy-cr' &&
        existingLedger.resourceId === crId &&
        existingLedger.requestHash === reqHash
      ) {
        res.status(existingLedger.responseStatus).json({
          ...existingLedger.responseBody,
          idempotentReplay: true,
          meta: await buildMeta(),
        });
        return;
      }
      res.status(409).json({
        error: 'Idempotency-Key has already been used for a different change request, payload, or operation.',
        code: 'IDEMPOTENCY_KEY_CONFLICT',
      });
      return;
    }

    const existingByKey = await repository.findChangeRequestByIdempotency(idempotencyKey);
    if (existingByKey) {
      if (
        existingByKey.id === crId &&
        existingByKey.idempotencyKey === idempotencyKey &&
        existingByKey.status === 'Deployed'
      ) {
        res.json({ changeRequest: existingByKey, idempotentReplay: true, meta: await buildMeta() });
        return;
      }
      if (existingByKey.id !== crId) {
        res.status(409).json({
          error: 'Idempotency-Key has already been used for a different change request or operation.',
          code: 'IDEMPOTENCY_KEY_CONFLICT',
        });
        return;
      }
    }

    const lease = await withDistributedLockLease(
      `cr-mutation:${crId}`,
      async () => {
        const cr = await repository.getChangeRequest(crId);
        if (!cr) {
          return { status: 404 as const, body: { error: 'Change request not found.' } };
        }

        const actorEmail = req.sessionUser?.email ?? 'operator@tenant';
        const actorContext = {
          email: actorEmail,
          displayName: req.sessionUser?.displayName ?? 'Operator',
          role: req.sessionUser?.role ?? ('Intune Policy Operator' as AdminRole),
          sourceIp: getTrustedClientIp(req),
        };

        // Recovery path: CR was already applied on Graph in a previous attempt whose DB commit failed
        if (cr.status === 'Graph Applied') {
          const persisted = await persistDeployedChangeRequestLocally({
            cr,
            deployResult: {
              executedOnGraph: true,
              verifiedOnGraph: true,
              outcome: 'Succeeded',
              graphPolicyId: cr.graphPolicyId || cr.targetPolicyId,
              details: `Completed pending Graph Applied policy (${cr.graphPolicyId || cr.targetPolicyId || cr.id}) without re-executing Graph mutation.`,
            },
            actor: actorContext,
            idempotencyKey,
            requestHash: reqHash,
            correlationId: req.correlationId,
            recoveryNotes: 'Completed Graph Applied checkpoint during deploy retry without re-executing Graph.',
          });
          return {
            status: 200 as const,
            body: {
              changeRequest: persisted.changeRequest,
              conflicts: persisted.conflicts,
              recoveredFromSplitState: true,
              meta: await buildMeta(),
            },
          };
        }

        if (cr.status === 'Deploying') {
          return {
            status: 409 as const,
            body: {
              error: 'Deployment is currently active or requires state reconciliation before retrying.',
              code: 'CHANGE_REQUEST_IN_FLIGHT',
              changeRequest: cr,
            },
          };
        }

        if (cr.status !== 'Approved' && cr.status !== 'Deployment Failed') {
          return {
            status: 409 as const,
            body: { error: 'Change request must be Approved before deployment.' },
          };
        }

        const requiredScope =
          cr.impact.apiPlane === 'WUfB Deployment Service (Graph)'
            ? 'WindowsUpdates.ReadWrite.All'
            : 'DeviceManagementConfiguration.ReadWrite.All';
        if (!req.sessionUser?.scopes?.includes(requiredScope)) {
          return {
            status: 403 as const,
            body: {
              error: `Insufficient Graph permission scope for ${cr.impact.apiPlane}. Required scope: ${requiredScope}.`,
              code: 'INSUFFICIENT_SCOPE',
            },
          };
        }

        const settings = await repository.getSystemSettings();
        if (settings.readOnlyDemoMode) {
          await appendAuditLog(req, {
            action: 'Deploy Approved Change Request',
            targetType: 'Update Ring',
            targetName: cr.title,
            result: 'Blocked (Read-Only)',
            details: 'Write blocked because Global Read-Only Demonstration Mode is enabled.',
          });
          return {
            status: 403 as const,
            body: {
              error:
                'Read-Only Demonstration Mode is active. Disable Read-Only Mode in Administration -> Settings (requires Global Update Administrator role) to test sandbox policy changes.',
              code: 'READ_ONLY_MODE_ACTIVE',
            },
          };
        }
        if (settings.requireChangeConfirmation && req.body?.confirmed !== true) {
          return {
            status: 400 as const,
            body: {
              error: 'Explicit administrative confirmation is required before applying policy modifications.',
              code: 'CONFIRMATION_REQUIRED',
            },
          };
        }

        const updateRings = await repository.listUpdateRings();
        const targetRing = cr.targetPolicyId ? updateRings.find((r) => r.id === cr.targetPolicyId) : undefined;

        // Phase 1: Durable DB transition to 'Deploying' BEFORE external Graph API mutation
        const deployingCr: PolicyChangeRequest = {
          ...cr,
          status: 'Deploying',
          deploymentAttempts: (cr.deploymentAttempts ?? 0) + 1,
          deploymentStartedAt: new Date().toISOString(),
          deployedByEmail: actorEmail,
          lastDeploymentError: undefined,
          idempotencyKey,
        };
        try {
          await repository.updateChangeRequest(deployingCr, undefined, null, {
            expectedStatuses: ['Approved', 'Deployment Failed'],
          });
        } catch (err) {
          if (err instanceof ConflictError) {
            return { status: 409 as const, body: { error: err.message, code: err.code } };
          }
          throw err;
        }

        // Phase 2: External Microsoft Graph policy mutation + verification
        let deployResult;
        try {
          deployResult = await executePolicyChangeOnGraph(deployingCr, actorEmail, targetRing, false);
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Microsoft Graph policy deployment failed.';
          const failedCr: PolicyChangeRequest = {
            ...deployingCr,
            status: 'Deployment Failed',
            lastDeploymentError: msg,
          };
          await repository
            .updateChangeRequest(failedCr, undefined, null, { expectedStatuses: ['Deploying'] })
            .catch(() => undefined);
          await appendAuditLog(req, {
            action: 'Failed Policy Change Deployment',
            targetType: 'Update Ring',
            targetName: `${cr.id}: ${cr.targetPolicyName}`,
            result: 'Denied (RBAC)',
            details: msg,
          }).catch(() => undefined);
          await dispatchOperationalAlert({
            alertId: cr.id,
            severity: 'Critical',
            category: 'Policy Deployment Failure',
            title: `Policy deployment failed: ${cr.targetPolicyName}`,
            message: msg,
            actorEmail,
          }).catch(() => undefined);

          if (err instanceof UnsupportedGraphOperationError) {
            return { status: 501 as const, body: { error: msg, code: err.code, changeRequest: failedCr } };
          }
          const statusCode = err instanceof GraphApiError && err.status >= 400 ? err.status : 502;
          return { status: statusCode, body: { error: msg, code: 'GRAPH_DEPLOY_FAILED', changeRequest: failedCr } };
        }

        // Phase 3: Durable local transaction with 'Graph Applied' checkpoint on DB commit failure
        const graphAppliedCr: PolicyChangeRequest = {
          ...deployingCr,
          graphPolicyId: deployResult.graphPolicyId || deployingCr.graphPolicyId || deployingCr.targetPolicyId,
          graphAppliedAt: new Date().toISOString(),
        };

        try {
          const persisted = await persistDeployedChangeRequestLocally({
            cr: graphAppliedCr,
            deployResult,
            actor: actorContext,
            idempotencyKey,
            requestHash: reqHash,
            correlationId: req.correlationId,
          });

          await dispatchOperationalAlert({
            alertId: persisted.changeRequest.id,
            severity: 'Info',
            category: 'Policy Deployment',
            title: `Deployed approved change: ${persisted.changeRequest.targetPolicyName}`,
            message: `Applied ${persisted.changeRequest.changeType} to ${persisted.changeRequest.impact.affectedDevicesCount} devices (${persisted.changeRequest.impact.targetGroup}).`,
            actorEmail,
          });

          return {
            status: 200 as const,
            body: {
              changeRequest: persisted.changeRequest,
              conflicts: persisted.conflicts,
              meta: await buildMeta(),
            },
          };
        } catch (dbErr) {
          const dbErrMsg =
            dbErr instanceof Error ? dbErr.message : 'PostgreSQL transaction failed after Graph deployment.';
          const splitStateCr: PolicyChangeRequest = {
            ...graphAppliedCr,
            status: 'Graph Applied',
            lastDeploymentError: dbErrMsg,
            recoveryNotes:
              'Microsoft Graph deployment succeeded, but local database commit failed. Reconcile to complete local DB state without re-executing Graph.',
          };
          await repository
            .updateChangeRequest(splitStateCr, undefined, null, { expectedStatuses: ['Deploying'] })
            .catch(() => undefined);
          await repository
            .recordSystemEvent(
              'error',
              'graph-db-split-state',
              `Graph deployment succeeded for ${cr.id} (${graphAppliedCr.graphPolicyId || cr.targetPolicyId || 'unknown'}) but local PostgreSQL commit failed: ${dbErrMsg}`,
              {
                changeRequestId: cr.id,
                graphPolicyId: graphAppliedCr.graphPolicyId,
                error: dbErrMsg,
              }
            )
            .catch(() => undefined);
          return {
            status: 503 as const,
            body: {
              error:
                'Microsoft Graph update succeeded, but local PostgreSQL commit failed. Run change-request reconciliation to recover local state safely.',
              code: 'DEPLOYMENT_DB_COMMIT_FAILED_RECOVERY_REQUIRED',
              changeRequest: splitStateCr,
            },
          };
        }
      }
    );

    if (!lease.acquired) {
      res.status(409).json({
        error: 'Deployment or rollback is already in progress for this change request.',
        code: 'CHANGE_REQUEST_IN_FLIGHT',
      });
      return;
    }

    res.status(lease.result.status).json(lease.result.body);
  }
);

apiRouter.post(
  '/change-requests/:id/rollback',
  requireAuth,
  requireRole(['Global Update Administrator']),
  async (req: AuthenticatedRequest, res: Response) => {
    const crId = String(req.params.id);
    const idempotencyKey = parseIdempotencyKey(req);
    if (!idempotencyKey) {
      res.status(400).json({
        error: 'Idempotency-Key header (8-128 alphanumeric/._:- characters) is required for rollback.',
        code: 'IDEMPOTENCY_KEY_REQUIRED',
      });
      return;
    }

    const reqHash = computeRequestHash('rollback-cr', crId, req.body ?? {});
    const existingLedger = await repository.getIdempotencyRecord(idempotencyKey);
    if (existingLedger) {
      if (
        existingLedger.operation === 'rollback-cr' &&
        existingLedger.resourceId === crId &&
        existingLedger.requestHash === reqHash
      ) {
        res.status(existingLedger.responseStatus).json({
          ...existingLedger.responseBody,
          idempotentReplay: true,
          meta: await buildMeta(),
        });
        return;
      }
      res.status(409).json({
        error: 'Idempotency-Key has already been used for a different change request, payload, or operation.',
        code: 'IDEMPOTENCY_KEY_CONFLICT',
      });
      return;
    }

    const existingByKey = await repository.findChangeRequestByIdempotency(idempotencyKey);
    if (existingByKey) {
      if (
        existingByKey.id === crId &&
        existingByKey.rollbackIdempotencyKey === idempotencyKey &&
        existingByKey.status === 'Rolled Back'
      ) {
        res.json({ changeRequest: existingByKey, idempotentReplay: true, meta: await buildMeta() });
        return;
      }
      if (existingByKey.id !== crId) {
        res.status(409).json({
          error: 'Idempotency-Key has already been used for a different change request or operation.',
          code: 'IDEMPOTENCY_KEY_CONFLICT',
        });
        return;
      }
    }

    const lease = await withDistributedLockLease(
      `cr-mutation:${crId}`,
      async () => {
        const cr = await repository.getChangeRequest(crId);
        if (!cr) {
          return { status: 404 as const, body: { error: 'Change request not found.' } };
        }

        const actorEmail = req.sessionUser?.email ?? 'admin@tenant';
        const actorContext = {
          email: actorEmail,
          displayName: req.sessionUser?.displayName ?? 'Global Update Administrator',
          role: req.sessionUser?.role ?? ('Global Update Administrator' as AdminRole),
          sourceIp: getTrustedClientIp(req),
        };

        if (cr.status === 'Rollback Applied') {
          const persisted = await persistRolledBackChangeRequestLocally({
            cr,
            actor: actorContext,
            rollbackIdempotencyKey: idempotencyKey,
            requestHash: reqHash,
            correlationId: req.correlationId,
            recoveryNotes: 'Completed Rollback Applied checkpoint during rollback retry without re-running Graph.',
          });
          return {
            status: 200 as const,
            body: {
              changeRequest: persisted.changeRequest,
              conflicts: persisted.conflicts,
              recoveredFromSplitState: true,
              meta: await buildMeta(),
            },
          };
        }

        if (cr.status !== 'Deployed' && cr.status !== 'Rollback Failed') {
          return { status: 409 as const, body: { error: 'Only Deployed change requests can be rolled back.' } };
        }

        const settings = await repository.getSystemSettings();
        if (settings.readOnlyDemoMode) {
          await appendAuditLog(req, {
            action: 'Rollback Policy Configuration',
            targetType: 'Update Ring',
            targetName: cr.title,
            result: 'Blocked (Read-Only)',
            details: 'Write blocked because Global Read-Only Demonstration Mode is enabled.',
          });
          return {
            status: 403 as const,
            body: {
              error:
                'Read-Only Demonstration Mode is active. Disable Read-Only Mode in Administration -> Settings (requires Global Update Administrator role) to test sandbox policy changes.',
              code: 'READ_ONLY_MODE_ACTIVE',
            },
          };
        }
        if (settings.requireChangeConfirmation && req.body?.confirmed !== true) {
          return {
            status: 400 as const,
            body: {
              error: 'Explicit administrative confirmation is required before applying policy modifications.',
              code: 'CONFIRMATION_REQUIRED',
            },
          };
        }

        const updateRings = await repository.listUpdateRings();
        const targetRing = cr.targetPolicyId ? updateRings.find((r) => r.id === cr.targetPolicyId) : undefined;

        const rollingBackCr: PolicyChangeRequest = {
          ...cr,
          status: 'Rolling Back',
          rollbackIdempotencyKey: idempotencyKey,
          lastDeploymentError: undefined,
        };
        try {
          await repository.updateChangeRequest(rollingBackCr, undefined, null, {
            expectedStatuses: ['Deployed', 'Rollback Failed'],
          });
        } catch (err) {
          if (err instanceof ConflictError) {
            return { status: 409 as const, body: { error: err.message, code: err.code } };
          }
          throw err;
        }

        try {
          await executePolicyChangeOnGraph(rollingBackCr, actorEmail, targetRing, true);
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Microsoft Graph policy rollback failed.';
          const failedCr: PolicyChangeRequest = {
            ...rollingBackCr,
            status: 'Rollback Failed',
            lastDeploymentError: msg,
          };
          await repository
            .updateChangeRequest(failedCr, undefined, null, { expectedStatuses: ['Rolling Back'] })
            .catch(() => undefined);
          if (err instanceof UnsupportedGraphOperationError) {
            return { status: 501 as const, body: { error: msg, code: err.code, changeRequest: failedCr } };
          }
          const statusCode = err instanceof GraphApiError && err.status >= 400 ? err.status : 502;
          return { status: statusCode, body: { error: msg, code: 'GRAPH_ROLLBACK_FAILED', changeRequest: failedCr } };
        }

        try {
          const persisted = await persistRolledBackChangeRequestLocally({
            cr: rollingBackCr,
            actor: actorContext,
            rollbackIdempotencyKey: idempotencyKey,
            requestHash: reqHash,
            correlationId: req.correlationId,
          });
          return {
            status: 200 as const,
            body: {
              changeRequest: persisted.changeRequest,
              conflicts: persisted.conflicts,
              meta: await buildMeta(),
            },
          };
        } catch (dbErr) {
          const dbErrMsg = dbErr instanceof Error ? dbErr.message : 'PostgreSQL commit failed after Graph rollback.';
          const splitCr: PolicyChangeRequest = {
            ...rollingBackCr,
            status: 'Rollback Applied',
            lastDeploymentError: dbErrMsg,
            recoveryNotes:
              'Graph rollback succeeded, but local DB commit failed. Reconcile to complete rollback state locally.',
          };
          await repository
            .updateChangeRequest(splitCr, undefined, null, { expectedStatuses: ['Rolling Back'] })
            .catch(() => undefined);
          await repository
            .recordSystemEvent(
              'error',
              'graph-db-split-state',
              `Graph rollback succeeded for ${cr.id} but local PostgreSQL commit failed: ${dbErrMsg}`,
              { changeRequestId: cr.id, error: dbErrMsg }
            )
            .catch(() => undefined);
          return {
            status: 503 as const,
            body: {
              error:
                'Graph rollback succeeded, but local database commit failed. Run change-request reconciliation to recover local state.',
              code: 'ROLLBACK_DB_COMMIT_FAILED_RECOVERY_REQUIRED',
              changeRequest: splitCr,
            },
          };
        }
      }
    );

    if (!lease.acquired) {
      res.status(409).json({
        error: 'Deployment or rollback is already in progress for this change request.',
        code: 'CHANGE_REQUEST_IN_FLIGHT',
      });
      return;
    }

    res.status(lease.result.status).json(lease.result.body);
  }
);

apiRouter.post(
  '/change-requests/reconcile',
  requireAuth,
  requireRole(['Global Update Administrator', 'Intune Policy Operator']),
  async (req: AuthenticatedRequest, res: Response) => {
    const summary = await reconcileStuckChangeRequests({
      email: req.sessionUser?.email ?? 'operator@tenant',
      displayName: req.sessionUser?.displayName ?? 'Operator',
      role: req.sessionUser?.role ?? 'Intune Policy Operator',
      sourceIp: getTrustedClientIp(req),
    });
    res.json({
      summary,
      changeRequests: await repository.listChangeRequests(),
      meta: await buildMeta(),
    });
  }
);

apiRouter.post(
  '/change-requests/:id/reconcile',
  requireAuth,
  requireRole(['Global Update Administrator', 'Intune Policy Operator']),
  async (req: AuthenticatedRequest, res: Response) => {
    const crId = String(req.params.id);
    const lease = await withDistributedLockLease(
      `cr-mutation:${crId}`,
      async () =>
        reconcileSingleChangeRequest(
          crId,
          {
            email: req.sessionUser?.email ?? 'operator@tenant',
            displayName: req.sessionUser?.displayName ?? 'Operator',
            role: req.sessionUser?.role ?? 'Intune Policy Operator',
            sourceIp: getTrustedClientIp(req),
          },
          req.correlationId
        )
    );

    if (!lease.acquired) {
      res.status(409).json({
        error: 'Deployment or rollback lock is currently held by another worker.',
        code: 'CHANGE_REQUEST_IN_FLIGHT',
      });
      return;
    }

    if (!lease.result) {
      res.status(404).json({ error: 'Change request not found.' });
      return;
    }

    res.json({
      ...lease.result,
      meta: await buildMeta(),
    });
  }
);

/* ===========================
   DEPLOYMENT GROUPS
   =========================== */

apiRouter.get('/groups', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const [allGroups, allDevices, meta] = await Promise.all([
    repository.listDeploymentGroups(),
    repository.listDevices(),
    buildMeta(),
  ]);
  const devices = scopeDevices(allDevices, req.sessionUser);
  const groups = isScopeLimited(req.sessionUser) ? scopeGroupTotals(allGroups, devices) : allGroups;
  const groupsWithDevices = groups.map((group) => ({
    ...group,
    devices: devices.filter((d) =>
      d.deploymentGroupId ? d.deploymentGroupId === group.id : d.deploymentGroup === group.tier
    ),
  }));
  res.json({ groups: groupsWithDevices, meta });
});

apiRouter.patch(
  '/groups/reassign-device',
  requireAuth,
  requireRole(['Global Update Administrator', 'Intune Policy Operator']),
  requireScope('DeviceManagementConfiguration.ReadWrite.All'),
  async (req: AuthenticatedRequest, res: Response) => {
    const parsed = parseBody(reassignGroupSchema, req, res);
    if (!parsed) return;

    const [device, groups] = await Promise.all([
      repository.getDeviceById(parsed.deviceId),
      repository.listDeploymentGroups(),
    ]);
    const targetGroup = groups.find((g) => g.id === parsed.targetGroupId);
    if (!device || !targetGroup) {
      res.status(404).json({ error: 'Device or target deployment group not found.' });
      return;
    }

    if (
      !(await enforceWriteSafeguards(
        req,
        res,
        'Deployment Group',
        `${device.deviceName} -> ${targetGroup.name}`,
        'Reassign Device Deployment Group'
      ))
    ) {
      return;
    }

    const previousGroup = device.deploymentGroup;
    const updated = await repository.withAuditTransaction(async (tx) => {
      const reassigned = await repository.reassignDeviceGroup(device.id, targetGroup.id, tx);
      if (!reassigned) return { result: null };
      return {
        result: reassigned,
        audit: {
          entry: buildAuditEntry(req, {
            action: 'Reassigned Device to Deployment Group',
            targetType: 'Deployment Group',
            targetName: `${device.deviceName} -> ${targetGroup.name}`,
            result: 'Success',
            details: `Moved ${device.deviceName} from ${previousGroup} to ${targetGroup.tier} (${targetGroup.entraGroupId}).`,
          }),
          correlationId: req.correlationId,
        },
      };
    });
    if (!updated) {
      res.status(404).json({ error: 'Unable to update device assignment.' });
      return;
    }

    res.json({ device: updated.device, groups: updated.groups, meta: await buildMeta() });
  }
);

/* ===========================
   COMPLIANCE & REMEDIATION
   =========================== */

apiRouter.get('/compliance', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const [allDevices, settings, allConflicts, meta] = await Promise.all([
    repository.listDevices(),
    repository.getSystemSettings(),
    repository.detectPolicyConflicts(),
    buildMeta(),
  ]);
  const devices = scopeDevices(allDevices, req.sessionUser);
  const policyConflicts = isScopeLimited(req.sessionUser) ? [] : allConflicts;

  const nonCompliantDevices = devices.filter((d) => d.complianceStatus !== 'Compliant');
  const failedDevices = devices.filter((d) => d.updateStatus === 'Failed');
  const staleDevices = devices.filter(
    (d) => d.daysSinceCheckIn !== null && d.daysSinceCheckIn >= settings.staleDeviceThresholdDays
  );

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

  const deptMap = new Map<string, { department: string; total: number; compliant: number; failed: number }>();
  for (const d of devices) {
    const entry = deptMap.get(d.department) ?? { department: d.department, total: 0, compliant: 0, failed: 0 };
    entry.total += 1;
    if (d.complianceStatus === 'Compliant') entry.compliant += 1;
    if (d.updateStatus === 'Failed') entry.failed += 1;
    deptMap.set(d.department, entry);
  }

  const departmentCompliance = Array.from(deptMap.values()).map((d) => ({
    ...d,
    compliancePercent: d.total > 0 ? Number(((d.compliant / d.total) * 100).toFixed(1)) : 100,
  }));

  res.json({
    summary: {
      totalDevices: devices.length,
      compliantCount: devices.length - nonCompliantDevices.length,
      nonCompliantCount: nonCompliantDevices.filter((d) => d.complianceStatus === 'Non-compliant').length,
      gracePeriodCount: nonCompliantDevices.filter((d) => d.complianceStatus === 'In grace period').length,
      unknownCount: nonCompliantDevices.filter((d) => d.complianceStatus === 'Unknown').length,
      failedCount: failedDevices.length,
      staleCount: staleDevices.length,
      slaTargetPercent: settings.complianceSlaTargetPercent,
    },
    nonCompliantDevices,
    errorCodeBreakdown: Array.from(errorMap.values()),
    departmentCompliance,
    policyConflicts,
    meta,
  });
});

/* ===========================
   REPORTS & REAL CSV/XLSX EXPORT
   =========================== */

async function buildReportRows(
  reportType: string,
  query: Request['query'] = {},
  user?: SessionUser
): Promise<{ title: string; rows: Record<string, string | number>[] }> {
  if (reportType === 'audit') {
    const logs = await repository.listAuditLogs();
    return {
      title: 'Enterprise_Audit_Trail_Report',
      rows: logs.map((l) => ({
        'Event ID': l.id,
        'Occurred At (UTC)': l.timestamp,
        Actor: l.actorName,
        'Actor Email': l.actorEmail,
        Role: l.actorRole,
        Action: l.action,
        'Target Type': l.targetType,
        'Target Name': l.targetName,
        Result: l.result,
        'Source IP': l.sourceIp,
        Details: l.details,
      })),
    };
  }

  const devices = filterDevices(scopeDevices(await repository.listDevices(), user), query);

  switch (reportType) {
    case 'failed':
      return {
        title: 'Failed_Updates_Report',
        rows: devices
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
            'Diagnostic Details':
              d.lastErrorMessage ||
              (d.daysSinceCheckIn !== null ? `No check-in for ${d.daysSinceCheckIn} days` : 'Last check-in timestamp unknown'),
            'Last Check-In (UTC)': d.lastCheckIn ?? 'Unknown',
          })),
      };
    case 'versions':
      return {
        title: 'Windows_Version_Distribution_Report',
        rows: devices.map((d) => ({
          'Device Name': d.deviceName,
          Department: d.department,
          'Windows Edition': d.windowsEdition,
          'Current Version': d.windowsVersion,
          'OS Build': d.osBuild,
          'Target Version': d.targetVersion,
          'Windows 11 Eligible': d.hardwareReadiness?.status ?? 'Unknown',
          'TPM Status': d.hardwareReadiness?.tpmStatus ?? 'Unknown',
          'BitLocker Status': d.bitLockerStatus ?? 'Unknown',
          'Update Ring': d.ringName,
        })),
      };
    case 'history':
      return {
        title: 'Device_Update_History_Report',
        rows: devices.flatMap((d) =>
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
    case 'inventory':
    case 'compliance':
    default:
      return {
        title: reportType === 'inventory' ? 'Device_Inventory_Report' : 'Update_Compliance_Report',
        rows: devices.map((d) => ({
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
          'BitLocker Status': d.bitLockerStatus ?? 'Unknown',
          'Hardware Readiness': d.hardwareReadiness?.status ?? 'Unknown',
          'Pending Updates': d.pendingUpdatesCount,
          'Last Check-In (UTC)': d.lastCheckIn ?? 'Unknown',
        })),
      };
  }
}

export function escapeCsvCell(value: string | number): string {
  const str = String(value ?? '');
  const neutralized = /^[=+\-@\t\r|%]/.test(str) ? `'${str}` : str;
  if (/[",\n\r]/.test(neutralized)) {
    return `"${neutralized.replace(/"/g, '""')}"`;
  }
  return neutralized;
}

apiRouter.get('/reports/preview', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const type = typeof req.query.type === 'string' ? req.query.type : 'compliance';
  if (type === 'audit' && denyIfScopeLimited(req, res, 'Audit reports')) return;
  const { title, rows } = await buildReportRows(type, req.query, req.sessionUser);
  res.json({ title, type, totalRows: rows.length, rows, meta: await buildMeta() });
});

apiRouter.get('/reports/export', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const type = typeof req.query.type === 'string' ? req.query.type : 'compliance';
  const format = req.query.format === 'xlsx' ? 'xlsx' : 'csv';
  if (type === 'audit' && denyIfScopeLimited(req, res, 'Audit reports')) return;
  const { title, rows } = await buildReportRows(type, req.query, req.sessionUser);
  const dateStamp = new Date().toISOString().slice(0, 10);
  const safeFilename = `${title}_${dateStamp}`;

  await appendAuditLog(req, {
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

  // Stream CSV row-by-row for large enterprise fleets with UTF-8 BOM
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${safeFilename}.csv"`);
  res.write('\uFEFF');
  if (rows.length > 0) {
    const headers = Object.keys(rows[0]);
    res.write(`${headers.map(escapeCsvCell).join(',')}\r\n`);
    for (const row of rows) {
      res.write(`${headers.map((h) => escapeCsvCell(row[h])).join(',')}\r\n`);
    }
  }
  res.end();
});

/* ===========================
   NOTIFICATIONS & AUDIT LOGS
   =========================== */

apiRouter.get('/notifications', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const [allNotifications, meta] = await Promise.all([repository.listNotifications(), buildMeta()]);
  // Alerts are raised over the whole fleet, so a limited account sees none.
  const notifications = isScopeLimited(req.sessionUser) ? [] : allNotifications;
  res.json({
    notifications,
    unreadCount: notifications.filter((n) => !n.acknowledged).length,
    meta,
  });
});

apiRouter.patch(
  '/notifications/:id/acknowledge',
  requireAuth,
  requireRole(['Global Update Administrator', 'Intune Policy Operator']),
  async (req: AuthenticatedRequest, res: Response) => {
    const parsed = parseBody(acknowledgeNotificationSchema, req, res);
    if (!parsed) return;

    const alert = await repository.withAuditTransaction(async (tx) => {
      const ack = await repository.acknowledgeNotification(String(req.params.id), parsed.acknowledged, tx);
      if (!ack) return { result: null };
      return {
        result: ack,
        audit: {
          entry: buildAuditEntry(req, {
            action: parsed.acknowledged ? 'Acknowledged Operational Alert' : 'Reopened Operational Alert',
            targetType: 'System Setting',
            targetName: ack.title,
            result: 'Success',
            details: `Alert ${ack.id} state set to acknowledged=${ack.acknowledged}.`,
          }),
          correlationId: req.correlationId,
        },
      };
    });
    if (!alert) {
      res.status(404).json({ error: 'Notification not found.' });
      return;
    }

    res.json({ notification: alert, meta: await buildMeta() });
  }
);

apiRouter.get('/audit-logs', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  if (denyIfScopeLimited(req, res, 'Audit logs')) return;
  const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
  const resultFilter = typeof req.query.result === 'string' ? req.query.result : 'all';
  const [logs, meta] = await Promise.all([repository.listAuditLogs(search, resultFilter), buildMeta()]);
  res.json({ logs, totalCount: logs.length, meta });
});

/* ===========================
   ADMINISTRATION / RBAC
   =========================== */

apiRouter.get(
  '/admin/rbac',
  requireAuth,
  requireRole(['Global Update Administrator']),
  async (_req: AuthenticatedRequest, res: Response) => {
    const [members, meta] = await Promise.all([repository.listRbacMembers(), buildMeta()]);
    res.json({ members, meta });
  }
);

apiRouter.patch(
  '/admin/rbac/:memberId',
  requireAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    if (req.sessionUser?.role !== 'Global Update Administrator') {
      await appendAuditLog(req, {
        action: 'Attempted RBAC Role Assignment Change',
        targetType: 'RBAC',
        targetName: String(req.params.memberId),
        result: 'Denied (RBAC)',
        details: `Role ${req.sessionUser?.role} cannot alter RBAC role assignments.`,
      });
      res.status(403).json({ error: 'Only Global Update Administrators can update RBAC role assignments.' });
      return;
    }

    const members = await repository.listRbacMembers();
    const existing = members.find((m) => m.id === req.params.memberId);
    if (!existing) {
      res.status(404).json({ error: 'RBAC user record not found.' });
      return;
    }

    const actorEmail = (req.sessionUser?.email ?? '').trim().toLowerCase();
    const targetEmail = existing.email.trim().toLowerCase();
    if (existing.id === req.sessionUser?.id || (actorEmail && targetEmail && actorEmail === targetEmail)) {
      await appendAuditLog(req, {
        action: 'Blocked RBAC Self-Modification (Separation of Duties)',
        targetType: 'RBAC',
        targetName: existing.email,
        result: 'Denied (RBAC)',
        details: `Administrator ${existing.email} cannot modify their own RBAC role assignment.`,
      });
      res.status(403).json({
        error: 'Separation of Duties: Administrators cannot modify their own RBAC role assignment.',
        code: 'SEPARATION_OF_DUTIES',
      });
      return;
    }

    const parsed = parseBody(updateRbacSchema, req, res);
    if (!parsed) return;

    if (
      !(await enforceWriteSafeguards(req, res, 'RBAC', existing.email, 'Modify RBAC Role', {
        allowInLiveGraphGovernance: true,
      }))
    ) {
      return;
    }

    const oldRole = existing.role;
    const updated = await repository.withAuditTransaction(async (tx) => {
      const member = await repository.updateRbacMemberRole(existing.id, parsed.role, tx);
      if (!member) return { result: null };
      return {
        result: member,
        audit: {
          entry: buildAuditEntry(req, {
            action: 'Updated RBAC Role Assignment',
            targetType: 'RBAC',
            targetName: member.email,
            result: 'Success',
            details: `Changed role from ${oldRole} to ${parsed.role}.`,
          }),
          correlationId: req.correlationId,
        },
      };
    });
    if (!updated) {
      res.status(404).json({ error: 'RBAC user record not found.' });
      return;
    }

    const revokedSessions = await repository.revokeSessionsForUser(updated.id, updated.email);
    if (parsed.role === 'Global Update Administrator' && oldRole !== 'Global Update Administrator') {
      await dispatchOperationalAlert({
        alertId: `rbac-${updated.id}`,
        severity: 'Warning',
        category: 'RBAC Privilege Escalation',
        title: `Elevated RBAC role: ${updated.email}`,
        message: `${req.sessionUser?.email} promoted ${updated.email} from ${oldRole} to Global Update Administrator (revoked ${revokedSessions} active sessions).`,
        actorEmail: req.sessionUser?.email ?? 'admin@tenant',
      });
    }

    res.json({ member: updated, revokedSessions, meta: await buildMeta() });
  }
);

apiRouter.post(
  '/admin/rbac/sync-entra',
  requireAuth,
  requireRole(['Global Update Administrator']),
  requireScope('AuditLog.Read.All'),
  async (req: AuthenticatedRequest, res: Response) => {
    const syncResult = await syncEntraDirectoryRolesFromGraph();
    await appendAuditLog(req, {
      action: 'Synchronized Entra ID RBAC Directory',
      targetType: 'RBAC',
      targetName: 'Microsoft Entra ID Groups',
      result: 'Success',
      details: syncResult.skippedReason
        ? `Skipped: ${syncResult.skippedReason}`
        : `Synced ${syncResult.syncedCount} principals, updated ${syncResult.roleUpdates} roles (${syncResult.demotedCount} demoted on group removal), revoked ${syncResult.revokedSessions} stale sessions.`,
    });
    res.json({
      syncResult,
      members: await repository.listRbacMembers(),
      meta: await buildMeta(),
    });
  }
);

apiRouter.get(
  '/admin/audit-integrity',
  requireAuth,
  requireRole(['Global Update Administrator', 'Compliance Auditor']),
  requireScope('AuditLog.Read.All'),
  async (_req: AuthenticatedRequest, res: Response) => {
    const [integrity, breakGlassEvents, meta] = await Promise.all([
      repository.verifyAuditLogIntegrity(),
      repository.listBreakGlassEvents(20),
      buildMeta(),
    ]);
    res.json({ integrity, breakGlassEvents, meta });
  }
);

/* ===========================
   R2 DATA GOVERNANCE & RETENTION ADMINISTRATION
   =========================== */

apiRouter.get(
  '/admin/data-governance',
  requireAuth,
  requireRole(['Global Update Administrator', 'Intune Policy Operator', 'Compliance Auditor']),
  async (_req: AuthenticatedRequest, res: Response) => {
    const [migrationStatus, auditStats, retentionRuns, meta] = await Promise.all([
      getMigrationStatus(),
      repository.getAuditGovernanceStats(),
      repository.listRetentionRuns(20),
      buildMeta(),
    ]);

    res.json({
      migrations: migrationStatus,
      auditStats,
      retentionRuns,
      retentionPolicy: {
        auditHotDays: Math.max(30, Number(process.env.AUDIT_LOG_RETENTION_DAYS || 365)),
        auditArchiveDays: Math.max(365, Number(process.env.AUDIT_ARCHIVE_DAYS || 2555)),
        systemEventRetentionDays: Math.max(7, Number(process.env.SYSTEM_EVENT_RETENTION_DAYS || 90)),
        backupEncryptionConfigured: Boolean((process.env.BACKUP_ENCRYPTION_KEY || '').trim()),
      },
      meta,
    });
  }
);

apiRouter.post(
  '/admin/retention/run',
  requireAuth,
  requireRole(['Global Update Administrator']),
  requireScope('AuditLog.Read.All'),
  async (req: AuthenticatedRequest, res: Response) => {
    const report = await runDataRetentionMaintenance();
    await appendAuditLog(req, {
      action: 'Executed Data Retention & Archive Maintenance',
      targetType: 'System Setting',
      targetName: 'PostgreSQL Governance',
      result: 'Success',
      details: `Archived ${report.auditLogsArchived} hot audit rows, exported ${report.archiveLogsExportedAndPurged} expired archive rows, removed ${report.sessionsDeleted} sessions and ${report.distributedLocksDeleted} expired locks.`,
    });
    res.json({ report, meta: await buildMeta() });
  }
);
