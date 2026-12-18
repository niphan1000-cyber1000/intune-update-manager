import crypto from 'crypto';
import type { Pool, PoolClient } from 'pg';
import { isLiveGraphModeRequested, isProductionEnvironment } from '../config/envValidation.ts';
import { redactSensitiveData, sanitizeLogString } from '../services/sanitizer.ts';
import {
  computeDeviceDistributionMetrics,
  detectConflictsOnPolicies,
  mockStore,
} from '../data/mockIntuneStore.ts';
import { normalizeDeviceScope } from '../services/deviceScope.ts';
import type {
  AdminRole,
  AuditIntegrityReport,
  DeviceScope,
  AuditLogEntry,
  BitLockerStatus,
  BreakGlassEvent,
  ChangeRequestStatus,
  ComplianceTrendPoint,
  DeploymentGroup,
  DeploymentGroupType,
  DeviceUpdateHistoryItem,
  DriverUpdatePolicy,
  FeatureUpdatePolicy,
  GraphSyncJob,
  HardwareReadinessAssessment,
  IdempotencyRecord,
  ManagedWindowsDevice,
  NotificationAlert,
  PolicyChangeRequest,
  PolicyConflictWarning,
  PolicyVersionRecord,
  QualityUpdatePolicy,
  RbacMember,
  SessionUser,
  SystemSettings,
  UpdateRingPolicy,
  Win11EligibilityStatus,
} from '../types.ts';
import { getPool } from './pool.ts';

export class DatabaseUnavailableError extends Error {
  readonly code = 'DATABASE_UNAVAILABLE';
  constructor(message: string) {
    super(message);
    this.name = 'DatabaseUnavailableError';
  }
}

export class ConflictError extends Error {
  readonly code = 'CONFLICT';
  readonly status = 409;
  constructor(message: string) {
    super(message);
    this.name = 'ConflictError';
  }
}

function getActivePoolOrThrowInProd(): Pool | null {
  const pool = getPool();
  if (!pool && isProductionEnvironment()) {
    throw new DatabaseUnavailableError(
      'PostgreSQL database is mandatory in production, but DATABASE_URL is not configured.'
    );
  }
  return pool;
}

function rethrowIfStrict(context: string, err: unknown): void {
  if (isProductionEnvironment() || isLiveGraphModeRequested()) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new DatabaseUnavailableError(`PostgreSQL operation failed (${context}): ${msg}`);
  }
}

function isStrictNoMockData(): boolean {
  return isProductionEnvironment() || isLiveGraphModeRequested();
}

const liveNoDbCache: {
  devices: ManagedWindowsDevice[];
  updateRings: UpdateRingPolicy[];
  featurePolicies: FeatureUpdatePolicy[];
  qualityPolicies: QualityUpdatePolicy[];
  driverPolicies: DriverUpdatePolicy[];
  deploymentGroups: DeploymentGroup[];
  notifications: NotificationAlert[];
  rbacMembers: RbacMember[];
} = {
  devices: [],
  updateRings: [],
  featurePolicies: [],
  qualityPolicies: [],
  driverPolicies: [],
  deploymentGroups: [],
  notifications: [],
  rbacMembers: [],
};

/**
 * Unified System-of-Record Repository
 * Persists all enterprise entities to PostgreSQL via parameterized queries.
 * Mock fallback is strictly restricted to non-production mock-demo mode.
 */

const previewChangeRequests: PolicyChangeRequest[] = [
  {
    id: 'cr-1001',
    title: 'Align Production Ring Feature Deferral with 24H2 Feature Policy',
    changeType: 'Modify Update Ring',
    targetPolicyId: 'ring-prod',
    targetPolicyName: 'Production Ring — General Fleet',
    payload: { featureUpdateDeferralDays: 0 },
    previousSnapshot: { featureUpdateDeferralDays: 30 },
    impact: {
      targetGroup: 'Production',
      affectedDevicesCount: 16,
      apiPlane: 'Intune WUfB Ring API',
      conflictDetected: false,
    },
    status: 'Pending Approval',
    requestedByEmail: 'nattapong.c@contoso-th.com',
    requestedByName: 'Nattapong Chaiyawat',
    requestedAt: '2026-12-10T20:30:00Z',
  },
];

const previewPolicyVersions: PolicyVersionRecord[] = [
  {
    id: 'ver-ring-prod-1',
    policyId: 'ring-prod',
    policyName: 'Production Ring — General Fleet',
    versionNumber: 1,
    snapshot: {
      qualityUpdateDeferralDays: 5,
      featureUpdateDeferralDays: 30,
      deadlineForQualityUpdatesDays: 5,
      deadlineForFeatureUpdatesDays: 14,
      gracePeriodDays: 2,
      status: 'Active',
    },
    changedBy: 'nattapong.c@contoso-th.com',
    changeRequestId: 'baseline-v1',
    createdAt: '2026-12-05T14:30:00Z',
  },
];

const previewSyncJobs: GraphSyncJob[] = [
  {
    id: 'sync-initial-demo',
    syncType: 'Initial Full',
    status: 'Skipped (Mock Mode)',
    startedAt: '2026-12-10T22:00:00Z',
    completedAt: '2026-12-10T22:00:01Z',
    devicesSynced: mockStore.devices.length,
    policiesSynced:
      mockStore.updateRings.length +
      mockStore.featurePolicies.length +
      mockStore.qualityPolicies.length +
      mockStore.driverPolicies.length,
    pagesFetched: 1,
  },
];

const previewAppendOnlyAuditLogs: AuditLogEntry[] = [...mockStore.auditLogs];
let previewClaimedAdminHash: string | null = null;
const previewSessions = new Map<string, { user: SessionUser; issuedAt: number; expiresAt: number }>();
const previewOidcStates = new Map<string, { nonce: string; codeVerifier: string; expiresAt: number }>();
const previewSyncDeltaLinks = new Map<string, string>();
const previewDistributedLocks = new Map<string, { ownerId: string; expiresAtMs: number }>();
const previewComplianceSnapshots: ComplianceTrendPoint[] = [];
const previewIdempotencyRecords = new Map<string, IdempotencyRecord>();
const previewBreakGlassEvents: BreakGlassEvent[] = [];

let previewAuditTestHook: ((entry: AuditLogEntry) => void) | null = null;

export function computeAuditEntryHash(prevHash: string | null | undefined, entry: AuditLogEntry): string {
  const canonicalTimestamp = new Date(entry.timestamp).toISOString();
  const payload = [
    prevHash || 'GENESIS',
    entry.id,
    canonicalTimestamp,
    entry.actorEmail,
    entry.actorRole,
    entry.action,
    entry.targetType,
    entry.targetName,
    entry.result,
    entry.details,
    entry.dataSource,
  ].join('|');
  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex');
}

function safeIso(d: Date | string | null | undefined, fallback = new Date().toISOString()): string {
  if (!d) return fallback;
  const ms = new Date(d).getTime();
  return Number.isFinite(ms) ? new Date(ms).toISOString() : fallback;
}

