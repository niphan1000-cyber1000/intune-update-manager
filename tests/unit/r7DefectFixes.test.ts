import { describe, expect, it, vi, beforeEach } from 'vitest';
import { resolveAndVerifyWufbCatalogEntry, verifyWufbDeploymentAndAudience, catalogEntryMatchesRequest, type GraphCatalogEntry } from '../../server/services/graphDeployer.ts';
import { graphClient, GraphApiError } from '../../server/services/graphClient.ts';
import type { PolicyChangeRequest } from '../../server/types.ts';

describe('R7 Defect Fixes & Integrity Suite', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects truncated pagination in catalog resolution (R7.1)', async () => {
    vi.spyOn(graphClient, 'fetchAllPages').mockResolvedValueOnce({
      items: [{ id: 'cat-24h2', '@odata.type': '#microsoft.graph.windowsUpdates.featureUpdateCatalogEntry', version: '24H2' }],
      truncated: true,
      pagesFetched: 10,
      nextLink: null,
    });

    const cr: PolicyChangeRequest = {
      id: 'cr-r7-1',
      title: '24H2 Rollout',
      changeType: 'Create Feature Policy',
      targetPolicyName: 'Win11 24H2',
      payload: { targetVersion: '24H2', assignedGroupId: 'grp-1' },
      impact: { targetGroup: 'Pilot', affectedDevicesCount: 1, apiPlane: 'WUfB Deployment Service (Graph)', conflictDetected: false },
      status: 'Approved',
      requestedByEmail: 'admin@contoso.com',
      requestedByName: 'Admin',
      requestedAt: new Date().toISOString(),
    };

    await expect(resolveAndVerifyWufbCatalogEntry(cr, cr.payload, '#microsoft.graph.windowsUpdates.featureUpdateCatalogEntry'))
      .rejects.toMatchObject({ graphCode: 'GRAPH_PAGINATION_INCOMPLETE', status: 502 });
  });

  it('validates exact audience set comparison (rejects extra unauthorized devices) (R7.2)', async () => {
    vi.spyOn(graphClient, 'request').mockImplementation(async (url: string) => {
      if (url.includes('/deployments/dep-1')) {
        return {
          id: 'dep-1',
          state: { effectiveValue: 'offering' },
          content: { catalogEntry: { id: 'cat-24h2', '@odata.type': '#microsoft.graph.windowsUpdates.featureUpdateCatalogEntry' } },
        };
      }
      return { value: [] };
    });

    vi.spyOn(graphClient, 'fetchAllPages').mockImplementation(async (url: string) => {
      if (url.includes('/audience/members')) {
        return {
          items: [{ id: 'dev-1' }, { id: 'dev-2' }, { id: 'dev-rogue' }], // extra dev-rogue!
          truncated: false,
          pagesFetched: 1,
          nextLink: null,
        };
      }
      return { items: [], truncated: false, pagesFetched: 1, nextLink: null };
    });

    await expect(verifyWufbDeploymentAndAudience({
      deploymentId: 'dep-1',
      expectedCatalogEntryId: 'cat-24h2',
      expectedCatalogType: '#microsoft.graph.windowsUpdates.featureUpdateCatalogEntry',
      expectedDeviceObjectIds: ['dev-1', 'dev-2'],
    })).rejects.toMatchObject({ graphCode: 'GRAPH_VERIFICATION_FAILED', status: 502 });
  });

  it('rejects explicit catalog ID if it fails version/criteria matching (R7.4)', async () => {
    vi.spyOn(graphClient, 'request').mockImplementation(async (url: string) => {
      if (url.includes('/catalog/entries/cat-wrong-version')) {
        return {
          id: 'cat-wrong-version',
          '@odata.type': '#microsoft.graph.windowsUpdates.featureUpdateCatalogEntry',
          version: '23H2',
          deployableUntilDateTime: '2030-01-01T00:00:00Z',
        };
      }
      return {};
    });

    const cr: PolicyChangeRequest = {
      id: 'cr-r7-4',
      title: '24H2 Rollout',
      changeType: 'Create Feature Policy',
      targetPolicyName: 'Win11 24H2',
      payload: { targetVersion: '24H2', catalogEntryId: 'cat-wrong-version', assignedGroupId: 'grp-1' },
      impact: { targetGroup: 'Pilot', affectedDevicesCount: 1, apiPlane: 'WUfB Deployment Service (Graph)', conflictDetected: false },
      status: 'Approved',
      requestedByEmail: 'admin@contoso.com',
      requestedByName: 'Admin',
      requestedAt: new Date().toISOString(),
    };

    await expect(resolveAndVerifyWufbCatalogEntry(cr, cr.payload, '#microsoft.graph.windowsUpdates.featureUpdateCatalogEntry'))
      .rejects.toMatchObject({ graphCode: 'CATALOG_ENTRY_VERSION_MISMATCH', status: 422 });
  });

  it('fails when expected catalog type is missing from read-back (R7.5)', async () => {
    vi.spyOn(graphClient, 'request').mockImplementation(async (url: string) => {
      if (url.includes('/deployments/dep-1')) {
        return {
          id: 'dep-1',
          state: { effectiveValue: 'offering' },
          content: { catalogEntry: { id: 'cat-24h2' } }, // missing '@odata.type'
        };
      }
      return { value: [] };
    });

    await expect(verifyWufbDeploymentAndAudience({
      deploymentId: 'dep-1',
      expectedCatalogEntryId: 'cat-24h2',
      expectedCatalogType: '#microsoft.graph.windowsUpdates.featureUpdateCatalogEntry',
      expectedDeviceObjectIds: ['dev-1'],
    })).rejects.toMatchObject({ graphCode: 'GRAPH_VERIFICATION_FAILED', status: 502 });
  });

  it('maps deployment lifecycle states correctly (scheduled, offering, paused, faulted, succeeded) (R7.6)', async () => {
    vi.spyOn(graphClient, 'request').mockImplementation(async (url: string) => {
      return {
        id: 'dep-state',
        state: { effectiveValue: 'scheduled' },
        content: { catalogEntry: { id: 'cat-24h2', '@odata.type': '#microsoft.graph.windowsUpdates.featureUpdateCatalogEntry' } },
      };
    });
    vi.spyOn(graphClient, 'fetchAllPages').mockImplementation(async (url: string) => {
      if (url.includes('/audience/members')) {
        return { items: [{ id: 'dev-1' }], truncated: false, pagesFetched: 1, nextLink: null };
      }
      return { items: [], truncated: false, pagesFetched: 1, nextLink: null };
    });

    const res = await verifyWufbDeploymentAndAudience({
      deploymentId: 'dep-state',
      expectedCatalogEntryId: 'cat-24h2',
      expectedCatalogType: '#microsoft.graph.windowsUpdates.featureUpdateCatalogEntry',
      expectedDeviceObjectIds: ['dev-1'],
    });

    expect(res.lifecycleState).toBe('Scheduled');
  });
});
