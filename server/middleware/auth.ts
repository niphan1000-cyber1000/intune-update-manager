import crypto from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import { mockStore } from '../data/mockIntuneStore.ts';
import type { AdminRole, SessionUser } from '../types.ts';

/**
 * Server-side session & RBAC enforcement middleware.
 * Tokens are HMAC-SHA256 signed with process.env.SESSION_SECRET (or ephemeral in-memory randomBytes).
 * Browser clients hold tokens in JS memory only and pass them via Authorization: Bearer.
 */

const SIGNING_KEY =
  process.env.SESSION_SECRET && process.env.SESSION_SECRET.length >= 16
    ? process.env.SESSION_SECRET
    : crypto.randomBytes(32).toString('hex');

interface SessionRecord {
  user: SessionUser;
  issuedAt: number;
  expiresAt: number;
}

const activeSessions = new Map<string, SessionRecord>();

const ROLE_SCOPES: Record<AdminRole, string[]> = {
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

function signToken(sessionId: string): string {
  const mac = crypto.createHmac('sha256', SIGNING_KEY).update(sessionId).digest('hex');
  return `${sessionId}.${mac}`;
}

function verifyToken(token: string): string | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [sessionId, receivedMac] = parts;
  if (!sessionId || !receivedMac) return null;
  const expectedMac = crypto.createHmac('sha256', SIGNING_KEY).update(sessionId).digest('hex');
  const receivedBuf = Buffer.from(receivedMac, 'utf8');
  const expectedBuf = Buffer.from(expectedMac, 'utf8');
  if (receivedBuf.length !== expectedBuf.length) return null;
  if (!crypto.timingSafeEqual(receivedBuf, expectedBuf)) return null;
  return sessionId;
}

export function createSessionForMember(memberId: string): { token: string; user: SessionUser } {
  const member = mockStore.rbacMembers.find((m) => m.id === memberId) ?? mockStore.rbacMembers[0];
  const sessionId = crypto.randomBytes(24).toString('hex');
  const user: SessionUser = {
    id: member.id,
    displayName: member.displayName,
    email: member.email,
    role: member.role,
    tenantName: 'Contoso Enterprise Thailand (Demo Tenant)',
    tenantId: '4f29a812-demo-4b7c-9e10-contosoth001',
    authMode: 'demo-session',
    scopes: ROLE_SCOPES[member.role],
  };

  const now = Date.now();
  activeSessions.set(sessionId, {
    user,
    issuedAt: now,
    expiresAt: now + 8 * 60 * 60 * 1000,
  });

  return { token: signToken(sessionId), user };
}

export function revokeSession(token: string | undefined): void {
  if (!token) return;
  const sessionId = verifyToken(token);
  if (sessionId) {
    activeSessions.delete(sessionId);
  }
}

export interface AuthenticatedRequest extends Request {
  sessionUser?: SessionUser;
  sessionToken?: string;
}

export function extractBearerToken(req: Request): string | undefined {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) return undefined;
  return authHeader.slice(7).trim();
}

export function requireAuth(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  const token = extractBearerToken(req);
  if (!token) {
    res.status(401).json({ error: 'Authentication required. Please sign in to continue.' });
    return;
  }

  const sessionId = verifyToken(token);
  if (!sessionId) {
    res.status(401).json({ error: 'Invalid session signature.' });
    return;
  }

  const record = activeSessions.get(sessionId);
  if (!record || record.expiresAt < Date.now()) {
    if (sessionId) activeSessions.delete(sessionId);
    res.status(401).json({ error: 'Session expired. Please sign in again.' });
    return;
  }

  // Refresh role in case RBAC assignment changed
  const latestMember = mockStore.rbacMembers.find((m) => m.id === record.user.id);
  if (latestMember && latestMember.role !== record.user.role) {
    record.user.role = latestMember.role;
    record.user.scopes = ROLE_SCOPES[latestMember.role];
  }

  req.sessionUser = record.user;
  req.sessionToken = token;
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
