import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApiApp } from '../../server.ts';
import { mockStore } from '../../server/data/mockIntuneStore.ts';
import { repository } from '../../server/db/repository.ts';
import { createSessionForUser, ROLE_SCOPES } from '../../server/middleware/auth.ts';
import { syncEntraDirectoryRolesFromGraph } from '../../server/services/entraAuth.ts';
import { graphClient } from '../../server/services/graphClient.ts';

describe('R4.2 Governance Hardening: Durable Idempotency, Break-Glass, RBAC Revocation & Audit Hash Chain', () => {
  const app = createApiApp();

  const snapshotRbacRoles = mockStore.rbacMembers.map((m) => ({
    id: m.id,
    role: m.role,
    syncSource: m.syncSource,
    lastSyncedAt: m.lastSyncedAt,
  }));
  const initialReadOnly = mockStore.settings.readOnlyDemoMode;
  const initialRequireConfirm = mockStore.settings.requireChangeConfirmation;
  const initialMemberCount = mockStore.rbacMembers.length;

  afterEach(async () => {
    vi.restoreAllMocks();
    mockStore.settings.readOnlyDemoMode = initialReadOnly;
    mockStore.settings.requireChangeConfirmation = initialRequireConfirm;
    mockStore.rbacMembers.length = initialMemberCount;
    for (const orig of snapshotRbacRoles) {
      const m = mockStore.rbacMembers.find((item) => item.id === orig.id);
      if (m) {
        m.role = orig.role;
        m.syncSource = orig.syncSource;
        m.lastSyncedAt = orig.lastSyncedAt;
      }
    }
    delete process.env.BREAK_GLASS_PASSPHRASE;
    delete process.env.ENTRA_OPERATOR_GROUP_ID;
    delete process.env.ENTRA_ADMIN_GROUP_ID;
  });

  async function issueSession(overrides?: Partial<Parameters<typeof createSessionForUser>[0]>) {
    return createSessionForUser({
      id: overrides?.id ?? 'usr-r42-admin-1',
      displayName: overrides?.displayName ?? 'R4.2 Primary Admin',
      email: overrides?.email ?? 'r42-admin-1@contoso-th.com',
      role: overrides?.role ?? 'Global Update Administrator',
      tenantName: 'Contoso Enterprise Thailand',
      tenantId: '4f29a812-demo-4b7c-9e10-contosoth001',
      authMode: 'demo-session',
      scopes: overrides?.scopes ?? ROLE_SCOPES[overrides?.role ?? 'Global Update Administrator'],
    });
  }

  it('persists durable idempotency ledger replays and detects key/payload conflicts', async () => {
    mockStore.settings.readOnlyDemoMode = false;
    const requester = await issueSession({
      id: 'usr-r42-req-1',
      email: 'r42-req-1@contoso-th.com',
      role: 'Intune Policy Operator',
    });
    const peerAdmin = await issueSession({
      id: 'usr-r42-peer-1',
      email: 'r42-peer-1@contoso-th.com',
      role: 'Global Update Administrator',
    });

    const createKey = `cr-create-${Date.now()}`;
    const createPayload = {
      title: 'R4.2 Idempotent Feature Rollout',
      changeType: 'Modify Update Ring',
      targetPolicyId: 'ring-prod',
      targetPolicyName: 'Production Ring — General Fleet',
      deploymentGroup: 'Production',
      payload: { qualityUpdateDeferralDays: 4, featureUpdateDeferralDays: 0 },
    };

    const crRes1 = await request(app)
      .post('/api/change-requests')
      .set('Authorization', `Bearer ${requester.token}`)
      .set('Idempotency-Key', createKey)
      .send(createPayload);
    expect(crRes1.status).toBe(201);
    const crId = crRes1.body.changeRequest.id as string;

    // Replaying exact same Idempotency-Key + payload returns original 201 CR with idempotentReplay
    const crRes2 = await request(app)
      .post('/api/change-requests')
      .set('Authorization', `Bearer ${requester.token}`)
      .set('Idempotency-Key', createKey)
      .send(createPayload);
    expect(crRes2.status).toBe(201);
    expect(crRes2.body.idempotentReplay).toBe(true);
    expect(crRes2.body.changeRequest.id).toBe(crId);

    // Same key with modified payload must return 409 IDEMPOTENCY_KEY_CONFLICT
    const crConflict = await request(app)
      .post('/api/change-requests')
      .set('Authorization', `Bearer ${requester.token}`)
      .set('Idempotency-Key', createKey)
      .send({ ...createPayload, title: 'Different Mutated Title' });
    expect(crConflict.status).toBe(409);
    expect(crConflict.body.code).toBe('IDEMPOTENCY_KEY_CONFLICT');

    // Approve & test distributed lock blocking concurrent deploy
    const appRes = await request(app)
      .post(`/api/change-requests/${crId}/approve`)
      .set('Authorization', `Bearer ${peerAdmin.token}`)
      .send({ decision: 'Approved', notes: 'Approved for R4.2 test' });
    expect(appRes.status).toBe(200);

    const deployKey = `cr-deploy-${Date.now()}`;
    const lockAcquired = await repository.acquireDistributedLock(`cr-mutation:${crId}`, 'peer-instance-worker', 60);
    expect(lockAcquired).toBe(true);
    try {
      const blockedByLock = await request(app)
        .post(`/api/change-requests/${crId}/deploy`)
        .set('Authorization', `Bearer ${requester.token}`)
        .set('Idempotency-Key', deployKey)
        .send({ confirmed: true });
      expect(blockedByLock.status).toBe(409);
      expect(blockedByLock.body.code).toBe('CHANGE_REQUEST_IN_FLIGHT');
    } finally {
      await repository.releaseDistributedLock(`cr-mutation:${crId}`, 'peer-instance-worker');
    }

    const deployOk = await request(app)
      .post(`/api/change-requests/${crId}/deploy`)
      .set('Authorization', `Bearer ${requester.token}`)
      .set('Idempotency-Key', deployKey)
      .send({ confirmed: true });
    expect(deployOk.status).toBe(200);
    expect(deployOk.body.changeRequest.status).toBe('Deployed');
  });

  it('enforces governed Break-Glass emergency approval while keeping standard /approve strict', async () => {
    mockStore.settings.readOnlyDemoMode = false;
    process.env.BREAK_GLASS_PASSPHRASE = 'Emergency-BreakGlass-Secret-2026!';

    const admin = await issueSession({
      id: 'usr-r42-bg-admin',
      email: 'bg-admin@contoso-th.com',
      role: 'Global Update Administrator',
    });

    const crRes = await request(app)
      .post('/api/change-requests')
      .set('Authorization', `Bearer ${admin.token}`)
      .send({
        title: 'Emergency Zero-Day Quality Patch Policy',
        changeType: 'Create Quality Policy',
        targetPolicyName: 'Emergency CVE-2026-0001 Patch',
        deploymentGroup: 'Critical Systems',
        payload: { kbArticle: 'KB5059999', expediteEnabled: true, daysUntilForcedReboot: 1 },
      });
    expect(crRes.status).toBe(201);
    const crId = crRes.body.changeRequest.id as string;

    // Standard /approve must STILL enforce Separation of Duties
    const standardSelfApprove = await request(app)
      .post(`/api/change-requests/${crId}/approve`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ decision: 'Approved' });
    expect(standardSelfApprove.status).toBe(403);
    expect(standardSelfApprove.body.code).toBe('SEPARATION_OF_DUTIES');

    // Break-Glass with wrong passphrase fails 403
    const badPass = await request(app)
      .post(`/api/change-requests/${crId}/break-glass-approve`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({
        incidentTicket: 'INC-2026-9911',
        justification: 'Critical zero-day worm active mitigation across Tier-0 servers.',
        breakGlassPassphrase: 'wrong-passphrase',
        confirmBreakGlass: true,
      });
    expect(badPass.status).toBe(403);
    expect(badPass.body.code).toBe('BREAK_GLASS_PASSPHRASE_INVALID');

    // Break-Glass with valid passphrase succeeds and records immutable break-glass audit + alert
    const systemEventSpy = vi.spyOn(repository, 'recordSystemEvent');
    const goodBg = await request(app)
      .post(`/api/change-requests/${crId}/break-glass-approve`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({
        incidentTicket: 'INC-2026-9911',
        justification: 'Critical zero-day worm active mitigation across Tier-0 servers.',
        breakGlassPassphrase: 'Emergency-BreakGlass-Secret-2026!',
        confirmBreakGlass: true,
      });
    expect(goodBg.status).toBe(200);
    expect(goodBg.body.changeRequest.status).toBe('Approved');
    expect(goodBg.body.changeRequest.breakGlassUsed).toBe(true);
    expect(goodBg.body.changeRequest.breakGlassTicket).toBe('INC-2026-9911');
    expect(goodBg.body.breakGlassEvent.incidentTicket).toBe('INC-2026-9911');

    expect(systemEventSpy).toHaveBeenCalledWith(
      'error',
      'Break-Glass Governance Override',
      expect.stringContaining('INC-2026-9911'),
      expect.objectContaining({ actorEmail: 'bg-admin@contoso-th.com' })
    );

    const events = await repository.listBreakGlassEvents(10);
    expect(events.some((e) => e.incidentTicket === 'INC-2026-9911' && e.changeRequestId === crId)).toBe(true);
  });

  it('blocks RBAC self-modification, revokes sessions on role updates, and enforces Graph scopes', async () => {
    mockStore.settings.readOnlyDemoMode = false;

    const primaryAdmin = await issueSession({
      id: 'usr-001',
      displayName: 'Somchai Rattanakul',
      email: 'somchai.r@contoso-th.com',
      role: 'Global Update Administrator',
    });
    const operatorSession = await issueSession({
      id: 'usr-002',
      displayName: 'Nattapong Chaiyawat',
      email: 'nattapong.c@contoso-th.com',
      role: 'Intune Policy Operator',
    });

    // Self-modification blocked
    const selfChange = await request(app)
      .patch('/api/admin/rbac/usr-001')
      .set('Authorization', `Bearer ${primaryAdmin.token}`)
      .send({ role: 'Compliance Auditor', confirmed: true });
    expect(selfChange.status).toBe(403);
    expect(selfChange.body.code).toBe('SEPARATION_OF_DUTIES');

    // Operator without AuditLog.Read.All scope is blocked from audit-integrity
    const opIntegrity = await request(app)
      .get('/api/admin/audit-integrity')
      .set('Authorization', `Bearer ${operatorSession.token}`);
    expect(opIntegrity.status).toBe(403);

    // Session missing WindowsUpdates.ReadWrite.All scope is blocked on Feature Policy mutation even with Operator role
    const scopedOutSession = await issueSession({
      id: 'usr-scoped-op',
      email: 'scoped-op@contoso-th.com',
      role: 'Intune Policy Operator',
      scopes: ['DeviceManagementConfiguration.ReadWrite.All'],
    });
    const missingScopeRes = await request(app)
      .post('/api/policies/feature')
      .set('Authorization', `Bearer ${scopedOutSession.token}`)
      .send({ name: 'Missing Scope Feature Policy', confirmed: true });
    expect(missingScopeRes.status).toBe(403);
    expect(missingScopeRes.body.code).toBe('INSUFFICIENT_SCOPE');

    // Downgrade usr-002 via Global Admin -> immediately revokes usr-002 active sessions
    const downgradeRes = await request(app)
      .patch('/api/admin/rbac/usr-002')
      .set('Authorization', `Bearer ${primaryAdmin.token}`)
      .send({ role: 'Compliance Auditor', confirmed: true });
    expect(downgradeRes.status).toBe(200);
    expect(downgradeRes.body.revokedSessions).toBeGreaterThanOrEqual(1);

    const revokedAttempt = await request(app)
      .get('/api/devices')
      .set('Authorization', `Bearer ${operatorSession.token}`);
    expect(revokedAttempt.status).toBe(401);
  });

  it('syncs Entra ID directory roles via Graph and revokes changed sessions', async () => {
    process.env.ENTRA_OPERATOR_GROUP_ID = 'grp-entra-ops';
    process.env.ENTRA_ADMIN_GROUP_ID = 'grp-entra-admins';

    const existingSession = await issueSession({
      id: 'entra-oid-55',
      displayName: 'Entra Synced Op',
      email: 'entra.op@contoso-th.com',
      role: 'Global Update Administrator',
    });

    vi.spyOn(graphClient, 'isEntraConfigured').mockReturnValue(true);
    vi.spyOn(graphClient, 'fetchAllPages').mockImplementation(async (endpoint: string) => {
      if (endpoint.includes('grp-entra-ops')) {
        return {
          items: [
            {
              id: 'entra-oid-55',
              displayName: 'Entra Synced Op',
              mail: 'entra.op@contoso-th.com',
              department: 'Endpoint Ops',
            },
          ],
          pagesFetched: 1,
        } as never;
      }
      return { items: [], pagesFetched: 1 } as never;
    });

    const firstSync = await syncEntraDirectoryRolesFromGraph();
    expect(firstSync.syncedCount).toBe(1);

    // Next sync changes role from Operator -> Admin and revokes active session
    vi.spyOn(graphClient, 'fetchAllPages').mockImplementation(async (endpoint: string) => {
      if (endpoint.includes('grp-entra-admins')) {
        return {
          items: [
            {
              id: 'entra-oid-55',
              displayName: 'Entra Synced Op',
              mail: 'entra.op@contoso-th.com',
              department: 'Endpoint Ops',
            },
          ],
          pagesFetched: 1,
        } as never;
      }
      return { items: [], pagesFetched: 1 } as never;
    });

    const secondSync = await syncEntraDirectoryRolesFromGraph();
    expect(secondSync.roleUpdates).toBe(1);
    expect(secondSync.revokedSessions).toBeGreaterThanOrEqual(1);

    const revokedAttempt = await request(app)
      .get('/api/devices')
      .set('Authorization', `Bearer ${existingSession.token}`);
    expect(revokedAttempt.status).toBe(401);
  });

  it('verifies SHA-256 audit log hash chain and detects record tampering', async () => {
    const admin = await issueSession({
      id: 'usr-r42-aud-1',
      email: 'aud-chain@contoso-th.com',
      role: 'Global Update Administrator',
    });

    await repository.appendAuditLog({
      id: `aud-chain-${Date.now()}-1`,
      timestamp: new Date().toISOString(),
      actorName: 'Hash Chain Tester',
      actorEmail: 'aud-chain@contoso-th.com',
      actorRole: 'Global Update Administrator',
      action: 'Verify Hash Chain Entry 1',
      targetType: 'System Setting',
      targetName: 'Audit Integrity',
      result: 'Success',
      details: 'First chained audit entry.',
      sourceIp: '127.0.0.1',
      dataSource: 'mock-demo',
    });

    const integrityRes = await request(app)
      .get('/api/admin/audit-integrity')
      .set('Authorization', `Bearer ${admin.token}`);
    expect(integrityRes.status).toBe(200);
    expect(integrityRes.body.integrity.verified).toBe(true);
    expect(integrityRes.body.integrity.chainedEntriesCount).toBeGreaterThanOrEqual(1);

    const logs = await repository.listAuditLogs();
    const newestChained = logs.find((l) => Boolean(l.entryHash));
    expect(newestChained).toBeTruthy();

    const originalDetails = newestChained!.details;
    newestChained!.details = 'TAMPERED DETAILS';
    try {
      const tamperedReport = await repository.verifyAuditLogIntegrity();
      expect(tamperedReport.verified).toBe(false);
      expect(tamperedReport.brokenEntryIds).toContain(newestChained!.id);
    } finally {
      newestChained!.details = originalDetails;
    }

    const restoredReport = await repository.verifyAuditLogIntegrity();
    expect(restoredReport.verified).toBe(true);
  });
});
