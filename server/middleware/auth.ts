import crypto from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import { mockStore } from '../data/mockIntuneStore.ts';
import { repository } from '../db/repository.ts';
import type { AdminRole, SessionUser } from '../types.ts';

/**
 * Server-side session, scrypt credential verification, CSRF origin checks, & RBAC middleware.
 * Sessions persist via repository (PostgreSQL user_sessions when DATABASE_URL is configured).
 */

const EPHEMERAL_DEV_SIGNING_KEY = crypto.randomBytes(32).toString('hex');

export const SESSION_COOKIE_NAME = 'intune_um_session';

export function isSessionSecretValidForProduction(): boolean {
  const secret = process.env.SESSION_SECRET?.trim() ?? '';
  return secret.length >= 32;
}

function resolveSigningKey(): string {
  const configured = process.env.SESSION_SECRET?.trim() ?? '';
  if (process.env.NODE_ENV === 'production') {
    if (configured.length < 32) {
      throw new Error('SESSION_SECRET must be set to at least 32 characters in production.');
    }
    return configured;
  }
  return configured.length >= 16 ? configured : EPHEMERAL_DEV_SIGNING_KEY;
}

export const ROLE_SCOPES: Record<AdminRole, string[]> = {
  'Global Update Administrator': [
    'DeviceManagementManagedDevices.Read.All',
    'DeviceManagementConfiguration.ReadWrite.All',
    'WindowsUpdates.ReadWrite.All',
    'Group.Read.All',
    'AuditLog.Read.All',
  ],
  'Intune Policy Operator': [
    'DeviceManagementManagedDevices.Read.All',
    'DeviceManagementConfiguration.ReadWrite.All',
    'WindowsUpdates.ReadWrite.All',
    'Group.Read.All',
  ],
  'Compliance Auditor': [
    'DeviceManagementManagedDevices.Read.All',
    'DeviceManagementConfiguration.Read.All',
    'WindowsUpdates.Read.All',
    'AuditLog.Read.All',
  ],
};

export function isDemoModeAllowed(): boolean {
  const isProd = process.env.NODE_ENV === 'production';
  const demoFlag = (process.env.ENABLE_DEMO_AUTH || 'true').toLowerCase() !== 'false';
  const dataSource = (process.env.INTUNE_DATA_SOURCE || 'mock').toLowerCase();
  return !isProd && demoFlag && dataSource !== 'graph';
}

export function hashPasscode(passcode: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(passcode, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPasscodeHash(passcode: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, keyHex] = parts;
  if (!salt || !keyHex) return false;
  const derived = crypto.scryptSync(passcode, salt, 64);
  const storedBuf = Buffer.from(keyHex, 'hex');
  if (derived.length !== storedBuf.length) return false;
  return crypto.timingSafeEqual(derived, storedBuf);
}

export function verifyPlaintextSecretConstantTime(input: string, expected: string): boolean {
  const a = crypto.createHash('sha256').update(input).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

function signSessionId(sessionId: string): string {
  const key = resolveSigningKey();
  const mac = crypto.createHmac('sha256', key).update(sessionId).digest('hex');
  return `${sessionId}.${mac}`;
}

function verifySignedToken(token: string): string | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [sessionId, receivedMac] = parts;
  if (!sessionId || !receivedMac) return null;
  let key: string;
  try {
    key = resolveSigningKey();
  } catch {
    return null;
  }
  const expectedMac = crypto.createHmac('sha256', key).update(sessionId).digest('hex');
  const receivedBuf = Buffer.from(receivedMac, 'utf8');
  const expectedBuf = Buffer.from(expectedMac, 'utf8');
  if (receivedBuf.length !== expectedBuf.length) return null;
  if (!crypto.timingSafeEqual(receivedBuf, expectedBuf)) return null;
  return sessionId;
}

export async function createSessionForUser(user: SessionUser): Promise<{ token: string; user: SessionUser }> {
  const sessionId = crypto.randomBytes(24).toString('hex');
  const signedToken = signSessionId(sessionId);
  const expiresAtMs = Date.now() + 8 * 60 * 60 * 1000;
  await repository.saveSession(sessionId, user, expiresAtMs);
  return { token: signedToken, user };
}

export async function createLeastPrivilegeDemoSession(): Promise<{ token: string; user: SessionUser }> {
  const members = await repository.listRbacMembers();
  const auditor = members.find((m) => m.role === 'Compliance Auditor') ?? mockStore.rbacMembers[2];
  const user: SessionUser = {
    id: auditor.id,
    displayName: auditor.displayName,
    email: auditor.email,
    role: 'Compliance Auditor',
    tenantName: 'Contoso Enterprise Thailand (Demo Tenant)',
    tenantId: '4f29a812-demo-4b7c-9e10-contosoth001',
    authMode: 'demo-session',
    scopes: ROLE_SCOPES['Compliance Auditor'],
  };
  return createSessionForUser(user);
}

export async function revokeSessionToken(token: string | undefined): Promise<void> {
  if (!token) return;
  const sessionId = verifySignedToken(token);
  if (sessionId) {
    await repository.revokeSession(sessionId);
  }
}

export interface AuthenticatedRequest extends Request {
  sessionUser?: SessionUser;
  sessionToken?: string;
  usedCookieAuth?: boolean;
  correlationId?: string;
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(rawVal);
    } catch {
      out[key] = rawVal;
    }
  }
  return out;
}

