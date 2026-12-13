import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApiApp } from '../../server.ts';
import { mockStore } from '../../server/data/mockIntuneStore.ts';
import { discoverMigrations } from '../../server/db/migrate.ts';
import { createSessionForUser, ROLE_SCOPES } from '../../server/middleware/auth.ts';
import { normalizeGraphDevice } from '../../server/services/syncWorker.ts';

describe('R4.0 Data Integrity & Hardware Readiness Suite (P0 / P1)', () => {
  const envBackup = { ...process.env };
  const snapshotDevices = structuredClone(mockStore.devices);

  beforeEach(() => {
    vi.restoreAllMocks();
    mockStore.devices = structuredClone(snapshotDevices);
  });

  afterEach(() => {
    mockStore.devices = structuredClone(snapshotDevices);
    for (const key of Object.keys(process.env)) {
      if (!(key in envBackup)) delete process.env[key];
    }
    Object.assign(process.env, envBackup);
  });

  it('R4.0.1: treats missing or invalid osVersion as Unknown instead of fabricating Windows 11 23H2', () => {
    const missingOs = normalizeGraphDevice(
      {
        id: 'r4-no-os',
        deviceName: 'NO-OS-PC',
        complianceState: 'compliant',
        lastSyncDateTime: new Date().toISOString(),
      },
      90
    );

    expect(missingOs.windowsEdition).toBe('Unknown');
    expect(missingOs.windowsVersion).toBe('Unknown');
    expect(missingOs.osBuild).toBe('Unknown');
    expect(missingOs.targetVersion).toBe('Unassigned');
    expect(missingOs.securityState).toBe('Unknown build');
    expect(missingOs.updateStatus).toBe('Unknown');
    expect(missingOs.complianceStatus).toBe('Unknown');

    const malformedOs = normalizeGraphDevice(
      {
        id: 'r4-bad-os',
        deviceName: 'BAD-OS-PC',
        osVersion: 'invalid-build',
        complianceState: 'compliant',
        lastSyncDateTime: new Date().toISOString(),
      },
      90
    );

    expect(malformedOs.windowsEdition).toBe('Unknown');
    expect(malformedOs.windowsVersion).toBe('Unknown');
    expect(malformedOs.osBuild).toBe('invalid-build');
  });

  it('R4.0.2: treats missing or invalid lastSyncDateTime as null / Unknown instead of current timestamp', () => {
    const missingSync = normalizeGraphDevice(
      {
        id: 'r4-no-sync',
        deviceName: 'NO-SYNC-PC',
        osVersion: '10.0.26100.3476',
        complianceState: 'compliant',
      },
      90
    );

    expect(missingSync.lastCheckIn).toBeNull();
    expect(missingSync.daysSinceCheckIn).toBeNull();
    expect(missingSync.complianceStatus).toBe('Unknown');
    expect(missingSync.updateStatus).toBe('Unknown');

    const invalidSync = normalizeGraphDevice(
      {
        id: 'r4-bad-sync',
        deviceName: 'BAD-SYNC-PC',
        osVersion: '10.0.26100.3476',
        complianceState: 'compliant',
        lastSyncDateTime: 'not-a-timestamp',
      },
      90
    );

    expect(invalidSync.lastCheckIn).toBeNull();
    expect(invalidSync.daysSinceCheckIn).toBeNull();
    expect(invalidSync.complianceStatus).toBe('Unknown');
  });

  it('R4.0.3: preserves tri-state BitLocker status (Encrypted, Not Encrypted, Unknown)', () => {
    const base = {
      osVersion: '10.0.26100.3476',
      complianceState: 'compliant',
      lastSyncDateTime: new Date().toISOString(),
    };

    const unknownEnc = normalizeGraphDevice({ id: 'r4-enc-unk', ...base }, 90);
    expect(unknownEnc.bitLockerEncrypted).toBeNull();
    expect(unknownEnc.bitLockerStatus).toBe('Unknown');

    const notEnc = normalizeGraphDevice({ id: 'r4-enc-no', ...base, isEncrypted: false }, 90);
    expect(notEnc.bitLockerEncrypted).toBe(false);
    expect(notEnc.bitLockerStatus).toBe('Not Encrypted');

    const yesEnc = normalizeGraphDevice({ id: 'r4-enc-yes', ...base, isEncrypted: true }, 90);
    expect(yesEnc.bitLockerEncrypted).toBe(true);
    expect(yesEnc.bitLockerStatus).toBe('Encrypted');
  });

  it('R4.0.4: assigns unmapped devices to Unassigned instead of Production and excludes them from Production counts', () => {
    const unmapped = normalizeGraphDevice(
      {
        id: 'r4-unassigned',
        deviceName: 'UNMAPPED-01',
        osVersion: '10.0.26100.3476',
        complianceState: 'compliant',
        lastSyncDateTime: new Date().toISOString(),
      },
      90
    );

    expect(unmapped.deploymentGroup).toBe('Unassigned');
    expect(unmapped.deploymentGroupId).toBe('');
    expect(unmapped.ringName).toBe('Unassigned');
  });

  it('R4.0.5 (P1): does not mark Windows 10 22H2 devices as Windows 11 eligible without verified hardware readiness', () => {
    const unassessedWin10 = normalizeGraphDevice(
      {
        id: 'r4-w10-unk',
        deviceName: 'W10-UNASSESSED',
        osVersion: '10.0.19045.5487',
        complianceState: 'compliant',
        lastSyncDateTime: new Date().toISOString(),
      },
      90
    );

    expect(unassessedWin10.windowsEdition).toBe('Windows 10 Enterprise');
    expect(unassessedWin10.windowsVersion).toBe('22H2');
    expect(unassessedWin10.windows11Eligible).toBeNull();
    expect(unassessedWin10.hardwareReadiness.status).toBe('Unknown');
    expect(unassessedWin10.hardwareReadiness.tpmStatus).toBe('Unknown');

    const failingHardwareWin10 = normalizeGraphDevice(
      {
        id: 'r4-w10-fail',
        deviceName: 'W10-NO-TPM',
        osVersion: '10.0.19045.5487',
        complianceState: 'compliant',
        lastSyncDateTime: new Date().toISOString(),
        tpmSpecificationVersion: '1.2',
        secureBootEnabled: false,
        physicalMemoryInBytes: 4 * 1024 ** 3,
        freeStorageSpaceInBytes: 40 * 1024 ** 3,
      },
      90
    );

    expect(failingHardwareWin10.windows11Eligible).toBe(false);
    expect(failingHardwareWin10.hardwareReadiness.status).toBe('Not Eligible');
    expect(failingHardwareWin10.hardwareReadiness.tpmStatus).toBe('TPM Missing / Unsupported');
    expect(failingHardwareWin10.hardwareReadiness.secureBootStatus).toBe('Disabled');

    const capableWin10 = normalizeGraphDevice(
      {
        id: 'r4-w10-ok',
        deviceName: 'W10-READY',
        osVersion: '10.0.19045.5487',
        complianceState: 'compliant',
        lastSyncDateTime: new Date().toISOString(),
        tpmSpecificationVersion: '2.0',
        secureBootEnabled: true,
        cpuCompatible: true,
        physicalMemoryInBytes: 16 * 1024 ** 3,
        freeStorageSpaceInBytes: 128 * 1024 ** 3,
      },
      90
    );

    expect(capableWin10.windows11Eligible).toBe(true);
    expect(capableWin10.hardwareReadiness.status).toBe('Eligible');
    expect(capableWin10.hardwareReadiness.tpmStatus).toBe('TPM 2.0 Verified');
    expect(capableWin10.hardwareReadiness.ramGb).toBe(16);
    expect(capableWin10.hardwareReadiness.storageFreeGb).toBe(128);
  });

  it('R4.0 Dashboard, Compliance, Groups & Reports accurately separate Unknown/Unassigned telemetry', async () => {
    process.env.INTUNE_DATA_SOURCE = 'mock';
    delete process.env.DATABASE_URL;

    const unknownDev = normalizeGraphDevice(
      {
        id: 'dev-r4-unknown',
        deviceName: 'UNKNOWN-EDGE-01',
        complianceState: 'unknown',
      },
      90
    );
    mockStore.devices = [unknownDev];

    const app = createApiApp();
    const admin = await createSessionForUser({
      id: 'usr-r4-admin',
      displayName: 'R4 Admin',
      email: 'r4@contoso.com',
      role: 'Global Update Administrator',
      tenantName: 'Test',
      tenantId: 't1',
      authMode: 'entra-id-oauth',
      scopes: ROLE_SCOPES['Global Update Administrator'],
    });

    const [overviewRes, complianceRes, groupsRes, versionsReportRes] = await Promise.all([
      request(app).get('/api/dashboard/overview').set('Authorization', `Bearer ${admin.token}`),
      request(app).get('/api/compliance').set('Authorization', `Bearer ${admin.token}`),
      request(app).get('/api/groups').set('Authorization', `Bearer ${admin.token}`),
      request(app).get('/api/reports/preview?type=versions').set('Authorization', `Bearer ${admin.token}`),
    ]);

    expect(overviewRes.status).toBe(200);
    expect(overviewRes.body.kpis.totalDevices).toBe(1);
    expect(overviewRes.body.kpis.unknownDevices).toBe(1);
    expect(overviewRes.body.kpis.unassignedGroupDevices).toBe(1);
    expect(overviewRes.body.kpis.compliantDevices).toBe(0);
    expect(overviewRes.body.kpis.win11EligibleCount).toBe(0);
    expect(overviewRes.body.versionDistribution).toEqual([{ version: 'Unknown OS', count: 1, percent: 100 }]);
    const onTargetEntry = overviewRes.body.featureCompliance.find((x: { name: string }) => x.name === 'On Target Version');
    const telemetryUnknownEntry = overviewRes.body.featureCompliance.find(
      (x: { name: string }) => x.name === 'Telemetry Unknown'
    );
    expect(onTargetEntry.value).toBe(0);
    expect(telemetryUnknownEntry.value).toBe(1);

    expect(complianceRes.status).toBe(200);
    expect(complianceRes.body.summary.unknownCount).toBe(1);
    expect(complianceRes.body.summary.staleCount).toBe(0);

    // Unassigned device must NOT inflate Production group count
    expect(groupsRes.status).toBe(200);
    const prodGroup = groupsRes.body.groups.find((g: { tier: string }) => g.tier === 'Production');
    expect(prodGroup.deviceCount).toBe(0);

    expect(versionsReportRes.status).toBe(200);
    expect(versionsReportRes.body.rows[0]['BitLocker Status']).toBe('Unknown');
    expect(versionsReportRes.body.rows[0]['Windows 11 Eligible']).toBe('Unknown');
    expect(versionsReportRes.body.rows[0]['TPM Status']).toBe('Unknown');

    // Verify 004_r4_data_integrity.sql exists cleanly
    const migs = discoverMigrations();
    expect(migs.some((m) => m.filename === '004_r4_data_integrity.sql')).toBe(true);
  });
});
