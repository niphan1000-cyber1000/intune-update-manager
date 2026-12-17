import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApiApp } from '../../server.ts';

describe('Editing an existing update ring', () => {
  const app = createApiApp();
  const PASSCODE = 'Enterprise-Test-Passcode-2026!';

  async function adminToken() {
    const login = await request(app).post('/api/auth/demo-login').send({});
    const claimed = await request(app)
      .post('/api/auth/claim-admin')
      .set('Authorization', `Bearer ${login.body.token}`)
      .send({ passcode: PASSCODE });
    expect(claimed.status).toBe(200);
    return claimed.body.token as string;
  }

  it('rejects change requests with out-of-range or unknown ring settings', async () => {
    const token = await adminToken();
    const send = (payload: Record<string, unknown>) =>
      request(app)
        .post('/api/change-requests')
        .set('Authorization', `Bearer ${token}`)
        .send({
          title: 'Tweak ring',
          changeType: 'Modify Update Ring',
          targetPolicyId: 'ring-prod',
          targetPolicyName: 'Production Ring',
          deploymentGroup: 'Production',
          payload,
        });

    for (const bad of [{ qualityUpdateDeferralDays: 31 }, { gracePeriodDays: -1 }, { hacked: true }, {}]) {
      const res = await send(bad);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('INVALID_RING_PAYLOAD');
    }
  });
});
