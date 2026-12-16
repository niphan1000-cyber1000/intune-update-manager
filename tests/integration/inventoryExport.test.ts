import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApiApp } from '../../server.ts';

describe('Device inventory CSV export', () => {
  const app = createApiApp();

  it('returns the inventory report with the same rows as the filtered device list', async () => {
    const login = await request(app).post('/api/auth/demo-login').send({});
    const auth = { Authorization: `Bearer ${login.body.token}` };
    const query = { search: 'fin', deploymentGroup: 'Production' };

    const list = await request(app).get('/api/devices').query(query).set(auth);
    const csv = await request(app)
      .get('/api/reports/export')
      .query({ ...query, type: 'inventory', format: 'csv' })
      .set(auth);

    expect(csv.headers['content-disposition']).toContain('Device_Inventory_Report');
    expect(list.body.filteredCount).toBeGreaterThan(0);
    expect(list.body.filteredCount).toBeLessThan(list.body.totalCount);
    const rows = csv.text.trim().split('\r\n').slice(1);
    expect(rows.map((r) => r.split(',')[0]).sort()).toEqual(
      list.body.devices.map((d: { deviceName: string }) => d.deviceName).sort()
    );
  });
});
