import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { apiClient, setStaticDemoMode } from '../../src/services/apiClient.ts';

describe('static demo data is internally consistent', () => {
  beforeAll(() => setStaticDemoMode(true));
  afterAll(() => setStaticDemoMode(false));

  it('group totals add up to the device list', async () => {
    const { kpis, ringSummaries } = await apiClient.getDashboardOverview();
    const { devices } = await apiClient.getDevices();
    expect(ringSummaries.reduce((sum, g) => sum + g.deviceCount, 0)).toBe(kpis.totalDevices);
    expect(kpis.totalDevices).toBe(devices.length);
    for (const g of ringSummaries) {
      const members = devices.filter((d) => d.deploymentGroup === g.tier);
      expect(g.deviceCount).toBe(members.length);
      expect(g.upToDateCount).toBe(members.filter((d) => d.updateStatus === 'Up to date').length);
      expect(g.failedCount).toBe(members.filter((d) => d.updateStatus === 'Failed').length);
    }
  });

  it('the Win 11 eligible card counts only Windows 10 devices, like the server', async () => {
    const { kpis } = await apiClient.getDashboardOverview();
    const { devices } = await apiClient.getDevices();
    const expected = devices.filter((d) => d.windowsEdition.startsWith('Windows 10') && d.windows11Eligible === true).length;
    expect(kpis.win11EligibleCount).toBe(expected);
    expect(kpis.win11EligibleCount).toBeLessThan(kpis.totalDevices);
  });

  it('alert and policy counts never exceed the devices in their group', async () => {
    const { devices } = await apiClient.getDevices();
    const inTier = (tier: string) => devices.filter((d) => d.deploymentGroup === tier).length;
    const { recentAlerts } = await apiClient.getDashboardOverview();
    const conflict = recentAlerts.find((a) => a.category === 'Policy Conflict');
    expect(conflict?.affectedCount).toBe(inTier('Production'));

    const policies = await apiClient.getPolicies();
    for (const p of policies.featurePolicies) {
      expect(p.succeededCount + p.inProgressCount + p.failedCount).toBeLessThanOrEqual(inTier(p.deploymentGroup));
    }
    for (const p of policies.qualityPolicies) {
      expect(p.installedCount + p.pendingCount + p.failedCount).toBeLessThanOrEqual(inTier(p.deploymentGroup));
    }
  });
});

describe('dashboard charts', () => {
  it('shows whole device counts on the version distribution axis', () => {
    const source = readFileSync(new URL('../../src/components/DashboardView.tsx', import.meta.url), 'utf8');
    expect(source).toMatch(/<XAxis type="number" allowDecimals=\{false\}/);
  });
});
