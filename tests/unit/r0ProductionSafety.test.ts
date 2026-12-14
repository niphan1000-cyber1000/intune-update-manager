import { afterEach, describe, expect, it } from 'vitest';
import { validateRuntimeConfiguration } from '../../server/config/envValidation.ts';
import { ensureDatabaseSchema } from '../../server/db/migrate.ts';
import { resolvePostgresSslConfig } from '../../server/db/pool.ts';
import { DatabaseUnavailableError, repository } from '../../server/db/repository.ts';
import { getGraphIntegrationStatus } from '../../server/services/graphAdapter.ts';
import {
  executePolicyChangeOnGraph,
  UnsupportedGraphOperationError,
} from '../../server/services/graphDeployer.ts';
import { runGraphSync } from '../../server/services/syncWorker.ts';
import type { PolicyChangeRequest } from '../../server/types.ts';

const VALID_PROD_ENV: NodeJS.ProcessEnv = {
  NODE_ENV: 'production',
  SESSION_SECRET: '9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b',
  BREAK_GLASS_PASSPHRASE: 'SecureBreakGlassPassphrase123!',
  ENABLE_DEMO_AUTH: 'false',
  INTUNE_DATA_SOURCE: 'graph',
  DATABASE_URL: 'postgresql://intune_admin:StrongPass!23@pg-intune.postgres.database.azure.com:5432/intune_um?sslmode=require',
  APP_URL: 'https://intune-um.contoso.com',
  AZURE_TENANT_ID: '11111111-2222-3333-4444-555555555555',
  AZURE_CLIENT_ID: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
  AZURE_CLIENT_SECRET: 'AzureEntraClientSecretValue-987654',
  AZURE_REDIRECT_URI: 'https://intune-um.contoso.com/api/auth/entra/callback',
};

