import fs from 'fs';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { closePool } from '../../server/db/pool.ts';
import { verifySchemaUpToDate } from '../../server/db/migrate.ts';

describe('R5.3.1: Private VNet Container Apps Job Database Migration', () => {
  const originalDbUrl = process.env.DATABASE_URL;

  afterEach(async () => {
    await closePool();
    if (originalDbUrl === undefined) {
      delete process.env.DATABASE_URL;
    } else {
      process.env.DATABASE_URL = originalDbUrl;
    }
  });

  it('verifySchemaUpToDate fails closed when DATABASE_URL is absent', async () => {
    delete process.env.DATABASE_URL;
    await closePool();

    const check = await verifySchemaUpToDate();
    expect(check.ok).toBe(false);
    expect(check.configured).toBe(false);
    expect(check.pendingCount).toBeGreaterThanOrEqual(5);
    expect(check.reason).toContain('DATABASE_URL');
  });

  it('provisions azurerm_container_app_job inside the Private VNet with Managed Identity and Key Vault secret', () => {
    const tfMain = fs.readFileSync(path.resolve('infra/terraform/main.tf'), 'utf8');
    const tfVars = fs.readFileSync(path.resolve('infra/terraform/variables.tf'), 'utf8');
    const tfOutputs = fs.readFileSync(path.resolve('infra/terraform/outputs.tf'), 'utf8');

    // PostgreSQL remains strictly private (no public access workaround)
    expect(tfVars).toMatch(/variable "allow_public_postgres_access"[\s\S]*default\s+=\s+false/);
    expect(tfMain).toContain('public_network_access_enabled = var.allow_public_postgres_access');

    // Container Apps Migration Job bound to the VNet Container Apps Environment
    expect(tfMain).toContain('resource "azurerm_container_app_job" "db_migrate"');
    expect(tfMain).toMatch(
      /resource "azurerm_container_app_job" "db_migrate"[\s\S]*container_app_environment_id\s*=\s*azurerm_container_app_environment\.env\.id/
    );
    expect(tfMain).toMatch(
      /resource "azurerm_container_app_job" "db_migrate"[\s\S]*replica_timeout_in_seconds\s*=\s*600/
    );
    expect(tfMain).toMatch(
      /resource "azurerm_container_app_job" "db_migrate"[\s\S]*replica_retry_limit\s*=\s*2/
    );
    expect(tfMain).toMatch(
      /resource "azurerm_container_app_job" "db_migrate"[\s\S]*key_vault_secret_id\s*=\s*azurerm_key_vault_secret\.database_url\.versionless_id/
    );
    expect(tfMain).toMatch(
      /resource "azurerm_container_app_job" "db_migrate"[\s\S]*command\s*=\s*\["node"\][\s\S]*args\s*=\s*\["migrate\.mjs",\s*"--require-db"\]/
    );

    // API replicas must not race on schema DDL and must receive Break-Glass secret via Key Vault
    expect(tfMain).toContain('name  = "SKIP_RUNTIME_MIGRATIONS"');
    expect(tfMain).toContain('resource "azurerm_key_vault_secret" "break_glass_passphrase"');
    expect(tfMain).toContain('name        = "BREAK_GLASS_PASSPHRASE"');
    expect(tfOutputs).toContain('output "migration_job_name"');
  });

  it('configures CI/CD deploy workflow to run Private VNet Migration Job before updating API revision', () => {
    const deployYml = fs.readFileSync(path.resolve('.github/workflows/azure-deploy.yml'), 'utf8');

    // GitHub-hosted runner must NOT run migrations directly against private PostgreSQL
    expect(deployYml).not.toContain('npm run db:migrate');

    const jobUpdateIdx = deployYml.indexOf('az containerapp job update');
    const jobStartIdx = deployYml.indexOf('az containerapp job start');
    const jobStatusIdx = deployYml.indexOf('az containerapp job execution show');
    const appUpdateIdx = deployYml.indexOf('az containerapp update');

    expect(jobUpdateIdx).toBeGreaterThan(-1);
    expect(jobStartIdx).toBeGreaterThan(jobUpdateIdx);
    expect(jobStatusIdx).toBeGreaterThan(jobStartIdx);
    expect(appUpdateIdx).toBeGreaterThan(jobStatusIdx);
    expect(deployYml).toContain('AZURE_MIGRATION_JOB_NAME');
  });

  it('compiles migrate.mjs into the hardened non-root runtime container image', () => {
    const pkg = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8'));
    const dockerfile = fs.readFileSync(path.resolve('Dockerfile'), 'utf8');

    expect(pkg.scripts['build:server']).toContain('server/db/migrate.ts');
    expect(pkg.scripts['build:server']).toContain('--outfile=migrate.mjs');
    expect(dockerfile).toContain('COPY --from=builder /app/migrate.mjs ./migrate.mjs');
    expect(dockerfile).toContain('COPY --from=builder /app/server/db/migrations ./server/db/migrations');
  });
});
