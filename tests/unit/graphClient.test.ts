import { beforeEach, describe, expect, it, vi } from 'vitest';
import { detectPolicyConflicts, mockStore } from '../../server/data/mockIntuneStore.ts';
import { repository } from '../../server/db/repository.ts';
import { createEntraAuthorizeUrl, mapEntraClaimsToRole } from '../../server/services/entraAuth.ts';
import { getGraphIntegrationStatus } from '../../server/services/graphAdapter.ts';
import { graphClient, isAllowedMicrosoftGraphUrl } from '../../server/services/graphClient.ts';
import { normalizeGraphDevice, normalizeGraphRing, runGraphSync } from '../../server/services/syncWorker.ts';

describe('Microsoft Graph Client, Sync Worker & Entra OIDC Controls', () => {
  beforeEach(() => {
    graphClient._resetForTest();
    vi.restoreAllMocks();
  });

  it('rejects non-Microsoft Graph URLs to prevent SSRF', () => {
    expect(isAllowedMicrosoftGraphUrl('https://graph.microsoft.com/v1.0/deviceManagement/managedDevices')).toBe(true);
    expect(isAllowedMicrosoftGraphUrl('https://graph.microsoft.us/v1.0/organization')).toBe(true);
    expect(isAllowedMicrosoftGraphUrl('http://169.254.169.254/latest/meta-data/')).toBe(false);
    expect(isAllowedMicrosoftGraphUrl('https://evil.example.com/graph')).toBe(false);
  });

  it('never reports live Graph mode without verified connectivity probe', () => {
    process.env.INTUNE_DATA_SOURCE = 'graph';
    process.env.AZURE_TENANT_ID = '11111111-1111-1111-1111-111111111111';
    process.env.AZURE_CLIENT_ID = '22222222-2222-2222-2222-222222222222';
    process.env.AZURE_CLIENT_SECRET = 'dummy-secret-for-unit-test';

    const status = getGraphIntegrationStatus();
    expect(status.entraConfigured).toBe(true);
    expect(status.connectionHealth.connected).toBe(false);
    expect(status.activeMode).toBe('graph-disconnected');

    delete process.env.INTUNE_DATA_SOURCE;
    delete process.env.AZURE_TENANT_ID;
    delete process.env.AZURE_CLIENT_ID;
    delete process.env.AZURE_CLIENT_SECRET;
  });

  it('maps Entra ID token role claims accurately with least-privilege fallback', () => {
    expect(mapEntraClaimsToRole(['GlobalUpdateAdmin'], [])).toBe('Global Update Administrator');
    expect(mapEntraClaimsToRole(['IntunePolicyOperator'], [])).toBe('Intune Policy Operator');
    expect(mapEntraClaimsToRole([], [])).toBe('Compliance Auditor');
  });

  it('persists OIDC PKCE state and enforces single-use consumption', async () => {
    process.env.AZURE_TENANT_ID = '11111111-1111-1111-1111-111111111111';
    process.env.AZURE_CLIENT_ID = '22222222-2222-2222-2222-222222222222';

    const urlStr = await createEntraAuthorizeUrl();
    const url = new URL(urlStr);
    const state = url.searchParams.get('state') || '';
    const codeChallenge = url.searchParams.get('code_challenge') || '';

    expect(state.length).toBeGreaterThan(10);
    expect(codeChallenge.length).toBeGreaterThan(10);
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');

    const firstConsume = await repository.consumeOidcState(state);
    expect(firstConsume).not.toBeNull();
    expect(firstConsume?.codeVerifier).toBeTruthy();

    // Replay of state must fail (single-use)
    const secondConsume = await repository.consumeOidcState(state);
    expect(secondConsume).toBeNull();

    delete process.env.AZURE_TENANT_ID;
    delete process.env.AZURE_CLIENT_ID;
  });

  it('detects API plane overlaps between non-zero Ring Feature Deferrals and WUfB DS Feature Policies', () => {
    const conflicts = detectPolicyConflicts();
    expect(conflicts.length).toBeGreaterThan(0);
    expect(conflicts[0].conflictingPolicies.length).toBeGreaterThan(1);
  });

  it('handles @odata.nextLink pagination across multiple pages', async () => {
    process.env.AZURE_TENANT_ID = '11111111-1111-1111-1111-111111111111';
    process.env.AZURE_CLIENT_ID = '22222222-2222-2222-2222-222222222222';
    process.env.AZURE_CLIENT_SECRET = 'dummy-secret-for-unit-test';

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ access_token: 'tok-1', expires_in: 3600 }), { status: 200 })
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            value: [{ id: 'd1' }],
            '@odata.nextLink': 'https://graph.microsoft.com/v1.0/deviceManagement/managedDevices?$skiptoken=abc',
          }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ value: [{ id: 'd2' }] }), { status: 200 })
      );

    vi.stubGlobal('fetch', fetchMock);
    const result = await graphClient.fetchAllPages<{ id: string }>('/deviceManagement/managedDevices');

    expect(result.pagesFetched).toBe(2);
    expect(result.items).toEqual([{ id: 'd1' }, { id: 'd2' }]);

    delete process.env.AZURE_TENANT_ID;
    delete process.env.AZURE_CLIENT_ID;
    delete process.env.AZURE_CLIENT_SECRET;
  });

  it('normalizes Graph Windows device and WUfB Update Ring payloads and syncs deduplicated records', async () => {
    const mappedWithoutUpdateTelemetry = normalizeGraphDevice(
      {
        id: 'graph-dev-01',
        deviceName: 'CORP-SYNC-01',
        userDisplayName: 'Alice',
        userPrincipalName: 'alice@contoso.com',
        osVersion: '10.0.26100.3476',
        complianceState: 'compliant',
        lastSyncDateTime: new Date().toISOString(),
        isEncrypted: true,
      },
      90
    );
    expect(mappedWithoutUpdateTelemetry.windowsVersion).toBe('24H2');
    expect(mappedWithoutUpdateTelemetry.complianceStatus).toBe('Compliant');
    expect(mappedWithoutUpdateTelemetry.updateStatus).toBe('Unknown');
    expect(mappedWithoutUpdateTelemetry.hardwareReadiness.status).toBe('Already Windows 11');

    const mappedDecoupled = normalizeGraphDevice(
      {
        id: 'graph-dev-02',
        deviceName: 'CORP-SYNC-02',
        osVersion: '10.0.26100.3476',
        complianceState: 'noncompliant',
        windowsUpdateState: 'upToDate',
        lastSyncDateTime: new Date().toISOString(),
        isEncrypted: false,
      },
      90
    );
    expect(mappedDecoupled.complianceStatus).toBe('Non-compliant');
    expect(mappedDecoupled.updateStatus).toBe('Up to date');

    const mappedRing = normalizeGraphRing({
      id: 'graph-ring-01',
      displayName: 'Pilot Early Adopters Ring',
      qualityUpdatesDeferralPeriodInDays: 2,
      featureUpdatesDeferralPeriodInDays: 0,
      automaticUpdateMode: 'autoInstallAndRebootWithoutEndUserControl',
    });
    expect(mappedRing.deploymentGroup).toBe('Pilot');
    expect(mappedRing.autoRestartBehavior).toBe('Auto install and restart without end-user control');

    // Run full graph sync against mocked Graph endpoints and restore mockStore afterward
    const snapshotDevices = structuredClone(mockStore.devices);
    const snapshotRings = structuredClone(mockStore.updateRings);

    process.env.INTUNE_DATA_SOURCE = 'graph';
    process.env.AZURE_TENANT_ID = '11111111-1111-1111-1111-111111111111';
    process.env.AZURE_CLIENT_ID = '22222222-2222-2222-2222-222222222222';
    process.env.AZURE_CLIENT_SECRET = 'dummy-secret-for-unit-test';

    const syncFetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('login.microsoftonline.com')) {
        return new Response(JSON.stringify({ access_token: 'tok-sync', expires_in: 3600 }), { status: 200 });
      }
      if (url.includes('/organization')) {
        return new Response(JSON.stringify({ value: [{ id: 'org-1' }] }), { status: 200 });
      }
      if (url.includes('/deviceManagement/managedDevices/delta')) {
        return new Response(
          JSON.stringify({
            value: [
              { id: 'graph-dev-100', deviceName: 'LIVE-PC-01', osVersion: '10.0.26100.3476', complianceState: 'compliant' },
              { id: 'graph-dev-100', deviceName: 'LIVE-PC-01', osVersion: '10.0.26100.3476', complianceState: 'compliant' },
            ],
            '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/deviceManagement/managedDevices/delta?$deltatoken=tok-initial',
          }),
          { status: 200 }
        );
      }
      if (url.includes('/assignments')) {
        return new Response(JSON.stringify({ value: [] }), { status: 200 });
      }
      if (url.includes('/deviceManagement/deviceConfigurations')) {
        return new Response(
          JSON.stringify({
            value: [{ id: 'graph-ring-100', displayName: 'Live Production Ring', qualityUpdatesDeferralPeriodInDays: 4 }],
          }),
          { status: 200 }
        );
      }
      if (url.includes('/admin/windows/updates/deployments') || url.includes('/admin/windows/updates/updatePolicies')) {
        return new Response(JSON.stringify({ value: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ value: [] }), { status: 200 });
    });

    vi.stubGlobal('fetch', syncFetchMock);

    try {
      const job = await runGraphSync('Manual');
      expect(job.status).toBe('Succeeded');
      expect(job.devicesSynced).toBe(1);
      expect(job.policiesSynced).toBe(1);
      expect(job.deltaTokenSaved).toBe(true);

      const requestedUrls = syncFetchMock.mock.calls.map((c) => String(c[0]));
      expect(
        requestedUrls.some((u) => u.startsWith('https://graph.microsoft.com/v1.0/deviceManagement/'))
      ).toBe(true);
      expect(
        requestedUrls.some((u) => u.startsWith('https://graph.microsoft.com/beta/admin/windows/updates/deployments'))
      ).toBe(true);

      const syncedDevices = await repository.listDevices();
      expect(syncedDevices).toHaveLength(1);
      expect(syncedDevices[0].deviceName).toBe('LIVE-PC-01');
    } finally {
      await repository.setSyncDeltaLink('managedDevices', null);
      mockStore.devices = snapshotDevices;
      mockStore.updateRings = snapshotRings;
      delete process.env.INTUNE_DATA_SOURCE;
      delete process.env.AZURE_TENANT_ID;
      delete process.env.AZURE_CLIENT_ID;
      delete process.env.AZURE_CLIENT_SECRET;
    }
  });

  it('isolates Graph Beta URLs per request and validates WUfB catalog + audience targeting before deploy', async () => {
    process.env.MICROSOFT_GRAPH_BASE_URL = 'https://graph.microsoft.us/v1.0';
    expect(graphClient.getBaseUrl()).toBe('https://graph.microsoft.us/v1.0');
    expect(graphClient.getBetaBaseUrl()).toBe('https://graph.microsoft.us/beta');
    delete process.env.MICROSOFT_GRAPH_BASE_URL;

    process.env.NODE_ENV = 'production';
    delete process.env.ENABLE_WUFB_DS_BETA;
    expect(graphClient.isWufbBetaEnabled()).toBe(false);
    process.env.ENABLE_WUFB_DS_BETA = 'true';
    expect(graphClient.isWufbBetaEnabled()).toBe(true);
    process.env.NODE_ENV = 'test';

    process.env.INTUNE_DATA_SOURCE = 'graph';
    process.env.AZURE_TENANT_ID = '11111111-1111-1111-1111-111111111111';
    process.env.AZURE_CLIENT_ID = '22222222-2222-2222-2222-222222222222';
    process.env.AZURE_CLIENT_SECRET = 'dummy-secret-for-unit-test';

    const { executePolicyChangeOnGraph } = await import('../../server/services/graphDeployer.ts');

    const calledEndpoints: Array<{ url: string; method: string; body?: string }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        calledEndpoints.push({
          url,
          method: init?.method || 'GET',
          body: typeof init?.body === 'string' ? init.body : undefined,
        });
        if (url.includes('login.microsoftonline.com')) {
          return new Response(JSON.stringify({ access_token: 'tok-wufb', expires_in: 3600 }), { status: 200 });
        }
        if (url.endsWith('/beta/admin/windows/updates/catalog/entries/cat-entry-24h2-prod')) {
          return new Response(
            JSON.stringify({
              '@odata.type': '#microsoft.graph.windowsUpdates.featureUpdateCatalogEntry',
              id: 'cat-entry-24h2-prod',
              displayName: 'Windows 11, version 24H2',
              version: '24H2',
              deployableUntilDateTime: '2029-12-31T00:00:00Z',
            }),
            { status: 200 }
          );
        }
        if (url.includes('/beta/admin/windows/updates/catalog/entries')) {
          return new Response(
            JSON.stringify({
              value: [
                {
                  '@odata.type': '#microsoft.graph.windowsUpdates.featureUpdateCatalogEntry',
                  id: 'cat-entry-24h2-prod',
                  displayName: 'Windows 11, version 24H2',
                  version: '24H2',
                  deployableUntilDateTime: '2029-12-31T00:00:00Z',
                },
              ],
            }),
            { status: 200 }
          );
        }
        if (url.includes('/v1.0/groups/grp-pilot-entra/transitiveMembers/microsoft.graph.device')) {
          return new Response(
            JSON.stringify({ value: [{ id: 'obj-1', deviceId: 'aad-dev-111' }] }),
            { status: 200 }
          );
        }
        if (url.endsWith('/beta/admin/windows/updates/deployments') && init?.method === 'POST') {
          return new Response(JSON.stringify({ id: 'wufb-dep-9001' }), { status: 201 });
        }
        if (url.includes('/beta/admin/windows/updates/deployments/wufb-dep-9001/audience/updateAudienceById')) {
          return new Response(null, { status: 204 });
        }
        if (url.includes('/beta/admin/windows/updates/deployments/wufb-dep-9001/audience/members')) {
          return new Response(
            JSON.stringify({
              value: [{ '@odata.type': '#microsoft.graph.windowsUpdates.azureADDevice', id: 'obj-1' }],
            }),
            { status: 200 }
          );
        }
        if (url.includes('/beta/admin/windows/updates/deployments/wufb-dep-9001/audience/exclusions')) {
          return new Response(JSON.stringify({ value: [] }), { status: 200 });
        }
        if (url.endsWith('/beta/admin/windows/updates/deployments/wufb-dep-9001')) {
          return new Response(
            JSON.stringify({
              id: 'wufb-dep-9001',
              state: { effectiveValue: 'offering' },
              content: {
                catalogEntry: {
                  '@odata.type': '#microsoft.graph.windowsUpdates.featureUpdateCatalogEntry',
                  id: 'cat-entry-24h2-prod',
                },
              },
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ value: [] }), { status: 200 });
      })
    );

    try {
      const res = await executePolicyChangeOnGraph(
        {
          id: 'cr-feat-beta-1',
          title: 'Deploy 24H2 to Pilot',
          changeType: 'Create Feature Policy',
          targetPolicyName: 'Win11 24H2 Feature Rollout',
          payload: {
            targetVersion: '24H2',
            assignedGroupId: 'grp-pilot-entra',
          },
          impact: {
            targetGroup: 'Pilot',
            affectedDevicesCount: 1,
            apiPlane: 'WUfB Deployment Service (Graph)',
            conflictDetected: false,
          },
          status: 'Approved',
          requestedByEmail: 'op@contoso.com',
          requestedByName: 'Operator',
          requestedAt: new Date().toISOString(),
        },
        'op@contoso.com',
        undefined,
        false
      );

      expect(res.executedOnGraph).toBe(true);
      expect(res.verifiedOnGraph).toBe(true);
      expect(res.audienceVerified).toBe(true);
      expect(res.deploymentLifecycleState).toBe('Offering');
      expect(res.graphPolicyId).toBe('wufb-dep-9001');

      const catalogGet = calledEndpoints.find((c) =>
        c.url.endsWith('/beta/admin/windows/updates/catalog/entries/cat-entry-24h2-prod')
      );
      expect(catalogGet).toBeDefined();

      const postDep = calledEndpoints.find(
        (c) => c.url.endsWith('/beta/admin/windows/updates/deployments') && c.method === 'POST'
      );
      expect(postDep).toBeDefined();
      const parsedBody = JSON.parse(postDep!.body!);
      expect(parsedBody.content.catalogEntry.id).toBe('cat-entry-24h2-prod');

      const audCall = calledEndpoints.find((c) =>
        c.url.includes('/beta/admin/windows/updates/deployments/wufb-dep-9001/audience/updateAudienceById')
      );
      expect(audCall).toBeDefined();
      const audBody = JSON.parse(audCall!.body!);
      expect(audBody.memberEntityType).toBe('#microsoft.graph.windowsUpdates.azureADDevice');
      expect(audBody.addMembers).toEqual(['obj-1']);
    } finally {
      process.env.NODE_ENV = 'test';
      delete process.env.ENABLE_WUFB_DS_BETA;
      delete process.env.INTUNE_DATA_SOURCE;
      delete process.env.AZURE_TENANT_ID;
      delete process.env.AZURE_CLIENT_ID;
      delete process.env.AZURE_CLIENT_SECRET;
    }
  });
});
