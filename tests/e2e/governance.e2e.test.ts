import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApiApp } from '../../server.ts';
import { repository } from '../../server/db/repository.ts';
import { createSessionForUser, ROLE_SCOPES } from '../../server/middleware/auth.ts';
import { graphClient } from '../../server/services/graphClient.ts';

describe('R3.3 Full-Stack E2E Governance & Sync Lifecycle', () => {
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

  it('E2E 1: executes Change Request -> Separation of Duties -> Approval -> Idempotent Deploy -> Report Export -> Rollback -> Audit Lineage', async () => {
    process.env.INTUNE_DATA_SOURCE = 'mock';
    const app = createApiApp();

    const operator = await createSessionForUser({
      id: 'e2e-op-1',
      displayName: 'E2E Policy Operator',
      email: 'e2e.operator@contoso-th.com',
      role: 'Intune Policy Operator',
      tenantName: 'Contoso E2E',
      tenantId: 'tenant-e2e',
      authMode: 'entra-id-oauth',
      scopes: ROLE_SCOPES['Intune Policy Operator'],
    });
    const adminApprover = await createSessionForUser({
      id: 'e2e-admin-2',
      displayName: 'E2E Global Admin',
      email: 'e2e.admin@contoso-th.com',
      role: 'Global Update Administrator',
      tenantName: 'Contoso E2E',
      tenantId: 'tenant-e2e',
      authMode: 'entra-id-oauth',
      scopes: ROLE_SCOPES['Global Update Administrator'],
    });

    // 1. Ensure demo read-only safeguard is disabled by Global Admin so governance deployment runs
    const unlockRes = await request(app)
      .patch('/api/system/settings')
      .set('Authorization', `Bearer ${adminApprover.token}`)
      .send({ readOnlyDemoMode: false });
    expect(unlockRes.status).toBe(200);

    // 2. Operator creates Change Request modifying Production Ring feature deferral
    const createCrRes = await request(app)
      .post('/api/change-requests')
      .set('Authorization', `Bearer ${operator.token}`)
      .send({
        title: 'E2E Align Prod Feature Deferral',
        changeType: 'Modify Update Ring',
        targetPolicyId: 'ring-prod',
        targetPolicyName: 'Production Ring — General Fleet',
        deploymentGroup: 'Production',
        payload: { featureUpdateDeferralDays: 7 },
      });
    expect(createCrRes.status).toBe(201);
    const crId = createCrRes.body.changeRequest.id as string;
    expect(createCrRes.body.changeRequest.status).toBe('Pending Approval');

    // 3. Operator cannot approve own request (403)
    const opApprove = await request(app)
      .post(`/api/change-requests/${crId}/approve`)
      .set('Authorization', `Bearer ${operator.token}`)
      .send({ decision: 'Approved', notes: 'Self attempt' });
    expect(opApprove.status).toBe(403);

    // 4. Distinct Global Admin approves Change Request
    const adminApprove = await request(app)
      .post(`/api/change-requests/${crId}/approve`)
      .set('Authorization', `Bearer ${adminApprover.token}`)
      .send({ decision: 'Approved', notes: 'CAB approved E2E' });
    expect(adminApprove.status).toBe(200);
    expect(adminApprove.body.changeRequest.status).toBe('Approved');

    // 5. Missing Idempotency-Key must be rejected
    const noKeyDeploy = await request(app)
      .post(`/api/change-requests/${crId}/deploy`)
      .set('Authorization', `Bearer ${operator.token}`)
      .send({});
    expect(noKeyDeploy.status).toBe(400);

    // 6. Deploy with Idempotency-Key + replay test
    const deployKey = `e2e-deploy-${crId}`;
    const deployRes = await request(app)
      .post(`/api/change-requests/${crId}/deploy`)
      .set('Authorization', `Bearer ${operator.token}`)
      .set('Idempotency-Key', deployKey)
      .send({ confirmed: true });
    expect(deployRes.status).toBe(200);
    expect(deployRes.body.changeRequest.status).toBe('Deployed');

    const replayRes = await request(app)
      .post(`/api/change-requests/${crId}/deploy`)
      .set('Authorization', `Bearer ${operator.token}`)
      .set('Idempotency-Key', deployKey)
      .send({ confirmed: true });
    expect(replayRes.status).toBe(200);
    expect(replayRes.body.idempotentReplay).toBe(true);

    // 7. Export compliance report CSV & audit trail verification
    const csvRes = await request(app)
      .get('/api/reports/export?type=compliance&format=csv')
      .set('Authorization', `Bearer ${operator.token}`);
    expect(csvRes.status).toBe(200);
    expect(csvRes.headers['content-type']).toContain('text/csv');
    expect(csvRes.text).toContain('Device Name');

    // 8. Global Admin rolls back deployed Change Request
    const rollbackRes = await request(app)
      .post(`/api/change-requests/${crId}/rollback`)
      .set('Authorization', `Bearer ${adminApprover.token}`)
      .set('Idempotency-Key', `e2e-rollback-${crId}`)
      .send({ confirmed: true });
    expect(rollbackRes.status).toBe(200);
    expect(rollbackRes.body.changeRequest.status).toBe('Rolled Back');

    // 9. Verify complete audit lineage recorded in Audit Logs
    const auditRes = await request(app)
      .get('/api/audit-logs')
      .set('Authorization', `Bearer ${adminApprover.token}`);
    expect(auditRes.status).toBe(200);
    const actions = (auditRes.body.logs as Array<{ action: string; targetName: string }>).map(
      (l) => `${l.action} :: ${l.targetName}`
    );
    expect(actions.some((a) => a.includes('Submitted Policy Change Request') && a.includes(crId))).toBe(true);
    expect(actions.some((a) => a.includes('Approved Policy Change Request') && a.includes(crId))).toBe(true);
    expect(actions.some((a) => a.includes('Deployed Approved Policy Change') && a.includes(crId))).toBe(true);
    expect(actions.some((a) => a.includes('Rolled Back Policy Configuration') && a.includes(crId))).toBe(true);
  });

  it('E2E 2: syncs live Graph devices & Entra groups -> serves inventory, governance & Prometheus SLO metrics', async () => {
    process.env.INTUNE_DATA_SOURCE = 'graph';
    process.env.AZURE_TENANT_ID = '11111111-1111-1111-1111-111111111111';
    process.env.AZURE_CLIENT_ID = '22222222-2222-2222-2222-222222222222';
    process.env.AZURE_CLIENT_SECRET = 'e2e-dummy-client-secret';

    const entraGroupId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.includes('login.microsoftonline.com')) {
          return new Response(JSON.stringify({ access_token: 'e2e-graph-tok', expires_in: 3600 }), { status: 200 });
        }
        if (url.includes('/organization')) {
          return new Response(JSON.stringify({ value: [{ id: 'org-e2e' }] }), { status: 200 });
        }
        if (url.includes('/deviceManagement/managedDevices/delta')) {
          return new Response(
            JSON.stringify({
              value: [
                {
                  id: 'e2e-intune-1',
                  azureADDeviceId: 'e2e-aad-dev-1',
                  deviceName: 'E2E-FIN-01',
                  userPrincipalName: 'alice@contoso.com',
                  osVersion: '10.0.26100.3476',
                  complianceState: 'compliant',
                },
              ],
              '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/deviceManagement/managedDevices/delta?$deltatoken=e2e1',
            }),
            { status: 200 }
          );
        }
        if (url.includes('/deviceManagement/deviceConfigurations/ring-e2e/assignments')) {
          return new Response(
            JSON.stringify({
              value: [
                {
                  id: 'asg-e2e',
                  target: { '@odata.type': '#microsoft.graph.groupAssignmentTarget', groupId: entraGroupId },
                },
              ],
            }),
            { status: 200 }
          );
        }
        if (url.includes('/deviceManagement/deviceConfigurations')) {
          return new Response(
            JSON.stringify({
              value: [{ id: 'ring-e2e', displayName: 'E2E Production Ring', qualityUpdatesDeferralPeriodInDays: 5 }],
            }),
            { status: 200 }
          );
        }
        if (url.includes(`/groups/${entraGroupId}/transitiveMembers`)) {
          return new Response(
            JSON.stringify({ value: [{ id: 'obj-1', deviceId: 'e2e-aad-dev-1', displayName: 'E2E-FIN-01' }] }),
            { status: 200 }
          );
        }
        if (url.includes(`/groups/${entraGroupId}`)) {
          return new Response(
            JSON.stringify({ id: entraGroupId, displayName: 'SG-E2E-Prod', mail: 'ops@contoso.com' }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ value: [] }), { status: 200 });
      })
    );

    const app = createApiApp();
    const admin = await createSessionForUser({
      id: 'e2e-sync-admin',
      displayName: 'E2E Sync Admin',
      email: 'sync@contoso.com',
      role: 'Global Update Administrator',
      tenantName: 'Contoso E2E',
      tenantId: 'tenant-e2e',
      authMode: 'entra-id-oauth',
      scopes: ROLE_SCOPES['Global Update Administrator'],
    });

    const syncRes = await request(app)
      .post('/api/sync/trigger')
      .set('Authorization', `Bearer ${admin.token}`)
      .send({});
    expect(syncRes.status).toBe(200);
    expect(syncRes.body.job.status).toBe('Succeeded');

    const devicesRes = await request(app)
      .get('/api/devices')
      .set('Authorization', `Bearer ${admin.token}`);
    expect(devicesRes.status).toBe(200);
    expect(devicesRes.body.devices[0].deviceName).toBe('E2E-FIN-01');

    const metricsRes = await request(app)
      .get('/api/metrics')
      .set('Authorization', `Bearer ${admin.token}`);
    expect(metricsRes.status).toBe(200);
    expect(metricsRes.text).toContain('intune_um_http_request_duration_p95_ms');
    expect(metricsRes.text).toContain('intune_um_slo_healthy');
    expect(metricsRes.text).toContain('intune_um_managed_devices_count');
  });
});
