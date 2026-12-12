import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApiApp } from '../../server.ts';
import { detectConflictsOnPolicies } from '../../server/data/mockIntuneStore.ts';
import { repository } from '../../server/db/repository.ts';
import { createSessionForUser, ROLE_SCOPES } from '../../server/middleware/auth.ts';
import { graphClient } from '../../server/services/graphClient.ts';
import { executePolicyChangeOnGraph } from '../../server/services/graphDeployer.ts';
import { normalizeGraphDevice, runGraphSync } from '../../server/services/syncWorker.ts';
import type {
  DeploymentGroup,
  FeatureUpdatePolicy,
  PolicyChangeRequest,
  UpdateRingPolicy,
} from '../../server/types.ts';

function configureFakeEntraEnv() {
  process.env.INTUNE_DATA_SOURCE = 'graph';
  process.env.AZURE_TENANT_ID = '11111111-1111-1111-1111-111111111111';
  process.env.AZURE_CLIENT_ID = '22222222-2222-2222-2222-222222222222';
  process.env.AZURE_CLIENT_SECRET = 'dummy-secret-for-unit-test';
}

describe('R1 Graph Correctness Suite (R1.1 – R1.7)', () => {
  const envBackup = { ...process.env };

  beforeEach(() => {
    graphClient._resetForTest();
    vi.restoreAllMocks();
  });

  afterEach(async () => {
    await repository.setSyncDeltaLink('managedDevices', null);
    await repository.releaseDistributedLock('microsoft-graph-sync', 'node-a').catch(() => undefined);
    await repository.releaseDistributedLock('microsoft-graph-sync', 'node-b').catch(() => undefined);
    await repository.releaseDistributedLock('microsoft-graph-sync', 'api-lock-holder').catch(() => undefined);
    for (const key of Object.keys(process.env)) {
      if (!(key in envBackup)) delete process.env[key];
    }
    Object.assign(process.env, envBackup);
  });

  it('R1.1: resolves real Entra group assignments & transitive members during Graph sync', async () => {
    configureFakeEntraEnv();
    const entraGroupGuid = '77777777-8888-9999-aaaa-bbbbbbbbbbbb';

    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('login.microsoftonline.com')) {
        return new Response(JSON.stringify({ access_token: 'tok-r11', expires_in: 3600 }), { status: 200 });
      }
      if (url.includes('/organization')) {
        return new Response(JSON.stringify({ value: [{ id: 'org-1' }] }), { status: 200 });
      }
      if (url.includes('/deviceManagement/managedDevices/delta')) {
        return new Response(
          JSON.stringify({
            value: [
              {
                id: 'intune-dev-1',
                azureADDeviceId: 'aad-dev-guid-1',
                deviceName: 'FIN-PC-01',
                osVersion: '10.0.26100.3476',
                complianceState: 'compliant',
              },
            ],
            '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/deviceManagement/managedDevices/delta?$deltatoken=d1',
          }),
          { status: 200 }
        );
      }
      if (url.includes('/deviceManagement/deviceConfigurations/ring-live-1/assignments')) {
        return new Response(
          JSON.stringify({
            value: [
              {
                id: 'asg-1',
                target: {
                  '@odata.type': '#microsoft.graph.groupAssignmentTarget',
                  groupId: entraGroupGuid,
                },
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (url.includes('/deviceManagement/deviceConfigurations')) {
        return new Response(
          JSON.stringify({
            value: [{ id: 'ring-live-1', displayName: 'Finance Pilot Ring', qualityUpdatesDeferralPeriodInDays: 3 }],
          }),
          { status: 200 }
        );
      }
      if (url.includes(`/groups/${entraGroupGuid}/transitiveMembers`)) {
        return new Response(
          JSON.stringify({
            value: [{ id: 'dir-obj-1', deviceId: 'aad-dev-guid-1', displayName: 'FIN-PC-01' }],
          }),
          { status: 200 }
        );
      }
      if (url.includes(`/groups/${entraGroupGuid}`)) {
        return new Response(
          JSON.stringify({
            id: entraGroupGuid,
            displayName: 'SG-Intune-Pilot-Finance',
            description: 'Finance Pilot Devices',
            mail: 'endpoint-team@contoso.com',
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ value: [] }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const job = await runGraphSync('Initial Full');
    expect(job.status).toBe('Succeeded');

    const devices = await repository.listDevices();
    expect(devices).toHaveLength(1);
    expect(devices[0].ringName).toBe('Finance Pilot Ring');
    expect(devices[0].deploymentGroup).toBe('Pilot');

    const groups = await repository.listDeploymentGroups();
    const matched = groups.find((g) => g.entraGroupId === entraGroupGuid);
    expect(matched).toBeDefined();
    expect(matched?.name).toBe('SG-Intune-Pilot-Finance');
    expect(matched?.deviceCount).toBe(1);
  });

  it('R1.2: detects API plane conflicts strictly by Entra Group ID rather than tier name', () => {
    const baseGroups: DeploymentGroup[] = [
      {
        id: 'grp-prod-eu',
        entraGroupId: 'entra-prod-eu-111',
        name: 'SG-Prod-Europe',
        tier: 'Production',
        description: 'Europe Prod',
        ringId: 'ring-eu',
        ringName: 'EU Prod Ring',
        deviceCount: 10,
        upToDateCount: 10,
        pendingCount: 0,
        failedCount: 0,
        compliancePercent: 100,
        maintenanceWindow: 'Sun',
        ownerEmail: 'ops@contoso.com',
      },
      {
        id: 'grp-prod-us',
        entraGroupId: 'entra-prod-us-222',
        name: 'SG-Prod-US',
        tier: 'Production',
        description: 'US Prod',
        ringId: 'ring-us',
        ringName: 'US Prod Ring',
        deviceCount: 10,
        upToDateCount: 10,
        pendingCount: 0,
        failedCount: 0,
        compliancePercent: 100,
        maintenanceWindow: 'Sun',
        ownerEmail: 'ops@contoso.com',
      },
    ];

    const ringEu: UpdateRingPolicy = {
      id: 'ring-eu',
      name: 'EU Prod Ring',
      description: 'EU',
      apiPlane: 'Intune WUfB Ring API',
      deploymentGroup: 'Production',
      assignedGroupId: 'entra-prod-eu-111',
      qualityUpdateDeferralDays: 5,
      featureUpdateDeferralDays: 30,
      deadlineForQualityUpdatesDays: 5,
      deadlineForFeatureUpdatesDays: 14,
      gracePeriodDays: 2,
      autoRestartBehavior: 'Auto install and restart at maintenance time',
      activeHoursStart: '08:00',
      activeHoursEnd: '18:00',
      allowWindows11Upgrade: true,
      status: 'Active',
      assignedDevices: 10,
      complianceRate: 100,
      lastModified: new Date().toISOString(),
      modifiedBy: 'admin@contoso.com',
    };

    const featureUsOnly: FeatureUpdatePolicy = {
      id: 'feat-us',
      name: 'US 24H2 Feature Policy',
      description: 'US Only',
      apiPlane: 'WUfB Deployment Service (Graph)',
      targetVersion: 'Windows 11, version 24H2',
      rolloutMode: 'Gradual Rollout',
      offerStartDate: '2026-12-15',
      assignedGroupId: 'entra-prod-us-222',
      deploymentGroup: 'Production',
      status: 'Active',
      succeededCount: 0,
      inProgressCount: 10,
      failedCount: 0,
      lastModified: new Date().toISOString(),
    };

    // Different Entra Group IDs sharing "Production" tier label MUST NOT false-conflict
    expect(detectConflictsOnPolicies([ringEu], [featureUsOnly], baseGroups, true)).toHaveLength(0);

    // Same Entra Group ID (even with different tier labels) MUST trigger conflict
    const featureMatchingEu: FeatureUpdatePolicy = {
      ...featureUsOnly,
      id: 'feat-eu-match',
      deploymentGroup: 'Pilot',
      assignedGroupId: 'entra-prod-eu-111',
    };
    const conflicts = detectConflictsOnPolicies([ringEu], [featureMatchingEu], baseGroups, true);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].entraGroupId).toBe('entra-prod-eu-111');
  });

  it('R1.3: executes incremental delta sync using @odata.deltaLink, handles @removed, and resets on HTTP 410', async () => {
    configureFakeEntraEnv();
    let stage: 'initial' | 'delta' | 'expired' = 'initial';

    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('login.microsoftonline.com')) {
        return new Response(JSON.stringify({ access_token: 'tok-delta', expires_in: 3600 }), { status: 200 });
      }
      if (url.includes('/organization')) {
        return new Response(JSON.stringify({ value: [{ id: 'org-1' }] }), { status: 200 });
      }
      if (url.includes('/deviceManagement/managedDevices/delta')) {
        if (stage === 'initial') {
          return new Response(
            JSON.stringify({
              value: [
                { id: 'd-keep', deviceName: 'KEEP-PC', osVersion: '10.0.26100.3476', complianceState: 'compliant' },
                { id: 'd-drop', deviceName: 'DROP-PC', osVersion: '10.0.26100.3476', complianceState: 'compliant' },
              ],
              '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/deviceManagement/managedDevices/delta?$deltatoken=step1',
            }),
            { status: 200 }
          );
        }
        if (stage === 'delta') {
          expect(url).toContain('$deltatoken=step1');
          return new Response(
            JSON.stringify({
              value: [
                { id: 'd-drop', '@removed': { reason: 'deleted' } },
                { id: 'd-new', deviceName: 'NEW-PC', osVersion: '10.0.26100.3476', complianceState: 'compliant' },
              ],
              '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/deviceManagement/managedDevices/delta?$deltatoken=step2',
            }),
            { status: 200 }
          );
        }
        if (stage === 'expired') {
          if (url.includes('$deltatoken=step2')) {
            return new Response(JSON.stringify({ error: { code: 'SyncStateNotFound', message: 'Expired' } }), {
              status: 410,
            });
          }
          return new Response(
            JSON.stringify({
              value: [
                { id: 'd-fresh', deviceName: 'FRESH-PC', osVersion: '10.0.26100.3476', complianceState: 'compliant' },
              ],
              '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/deviceManagement/managedDevices/delta?$deltatoken=step3',
            }),
            { status: 200 }
          );
        }
      }
      return new Response(JSON.stringify({ value: [] }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    // Step 1: Initial full sync saves deltaLink and 2 devices
    const j1 = await runGraphSync('Initial Full');
    expect(j1.status).toBe('Succeeded');
    expect((await repository.listDevices()).map((d) => d.id).sort()).toEqual(['d-drop', 'd-keep']);

    // Step 2: Delta sync preserves d-keep, removes d-drop (@removed), adds d-new
    stage = 'delta';
    const j2 = await runGraphSync('Delta Incremental');
    expect(j2.status).toBe('Succeeded');
    expect(j2.removedCount).toBe(1);
    expect((await repository.listDevices()).map((d) => d.id).sort()).toEqual(['d-keep', 'd-new']);

    // Step 3: 410 Gone clears stale token and falls back cleanly to full resync
    stage = 'expired';
    const j3 = await runGraphSync('Delta Incremental');
    expect(j3.status).toBe('Succeeded');
    expect((await repository.listDevices()).map((d) => d.id)).toEqual(['d-fresh']);
  });

  it('R1.4: eliminates placeholder defaults in normalized Graph devices and dashboard trends', async () => {
    const dev = normalizeGraphDevice(
      {
        id: 'raw-1',
        deviceName: 'NO-UPN-PC',
        osVersion: '10.0.19045.4000',
        complianceState: 'unknown',
      },
      90
    );
    expect(dev.userPrincipalName).toBe('');
    expect(dev.department).toBe('Unassigned');
    expect(dev.windowsVersion).toBe('22H2');
    expect(dev.targetVersion).toBe('22H2');
    expect(dev.ringName).toBe('Unassigned');
    expect(dev.department).not.toContain('Synced from Entra ID');
    expect(dev.userPrincipalName).not.toContain('unassigned@tenant');

    // In graph mode with zero synced devices, dashboard deploymentTrends must not emit hardcoded Oct/Nov/Dec fake weeks
    configureFakeEntraEnv();
    const app = createApiApp();
    const adminSession = await createSessionForUser({
      id: 'usr-r14-admin',
      displayName: 'R14 Admin',
      email: 'r14@contoso.com',
      role: 'Global Update Administrator',
      tenantName: 'Test',
      tenantId: 't1',
      authMode: 'entra-id-oauth',
      scopes: ROLE_SCOPES['Global Update Administrator'],
    });
    const overviewRes = await request(app)
      .get('/api/dashboard/overview')
      .set('Authorization', `Bearer ${adminSession.token}`);
    expect(overviewRes.status).toBe(200);
    const trends = overviewRes.body.deploymentTrends as Array<{ week: string; compliant: number }>;
    expect(Array.isArray(trends)).toBe(true);
    expect(trends.length).toBeGreaterThan(0);
    const placeholderWeeks = new Set(['Oct 22', 'Oct 29', 'Nov 05', 'Nov 12', 'Nov 19', 'Nov 26', 'Dec 03']);
    for (const point of trends) {
      expect(placeholderWeeks.has(point.week)).toBe(false);
    }
  });

  it('R1.5: verifies Graph ring writes via read-back and rejects silent mismatches', async () => {
    configureFakeEntraEnv();
    const ring: UpdateRingPolicy = {
      id: 'ring-verify-1',
      name: 'Verify Ring',
      description: 'Test',
      apiPlane: 'Intune WUfB Ring API',
      deploymentGroup: 'Production',
      assignedGroupId: 'grp-v1',
      qualityUpdateDeferralDays: 5,
      featureUpdateDeferralDays: 0,
      deadlineForQualityUpdatesDays: 5,
      deadlineForFeatureUpdatesDays: 14,
      gracePeriodDays: 2,
      autoRestartBehavior: 'Auto install and restart at maintenance time',
      activeHoursStart: '08:00',
      activeHoursEnd: '18:00',
      allowWindows11Upgrade: true,
      status: 'Active',
      assignedDevices: 5,
      complianceRate: 100,
      lastModified: new Date().toISOString(),
      modifiedBy: 'admin@contoso.com',
    };
    const cr: PolicyChangeRequest = {
      id: 'cr-verify-1',
      title: 'Update deferral to 2 days',
      changeType: 'Modify Update Ring',
      targetPolicyId: ring.id,
      targetPolicyName: ring.name,
      payload: { qualityUpdateDeferralDays: 2 },
      impact: {
        targetGroup: 'Production',
        affectedDevicesCount: 5,
        apiPlane: 'Intune WUfB Ring API',
        conflictDetected: false,
      },
      status: 'Approved',
      requestedByEmail: 'op@contoso.com',
      requestedByName: 'Operator',
      requestedAt: new Date().toISOString(),
    };

    const mismatchFetch = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('login.microsoftonline.com')) {
        return new Response(JSON.stringify({ access_token: 'tok-v', expires_in: 3600 }), { status: 200 });
      }
      if (init?.method === 'PATCH') {
        return new Response(null, { status: 204 });
      }
      // Read-back returns stale deferral (9 instead of 2) -> must trigger GRAPH_VERIFICATION_FAILED
      return new Response(
        JSON.stringify({
          id: ring.id,
          qualityUpdatesDeferralPeriodInDays: 9,
        }),
        { status: 200 }
      );
    });
    vi.stubGlobal('fetch', mismatchFetch);

    await expect(executePolicyChangeOnGraph(cr, 'admin@contoso.com', ring, false)).rejects.toMatchObject({
      status: 502,
      graphCode: 'GRAPH_VERIFICATION_FAILED',
    });
  });

  it('R1.6: enforces distributed sync lease lock across workers and HTTP /api/sync/trigger', async () => {
    const first = await repository.acquireDistributedLock('microsoft-graph-sync', 'node-a', 120);
    expect(first).toBe(true);
    expect(await repository.isDistributedLockActive('microsoft-graph-sync')).toBe(true);

    const second = await repository.acquireDistributedLock('microsoft-graph-sync', 'node-b', 120);
    expect(second).toBe(false);

    // HTTP trigger while lock held must return 409 SYNC_IN_PROGRESS
    const app = createApiApp();
    const adminSession = await createSessionForUser({
      id: 'usr-lock-admin',
      displayName: 'Lock Admin',
      email: 'lock@contoso.com',
      role: 'Global Update Administrator',
      tenantName: 'Test',
      tenantId: 't1',
      authMode: 'entra-id-oauth',
      scopes: ROLE_SCOPES['Global Update Administrator'],
    });
    const conflictRes = await request(app)
      .post('/api/sync/trigger')
      .set('Authorization', `Bearer ${adminSession.token}`)
      .send({});
    expect(conflictRes.status).toBe(409);
    expect(conflictRes.body.code).toBe('SYNC_IN_PROGRESS');

    await repository.releaseDistributedLock('microsoft-graph-sync', 'node-a');
    expect(await repository.isDistributedLockActive('microsoft-graph-sync')).toBe(false);
    expect(await repository.acquireDistributedLock('microsoft-graph-sync', 'node-b', 120)).toBe(true);
  });

  it('R1.7: gates Driver Update mutations & approvals with HTTP 501 in live Graph mode', async () => {
    configureFakeEntraEnv();
    const app = createApiApp();
    const adminSession = await createSessionForUser({
      id: 'usr-drv-admin',
      displayName: 'Driver Admin',
      email: 'drv@contoso.com',
      role: 'Global Update Administrator',
      tenantName: 'Test',
      tenantId: 't1',
      authMode: 'entra-id-oauth',
      scopes: ROLE_SCOPES['Global Update Administrator'],
    });

    const patchDriverRes = await request(app)
      .patch('/api/policies/driver/drv-pilot')
      .set('Authorization', `Bearer ${adminSession.token}`)
      .send({ approvePendingDrivers: true, confirmed: true });
    expect(patchDriverRes.status).toBe(501);
    expect(patchDriverRes.body.code).toBe('DRIVER_UPDATES_DISABLED');

    const crDriverRes = await request(app)
      .post('/api/change-requests')
      .set('Authorization', `Bearer ${adminSession.token}`)
      .send({
        title: 'Approve Driver Batch Live',
        changeType: 'Approve Driver Batch',
        targetPolicyId: 'drv-pilot',
        targetPolicyName: 'Pilot Driver Profile',
        deploymentGroup: 'Pilot',
        payload: { approvePendingDrivers: true },
      });
    expect(crDriverRes.status).toBe(501);
    expect(crDriverRes.body.code).toBe('DRIVER_UPDATES_DISABLED');
  });
});
