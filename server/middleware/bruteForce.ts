import type { NextFunction, Request, Response } from 'express';
import { MemoryStore, type ClientRateLimitInfo, type Options, type Store } from 'express-rate-limit';
import type { Pool } from 'pg';
import { isProductionEnvironment } from '../config/envValidation.ts';
import { getPool, isDatabaseConfigured } from '../db/pool.ts';
import { DatabaseUnavailableError, repository } from '../db/repository.ts';
import { dispatchOperationalAlert } from '../services/alertDispatcher.ts';

/**
 * Enterprise Anti-Brute-Force & Credential Lockout Middleware (R4.4 + R5.3.5)
 * Protects administrative elevation, passcode verification, and break-glass endpoints
 * using PostgreSQL-backed shared atomic attempt counters and rate-limit buckets so all
 * horizontal Container Apps replicas enforce consistent lockouts.
 * Falls back to process-local memory only in non-PostgreSQL local/preview environments.
 */

interface LockoutRecord {
  failures: number;
  firstFailureMs: number;
  lastFailureMs: number;
  lockedUntilMs: number | null;
}

const failureStore = new Map<string, LockoutRecord>();

export const BRUTE_FORCE_CONFIG = {
  maxFailures: 5,
  windowMs: 5 * 60 * 1000, // 5 minutes
  lockoutMs: 15 * 60 * 1000, // 15 minutes
};

export function getClientIp(req: Request): string {
  const ip = req.ip || req.socket?.remoteAddress || '127.0.0.1';
  return ip.replace(/^::ffff:/, '');
}

let securityPoolOverride: Pool | null = null;

export function _setSecurityPoolForTest(poolOverride: Pool | null): void {
  securityPoolOverride = poolOverride;
}

function getSharedSecurityPool() {
  const pool = securityPoolOverride ?? getPool();
  if (!pool && isProductionEnvironment() && isDatabaseConfigured()) {
    throw new DatabaseUnavailableError(
      'PostgreSQL connection pool is required for shared anti-brute-force enforcement in production.'
    );
  }
  return pool;
}

export async function checkLockoutStatus(
  key: string
): Promise<{ isLocked: boolean; retryAfterSeconds: number }> {
  const pool = getSharedSecurityPool();
  if (pool) {
    const res = await pool.query<{
      failures: number;
      locked_until: Date | string | null;
      retry_after_seconds: number | null;
    }>(
      `SELECT
         failures,
         locked_until,
         CASE
           WHEN locked_until IS NOT NULL AND locked_until > NOW()
             THEN GREATEST(1, CEIL(EXTRACT(EPOCH FROM (locked_until - NOW()))))::int
           ELSE 0
         END AS retry_after_seconds
       FROM auth_lockouts
       WHERE lockout_key = $1`,
      [key]
    );

    const row = res.rows[0];
    if (!row || !row.locked_until) {
      return { isLocked: false, retryAfterSeconds: 0 };
    }

    const retryAfterSeconds = Number(row.retry_after_seconds ?? 0);
    if (retryAfterSeconds > 0) {
      return { isLocked: true, retryAfterSeconds };
    }

    // Lockout expired in DB -> remove stale row cleanly
    await pool.query(
      `DELETE FROM auth_lockouts WHERE lockout_key = $1 AND locked_until IS NOT NULL AND locked_until <= NOW()`,
      [key]
    );
    return { isLocked: false, retryAfterSeconds: 0 };
  }

  const record = failureStore.get(key);
  if (!record || record.lockedUntilMs === null) {
    return { isLocked: false, retryAfterSeconds: 0 };
  }

  const now = Date.now();
  if (record.lockedUntilMs > now) {
    const retryAfterSeconds = Math.max(1, Math.ceil((record.lockedUntilMs - now) / 1000));
    return { isLocked: true, retryAfterSeconds };
  }

  // Lockout expired -> clean record
  failureStore.delete(key);
  return { isLocked: false, retryAfterSeconds: 0 };
}

async function emitLockoutTelemetry(
  key: string,
  failures: number,
  lockedUntilIso: string,
  metadata?: { ip?: string; email?: string; endpoint?: string }
): Promise<void> {
  await dispatchOperationalAlert({
    alertId: `lockout-${Buffer.from(key).toString('base64url').slice(0, 16)}`,
    severity: 'Critical',
    category: 'Brute Force Attack Detected',
    title: 'Administrative Account / IP Locked Out',
    message: `Identity/IP "${key}" triggered ${failures} consecutive authentication failures. Locked for 15 minutes.`,
    actorEmail: metadata?.email,
  });

  await repository.recordSystemEvent(
    'error',
    'auth-lockout',
    `Locked out key "${key}" after ${failures} consecutive failures.`,
    { key, metadata, lockedUntil: lockedUntilIso }
  );
}

