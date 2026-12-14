import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApiApp } from '../../server.ts';
import { mockStore } from '../../server/data/mockIntuneStore.ts';
import { ConflictError, repository } from '../../server/db/repository.ts';
import { createSessionForUser, ROLE_SCOPES } from '../../server/middleware/auth.ts';
import {
  _setWebhookTestHooks,
  dispatchOperationalAlert,
  isAllowedWebhookUrl,
  isPrivateOrReservedIpAddress,
  resolveAndValidatePublicWebhookAddresses,
} from '../../server/services/alertDispatcher.ts';
import {
  reconcileStuckChangeRequests,
  withDistributedLockLease,
} from '../../server/services/deploymentRecovery.ts';
import { graphClient } from '../../server/services/graphClient.ts';
import { normalizeGraphDevice, runGraphSync } from '../../server/services/syncWorker.ts';

function configureFakeEntraEnv() {
  process.env.INTUNE_DATA_SOURCE = 'graph';
  process.env.AZURE_TENANT_ID = '11111111-1111-1111-1111-111111111111';
  process.env.AZURE_CLIENT_ID = '22222222-2222-2222-2222-222222222222';
  process.env.AZURE_CLIENT_SECRET = 'dummy-secret-for-unit-test';
}

describe('R5.3.4 Durable Deployment Recovery, Lease Renewal & Network Hardening Suite', () => {
  const envBackup = { ...process.env };
  const snapshotDevices = structuredClone(mockStore.devices);
  const snapshotRings = structuredClone(mockStore.updateRings);
  const snapshotSettings = structuredClone(mockStore.settings);

  beforeEach(() => {
    graphClient._resetForTest();
    _setWebhookTestHooks(null);
    vi.restoreAllMocks();
    process.env.INTUNE_DATA_SOURCE = 'mock';
    delete process.env.DATABASE_URL;
    mockStore.devices = structuredClone(snapshotDevices);
    mockStore.updateRings = structuredClone(snapshotRings);
    mockStore.settings = {
      ...structuredClone(snapshotSettings),
      readOnlyDemoMode: false,
      requireChangeConfirmation: true,
    };
  });

  afterEach(async () => {
    _setWebhookTestHooks(null);
    await repository.setSyncDeltaLink('managedDevices', null);
    mockStore.devices = structuredClone(snapshotDevices);
    mockStore.updateRings = structuredClone(snapshotRings);
    mockStore.settings = structuredClone(snapshotSettings);
    for (const key of Object.keys(process.env)) {
      if (!(key in envBackup)) delete process.env[key];
    }
    Object.assign(process.env, envBackup);
  });

  async function createAdminAndOperator() {
    const admin = await createSessionForUser({
      id: 'usr-r54-admin',
      displayName: 'R54 Peer Admin',
      email: 'peer-admin@contoso.com',
      role: 'Global Update Administrator',
      tenantName: 'Contoso',
      tenantId: 't1',
      authMode: 'entra-id-oauth',
      scopes: ROLE_SCOPES['Global Update Administrator'],
    });
    const operator = await createSessionForUser({
      id: 'usr-r54-op',
      displayName: 'R54 Operator',
      email: 'operator-r54@contoso.com',
      role: 'Intune Policy Operator',
      tenantName: 'Contoso',
      tenantId: 't1',
      authMode: 'entra-id-oauth',
      scopes: ROLE_SCOPES['Intune Policy Operator'],
    });
    return { admin, operator };
  }

  it('recovers split-brain Graph Applied state without re-executing external Graph mutation', async () => {
    configureFakeEntraEnv();
    const { admin, operator } = await createAdminAndOperator();
    const app = createApiApp();

    const ring = mockStore.updateRings[0];
    const createRes = await request(app)
      .post('/api/change-requests')
      .set('Authorization', `Bearer ${operator.token}`)
      .send({
        title: 'Adjust deferral for split-brain test',
        changeType: 'Modify Update Ring',
        targetPolicyId: ring.id,
        targetPolicyName: ring.name,
        deploymentGroup: ring.deploymentGroup,
        payload: { qualityUpdateDeferralDays: 3 },
      });
    expect(createRes.status).toBe(201);
    const crId = createRes.body.changeRequest.id as string;

    const approveRes = await request(app)
      .post(`/api/change-requests/${crId}/approve`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ decision: 'Approved', notes: 'Approved for Graph deploy test' });
    expect(approveRes.status).toBe(200);

    let graphPatchCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('login.microsoftonline.com')) {
          return new Response(JSON.stringify({ access_token: 'tok-split', expires_in: 3600 }), { status: 200 });
        }
        if (init?.method === 'PATCH') {
          graphPatchCalls += 1;
          return new Response(null, { status: 204 });
        }
        return new Response(JSON.stringify({ id: ring.id, qualityUpdatesDeferralPeriodInDays: 3 }), { status: 200 });
      })
    );

    // Simulate PostgreSQL failing right after Graph PATCH succeeds
    const realWithAudit = repository.withAuditTransaction.bind(repository);
    const txSpy = vi
      .spyOn(repository, 'withAuditTransaction')
      .mockRejectedValueOnce(new Error('Simulated PostgreSQL connection reset after Graph success'));

    const deployRes = await request(app)
      .post(`/api/change-requests/${crId}/deploy`)
      .set('Authorization', `Bearer ${operator.token}`)
      .set('Idempotency-Key', `deploy-split-${crId}-attempt1`)
      .send({ confirmed: true });

    expect(deployRes.status).toBe(503);
    expect(deployRes.body.code).toBe('DEPLOYMENT_DB_COMMIT_FAILED_RECOVERY_REQUIRED');
    expect(deployRes.body.changeRequest.status).toBe('Graph Applied');
    expect(graphPatchCalls).toBe(1);

    txSpy.mockImplementation(realWithAudit);

    // Reconcile or retry deploy completes local state WITHOUT sending another PATCH to Graph
    const reconcileRes = await request(app)
      .post(`/api/change-requests/${crId}/reconcile`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({});

    expect(reconcileRes.status).toBe(200);
    expect(reconcileRes.body.reconciled).toBe(true);
    expect(reconcileRes.body.outcome).toBe('completed-deploy');
    expect(reconcileRes.body.changeRequest.status).toBe('Deployed');
    expect(graphPatchCalls).toBe(1);
  });

  it('allows retry after Deployment Failed and prevents duplicate writes on stuck Deploying reconciliation', async () => {
    configureFakeEntraEnv();
    const { admin, operator } = await createAdminAndOperator();
    const app = createApiApp();
    const ring = mockStore.updateRings[0];

    const createRes = await request(app)
      .post('/api/change-requests')
      .set('Authorization', `Bearer ${operator.token}`)
      .send({
        title: 'Retryable Graph outage test',
        changeType: 'Modify Update Ring',
        targetPolicyId: ring.id,
        targetPolicyName: ring.name,
        deploymentGroup: ring.deploymentGroup,
        payload: { qualityUpdateDeferralDays: 2 },
      });
    const crId = createRes.body.changeRequest.id as string;

    await request(app)
      .post(`/api/change-requests/${crId}/approve`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ decision: 'Approved' });

    // Graph fails with HTTP 400 (bad request / upstream validation) -> CR transitions to 'Deployment Failed'
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('login.microsoftonline.com')) {
          return new Response(JSON.stringify({ access_token: 'tok-fail', expires_in: 3600 }), { status: 200 });
        }
        if (init?.method === 'PATCH') {
          return new Response(JSON.stringify({ error: { code: 'BadRequest', message: 'Temporary constraint' } }), {
            status: 400,
          });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      })
    );

    const failDeploy = await request(app)
      .post(`/api/change-requests/${crId}/deploy`)
      .set('Authorization', `Bearer ${operator.token}`)
      .set('Idempotency-Key', `deploy-fail-${crId}`)
      .send({ confirmed: true });

    expect(failDeploy.status).toBe(400);
    expect(failDeploy.body.code).toBe('GRAPH_DEPLOY_FAILED');
    expect(failDeploy.body.changeRequest.status).toBe('Deployment Failed');

    // Now test worker crash mid-flight while CR was left in 'Deploying'
    const storedCr = await repository.getChangeRequest(crId);
    expect(storedCr).toBeTruthy();
    await repository.updateChangeRequest({ ...storedCr!, status: 'Deploying' });

    // 1) Read-only probe shows Graph already has qualityUpdateDeferralDays: 2 -> reconciles to Deployed without PATCH
    let mutatingCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('login.microsoftonline.com')) {
          return new Response(JSON.stringify({ access_token: 'tok-rec', expires_in: 3600 }), { status: 200 });
        }
        if (init?.method && init.method !== 'GET') {
          mutatingCalls += 1;
        }
        return new Response(JSON.stringify({ id: ring.id, qualityUpdatesDeferralPeriodInDays: 2 }), { status: 200 });
      })
    );

    const summary = await reconcileStuckChangeRequests();
    expect(summary.reconciled).toBeGreaterThanOrEqual(1);
    expect(mutatingCalls).toBe(0);
    const reconciledCr = await repository.getChangeRequest(crId);
    expect(reconciledCr?.status).toBe('Deployed');
  });

  it('renews distributed lock leases beyond initial interval and rejects stale status transitions atomically', async () => {
    const acquireSpy = vi.spyOn(repository, 'acquireDistributedLock');
    const releaseSpy = vi.spyOn(repository, 'releaseDistributedLock');

    const leaseResult = await withDistributedLockLease(
      'cr-mutation:cr-lease-test',
      async () => {
        await new Promise((r) => setTimeout(r, 65));
        return 'ok';
      },
      { ttlSeconds: 2, renewIntervalMs: 15, lockOwner: 'owner-lease-1' }
    );

    expect(leaseResult.acquired).toBe(true);
    expect(acquireSpy.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(releaseSpy).toHaveBeenCalledWith('cr-mutation:cr-lease-test', 'owner-lease-1');

    // Atomic conditional update rejects unexpected current status with ConflictError
    const existingCrs = await repository.listChangeRequests();
    expect(existingCrs.length).toBeGreaterThan(0);
    const firstCr = existingCrs[0];
    await expect(
      repository.updateChangeRequest(
        { ...firstCr, status: 'Deployed' },
        undefined,
        null,
        { expectedStatuses: ['Rejected'] }
      )
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it('validates webhook DNS records against private/reserved IPs, pins resolved IPs, and blocks redirects', async () => {
    expect(isPrivateOrReservedIpAddress('127.0.0.1')).toBe(true);
    expect(isPrivateOrReservedIpAddress('169.254.169.254')).toBe(true);
    expect(isPrivateOrReservedIpAddress('10.20.30.40')).toBe(true);
    expect(isPrivateOrReservedIpAddress('172.20.0.5')).toBe(true);
    expect(isPrivateOrReservedIpAddress('192.168.1.10')).toBe(true);
    expect(isPrivateOrReservedIpAddress('100.64.10.5')).toBe(true);
    expect(isPrivateOrReservedIpAddress('::1')).toBe(true);
    expect(isPrivateOrReservedIpAddress('::ffff:127.0.0.1')).toBe(true);
    expect(isPrivateOrReservedIpAddress('fe80::1')).toBe(true);
    expect(isPrivateOrReservedIpAddress('fd12:3456:789a::1')).toBe(true);
    expect(isPrivateOrReservedIpAddress('20.42.65.92')).toBe(false);
    expect(isPrivateOrReservedIpAddress('2606:4700:4700::1111')).toBe(false);

    expect(isAllowedWebhookUrl('https://siem.contoso-public.com/hook')).toBe(true);
    expect(isAllowedWebhookUrl('https://user:pass@siem.contoso-public.com/hook')).toBe(false);
    expect(isAllowedWebhookUrl('https://siem.internal/hook')).toBe(false);

    // Mixed public + loopback DNS response must be blocked before transport connects
    await expect(
      resolveAndValidatePublicWebhookAddresses('rebind.attacker.example', async () => [
        { address: '20.42.65.92', family: 4 },
        { address: '127.0.0.1', family: 4 },
      ])
    ).rejects.toThrow(/blocked non-public/i);

    process.env.ALERT_WEBHOOK_URL = 'https://alerts.contoso-siem.com/webhook';
    let transportCalled = false;
    _setWebhookTestHooks({
      lookup: async () => [{ address: '169.254.169.254', family: 4 }],
      transport: async () => {
        transportCalled = true;
        return { statusCode: 200 };
      },
    });

    const dnsBlocked = await dispatchOperationalAlert({
      alertId: 'al-dns-block',
      severity: 'Warning',
      category: 'Test',
      title: 'DNS block check',
      message: 'Should block private IP DNS resolution',
    });
    expect(dnsBlocked).toEqual({ delivered: false, status: 'Blocked (DNS)' });
    expect(transportCalled).toBe(false);

    // Redirect 302 response must be blocked without following redirect target
    let capturedPinnedIp: string | undefined;
    _setWebhookTestHooks({
      lookup: async () => [{ address: '52.168.117.169', family: 4 }],
      transport: async (opts) => {
        capturedPinnedIp = opts.pinnedAddresses[0]?.address;
        return { statusCode: 302 };
      },
    });

    const redirectBlocked = await dispatchOperationalAlert({
      alertId: 'al-redirect-block',
      severity: 'Warning',
      category: 'Test',
      title: 'Redirect check',
      message: 'Should block HTTP 302 redirects',
    });
    expect(capturedPinnedIp).toBe('52.168.117.169');
    expect(redirectBlocked).toEqual({ delivered: false, status: 'Blocked (Redirect)' });
  });

  it('rejects untrusted @odata.nextLink URLs, preserves existing devices on truncated sync, and decouples compliance from update status', async () => {
    configureFakeEntraEnv();

    // 1) @odata.nextLink pointing off Graph domain throws INVALID_NEXT_LINK
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.includes('login.microsoftonline.com')) {
          return new Response(JSON.stringify({ access_token: 'tok-next', expires_in: 3600 }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            value: [{ id: 'd1' }],
            '@odata.nextLink': 'https://evil-collector.example.com/steal-token',
          }),
          { status: 200 }
        );
      })
    );

    await expect(graphClient.fetchAllPages('/deviceManagement/managedDevices')).rejects.toMatchObject({
      graphCode: 'INVALID_NEXT_LINK',
      status: 502,
    });

    // 2) Truncated non-delta snapshot must NOT wipe previously cached devices
    const cachedDev = normalizeGraphDevice(
      {
        id: 'cached-dev-keep',
        deviceName: 'KEEP-EXISTING-PC',
        osVersion: '10.0.19045.5487',
        complianceState: 'compliant',
        windowsUpdateState: 'upToDate',
        lastSyncDateTime: new Date().toISOString(),
        hardwareInformation: {
          tpmSpecificationVersion: '2.0',
          secureBootEnabled: true,
          processorArchitecture: 'x64',
          physicalMemoryInBytes: 16 * 1024 ** 3,
          freeStorageSpaceInBytes: 120 * 1024 ** 3,
        },
      },
      90
    );
    expect(cachedDev.windows11Eligible).toBe(true);
    expect(cachedDev.hardwareReadiness.status).toBe('Eligible');
    expect(cachedDev.updateStatus).toBe('Up to date');
    expect(cachedDev.complianceStatus).toBe('Compliant');

    await repository.applySyncedGraphSnapshot({
      devices: [cachedDev],
      isDelta: false,
      isTruncated: false,
      updateRings: mockStore.updateRings,
    });
    await repository.applySyncedGraphSnapshot({
      devices: [
        normalizeGraphDevice(
          {
            id: 'partial-new-dev',
            deviceName: 'PARTIAL-NEW-PC',
            osVersion: '10.0.26100.3476',
            complianceState: 'noncompliant',
            windowsUpdateState: 'upToDate',
            lastSyncDateTime: new Date().toISOString(),
          },
          90
        ),
      ],
      isDelta: false,
      isTruncated: true,
      updateRings: mockStore.updateRings,
    });

    const devicesAfterTruncated = await repository.listDevices();
    expect(devicesAfterTruncated.map((d) => d.id).sort()).toEqual(['cached-dev-keep', 'partial-new-dev']);
    const partialNew = devicesAfterTruncated.find((d) => d.id === 'partial-new-dev')!;
    expect(partialNew.complianceStatus).toBe('Non-compliant');
    expect(partialNew.updateStatus).toBe('Up to date');
    expect(partialNew.hardwareReadiness.status).toBe('Already Windows 11');

    // 3) Live truncated delta sync returns 'Partial' and does NOT save partial deltaLink
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.includes('login.microsoftonline.com')) {
          return new Response(JSON.stringify({ access_token: 'tok-part', expires_in: 3600 }), { status: 200 });
        }
        if (url.includes('/organization')) {
          return new Response(JSON.stringify({ value: [{ id: 'org-1' }] }), { status: 200 });
        }
        if (url.includes('/deviceManagement/managedDevices/delta')) {
          return new Response(
            JSON.stringify({
              value: [
                {
                  id: 'trunc-dev-1',
                  deviceName: 'TRUNC-PC-01',
                  osVersion: '10.0.26100.3476',
                  complianceState: 'compliant',
                  lastSyncDateTime: new Date().toISOString(),
                },
              ],
              '@odata.nextLink': 'https://graph.microsoft.com/v1.0/deviceManagement/managedDevices/delta?$skiptoken=2',
              '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/deviceManagement/managedDevices/delta?$deltatoken=partial',
            }),
            { status: 200 }
          );
        }
        if (url.includes('/deviceManagement/deviceConfigurations')) {
          const pages = Array.from({ length: 26 }, (_, i) => ({ id: `r-${i}` }));
          return new Response(
            JSON.stringify({
              value: pages.slice(0, 1),
              '@odata.nextLink': 'https://graph.microsoft.com/v1.0/deviceManagement/deviceConfigurations?$skiptoken=cap',
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ value: [] }), { status: 200 });
      })
    );

    const partialJob = await runGraphSync('Manual');
    expect(partialJob.status).toBe('Partial');
    expect(partialJob.truncated).toBe(true);
    expect(partialJob.deltaTokenSaved).toBe(false);
    expect(await repository.getSyncDeltaLink('managedDevices')).toBeNull();
  });
});
