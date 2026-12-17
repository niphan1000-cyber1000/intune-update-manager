import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApiApp } from '../../server.ts';

describe('Device inventory paging and sorting', () => {
  const app = createApiApp();

  const list = async (query: Record<string, string>) => {
    const login = await request(app).post('/api/auth/demo-login').send({});
    const res = await request(app)
      .get('/api/devices')
      .query(query)
      .set({ Authorization: `Bearer ${login.body.token}` });
    expect(res.status).toBe(200);
    return res.body;
  };
  const names = (body: { devices: { deviceName: string }[] }) => body.devices.map((d) => d.deviceName);

  it('returns every row when pageSize is not sent', async () => {
    const body = await list({});
    expect(body.devices).toHaveLength(body.totalCount);
    expect(body.totalPages).toBe(1);
  });

  it('splits the sorted list into pages with no gaps or repeats', async () => {
    const all = names(await list({ sort: 'deviceName' }));
    const first = await list({ sort: 'deviceName', pageSize: '10' });
    const collected = names(first);
    for (let page = 2; page <= first.totalPages; page++) {
      collected.push(...names(await list({ sort: 'deviceName', pageSize: '10', page: String(page) })));
    }
    expect(collected).toEqual(all);
    expect(all).toEqual([...all].sort((a, b) => a.localeCompare(b, 'en', { numeric: true })));
  });

  it('reverses the order and clamps a page past the end', async () => {
    const asc = names(await list({ sort: 'deviceName' }));
    expect(names(await list({ sort: 'deviceName', dir: 'desc' }))).toEqual([...asc].reverse());
    const last = await list({ pageSize: '10', page: '999' });
    expect(last.page).toBe(last.totalPages);
    expect(last.devices.length).toBeGreaterThan(0);
  });

  it('pages within the filtered rows', async () => {
    const body = await list({ deploymentGroup: 'Production', pageSize: '5' });
    expect(body.devices).toHaveLength(5);
    expect(body.filteredCount).toBeLessThan(body.totalCount);
    expect(body.totalPages).toBe(Math.ceil(body.filteredCount / 5));
  });
});
