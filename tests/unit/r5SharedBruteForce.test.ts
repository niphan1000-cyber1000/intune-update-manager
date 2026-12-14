import type { Options } from 'express-rate-limit';
import type { Pool, PoolClient } from 'pg';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApiApp } from '../../server.ts';
import { runDataRetentionMaintenance } from '../../server/db/maintenance.ts';
import * as poolModule from '../../server/db/pool.ts';
import { repository } from '../../server/db/repository.ts';
import { createSessionForUser, ROLE_SCOPES } from '../../server/middleware/auth.ts';
import {
  _resetBruteForceForTest,
  _setSecurityPoolForTest,
  BRUTE_FORCE_CONFIG,
  checkLockoutStatus,
  enforceBruteForceGuard,
  PostgresRateLimitStore,
  recordAuthFailure,
  recordAuthSuccess,
} from '../../server/middleware/bruteForce.ts';

interface AuthLockoutRow {
  lockout_key: string;
  failures: number;
  first_failure_at: Date;
  last_failure_at: Date;
  locked_until: Date | null;
  updated_at: Date;
}

interface RateLimitBucketRow {
  bucket_key: string;
  hits: number;
  reset_at: Date;
  updated_at: Date;
}

/**
 * Simulates a shared PostgreSQL backend backing multiple independent server replicas.
 */
