import { describe, expect, it } from 'vitest';
import { escapeCsvCell } from '../../server/routes/api.ts';
import { isAllowedWebhookUrl } from '../../server/services/alertDispatcher.ts';
import {
  getTelemetrySnapshot,
  recordHttpTelemetry,
  renderPrometheusMetrics,
} from '../../server/services/telemetry.ts';

describe('Enterprise Operations & Security Guardrails', () => {
  it('blocks private, loopback, link-local, and insecure HTTP webhook URLs (SSRF prevention)', () => {
    expect(isAllowedWebhookUrl('https://hooks.slack.com/services/T000/B000/XXXX')).toBe(true);
    expect(isAllowedWebhookUrl('https://outlook.office.com/webhook/abc')).toBe(true);

    expect(isAllowedWebhookUrl('http://hooks.slack.com/services/T000/B000/XXXX')).toBe(false);
    expect(isAllowedWebhookUrl('https://127.0.0.1:8080/hook')).toBe(false);
    expect(isAllowedWebhookUrl('https://localhost/hook')).toBe(false);
    expect(isAllowedWebhookUrl('https://169.254.169.254/latest/meta-data')).toBe(false);
    expect(isAllowedWebhookUrl('https://10.20.30.40/siem')).toBe(false);
    expect(isAllowedWebhookUrl('https://172.16.0.12/siem')).toBe(false);
    expect(isAllowedWebhookUrl('https://192.168.1.10/siem')).toBe(false);
    expect(isAllowedWebhookUrl('https://[::1]/siem')).toBe(false);
  });

  it('neutralizes CSV spreadsheet formula-injection payloads', () => {
    expect(escapeCsvCell('=CMD|"/C calc"!A0')).toBe('"\'=CMD|""/C calc""!A0"');
    expect(escapeCsvCell('+1+1')).toBe("'+1+1");
    expect(escapeCsvCell('-2+3')).toBe("'-2+3");
    expect(escapeCsvCell('@SUM(A1:A2)')).toBe("'@SUM(A1:A2)");
    expect(escapeCsvCell('CORP-IT-LT01')).toBe('CORP-IT-LT01');
  });

  it('records HTTP latency metrics and exports valid Prometheus exposition format', () => {
    recordHttpTelemetry(200, 12.5);
    recordHttpTelemetry(403, 5.2);
    const snap = getTelemetrySnapshot();
    expect(snap.httpRequestsTotal).toBeGreaterThanOrEqual(2);
    expect(snap.rbacDenialsTotal).toBeGreaterThanOrEqual(1);

    const prom = renderPrometheusMetrics({
      storageMode: 'in-memory-preview',
      dataSource: 'mock-demo',
      deviceCount: 28,
    });
    expect(prom).toContain('intune_um_http_requests_total');
    expect(prom).toContain('intune_um_rbac_denials_total');
    expect(prom).toContain('intune_um_managed_devices_count{storage="in-memory-preview",source="mock-demo"} 28');
  });
});
