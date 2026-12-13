import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApiApp } from '../../server.ts';
import { repository } from '../../server/db/repository.ts';
import { createSessionForUser, ROLE_SCOPES } from '../../server/middleware/auth.ts';
import { graphClient, parseRetryAfterMs } from '../../server/services/graphClient.ts';
import { executePolicyChangeOnGraph } from '../../server/services/graphDeployer.ts';
import { runGraphSync } from '../../server/services/syncWorker.ts';
import type { PolicyChangeRequest, UpdateRingPolicy } from '../../server/types.ts';

function configureFakeEntraEnv() {
  process.env.INTUNE_DATA_SOURCE = 'graph';
  process.env.AZURE_TENANT_ID = '11111111-1111-1111-1111-111111111111';
  process.env.AZURE_CLIENT_ID = '22222222-2222-2222-2222-222222222222';
  process.env.AZURE_CLIENT_SECRET = 'dummy-secret-for-unit-test';
}

describe('R4.3 Graph Reliability Suite', () => {
  const envBackup = { ...process.env };

  beforeEach(() => {
    graphClient._resetForTest();
    vi.restoreAllMocks();
  });

  afterEach(async () => {
    await repository.setSyncDeltaLink('managedDevices', null);
    for (const key of Object.keys(process.env)) {
      if (!(key in envBackup)) delete process.env[key];
    }
    Object.assign(process.env, envBackup);
  });

  it('deduplicates concurrent token refreshes via single-flight promise', async () => {
    configureFakeEntraEnv();
    let tokenCalls = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        tokenCalls += 1;
        await new Promise((r) => setTimeout(r, 15));
        return new Response(JSON.stringify({ access_token: 'single-flight-tok', expires_in: 3600 }), {
          status: 200,
        });
      })
    );

    const tokens = await Promise.all(
      Array.from({ length: 6 }, () => graphClient.getAccessToken())
    );

    expect(tokens).toEqual(Array(6).fill('single-flight-tok'));
    expect(tokenCalls).toBe(1);
    expect(graphClient.getTelemetryMetrics().tokenRefreshesTotal).toBe(1);
  });

  it('retries HTTP 401 once after refreshing invalidated token without tripping circuit breaker', async () => {
    configureFakeEntraEnv();
    let tokenSeq = 0;
    let graphCalls = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.includes('login.microsoftonline.com')) {
          tokenSeq += 1;
          return new Response(
            JSON.stringify({ access_token: `tok-${tokenSeq}`, expires_in: 3600 }),
            { status: 200 }
          );
        }
        graphCalls += 1;
        if (graphCalls === 1) {
          return new Response(JSON.stringify({ error: { code: 'InvalidAuthenticationToken' } }), {
            status: 401,
          });
        }
        return new Response(JSON.stringify({ value: [{ id: 'org-ok' }] }), { status: 200 });
      })
    );

    const result = await graphClient.request<{ value: Array<{ id: string }> }>('/organization');
    expect(result.value[0].id).toBe('org-ok');
    expect(tokenSeq).toBe(2);
    expect(graphCalls).toBe(2);

    const metrics = graphClient.getTelemetryMetrics();
    expect(metrics.unauthorizedRetriesTotal).toBe(1);
    expect(metrics.retriesTotal).toBe(1);
    expect(graphClient.getHealthSnapshot().circuitBreakerState).toBe('CLOSED');
  });

  it('parses numeric and RFC 7231 HTTP-Date Retry-After headers and tracks 429 throttles', async () => {
    expect(parseRetryAfterMs('3')).toBe(3000);
    expect(parseRetryAfterMs('0')).toBe(0);
    expect(parseRetryAfterMs('not-a-date')).toBeNull();
    const futureDate = new Date(Date.now() + 4000).toUTCString();
    const parsedHttpDateMs = parseRetryAfterMs(futureDate);
    expect(parsedHttpDateMs).not.toBeNull();
    expect(parsedHttpDateMs!).toBeGreaterThan(0);
    expect(parsedHttpDateMs!).toBeLessThanOrEqual(15_000);

    configureFakeEntraEnv();
    let calls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.includes('login.microsoftonline.com')) {
          return new Response(JSON.stringify({ access_token: 'tok-429', expires_in: 3600 }), {
            status: 200,
          });
        }
        calls += 1;
        if (calls === 1) {
          return new Response(JSON.stringify({ error: { code: 'TooManyRequests' } }), {
            status: 429,
            headers: { 'Retry-After': new Date(Date.now() + 5000).toUTCString() },
          });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      })
    );

    const res = await graphClient.request<{ ok: boolean }>('/organization');
    expect(res.ok).toBe(true);
    const metrics = graphClient.getTelemetryMetrics();
    expect(metrics.throttles429Total).toBe(1);
    expect(metrics.retriesTotal).toBe(1);
  });

  it('enforces circuit breaker OPEN, single-flight HALF_OPEN probe guard, and CLOSED recovery', async () => {
    configureFakeEntraEnv();
    let failUpstream = true;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.includes('login.microsoftonline.com')) {
          return new Response(JSON.stringify({ access_token: 'tok-cb', expires_in: 3600 }), {
            status: 200,
          });
        }
        if (failUpstream) {
          return new Response(JSON.stringify({ error: { code: 'ServiceUnavailable' } }), {
            status: 503,
          });
        }
        await new Promise((r) => setTimeout(r, 20));
        return new Response(JSON.stringify({ recovered: true }), { status: 200 });
      })
    );

    // 3 failed calls (maxRetries: 0) open the circuit breaker
    for (let i = 0; i < 3; i++) {
      await expect(graphClient.request('/organization', { maxRetries: 0 })).rejects.toMatchObject({
        status: 503,
      });
    }
    expect(graphClient.getHealthSnapshot().circuitBreakerState).toBe('OPEN');
    expect(graphClient.getTelemetryMetrics().circuitOpensTotal).toBe(1);

    // Immediate call fails fast with CIRCUIT_OPEN
    await expect(graphClient.request('/organization', { maxRetries: 0 })).rejects.toMatchObject({
      status: 503,
      graphCode: 'CIRCUIT_OPEN',
    });

    // Simulate cooldown elapsed -> HALF_OPEN allows 1 probe and blocks concurrent probe
    failUpstream = false;
    graphClient._setCircuitOpenedAtForTest(Date.now() - 31_000);

    const probePromise = graphClient.request<{ recovered: boolean }>('/organization', { maxRetries: 0 });
    await expect(graphClient.request('/organization', { maxRetries: 0 })).rejects.toMatchObject({
      status: 503,
      graphCode: 'CIRCUIT_OPEN',
    });

    const probeRes = await probePromise;
    expect(probeRes.recovered).toBe(true);
    expect(graphClient.getHealthSnapshot().circuitBreakerState).toBe('CLOSED');
  });

  it('flags pagination truncation when @odata.nextLink remains after maxPages', async () => {
    configureFakeEntraEnv();

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.includes('login.microsoftonline.com')) {
          return new Response(JSON.stringify({ access_token: 'tok-page', expires_in: 3600 }), {
            status: 200,
          });
        }
        return new Response(
          JSON.stringify({
            value: [{ id: 'item-1' }],
            '@odata.nextLink': 'https://graph.microsoft.com/v1.0/deviceManagement/managedDevices?$skiptoken=next',
          }),
          { status: 200 }
        );
      })
    );

    const paged = await graphClient.fetchAllPages<{ id: string }>('/deviceManagement/managedDevices', 2);
    expect(paged.pagesFetched).toBe(2);
    expect(paged.items).toHaveLength(2);
    expect(paged.truncated).toBe(true);
    expect(paged.nextLink).toContain('$skiptoken=next');
    expect(graphClient.getTelemetryMetrics().truncatedPaginationTotal).toBe(1);
  });

  it('falls back when /managedDevices/delta rejects $filter, filters non-Windows devices, and surfaces partial-sync warnings', async () => {
    configureFakeEntraEnv();
    const grpGuid = '99999999-1111-2222-3333-444444444444';

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.includes('login.microsoftonline.com')) {
          return new Response(JSON.stringify({ access_token: 'tok-fallback', expires_in: 3600 }), {
            status: 200,
          });
        }
        if (url.includes('/organization')) {
          return new Response(JSON.stringify({ value: [{ id: 'org-1' }] }), { status: 200 });
        }
        if (url.includes('/deviceManagement/managedDevices/delta') && url.includes('$filter=')) {
          return new Response(
            JSON.stringify({ error: { code: 'Request_UnsupportedQuery', message: 'Filter not supported' } }),
            { status: 400 }
          );
        }
        if (url.includes('/deviceManagement/managedDevices/delta')) {
          return new Response(
            JSON.stringify({
              value: [
                {
                  id: 'win-1',
                  deviceName: 'WIN-PC-01',
                  operatingSystem: 'Windows',
                  osVersion: '10.0.26100.3476',
                  complianceState: 'compliant',
                  lastSyncDateTime: new Date().toISOString(),
                },
                {
                  id: 'ios-1',
                  deviceName: 'IPHONE-01',
                  operatingSystem: 'iOS',
                  osVersion: '18.1',
                  complianceState: 'compliant',
                },
              ],
              '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/deviceManagement/managedDevices/delta?$deltatoken=ok',
            }),
            { status: 200 }
          );
        }
        if (url.includes('/deviceManagement/deviceConfigurations/ring-fb/assignments')) {
          return new Response(
            JSON.stringify({
              value: [
                {
                  target: { '@odata.type': '#microsoft.graph.groupAssignmentTarget', groupId: grpGuid },
                },
              ],
            }),
            { status: 200 }
          );
        }
        if (url.includes('/deviceManagement/deviceConfigurations')) {
          return new Response(
            JSON.stringify({ value: [{ id: 'ring-fb', displayName: 'Fallback Ring' }] }),
            { status: 200 }
          );
        }
        if (url.includes(`/groups/${grpGuid}/transitiveMembers`)) {
          return new Response(JSON.stringify({ error: { code: 'Authorization_RequestDenied' } }), {
            status: 403,
          });
        }
        if (url.includes(`/groups/${grpGuid}`)) {
          return new Response(JSON.stringify({ id: grpGuid, displayName: 'SG-Fallback' }), { status: 200 });
        }
        return new Response(JSON.stringify({ value: [] }), { status: 200 });
      })
    );

    const job = await runGraphSync('Manual');
    expect(job.status).toBe('Succeeded');
    expect(job.devicesSynced).toBe(1);
    expect(job.durationMs).toBeTypeOf('number');
    expect(job.warnings?.some((w) => w.includes('unfiltered delta'))).toBe(true);
    expect(job.warnings?.some((w) => w.includes('transitiveMembers'))).toBe(true);

    const syncedDevices = await repository.listDevices();
    expect(syncedDevices.map((d) => d.id)).toEqual(['win-1']);
  });

  it('handles eventual-consistency read-back lag, idempotent $ref already-exist, and Create Ring compensation', async () => {
    configureFakeEntraEnv();
    const ring: UpdateRingPolicy = {
      id: 'ring-ec-1',
      name: 'EC Ring',
      description: 'Test',
      apiPlane: 'Intune WUfB Ring API',
      deploymentGroup: 'Production',
      assignedGroupId: 'grp-ec-entra',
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
      assignedDevices: 3,
      complianceRate: 100,
      lastModified: new Date().toISOString(),
      modifiedBy: 'admin@contoso.com',
    };

    // 1) Eventual consistency: 1st read-back returns old value 5, 2nd returns 2 -> succeeds
    let readCount = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('login.microsoftonline.com')) {
          return new Response(JSON.stringify({ access_token: 'tok-ec', expires_in: 3600 }), { status: 200 });
        }
        if (init?.method === 'PATCH') {
          return new Response(null, { status: 204 });
        }
        readCount += 1;
        return new Response(
          JSON.stringify({ id: ring.id, qualityUpdatesDeferralPeriodInDays: readCount === 1 ? 5 : 2 }),
          { status: 200 }
        );
      })
    );

    const modifyCr: PolicyChangeRequest = {
      id: 'cr-ec-1',
      title: 'Set quality deferral 2d',
      changeType: 'Modify Update Ring',
      targetPolicyId: ring.id,
      targetPolicyName: ring.name,
      payload: { qualityUpdateDeferralDays: 2 },
      impact: {
        targetGroup: 'Production',
        affectedDevicesCount: 3,
        apiPlane: 'Intune WUfB Ring API',
        conflictDetected: false,
      },
      status: 'Approved',
      requestedByEmail: 'op@contoso.com',
      requestedByName: 'Operator',
      requestedAt: new Date().toISOString(),
    };

    const ecRes = await executePolicyChangeOnGraph(modifyCr, 'admin@contoso.com', ring, false);
    expect(ecRes.verifiedOnGraph).toBe(true);
    expect(readCount).toBe(2);

    // 2) Create Update Ring compensation: assign fails -> deletes orphaned created ring
    const deletedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('login.microsoftonline.com')) {
          return new Response(JSON.stringify({ access_token: 'tok-comp', expires_in: 3600 }), { status: 200 });
        }
        if (init?.method === 'POST' && url.endsWith('/deviceManagement/deviceConfigurations')) {
          return new Response(JSON.stringify({ id: 'ring-orphan-99' }), { status: 201 });
        }
        if (init?.method === 'POST' && url.includes('/ring-orphan-99/assign')) {
          return new Response(JSON.stringify({ error: { code: 'BadRequest' } }), { status: 400 });
        }
        if (init?.method === 'DELETE' && url.includes('/ring-orphan-99')) {
          deletedUrls.push(url);
          return new Response(null, { status: 204 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      })
    );

    const createCr: PolicyChangeRequest = {
      id: 'cr-create-comp',
      title: 'Create Compensated Ring',
      changeType: 'Create Update Ring',
      targetPolicyName: 'Compensated Ring',
      payload: { assignedGroupId: '77777777-8888-9999-aaaa-bbbbbbbbbbbb', qualityUpdateDeferralDays: 4 },
      impact: {
        targetGroup: 'Production',
        affectedDevicesCount: 1,
        apiPlane: 'Intune WUfB Ring API',
        conflictDetected: false,
      },
      status: 'Approved',
      requestedByEmail: 'op@contoso.com',
      requestedByName: 'Operator',
      requestedAt: new Date().toISOString(),
    };

    await expect(executePolicyChangeOnGraph(createCr, 'admin@contoso.com')).rejects.toMatchObject({ status: 400 });
    expect(deletedUrls.some((u) => u.includes('/ring-orphan-99'))).toBe(true);

    // 3) Reassign Deployment Group handles 400 "already exist" idempotently
    const devices = await repository.listDevices();
    const groups = await repository.listDeploymentGroups();
    if (devices.length > 0 && groups.length > 0) {
      const targetGroup = groups[0];
      const dev = devices[0];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL, init?: RequestInit) => {
          const url = String(input);
          if (url.includes('login.microsoftonline.com')) {
            return new Response(JSON.stringify({ access_token: 'tok-idem', expires_in: 3600 }), { status: 200 });
          }
          if (url.includes('/devices?')) {
            return new Response(JSON.stringify({ value: [{ id: 'dir-dev-idem' }] }), { status: 200 });
          }
          if (init?.method === 'DELETE') {
            return new Response(null, { status: 404 });
          }
          if (init?.method === 'POST' && url.includes('/members/$ref')) {
            return new Response(
              JSON.stringify({
                error: {
                  code: 'Request_BadRequest',
                  message: "One or more added object references already exist for the following modified properties: 'members'.",
                },
              }),
              { status: 400 }
            );
          }
          if (url.includes('/members?')) {
            return new Response(JSON.stringify({ value: [{ id: 'dir-dev-idem' }] }), { status: 200 });
          }
          return new Response(JSON.stringify({}), { status: 200 });
        })
      );

      const reassignCr: PolicyChangeRequest = {
        id: 'cr-reassign-idem',
        title: 'Idempotent Move',
        changeType: 'Reassign Deployment Group',
        targetPolicyName: dev.deviceName,
        payload: { deviceId: dev.id, targetGroupId: targetGroup.id },
        impact: {
          targetGroup: targetGroup.tier,
          affectedDevicesCount: 1,
          apiPlane: 'Intune WUfB Ring API',
          conflictDetected: false,
        },
        status: 'Approved',
        requestedByEmail: 'op@contoso.com',
        requestedByName: 'Operator',
        requestedAt: new Date().toISOString(),
      };

      const reassignRes = await executePolicyChangeOnGraph(reassignCr, 'admin@contoso.com');
      expect(reassignRes.verifiedOnGraph).toBe(true);
    }
  });

  it('exposes Graph reliability telemetry on /api/system/status and Prometheus /api/metrics', async () => {
    const app = createApiApp();
    const adminSession = await createSessionForUser({
      id: 'usr-r43-admin',
      displayName: 'R4.3 Admin',
      email: 'r43@contoso.com',
      role: 'Global Update Administrator',
      tenantName: 'Test',
      tenantId: 't1',
      authMode: 'entra-id-oauth',
      scopes: ROLE_SCOPES['Global Update Administrator'],
    });

    const statusRes = await request(app)
      .get('/api/system/status')
      .set('Authorization', `Bearer ${adminSession.token}`);
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.graphTelemetry).toBeDefined();
    expect(typeof statusRes.body.graphTelemetry.requestsTotal).toBe('number');
    expect(typeof statusRes.body.graphTelemetry.throttles429Total).toBe('number');

    const metricsRes = await request(app)
      .get('/api/metrics')
      .set('Authorization', `Bearer ${adminSession.token}`);
    expect(metricsRes.status).toBe(200);
    expect(metricsRes.text).toContain('intune_um_graph_requests_total');
    expect(metricsRes.text).toContain('intune_um_graph_retries_total');
    expect(metricsRes.text).toContain('intune_um_graph_throttles_429_total');
    expect(metricsRes.text).toContain('intune_um_graph_circuit_breaker_state');
  });
});