function createSharedPostgresSecurityHarness() {
  let nowMs = Date.UTC(2026, 11, 13, 12, 0, 0);
  const authLockouts = new Map<string, AuthLockoutRow>();
  const rateLimitBuckets = new Map<string, RateLimitBucketRow>();

  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    const now = new Date(nowMs);

    const trimmed = sql.trimStart();

    // auth_lockouts: SELECT
    if (trimmed.startsWith('SELECT') && sql.includes('FROM auth_lockouts') && sql.includes('WHERE lockout_key = $1')) {
      const key = String(params[0]);
      const row = authLockouts.get(key);
      if (!row) return { rows: [], rowCount: 0 };
      const retryAfterSeconds =
        row.locked_until && row.locked_until.getTime() > nowMs
          ? Math.max(1, Math.ceil((row.locked_until.getTime() - nowMs) / 1000))
          : 0;
      return {
        rows: [
          {
            failures: row.failures,
            locked_until: row.locked_until,
            retry_after_seconds: retryAfterSeconds,
          },
        ],
        rowCount: 1,
      };
    }

    // auth_lockouts: INSERT ... ON CONFLICT DO UPDATE
    if (sql.includes('INSERT INTO auth_lockouts')) {
      const key = String(params[0]);
      const windowMs = Number(params[1]);
      const maxFailures = Number(params[2]);
      const lockoutMs = Number(params[3]);

      const existing = authLockouts.get(key);
      let row: AuthLockoutRow;

      if (!existing) {
        const lockedUntil = maxFailures <= 1 ? new Date(nowMs + lockoutMs) : null;
        row = {
          lockout_key: key,
          failures: 1,
          first_failure_at: now,
          last_failure_at: now,
          locked_until: lockedUntil,
          updated_at: now,
        };
      } else {
        const lockExpired =
          existing.locked_until !== null && existing.locked_until.getTime() <= nowMs;
        const currentlyLocked =
          existing.locked_until !== null && existing.locked_until.getTime() > nowMs;
        const windowExpired =
          nowMs - existing.last_failure_at.getTime() > windowMs && !currentlyLocked;

        if (lockExpired || windowExpired) {
          row = {
            lockout_key: key,
            failures: 1,
            first_failure_at: now,
            last_failure_at: now,
            locked_until: maxFailures <= 1 ? new Date(nowMs + lockoutMs) : null,
            updated_at: now,
          };
        } else {
          const nextFailures = existing.failures + 1;
          const nextLockedUntil = currentlyLocked
            ? existing.locked_until
            : nextFailures >= maxFailures
              ? new Date(nowMs + lockoutMs)
              : null;
          row = {
            lockout_key: key,
            failures: nextFailures,
            first_failure_at: existing.first_failure_at,
            last_failure_at: now,
            locked_until: nextLockedUntil,
            updated_at: now,
          };
        }
      }

      authLockouts.set(key, row);
      const retryAfterSeconds =
        row.locked_until && row.locked_until.getTime() > nowMs
          ? Math.max(1, Math.ceil((row.locked_until.getTime() - nowMs) / 1000))
          : 0;
      const justLocked = row.failures === maxFailures && row.locked_until !== null;
      return {
        rows: [
          {
            failures: row.failures,
            locked_until: row.locked_until,
            retry_after_seconds: retryAfterSeconds,
            just_locked: justLocked,
          },
        ],
        rowCount: 1,
      };
    }

    // auth_lockouts: DELETE expired or specific key
    if (trimmed.startsWith('DELETE FROM auth_lockouts')) {
      if (sql.includes('locked_until <= NOW()') && sql.includes('WHERE lockout_key = $1')) {
        const key = String(params[0]);
        const row = authLockouts.get(key);
        if (row && row.locked_until && row.locked_until.getTime() <= nowMs) {
          authLockouts.delete(key);
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes('WHERE lockout_key = $1')) {
        const deleted = authLockouts.delete(String(params[0])) ? 1 : 0;
        return { rows: [], rowCount: deleted };
      }
      const count = authLockouts.size;
      authLockouts.clear();
      return { rows: [], rowCount: count };
    }

    // rate_limit_buckets: SELECT
    if (trimmed.startsWith('SELECT') && sql.includes('FROM rate_limit_buckets') && sql.includes('WHERE bucket_key = $1')) {
      const key = String(params[0]);
      const row = rateLimitBuckets.get(key);
      if (!row || row.reset_at.getTime() <= nowMs) return { rows: [], rowCount: 0 };
      return { rows: [{ hits: row.hits, reset_at: row.reset_at }], rowCount: 1 };
    }

    // rate_limit_buckets: INSERT ... ON CONFLICT DO UPDATE
    if (sql.includes('INSERT INTO rate_limit_buckets')) {
      const key = String(params[0]);
      const windowMs = Number(params[1]);
      const existing = rateLimitBuckets.get(key);
      let row: RateLimitBucketRow;
      if (!existing || existing.reset_at.getTime() <= nowMs) {
        row = {
          bucket_key: key,
          hits: 1,
          reset_at: new Date(nowMs + windowMs),
          updated_at: now,
        };
      } else {
        row = {
          bucket_key: key,
          hits: existing.hits + 1,
          reset_at: existing.reset_at,
          updated_at: now,
        };
      }
      rateLimitBuckets.set(key, row);
      return { rows: [{ hits: row.hits, reset_at: row.reset_at }], rowCount: 1 };
    }

    // rate_limit_buckets: UPDATE decrement
    if (sql.includes('UPDATE rate_limit_buckets')) {
      const key = String(params[0]);
      const row = rateLimitBuckets.get(key);
      if (row && row.reset_at.getTime() > nowMs) {
        row.hits = Math.max(0, row.hits - 1);
        row.updated_at = now;
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }

    // rate_limit_buckets: DELETE
    if (trimmed.startsWith('DELETE FROM rate_limit_buckets')) {
      if (sql.includes('WHERE bucket_key = $1')) {
        const deleted = rateLimitBuckets.delete(String(params[0])) ? 1 : 0;
        return { rows: [], rowCount: deleted };
      }
      if (sql.includes('WHERE bucket_key LIKE $1')) {
        const prefix = String(params[0]).replace(/%$/, '');
        let deleted = 0;
        for (const k of Array.from(rateLimitBuckets.keys())) {
          if (k.startsWith(prefix)) {
            rateLimitBuckets.delete(k);
            deleted += 1;
          }
        }
        return { rows: [], rowCount: deleted };
      }
      const count = rateLimitBuckets.size;
      rateLimitBuckets.clear();
      return { rows: [], rowCount: count };
    }

    return { rows: [], rowCount: 0 };
  });

  return {
    pool: { query } as unknown as Pool,
    authLockouts,
    rateLimitBuckets,
    advanceMs(ms: number) {
      nowMs += ms;
    },
  };
}

