import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApiApp } from '../../server.ts';
import { mockStore } from '../../server/data/mockIntuneStore.ts';
import { repository } from '../../server/db/repository.ts';
import { createSessionForUser, ROLE_SCOPES } from '../../server/middleware/auth.ts';
import {
  createEntraAuthorizeUrl,
  isEntraClaimsAuthorizedForApp,
  syncEntraDirectoryRolesFromGraph,
} from '../../server/services/entraAuth.ts';
import { graphClient } from '../../server/services/graphClient.ts';

describe('R5.4 Security Audit Remediation Suite', () => {
  const envBackup = { ...process.env };
  const snapshotRbac = structuredClone(mockStore.rbacMembers);
  const tempDirs: string[] = [];

  beforeEach(() => {
    vi.restoreAllMocks();
    graphClient._resetForTest();
    mockStore.rbacMembers = structuredClone(snapshotRbac);
  });

  afterEach(() => {
    mockStore.rbacMembers = structuredClone(snapshotRbac);
    for (const dir of tempDirs.splice(0, tempDirs.length)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    for (const key of Object.keys(process.env)) {
      if (!(key in envBackup)) delete process.env[key];
    }
    Object.assign(process.env, envBackup);
  });

  it('revokes privileges and active sessions when an Entra user is removed from security groups, without demoting on truncated syncs', async () => {
    process.env.ENTRA_OPERATOR_GROUP_ID = 'grp-entra-ops';
    process.env.ENTRA_ADMIN_GROUP_ID = 'grp-entra-admins';

    const app = createApiApp();
    vi.spyOn(graphClient, 'isEntraConfigured').mockReturnValue(true);

    // Step 1: User starts in ENTRA_ADMIN_GROUP_ID via nested transitiveMembers query
    const requestedEndpoints: string[] = [];
    vi.spyOn(graphClient, 'fetchAllPages').mockImplementation(async (endpoint: string) => {
      requestedEndpoints.push(endpoint);
      if (endpoint.includes('grp-entra-admins')) {
        return {
          items: [
            {
              id: 'oid-removed-admin',
              displayName: 'Temporary Admin',
              mail: 'temp.admin@contoso-th.com',
              department: 'Security',
            },
          ],
          pagesFetched: 1,
          truncated: false,
          nextLink: null,
        } as never;
      }
      return { items: [], pagesFetched: 1, truncated: false, nextLink: null } as never;
    });

    const initialSync = await syncEntraDirectoryRolesFromGraph();
    expect(initialSync.syncedCount).toBe(1);
    expect(requestedEndpoints.some((e) => e.includes('/transitiveMembers/microsoft.graph.user'))).toBe(true);

    const adminSession = await createSessionForUser({
      id: 'oid-removed-admin',
      displayName: 'Temporary Admin',
      email: 'temp.admin@contoso-th.com',
      role: 'Global Update Administrator',
      tenantName: 'Contoso',
      tenantId: '11111111-1111-1111-1111-111111111111',
      authMode: 'entra-id-oauth',
      scopes: ROLE_SCOPES['Global Update Administrator'],
    });

    // Step 2: Simulated incomplete (truncated) sync returns empty admin group -> MUST NOT mass-demote!
    vi.spyOn(graphClient, 'fetchAllPages').mockResolvedValue({
      items: [],
      pagesFetched: 10,
      truncated: true,
      nextLink: 'https://graph.microsoft.com/v1.0/next',
    } as never);

    const truncatedSync = await syncEntraDirectoryRolesFromGraph();
    expect(truncatedSync.demotedCount).toBe(0);
    expect(truncatedSync.skippedDemotionReason).toContain('incomplete directory snapshot');
    const stillAdmin = await repository.findRbacMemberByIdentity('oid-removed-admin', 'temp.admin@contoso-th.com');
    expect(stillAdmin?.role).toBe('Global Update Administrator');

    // Step 3: Complete non-truncated sync with user removed from BOTH Admin & Operator groups -> demote + revoke session!
    vi.spyOn(graphClient, 'fetchAllPages').mockResolvedValue({
      items: [],
      pagesFetched: 1,
      truncated: false,
      nextLink: null,
    } as never);

    const revokeSync = await syncEntraDirectoryRolesFromGraph();
    expect(revokeSync.demotedCount).toBe(1);
    expect(revokeSync.revokedSessions).toBeGreaterThanOrEqual(1);

    const demotedMember = await repository.findRbacMemberByIdentity('oid-removed-admin', 'temp.admin@contoso-th.com');
    expect(demotedMember?.role).toBe('Compliance Auditor');

    const staleAttempt = await request(app)
      .get('/api/devices')
      .set('Authorization', `Bearer ${adminSession.token}`);
    expect(staleAttempt.status).toBe(401);
  });

  it('enforces ENTRA_ALLOWED_GROUP_ID allowlist and GUID-only AZURE_TENANT_ID', async () => {
    process.env.ENTRA_ALLOWED_GROUP_ID = 'grp-app-users-allowlist';
    process.env.ENTRA_ADMIN_GROUP_ID = 'grp-app-admins';

    expect(isEntraClaimsAuthorizedForApp([], [])).toBe(false);
    expect(isEntraClaimsAuthorizedForApp([], ['unrelated-group'])).toBe(false);
    expect(isEntraClaimsAuthorizedForApp([], ['grp-app-users-allowlist'])).toBe(true);
    expect(isEntraClaimsAuthorizedForApp([], ['grp-app-admins'])).toBe(true);
    expect(isEntraClaimsAuthorizedForApp(['ComplianceAuditor'], [])).toBe(true);

    // Non-GUID tenant domains must be rejected to prevent OIDC tid mismatch
    process.env.AZURE_TENANT_ID = 'contoso.onmicrosoft.com';
    process.env.AZURE_CLIENT_ID = '22222222-2222-2222-2222-222222222222';
    await expect(createEntraAuthorizeUrl()).rejects.toThrow(/Tenant GUID/i);
  });

  it('restricts GET /api/admin/rbac strictly to Global Update Administrators', async () => {
    const app = createApiApp();

    const auditor = await createSessionForUser({
      id: 'usr-r54-sec-aud',
      displayName: 'Auditor',
      email: 'sec-auditor@contoso.com',
      role: 'Compliance Auditor',
      tenantName: 'Contoso',
      tenantId: '11111111-1111-1111-1111-111111111111',
      authMode: 'entra-id-oauth',
      scopes: ROLE_SCOPES['Compliance Auditor'],
    });
    const operator = await createSessionForUser({
      id: 'usr-r54-sec-op',
      displayName: 'Operator',
      email: 'sec-op@contoso.com',
      role: 'Intune Policy Operator',
      tenantName: 'Contoso',
      tenantId: '11111111-1111-1111-1111-111111111111',
      authMode: 'entra-id-oauth',
      scopes: ROLE_SCOPES['Intune Policy Operator'],
    });
    const admin = await createSessionForUser({
      id: 'usr-r54-sec-adm',
      displayName: 'Admin',
      email: 'sec-admin@contoso.com',
      role: 'Global Update Administrator',
      tenantName: 'Contoso',
      tenantId: '11111111-1111-1111-1111-111111111111',
      authMode: 'entra-id-oauth',
      scopes: ROLE_SCOPES['Global Update Administrator'],
    });

    expect(
      (await request(app).get('/api/admin/rbac').set('Authorization', `Bearer ${auditor.token}`)).status
    ).toBe(403);
    expect(
      (await request(app).get('/api/admin/rbac').set('Authorization', `Bearer ${operator.token}`)).status
    ).toBe(403);

    const adminRes = await request(app)
      .get('/api/admin/rbac')
      .set('Authorization', `Bearer ${admin.token}`);
    expect(adminRes.status).toBe(200);
    expect(Array.isArray(adminRes.body.members)).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('verifies security-scan.sh private key scanner fails non-zero when a PEM private key marker exists', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ium-secscan-'));
    tempDirs.push(tmpRoot);

    for (const dir of ['src', 'server', 'infra', 'scripts']) {
      fs.mkdirSync(path.join(tmpRoot, dir), { recursive: true });
    }
    fs.writeFileSync(path.join(tmpRoot, 'Dockerfile'), 'FROM node:22-alpine\nUSER node\n', 'utf8');
    fs.writeFileSync(path.join(tmpRoot, '.env.example'), 'DATABASE_URL=\n', 'utf8');
    fs.copyFileSync(path.resolve('scripts/security-scan.sh'), path.join(tmpRoot, 'scripts/security-scan.sh'));

    // Place a synthetic leaked private key header inside server/ and verify Check 2 catches it!
    const marker = ['-----BEGIN ', 'PRIVATE ', 'KEY-----'].join('');
    fs.writeFileSync(path.join(tmpRoot, 'server/leaked.ts'), `// ${marker}\n`, 'utf8');

    let exitCode = 0;
    let combinedOutput = '';
    try {
      execFileSync('bash', ['scripts/security-scan.sh', '--skip-audit'], {
        cwd: tmpRoot,
        encoding: 'utf8',
      });
    } catch (err: unknown) {
      const execErr = err as { status?: number; stdout?: string; stderr?: string };
      exitCode = execErr.status ?? 1;
      combinedOutput = `${execErr.stdout || ''}\n${execErr.stderr || ''}`;
    }

    expect(exitCode).not.toBe(0);
    expect(combinedOutput).toContain('Private key material detected');
  });
});
