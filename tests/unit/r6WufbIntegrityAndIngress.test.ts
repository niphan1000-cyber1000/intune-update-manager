import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockStore } from '../../server/data/mockIntuneStore.ts';
import { repository } from '../../server/db/repository.ts';
import { reconcileSingleChangeRequest } from '../../server/services/deploymentRecovery.ts';
import { graphClient, GraphApiError } from '../../server/services/graphClient.ts';
import { executePolicyChangeOnGraph } from '../../server/services/graphDeployer.ts';
import type { PolicyChangeRequest } from '../../server/types.ts';

function buildFeatureCr(overrides: Partial<PolicyChangeRequest> = {}): PolicyChangeRequest {
  return {
    id: 'cr-wufb-r6-1',
    title: 'WUfB Feature 24H2 Pilot',
    changeType: 'Create Feature Policy',
    targetPolicyName: 'Windows 11 Feature Policy',
    payload: {
      targetVersion: '24H2',
      assignedGroupId: 'grp-pilot-entra',
    },
    impact: {
      targetGroup: 'Pilot',
      affectedDevicesCount: 2,
      apiPlane: 'WUfB Deployment Service (Graph)',
      conflictDetected: false,
    },
    status: 'Approved',
    requestedByEmail: 'op@contoso.com',
    requestedByName: 'Operator',
    requestedAt: new Date().toISOString(),
    ...overrides,
  };
}

