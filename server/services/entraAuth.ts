import crypto from 'crypto';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { repository } from '../db/repository.ts';
import type { AdminRole } from '../types.ts';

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

    return {
      oid,
      name,
      email,
      tenantId,
      role: mapEntraClaimsToRole(payload.roles, payload.groups),
    };
  } finally {
    clearTimeout(timer);
  }
}
