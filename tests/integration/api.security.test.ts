import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApiApp } from '../../server.ts';
import { createSessionForUser, isSessionSecretValidForProduction, ROLE_SCOPES } from '../../server/middleware/auth.ts';

describe('API Security, CSRF, RBAC & Governance Integration Tests', () => {
  const app = createApiApp();
  const TEST_ADMIN_PASSCODE = 'Enterprise-Test-Passcode-2026!';

  it('returns health status, configuration booleans, and X-Correlation-Id header', async () => {
    const res = await request(app).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
    expect(typeof res.body.entraSsoConfigured).toBe('boolean');
    expect(typeof res.body.sessionSecretConfigured).toBe('boolean');
    expect(res.headers['x-correlation-id']).toBeTruthy();
  });

  it('blocks unauthenticated requests to protected endpoints', async () => {
    const res = await request(app).get('/api/devices');
    expect(res.status).toBe(401);
  });

  it('enforces CSRF validation on cookie-authenticated mutations and cross-origin requests', async () => {
    const loginRes = await request(app).post('/api/auth/demo-login').send({});
    expect(loginRes.status).toBe(200);
    const setCookieHeader = loginRes.headers['set-cookie'];
    expect(setCookieHeader).toBeTruthy();
    const sessionCookie = Array.isArray(setCookieHeader) ? setCookieHeader[0].split(';')[0] : String(setCookieHeader).split(';')[0];

    // 1. Cookie-authenticated POST without Origin or X-Requested-With must be rejected with 403
    const blockedNoHeaders = await request(app)
      .post('/api/auth/logout')
      .set('Cookie', sessionCookie);
    expect(blockedNoHeaders.status).toBe(403);
    expect(blockedNoHeaders.body.code).toBe('CSRF_VALIDATION_FAILED');

    // 2. Cross-origin mutation must be rejected even when X-Requested-With is set
    const blockedCrossOrigin = await request(app)
      .post('/api/auth/logout')
      .set('Cookie', sessionCookie)
      .set('Origin', 'https://attacker.example.com')
      .set('X-Requested-With', 'XMLHttpRequest');
    expect(blockedCrossOrigin.status).toBe(403);
    expect(blockedCrossOrigin.body.code).toBe('CSRF_ORIGIN_MISMATCH');

    // 3. Same-origin / X-Requested-With cookie mutation succeeds
    const allowedMutation = await request(app)
      .post('/api/auth/logout')
      .set('Cookie', sessionCookie)
      .set('X-Requested-With', 'XMLHttpRequest');
    expect(allowedMutation.status).toBe(200);
  });

  it('locks /api/auth/demo-login to least-privilege Compliance Auditor regardless of client body', async () => {
    const loginRes = await request(app)
      .post('/api/auth/demo-login')
      .send({ memberId: 'usr-001', role: 'Global Update Administrator' });

    expect(loginRes.status).toBe(200);
    expect(loginRes.body.user.role).toBe('Compliance Auditor');

    const token = loginRes.body.token as string;
    const ringAttempt = await request(app)
      .post('/api/policies/rings')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'Unauthorized Ring', confirmed: true });
    expect(ringAttempt.status).toBe(403);

    const notifAttempt = await request(app)
      .patch('/api/notifications/notif-001/acknowledge')
      .set('Authorization', `Bearer ${token}`)
      .send({ acknowledged: true });
    expect(notifAttempt.status).toBe(403);
  });

  it('requires scrypt passcode claim + verification, enforces Separation of Duties, Idempotency-Key, and Rollback', async () => {
    const loginRes = await request(app).post('/api/auth/demo-login').send({});
    const auditorToken = loginRes.body.token as string;

    const claimRes = await request(app)
      .post('/api/auth/claim-admin')
      .set('Authorization', `Bearer ${auditorToken}`)
      .send({ passcode: TEST_ADMIN_PASSCODE });

    expect(claimRes.status).toBe(200);
    expect(claimRes.body.user.role).toBe('Global Update Administrator');
    const adminToken = claimRes.body.token as string;

    // Second claim attempt must be rejected
    const secondClaim = await request(app)
      .post('/api/auth/claim-admin')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ passcode: 'Another-Passcode-999' });
    expect(secondClaim.status).toBe(409);

    // Zod validation rejects malformed settings input
    const invalidSettings = await request(app)
      .patch('/api/system/settings')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ complianceSlaTargetPercent: 500 });
    expect(invalidSettings.status).toBe(400);
    expect(invalidSettings.body.code).toBe('VALIDATION_ERROR');

    // Disable read-only mode to test governed deployment & rollback
    await request(app)
      .patch('/api/system/settings')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ readOnlyDemoMode: false });

    // Submit Change Request
    const crRes = await request(app)
      .post('/api/change-requests')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        title: 'Test Change Request Governance',
        changeType: 'Modify Update Ring',
        targetPolicyId: 'ring-prod',
        targetPolicyName: 'Production Ring — General Fleet',
        deploymentGroup: 'Production',
        payload: { featureUpdateDeferralDays: 0 },
      });
    expect(crRes.status).toBe(201);
    const crId = crRes.body.changeRequest.id as string;

    // Self-approval must be blocked EVEN IF client tries to pass dualControlOverride: true
    const selfApproveBlocked = await request(app)
      .post(`/api/change-requests/${crId}/approve`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ decision: 'Approved', dualControlOverride: true });
    expect(selfApproveBlocked.status).toBe(403);
    expect(selfApproveBlocked.body.code).toBe('SEPARATION_OF_DUTIES');

    // A second, distinct Global Update Administrator must approve (Dual Control)
    const peerAdminSession = await createSessionForUser({
      id: 'usr-peer-admin-002',
      displayName: 'Peer Global Admin',
      email: 'peer-admin@contoso-th.com',
      role: 'Global Update Administrator',
      tenantName: 'Contoso Enterprise Thailand (Demo Tenant)',
      tenantId: '4f29a812-demo-4b7c-9e10-contosoth001',
      authMode: 'demo-session',
      scopes: ROLE_SCOPES['Global Update Administrator'],
    });
    const approveRes = await request(app)
      .post(`/api/change-requests/${crId}/approve`)
      .set('Authorization', `Bearer ${peerAdminSession.token}`)
      .send({ decision: 'Approved', notes: 'Approved by peer admin under dual control' });
    expect(approveRes.status).toBe(200);
    expect(approveRes.body.changeRequest.status).toBe('Approved');

    // Deploy without Idempotency-Key must be rejected with 400
    const deployMissingKey = await request(app)
      .post(`/api/change-requests/${crId}/deploy`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ confirmed: true });
    expect(deployMissingKey.status).toBe(400);
    expect(deployMissingKey.body.code).toBe('IDEMPOTENCY_KEY_REQUIRED');

    // Deploy with Idempotency-Key
    const idempKey = `idem-deploy-${Date.now()}`;
    const deployRes = await request(app)
      .post(`/api/change-requests/${crId}/deploy`)
      .set('Authorization', `Bearer ${adminToken}`)
      .set('Idempotency-Key', idempKey)
      .send({ confirmed: true });
    expect(deployRes.status).toBe(200);
    expect(deployRes.body.changeRequest.status).toBe('Deployed');

    // Replay same Idempotency-Key returns idempotentReplay without re-applying
    const replayRes = await request(app)
      .post(`/api/change-requests/${crId}/deploy`)
      .set('Authorization', `Bearer ${adminToken}`)
      .set('Idempotency-Key', idempKey)
      .send({ confirmed: true });
    expect(replayRes.status).toBe(200);
    expect(replayRes.body.idempotentReplay).toBe(true);

    // Rollback without Idempotency-Key must be rejected with 400
    const rollbackMissingKey = await request(app)
      .post(`/api/change-requests/${crId}/rollback`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ confirmed: true });
    expect(rollbackMissingKey.status).toBe(400);
    expect(rollbackMissingKey.body.code).toBe('IDEMPOTENCY_KEY_REQUIRED');

    // Reusing the deploy Idempotency-Key for rollback must be rejected with 409 conflict
    const rollbackConflictKey = await request(app)
      .post(`/api/change-requests/${crId}/rollback`)
      .set('Authorization', `Bearer ${adminToken}`)
      .set('Idempotency-Key', idempKey)
      .send({ confirmed: true });
    expect(rollbackConflictKey.status).toBe(409);
    expect(rollbackConflictKey.body.code).toBe('IDEMPOTENCY_KEY_CONFLICT');

    // Rollback with unique Idempotency-Key restores pre-change snapshot
    const rollbackKey = `idem-rollback-${Date.now()}`;
    const rollbackRes = await request(app)
      .post(`/api/change-requests/${crId}/rollback`)
      .set('Authorization', `Bearer ${adminToken}`)
      .set('Idempotency-Key', rollbackKey)
      .send({ confirmed: true });
    expect(rollbackRes.status).toBe(200);
    expect(rollbackRes.body.changeRequest.status).toBe('Rolled Back');

    // Replaying rollback with the same Idempotency-Key returns idempotentReplay
    const rollbackReplay = await request(app)
      .post(`/api/change-requests/${crId}/rollback`)
      .set('Authorization', `Bearer ${adminToken}`)
      .set('Idempotency-Key', rollbackKey)
      .send({ confirmed: true });
    expect(rollbackReplay.status).toBe(200);
    expect(rollbackReplay.body.idempotentReplay).toBe(true);

    // Re-enable read-only mode
    await request(app)
      .patch('/api/system/settings')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ readOnlyDemoMode: true });
  });

  it('blocks direct policy mutations in live Graph mode (governance mandatory)', async () => {
    const loginRes = await request(app).post('/api/auth/demo-login').send({});
    const elevateRes = await request(app)
      .post('/api/auth/elevate')
      .set('Authorization', `Bearer ${loginRes.body.token}`)
      .send({ passcode: TEST_ADMIN_PASSCODE, targetRole: 'Global Update Administrator' });
    expect(elevateRes.status).toBe(200);
    const adminToken = elevateRes.body.token as string;

    await request(app)
      .patch('/api/system/settings')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ readOnlyDemoMode: false });

    const prevSource = process.env.INTUNE_DATA_SOURCE;
    process.env.INTUNE_DATA_SOURCE = 'graph';
    try {
      const directRes = await request(app)
        .post('/api/policies/rings')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ name: 'Bypass Governance Ring', confirmed: true });
      expect(directRes.status).toBe(403);
      expect(directRes.body.code).toBe('GOVERNANCE_REQUIRED');
    } finally {
      if (prevSource === undefined) delete process.env.INTUNE_DATA_SOURCE;
      else process.env.INTUNE_DATA_SOURCE = prevSource;
      await request(app)
        .patch('/api/system/settings')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ readOnlyDemoMode: true });
    }
  });

  it('disables demo-login and rejects missing SESSION_SECRET when NODE_ENV=production', async () => {
    const prevEnv = process.env.NODE_ENV;
    const prevSecret = process.env.SESSION_SECRET;
    process.env.NODE_ENV = 'production';
    delete process.env.SESSION_SECRET;

    try {
      expect(isSessionSecretValidForProduction()).toBe(false);
      const res = await request(app).post('/api/auth/demo-login').send({});
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('DEMO_AUTH_DISABLED');

      await expect(
        createSessionForUser({
          id: 'u1',
          displayName: 'Test',
          email: 't@contoso.com',
          role: 'Compliance Auditor',
          tenantName: 'Tenant',
          tenantId: 't1',
          authMode: 'entra-id-oauth',
          scopes: ROLE_SCOPES['Compliance Auditor'],
        })
      ).rejects.toThrow(/SESSION_SECRET/);
    } finally {
      process.env.NODE_ENV = prevEnv;
      if (prevSecret === undefined) delete process.env.SESSION_SECRET;
      else process.env.SESSION_SECRET = prevSecret;
    }
  });

  it('exposes liveness/readiness probes, enforces Helmet & RateLimit headers, and restricts /api/metrics & telemetry', async () => {
    const liveRes = await request(app).get('/api/health/live');
    expect(liveRes.status).toBe(200);
    expect(liveRes.body.status).toBe('alive');
    expect(liveRes.headers['x-content-type-options']).toBe('nosniff');
    expect(liveRes.headers['x-powered-by']).toBeUndefined();
    expect(liveRes.headers['ratelimit-policy']).toBeTruthy();

    const readyRes = await request(app).get('/api/health/ready');
    expect(readyRes.status).toBe(200);
    expect(readyRes.body.status).toBe('ready');

    // Unauthenticated /api/metrics and /api/system/telemetry must be blocked
    const unauthMetrics = await request(app).get('/api/metrics');
    expect(unauthMetrics.status).toBe(401);

    const loginRes = await request(app).post('/api/auth/demo-login').send({});
    const auditorToken = loginRes.body.token as string;
    const auditorMetrics = await request(app)
      .get('/api/metrics')
      .set('Authorization', `Bearer ${auditorToken}`);
    expect(auditorMetrics.status).toBe(403);

    // Elevate to Global Update Administrator
    const elevRes = await request(app)
      .post('/api/auth/elevate')
      .set('Authorization', `Bearer ${auditorToken}`)
      .send({ passcode: TEST_ADMIN_PASSCODE, targetRole: 'Global Update Administrator' });
    const adminToken = elevRes.body.token as string;

    const adminMetrics = await request(app)
      .get('/api/metrics')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminMetrics.status).toBe(200);
    expect(adminMetrics.text).toContain('intune_um_http_requests_total');

    const telemetryRes = await request(app)
      .get('/api/system/telemetry')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(telemetryRes.status).toBe(200);
    expect(telemetryRes.body.telemetry.httpRequestsTotal).toBeGreaterThan(0);

    // Verify scrape token path for Prometheus scraper
    process.env.METRICS_SCRAPE_TOKEN = 'prom-scrape-secret-token-xyz';
    try {
      const scrapeRes = await request(app)
        .get('/api/metrics')
        .set('Authorization', 'Bearer prom-scrape-secret-token-xyz');
      expect(scrapeRes.status).toBe(200);
      expect(scrapeRes.text).toContain('intune_um_managed_devices_count');
    } finally {
      delete process.env.METRICS_SCRAPE_TOKEN;
    }
  });

  it('streams filtered CSV reports and audit trail exports', async () => {
    const loginRes = await request(app).post('/api/auth/demo-login').send({});
    const token = loginRes.body.token as string;

    const filteredCsv = await request(app)
      .get('/api/reports/export?type=compliance&format=csv&deploymentGroup=Pilot')
      .set('Authorization', `Bearer ${token}`);
    expect(filteredCsv.status).toBe(200);
    expect(filteredCsv.headers['content-type']).toContain('text/csv');
    expect(filteredCsv.text).toContain('Pilot');
    expect(filteredCsv.text).not.toContain(',Critical Systems,');

    const auditCsv = await request(app)
      .get('/api/reports/export?type=audit&format=csv')
      .set('Authorization', `Bearer ${token}`);
    expect(auditCsv.status).toBe(200);
    expect(auditCsv.text).toContain('Event ID');
    expect(auditCsv.text).toContain('Actor Email');
  });
});