describe('R6 WUfB Deployment Integrity, Catalog Matching & Ingress Policy Suite', () => {
  const envBackup = { ...process.env };

  beforeEach(() => {
    vi.restoreAllMocks();
    graphClient._resetForTest();
    process.env.INTUNE_DATA_SOURCE = 'graph';
    process.env.ENABLE_WUFB_DS_BETA = 'true';
    process.env.AZURE_TENANT_ID = '11111111-1111-1111-1111-111111111111';
    process.env.AZURE_CLIENT_ID = '22222222-2222-2222-2222-222222222222';
    process.env.AZURE_CLIENT_SECRET = 'dummy-secret-for-unit-test';
  });

  afterEach(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in envBackup)) delete process.env[key];
    }
    Object.assign(process.env, envBackup);
  });

  it('rejects vague catalog matches, ambiguous candidates, expired entries, and missing Entra device object IDs', async () => {
    // 1) Ambiguous "24H2" across multiple feature catalog entries MUST fail instead of picking first
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.includes('login.microsoftonline.com')) {
          return new Response(JSON.stringify({ access_token: 'tok-ambig', expires_in: 3600 }), { status: 200 });
        }
        if (url.includes('/beta/admin/windows/updates/catalog/entries')) {
          return new Response(
            JSON.stringify({
              value: [
                {
                  '@odata.type': '#microsoft.graph.windowsUpdates.featureUpdateCatalogEntry',
                  id: 'cat-24h2-ent',
                  displayName: 'Windows 11, version 24H2 Enterprise',
                  version: '24H2',
                  deployableUntilDateTime: '2029-12-31T00:00:00Z',
                },
                {
                  '@odata.type': '#microsoft.graph.windowsUpdates.featureUpdateCatalogEntry',
                  id: 'cat-24h2-edu',
                  displayName: 'Windows 11, version 24H2 Education',
                  version: '24H2',
                  deployableUntilDateTime: '2029-12-31T00:00:00Z',
                },
              ],
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ value: [] }), { status: 200 });
      })
    );

    await expect(
      executePolicyChangeOnGraph(buildFeatureCr(), 'op@contoso.com')
    ).rejects.toMatchObject({ graphCode: 'CATALOG_ENTRY_AMBIGUOUS', status: 422 });

    // 2) Vague "Windows 11" must NOT match 23H2/24H2 entries arbitrarily
    await expect(
      executePolicyChangeOnGraph(
        buildFeatureCr({
          targetPolicyName: 'Windows 11 Rollout',
          payload: { targetVersion: 'Windows 11', assignedGroupId: 'grp-pilot-entra' },
        }),
        'op@contoso.com'
      )
    ).rejects.toMatchObject({ graphCode: 'CATALOG_ENTRY_NOT_RESOLVED', status: 422 });

    // 3) Expired catalog entry (deployableUntilDateTime in the past) must be rejected
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.includes('login.microsoftonline.com')) {
          return new Response(JSON.stringify({ access_token: 'tok-exp', expires_in: 3600 }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            value: [
              {
                '@odata.type': '#microsoft.graph.windowsUpdates.featureUpdateCatalogEntry',
                id: 'cat-23h2-expired',
                displayName: 'Windows 11, version 23H2',
                version: '23H2',
                deployableUntilDateTime: '2020-01-01T00:00:00Z',
              },
            ],
          }),
          { status: 200 }
        );
      })
    );

    await expect(
      executePolicyChangeOnGraph(
        buildFeatureCr({ payload: { targetVersion: '23H2', assignedGroupId: 'grp-pilot-entra' } }),
        'op@contoso.com'
      )
    ).rejects.toMatchObject({ graphCode: 'CATALOG_ENTRY_EXPIRED', status: 422 });

    // 4) Member missing `id` (only `deviceId` present) MUST be rejected without fallback
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.includes('login.microsoftonline.com')) {
          return new Response(JSON.stringify({ access_token: 'tok-devid', expires_in: 3600 }), { status: 200 });
        }
        if (url.endsWith('/beta/admin/windows/updates/catalog/entries/cat-24h2-unique')) {
          return new Response(
            JSON.stringify({
              '@odata.type': '#microsoft.graph.windowsUpdates.featureUpdateCatalogEntry',
              id: 'cat-24h2-unique',
              displayName: 'Windows 11, version 24H2',
              version: '24H2',
              deployableUntilDateTime: '2029-12-31T00:00:00Z',
            }),
            { status: 200 }
          );
        }
        if (url.includes('/transitiveMembers/microsoft.graph.device')) {
          return new Response(
            JSON.stringify({ value: [{ deviceId: 'registration-only-no-object-id' }] }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ value: [] }), { status: 200 });
      })
    );

    await expect(
      executePolicyChangeOnGraph(
        buildFeatureCr({
          payload: {
            catalogEntryId: 'cat-24h2-unique',
            targetVersion: '24H2',
            assignedGroupId: 'grp-pilot-entra',
          },
        }),
        'op@contoso.com'
      )
    ).rejects.toMatchObject({ graphCode: 'DEPLOYMENT_AUDIENCE_INVALID_IDENTIFIER', status: 422 });
  });

  it('compensates (DELETEs) partial deployments when catalog read-back mismatches, audience read-back fails, or device is excluded', async () => {
    const mockWorkflow = (opts: {
      returnedCatalogId?: string;
      audienceMembers?: string[];
      audienceExclusions?: string[];
      failAudiencePost?: boolean;
    }) => {
      const deletes: string[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL, init?: RequestInit) => {
          const url = String(input);
          if (url.includes('login.microsoftonline.com')) {
            return new Response(JSON.stringify({ access_token: 'tok-comp', expires_in: 3600 }), { status: 200 });
          }
          if (url.endsWith('/beta/admin/windows/updates/catalog/entries')) {
            return new Response(
              JSON.stringify({
                value: [
                  {
                    id: 'cat-24h2-ok',
                    '@odata.type': '#microsoft.graph.windowsUpdates.featureUpdateCatalogEntry',
                    displayName: 'Windows 11, version 24H2',
                    version: '24H2',
                    deployableUntilDateTime: '2029-12-31T00:00:00Z',
                  },
                ],
              }),
              { status: 200 }
            );
          }
          if (url.endsWith('/beta/admin/windows/updates/catalog/entries/cat-24h2-ok')) {
            return new Response(
              JSON.stringify({
                '@odata.type': '#microsoft.graph.windowsUpdates.featureUpdateCatalogEntry',
                id: 'cat-24h2-ok',
                displayName: 'Windows 11, version 24H2',
                version: '24H2',
                deployableUntilDateTime: '2029-12-31T00:00:00Z',
              }),
              { status: 200 }
            );
          }
          if (url.includes('/transitiveMembers/microsoft.graph.device')) {
            return new Response(
              JSON.stringify({ value: [{ id: 'obj-device-1' }, { id: 'obj-device-2' }] }),
              { status: 200 }
            );
          }
          if (url.endsWith('/beta/admin/windows/updates/deployments') && init?.method === 'POST') {
            return new Response(JSON.stringify({ id: 'dep-partial-777' }), { status: 201 });
          }
          if (url.includes('/audience/updateAudienceById') && init?.method === 'POST') {
            if (opts.failAudiencePost) {
              throw new GraphApiError('Audience write failed on Graph', 503, 'SERVICE_UNAVAILABLE');
            }
            return new Response(null, { status: 204 });
          }
          if (url.endsWith('/beta/admin/windows/updates/deployments/dep-partial-777') && init?.method === 'DELETE') {
            deletes.push(url);
            return new Response(null, { status: 204 });
          }
          if (url.endsWith('/beta/admin/windows/updates/deployments/dep-partial-777')) {
            return new Response(
              JSON.stringify({
                id: 'dep-partial-777',
                state: { effectiveValue: 'offering' },
                content: {
                  catalogEntry: {
                    '@odata.type': '#microsoft.graph.windowsUpdates.featureUpdateCatalogEntry',
                    id: opts.returnedCatalogId ?? 'cat-24h2-ok',
                  },
                },
              }),
              { status: 200 }
            );
          }
          if (url.includes('/audience/members')) {
            return new Response(
              JSON.stringify({
                value: (opts.audienceMembers ?? ['obj-device-1', 'obj-device-2']).map((id) => ({ id })),
              }),
              { status: 200 }
            );
          }
          if (url.includes('/audience/exclusions')) {
            return new Response(
              JSON.stringify({
                value: (opts.audienceExclusions ?? []).map((id) => ({ id })),
              }),
              { status: 200 }
            );
          }
          return new Response(JSON.stringify({ value: [] }), { status: 200 });
        })
      );
      return deletes;
    };

    const cr = buildFeatureCr({
      payload: { catalogEntryId: 'cat-24h2-ok', targetVersion: '24H2', assignedGroupId: 'grp-pilot-entra' },
    });

    // Case A: updateAudienceById fails -> triggers compensating DELETE
    const deletesA = mockWorkflow({ failAudiencePost: true });
    await expect(executePolicyChangeOnGraph(cr, 'op@contoso.com')).rejects.toThrow();
    expect(deletesA.length).toBe(1);

    // Case B: read-back returns mismatched catalogEntry.id -> triggers compensating DELETE
    const deletesB = mockWorkflow({ returnedCatalogId: 'cat-wrong-22h2' });
    await expect(executePolicyChangeOnGraph(cr, 'op@contoso.com')).rejects.toMatchObject({
      graphCode: 'GRAPH_VERIFICATION_FAILED',
    });
    expect(deletesB.length).toBe(1);

    // Case C: audience/members missing one expected device -> triggers compensating DELETE
    const deletesC = mockWorkflow({ audienceMembers: ['obj-device-1'] });
    await expect(executePolicyChangeOnGraph(cr, 'op@contoso.com')).rejects.toMatchObject({
      graphCode: 'GRAPH_VERIFICATION_FAILED',
    });
    expect(deletesC.length).toBe(1);

    // Case D: target device appears in audience/exclusions -> triggers compensating DELETE
    const deletesD = mockWorkflow({ audienceExclusions: ['obj-device-2'] });
    await expect(executePolicyChangeOnGraph(cr, 'op@contoso.com')).rejects.toMatchObject({
      graphCode: 'GRAPH_VERIFICATION_FAILED',
    });
    expect(deletesD.length).toBe(1);

    // Case E: stuck CR reconciliation refuses to mark deployment without audience members as Deployed
    mockWorkflow({ audienceMembers: [] });
    const stuckCr = buildFeatureCr({
      id: 'cr-stuck-wufb-no-aud',
      status: 'Deploying',
      graphPolicyId: 'dep-partial-777',
      payload: { catalogEntryId: 'cat-24h2-ok', assignedGroupId: 'grp-pilot-entra' },
    });
    await repository.addChangeRequest(stuckCr);
    const reconcileOutcome = await reconcileSingleChangeRequest(stuckCr.id, {
      email: 'admin@contoso.com',
      displayName: 'Admin',
      role: 'Global Update Administrator',
    });
    expect(reconcileOutcome?.outcome).toBe('marked-deploy-failed');
    expect(reconcileOutcome?.changeRequest.status).toBe('Deployment Failed');
  }, 15000);

  it('enforces Production internal-only ingress default and WAF edge precondition in Terraform and ADRs', () => {
    const tfVars = fs.readFileSync(path.resolve('infra/terraform/variables.tf'), 'utf8');
    const tfMain = fs.readFileSync(path.resolve('infra/terraform/main.tf'), 'utf8');
    const tfGate = fs.readFileSync(path.resolve('scripts/terraform-gate.sh'), 'utf8');
    const adr0007 = fs.readFileSync(
      path.resolve('docs/adr/ADR-0007-wufb-deployment-integrity-and-audience-verification.md'),
      'utf8'
    );

    expect(tfVars).toMatch(/variable "internal_only_ingress"[\s\S]*default\s*=\s*true/);
    expect(tfVars).toMatch(/variable "waf_edge_protected"[\s\S]*default\s*=\s*false/);
    expect(tfMain).toContain('var.environment != "production" || var.internal_only_ingress || var.waf_edge_protected');
    expect(tfGate).toContain('Production external ingress precondition');
    expect(fs.existsSync(path.resolve('infra/terraform/production.tfvars.example'))).toBe(true);
    expect(fs.existsSync(path.resolve('infra/terraform/staging.tfvars.example'))).toBe(true);
    expect(adr0007).toContain('Entra Device Object Identifier');
    expect(adr0007).toContain('audience/members');
    expect(adr0007).toContain('audience/exclusions');
  });
});
