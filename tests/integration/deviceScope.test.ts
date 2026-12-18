import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApiApp } from '../../server.ts';
import { mockStore } from '../../server/data/mockIntuneStore.ts';
import { repository } from '../../server/db/repository.ts';
import type { DeviceScope, ManagedWindowsDevice } from '../../server/types.ts';

describe('Accounts limited to part of the device fleet', () => {
  const app = createApiApp();
  const PASSCODE = 'Enterprise-Test-Passcode-2026!';
  let savedMembers: unknown[];
  const savedReadOnly = mockStore.settings.readOnlyDemoMode;

  beforeEach(() => {
    savedMembers = structuredClone(mockStore.rbacMembers);
  });
  afterEach(() => {
    mockStore.settings.readOnlyDemoMode = savedReadOnly;
    mockStore.rbacMembers.splice(0, mockStore.rbacMembers.length, ...(savedMembers as typeof mockStore.rbacMembers));
  });

  /** The demo login is the Compliance Auditor record, so setting its scope limits that session. */
  async function auditorToken(scope: DeviceScope | null) {
    const auditor = mockStore.rbacMembers.find((m) => m.role === 'Compliance Auditor')!;
    auditor.deviceScope = scope;
    const login = await request(app).post('/api/auth/demo-login').send({});
    return login.body.token as string;
  }
  const get = (token: string, path: string, query: Record<string, string> = {}) =>
    request(app).get(`/api/${path}`).query(query).set('Authorization', `Bearer ${token}`);

  const allDevices = (): ManagedWindowsDevice[] => mockStore.devices;
  const financeScope: DeviceScope = { categories: ['finance'] }; // matching ignores case

  it('lists only devices in scope and counts only those', async () => {
    const token = await auditorToken(financeScope);
    const res = await get(token, 'devices');
    const finance = allDevices().filter((d) => d.department === 'Finance');
    expect(finance.length).toBeGreaterThan(0);
    expect(finance.length).toBeLessThan(allDevices().length);
    expect(res.body.devices.map((d: ManagedWindowsDevice) => d.deviceName).sort()).toEqual(
      finance.map((d) => d.deviceName).sort()
    );
    expect(res.body.totalCount).toBe(finance.length);
  });

  it('answers 404 for a device outside scope, whether or not it exists', async () => {
    const token = await auditorToken(financeScope);
    const outside = allDevices().find((d) => d.department !== 'Finance')!;
    const inside = allDevices().find((d) => d.department === 'Finance')!;
    expect((await get(token, `devices/${outside.id}`)).status).toBe(404);
    expect((await get(token, `devices/${inside.id}`)).status).toBe(200);
  });

  it('limits every report type and refuses the audit report', async () => {
    const token = await auditorToken(financeScope);
    const inFinance = new Set(allDevices().filter((d) => d.department === 'Finance').map((d) => d.deviceName));
    for (const type of ['inventory', 'compliance', 'failed', 'versions', 'history']) {
      const res = await get(token, 'reports/preview', { type });
      expect(res.status).toBe(200);
      for (const row of res.body.rows) expect(inFinance.has(row['Device Name'])).toBe(true);
    }
    expect((await get(token, 'reports/preview', { type: 'audit' })).status).toBe(403);
    expect((await get(token, 'reports/export', { type: 'audit', format: 'csv' })).status).toBe(403);
  });

  it('computes dashboard, compliance and group totals from in-scope devices only', async () => {
    const token = await auditorToken(financeScope);
    const finance = allDevices().filter((d) => d.department === 'Finance');
    const dashboard = await get(token, 'dashboard/overview');
    expect(dashboard.body.kpis.totalDevices).toBe(finance.length);
    expect(dashboard.body.kpis.activeAlertsCount).toBe(0);
    expect(dashboard.body.recentAlerts).toEqual([]);
    expect(dashboard.body.policyConflicts).toEqual([]);
    expect(dashboard.body.deploymentTrends.length).toBeLessThanOrEqual(1);
    expect((await get(token, 'compliance')).body.summary.totalDevices).toBe(finance.length);

    const groups = (await get(token, 'groups')).body.groups as { deviceCount: number; devices: unknown[] }[];
    expect(groups.reduce((sum, g) => sum + g.deviceCount, 0)).toBe(finance.length);
    expect(groups.every((g) => g.devices.length === g.deviceCount)).toBe(true);
    expect(dashboard.body.ringSummaries.reduce((s: number, g: { deviceCount: number }) => s + g.deviceCount, 0)).toBe(
      finance.length
    );
  });

  it('hides fleet-wide pages and totals', async () => {
    const token = await auditorToken(financeScope);
    expect((await get(token, 'notifications')).body.notifications).toEqual([]);
    for (const path of ['policies', 'change-requests', 'audit-logs']) {
      const res = await get(token, path);
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('SCOPE_LIMITED');
    }
    const sync = (await get(token, 'sync/status')).body.sync;
    expect(sync.countsHidden).toBe(true);
    expect(sync.recentJobs.every((j: { devicesSynced: number }) => j.devicesSynced === 0)).toBe(true);
  });

  it('is read-only for every state-changing call, and records the attempt', async () => {
    const token = await auditorToken(financeScope);
    const res = await request(app)
      .patch('/api/system/settings')
      .set('Authorization', `Bearer ${token}`)
      .send({ staleDeviceThresholdDays: 30 });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('SCOPE_LIMITED_READ_ONLY');
    const logs = await repository.listAuditLogs();
    expect(logs.some((l) => l.action.startsWith('Blocked PATCH') && l.result === 'Denied (RBAC)')).toBe(true);
  });

  it('shows nothing for an empty scope or one that cannot be read, and never matches Unassigned', async () => {
    for (const scope of [{ categories: [] }, { groupIds: [] }, { categories: ['Unassigned'] }]) {
      const res = await get(await auditorToken(scope), 'devices');
      expect(res.body.devices).toEqual([]);
      expect(res.body.totalCount).toBe(0);
    }
    const garbled = await get(await auditorToken('everything' as unknown as DeviceScope), 'devices');
    expect(garbled.body.devices).toEqual([]);
  });

  it('requires both category and group to match when both are set', async () => {
    const sample = allDevices().find((d) => d.department === 'Finance' && d.deploymentGroupId)!;
    const both = await get(
      await auditorToken({ categories: ['Finance'], groupIds: [sample.deploymentGroupId!] }),
      'devices'
    );
    expect(both.body.devices.length).toBeGreaterThan(0);
    for (const d of both.body.devices) {
      expect(d.department).toBe('Finance');
      expect(d.deploymentGroupId).toBe(sample.deploymentGroupId);
    }
    const none = await get(await auditorToken({ categories: ['Finance'], groupIds: ['grp-does-not-exist'] }), 'devices');
    expect(none.body.devices).toEqual([]);
  });

  it('leaves accounts without a scope unchanged', async () => {
    const res = await get(await auditorToken(null), 'devices');
    expect(res.body.totalCount).toBe(allDevices().length);
    expect((await get(await auditorToken(null), 'policies')).status).toBe(200);
  });

  it('lets an administrator set a scope, but not on administrators or on themselves', async () => {
    const login = await request(app).post('/api/auth/demo-login').send({});
    const claimed = await request(app)
      .post('/api/auth/claim-admin')
      .set('Authorization', `Bearer ${login.body.token}`)
      .send({ passcode: PASSCODE });
    expect(claimed.status).toBe(200);
    const admin = { Authorization: `Bearer ${claimed.body.token}` };
    // Sandbox writes stay blocked until write mode is unlocked, exactly as for role changes.
    await request(app).patch('/api/system/settings').set(admin).send({ readOnlyDemoMode: false });
    const setScope = (id: string, deviceScope: unknown) =>
      request(app).patch(`/api/admin/rbac/${id}/device-scope`).set(admin).send({ deviceScope, confirmed: true });

    const operator = mockStore.rbacMembers.find((m) => m.role === 'Intune Policy Operator')!;
    const ok = await setScope(operator.id, { categories: ['Finance'] });
    expect(ok.status).toBe(200);
    expect(ok.body.member.deviceScope).toEqual({ categories: ['Finance'] });
    expect(operator.deviceScope).toEqual({ categories: ['Finance'] });

    expect((await setScope(operator.id, { categories: 'Finance' })).status).toBe(400);
    expect((await setScope(operator.id, { somethingElse: [] })).status).toBe(400);

    const globalAdmin = mockStore.rbacMembers.find(
      (m) => m.role === 'Global Update Administrator' && m.id !== operator.id
    );
    if (globalAdmin) expect((await setScope(globalAdmin.id, { categories: ['Finance'] })).status).toBeGreaterThanOrEqual(400);

    expect((await setScope(operator.id, null)).body.member.deviceScope).toBeNull();
  });

  it('keeps a scope when the directory sync refreshes the member', async () => {
    const member = await repository.upsertEntraRbacMember({
      oid: 'scope-test-oid',
      displayName: 'Scope Tester',
      email: 'scope.tester@example.com',
      role: 'Compliance Auditor',
      syncSource: 'Entra Graph Sync',
    });
    await repository.updateRbacMemberDeviceScope(member.id, { categories: ['Finance'] });
    const again = await repository.upsertEntraRbacMember({
      oid: 'scope-test-oid',
      displayName: 'Scope Tester',
      email: 'scope.tester@example.com',
      role: 'Intune Policy Operator',
      syncSource: 'Entra Graph Sync',
    });
    expect(again.role).toBe('Intune Policy Operator');
    expect(again.deviceScope).toEqual({ categories: ['Finance'] });
  });
});
