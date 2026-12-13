import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { runLoadBenchmark } from '../../scripts/load-benchmark.ts';
import {
  getTelemetrySnapshot,
  recordHttpTelemetry,
  renderPrometheusMetrics,
} from '../../server/services/telemetry.ts';

describe('R3 Release Engineering Suite (R3.1 – R3.6)', () => {
  it('R3.1: validates Azure Terraform quality gate baselines and absence of legacy GCP resources', () => {
    const tfFiles = ['main.tf', 'variables.tf', 'outputs.tf', 'monitoring.tf'].map((f) =>
      fs.readFileSync(path.resolve('infra/terraform', f), 'utf8')
    );
    const combined = tfFiles.join('\n');

    expect(combined).toContain('provider "azurerm"');
    expect(combined).toContain('azurerm_postgresql_flexible_server');
    expect(combined).toContain('azurerm_container_app');
    expect(combined).toContain('azurerm_storage_account');
    expect(combined).toContain('azurerm_monitor_action_group');
    expect(combined).toContain('network_acls');
    expect(combined).toContain('network_rules');
    expect(combined).not.toMatch(/google_|hashicorp\/google/);
  });

  it('R3.2: verifies static security scanner and hardened non-root container configuration', () => {
    const dockerfile = fs.readFileSync(path.resolve('Dockerfile'), 'utf8');
    const scanScript = fs.readFileSync(path.resolve('scripts/security-scan.sh'), 'utf8');

    expect(dockerfile).toContain('USER node');
    expect(dockerfile).toContain('HEALTHCHECK');
    expect(dockerfile).toContain('apk --no-cache upgrade');
    expect(dockerfile).toContain('/usr/local/lib/node_modules/npm');
    expect(dockerfile).toContain('--production');
    expect(dockerfile).toContain('CMD ["node", "server.mjs"]');
    expect(scanScript).toContain('dangerouslySetInnerHTML');
    expect(scanScript).toContain('VITE_');
    expect(scanScript).toContain('audit --audit-level=high');
  });

  it('R3.4: executes real concurrent API load benchmark within latency and error-rate SLOs', async () => {
    const result = await runLoadBenchmark({
      concurrency: 6,
      requestsPerWorker: 5,
      maxP95Ms: 500,
      maxErrorRatePercent: 0,
    });

    expect(result.totalRequests).toBe(30);
    expect(result.succeeded).toBe(30);
    expect(result.failed).toBe(0);
    expect(result.errorRatePercent).toBe(0);
    expect(result.p95Ms).toBeGreaterThanOrEqual(0);
    expect(result.sloPassed).toBe(true);
  });

  it('R3.5: validates GitHub Actions CI & Azure OIDC deployment workflow definitions', () => {
    const ciYml = fs.readFileSync(path.resolve('.github/workflows/ci.yml'), 'utf8');
    const deployYml = fs.readFileSync(path.resolve('.github/workflows/azure-deploy.yml'), 'utf8');

    expect(ciYml).toContain('quality-e2e-and-load');
    expect(ciYml).toContain('security-scanning');
    expect(ciYml).toContain('terraform-quality-gate');
    expect(ciYml).toContain('container-verification');
    expect(ciYml).toContain('aquasecurity/trivy-action@v0.36.0');

    expect(deployYml).toContain('azure/login@v2');
    expect(deployYml).toContain('id-token: write');
    expect(deployYml).toContain('npm run db:migrate -- --require-db');
    expect(deployYml).toContain('az containerapp update');
    expect(deployYml).toContain('/api/health/ready');
  });

  it('R3.6: aligns Prometheus metrics exposition with SLO alert rule expressions', () => {
    recordHttpTelemetry(200, 18);
    recordHttpTelemetry(200, 42);
    const snap = getTelemetrySnapshot();
    expect(snap.p95LatencyMs).toBeGreaterThan(0);
    expect(typeof snap.errorRatePercent).toBe('number');
    expect(typeof snap.sloHealthy).toBe('boolean');

    const prom = renderPrometheusMetrics({
      storageMode: 'postgresql',
      dataSource: 'microsoft-graph-live',
      deviceCount: 150,
    });
    const alertsYml = fs.readFileSync(path.resolve('infra/monitoring/prometheus-alerts.yml'), 'utf8');

    expect(prom).toContain('intune_um_http_request_duration_p95_ms');
    expect(prom).toContain('intune_um_http_error_rate_percent');
    expect(prom).toContain('intune_um_slo_healthy');

    expect(alertsYml).toContain('intune_um_http_error_rate_percent');
    expect(alertsYml).toContain('intune_um_http_request_duration_p95_ms');
    expect(alertsYml).toContain('intune_um_rbac_denials_total');
    expect(alertsYml).toContain('intune_um_process_resident_memory_mb');
  });
});