describe('R0 Production Safety & Fail-Closed Guardrails', () => {
  const envBackup = { ...process.env };

  afterEach(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in envBackup)) delete process.env[key];
    }
    Object.assign(process.env, envBackup);
  });

  it('validates complete production configuration and rejects unsafe settings', () => {
    expect(validateRuntimeConfiguration(VALID_PROD_ENV).valid).toBe(true);

    const invalidCases: Array<Partial<NodeJS.ProcessEnv>> = [
      { SESSION_SECRET: 'replace-with-32-char-random-secret-key' },
      { ENABLE_DEMO_AUTH: 'true' },
      { INTUNE_DATA_SOURCE: 'mock' },
      { DATABASE_URL: '' },
      { DATABASE_URL: 'postgresql://user:pass@pg.azure.com:5432/db' }, // missing sslmode
      { DATABASE_URL: 'postgresql://user:pass@pg.azure.com:5432/db', DATABASE_SSL_ALLOW_INSECURE_LOCAL: 'true' },
      { DATABASE_SSL_REJECT_UNAUTHORIZED: 'false' },
      { DATABASE_URL: 'postgresql://user:pass@pg.azure.com:5432/db?sslmode=disable' },
      { APP_URL: 'http://intune-um.contoso.com' },
      { APP_URL: 'https://localhost:3000' },
      { AZURE_TENANT_ID: 'not-a-tenant' },
      { AZURE_TENANT_ID: 'contoso.onmicrosoft.com' }, // must standardize on Tenant GUID
      { AZURE_CLIENT_ID: 'invalid-guid' },
      { AZURE_REDIRECT_URI: 'https://other-origin.example.com/api/auth/entra/callback' },
    ];

    for (const patch of invalidCases) {
      const res = validateRuntimeConfiguration({ ...VALID_PROD_ENV, ...patch });
      expect(res.valid).toBe(false);
      expect(res.errors.length).toBeGreaterThan(0);
    }

    // PostgreSQL pool SSL resolver must forbid insecure overrides in production and enforce verify-full cert checking
    expect(() =>
      resolvePostgresSslConfig('postgresql://u:p@pg.azure.com:5432/db', {
        NODE_ENV: 'production',
        DATABASE_SSL_ALLOW_INSECURE_LOCAL: 'true',
      })
    ).toThrow(/DATABASE_SSL_ALLOW_INSECURE_LOCAL/);

    expect(() =>
      resolvePostgresSslConfig('postgresql://u:p@pg.azure.com:5432/db?sslmode=disable', {
        NODE_ENV: 'production',
      })
    ).toThrow(/sslmode=disable/);

    const prodSsl = resolvePostgresSslConfig('postgresql://u:p@pg.azure.com:5432/db?sslmode=verify-full', {
      NODE_ENV: 'production',
      DATABASE_SSL_CA: '-----BEGIN CERTIFICATE-----\\nTEST\\n-----END CERTIFICATE-----',
    });
    expect(prodSsl).toMatchObject({
      rejectUnauthorized: true,
      ca: '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----',
    });
  });

  it('reports graph-disconnected (never mock-demo) and fails sync when Entra creds are missing in graph/production mode', async () => {
    process.env.INTUNE_DATA_SOURCE = 'graph';
    delete process.env.AZURE_TENANT_ID;
    delete process.env.AZURE_CLIENT_ID;
    delete process.env.AZURE_CLIENT_SECRET;

    const status = getGraphIntegrationStatus();
    expect(status.activeMode).toBe('graph-disconnected');

    const devices = await repository.listDevices();
    expect(devices).toHaveLength(0);

    const job = await runGraphSync('Manual');
    expect(job.status).toBe('Failed');
    expect(job.errorMessage).toContain('Entra ID credentials are not configured');
  });

  it('throws DatabaseUnavailableError in production when DATABASE_URL is absent', async () => {
    process.env.NODE_ENV = 'production';
    delete process.env.DATABASE_URL;

    await expect(repository.listDevices()).rejects.toBeInstanceOf(DatabaseUnavailableError);
    await expect(ensureDatabaseSchema({ required: true })).rejects.toThrow(/DATABASE_URL/);
  });

  it('prevents mock fallback and false success in Graph policy deployer', async () => {
    const sampleCr: PolicyChangeRequest = {
      id: 'cr-r0-test',
      title: 'Approve Driver Batch Test',
      changeType: 'Approve Driver Batch',
      targetPolicyId: 'drv-01',
      targetPolicyName: 'Firmware Ring',
      payload: { approvePendingDrivers: true },
      impact: {
        targetGroup: 'Pilot',
        affectedDevicesCount: 4,
        apiPlane: 'WUfB Deployment Service (Graph)',
        conflictDetected: false,
      },
      status: 'Approved',
      requestedByEmail: 'admin@contoso.com',
      requestedByName: 'Admin',
      requestedAt: new Date().toISOString(),
    };

    // Missing Entra credentials in graph mode must throw 503 instead of simulating mock success
    process.env.INTUNE_DATA_SOURCE = 'graph';
    delete process.env.AZURE_TENANT_ID;
    await expect(
      executePolicyChangeOnGraph(sampleCr, 'admin@contoso.com', undefined, false)
    ).rejects.toMatchObject({ status: 503 });

    // Even with Entra credentials configured, unimplemented operations must throw UnsupportedGraphOperationError (501)
    process.env.AZURE_TENANT_ID = VALID_PROD_ENV.AZURE_TENANT_ID;
    process.env.AZURE_CLIENT_ID = VALID_PROD_ENV.AZURE_CLIENT_ID;
    process.env.AZURE_CLIENT_SECRET = VALID_PROD_ENV.AZURE_CLIENT_SECRET;

    await expect(
      executePolicyChangeOnGraph(sampleCr, 'admin@contoso.com', undefined, false)
    ).rejects.toBeInstanceOf(UnsupportedGraphOperationError);

    // Rollback of Create Feature Policy must also throw UnsupportedGraphOperationError instead of pretending success
    const createFeatureCr: PolicyChangeRequest = {
      ...sampleCr,
      id: 'cr-r0-feat-rb',
      changeType: 'Create Feature Policy',
    };
    await expect(
      executePolicyChangeOnGraph(createFeatureCr, 'admin@contoso.com', undefined, true)
    ).rejects.toBeInstanceOf(UnsupportedGraphOperationError);
  });
});
