import crypto from 'crypto';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { repository } from '../db/repository.ts';
import type { AdminRole } from '../types.ts';
import { graphClient } from './graphClient.ts';

/**
 * Single-Tenant Microsoft Entra ID OIDC Authorization Code + PKCE Flow
 * Persists PKCE state/nonce/verifier via repository (PostgreSQL oidc_auth_states when DATABASE_URL is configured)
 * so auth flows survive horizontally scaled backend instances.
 */

function toBase64Url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function isEntraSsoConfigured(): boolean {
  return Boolean(
    process.env.AZURE_TENANT_ID?.trim() &&
      process.env.AZURE_CLIENT_ID?.trim() &&
      process.env.AZURE_CLIENT_SECRET?.trim()
  );
}

export async function createEntraAuthorizeUrl(): Promise<string> {
  const tenantId = process.env.AZURE_TENANT_ID?.trim();
  const clientId = process.env.AZURE_CLIENT_ID?.trim();
  const redirectUri =
    process.env.AZURE_REDIRECT_URI?.trim() ||
    `${(process.env.APP_URL || 'http://localhost:3000').replace(/\/$/, '')}/api/auth/entra/callback`;

  if (!tenantId || !clientId) {
    throw new Error('Entra ID OIDC client configuration is incomplete.');
  }
  if (!/^[a-zA-Z0-9.-]{6,128}$/.test(tenantId)) {
    throw new Error('Invalid AZURE_TENANT_ID.');
  }

  const state = toBase64Url(crypto.randomBytes(24));
  const nonce = toBase64Url(crypto.randomBytes(24));
  const codeVerifier = toBase64Url(crypto.randomBytes(32));
  const codeChallenge = toBase64Url(crypto.createHash('sha256').update(codeVerifier).digest());

  await repository.saveOidcState(state, nonce, codeVerifier, 10 * 60 * 1000);

  const authUrl = new URL(`https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/oauth2/v2.0/authorize`);
  authUrl.searchParams.set('client_id', clientId);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('response_mode', 'query');
  authUrl.searchParams.set('scope', 'openid profile email');
  authUrl.searchParams.set('state', state);
  authUrl.searchParams.set('nonce', nonce);
  authUrl.searchParams.set('code_challenge', codeChallenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');

  return authUrl.toString();
}

export function mapEntraClaimsToRole(roles?: unknown, groups?: unknown): AdminRole {
  const roleList = Array.isArray(roles) ? roles.map((r) => String(r)) : [];
  const groupList = Array.isArray(groups) ? groups.map((g) => String(g)) : [];

  if (
    roleList.includes('GlobalUpdateAdmin') ||
    roleList.includes('Global Update Administrator') ||
    (process.env.ENTRA_ADMIN_GROUP_ID && groupList.includes(process.env.ENTRA_ADMIN_GROUP_ID))
  ) {
    return 'Global Update Administrator';
  }
  if (
    roleList.includes('IntunePolicyOperator') ||
    roleList.includes('Intune Policy Operator') ||
    (process.env.ENTRA_OPERATOR_GROUP_ID && groupList.includes(process.env.ENTRA_OPERATOR_GROUP_ID))
  ) {
    return 'Intune Policy Operator';
  }
  return 'Compliance Auditor';
}

export async function exchangeAndVerifyEntraCallback(code: string, state: string): Promise<{
  oid: string;
  name: string;
  email: string;
  tenantId: string;
  role: AdminRole;
}> {
  const pending = await repository.consumeOidcState(state);
  if (!pending) {
    throw new Error('Invalid or expired OAuth state parameter.');
  }

  const tenantId = process.env.AZURE_TENANT_ID?.trim() || '';
  const clientId = process.env.AZURE_CLIENT_ID?.trim() || '';
  const clientSecret = process.env.AZURE_CLIENT_SECRET?.trim() || '';
  const redirectUri =
    process.env.AZURE_REDIRECT_URI?.trim() ||
    `${(process.env.APP_URL || 'http://localhost:3000').replace(/\/$/, '')}/api/auth/entra/callback`;

  const tokenEndpoint = new URL(`https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`);
  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
    code_verifier: pending.codeVerifier,
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  try {
    const tokenRes = await fetch(tokenEndpoint.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      signal: controller.signal,
    });

    if (!tokenRes.ok) {
      throw new Error(`Entra ID token exchange failed (HTTP ${tokenRes.status}).`);
    }

    const tokenData = (await tokenRes.json()) as { id_token?: string };
    if (!tokenData.id_token) {
      throw new Error('Entra ID response missing id_token.');
    }

    const jwksUri = new URL(`https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/discovery/v2.0/keys`);
    const jwks = createRemoteJWKSet(jwksUri);

    const { payload } = await jwtVerify(tokenData.id_token, jwks, {
      issuer: `https://login.microsoftonline.com/${tenantId}/v2.0`,
      audience: clientId,
    });

    if (payload.nonce !== pending.nonce) {
      throw new Error('OIDC nonce validation failed.');
    }
    if (payload.tid !== tenantId) {
      throw new Error('Single-tenant verification failed: token tenant ID mismatch.');
    }

    const email = String(payload.preferred_username || payload.email || payload.upn || '');
    const name = String(payload.name || email || 'Entra User');
    const oid = String(payload.oid || payload.sub || '');

    if (!oid || !email) {
      throw new Error('Verified Entra ID token missing required identity claims.');
    }

    const role = mapEntraClaimsToRole(payload.roles, payload.groups);
    await repository.upsertEntraRbacMember({
      oid,
      displayName: name,
      email,
      role,
      syncSource: 'Entra OIDC',
    });

    return {
      oid,
      name,
      email,
      tenantId,
      role,
    };
  } finally {
    clearTimeout(timer);
  }
}