export async function recordAuthFailure(
  key: string,
  metadata?: { ip?: string; email?: string; endpoint?: string }
): Promise<{ isLocked: boolean; remainingAttempts: number; retryAfterSeconds: number }> {
  const pool = getSharedSecurityPool();
  if (pool) {
    const res = await pool.query<{
      failures: number;
      locked_until: Date | string | null;
      retry_after_seconds: number;
      just_locked: boolean;
    }>(
      `INSERT INTO auth_lockouts (
         lockout_key, failures, first_failure_at, last_failure_at, locked_until, updated_at
       )
       VALUES (
         $1,
         1,
         NOW(),
         NOW(),
         CASE WHEN $3::int <= 1 THEN NOW() + ($4::bigint * INTERVAL '1 millisecond') ELSE NULL END,
         NOW()
       )
       ON CONFLICT (lockout_key) DO UPDATE SET
         failures = CASE
           WHEN auth_lockouts.locked_until IS NOT NULL AND auth_lockouts.locked_until <= NOW() THEN 1
           WHEN auth_lockouts.last_failure_at < NOW() - ($2::bigint * INTERVAL '1 millisecond')
                AND (auth_lockouts.locked_until IS NULL OR auth_lockouts.locked_until <= NOW()) THEN 1
           ELSE auth_lockouts.failures + 1
         END,
         first_failure_at = CASE
           WHEN auth_lockouts.locked_until IS NOT NULL AND auth_lockouts.locked_until <= NOW() THEN NOW()
           WHEN auth_lockouts.last_failure_at < NOW() - ($2::bigint * INTERVAL '1 millisecond')
                AND (auth_lockouts.locked_until IS NULL OR auth_lockouts.locked_until <= NOW()) THEN NOW()
           ELSE auth_lockouts.first_failure_at
         END,
         last_failure_at = NOW(),
         locked_until = CASE
           WHEN auth_lockouts.locked_until IS NOT NULL AND auth_lockouts.locked_until > NOW()
             THEN auth_lockouts.locked_until
           WHEN auth_lockouts.locked_until IS NOT NULL AND auth_lockouts.locked_until <= NOW()
             THEN CASE WHEN $3::int <= 1 THEN NOW() + ($4::bigint * INTERVAL '1 millisecond') ELSE NULL END
           WHEN auth_lockouts.last_failure_at < NOW() - ($2::bigint * INTERVAL '1 millisecond')
             THEN CASE WHEN $3::int <= 1 THEN NOW() + ($4::bigint * INTERVAL '1 millisecond') ELSE NULL END
           WHEN auth_lockouts.failures + 1 >= $3::int
             THEN NOW() + ($4::bigint * INTERVAL '1 millisecond')
           ELSE NULL
         END,
         updated_at = NOW()
       RETURNING
         failures,
         locked_until,
         CASE
           WHEN locked_until IS NOT NULL AND locked_until > NOW()
             THEN GREATEST(1, CEIL(EXTRACT(EPOCH FROM (locked_until - NOW()))))::int
           ELSE 0
         END AS retry_after_seconds,
         (failures = $3::int AND locked_until IS NOT NULL) AS just_locked`,
      [key, BRUTE_FORCE_CONFIG.windowMs, BRUTE_FORCE_CONFIG.maxFailures, BRUTE_FORCE_CONFIG.lockoutMs]
    );

    const row = res.rows[0];
    const failures = Number(row?.failures ?? 1);
    const retryAfterSeconds = Number(row?.retry_after_seconds ?? 0);
    const isLocked = row?.locked_until != null && retryAfterSeconds > 0;

    if (row?.just_locked && row.locked_until) {
      await emitLockoutTelemetry(
        key,
        failures,
        new Date(row.locked_until).toISOString(),
        metadata
      );
    }

    if (isLocked) {
      return {
        isLocked: true,
        remainingAttempts: 0,
        retryAfterSeconds,
      };
    }

    return {
      isLocked: false,
      remainingAttempts: Math.max(0, BRUTE_FORCE_CONFIG.maxFailures - failures),
      retryAfterSeconds: 0,
    };
  }

  const now = Date.now();
  let record = failureStore.get(key);

  if (!record || now - record.lastFailureMs > BRUTE_FORCE_CONFIG.windowMs) {
    record = {
      failures: 1,
      firstFailureMs: now,
      lastFailureMs: now,
      lockedUntilMs: null,
    };
    failureStore.set(key, record);
    return {
      isLocked: false,
      remainingAttempts: Math.max(0, BRUTE_FORCE_CONFIG.maxFailures - 1),
      retryAfterSeconds: 0,
    };
  }

  record.failures += 1;
  record.lastFailureMs = now;

  if (record.failures >= BRUTE_FORCE_CONFIG.maxFailures) {
    const firstLock = record.lockedUntilMs === null;
    record.lockedUntilMs = record.lockedUntilMs ?? now + BRUTE_FORCE_CONFIG.lockoutMs;
    const retryAfterSeconds = Math.max(1, Math.ceil((record.lockedUntilMs - now) / 1000));

    if (firstLock) {
      await emitLockoutTelemetry(
        key,
        record.failures,
        new Date(record.lockedUntilMs).toISOString(),
        metadata
      );
    }

    return {
      isLocked: true,
      remainingAttempts: 0,
      retryAfterSeconds,
    };
  }

  return {
    isLocked: false,
    remainingAttempts: Math.max(0, BRUTE_FORCE_CONFIG.maxFailures - record.failures),
    retryAfterSeconds: 0,
  };
}

