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

const TENANT_GUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
  if (!TENANT_GUID_REGEX.test(tenantId)) {
    throw new Error('Invalid AZURE_TENANT_ID: must be a valid Entra ID Tenant GUID.');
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
    (process.env.ENTRA_ADMIN_GROUP_ID && groupList.includes(process.env.ENTRA_ADMIN_GROUP_ID.trim()))
  ) {
    return 'Global Update Administrator';
  }
  if (
    roleList.includes('IntunePolicyOperator') ||
    roleList.includes('Intune Policy Operator') ||
    (process.env.ENTRA_OPERATOR_GROUP_ID && groupList.includes(process.env.ENTRA_OPERATOR_GROUP_ID.trim()))
  ) {
    return 'Intune Policy Operator';
  }
  return 'Compliance Auditor';
}

export function isEntraClaimsAuthorizedForApp(
  roles?: unknown,
  groups?: unknown,
  resolvedGroupIds?: string[]
): boolean {
  const allowedGroupId = process.env.ENTRA_ALLOWED_GROUP_ID?.trim();
  if (!allowedGroupId) {
    return true;
  }

  const roleList = Array.isArray(roles) ? roles.map((r) => String(r)) : [];
  const explicitAppRoles = new Set([
    'GlobalUpdateAdmin',
    'Global Update Administrator',
    'IntunePolicyOperator',
    'Intune Policy Operator',
    'ComplianceAuditor',
    'Compliance Auditor',
  ]);
  if (roleList.some((r) => explicitAppRoles.has(r))) {
    return true;
  }

  const candidateGroups = new Set<string>([
    ...(Array.isArray(groups) ? groups.map((g) => String(g).trim()) : []),
    ...(resolvedGroupIds ?? []).map((g) => g.trim()),
  ]);

  const adminGroupId = process.env.ENTRA_ADMIN_GROUP_ID?.trim();
  const operatorGroupId = process.env.ENTRA_OPERATOR_GROUP_ID?.trim();

  return (
    candidateGroups.has(allowedGroupId) ||
    Boolean(adminGroupId && candidateGroups.has(adminGroupId)) ||
    Boolean(operatorGroupId && candidateGroups.has(operatorGroupId))
  );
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

  if (!TENANT_GUID_REGEX.test(tenantId)) {
    throw new Error('AZURE_TENANT_ID must be a valid Entra ID Tenant GUID.');
  }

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

    let resolvedGroupIds: string[] = Array.isArray(payload.groups)
      ? payload.groups.map((g) => String(g))
      : [];

    const allowedGroupId = process.env.ENTRA_ALLOWED_GROUP_ID?.trim();
    // Handle Entra groups overage / omitted groups claim cleanly via Graph transitiveMemberOf lookup
    if (
      allowedGroupId &&
      !isEntraClaimsAuthorizedForApp(payload.roles, payload.groups, resolvedGroupIds) &&
      graphClient.isEntraConfigured()
    ) {
      const memberships = await graphClient.fetchAllPages<{ id?: string }>(
        `/users/${encodeURIComponent(oid)}/transitiveMemberOf/microsoft.graph.group?$select=id`,
        10
      );
      resolvedGroupIds = memberships.items.map((g) => (g.id || '').trim()).filter(Boolean);
    }

    if (!isEntraClaimsAuthorizedForApp(payload.roles, payload.groups, resolvedGroupIds)) {
      throw new Error(
        'Access denied: account is not a member of the authorized Entra ID security group (ENTRA_ALLOWED_GROUP_ID).'
      );
    }

    const role = mapEntraClaimsToRole(payload.roles, resolvedGroupIds);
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
  demotedCount: number;
  revokedSessions: number;
  skippedReason?: string;
  skippedDemotionReason?: string;
}> {
  if (!graphClient.isEntraConfigured()) {
    return {
      syncedCount: 0,
      roleUpdates: 0,
      demotedCount: 0,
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

  let anyTruncated = false;

  const assignGroupMembers = async (groupId: string | undefined, targetRole: AdminRole): Promise<boolean> => {
    const trimmed = groupId?.trim();
    if (!trimmed) return false;
    // Use transitiveMembers/microsoft.graph.user so nested security groups resolve accurately without non-user objects
    const { items: members, truncated } = await graphClient.fetchAllPages<GraphDirectoryMember>(
      `/groups/${encodeURIComponent(trimmed)}/transitiveMembers/microsoft.graph.user?$select=id,displayName,mail,userPrincipalName,department`,
      10
    );
    if (truncated) {
      anyTruncated = true;
    }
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
    return true;
  };

  const hasOperatorGroup = await assignGroupMembers(process.env.ENTRA_OPERATOR_GROUP_ID, 'Intune Policy Operator');
  const hasAdminGroup = await assignGroupMembers(process.env.ENTRA_ADMIN_GROUP_ID, 'Global Update Administrator');

  let allowedMemberSet: Set<string> | null = null;
  let allowedFetchComplete = false;
  const allowedGroupId = process.env.ENTRA_ALLOWED_GROUP_ID?.trim();
  if (allowedGroupId) {
    const allowedRes = await graphClient.fetchAllPages<GraphDirectoryMember>(
      `/groups/${encodeURIComponent(allowedGroupId)}/transitiveMembers/microsoft.graph.user?$select=id,mail,userPrincipalName`,
      10
    );
    if (!allowedRes.truncated) {
      allowedFetchComplete = true;
      allowedMemberSet = new Set<string>();
      for (const m of allowedRes.items) {
        if (m.id) allowedMemberSet.add(m.id.toLowerCase());
        const email = (m.mail || m.userPrincipalName || '').trim().toLowerCase();
        if (email) allowedMemberSet.add(email);
      }
    }
  }

  let syncedCount = 0;
  let roleUpdates = 0;
  let demotedCount = 0;
  let revokedSessions = 0;
  let skippedDemotionReason: string | undefined;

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

  // Revoke privileges & sessions for Entra-managed accounts removed from both Admin & Operator security groups.
  // Never mass-demote if Graph pagination was truncated or privileged groups were not both configured.
  if (anyTruncated) {
    skippedDemotionReason =
      'Skipped Entra group removal demotion because Graph pagination reached page limit (incomplete directory snapshot).';
    await repository.recordSystemEvent('warning', 'entra-rbac-sync', skippedDemotionReason, {
      syncedCount,
    });
  } else if (!hasAdminGroup || !hasOperatorGroup) {
    skippedDemotionReason =
      'Skipped Entra group removal demotion because both ENTRA_ADMIN_GROUP_ID and ENTRA_OPERATOR_GROUP_ID must be configured.';
  } else {
    const currentDirectory = await repository.listRbacMembers();
    const desiredIds = new Set(Array.from(desiredByUser.values()).map((u) => u.oid.toLowerCase()));

    for (const member of currentDirectory) {
      const isEntraManaged =
        member.syncSource === 'Entra Graph Sync' || member.syncSource === 'Entra OIDC';
      if (!isEntraManaged) continue;

      const emailLower = member.email.trim().toLowerCase();
      const oidLower = (member.entraObjectId || '').trim().toLowerCase();
      const stillInPrivilegedGroup = desiredByUser.has(emailLower) || (oidLower && desiredIds.has(oidLower));

      if (!stillInPrivilegedGroup && member.role !== 'Compliance Auditor') {
        await repository.upsertEntraRbacMember({
          oid: member.entraObjectId || member.id.replace(/^entra-/, ''),
          displayName: member.displayName,
          email: member.email,
          role: 'Compliance Auditor',
          department: member.department,
          syncSource: 'Entra Graph Sync',
        });
        demotedCount += 1;
        roleUpdates += 1;
        revokedSessions += await repository.revokeSessionsForUser(member.entraObjectId, member.email);
      } else if (
        !stillInPrivilegedGroup &&
        allowedFetchComplete &&
        allowedMemberSet &&
        !allowedMemberSet.has(emailLower) &&
        (!oidLower || !allowedMemberSet.has(oidLower))
      ) {
        revokedSessions += await repository.revokeSessionsForUser(member.entraObjectId, member.email);
      }
    }

    if (demotedCount > 0) {
      await repository.recordSystemEvent(
        'warning',
        'entra-rbac-revocation',
        `Demoted ${demotedCount} Entra-managed account(s) removed from security groups and revoked ${revokedSessions} stale session(s).`,
        { demotedCount, revokedSessions }
      );
    }
  }

  return {
    syncedCount,
    roleUpdates,
    demotedCount,
    revokedSessions,
    ...(skippedDemotionReason ? { skippedDemotionReason } : {}),
  };
}