interface GraphDirectoryMember {
  id: string;
  displayName?: string;
  mail?: string;
  userPrincipalName?: string;
  department?: string;
}

export async function syncEntraDirectoryRolesFromGraph(): Promise<{
  syncedCount: number;
  roleUpdates: number;
  revokedSessions: number;
  skippedReason?: string;
}> {
  if (!graphClient.isEntraConfigured()) {
    return {
      syncedCount: 0,
      roleUpdates: 0,
      revokedSessions: 0,
      skippedReason: 'Entra ID client credentials are not configured.',
    };
  }

  const desiredByUser = new Map<
    string,
    { oid: string; displayName: string; email: string; department?: string; role: AdminRole }
  >();

  const roleOrder: Record<AdminRole, number> = {
    'Compliance Auditor': 1,
    'Intune Policy Operator': 2,
    'Global Update Administrator': 3,
  };

  const assignGroupMembers = async (groupId: string | undefined, targetRole: AdminRole) => {
    const trimmed = groupId?.trim();
    if (!trimmed) return;
    const { items: members } = await graphClient.fetchAllPages<GraphDirectoryMember>(
      `/groups/${encodeURIComponent(trimmed)}/members?$select=id,displayName,mail,userPrincipalName,department`,
      5
    );
    for (const m of members) {
      const email = (m.mail || m.userPrincipalName || '').trim();
      if (!m.id || !email) continue;
      const existing = desiredByUser.get(email.toLowerCase());
      if (!existing || roleOrder[targetRole] > roleOrder[existing.role]) {
        desiredByUser.set(email.toLowerCase(), {
          oid: m.id,
          displayName: (m.displayName || email).trim(),
          email,
          department: m.department,
          role: targetRole,
        });
      }
    }
  };

  await assignGroupMembers(process.env.ENTRA_OPERATOR_GROUP_ID, 'Intune Policy Operator');
  await assignGroupMembers(process.env.ENTRA_ADMIN_GROUP_ID, 'Global Update Administrator');

  let syncedCount = 0;
  let roleUpdates = 0;
  let revokedSessions = 0;

  for (const entry of desiredByUser.values()) {
    const existing = await repository.findRbacMemberByIdentity(entry.oid, entry.email);
    const roleChanged = existing && existing.role !== entry.role;
    await repository.upsertEntraRbacMember({
      oid: entry.oid,
      displayName: entry.displayName,
      email: entry.email,
      role: entry.role,
      department: entry.department,
      syncSource: 'Entra Graph Sync',
    });
    syncedCount += 1;
    if (roleChanged) {
      roleUpdates += 1;
      revokedSessions += await repository.revokeSessionsForUser(entry.oid, entry.email);
    }
  }

  return { syncedCount, roleUpdates, revokedSessions };
}
