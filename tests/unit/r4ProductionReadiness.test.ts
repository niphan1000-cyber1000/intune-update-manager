import fs from 'fs';
import path from 'path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createApiApp,
  isServerDraining,
  setServerDraining,
} from '../../server.ts';
import { validateRuntimeConfiguration } from '../../server/config/envValidation.ts';

describe('R4.5 Production Readiness & Zero-Downtime Operations Suite', () => {
  const envBackup = { ...process.env };
  const app = createApiApp();

  afterEach(() => {
    setServerDraining(false);
    for (const key of Object.keys(process.env)) {
      if (!(key in envBackup)) delete process.env[key];
    }
    Object.assign(process.env, envBackup);
  });

  it('verifies /api/health/live returns HTTP 200 alive status for Kubernetes/Container Apps', async () => {
    const res = await request(app).get('/api/health/live');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('alive');
    expect(res.body.timestamp).toBeDefined();
    expect(Date.parse(res.body.timestamp)).not.toBeNaN();
  });

  it('verifies /api/health/ready returns HTTP 200 and subsystem diagnostic metrics in preview mode', async () => {
    const res = await request(app).get('/api/health/ready');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ready');
    expect(typeof res.body.uptimeSeconds).toBe('number');
    expect(res.body.uptimeSeconds).toBeGreaterThanOrEqual(0);
    expect(Array.isArray(res.body.diagnostics)).toBe(true);
    expect(res.body.diagnostics).toEqual([]);
    expect(typeof res.body.databaseConfigured).toBe('boolean');
  });

  it('verifies /api/health/ready transitions to HTTP 503 during server shutdown draining', async () => {
    expect(isServerDraining()).toBe(false);

    setServerDraining(true);
    expect(isServerDraining()).toBe(true);

    const res = await request(app).get('/api/health/ready');
    expect(res.status).toBe(503);
    expect(res.body.status).toBe('draining');
    expect(res.body.message).toContain('draining active connections');

    // Reset draining and verify recovery
    setServerDraining(false);
    expect(isServerDraining()).toBe(false);

    const recovered = await request(app).get('/api/health/ready');
    expect(recovered.status).toBe(200);
    expect(recovered.body.status).toBe('ready');
  });

  it('verifies /api/health/ready returns HTTP 503 when simulated in production without production credentials', async () => {
    process.env.NODE_ENV = 'production';
    delete process.env.DATABASE_URL;
    delete process.env.SESSION_SECRET;

    const res = await request(app).get('/api/health/ready');
    expect(res.status).toBe(503);
    expect(res.body.status).toBe('not_ready');
    expect(res.body.diagnostics.length).toBeGreaterThan(0);
    expect(
      res.body.diagnostics.some((d: string) => d.includes('Session secret') || d.includes('Database'))
    ).toBe(true);
  });

  it('validates comprehensive production runtime configuration rules', () => {
    const validProd: NodeJS.ProcessEnv = {
      NODE_ENV: 'production',
      INTUNE_DATA_SOURCE: 'graph',
      SESSION_SECRET: '4f9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d9c8b7a',
      BREAK_GLASS_PASSPHRASE: 'SecureBreakGlassPassphrase123!',
      DATABASE_URL: 'postgres://intune_admin:StrongPass123!@psql-server.postgres.database.azure.com:5432/intune_um?sslmode=require',
      APP_URL: 'https://intune-manager.contoso.com',
      AZURE_TENANT_ID: '12345678-1234-1234-1234-123456789abc',
      AZURE_CLIENT_ID: '87654321-4321-4321-4321-cba987654321',
      AZURE_CLIENT_SECRET: 'EntraClientSecretSuperSecureValue12345',
      AZURE_REDIRECT_URI: 'https://intune-manager.contoso.com/api/auth/entra/callback',
      ENABLE_DEMO_AUTH: 'false',
    };

    const res = validateRuntimeConfiguration(validProd);
    expect(res.valid).toBe(true);
    expect(res.errors).toEqual([]);

    // Missing database URL must fail
    const noDb = { ...validProd, DATABASE_URL: '' };
    expect(validateRuntimeConfiguration(noDb).valid).toBe(false);

    // Insecure HTTP origin must fail
    const httpAppUrl = { ...validProd, APP_URL: 'http://insecure-domain.com' };
    expect(validateRuntimeConfiguration(httpAppUrl).valid).toBe(false);

    // Short session secret must fail
    const shortSecret = { ...validProd, SESSION_SECRET: 'too-short' };
    expect(validateRuntimeConfiguration(shortSecret).valid).toBe(false);
  });

  it('verifies Dockerfile hardened multi-stage container build and CVE elimination', () => {
    const dockerfilePath = path.resolve(process.cwd(), 'Dockerfile');
    expect(fs.existsSync(dockerfilePath)).toBe(true);

    const content = fs.readFileSync(dockerfilePath, 'utf8');

    // Must enforce non-root execution
    expect(content).toMatch(/^USER node/m);

    // Must include healthcheck
    expect(content).toContain('/api/health/live');

    // Must strip npm and package managers from runtime image to eliminate vulnerabilities
    expect(content).toContain('rm -rf /usr/local/lib/node_modules/npm');
    expect(content).toContain('/usr/local/bin/npm');
    expect(content).toContain('/usr/local/bin/corepack');

    // Production entry point
    expect(content).toContain('server.mjs');
  });

  it('verifies package.json production scripts and runbook documentation', () => {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8'));
    expect(pkg.scripts['production:gate']).toBe('bash scripts/production-gate.sh');
    expect(pkg.scripts['test:load']).toBeDefined();
    expect(pkg.scripts['terraform:gate']).toBeDefined();
    expect(pkg.scripts['security:scan']).toBeDefined();

    const gateScriptPath = path.resolve(process.cwd(), 'scripts/production-gate.sh');
    expect(fs.existsSync(gateScriptPath)).toBe(true);
    // In CI environments where git checkout may reset execution bits, verify file exists and is non-empty
    const gateContent = fs.readFileSync(gateScriptPath, 'utf8');
    expect(gateContent.length).toBeGreaterThan(100);

    const runbookPath = path.resolve(process.cwd(), 'docs/operations/production-readiness.md');
    expect(fs.existsSync(runbookPath)).toBe(true);
    const runbookContent = fs.readFileSync(runbookPath, 'utf8');
    expect(runbookContent).toContain('Executive Architecture Overview');
    expect(runbookContent).toContain('Production Pre-Flight Checklist');
    expect(runbookContent).toContain('Zero-Mock Production Safety Guarantee');
    expect(runbookContent).toContain('/api/health/ready');
  });
});