export function extractSessionToken(req: Request): { token?: string; fromCookie: boolean } {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    return { token: authHeader.slice(7).trim(), fromCookie: false };
  }
  const cookies = parseCookies(req.headers.cookie);
  if (cookies[SESSION_COOKIE_NAME]) {
    return { token: cookies[SESSION_COOKIE_NAME], fromCookie: true };
  }
  return { fromCookie: false };
}

export function setSessionCookie(res: Response, token: string): void {
  const isHttps = process.env.NODE_ENV === 'production' || Boolean(process.env.APP_URL?.startsWith('https://'));
  res.cookie(SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    secure: isHttps,
    sameSite: isHttps ? 'none' : 'lax',
    partitioned: isHttps,
    maxAge: 8 * 60 * 60 * 1000,
    path: '/',
  });
}

export function clearSessionCookie(res: Response): void {
  res.clearCookie(SESSION_COOKIE_NAME, { path: '/' });
}

export function verifyCsrfOnMutation(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  const method = req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    next();
    return;
  }

  // Determine cookie usage directly from headers/cookies so router-level CSRF works before requireAuth runs
  const { fromCookie } = extractSessionToken(req);
  const origin = req.headers.origin;
  const expectedHost = (req.headers['x-forwarded-host'] || req.headers.host || '').toString().split(',')[0].trim();

  let originMatches = false;
  if (origin && expectedHost) {
    try {
      originMatches = new URL(origin).host === expectedHost;
    } catch {
      originMatches = false;
    }
  }

  // Always block explicit cross-origin mutation attempts even before session extraction
  if (origin && !originMatches) {
    res.status(403).json({
      error: 'CSRF validation failed: cross-origin state-changing request rejected.',
      code: 'CSRF_ORIGIN_MISMATCH',
    });
    return;
  }

  // When cookie-authenticated (without Bearer token), require same-origin OR explicit X-Requested-With header
  if (fromCookie) {
    const hasCustomHeader = Boolean(req.headers['x-requested-with']);
    if (!hasCustomHeader && !originMatches) {
      res.status(403).json({
        error: 'CSRF validation failed on cookie-authenticated state-changing request.',
        code: 'CSRF_VALIDATION_FAILED',
      });
      return;
    }
  }

  next();
}

export async function requireAuth(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
  const { token, fromCookie } = extractSessionToken(req);
  if (!token) {
    res.status(401).json({ error: 'Authentication required. Please sign in to continue.' });
    return;
  }

  const sessionId = verifySignedToken(token);
  if (!sessionId) {
    res.status(401).json({ error: 'Invalid session signature.' });
    return;
  }

  const record = await repository.getSession(sessionId);
  if (!record || record.expiresAt < Date.now()) {
    if (sessionId) await repository.revokeSession(sessionId);
    res.status(401).json({ error: 'Session expired or revoked. Please sign in again.' });
    return;
  }

  let effectiveUser: SessionUser = { ...record.user, deviceScope: null };
  const directoryMember = await repository.findRbacMemberByIdentity(record.user.id, record.user.email);
  if (directoryMember && directoryMember.role !== record.user.role) {
    effectiveUser = {
      ...effectiveUser,
      role: directoryMember.role,
      scopes: ROLE_SCOPES[directoryMember.role],
    };
  }
  // Read on every request so a changed scope applies at once, not at the next sign-in.
  effectiveUser.deviceScope = directoryMember?.deviceScope ?? null;

  req.sessionUser = effectiveUser;
  req.sessionToken = token;
  req.usedCookieAuth = fromCookie;
  next();
}

export function requireRole(allowedRoles: AdminRole[]) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    const user = req.sessionUser;
    if (!user) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    if (!allowedRoles.includes(user.role)) {
      res.status(403).json({
        error: `Insufficient RBAC privileges. Required role: ${allowedRoles.join(' or ')}. Current role: ${user.role}.`,
      });
      return;
    }
    next();
  };
}

export function requireScope(requiredScope: string) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    const user = req.sessionUser;
    if (!user) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    if (!Array.isArray(user.scopes) || !user.scopes.includes(requiredScope)) {
      res.status(403).json({
        error: `Insufficient Graph permission scope. Required scope: ${requiredScope}.`,
        code: 'INSUFFICIENT_SCOPE',
      });
      return;
    }
    next();
  };
}