describe('R5.3.5 Shared Brute-Force & Rate-Limit State Across Replicas', () => {
  const envBackup = { ...process.env };

  beforeEach(() => {
    _resetBruteForceForTest();
    _setSecurityPoolForTest(null);
    vi.restoreAllMocks();
  });

  afterEach(() => {
    _setSecurityPoolForTest(null);
    _resetBruteForceForTest();
    for (const key of Object.keys(process.env)) {
      if (!(key in envBackup)) delete process.env[key];
    }
    Object.assign(process.env, envBackup);
  });

  it('enforces shared passcode elevation lockout across two independent app replicas and clears after expiration', async () => {
    const harness = createSharedPostgresSecurityHarness();
    _setSecurityPoolForTest(harness.pool);

    process.env.DEMO_ADMIN_PASSCODE = 'SharedReplicaPasscode123!';
    const replicaA = createApiApp();
    const replicaB = createApiApp();

    const auditorSession = await createSessionForUser({
      id: 'usr-r55-auditor',
      displayName: 'Multi-Replica Auditor',
      email: 'multi-replica-auditor@contoso.com',
      role: 'Compliance Auditor',
      tenantName: 'Contoso',
      tenantId: 't1',
      authMode: 'demo-session',
      scopes: ROLE_SCOPES['Compliance Auditor'],
    });

    const eventSpy = vi.spyOn(repository, 'recordSystemEvent');

    // Spread 4 failed passcode guesses across Replica A (1,2) and Replica B (3,4)
    for (const [replica, attempt] of [
      [replicaA, 1],
      [replicaA, 2],
      [replicaB, 3],
      [replicaB, 4],
    ] as const) {
      const res = await request(replica)
        .post('/api/auth/elevate')
        .set('Authorization', `Bearer ${auditorSession.token}`)
        .send({ passcode: `WrongGuess-${attempt}` });
      expect(res.status).toBe(403);
    }

    // 5th attempt sent to Replica A must trip the shared PostgreSQL lockout -> 429
    const tripRes = await request(replicaA)
      .post('/api/auth/elevate')
      .set('Authorization', `Bearer ${auditorSession.token}`)
      .send({ passcode: 'WrongGuess-5' });
    expect(tripRes.status).toBe(429);
    expect(tripRes.body.code).toBe('AUTH_LOCKED_OUT');
    expect(Number(tripRes.headers['retry-after'])).toBeGreaterThan(0);

    // Correct passcode sent immediately to Replica B must STILL be rejected by shared DB state
    const blockedOnReplicaB = await request(replicaB)
      .post('/api/auth/elevate')
      .set('Authorization', `Bearer ${auditorSession.token}`)
      .send({ passcode: 'SharedReplicaPasscode123!' });
    expect(blockedOnReplicaB.status).toBe(429);
    expect(blockedOnReplicaB.body.code).toBe('AUTH_LOCKED_OUT');

    // Rate-limit hits from both replicas should also be persisted in shared rate_limit_buckets
    expect(harness.rateLimitBuckets.size).toBeGreaterThan(0);

    // Advance DB clock past 15-minute lockout duration -> Replica B unlocks and clears DB row on success
    harness.advanceMs(BRUTE_FORCE_CONFIG.lockoutMs + 1000);
    const unlockedRes = await request(replicaB)
      .post('/api/auth/elevate')
      .set('Authorization', `Bearer ${auditorSession.token}`)
      .send({ passcode: 'SharedReplicaPasscode123!' });
    expect(unlockedRes.status).toBe(200);
    expect(unlockedRes.body.user.role).toBe('Global Update Administrator');
    expect(harness.authLockouts.size).toBe(0);

    // Only one auth-lockout event should have been emitted despite cross-replica attempts
    const lockoutEvents = eventSpy.mock.calls.filter(
      (call) => call[0] === 'error' && call[1] === 'auth-lockout'
    );
    expect(lockoutEvents).toHaveLength(1);
  });

  it('shares break-glass emergency passphrase lockout across Replica A and Replica B', async () => {
    const harness = createSharedPostgresSecurityHarness();
    _setSecurityPoolForTest(harness.pool);

    process.env.BREAK_GLASS_PASSPHRASE = 'EmergencyReplicaOverride2026!';
    await repository.updateSystemSettings({ readOnlyDemoMode: false });

    const replicaA = createApiApp();
    const replicaB = createApiApp();

    const adminSession = await createSessionForUser({
      id: 'usr-r55-admin',
      displayName: 'Multi-Replica Admin',
      email: 'multi-replica-admin@contoso.com',
      role: 'Global Update Administrator',
      tenantName: 'Contoso',
      tenantId: 't1',
      authMode: 'demo-session',
      scopes: ROLE_SCOPES['Global Update Administrator'],
    });

    const crId = 'cr-r55-bg-1';
    await repository.addChangeRequest({
      id: crId,
      title: 'Shared Lockout Break-Glass Test',
      changeType: 'Modify Update Ring',
      targetPolicyName: 'Production Ring',
      payload: { status: 'Paused' },
      impact: {
        targetGroup: 'Production',
        affectedDevicesCount: 15,
        apiPlane: 'Intune WUfB Ring API',
        conflictDetected: false,
      },
      status: 'Pending Approval',
      requestedByEmail: 'multi-replica-admin@contoso.com',
      requestedByName: 'Multi-Replica Admin',
      requestedAt: new Date().toISOString(),
    });

    // Alternate bad break-glass attempts across Replica A & Replica B
    for (const replica of [replicaA, replicaB, replicaA, replicaB]) {
      const res = await request(replica)
        .post(`/api/change-requests/${crId}/break-glass-approve`)
        .set('Authorization', `Bearer ${adminSession.token}`)
        .send({
          incidentTicket: 'INC-55001',
          justification: 'Emergency remediation across replicas test.',
          breakGlassPassphrase: 'InvalidBreakGlassGuess!',
          confirmBreakGlass: true,
        });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('BREAK_GLASS_PASSPHRASE_INVALID');
    }

    // 5th bad guess on Replica A trips lockout
    const tripRes = await request(replicaA)
      .post(`/api/change-requests/${crId}/break-glass-approve`)
      .set('Authorization', `Bearer ${adminSession.token}`)
      .send({
        incidentTicket: 'INC-55001',
        justification: 'Emergency remediation across replicas test.',
        breakGlassPassphrase: 'InvalidBreakGlassGuess!',
        confirmBreakGlass: true,
      });
    expect(tripRes.status).toBe(429);
    expect(tripRes.body.code).toBe('AUTH_LOCKED_OUT');

    // Valid passphrase on Replica B is still locked out
    const blockedB = await request(replicaB)
      .post(`/api/change-requests/${crId}/break-glass-approve`)
      .set('Authorization', `Bearer ${adminSession.token}`)
      .send({
        incidentTicket: 'INC-55001',
        justification: 'Emergency remediation across replicas test.',
        breakGlassPassphrase: 'EmergencyReplicaOverride2026!',
        confirmBreakGlass: true,
      });
    expect(blockedB.status).toBe(429);
    expect(blockedB.body.code).toBe('AUTH_LOCKED_OUT');
  });

  it('synchronizes PostgresRateLimitStore counters across stores, prevents double SIEM alerts, and cleans expired records', async () => {
    const harness = createSharedPostgresSecurityHarness();
    _setSecurityPoolForTest(harness.pool);

    const storeReplicaA = new PostgresRateLimitStore('auth:');
    const storeReplicaB = new PostgresRateLimitStore('auth:');
    const dummyOptions = { windowMs: 60_000 } as Options;
    storeReplicaA.init(dummyOptions);
    storeReplicaB.init(dummyOptions);

    // Increment across two independent store instances -> cumulative count = 4
    expect((await storeReplicaA.increment('10.20.30.40')).totalHits).toBe(1);
    expect((await storeReplicaA.increment('10.20.30.40')).totalHits).toBe(2);
    expect((await storeReplicaB.increment('10.20.30.40')).totalHits).toBe(3);
    const fourth = await storeReplicaB.increment('10.20.30.40');
    expect(fourth.totalHits).toBe(4);
    expect((await storeReplicaA.get('10.20.30.40'))?.totalHits).toBe(4);

    // Advancing past window resets bucket atomically on next hit
    harness.advanceMs(61_000);
    expect(await storeReplicaA.get('10.20.30.40')).toBeUndefined();
    expect((await storeReplicaB.increment('10.20.30.40')).totalHits).toBe(1);

    // Deduplicate SIEM alert if concurrent request hits after lockout already tripped
    const eventSpy = vi.spyOn(repository, 'recordSystemEvent');
    for (let i = 1; i <= 4; i++) {
      const f = await recordAuthFailure('lock-dedup-key', { email: 'ops@contoso.com' });
      expect(f.isLocked).toBe(false);
    }
    const lock5 = await recordAuthFailure('lock-dedup-key', { email: 'ops@contoso.com' });
    expect(lock5.isLocked).toBe(true);
    const lock6 = await recordAuthFailure('lock-dedup-key', { email: 'ops@contoso.com' });
    expect(lock6.isLocked).toBe(true);
    expect(
      eventSpy.mock.calls.filter((c) => c[0] === 'error' && c[1] === 'auth-lockout')
    ).toHaveLength(1);

    // Verify async enforceBruteForceGuard blocks locked keys and permits unlocked keys after recordAuthSuccess
    const middleware = enforceBruteForceGuard(() => 'lock-dedup-key');
    const next = vi.fn();
    const statusJson = vi.fn();
    const resMock = {
      setHeader: vi.fn(),
      status: vi.fn(() => ({ json: statusJson })),
    };
    await middleware({} as never, resMock as never, next);
    expect(resMock.status).toHaveBeenCalledWith(429);
    expect(next).not.toHaveBeenCalled();

    await recordAuthSuccess('lock-dedup-key');
    expect((await checkLockoutStatus('lock-dedup-key')).isLocked).toBe(false);
    await middleware({} as never, resMock as never, next);
    expect(next).toHaveBeenCalledTimes(1);

    // Verify retention maintenance deletes expired auth_lockouts and rate_limit_buckets
    process.env.DATABASE_URL = 'postgres://user:pass@localhost:5432/testdb';
    const sqlSeen: string[] = [];
    const maintClient = {
      query: vi.fn(async (sql: string) => {
        sqlSeen.push(sql);
        if (sql.includes('DELETE FROM auth_lockouts')) return { rowCount: 5, rows: [] };
        if (sql.includes('DELETE FROM rate_limit_buckets')) return { rowCount: 9, rows: [] };
        if (sql.includes('FROM audit_logs_archive')) return { rowCount: 0, rows: [] };
        return { rowCount: 0, rows: [] };
      }),
      release: vi.fn(),
    } as unknown as PoolClient;
    vi.spyOn(poolModule, 'getPool').mockReturnValue({
      connect: vi.fn(async () => maintClient),
    } as unknown as Pool);

    const report = await runDataRetentionMaintenance();
    expect(report.authLockoutsDeleted).toBe(5);
    expect(report.rateLimitBucketsDeleted).toBe(9);
    expect(sqlSeen.some((q) => q.includes('DELETE FROM auth_lockouts'))).toBe(true);
    expect(sqlSeen.some((q) => q.includes('DELETE FROM rate_limit_buckets'))).toBe(true);
  });
});