function safeIsoNullable(d: Date | string | null | undefined): string | null {
  if (!d) return null;
  const ms = new Date(d).getTime();
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

async function insertAuditLogOnExecutor(
  executor: Pool | PoolClient,
  entry: AuditLogEntry,
  correlationId?: string
): Promise<void> {
  const prevRes = await executor.query<{ entry_hash: string | null }>(
    `SELECT entry_hash FROM audit_logs WHERE entry_hash IS NOT NULL ORDER BY occurred_at DESC, id DESC LIMIT 1`
  );
  const prevHash = prevRes.rows[0]?.entry_hash ?? null;
  const entryHash = computeAuditEntryHash(prevHash, entry);
  entry.prevHash = prevHash;
  entry.entryHash = entryHash;

  await executor.query(
    `INSERT INTO audit_logs (
       id, occurred_at, actor_name, actor_email, actor_role, action,
       target_type, target_name, result, details, source_ip, correlation_id, data_source, prev_hash, entry_hash
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
     ON CONFLICT (id) DO NOTHING`,
    [
      entry.id,
      new Date(entry.timestamp),
      entry.actorName,
      entry.actorEmail,
      entry.actorRole,
      entry.action,
      entry.targetType,
      entry.targetName,
      entry.result,
      entry.details,
      entry.sourceIp,
      correlationId ?? null,
      entry.dataSource,
      prevHash,
      entryHash,
    ]
  );
}

export const repository = {
  /**
   * Test hook used exclusively by unit tests to inject an audit write failure and verify atomic rollback.
   */
  _setPreviewAuditHookForTest(hook: ((entry: AuditLogEntry) => void) | null): void {
    previewAuditTestHook = hook;
  },

  /**
   * R2.1: Executes a state-changing mutation and its corresponding Audit Log write inside
   * a single atomic transaction. If either the mutation OR the audit log insert fails,
   * everything rolls back so audit trails can never diverge from persisted state.
   */
  async withAuditTransaction<T>(
    fn: (tx: PoolClient | null) => Promise<{
      result: T;
      audit?: { entry: AuditLogEntry; correlationId?: string };
    }>
  ): Promise<T> {
    const pool = getActivePoolOrThrowInProd();
    if (pool) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const { result, audit } = await fn(client);
        if (audit) {
          await insertAuditLogOnExecutor(client, audit.entry, audit.correlationId);
        }
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        rethrowIfStrict('withAuditTransaction', err);
        throw err;
      } finally {
        client.release();
      }
    }

    // In-memory / preview atomic snapshot & rollback guarantee
    const snapDevices = structuredClone(mockStore.devices);
    const snapRings = structuredClone(mockStore.updateRings);
    const snapFeature = structuredClone(mockStore.featurePolicies);
    const snapQuality = structuredClone(mockStore.qualityPolicies);
    const snapDriver = structuredClone(mockStore.driverPolicies);
    const snapGroups = structuredClone(mockStore.deploymentGroups);
    const snapAlerts = structuredClone(mockStore.notifications);
    const snapRbac = structuredClone(mockStore.rbacMembers);
    const snapSettings = structuredClone(mockStore.settings);
    const snapCrs = structuredClone(previewChangeRequests);
    const snapVersions = structuredClone(previewPolicyVersions);
    const snapIdempotency = new Map(previewIdempotencyRecords);
    const snapBreakGlass = structuredClone(previewBreakGlassEvents);
    const snapAuditLen = previewAppendOnlyAuditLogs.length;

    try {
      const { result, audit } = await fn(null);
      if (audit) {
        if (previewAuditTestHook) {
          previewAuditTestHook(audit.entry);
        }
        if (!isStrictNoMockData()) {
          const prevHash = previewAppendOnlyAuditLogs.find((e) => Boolean(e.entryHash))?.entryHash ?? null;
          audit.entry.prevHash = prevHash;
          audit.entry.entryHash = computeAuditEntryHash(prevHash, audit.entry);
          previewAppendOnlyAuditLogs.unshift(audit.entry);
        }
      }
      return result;
    } catch (err) {
      mockStore.devices = snapDevices;
      mockStore.updateRings = snapRings;
      mockStore.featurePolicies = snapFeature;
      mockStore.qualityPolicies = snapQuality;
      mockStore.driverPolicies = snapDriver;
      mockStore.deploymentGroups = snapGroups;
      mockStore.notifications = snapAlerts;
      mockStore.rbacMembers = snapRbac;
      mockStore.settings = snapSettings;
      previewChangeRequests.splice(0, previewChangeRequests.length, ...snapCrs);
      previewPolicyVersions.splice(0, previewPolicyVersions.length, ...snapVersions);
      previewIdempotencyRecords.clear();
      for (const [k, v] of snapIdempotency.entries()) {
        previewIdempotencyRecords.set(k, v);
      }
      previewBreakGlassEvents.splice(0, previewBreakGlassEvents.length, ...snapBreakGlass);
      if (previewAppendOnlyAuditLogs.length > snapAuditLen) {
        previewAppendOnlyAuditLogs.splice(0, previewAppendOnlyAuditLogs.length - snapAuditLen);
      }
      throw err;
    }
  },
  /* ===========================
     OIDC PKCE AUTH STATES (Multi-Instance Safe)
     =========================== */

  async saveOidcState(state: string, nonce: string, codeVerifier: string, ttlMs = 10 * 60 * 1000): Promise<void> {
    const expiresAt = new Date(Date.now() + ttlMs);
    const pool = getActivePoolOrThrowInProd();
    if (pool) {
      try {
        await pool.query(`DELETE FROM oidc_auth_states WHERE expires_at <= NOW()`);
        await pool.query(
          `INSERT INTO oidc_auth_states (state, nonce, code_verifier, expires_at)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (state) DO UPDATE SET nonce = EXCLUDED.nonce, code_verifier = EXCLUDED.code_verifier, expires_at = EXCLUDED.expires_at`,
          [state, nonce, codeVerifier, expiresAt]
        );
        return;
      } catch (err) {
        rethrowIfStrict('saveOidcState', err);
      }
    }
    const now = Date.now();
    for (const [k, v] of previewOidcStates.entries()) {
      if (v.expiresAt <= now) previewOidcStates.delete(k);
    }
    previewOidcStates.set(state, { nonce, codeVerifier, expiresAt: expiresAt.getTime() });
  },

  async consumeOidcState(state: string): Promise<{ nonce: string; codeVerifier: string } | null> {
    const pool = getActivePoolOrThrowInProd();
    if (pool) {
      try {
        const res = await pool.query<{ nonce: string; code_verifier: string }>(
          `DELETE FROM oidc_auth_states
           WHERE state = $1 AND expires_at > NOW()
           RETURNING nonce, code_verifier`,
          [state]
        );
        if (res.rows[0]) {
          return { nonce: res.rows[0].nonce, codeVerifier: res.rows[0].code_verifier };
        }
        return null;
      } catch (err) {
        rethrowIfStrict('consumeOidcState', err);
      }
    }
    const rec = previewOidcStates.get(state);
    if (!rec) return null;
    previewOidcStates.delete(state);
    if (rec.expiresAt <= Date.now()) return null;
    return { nonce: rec.nonce, codeVerifier: rec.codeVerifier };
  },

  /* ===========================
     SESSIONS & ADMIN CREDENTIALS
     =========================== */

  async saveSession(sessionId: string, user: SessionUser, expiresAtMs: number): Promise<void> {
    const pool = getActivePoolOrThrowInProd();
    if (pool) {
      try {
        await pool.query(
          `INSERT INTO user_sessions (session_id, user_id, user_json, expires_at)
           VALUES ($1, $2, $3::jsonb, $4)
           ON CONFLICT (session_id) DO UPDATE SET user_json = EXCLUDED.user_json, expires_at = EXCLUDED.expires_at, revoked_at = NULL`,
          [sessionId, user.id, JSON.stringify(user), new Date(expiresAtMs)]
        );
        return;
      } catch (err) {
        rethrowIfStrict('saveSession', err);
      }
    }
    previewSessions.set(sessionId, { user, issuedAt: Date.now(), expiresAt: expiresAtMs });
  },

  async getSession(sessionId: string): Promise<{ user: SessionUser; expiresAt: number } | null> {
    const pool = getActivePoolOrThrowInProd();
    if (pool) {
      try {
        const res = await pool.query<{ user_json: SessionUser; expires_at: Date }>(
          `SELECT user_json, expires_at FROM user_sessions
           WHERE session_id = $1 AND revoked_at IS NULL AND expires_at > NOW()`,
          [sessionId]
        );
        if (res.rows[0]) {
          return {
            user: res.rows[0].user_json,
            expiresAt: new Date(res.rows[0].expires_at).getTime(),
          };
        }
        return null;
      } catch (err) {
        rethrowIfStrict('getSession', err);
      }
    }
    const rec = previewSessions.get(sessionId);
    if (!rec) return null;
    if (rec.expiresAt < Date.now()) {
      previewSessions.delete(sessionId);
      return null;
    }
    return { user: rec.user, expiresAt: rec.expiresAt };
  },

  async revokeSession(sessionId: string): Promise<void> {
    const pool = getActivePoolOrThrowInProd();
    if (pool) {
      try {
        await pool.query(`UPDATE user_sessions SET revoked_at = NOW() WHERE session_id = $1`, [sessionId]);
      } catch (err) {
        rethrowIfStrict('revokeSession', err);
      }
    }
    previewSessions.delete(sessionId);
  },

  async revokeSessionsForUser(userId: string, email?: string): Promise<number> {
    let revoked = 0;
    const normalizedEmail = email?.trim().toLowerCase() || '';
    for (const [sid, rec] of previewSessions.entries()) {
      if (
        rec.user.id === userId ||
        (normalizedEmail && rec.user.email.trim().toLowerCase() === normalizedEmail)
      ) {
        previewSessions.delete(sid);
        revoked += 1;
      }
    }

    const pool = getActivePoolOrThrowInProd();
    if (pool) {
      try {
        const res = await pool.query(
          `UPDATE user_sessions
           SET revoked_at = NOW()
           WHERE revoked_at IS NULL
             AND (user_id = $1 OR ($2 <> '' AND LOWER(user_json->>'email') = LOWER($2)))`,
          [userId, normalizedEmail]
        );
        revoked = Math.max(revoked, res.rowCount ?? 0);
      } catch (err) {
        rethrowIfStrict('revokeSessionsForUser', err);
      }
    }
    return revoked;
  },

  async getClaimedAdminHash(): Promise<string | null> {
    const pool = getActivePoolOrThrowInProd();
    if (pool) {
      try {
        const res = await pool.query<{ password_hash: string }>(
          `SELECT password_hash FROM admin_credentials WHERE key = 'sandbox_admin'`
        );
        if (res.rows[0]?.password_hash) return res.rows[0].password_hash;
      } catch (err) {
        rethrowIfStrict('getClaimedAdminHash', err);
      }
    }
    return previewClaimedAdminHash;
  },

  async setClaimedAdminHash(passwordHash: string, claimedBy: string): Promise<boolean> {
    const pool = getActivePoolOrThrowInProd();
    if (pool) {
      try {
        const res = await pool.query(
          `INSERT INTO admin_credentials (key, password_hash, claimed_by)
           VALUES ('sandbox_admin', $1, $2)
           ON CONFLICT (key) DO NOTHING`,
          [passwordHash, claimedBy]
        );
        return (res.rowCount ?? 0) > 0;
      } catch (err) {
        rethrowIfStrict('setClaimedAdminHash', err);
      }
    }
    if (previewClaimedAdminHash) return false;
    previewClaimedAdminHash = passwordHash;
    return true;
  },

  /* ===========================
     AUDIT LOGS & SYSTEM EVENTS
     =========================== */

  async appendAuditLog(entry: AuditLogEntry, correlationId?: string, tx?: PoolClient | null): Promise<void> {
    if (tx) {
      await insertAuditLogOnExecutor(tx, entry, correlationId);
      if (!isStrictNoMockData()) {
        previewAppendOnlyAuditLogs.unshift(entry);
      }
      return;
    }

    if (previewAuditTestHook) {
      previewAuditTestHook(entry);
    }

    const pool = getActivePoolOrThrowInProd();
    if (pool) {
      try {
        await insertAuditLogOnExecutor(pool, entry, correlationId);
      } catch (err) {
        rethrowIfStrict('appendAuditLog', err);
        throw err;
      }
    }
    if (!isStrictNoMockData()) {
      if (!entry.entryHash) {
        const prevHash = previewAppendOnlyAuditLogs.find((e) => Boolean(e.entryHash))?.entryHash ?? null;
        entry.prevHash = prevHash;
        entry.entryHash = computeAuditEntryHash(prevHash, entry);
      }
      previewAppendOnlyAuditLogs.unshift(entry);
    }
  },

  async listAuditLogs(search?: string, resultFilter?: string): Promise<AuditLogEntry[]> {
    const pool = getActivePoolOrThrowInProd();
    if (pool) {
      try {
        const conditions: string[] = [];
        const params: unknown[] = [];
        if (search) {
          params.push(`%${search.toLowerCase()}%`);
          const idx = params.length;
          conditions.push(
            `(LOWER(actor_name) LIKE $${idx} OR LOWER(action) LIKE $${idx} OR LOWER(target_name) LIKE $${idx} OR LOWER(details) LIKE $${idx})`
          );
        }
        if (resultFilter && resultFilter !== 'all') {
          params.push(resultFilter);
          conditions.push(`result = $${params.length}`);
        }
        const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
        const res = await pool.query<{
          id: string;
          occurred_at: Date;
          actor_name: string;
          actor_email: string;
          actor_role: AuditLogEntry['actorRole'];
          action: string;
          target_type: AuditLogEntry['targetType'];
          target_name: string;
          result: AuditLogEntry['result'];
          details: string;
          source_ip: string;
          data_source: AuditLogEntry['dataSource'];
          prev_hash: string | null;
          entry_hash: string | null;
        }>(
          `SELECT id, occurred_at, actor_name, actor_email, actor_role, action, target_type, target_name,
                  result, details, source_ip, data_source, prev_hash, entry_hash
           FROM audit_logs ${whereClause} ORDER BY occurred_at DESC LIMIT 500`,
          params
        );
        return res.rows.map((r) => ({
          id: r.id,
          timestamp: safeIso(r.occurred_at),
          actorName: r.actor_name,
          actorEmail: r.actor_email,
          actorRole: r.actor_role,
          action: r.action,
          targetType: r.target_type,
          targetName: r.target_name,
          result: r.result,
          details: r.details,
          sourceIp: r.source_ip || '0.0.0.0',
          dataSource: r.data_source,
          prevHash: r.prev_hash,
          entryHash: r.entry_hash,
        }));
      } catch (err) {
        rethrowIfStrict('listAuditLogs', err);
      }
    }

    if (isStrictNoMockData()) return [];
    let logs = previewAppendOnlyAuditLogs;
    if (search) {
      const q = search.toLowerCase();
      logs = logs.filter(
        (l) =>
          l.actorName.toLowerCase().includes(q) ||
          l.action.toLowerCase().includes(q) ||
          l.targetName.toLowerCase().includes(q) ||
          l.details.toLowerCase().includes(q)
      );
    }
    if (resultFilter && resultFilter !== 'all') {
      logs = logs.filter((l) => l.result === resultFilter);
    }
    return logs;
  },

  async verifyAuditLogIntegrity(): Promise<AuditIntegrityReport> {
    let entriesAsc: AuditLogEntry[] = [];
    const pool = getActivePoolOrThrowInProd();
    if (pool) {
      try {
        const res = await pool.query<{
          id: string;
          occurred_at: Date;
          actor_name: string;
          actor_email: string;
          actor_role: AuditLogEntry['actorRole'];
          action: string;
          target_type: AuditLogEntry['targetType'];
          target_name: string;
          result: AuditLogEntry['result'];
          details: string;
          source_ip: string;
          data_source: AuditLogEntry['dataSource'];
          prev_hash: string | null;
          entry_hash: string | null;
        }>(
          `SELECT id, occurred_at, actor_name, actor_email, actor_role, action, target_type, target_name,
                  result, details, source_ip, data_source, prev_hash, entry_hash
           FROM audit_logs ORDER BY occurred_at ASC, id ASC LIMIT 5000`
        );
        entriesAsc = res.rows.map((r) => ({
          id: r.id,
          timestamp: safeIso(r.occurred_at),
          actorName: r.actor_name,
          actorEmail: r.actor_email,
          actorRole: r.actor_role,
          action: r.action,
          targetType: r.target_type,
          targetName: r.target_name,
          result: r.result,
          details: r.details,
          sourceIp: r.source_ip || '0.0.0.0',
          dataSource: r.data_source,
          prevHash: r.prev_hash,
          entryHash: r.entry_hash,
        }));
      } catch (err) {
        rethrowIfStrict('verifyAuditLogIntegrity', err);
      }
    } else if (!isStrictNoMockData()) {
      entriesAsc = [...previewAppendOnlyAuditLogs].reverse();
    }

    let chainedEntriesCount = 0;
    let unhashedLegacyCount = 0;
    const brokenEntryIds: string[] = [];
    let expectedPrevHash: string | null = null;

    for (const entry of entriesAsc) {
      if (!entry.entryHash) {
        unhashedLegacyCount += 1;
        continue;
      }
      chainedEntriesCount += 1;
      if ((entry.prevHash ?? null) !== expectedPrevHash) {
        brokenEntryIds.push(entry.id);
      } else {
        const recomputed = computeAuditEntryHash(entry.prevHash ?? null, entry);
        if (recomputed !== entry.entryHash) {
          brokenEntryIds.push(entry.id);
        }
      }
      expectedPrevHash = entry.entryHash;
    }

    return {
      verified: brokenEntryIds.length === 0,
      totalEntriesChecked: entriesAsc.length,
      chainedEntriesCount,
      unhashedLegacyCount,
      brokenEntryIds,
      latestEntryHash: expectedPrevHash,
    };
  },

  async recordSystemEvent(
    severity: 'info' | 'warning' | 'error',
    category: string,
    message: string,
    metadata?: Record<string, unknown>
  ): Promise<void> {
    const pool = getPool();
    if (!pool) return;
    try {
      const sanitizedMessage = sanitizeLogString(message);
      const sanitizedMetadata = metadata ? redactSensitiveData(metadata) : null;
      await pool.query(
        `INSERT INTO system_events (severity, category, message, metadata) VALUES ($1,$2,$3,$4::jsonb)`,
        [severity, category, sanitizedMessage, sanitizedMetadata ? JSON.stringify(sanitizedMetadata) : null]
      );
    } catch {
      // non-fatal observability log
    }
  },

  /* ===========================
     SYSTEM SETTINGS & NOTIFICATIONS
     =========================== */

  async getSystemSettings(): Promise<SystemSettings> {
    const pool = getActivePoolOrThrowInProd();
    if (pool) {
      try {
        const res = await pool.query<{ settings_json: SystemSettings }>(
          `SELECT settings_json FROM system_settings WHERE key = 'global'`
        );
        if (res.rows[0]?.settings_json) {
          return { ...mockStore.settings, ...res.rows[0].settings_json };
        }
        if (isStrictNoMockData()) {
          return {
            readOnlyDemoMode: false,
            requireChangeConfirmation: true,
            staleDeviceThresholdDays: 90,
            complianceSlaTargetPercent: 95,
            alertOnFailureCountThreshold: 3,
            autoDetectApiOverlap: true,
          };
        }
      } catch (err) {
        rethrowIfStrict('getSystemSettings', err);
      }
    }
    return mockStore.settings;
  },

  async updateSystemSettings(patch: Partial<SystemSettings>, tx?: PoolClient | null): Promise<SystemSettings> {
    const current = await this.getSystemSettings();
    const updated: SystemSettings = { ...current, ...patch };
    if (!isStrictNoMockData()) {
      mockStore.settings = updated;
    }

    const executor = tx ?? getActivePoolOrThrowInProd();
    if (executor) {
      try {
        await executor.query(
          `INSERT INTO system_settings (key, settings_json, updated_at)
           VALUES ('global', $1::jsonb, NOW())
           ON CONFLICT (key) DO UPDATE SET settings_json = EXCLUDED.settings_json, updated_at = NOW()`,
          [JSON.stringify(updated)]
        );
      } catch (err) {
        if (tx) throw err;
        rethrowIfStrict('updateSystemSettings', err);
      }
    }
    return updated;
  },

  async listNotifications(): Promise<NotificationAlert[]> {
    const pool = getActivePoolOrThrowInProd();
    if (pool) {
      try {
        const res = await pool.query<{
          id: string;
          severity: NotificationAlert['severity'];
          category: NotificationAlert['category'];
          title: string;
          message: string;
          affected_count: number;
          created_at: Date;
          acknowledged: boolean;
          recommended_action: string;
          related_module: NotificationAlert['relatedModule'];
        }>(
          `SELECT id, severity, category, title, message, affected_count, created_at, acknowledged, recommended_action, related_module
           FROM operational_alerts ORDER BY created_at DESC LIMIT 200`
        );
        return res.rows.map((r) => ({
          id: r.id,
          severity: r.severity,
          category: r.category,
          title: r.title,
          message: r.message,
          affectedCount: r.affected_count,
          createdAt: safeIso(r.created_at),
          acknowledged: r.acknowledged,
          recommendedAction: r.recommended_action,
          relatedModule: r.related_module,
        }));
      } catch (err) {
        rethrowIfStrict('listNotifications', err);
      }
    }
    return isStrictNoMockData() ? liveNoDbCache.notifications : mockStore.notifications;
  },

  async acknowledgeNotification(id: string, acknowledged: boolean, tx?: PoolClient | null): Promise<NotificationAlert | null> {
    const executor = tx ?? getActivePoolOrThrowInProd();
    if (executor) {
      try {
        const res = await executor.query<{
          id: string;
          severity: NotificationAlert['severity'];
          category: NotificationAlert['category'];
          title: string;
          message: string;
          affected_count: number;
          created_at: Date;
          acknowledged: boolean;
          recommended_action: string;
          related_module: NotificationAlert['relatedModule'];
        }>(
          `UPDATE operational_alerts SET acknowledged = $2 WHERE id = $1
           RETURNING id, severity, category, title, message, affected_count, created_at, acknowledged, recommended_action, related_module`,
          [id, acknowledged]
        );
        if (res.rows[0]) {
          const r = res.rows[0];
          return {
            id: r.id,
            severity: r.severity,
            category: r.category,
            title: r.title,
            message: r.message,
            affectedCount: r.affected_count,
            createdAt: safeIso(r.created_at),
            acknowledged: r.acknowledged,
            recommendedAction: r.recommended_action,
            relatedModule: r.related_module,
          };
        }
        return null;
      } catch (err) {
        if (tx) throw err;
        rethrowIfStrict('acknowledgeNotification', err);
      }
    }
    if (isStrictNoMockData()) return null;
    const alert = mockStore.notifications.find((n) => n.id === id);
    if (!alert) return null;
    alert.acknowledged = acknowledged;
    return alert;
  },

  /* ===========================
     DEPLOYMENT GROUPS & DEVICES
     =========================== */

  async listDevices(): Promise<ManagedWindowsDevice[]> {
    const pool = getActivePoolOrThrowInProd();
    if (pool) {
      try {
        const devRes = await pool.query<{
          id: string;
          intune_device_id: string;
          azure_ad_device_id: string;
          device_name: string;
          assigned_user: string;
          user_principal_name: string;
          department: string;
          windows_edition: ManagedWindowsDevice['windowsEdition'];
          windows_version: ManagedWindowsDevice['windowsVersion'];
          os_build: string;
          target_version: string;
          last_check_in: Date | null;
          days_since_check_in: number | null;
          update_status: ManagedWindowsDevice['updateStatus'];
          compliance_status: ManagedWindowsDevice['complianceStatus'];
          security_state: ManagedWindowsDevice['securityState'];
          deployment_group_id: string | null;
          deployment_group: DeploymentGroupType;
          ring_name: string;
          pending_updates_count: number;
          last_error_code: string | null;
          last_error_message: string | null;
          bitlocker_encrypted: boolean | null;
          bitlocker_status: BitLockerStatus | null;
          windows11_eligible: boolean | null;
          win11_eligibility_status: Win11EligibilityStatus | null;
          hardware_readiness_json: HardwareReadinessAssessment | null;
        }>(
          `SELECT id, intune_device_id, azure_ad_device_id, device_name, assigned_user, user_principal_name,
                  department, windows_edition, windows_version, os_build, target_version, last_check_in,
                  days_since_check_in, update_status, compliance_status, security_state, deployment_group_id,
                  deployment_group, ring_name, pending_updates_count, last_error_code, last_error_message,
                  bitlocker_encrypted, bitlocker_status, windows11_eligible, win11_eligibility_status, hardware_readiness_json
           FROM managed_devices WHERE deleted_at IS NULL ORDER BY device_name ASC`
        );

        const histRes = await pool.query<{
          id: string;
          device_id: string;
          kb_number: string;
          title: string;
          category: DeviceUpdateHistoryItem['category'];
          installed_at: Date;
          result: DeviceUpdateHistoryItem['result'];
          error_code: string | null;
        }>(`SELECT id, device_id, kb_number, title, category, installed_at, result, error_code FROM device_update_history ORDER BY installed_at DESC`);

        const histByDevice = new Map<string, DeviceUpdateHistoryItem[]>();
        for (const h of histRes.rows) {
          const arr = histByDevice.get(h.device_id) ?? [];
          arr.push({
            id: h.id,
            kbNumber: h.kb_number,
            title: h.title,
            category: h.category,
            installedAt: safeIso(h.installed_at),
            result: h.result,
            errorCode: h.error_code ?? undefined,
          });
          histByDevice.set(h.device_id, arr);
        }

        return devRes.rows.map((r) => {
          const lastCheckIn = safeIsoNullable(r.last_check_in);
          const daysSinceCheckIn =
            lastCheckIn !== null
              ? Math.max(
                  r.days_since_check_in ?? 0,
                  Math.floor((Date.now() - new Date(lastCheckIn).getTime()) / (24 * 60 * 60 * 1000))
                )
              : null;
          const bitLockerEncrypted = r.bitlocker_encrypted ?? null;
          const bitLockerStatus: BitLockerStatus =
            r.bitlocker_status ??
            (bitLockerEncrypted === true
              ? 'Encrypted'
              : bitLockerEncrypted === false
              ? 'Not Encrypted'
              : 'Unknown');
          const windows11Eligible = r.windows11_eligible ?? null;
          const eligibilityStatus: Win11EligibilityStatus =
            r.win11_eligibility_status ??
            (r.windows_edition.startsWith('Windows 11')
              ? 'Already Windows 11'
              : windows11Eligible === true
              ? 'Eligible'
              : windows11Eligible === false
              ? 'Not Eligible'
              : 'Unknown');
          const hardwareReadiness: HardwareReadinessAssessment = r.hardware_readiness_json ?? {
            status: eligibilityStatus,
            tpmStatus: 'Unknown',
            secureBootStatus: 'Unknown',
            cpuCompatible: null,
            ramGb: null,
            storageFreeGb: null,
            assessmentSource: 'Database Record',
          };

          return {
            id: r.id,
            deviceId: r.intune_device_id,
            azureAdDeviceId: r.azure_ad_device_id,
            deviceName: r.device_name,
            assignedUser: r.assigned_user,
            userPrincipalName: r.user_principal_name,
            department: r.department,
            windowsEdition: r.windows_edition,
            windowsVersion: r.windows_version,
            osBuild: r.os_build,
            targetVersion: r.target_version,
            lastCheckIn,
            daysSinceCheckIn,
            updateStatus: r.update_status,
            complianceStatus: r.compliance_status,
            securityState: r.security_state,
            deploymentGroupId: r.deployment_group_id ?? '',
            deploymentGroup: r.deployment_group || 'Unassigned',
            ringName: r.ring_name,
            pendingUpdatesCount: r.pending_updates_count,
            lastErrorCode: r.last_error_code ?? undefined,
            lastErrorMessage: r.last_error_message ?? undefined,
            bitLockerEncrypted,
            bitLockerStatus,
            windows11Eligible,
            hardwareReadiness,
            updateHistory: histByDevice.get(r.id) ?? [],
          };
        });
      } catch (err) {
        rethrowIfStrict('listDevices', err);
      }
    }
    return isStrictNoMockData() ? liveNoDbCache.devices : mockStore.devices;
  },

  async getDeviceById(id: string): Promise<ManagedWindowsDevice | undefined> {
    const devices = await this.listDevices();
    return devices.find((d) => d.id === id);
  },

  async listDeploymentGroups(): Promise<DeploymentGroup[]> {
    const devices = await this.listDevices();
    const pool = getActivePoolOrThrowInProd();
    let groups = isStrictNoMockData() ? liveNoDbCache.deploymentGroups : mockStore.deploymentGroups;
    if (pool) {
      try {
        const res = await pool.query<{
          id: string;
          entra_group_id: string;
          name: string;
          tier: DeploymentGroupType;
          description: string;
          ring_id: string;
          ring_name: string;
          maintenance_window: string;
          owner_email: string;
        }>(
          `SELECT id, entra_group_id, name, tier, description, ring_id, ring_name, maintenance_window, owner_email
           FROM deployment_groups ORDER BY tier ASC`
        );
        groups = res.rows.map((r) => ({
          id: r.id,
          entraGroupId: r.entra_group_id,
          name: r.name,
          tier: r.tier,
          description: r.description,
          ringId: r.ring_id,
          ringName: r.ring_name,
          deviceCount: 0,
          upToDateCount: 0,
          pendingCount: 0,
          failedCount: 0,
          compliancePercent: 100,
          maintenanceWindow: r.maintenance_window,
          ownerEmail: r.owner_email,
        }));
      } catch (err) {
        rethrowIfStrict('listDeploymentGroups', err);
      }
    }
    return computeDeviceDistributionMetrics(groups, devices);
  },

  async reassignDeviceGroup(
    deviceId: string,
    targetGroupId: string,
    tx?: PoolClient | null
  ): Promise<{ device: ManagedWindowsDevice; groups: DeploymentGroup[] } | null> {
    const devices = await this.listDevices();
    const groups = await this.listDeploymentGroups();
    const device = devices.find((d) => d.id === deviceId);
    const targetGroup = groups.find((g) => g.id === targetGroupId);
    if (!device || !targetGroup) return null;

    device.deploymentGroupId = targetGroup.id;
    device.deploymentGroup = targetGroup.tier;
    device.ringName = targetGroup.ringName;

    const executor = tx ?? getActivePoolOrThrowInProd();
    if (executor) {
      try {
        await executor.query(
          `UPDATE managed_devices
           SET deployment_group_id = $2, deployment_group = $3, ring_name = $4
           WHERE id = $1`,
          [device.id, targetGroup.id, targetGroup.tier, targetGroup.ringName]
        );
      } catch (err) {
        if (tx) throw err;
        rethrowIfStrict('reassignDeviceGroup', err);
      }
    } else if (!isStrictNoMockData()) {
      const memDev = mockStore.devices.find((d) => d.id === deviceId);
      if (memDev) {
        memDev.deploymentGroupId = targetGroup.id;
        memDev.deploymentGroup = targetGroup.tier;
        memDev.ringName = targetGroup.ringName;
      }
    }

    const updatedGroups = computeDeviceDistributionMetrics(groups, devices);
    return { device, groups: updatedGroups };
  },

  /* ===========================
     POLICIES (RINGS, FEATURE, QUALITY, DRIVER)
     =========================== */

  async listUpdateRings(): Promise<UpdateRingPolicy[]> {
    const groups = await this.listDeploymentGroups();
    const pool = getActivePoolOrThrowInProd();
    let rings = isStrictNoMockData() ? liveNoDbCache.updateRings : mockStore.updateRings;
    if (pool) {
      try {
        const res = await pool.query<{
          id: string;
          name: string;
          description: string;
          api_plane: UpdateRingPolicy['apiPlane'];
          deployment_group: DeploymentGroupType;
          assigned_group_id: string;
          quality_update_deferral_days: number;
          feature_update_deferral_days: number;
          deadline_quality_days: number;
          deadline_feature_days: number;
          grace_period_days: number;
          auto_restart_behavior: UpdateRingPolicy['autoRestartBehavior'];
          active_hours_start: string;
          active_hours_end: string;
          allow_windows11_upgrade: boolean;
          status: UpdateRingPolicy['status'];
          modified_by: string;
          updated_at: Date;
        }>(
          `SELECT id, name, description, api_plane, deployment_group, assigned_group_id,
                  quality_update_deferral_days, feature_update_deferral_days, deadline_quality_days,
                  deadline_feature_days, grace_period_days, auto_restart_behavior, active_hours_start,
                  active_hours_end, allow_windows11_upgrade, status, modified_by, updated_at
           FROM update_rings WHERE deleted_at IS NULL ORDER BY updated_at DESC`
        );
        rings = res.rows.map((r) => ({
          id: r.id,
          name: r.name,
          description: r.description,
          apiPlane: r.api_plane,
          deploymentGroup: r.deployment_group,
          assignedGroupId: r.assigned_group_id,
          qualityUpdateDeferralDays: r.quality_update_deferral_days,
          featureUpdateDeferralDays: r.feature_update_deferral_days,
          deadlineForQualityUpdatesDays: r.deadline_quality_days,
          deadlineForFeatureUpdatesDays: r.deadline_feature_days,
          gracePeriodDays: r.grace_period_days,
          autoRestartBehavior: r.auto_restart_behavior,
          activeHoursStart: r.active_hours_start,
          activeHoursEnd: r.active_hours_end,
          allowWindows11Upgrade: r.allow_windows11_upgrade,
          status: r.status,
          assignedDevices: 0,
          complianceRate: 100,
          lastModified: safeIso(r.updated_at),
          modifiedBy: r.modified_by,
        }));
      } catch (err) {
        rethrowIfStrict('listUpdateRings', err);
      }
    }

    return rings.map((ring) => {
      const grp = groups.find((g) => g.entraGroupId === ring.assignedGroupId || g.tier === ring.deploymentGroup);
      return grp ? { ...ring, assignedDevices: grp.deviceCount, complianceRate: grp.compliancePercent } : ring;
    });
  },

  async saveUpdateRing(ring: UpdateRingPolicy, tx?: PoolClient | null): Promise<UpdateRingPolicy> {
    const executor = tx ?? getActivePoolOrThrowInProd();
    if (executor) {
      try {
        await executor.query(
          `INSERT INTO update_rings (
             id, intune_policy_id, name, description, api_plane, deployment_group, assigned_group_id,
             quality_update_deferral_days, feature_update_deferral_days, deadline_quality_days,
             deadline_feature_days, grace_period_days, auto_restart_behavior,
             active_hours_start, active_hours_end, allow_windows11_upgrade, status, modified_by, updated_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
           ON CONFLICT (id) DO UPDATE SET
             name = EXCLUDED.name,
             description = EXCLUDED.description,
             deployment_group = EXCLUDED.deployment_group,
             assigned_group_id = EXCLUDED.assigned_group_id,
             quality_update_deferral_days = EXCLUDED.quality_update_deferral_days,
             feature_update_deferral_days = EXCLUDED.feature_update_deferral_days,
             deadline_quality_days = EXCLUDED.deadline_quality_days,
             deadline_feature_days = EXCLUDED.deadline_feature_days,
             grace_period_days = EXCLUDED.grace_period_days,
             auto_restart_behavior = EXCLUDED.auto_restart_behavior,
             active_hours_start = EXCLUDED.active_hours_start,
             active_hours_end = EXCLUDED.active_hours_end,
             allow_windows11_upgrade = EXCLUDED.allow_windows11_upgrade,
             status = EXCLUDED.status,
             modified_by = EXCLUDED.modified_by,
             updated_at = EXCLUDED.updated_at`,
          [
            ring.id,
            ring.id,
            ring.name,
            ring.description,
            ring.apiPlane,
            ring.deploymentGroup,
            ring.assignedGroupId,
            ring.qualityUpdateDeferralDays,
            ring.featureUpdateDeferralDays,
            ring.deadlineForQualityUpdatesDays,
            ring.deadlineForFeatureUpdatesDays,
            ring.gracePeriodDays,
            ring.autoRestartBehavior,
            ring.activeHoursStart,
            ring.activeHoursEnd,
            ring.allowWindows11Upgrade,
            ring.status,
            ring.modifiedBy,
            new Date(ring.lastModified),
          ]
        );
        return ring;
      } catch (err) {
        if (tx) throw err;
        rethrowIfStrict('saveUpdateRing', err);
      }
    }
    const targetList = isStrictNoMockData() ? liveNoDbCache.updateRings : mockStore.updateRings;
    const idx = targetList.findIndex((r) => r.id === ring.id);
    if (idx >= 0) {
      targetList[idx] = ring;
    } else {
      targetList.unshift(ring);
    }
    return ring;
  },

  async listFeaturePolicies(): Promise<FeatureUpdatePolicy[]> {
    const pool = getActivePoolOrThrowInProd();
    if (pool) {
      try {
        const res = await pool.query<{
          id: string;
          name: string;
          description: string;
          api_plane: FeatureUpdatePolicy['apiPlane'];
          target_version: string;
          rollout_mode: FeatureUpdatePolicy['rolloutMode'];
          offer_start_date: string;
          offer_interval_days: number | null;
          devices_per_offer: number | null;
          assigned_group_id: string;
          deployment_group: DeploymentGroupType;
          status: FeatureUpdatePolicy['status'];
          succeeded_count: number;
          in_progress_count: number;
          failed_count: number;
          updated_at: Date;
        }>(
          `SELECT id, name, description, api_plane, target_version, rollout_mode, offer_start_date,
                  offer_interval_days, devices_per_offer, assigned_group_id, deployment_group, status,
                  succeeded_count, in_progress_count, failed_count, updated_at
           FROM feature_update_policies WHERE deleted_at IS NULL ORDER BY updated_at DESC`
        );
        return res.rows.map((r) => ({
          id: r.id,
          name: r.name,
          description: r.description,
          apiPlane: r.api_plane,
          targetVersion: r.target_version,
          rolloutMode: r.rollout_mode,
          offerStartDate: r.offer_start_date,
          offerIntervalDays: r.offer_interval_days ?? undefined,
          devicesPerOffer: r.devices_per_offer ?? undefined,
          assignedGroupId: r.assigned_group_id,
          deploymentGroup: r.deployment_group,
          status: r.status,
          succeededCount: r.succeeded_count,
          inProgressCount: r.in_progress_count,
          failedCount: r.failed_count,
          lastModified: safeIso(r.updated_at),
        }));
      } catch (err) {
        rethrowIfStrict('listFeaturePolicies', err);
      }
    }
    return isStrictNoMockData() ? liveNoDbCache.featurePolicies : mockStore.featurePolicies;
  },

  async saveFeaturePolicy(fp: FeatureUpdatePolicy, tx?: PoolClient | null): Promise<FeatureUpdatePolicy> {
    const executor = tx ?? getActivePoolOrThrowInProd();
    if (executor) {
      try {
        await executor.query(
          `INSERT INTO feature_update_policies (
             id, graph_deployment_id, name, description, api_plane, target_version, rollout_mode,
             offer_start_date, offer_interval_days, devices_per_offer, assigned_group_id,
             deployment_group, status, succeeded_count, in_progress_count, failed_count, updated_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
           ON CONFLICT (id) DO UPDATE SET
             name = EXCLUDED.name, description = EXCLUDED.description, target_version = EXCLUDED.target_version,
             rollout_mode = EXCLUDED.rollout_mode, offer_start_date = EXCLUDED.offer_start_date,
             status = EXCLUDED.status, succeeded_count = EXCLUDED.succeeded_count,
             in_progress_count = EXCLUDED.in_progress_count, failed_count = EXCLUDED.failed_count,
             updated_at = EXCLUDED.updated_at`,
          [
            fp.id,
            fp.id,
            fp.name,
            fp.description,
            fp.apiPlane,
            fp.targetVersion,
            fp.rolloutMode,
            fp.offerStartDate,
            fp.offerIntervalDays ?? null,
            fp.devicesPerOffer ?? null,
            fp.assignedGroupId,
            fp.deploymentGroup,
            fp.status,
            fp.succeededCount,
            fp.inProgressCount,
            fp.failedCount,
            new Date(fp.lastModified),
          ]
        );
        return fp;
      } catch (err) {
        if (tx) throw err;
        rethrowIfStrict('saveFeaturePolicy', err);
      }
    }
    const targetList = isStrictNoMockData() ? liveNoDbCache.featurePolicies : mockStore.featurePolicies;
    const idx = targetList.findIndex((p) => p.id === fp.id);
    if (idx >= 0) targetList[idx] = fp;
    else targetList.unshift(fp);
    return fp;
  },

  async listQualityPolicies(): Promise<QualityUpdatePolicy[]> {
    const pool = getActivePoolOrThrowInProd();
    if (pool) {
      try {
        const res = await pool.query<{
          id: string;
          name: string;
          description: string;
          api_plane: QualityUpdatePolicy['apiPlane'];
          release_id: string;
          kb_article: string;
          expedite_enabled: boolean;
          days_until_forced_reboot: number;
          assigned_group_id: string;
          deployment_group: DeploymentGroupType;
          status: QualityUpdatePolicy['status'];
          installed_count: number;
          pending_count: number;
          failed_count: number;
          updated_at: Date;
        }>(
          `SELECT id, name, description, api_plane, release_id, kb_article, expedite_enabled,
                  days_until_forced_reboot, assigned_group_id, deployment_group, status,
                  installed_count, pending_count, failed_count, updated_at
           FROM quality_update_policies WHERE deleted_at IS NULL ORDER BY updated_at DESC`
        );
        return res.rows.map((r) => ({
          id: r.id,
          name: r.name,
          description: r.description,
          apiPlane: r.api_plane,
          releaseId: r.release_id,
          kbArticle: r.kb_article,
          expediteEnabled: r.expedite_enabled,
          daysUntilForcedReboot: r.days_until_forced_reboot,
          assignedGroupId: r.assigned_group_id,
          deploymentGroup: r.deployment_group,
          status: r.status,
          installedCount: r.installed_count,
          pendingCount: r.pending_count,
          failedCount: r.failed_count,
          lastModified: safeIso(r.updated_at),
        }));
      } catch (err) {
        rethrowIfStrict('listQualityPolicies', err);
      }
    }
    return isStrictNoMockData() ? liveNoDbCache.qualityPolicies : mockStore.qualityPolicies;
  },

  async saveQualityPolicy(qp: QualityUpdatePolicy, tx?: PoolClient | null): Promise<QualityUpdatePolicy> {
    const executor = tx ?? getActivePoolOrThrowInProd();
    if (executor) {
      try {
        await executor.query(
          `INSERT INTO quality_update_policies (
             id, graph_policy_id, name, description, api_plane, release_id, kb_article, expedite_enabled,
             days_until_forced_reboot, assigned_group_id, deployment_group, status,
             installed_count, pending_count, failed_count, updated_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
           ON CONFLICT (id) DO UPDATE SET
             name = EXCLUDED.name, description = EXCLUDED.description, status = EXCLUDED.status,
             installed_count = EXCLUDED.installed_count, pending_count = EXCLUDED.pending_count,
             failed_count = EXCLUDED.failed_count, updated_at = EXCLUDED.updated_at`,
          [
            qp.id,
            qp.id,
            qp.name,
            qp.description,
            qp.apiPlane,
            qp.releaseId,
            qp.kbArticle,
            qp.expediteEnabled,
            qp.daysUntilForcedReboot,
            qp.assignedGroupId,
            qp.deploymentGroup,
            qp.status,
            qp.installedCount,
            qp.pendingCount,
            qp.failedCount,
            new Date(qp.lastModified),
          ]
        );
        return qp;
      } catch (err) {
        if (tx) throw err;
        rethrowIfStrict('saveQualityPolicy', err);
      }
    }
    const targetList = isStrictNoMockData() ? liveNoDbCache.qualityPolicies : mockStore.qualityPolicies;
    const idx = targetList.findIndex((p) => p.id === qp.id);
    if (idx >= 0) targetList[idx] = qp;
    else targetList.unshift(qp);
    return qp;
  },

  async listDriverPolicies(): Promise<DriverUpdatePolicy[]> {
    const pool = getActivePoolOrThrowInProd();
    if (pool) {
      try {
        const res = await pool.query<{
          id: string;
          name: string;
          description: string;
          api_plane: DriverUpdatePolicy['apiPlane'];
          approval_method: DriverUpdatePolicy['approvalMethod'];
          deferral_days: number;
          assigned_group_id: string;
          deployment_group: DeploymentGroupType;
          approved_drivers_count: number;
          pending_review_count: number;
          status: DriverUpdatePolicy['status'];
          updated_at: Date;
        }>(
          `SELECT id, name, description, api_plane, approval_method, deferral_days, assigned_group_id,
                  deployment_group, approved_drivers_count, pending_review_count, status, updated_at
           FROM driver_update_policies WHERE deleted_at IS NULL ORDER BY updated_at DESC`
        );
        return res.rows.map((r) => ({
          id: r.id,
          name: r.name,
          description: r.description,
          apiPlane: r.api_plane,
          approvalMethod: r.approval_method,
          deferralDays: r.deferral_days,
          assignedGroupId: r.assigned_group_id,
          deploymentGroup: r.deployment_group,
          approvedDriversCount: r.approved_drivers_count,
          pendingReviewCount: r.pending_review_count,
          status: r.status,
          lastModified: safeIso(r.updated_at),
        }));
      } catch (err) {
        rethrowIfStrict('listDriverPolicies', err);
      }
    }
    return isStrictNoMockData() ? liveNoDbCache.driverPolicies : mockStore.driverPolicies;
  },

  async saveDriverPolicy(dp: DriverUpdatePolicy, tx?: PoolClient | null): Promise<DriverUpdatePolicy> {
    const executor = tx ?? getActivePoolOrThrowInProd();
    if (executor) {
      try {
        await executor.query(
          `INSERT INTO driver_update_policies (
             id, graph_policy_id, name, description, api_plane, approval_method, deferral_days,
             assigned_group_id, deployment_group, approved_drivers_count, pending_review_count, status, updated_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
           ON CONFLICT (id) DO UPDATE SET
             approval_method = EXCLUDED.approval_method, status = EXCLUDED.status,
             approved_drivers_count = EXCLUDED.approved_drivers_count,
             pending_review_count = EXCLUDED.pending_review_count, updated_at = EXCLUDED.updated_at`,
          [
            dp.id,
            dp.id,
            dp.name,
            dp.description,
            dp.apiPlane,
            dp.approvalMethod,
            dp.deferralDays,
            dp.assignedGroupId,
            dp.deploymentGroup,
            dp.approvedDriversCount,
            dp.pendingReviewCount,
            dp.status,
            new Date(dp.lastModified),
          ]
        );
        return dp;
      } catch (err) {
        if (tx) throw err;
        rethrowIfStrict('saveDriverPolicy', err);
      }
    }
    const targetList = isStrictNoMockData() ? liveNoDbCache.driverPolicies : mockStore.driverPolicies;
    const idx = targetList.findIndex((p) => p.id === dp.id);
    if (idx >= 0) targetList[idx] = dp;
    else targetList.unshift(dp);
    return dp;
  },

  async detectPolicyConflicts(): Promise<PolicyConflictWarning[]> {
    const [rings, featurePolicies, groups, settings] = await Promise.all([
      this.listUpdateRings(),
      this.listFeaturePolicies(),
      this.listDeploymentGroups(),
      this.getSystemSettings(),
    ]);
    return detectConflictsOnPolicies(rings, featurePolicies, groups, settings.autoDetectApiOverlap);
  },

  /* ===========================
     GRAPH SYNC PERSISTENCE
     =========================== */

  async applySyncedGraphSnapshot(payload: {
    devices: ManagedWindowsDevice[];
    removedDeviceIds?: string[];
    isDelta?: boolean;
    isTruncated?: boolean;
    updateRings: UpdateRingPolicy[];
    featurePolicies?: FeatureUpdatePolicy[];
    qualityPolicies?: QualityUpdatePolicy[];
    driverPolicies?: DriverUpdatePolicy[];
    deploymentGroups?: DeploymentGroup[];
  }): Promise<void> {
    const isDelta = Boolean(payload.isDelta);
    const removedIds = payload.removedDeviceIds ?? [];
    const pool = getActivePoolOrThrowInProd();
    if (pool) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');

        if (payload.deploymentGroups && payload.deploymentGroups.length > 0) {
          for (const grp of payload.deploymentGroups) {
            await client.query(
              `INSERT INTO deployment_groups (id, entra_group_id, name, tier, description, ring_id, ring_name, maintenance_window, owner_email, updated_at)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NOW())
               ON CONFLICT (entra_group_id) DO UPDATE SET
                 name = EXCLUDED.name, description = EXCLUDED.description, ring_id = EXCLUDED.ring_id,
                 ring_name = EXCLUDED.ring_name, owner_email = EXCLUDED.owner_email, updated_at = NOW()`,
              [grp.id, grp.entraGroupId, grp.name, grp.tier, grp.description, grp.ringId, grp.ringName, grp.maintenanceWindow, grp.ownerEmail]
            );
          }
        }

        const syncedDeviceIds: string[] = [];
        for (const dev of payload.devices) {
          syncedDeviceIds.push(dev.deviceId);
          await client.query(
            `INSERT INTO managed_devices (
               id, intune_device_id, azure_ad_device_id, device_name, assigned_user, user_principal_name,
               department, windows_edition, windows_version, os_build, target_version, last_check_in,
               days_since_check_in, update_status, compliance_status, security_state, deployment_group_id,
               deployment_group, ring_name, pending_updates_count, last_error_code, last_error_message,
               bitlocker_encrypted, bitlocker_status, windows11_eligible, win11_eligibility_status,
               hardware_readiness_json, deleted_at, synced_from_graph_at
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27::jsonb,NULL,NOW())
             ON CONFLICT (intune_device_id) DO UPDATE SET
               azure_ad_device_id = EXCLUDED.azure_ad_device_id,
               device_name = EXCLUDED.device_name,
               assigned_user = EXCLUDED.assigned_user,
               user_principal_name = EXCLUDED.user_principal_name,
               department = EXCLUDED.department,
               windows_edition = EXCLUDED.windows_edition,
               windows_version = EXCLUDED.windows_version,
               os_build = EXCLUDED.os_build,
               target_version = EXCLUDED.target_version,
               last_check_in = EXCLUDED.last_check_in,
               days_since_check_in = EXCLUDED.days_since_check_in,
               update_status = EXCLUDED.update_status,
               compliance_status = EXCLUDED.compliance_status,
               security_state = EXCLUDED.security_state,
               deployment_group_id = EXCLUDED.deployment_group_id,
               deployment_group = EXCLUDED.deployment_group,
               ring_name = EXCLUDED.ring_name,
               pending_updates_count = EXCLUDED.pending_updates_count,
               last_error_code = EXCLUDED.last_error_code,
               last_error_message = EXCLUDED.last_error_message,
               bitlocker_encrypted = EXCLUDED.bitlocker_encrypted,
               bitlocker_status = EXCLUDED.bitlocker_status,
               windows11_eligible = EXCLUDED.windows11_eligible,
               win11_eligibility_status = EXCLUDED.win11_eligibility_status,
               hardware_readiness_json = EXCLUDED.hardware_readiness_json,
               deleted_at = NULL,
               synced_from_graph_at = NOW()`,
            [
              dev.id,
              dev.deviceId,
              dev.azureAdDeviceId,
              dev.deviceName,
              dev.assignedUser,
              dev.userPrincipalName,
              dev.department,
              dev.windowsEdition,
              dev.windowsVersion,
              dev.osBuild,
              dev.targetVersion,
              dev.lastCheckIn ? new Date(dev.lastCheckIn) : null,
              dev.daysSinceCheckIn,
              dev.updateStatus,
              dev.complianceStatus,
              dev.securityState,
              dev.deploymentGroupId || null,
              dev.deploymentGroup,
              dev.ringName,
              dev.pendingUpdatesCount,
              dev.lastErrorCode ?? null,
              dev.lastErrorMessage ?? null,
              dev.bitLockerEncrypted,
              dev.bitLockerStatus,
              dev.windows11Eligible,
              dev.hardwareReadiness.status,
              JSON.stringify(dev.hardwareReadiness),
            ]
          );
        }

        if (isDelta) {
          if (removedIds.length > 0) {
            await client.query(
              `UPDATE managed_devices SET deleted_at = NOW() WHERE intune_device_id = ANY($1::text[]) AND deleted_at IS NULL`,
              [removedIds]
            );
          }
        } else if (syncedDeviceIds.length > 0 && !payload.isTruncated) {
          await client.query(
            `UPDATE managed_devices SET deleted_at = NOW() WHERE intune_device_id <> ALL($1::text[]) AND deleted_at IS NULL`,
            [syncedDeviceIds]
          );
        }

        for (const ring of payload.updateRings) {
          await client.query(
            `INSERT INTO update_rings (
               id, intune_policy_id, name, description, api_plane, deployment_group, assigned_group_id,
               quality_update_deferral_days, feature_update_deferral_days, deadline_quality_days,
               deadline_feature_days, grace_period_days, auto_restart_behavior,
               active_hours_start, active_hours_end, allow_windows11_upgrade, status, modified_by, deleted_at, updated_at
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,NULL,NOW())
             ON CONFLICT (id) DO UPDATE SET
               name = EXCLUDED.name,
               description = EXCLUDED.description,
               deployment_group = EXCLUDED.deployment_group,
               assigned_group_id = EXCLUDED.assigned_group_id,
               quality_update_deferral_days = EXCLUDED.quality_update_deferral_days,
               feature_update_deferral_days = EXCLUDED.feature_update_deferral_days,
               deadline_quality_days = EXCLUDED.deadline_quality_days,
               deadline_feature_days = EXCLUDED.deadline_feature_days,
               grace_period_days = EXCLUDED.grace_period_days,
               auto_restart_behavior = EXCLUDED.auto_restart_behavior,
               allow_windows11_upgrade = EXCLUDED.allow_windows11_upgrade,
               status = EXCLUDED.status,
               deleted_at = NULL,
               updated_at = NOW()`,
            [
              ring.id,
              ring.id,
              ring.name,
              ring.description,
              ring.apiPlane,
              ring.deploymentGroup,
              ring.assignedGroupId,
              ring.qualityUpdateDeferralDays,
              ring.featureUpdateDeferralDays,
              ring.deadlineForQualityUpdatesDays,
              ring.deadlineForFeatureUpdatesDays,
              ring.gracePeriodDays,
              ring.autoRestartBehavior,
              ring.activeHoursStart,
              ring.activeHoursEnd,
              ring.allowWindows11Upgrade,
              ring.status,
              ring.modifiedBy,
            ]
          );
        }

        for (const fp of payload.featurePolicies ?? []) {
          await client.query(
            `INSERT INTO feature_update_policies (
               id, graph_deployment_id, name, description, api_plane, target_version, rollout_mode,
               offer_start_date, offer_interval_days, devices_per_offer, assigned_group_id, deployment_group,
               status, succeeded_count, in_progress_count, failed_count, deleted_at, updated_at
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,NULL,$17)
             ON CONFLICT (id) DO UPDATE SET
               name = EXCLUDED.name, description = EXCLUDED.description, target_version = EXCLUDED.target_version,
               rollout_mode = EXCLUDED.rollout_mode, assigned_group_id = EXCLUDED.assigned_group_id,
               deployment_group = EXCLUDED.deployment_group, status = EXCLUDED.status, deleted_at = NULL, updated_at = EXCLUDED.updated_at`,
            [
              fp.id,
              fp.id,
              fp.name,
              fp.description,
              fp.apiPlane,
              fp.targetVersion,
              fp.rolloutMode,
              fp.offerStartDate,
              fp.offerIntervalDays ?? null,
              fp.devicesPerOffer ?? null,
              fp.assignedGroupId,
              fp.deploymentGroup,
              fp.status,
              fp.succeededCount,
              fp.inProgressCount,
              fp.failedCount,
              new Date(fp.lastModified),
            ]
          );
        }

        for (const qp of payload.qualityPolicies ?? []) {
          await client.query(
            `INSERT INTO quality_update_policies (
               id, graph_policy_id, name, description, api_plane, release_id, kb_article, expedite_enabled,
               days_until_forced_reboot, assigned_group_id, deployment_group, status, installed_count,
               pending_count, failed_count, deleted_at, updated_at
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,NULL,$16)
             ON CONFLICT (id) DO UPDATE SET
               name = EXCLUDED.name, expedite_enabled = EXCLUDED.expedite_enabled,
               assigned_group_id = EXCLUDED.assigned_group_id, deployment_group = EXCLUDED.deployment_group,
               status = EXCLUDED.status, deleted_at = NULL, updated_at = EXCLUDED.updated_at`,
            [
              qp.id,
              qp.id,
              qp.name,
              qp.description,
              qp.apiPlane,
              qp.releaseId,
              qp.kbArticle,
              qp.expediteEnabled,
              qp.daysUntilForcedReboot,
              qp.assignedGroupId,
              qp.deploymentGroup,
              qp.status,
              qp.installedCount,
              qp.pendingCount,
              qp.failedCount,
              new Date(qp.lastModified),
            ]
          );
        }

        for (const dp of payload.driverPolicies ?? []) {
          await client.query(
            `INSERT INTO driver_update_policies (
               id, graph_policy_id, name, description, api_plane, approval_method, deferral_days,
               assigned_group_id, deployment_group, approved_drivers_count, pending_review_count, status, deleted_at, updated_at
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,NULL,$13)
             ON CONFLICT (id) DO UPDATE SET
               name = EXCLUDED.name, approval_method = EXCLUDED.approval_method, deferral_days = EXCLUDED.deferral_days,
               assigned_group_id = EXCLUDED.assigned_group_id, deployment_group = EXCLUDED.deployment_group,
               status = EXCLUDED.status, deleted_at = NULL, updated_at = EXCLUDED.updated_at`,
            [
              dp.id,
              dp.id,
              dp.name,
              dp.description,
              dp.apiPlane,
              dp.approvalMethod,
              dp.deferralDays,
              dp.assignedGroupId,
              dp.deploymentGroup,
              dp.approvedDriversCount,
              dp.pendingReviewCount,
              dp.status,
              new Date(dp.lastModified),
            ]
          );
        }

        await client.query('COMMIT');
        return;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        console.error('[Sync DB Persist Error]', err instanceof Error ? err.message : err);
        rethrowIfStrict('applySyncedGraphSnapshot', err);
      } finally {
        client.release();
      }
    }

    const target = isStrictNoMockData() ? liveNoDbCache : mockStore;
    if (payload.deploymentGroups && payload.deploymentGroups.length > 0) {
      target.deploymentGroups = payload.deploymentGroups;
    }

    if (isDelta) {
      const removedSet = new Set(removedIds);
      const merged = new Map<string, ManagedWindowsDevice>();
      for (const existing of target.devices) {
        if (!removedSet.has(existing.deviceId) && !removedSet.has(existing.id)) {
          merged.set(existing.deviceId, existing);
        }
      }
      for (const dev of payload.devices) {
        merged.set(dev.deviceId, dev);
      }
      target.devices = Array.from(merged.values());
    } else if (payload.isTruncated) {
      // Never delete/drop previously cached devices when full pagination was truncated
      const merged = new Map<string, ManagedWindowsDevice>();
      for (const existing of target.devices) {
        merged.set(existing.deviceId, existing);
      }
      for (const dev of payload.devices) {
        merged.set(dev.deviceId, dev);
      }
      target.devices = Array.from(merged.values());
    } else {
      target.devices = payload.devices;
    }

    if (payload.updateRings.length > 0) {
      target.updateRings = payload.updateRings;
    }
    if (payload.featurePolicies) {
      target.featurePolicies = payload.featurePolicies;
    }
    if (payload.qualityPolicies) {
      target.qualityPolicies = payload.qualityPolicies;
    }
    if (payload.driverPolicies) {
      target.driverPolicies = payload.driverPolicies;
    }
  },

  /* ===========================
     CHANGE REQUESTS, APPROVALS, VERSIONS & DEPLOYMENT HISTORY
     =========================== */

  async listChangeRequests(): Promise<PolicyChangeRequest[]> {
    const pool = getActivePoolOrThrowInProd();
    if (pool) {
      try {
        const res = await pool.query<{
          id: string;
          title: string;
          change_type: PolicyChangeRequest['changeType'];
          target_policy_id: string | null;
          target_policy_name: string;
          payload_json: Record<string, unknown>;
          previous_snapshot: Record<string, unknown> | null;
          impact_json: PolicyChangeRequest['impact'];
          status: PolicyChangeRequest['status'];
          requested_by_id: string | null;
          requested_by_email: string;
          requested_by_name: string;
          requested_at: Date;
          approved_by_id: string | null;
          approved_by_email: string | null;
          approved_by_name: string | null;
          approved_at: Date | null;
          approval_notes: string | null;
          deployed_by_email: string | null;
          deployed_at: Date | null;
          idempotency_key: string | null;
          rollback_idempotency_key: string | null;
          rollback_notes: string | null;
          rolled_back_at: Date | null;
          break_glass_used: boolean | null;
          break_glass_ticket: string | null;
          graph_policy_id: string | null;
          deployment_attempts: number | null;
          deployment_started_at: Date | null;
          graph_applied_at: Date | null;
          last_deployment_error: string | null;
          recovery_notes: string | null;
        }>(
          `SELECT id, title, change_type, target_policy_id, target_policy_name, payload_json,
                  previous_snapshot, impact_json, status, requested_by_id, requested_by_email, requested_by_name,
                  requested_at, approved_by_id, approved_by_email, approved_by_name, approved_at, approval_notes,
                  deployed_by_email, deployed_at, idempotency_key, rollback_idempotency_key, rollback_notes, rolled_back_at,
                  break_glass_used, break_glass_ticket, graph_policy_id, deployment_attempts,
                  deployment_started_at, graph_applied_at, last_deployment_error, recovery_notes
           FROM change_requests ORDER BY requested_at DESC LIMIT 200`
        );
        return res.rows.map((r) => ({
          id: r.id,
          title: r.title,
          changeType: r.change_type,
          targetPolicyId: r.target_policy_id ?? undefined,
          targetPolicyName: r.target_policy_name,
          payload: r.payload_json,
          previousSnapshot: r.previous_snapshot ?? undefined,
          impact: r.impact_json,
          status: r.status,
          requestedById: r.requested_by_id ?? undefined,
          requestedByEmail: r.requested_by_email,
          requestedByName: r.requested_by_name,
          requestedAt: safeIso(r.requested_at),
          approvedById: r.approved_by_id ?? undefined,
          approvedByEmail: r.approved_by_email ?? undefined,
          approvedByName: r.approved_by_name ?? undefined,
          approvedAt: r.approved_at ? safeIso(r.approved_at) : undefined,
          approvalNotes: r.approval_notes ?? undefined,
          deployedByEmail: r.deployed_by_email ?? undefined,
          deployedAt: r.deployed_at ? safeIso(r.deployed_at) : undefined,
          idempotencyKey: r.idempotency_key ?? undefined,
          rollbackIdempotencyKey: r.rollback_idempotency_key ?? undefined,
          rollbackNotes: r.rollback_notes ?? undefined,
          rolledBackAt: r.rolled_back_at ? safeIso(r.rolled_back_at) : undefined,
          breakGlassUsed: Boolean(r.break_glass_used),
          breakGlassTicket: r.break_glass_ticket ?? undefined,
          graphPolicyId: r.graph_policy_id ?? undefined,
          deploymentAttempts: r.deployment_attempts ?? 0,
          deploymentStartedAt: r.deployment_started_at ? safeIso(r.deployment_started_at) : undefined,
          graphAppliedAt: r.graph_applied_at ? safeIso(r.graph_applied_at) : undefined,
          lastDeploymentError: r.last_deployment_error ?? undefined,
          recoveryNotes: r.recovery_notes ?? undefined,
        }));
      } catch (err) {
        rethrowIfStrict('listChangeRequests', err);
      }
    }
    const list = isStrictNoMockData() ? previewChangeRequests.filter((cr) => cr.id !== 'cr-1001') : previewChangeRequests;
    return structuredClone(list);
  },

  async listChangeRequestsNeedingRecovery(): Promise<PolicyChangeRequest[]> {
    const recoverableStatuses = new Set<ChangeRequestStatus>([
      'Deploying',
      'Graph Applied',
      'Rolling Back',
      'Rollback Applied',
    ]);
    const list = await this.listChangeRequests();
    return list.filter((cr) => recoverableStatuses.has(cr.status));
  },

  async getChangeRequest(id: string): Promise<PolicyChangeRequest | undefined> {
    const list = await this.listChangeRequests();
    const found = list.find((cr) => cr.id === id);
    return found ? structuredClone(found) : undefined;
  },

  async findChangeRequestByIdempotency(key: string): Promise<PolicyChangeRequest | undefined> {
    const pool = getActivePoolOrThrowInProd();
    if (pool) {
      try {
        const res = await pool.query<{ id: string }>(
          `SELECT id FROM change_requests WHERE idempotency_key = $1 OR rollback_idempotency_key = $1 LIMIT 1`,
          [key]
        );
        if (res.rows[0]) {
          return this.getChangeRequest(res.rows[0].id);
        }
        return undefined;
      } catch (err) {
        rethrowIfStrict('findChangeRequestByIdempotency', err);
      }
    }
    const list = await this.listChangeRequests();
    const found = list.find((cr) => cr.idempotencyKey === key || cr.rollbackIdempotencyKey === key);
    return found ? structuredClone(found) : undefined;
  },

  async getIdempotencyRecord(key: string): Promise<IdempotencyRecord | null> {
    const pool = getActivePoolOrThrowInProd();
    if (pool) {
      try {
        const res = await pool.query<{
          idempotency_key: string;
          operation: string;
          resource_id: string;
          actor_email: string;
          request_hash: string;
          response_status: number;
          response_json: Record<string, unknown>;
          created_at: Date;
          expires_at: Date;
        }>(
          `SELECT idempotency_key, operation, resource_id, actor_email, request_hash, response_status, response_json, created_at, expires_at
           FROM idempotency_records
           WHERE idempotency_key = $1 AND expires_at > NOW()`,
          [key]
        );
        if (!res.rows[0]) return null;
        const r = res.rows[0];
        return {
          idempotencyKey: r.idempotency_key,
          operation: r.operation,
          resourceId: r.resource_id,
          actorEmail: r.actor_email,
          requestHash: r.request_hash,
          responseStatus: r.response_status,
          responseBody: r.response_json,
          createdAt: safeIso(r.created_at),
          expiresAt: safeIso(r.expires_at),
        };
      } catch (err) {
        rethrowIfStrict('getIdempotencyRecord', err);
      }
    }
    const rec = previewIdempotencyRecords.get(key);
    if (!rec) return null;
    if (new Date(rec.expiresAt).getTime() <= Date.now()) {
      previewIdempotencyRecords.delete(key);
      return null;
    }
    return rec;
  },

  async saveIdempotencyRecord(
    record: Omit<IdempotencyRecord, 'createdAt' | 'expiresAt'> & { ttlDays?: number },
    tx?: PoolClient | null
  ): Promise<void> {
    const ttlDays = Math.max(1, record.ttlDays ?? 7);
    const now = new Date();
    const expires = new Date(now.getTime() + ttlDays * 24 * 60 * 60 * 1000);
    const full: IdempotencyRecord = {
      idempotencyKey: record.idempotencyKey,
      operation: record.operation,
      resourceId: record.resourceId,
      actorEmail: record.actorEmail,
      requestHash: record.requestHash,
      responseStatus: record.responseStatus,
      responseBody: record.responseBody,
      createdAt: now.toISOString(),
      expiresAt: expires.toISOString(),
    };

    const executor = tx ?? getActivePoolOrThrowInProd();
    if (executor) {
      try {
        await executor.query(
          `INSERT INTO idempotency_records (
             idempotency_key, operation, resource_id, actor_email, request_hash, response_status, response_json, expires_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8)
           ON CONFLICT (idempotency_key) DO NOTHING`,
          [
            full.idempotencyKey,
            full.operation,
            full.resourceId,
            full.actorEmail,
            full.requestHash,
            full.responseStatus,
            JSON.stringify(full.responseBody),
            expires,
          ]
        );
        return;
      } catch (err) {
        if (tx) throw err;
        rethrowIfStrict('saveIdempotencyRecord', err);
      }
    }
    if (!previewIdempotencyRecords.has(full.idempotencyKey)) {
      previewIdempotencyRecords.set(full.idempotencyKey, full);
    }
  },

  async recordBreakGlassEvent(event: BreakGlassEvent, tx?: PoolClient | null): Promise<void> {
    const executor = tx ?? getActivePoolOrThrowInProd();
    if (executor) {
      try {
        await executor.query(
          `INSERT INTO break_glass_events (
             id, change_request_id, actor_id, actor_email, actor_role, incident_ticket, justification, source_ip, created_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [
            event.id,
            event.changeRequestId ?? null,
            event.actorId,
            event.actorEmail,
            event.actorRole,
            event.incidentTicket,
            event.justification,
            event.sourceIp,
            new Date(event.createdAt),
          ]
        );
        return;
      } catch (err) {
        if (tx) throw err;
        rethrowIfStrict('recordBreakGlassEvent', err);
      }
    }
    previewBreakGlassEvents.unshift(event);
  },

  async listBreakGlassEvents(limit = 50): Promise<BreakGlassEvent[]> {
    const pool = getActivePoolOrThrowInProd();
    if (pool) {
      try {
        const res = await pool.query<{
          id: string;
          change_request_id: string | null;
          actor_id: string;
          actor_email: string;
          actor_role: AdminRole;
          incident_ticket: string;
          justification: string;
          source_ip: string | null;
          created_at: Date;
        }>(
          `SELECT id, change_request_id, actor_id, actor_email, actor_role, incident_ticket, justification, source_ip, created_at
           FROM break_glass_events ORDER BY created_at DESC LIMIT $1`,
          [limit]
        );
        return res.rows.map((r) => ({
          id: r.id,
          changeRequestId: r.change_request_id ?? undefined,
          actorId: r.actor_id,
          actorEmail: r.actor_email,
          actorRole: r.actor_role,
          incidentTicket: r.incident_ticket,
          justification: r.justification,
          sourceIp: r.source_ip || '0.0.0.0',
          createdAt: safeIso(r.created_at),
        }));
      } catch (err) {
        rethrowIfStrict('listBreakGlassEvents', err);
      }
    }
    return isStrictNoMockData() ? [] : previewBreakGlassEvents.slice(0, limit);
  },

  async addChangeRequest(cr: PolicyChangeRequest, tx?: PoolClient | null): Promise<void> {
    const storedCr = structuredClone(cr);
    const executor = tx ?? getActivePoolOrThrowInProd();
    if (executor) {
      try {
        await executor.query(
          `INSERT INTO change_requests (
             id, title, change_type, target_policy_id, target_policy_name, payload_json,
             previous_snapshot, impact_json, status, requested_by_id, requested_by_email, requested_by_name, requested_at,
             graph_policy_id, deployment_attempts, deployment_started_at, graph_applied_at, last_deployment_error, recovery_notes
           ) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8::jsonb,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
          [
            storedCr.id,
            storedCr.title,
            storedCr.changeType,
            storedCr.targetPolicyId ?? null,
            storedCr.targetPolicyName,
            JSON.stringify(storedCr.payload),
            storedCr.previousSnapshot ? JSON.stringify(storedCr.previousSnapshot) : null,
            JSON.stringify(storedCr.impact),
            storedCr.status,
            storedCr.requestedById ?? null,
            storedCr.requestedByEmail,
            storedCr.requestedByName,
            new Date(storedCr.requestedAt),
            storedCr.graphPolicyId ?? null,
            storedCr.deploymentAttempts ?? 0,
            storedCr.deploymentStartedAt ? new Date(storedCr.deploymentStartedAt) : null,
            storedCr.graphAppliedAt ? new Date(storedCr.graphAppliedAt) : null,
            storedCr.lastDeploymentError ?? null,
            storedCr.recoveryNotes ?? null,
          ]
        );
        return;
      } catch (err) {
        if (tx) throw err;
        rethrowIfStrict('addChangeRequest', err);
      }
    }
    previewChangeRequests.unshift(storedCr);
  },

  async updateChangeRequest(
    cr: PolicyChangeRequest,
    approvalDecision?: { approverEmail: string; approverName: string; decision: 'Approved' | 'Rejected'; notes?: string },
    tx?: PoolClient | null,
    options?: { expectedStatuses?: ChangeRequestStatus[] }
  ): Promise<void> {
    const expectedStatuses = options?.expectedStatuses;
    const storedCr = structuredClone(cr);

    const runQueries = async (client: PoolClient) => {
      const params = [
        storedCr.id,
        storedCr.status,
        storedCr.previousSnapshot ? JSON.stringify(storedCr.previousSnapshot) : null,
        storedCr.approvedById ?? null,
        storedCr.approvedByEmail ?? null,
        storedCr.approvedByName ?? null,
        storedCr.approvedAt ? new Date(storedCr.approvedAt) : null,
        storedCr.approvalNotes ?? null,
        storedCr.deployedByEmail ?? null,
        storedCr.deployedAt ? new Date(storedCr.deployedAt) : null,
        storedCr.idempotencyKey ?? null,
        storedCr.rollbackIdempotencyKey ?? null,
        storedCr.rollbackNotes ?? null,
        storedCr.rolledBackAt ? new Date(storedCr.rolledBackAt) : null,
        Boolean(storedCr.breakGlassUsed),
        storedCr.breakGlassTicket ?? null,
        storedCr.graphPolicyId ?? null,
        storedCr.deploymentAttempts ?? 0,
        storedCr.deploymentStartedAt ? new Date(storedCr.deploymentStartedAt) : null,
        storedCr.graphAppliedAt ? new Date(storedCr.graphAppliedAt) : null,
        storedCr.lastDeploymentError ?? null,
        storedCr.recoveryNotes ?? null,
      ];

      if (expectedStatuses && expectedStatuses.length > 0) {
        const res = await client.query<{ id: string }>(
          `UPDATE change_requests
           SET status = $2,
               previous_snapshot = COALESCE($3::jsonb, previous_snapshot),
               approved_by_id = $4,
               approved_by_email = $5,
               approved_by_name = $6,
               approved_at = $7,
               approval_notes = $8,
               deployed_by_email = $9,
               deployed_at = $10,
               idempotency_key = $11,
               rollback_idempotency_key = $12,
               rollback_notes = $13,
               rolled_back_at = $14,
               break_glass_used = $15,
               break_glass_ticket = $16,
               graph_policy_id = $17,
               deployment_attempts = $18,
               deployment_started_at = $19,
               graph_applied_at = $20,
               last_deployment_error = $21,
               recovery_notes = $22
           WHERE id = $1 AND status = ANY($23::text[])
           RETURNING id`,
          [...params, expectedStatuses]
        );
        if (res.rows.length === 0) {
          throw new ConflictError(
            `Change request ${storedCr.id} transitioned concurrently and is no longer in expected state (${expectedStatuses.join(', ')}).`
          );
        }
      } else {
        await client.query(
          `UPDATE change_requests
           SET status = $2,
               previous_snapshot = COALESCE($3::jsonb, previous_snapshot),
               approved_by_id = $4,
               approved_by_email = $5,
               approved_by_name = $6,
               approved_at = $7,
               approval_notes = $8,
               deployed_by_email = $9,
               deployed_at = $10,
               idempotency_key = $11,
               rollback_idempotency_key = $12,
               rollback_notes = $13,
               rolled_back_at = $14,
               break_glass_used = $15,
               break_glass_ticket = $16,
               graph_policy_id = $17,
               deployment_attempts = $18,
               deployment_started_at = $19,
               graph_applied_at = $20,
               last_deployment_error = $21,
               recovery_notes = $22
           WHERE id = $1`,
          params
        );
      }

      if (approvalDecision) {
        await client.query(
          `INSERT INTO approval_records (change_request_id, approver_email, approver_name, decision, notes)
           VALUES ($1,$2,$3,$4,$5)`,
          [
            storedCr.id,
            approvalDecision.approverEmail,
            approvalDecision.approverName,
            approvalDecision.decision,
            approvalDecision.notes ?? null,
          ]
        );
      }
    };

    const applyInMemory = () => {
      const idx = previewChangeRequests.findIndex((item) => item.id === storedCr.id);
      if (idx < 0) {
        if (expectedStatuses && expectedStatuses.length > 0) {
          throw new ConflictError(`Change request ${storedCr.id} was not found for state transition.`);
        }
        return;
      }
      if (expectedStatuses && expectedStatuses.length > 0) {
        const actualStatus = previewChangeRequests[idx].status;
        if (!expectedStatuses.includes(actualStatus)) {
          throw new ConflictError(
            `Change request ${storedCr.id} is already in "${actualStatus}" (expected: ${expectedStatuses.join(', ')}).`
          );
        }
      }
      previewChangeRequests[idx] = storedCr;
    };

    if (tx) {
      await runQueries(tx);
      applyInMemory();
      return;
    }

    const pool = getActivePoolOrThrowInProd();
    if (pool) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await runQueries(client);
        await client.query('COMMIT');
        applyInMemory();
        return;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        if (err instanceof ConflictError) throw err;
        rethrowIfStrict('updateChangeRequest', err);
        throw err;
      } finally {
        client.release();
      }
    }
    applyInMemory();
  },

  async listPolicyVersions(policyId?: string): Promise<PolicyVersionRecord[]> {
    const pool = getActivePoolOrThrowInProd();
    if (pool) {
      try {
        const res = await pool.query<{
          id: string;
          policy_id: string;
          policy_name: string;
          version_number: number;
          snapshot_json: Record<string, unknown>;
          changed_by: string;
          change_request_id: string | null;
          created_at: Date;
        }>(
          policyId
            ? `SELECT id, policy_id, policy_name, version_number, snapshot_json, changed_by, change_request_id, created_at
               FROM policy_versions WHERE policy_id = $1 ORDER BY version_number DESC`
            : `SELECT id, policy_id, policy_name, version_number, snapshot_json, changed_by, change_request_id, created_at
               FROM policy_versions ORDER BY created_at DESC LIMIT 200`,
          policyId ? [policyId] : []
        );
        return res.rows.map((r) => ({
          id: r.id,
          policyId: r.policy_id,
          policyName: r.policy_name,
          versionNumber: r.version_number,
          snapshot: r.snapshot_json,
          changedBy: r.changed_by,
          changeRequestId: r.change_request_id ?? 'direct',
          createdAt: safeIso(r.created_at),
        }));
      } catch (err) {
        rethrowIfStrict('listPolicyVersions', err);
      }
    }
    if (isStrictNoMockData()) return [];
    if (!policyId) return previewPolicyVersions;
    return previewPolicyVersions.filter((v) => v.policyId === policyId);
  },

  async addPolicyVersion(
    record: Omit<PolicyVersionRecord, 'id' | 'versionNumber' | 'createdAt'>,
    tx?: PoolClient | null
  ): Promise<PolicyVersionRecord> {
    const existing = await this.listPolicyVersions(record.policyId);
    const nextVersion = existing.length + 1;
    const fullRecord: PolicyVersionRecord = {
      id: `ver-${crypto.randomBytes(4).toString('hex')}`,
      versionNumber: nextVersion,
      createdAt: new Date().toISOString(),
      ...record,
    };

    const executor = tx ?? getActivePoolOrThrowInProd();
    if (executor) {
      try {
        await executor.query(
          `INSERT INTO policy_versions (id, policy_id, policy_name, version_number, snapshot_json, changed_by, change_request_id, created_at)
           VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8)`,
          [
            fullRecord.id,
            fullRecord.policyId,
            fullRecord.policyName,
            fullRecord.versionNumber,
            JSON.stringify(fullRecord.snapshot),
            fullRecord.changedBy,
            fullRecord.changeRequestId,
            new Date(fullRecord.createdAt),
          ]
        );
        return fullRecord;
      } catch (err) {
        if (tx) throw err;
        rethrowIfStrict('addPolicyVersion', err);
      }
    }
    previewPolicyVersions.unshift(fullRecord);
    return fullRecord;
  },

  async recordPolicyDeployment(
    params: {
      changeRequestId?: string;
      policyId: string;
      apiPlane: string;
      outcome: 'Succeeded' | 'Failed' | 'Rolled Back' | 'Simulated (Mock Mode)';
      details: string;
      executedBy: string;
    },
    tx?: PoolClient | null
  ): Promise<void> {
    const executor = tx ?? getActivePoolOrThrowInProd();
    if (!executor) return;
    try {
      await executor.query(
        `INSERT INTO policy_deployment_history (change_request_id, policy_id, api_plane, outcome, details, executed_by)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [params.changeRequestId ?? null, params.policyId, params.apiPlane, params.outcome, params.details, params.executedBy]
      );
    } catch (err) {
      if (tx) throw err;
      rethrowIfStrict('recordPolicyDeployment', err);
    }
  },

  /* ===========================
     SYNC JOBS & RBAC ASSIGNMENTS
     =========================== */

  async listSyncJobs(): Promise<GraphSyncJob[]> {
    const pool = getActivePoolOrThrowInProd();
    if (pool) {
      try {
        const res = await pool.query<{
          id: string;
          sync_type: GraphSyncJob['syncType'];
          status: GraphSyncJob['status'];
          started_at: Date;
          completed_at: Date | null;
          devices_synced: number;
          policies_synced: number;
          pages_fetched: number;
          error_message: string | null;
        }>(
          `SELECT id, sync_type, status, started_at, completed_at, devices_synced, policies_synced, pages_fetched, error_message
           FROM graph_sync_jobs ORDER BY started_at DESC LIMIT 50`
        );
        return res.rows.map((r) => ({
          id: r.id,
          syncType: r.sync_type,
          status: r.status,
          startedAt: safeIso(r.started_at),
          completedAt: r.completed_at ? safeIso(r.completed_at) : undefined,
          devicesSynced: r.devices_synced,
          policiesSynced: r.policies_synced,
          pagesFetched: r.pages_fetched,
          errorMessage: r.error_message ?? undefined,
        }));
      } catch (err) {
        rethrowIfStrict('listSyncJobs', err);
      }
    }
    return isStrictNoMockData() ? [] : previewSyncJobs;
  },

  async recordSyncJob(job: GraphSyncJob): Promise<void> {
    if (!isStrictNoMockData()) {
      previewSyncJobs.unshift(job);
      if (previewSyncJobs.length > 50) previewSyncJobs.pop();
    }

    const pool = getActivePoolOrThrowInProd();
    if (pool) {
      try {
        await pool.query(
          `INSERT INTO graph_sync_jobs (id, sync_type, status, started_at, completed_at, devices_synced, policies_synced, pages_fetched, error_message)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
           ON CONFLICT (id) DO UPDATE SET
             status = EXCLUDED.status,
             completed_at = EXCLUDED.completed_at,
             devices_synced = EXCLUDED.devices_synced,
             policies_synced = EXCLUDED.policies_synced,
             pages_fetched = EXCLUDED.pages_fetched,
             error_message = EXCLUDED.error_message`,
          [
            job.id,
            job.syncType,
            job.status,
            new Date(job.startedAt),
            job.completedAt ? new Date(job.completedAt) : null,
            job.devicesSynced,
            job.policiesSynced,
            job.pagesFetched,
            job.errorMessage ?? null,
          ]
        );
      } catch (err) {
        rethrowIfStrict('recordSyncJob', err);
      }
    }
  },

  async listRbacMembers(): Promise<RbacMember[]> {
    const pool = getActivePoolOrThrowInProd();
    if (pool) {
      try {
        const res = await pool.query<{
          id: string;
          display_name: string;
          email: string;
          entra_object_id: string;
          role: AdminRole;
          department: string;
          last_sign_in: Date | null;
          mfa_enabled: boolean;
          sync_source: RbacMember['syncSource'] | null;
          last_synced_at: Date | null;
          device_scope: unknown;
        }>(
          `SELECT id, display_name, email, entra_object_id, role, department, last_sign_in, mfa_enabled, sync_source, last_synced_at, device_scope
           FROM rbac_assignments ORDER BY display_name ASC`
        );
        return res.rows.map((r) => ({
          id: r.id,
          displayName: r.display_name,
          email: r.email,
          entraObjectId: r.entra_object_id,
          role: r.role,
          department: r.department,
          lastSignIn: safeIso(r.last_sign_in),
          mfaEnabled: r.mfa_enabled,
          syncSource: r.sync_source ?? 'Seeded',
          lastSyncedAt: r.last_synced_at ? safeIso(r.last_synced_at) : undefined,
          deviceScope: normalizeDeviceScope(r.device_scope),
        }));
      } catch (err) {
        rethrowIfStrict('listRbacMembers', err);
      }
    }
    return isStrictNoMockData() ? liveNoDbCache.rbacMembers : mockStore.rbacMembers;
  },

  async findRbacMemberByIdentity(userId: string, email: string): Promise<RbacMember | null> {
    const members = await this.listRbacMembers();
    const normEmail = email.trim().toLowerCase();
    return (
      members.find(
        (m) =>
          m.id === userId ||
          m.entraObjectId === userId ||
          (normEmail && m.email.trim().toLowerCase() === normEmail)
      ) ?? null
    );
  },

  async upsertEntraRbacMember(params: {
    oid: string;
    displayName: string;
    email: string;
    role: AdminRole;
    department?: string;
    syncSource: 'Entra OIDC' | 'Entra Graph Sync';
  }): Promise<RbacMember> {
    const nowIso = new Date().toISOString();
    const memberId = `entra-${params.oid}`;
    const pool = getActivePoolOrThrowInProd();
    if (pool) {
      try {
        const res = await pool.query<{
          id: string;
          display_name: string;
          email: string;
          entra_object_id: string;
          role: AdminRole;
          department: string;
          last_sign_in: Date | null;
          mfa_enabled: boolean;
          sync_source: RbacMember['syncSource'] | null;
          last_synced_at: Date | null;
        }>(
          `INSERT INTO rbac_assignments (
             id, entra_object_id, display_name, email, role, department, mfa_enabled, last_sign_in, sync_source, last_synced_at
           ) VALUES ($1,$2,$3,$4,$5,$6,TRUE,NOW(),$7,NOW())
           ON CONFLICT (email) DO UPDATE SET
             entra_object_id = EXCLUDED.entra_object_id,
             display_name = EXCLUDED.display_name,
             role = EXCLUDED.role,
             last_sign_in = NOW(),
             sync_source = EXCLUDED.sync_source,
             last_synced_at = NOW()
           RETURNING id, display_name, email, entra_object_id, role, department, last_sign_in, mfa_enabled, sync_source, last_synced_at`,
          [
            memberId,
            params.oid,
            params.displayName,
            params.email,
            params.role,
            params.department || 'Microsoft Entra ID',
            params.syncSource,
          ]
        );
        const r = res.rows[0];
        return {
          id: r.id,
          displayName: r.display_name,
          email: r.email,
          entraObjectId: r.entra_object_id,
          role: r.role,
          department: r.department,
          lastSignIn: safeIso(r.last_sign_in),
          mfaEnabled: r.mfa_enabled,
          syncSource: r.sync_source ?? params.syncSource,
          lastSyncedAt: r.last_synced_at ? safeIso(r.last_synced_at) : nowIso,
        };
      } catch (err) {
        rethrowIfStrict('upsertEntraRbacMember', err);
      }
    }

    const list = isStrictNoMockData() ? liveNoDbCache.rbacMembers : mockStore.rbacMembers;
    const normEmail = params.email.trim().toLowerCase();
    const existing = list.find(
      (m) => m.entraObjectId === params.oid || m.email.trim().toLowerCase() === normEmail
    );
    if (existing) {
      existing.entraObjectId = params.oid;
      existing.displayName = params.displayName;
      existing.role = params.role;
      existing.lastSignIn = nowIso;
      existing.syncSource = params.syncSource;
      existing.lastSyncedAt = nowIso;
      return existing;
    }

    const created: RbacMember = {
      id: memberId,
      entraObjectId: params.oid,
      displayName: params.displayName,
      email: params.email,
      role: params.role,
      department: params.department || 'Microsoft Entra ID',
      lastSignIn: nowIso,
      mfaEnabled: true,
      syncSource: params.syncSource,
      lastSyncedAt: nowIso,
    };
    list.push(created);
    return created;
  },

  async updateRbacMemberDeviceScope(
    memberId: string,
    scope: DeviceScope | null,
    tx?: PoolClient | null
  ): Promise<RbacMember | null> {
    const executor = tx ?? getActivePoolOrThrowInProd();
    if (executor) {
      try {
        const res = await executor.query(
          `UPDATE rbac_assignments SET device_scope = $2::jsonb WHERE id = $1 RETURNING id`,
          [memberId, scope === null ? null : JSON.stringify(scope)]
        );
        if (!res.rows[0]) return null;
        return (await this.listRbacMembers()).find((m) => m.id === memberId) ?? null;
      } catch (err) {
        if (tx) throw err;
        rethrowIfStrict('updateRbacMemberDeviceScope', err);
      }
    }
    if (isStrictNoMockData()) return null;
    const member = mockStore.rbacMembers.find((m) => m.id === memberId);
    if (!member) return null;
    member.deviceScope = scope;
    return member;
  },

  async updateRbacMemberRole(memberId: string, role: AdminRole, tx?: PoolClient | null): Promise<RbacMember | null> {
    const executor = tx ?? getActivePoolOrThrowInProd();
    if (executor) {
      try {
        const res = await executor.query<{
          id: string;
          display_name: string;
          email: string;
          entra_object_id: string;
          role: AdminRole;
          department: string;
          last_sign_in: Date | null;
          mfa_enabled: boolean;
          sync_source: RbacMember['syncSource'] | null;
          last_synced_at: Date | null;
        }>(
          `UPDATE rbac_assignments
           SET role = $2, sync_source = 'Local Governance Override', last_synced_at = NOW()
           WHERE id = $1
           RETURNING id, display_name, email, entra_object_id, role, department, last_sign_in, mfa_enabled, sync_source, last_synced_at`,
          [memberId, role]
        );
        if (res.rows[0]) {
          const r = res.rows[0];
          return {
            id: r.id,
            displayName: r.display_name,
            email: r.email,
            entraObjectId: r.entra_object_id,
            role: r.role,
            department: r.department,
            lastSignIn: safeIso(r.last_sign_in),
            mfaEnabled: r.mfa_enabled,
            syncSource: r.sync_source ?? 'Local Governance Override',
            lastSyncedAt: r.last_synced_at ? safeIso(r.last_synced_at) : undefined,
          };
        }
        return null;
      } catch (err) {
        if (tx) throw err;
        rethrowIfStrict('updateRbacMemberRole', err);
      }
    }
    if (isStrictNoMockData()) return null;
    const member = mockStore.rbacMembers.find((m) => m.id === memberId);
    if (!member) return null;
    member.role = role;
    member.syncSource = 'Local Governance Override';
    member.lastSyncedAt = new Date().toISOString();
    return member;
  },

  /* ===========================
     R1.3 / R1.4 / R1.6: DELTA STATE, DISTRIBUTED LOCK & COMPLIANCE SNAPSHOTS
     =========================== */

  async getSyncDeltaLink(resourceKey: string): Promise<string | null> {
    const pool = getActivePoolOrThrowInProd();
    if (pool) {
      try {
        const res = await pool.query<{ delta_link: string | null }>(
          `SELECT delta_link FROM graph_sync_state WHERE resource_key = $1`,
          [resourceKey]
        );
        return res.rows[0]?.delta_link ?? null;
      } catch (err) {
        rethrowIfStrict('getSyncDeltaLink', err);
      }
    }
    return previewSyncDeltaLinks.get(resourceKey) ?? null;
  },

  async setSyncDeltaLink(resourceKey: string, deltaLink: string | null): Promise<void> {
    if (deltaLink) previewSyncDeltaLinks.set(resourceKey, deltaLink);
    else previewSyncDeltaLinks.delete(resourceKey);

    const pool = getActivePoolOrThrowInProd();
    if (pool) {
      try {
        if (deltaLink) {
          await pool.query(
            `INSERT INTO graph_sync_state (resource_key, delta_link, last_synced_at)
             VALUES ($1, $2, NOW())
             ON CONFLICT (resource_key) DO UPDATE SET
               delta_link = EXCLUDED.delta_link,
               last_synced_at = NOW()`,
            [resourceKey, deltaLink]
          );
        } else {
          await pool.query(`DELETE FROM graph_sync_state WHERE resource_key = $1`, [resourceKey]);
        }
      } catch (err) {
        rethrowIfStrict('setSyncDeltaLink', err);
      }
    }
  },

  async acquireDistributedLock(lockName: string, ownerId: string, ttlSeconds = 600): Promise<boolean> {
    const pool = getActivePoolOrThrowInProd();
    if (pool) {
      try {
        const res = await pool.query<{ lock_name: string }>(
          `INSERT INTO distributed_locks (lock_name, owner_id, acquired_at, expires_at)
           VALUES ($1, $2, NOW(), NOW() + ($3 * INTERVAL '1 second'))
           ON CONFLICT (lock_name) DO UPDATE SET
             owner_id = EXCLUDED.owner_id,
             acquired_at = NOW(),
             expires_at = EXCLUDED.expires_at
           WHERE distributed_locks.expires_at < NOW() OR distributed_locks.owner_id = EXCLUDED.owner_id
           RETURNING lock_name`,
          [lockName, ownerId, ttlSeconds]
        );
        return res.rows.length > 0;
      } catch (err) {
        rethrowIfStrict('acquireDistributedLock', err);
      }
    }

    const now = Date.now();
    const existing = previewDistributedLocks.get(lockName);
    if (existing && existing.expiresAtMs > now && existing.ownerId !== ownerId) {
      return false;
    }
    previewDistributedLocks.set(lockName, { ownerId, expiresAtMs: now + ttlSeconds * 1000 });
    return true;
  },

  async releaseDistributedLock(lockName: string, ownerId: string): Promise<void> {
    const existing = previewDistributedLocks.get(lockName);
    if (existing && existing.ownerId === ownerId) {
      previewDistributedLocks.delete(lockName);
    }

    const pool = getActivePoolOrThrowInProd();
    if (pool) {
      try {
        await pool.query(
          `DELETE FROM distributed_locks WHERE lock_name = $1 AND owner_id = $2`,
          [lockName, ownerId]
        );
      } catch (err) {
        rethrowIfStrict('releaseDistributedLock', err);
      }
    }
  },

  async isDistributedLockActive(lockName: string): Promise<boolean> {
    const pool = getActivePoolOrThrowInProd();
    if (pool) {
      try {
        const res = await pool.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt FROM distributed_locks WHERE lock_name = $1 AND expires_at > NOW()`,
          [lockName]
        );
        return Number(res.rows[0]?.cnt || '0') > 0;
      } catch (err) {
        rethrowIfStrict('isDistributedLockActive', err);
      }
    }
    const existing = previewDistributedLocks.get(lockName);
    return Boolean(existing && existing.expiresAtMs > Date.now());
  },

  async recordComplianceTrendSnapshot(point: {
    label: string;
    compliant: number;
    upToDate: number;
    failed: number;
    totalDevices: number;
  }): Promise<void> {
    previewComplianceSnapshots.push({
      week: point.label,
      compliant: point.compliant,
      upToDate: point.upToDate,
      failed: point.failed,
      recordedAt: new Date().toISOString(),
    });
    if (previewComplianceSnapshots.length > 24) previewComplianceSnapshots.shift();

    const pool = getActivePoolOrThrowInProd();
    if (pool) {
      try {
        await pool.query(
          `INSERT INTO compliance_trend_snapshots (label, compliant_pct, up_to_date_pct, failed_pct, total_devices)
           VALUES ($1,$2,$3,$4,$5)`,
          [point.label, point.compliant, point.upToDate, point.failed, point.totalDevices]
        );
      } catch (err) {
        rethrowIfStrict('recordComplianceTrendSnapshot', err);
      }
    }
  },

  async listComplianceTrendSnapshots(limit = 8): Promise<ComplianceTrendPoint[]> {
    const pool = getActivePoolOrThrowInProd();
    if (pool) {
      try {
        const res = await pool.query<{
          label: string;
          compliant_pct: string;
          up_to_date_pct: string;
          failed_pct: string;
          recorded_at: Date;
        }>(
          `SELECT label, compliant_pct, up_to_date_pct, failed_pct, recorded_at
           FROM compliance_trend_snapshots ORDER BY recorded_at DESC LIMIT $1`,
          [limit]
        );
        return res.rows
          .map((r) => ({
            week: r.label,
            compliant: Number(r.compliant_pct),
            upToDate: Number(r.up_to_date_pct),
            failed: Number(r.failed_pct),
            recordedAt: safeIso(r.recorded_at),
          }))
          .reverse();
      } catch (err) {
        rethrowIfStrict('listComplianceTrendSnapshots', err);
      }
    }
    return previewComplianceSnapshots.slice(-limit);
  },

  /* ===========================
     R2.3: AUDIT GOVERNANCE STATS & RETENTION RUN HISTORY
     =========================== */

  async getAuditGovernanceStats(): Promise<{
    hotAuditCount: number;
    archivedAuditCount: number;
    oldestHotAuditAt: string | null;
    oldestArchivedAuditAt: string | null;
  }> {
    const pool = getActivePoolOrThrowInProd();
    if (pool) {
      try {
        const [hotRes, arcRes] = await Promise.all([
          pool.query<{ cnt: string; oldest: Date | null }>(
            `SELECT COUNT(*)::text AS cnt, MIN(occurred_at) AS oldest FROM audit_logs`
          ),
          pool.query<{ cnt: string; oldest: Date | null }>(
            `SELECT COUNT(*)::text AS cnt, MIN(occurred_at) AS oldest FROM audit_logs_archive`
          ),
        ]);
        return {
          hotAuditCount: Number(hotRes.rows[0]?.cnt || '0'),
          archivedAuditCount: Number(arcRes.rows[0]?.cnt || '0'),
          oldestHotAuditAt: hotRes.rows[0]?.oldest ? safeIso(hotRes.rows[0].oldest) : null,
          oldestArchivedAuditAt: arcRes.rows[0]?.oldest ? safeIso(arcRes.rows[0].oldest) : null,
        };
      } catch (err) {
        rethrowIfStrict('getAuditGovernanceStats', err);
      }
    }
    const oldestHot =
      previewAppendOnlyAuditLogs.length > 0
        ? previewAppendOnlyAuditLogs[previewAppendOnlyAuditLogs.length - 1].timestamp
        : null;
    return {
      hotAuditCount: isStrictNoMockData() ? 0 : previewAppendOnlyAuditLogs.length,
      archivedAuditCount: 0,
      oldestHotAuditAt: oldestHot,
      oldestArchivedAuditAt: null,
    };
  },

  async listRetentionRuns(limit = 20): Promise<
    Array<{
      id: string;
      executedAt: string;
      auditArchivedCount: number;
      archivePurgedCount: number;
      sessionsDeleted: number;
      oidcStatesDeleted: number;
      distributedLocksDeleted: number;
      systemEventsDeleted: number;
      archiveExportPath: string | null;
      status: string;
    }>
  > {
    const pool = getActivePoolOrThrowInProd();
    if (pool) {
      try {
        const res = await pool.query<{
          id: string;
          executed_at: Date;
          audit_archived_count: number;
          archive_purged_count: number;
          sessions_deleted: number;
          oidc_states_deleted: number;
          distributed_locks_deleted: number;
          system_events_deleted: number;
          archive_export_path: string | null;
          status: string;
        }>(
          `SELECT id, executed_at, audit_archived_count, archive_purged_count, sessions_deleted,
                  oidc_states_deleted, distributed_locks_deleted, system_events_deleted, archive_export_path, status
           FROM retention_runs ORDER BY executed_at DESC LIMIT $1`,
          [limit]
        );
        return res.rows.map((r) => ({
          id: r.id,
          executedAt: safeIso(r.executed_at),
          auditArchivedCount: r.audit_archived_count,
          archivePurgedCount: r.archive_purged_count,
          sessionsDeleted: r.sessions_deleted,
          oidcStatesDeleted: r.oidc_states_deleted,
          distributedLocksDeleted: r.distributed_locks_deleted,
          systemEventsDeleted: r.system_events_deleted,
          archiveExportPath: r.archive_export_path,
          status: r.status,
        }));
      } catch (err) {
        rethrowIfStrict('listRetentionRuns', err);
      }
    }
    return [];
  },
};