export async function recordAuthSuccess(key: string): Promise<void> {
  failureStore.delete(key);
  const pool = getSharedSecurityPool();
  if (pool) {
    await pool.query(`DELETE FROM auth_lockouts WHERE lockout_key = $1`, [key]);
  }
}

export function enforceBruteForceGuard(keyExtractor: (req: Request) => string) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const key = keyExtractor(req);
      const { isLocked, retryAfterSeconds } = await checkLockoutStatus(key);
      if (isLocked) {
        res.setHeader('Retry-After', String(retryAfterSeconds));
        res.status(429).json({
          error: `Account or IP temporarily locked due to repeated authentication failures. Please try again in ${retryAfterSeconds} seconds.`,
          code: 'AUTH_LOCKED_OUT',
          retryAfterSeconds,
        });
        return;
      }
      next();
    } catch (err) {
      next(err);
    }
  };
}

/**
 * Shared PostgreSQL-backed express-rate-limit Store for multi-replica deployments.
 * Falls back to MemoryStore when PostgreSQL is not configured (e.g., local preview / isolated tests).
 */
export class PostgresRateLimitStore implements Store {
  windowMs = 60_000;
  readonly prefix: string;
  readonly localKeys = false;
  private readonly memoryFallback = new MemoryStore();

  constructor(prefix = 'rl:') {
    this.prefix = prefix;
  }

  init(options: Options): void {
    this.windowMs = options.windowMs;
    this.memoryFallback.init(options);
  }

  private formatKey(key: string): string {
    return `${this.prefix}${key}`;
  }

  async get(key: string): Promise<ClientRateLimitInfo | undefined> {
    const pool = getSharedSecurityPool();
    if (!pool) {
      return this.memoryFallback.get(key);
    }

    const res = await pool.query<{ hits: number; reset_at: Date | string }>(
      `SELECT hits, reset_at
       FROM rate_limit_buckets
       WHERE bucket_key = $1 AND reset_at > NOW()`,
      [this.formatKey(key)]
    );
    const row = res.rows[0];
    if (!row) return undefined;
    return {
      totalHits: Number(row.hits),
      resetTime: new Date(row.reset_at),
    };
  }

  async increment(key: string): Promise<ClientRateLimitInfo> {
    const pool = getSharedSecurityPool();
    if (!pool) {
      return this.memoryFallback.increment(key);
    }

    const res = await pool.query<{ hits: number; reset_at: Date | string }>(
      `INSERT INTO rate_limit_buckets (bucket_key, hits, reset_at, updated_at)
       VALUES ($1, 1, NOW() + ($2::bigint * INTERVAL '1 millisecond'), NOW())
       ON CONFLICT (bucket_key) DO UPDATE SET
         hits = CASE
           WHEN rate_limit_buckets.reset_at <= NOW() THEN 1
           ELSE rate_limit_buckets.hits + 1
         END,
         reset_at = CASE
           WHEN rate_limit_buckets.reset_at <= NOW() THEN NOW() + ($2::bigint * INTERVAL '1 millisecond')
           ELSE rate_limit_buckets.reset_at
         END,
         updated_at = NOW()
       RETURNING hits, reset_at`,
      [this.formatKey(key), this.windowMs]
    );
    const row = res.rows[0];
    return {
      totalHits: Number(row?.hits ?? 1),
      resetTime: row?.reset_at ? new Date(row.reset_at) : new Date(Date.now() + this.windowMs),
    };
  }

  async decrement(key: string): Promise<void> {
    const pool = getSharedSecurityPool();
    if (!pool) {
      return this.memoryFallback.decrement(key);
    }

    await pool.query(
      `UPDATE rate_limit_buckets
       SET hits = GREATEST(0, hits - 1), updated_at = NOW()
       WHERE bucket_key = $1 AND reset_at > NOW()`,
      [this.formatKey(key)]
    );
  }

  async resetKey(key: string): Promise<void> {
    this.memoryFallback.resetKey(key);
    const pool = getSharedSecurityPool();
    if (pool) {
      await pool.query(`DELETE FROM rate_limit_buckets WHERE bucket_key = $1`, [
        this.formatKey(key),
      ]);
    }
  }

  async resetAll(): Promise<void> {
    this.memoryFallback.resetAll();
    const pool = getSharedSecurityPool();
    if (pool) {
      await pool.query(`DELETE FROM rate_limit_buckets WHERE bucket_key LIKE $1`, [
        `${this.prefix}%`,
      ]);
    }
  }

  shutdown(): void {
    this.memoryFallback.shutdown();
  }
}

export function _resetBruteForceForTest(): void {
  failureStore.clear();
}

export async function resetAllBruteForceForTest(): Promise<void> {
  failureStore.clear();
  const pool = getPool();
  if (pool) {
    await pool.query(`DELETE FROM auth_lockouts`);
    await pool.query(`DELETE FROM rate_limit_buckets`);
  }
}
