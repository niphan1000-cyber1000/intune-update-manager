import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { repository } from '../../server/db/repository.ts';
import { graphClient } from '../../server/services/graphClient.ts';
import { buildRequiredRevisions, evaluatePatchLevel } from '../../server/services/patchLevel.ts';
import { runGraphSync } from '../../server/services/syncWorker.ts';

const revision = (buildNumber: number, updateBuildRevision: number, releaseDateTime: string, hotpatch = false) => ({
  releaseDateTime,
  isHotpatchUpdate: hotpatch,
  osBuild: { majorVersion: 10, minorVersion: 0, buildNumber, updateBuildRevision },
});
// Shape follows the /beta catalog response documented by Microsoft.
const entry = (classification: string, ...productRevisions: ReturnType<typeof revision>[]) => ({
  qualityUpdateClassification: classification,
  releaseDateTime: productRevisions[0].releaseDateTime,
  productRevisions,
});

describe('Patch level from the Windows Update catalog', () => {
  const now = Date.parse('2026-12-17T00:00:00Z');
  const required = buildRequiredRevisions(
    [
      entry('security', revision(22631, 5000, '2026-12-15T00:00:00Z')), // released 2 days ago: not due yet
      entry('nonSecurity', revision(22631, 4900, '2026-11-25T00:00:00Z')), // preview
      entry('security', revision(22631, 4800, '2026-12-08T00:00:00Z')),
      entry('security', revision(22631, 4700, '2026-11-10T00:00:00Z')),
      entry('security', revision(26100, 3000, '2026-12-08T00:00:00Z'), revision(26100, 2900, '2026-12-08T00:00:00Z', true)),
    ],
    now
  );

  it.each([
    ['10.0.22631.4800', 'Up to date'],
    ['10.0.22631.5000', 'Up to date'],
    ['10.0.22631.4700', 'Pending install'],
    ['10.0.26100.3000', 'Up to date'],
    ['10.0.26100.2900', 'Up to date'], // hotpatched
    ['10.0.26100.2950', 'Pending install'],
    ['10.0.99999.1', 'Unknown'],
    ['Unknown', 'Unknown'],
  ])('rates build %s as %s', (build, expected) => {
    expect(evaluatePatchLevel(build, required)).toBe(expected);
  });

  describe('during a Graph sync', () => {
    const envBackup = { ...process.env };
    let catalog: unknown[] = [];
    let delta: unknown[] = [];

    beforeEach(() => {
      graphClient._resetForTest();
      Object.assign(process.env, {
        INTUNE_DATA_SOURCE: 'graph',
        ENABLE_WUFB_DS_BETA: 'true',
        AZURE_TENANT_ID: '11111111-2222-3333-4444-555555555555',
        AZURE_CLIENT_ID: '66666666-2222-3333-4444-555555555555',
        AZURE_CLIENT_SECRET: 'test-only-secret-value-000000000000',
      });
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL) => {
          const url = String(input);
          const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
          if (url.includes('login.microsoftonline.com')) return json({ access_token: 't', expires_in: 3600 });
          if (url.includes('/catalog/entries')) return json({ value: catalog });
          if (url.includes('/managedDevices/delta')) {
            return json({ value: delta, '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/deviceManagement/managedDevices/delta?$deltatoken=x' });
          }
          return json({ value: [] });
        })
      );
    });

    afterEach(async () => {
      vi.unstubAllGlobals();
      await repository.setSyncDeltaLink('managedDevices', null);
      for (const key of Object.keys(process.env)) if (!(key in envBackup)) delete process.env[key];
      Object.assign(process.env, envBackup);
    });

    it('rates synced devices and re-rates unchanged ones after a new release', async () => {
      const status = async () => (await repository.listDevices()).find((d) => d.id === 'patch-dev')?.updateStatus;
      delta = [{ id: 'patch-dev', operatingSystem: 'Windows', osVersion: '10.0.22631.4700', lastSyncDateTime: new Date().toISOString() }];
      catalog = [entry('security', revision(22631, 4700, '2026-01-13T00:00:00Z'))];
      expect((await runGraphSync('Initial Full')).status).not.toBe('Failed');
      expect(await status()).toBe('Up to date');

      delta = []; // the device did not change
      catalog = [entry('security', revision(22631, 4800, '2026-02-10T00:00:00Z'))];
      await runGraphSync('Manual');
      expect(await status()).toBe('Pending install');
    });
  });
});
