import type { NextFunction, Request, Response } from 'express';
import { dispatchOperationalAlert } from '../services/alertDispatcher.ts';
import { repository } from '../db/repository.ts';

/**
 * Enterprise Anti-Brute-Force & Credential Lockout Middleware (R4.4)
 * Protects administrative elevation, passcode verification, and break-glass endpoints
 * from credential stuffing, dictionary attacks, and automated brute-forcing.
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

export function checkLockoutStatus(key: string): { isLocked: boolean; retryAfterSeconds: number } {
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

export async function recordAuthFailure(
  key: string,
  metadata?: { ip?: string; email?: string; endpoint?: string }
): Promise<{ isLocked: boolean; remainingAttempts: number; retryAfterSeconds: number }> {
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
    record.lockedUntilMs = now + BRUTE_FORCE_CONFIG.lockoutMs;
    const retryAfterSeconds = Math.ceil(BRUTE_FORCE_CONFIG.lockoutMs / 1000);

    // Dispatch SIEM Alert & persist system event
    await dispatchOperationalAlert({
      alertId: `lockout-${Buffer.from(key).toString('base64url').slice(0, 16)}`,
      severity: 'Critical',
      category: 'Brute Force Attack Detected',
      title: 'Administrative Account / IP Locked Out',
      message: `Identity/IP "${key}" triggered ${record.failures} consecutive authentication failures. Locked for 15 minutes.`,
      actorEmail: metadata?.email,
    });

    await repository.recordSystemEvent(
      'error',
      'auth-lockout',
      `Locked out key "${key}" after ${record.failures} consecutive failures.`,
      { key, metadata, lockedUntil: new Date(record.lockedUntilMs).toISOString() }
    );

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

export function recordAuthSuccess(key: string): void {
  failureStore.delete(key);
}

export function enforceBruteForceGuard(keyExtractor: (req: Request) => string) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const key = keyExtractor(req);
    const { isLocked, retryAfterSeconds } = checkLockoutStatus(key);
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
  };
}

export function _resetBruteForceForTest(): void {
  failureStore.clear();
}
