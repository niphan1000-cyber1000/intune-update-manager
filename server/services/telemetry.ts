import { graphClient } from './graphClient.ts';

/**
 * Application Monitoring & Prometheus Telemetry Collector (R3.6 + R4.3)
 * Tracks HTTP request counts, status classes, rolling p95 latency, SLO status, RBAC denials, and Graph reliability metrics.
 */

interface TelemetryState {
  startedAtMs: number;
  httpRequestsTotal: number;
  httpStatus2xx: number;
  httpStatus4xx: number;
  httpStatus5xx: number;
  totalDurationMs: number;
  rbacDenialsTotal: number;
  alertsDispatchedTotal: number;
  recentDurationsMs: number[];
  latencyBuckets: {
    le50ms: number;
    le200ms: number;
    le1000ms: number;
    gt1000ms: number;
  };
}

const MAX_DURATION_WINDOW = 500;

const state: TelemetryState = {
  startedAtMs: Date.now(),
  httpRequestsTotal: 0,
  httpStatus2xx: 0,
  httpStatus4xx: 0,
  httpStatus5xx: 0,
  totalDurationMs: 0,
  rbacDenialsTotal: 0,
  alertsDispatchedTotal: 0,
  recentDurationsMs: [],
  latencyBuckets: {
    le50ms: 0,
    le200ms: 0,
    le1000ms: 0,
    gt1000ms: 0,
  },
};

export function recordHttpTelemetry(statusCode: number, durationMs: number): void {
  const safeDuration = Math.max(0, durationMs);
  state.httpRequestsTotal += 1;
  state.totalDurationMs += safeDuration;

  state.recentDurationsMs.push(safeDuration);
  if (state.recentDurationsMs.length > MAX_DURATION_WINDOW) {
    state.recentDurationsMs.shift();
  }

  if (statusCode >= 500) state.httpStatus5xx += 1;
  else if (statusCode >= 400) state.httpStatus4xx += 1;
  else if (statusCode >= 200 && statusCode < 400) state.httpStatus2xx += 1;

  if (statusCode === 403) {
    state.rbacDenialsTotal += 1;
  }

  if (safeDuration <= 50) state.latencyBuckets.le50ms += 1;
  else if (safeDuration <= 200) state.latencyBuckets.le200ms += 1;
  else if (safeDuration <= 1000) state.latencyBuckets.le1000ms += 1;
  else state.latencyBuckets.gt1000ms += 1;
}

export function incrementAlertsDispatched(): void {
  state.alertsDispatchedTotal += 1;
}

function computeP95Ms(samples: number[]): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
  return Number(sorted[idx].toFixed(2));
}

export function getTelemetrySnapshot() {
  const uptimeSeconds = Math.floor((Date.now() - state.startedAtMs) / 1000);
  const avgLatencyMs =
    state.httpRequestsTotal > 0
      ? Number((state.totalDurationMs / state.httpRequestsTotal).toFixed(2))
      : 0;
  const p95LatencyMs = computeP95Ms(state.recentDurationsMs);
  const errorRatePercent =
    state.httpRequestsTotal > 0
      ? Number(((state.httpStatus5xx / state.httpRequestsTotal) * 100).toFixed(2))
      : 0;
  const sloHealthy = errorRatePercent <= 2 && p95LatencyMs <= 500;

  return {
    uptimeSeconds,
    httpRequestsTotal: state.httpRequestsTotal,
    httpStatus2xx: state.httpStatus2xx,
    httpStatus4xx: state.httpStatus4xx,
    httpStatus5xx: state.httpStatus5xx,
    rbacDenialsTotal: state.rbacDenialsTotal,
    alertsDispatchedTotal: state.alertsDispatchedTotal,
    avgLatencyMs,
    p95LatencyMs,
    errorRatePercent,
    sloHealthy,
    latencyBuckets: { ...state.latencyBuckets },
    memoryRssMb: Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1)),
    graph: graphClient.getTelemetryMetrics(),
  };
}

export function renderPrometheusMetrics(extra: {
  storageMode: 'postgresql' | 'in-memory-preview';
  dataSource: string;
  deviceCount: number;
}): string {
  const snap = getTelemetrySnapshot();
  const graphHealth = graphClient.getHealthSnapshot();
  const circuitNumeric =
    graphHealth.circuitBreakerState === 'OPEN'
      ? 2
      : graphHealth.circuitBreakerState === 'HALF_OPEN'
        ? 1
        : 0;

  const lines = [
    '# HELP intune_um_uptime_seconds Process uptime in seconds',
    '# TYPE intune_um_uptime_seconds gauge',
    `intune_um_uptime_seconds ${snap.uptimeSeconds}`,
    '# HELP intune_um_http_requests_total Total API requests handled',
    '# TYPE intune_um_http_requests_total counter',
    `intune_um_http_requests_total{status_class="2xx_3xx"} ${snap.httpStatus2xx}`,
    `intune_um_http_requests_total{status_class="4xx"} ${snap.httpStatus4xx}`,
    `intune_um_http_requests_total{status_class="5xx"} ${snap.httpStatus5xx}`,
    '# HELP intune_um_rbac_denials_total Total 403 RBAC/CSRF rejections',
    '# TYPE intune_um_rbac_denials_total counter',
    `intune_um_rbac_denials_total ${snap.rbacDenialsTotal}`,
    '# HELP intune_um_alerts_dispatched_total Total operational alerts dispatched',
    '# TYPE intune_um_alerts_dispatched_total counter',
    `intune_um_alerts_dispatched_total ${snap.alertsDispatchedTotal}`,
    '# HELP intune_um_http_request_duration_avg_ms Average HTTP request duration in ms',
    '# TYPE intune_um_http_request_duration_avg_ms gauge',
    `intune_um_http_request_duration_avg_ms ${snap.avgLatencyMs}`,
    '# HELP intune_um_http_request_duration_p95_ms Rolling 95th percentile HTTP request duration in ms',
    '# TYPE intune_um_http_request_duration_p95_ms gauge',
    `intune_um_http_request_duration_p95_ms ${snap.p95LatencyMs}`,
    '# HELP intune_um_http_error_rate_percent HTTP 5xx error percentage',
    '# TYPE intune_um_http_error_rate_percent gauge',
    `intune_um_http_error_rate_percent ${snap.errorRatePercent}`,
    '# HELP intune_um_slo_healthy Whether current p95 latency and 5xx error rate meet SLO (1=healthy, 0=degraded)',
    '# TYPE intune_um_slo_healthy gauge',
    `intune_um_slo_healthy ${snap.sloHealthy ? 1 : 0}`,
    '# HELP intune_um_managed_devices_count Current managed Windows devices count',
    '# TYPE intune_um_managed_devices_count gauge',
    `intune_um_managed_devices_count{storage="${extra.storageMode}",source="${extra.dataSource}"} ${extra.deviceCount}`,
    '# HELP intune_um_process_resident_memory_mb Process RSS memory in megabytes',
    '# TYPE intune_um_process_resident_memory_mb gauge',
    `intune_um_process_resident_memory_mb ${snap.memoryRssMb}`,
    '# HELP intune_um_graph_requests_total Total outbound Microsoft Graph HTTP requests',
    '# TYPE intune_um_graph_requests_total counter',
    `intune_um_graph_requests_total ${snap.graph.requestsTotal}`,
    '# HELP intune_um_graph_retries_total Total Microsoft Graph request retries (401/429/5xx/network)',
    '# TYPE intune_um_graph_retries_total counter',
    `intune_um_graph_retries_total ${snap.graph.retriesTotal}`,
    '# HELP intune_um_graph_throttles_429_total Total Microsoft Graph HTTP 429 throttling responses',
    '# TYPE intune_um_graph_throttles_429_total counter',
    `intune_um_graph_throttles_429_total ${snap.graph.throttles429Total}`,
    '# HELP intune_um_graph_token_refreshes_total Total Entra ID client_credentials token acquisitions',
    '# TYPE intune_um_graph_token_refreshes_total counter',
    `intune_um_graph_token_refreshes_total ${snap.graph.tokenRefreshesTotal}`,
    '# HELP intune_um_graph_circuit_opens_total Total Microsoft Graph circuit breaker open transitions',
    '# TYPE intune_um_graph_circuit_opens_total counter',
    `intune_um_graph_circuit_opens_total ${snap.graph.circuitOpensTotal}`,
    '# HELP intune_um_graph_errors_total Total failed Microsoft Graph requests',
    '# TYPE intune_um_graph_errors_total counter',
    `intune_um_graph_errors_total ${snap.graph.errorsTotal}`,
    '# HELP intune_um_graph_truncated_pages_total Total paginated Graph queries stopped at page cap',
    '# TYPE intune_um_graph_truncated_pages_total counter',
    `intune_um_graph_truncated_pages_total ${snap.graph.truncatedPaginationTotal}`,
    '# HELP intune_um_graph_circuit_breaker_state Graph circuit breaker state (0=CLOSED, 1=HALF_OPEN, 2=OPEN)',
    '# TYPE intune_um_graph_circuit_breaker_state gauge',
    `intune_um_graph_circuit_breaker_state ${circuitNumeric}`,
    ...(snap.graph.lastSyncDurationMs !== null
      ? [
          '# HELP intune_um_graph_last_sync_duration_ms Duration of last Graph sync run in ms',
          '# TYPE intune_um_graph_last_sync_duration_ms gauge',
          `intune_um_graph_last_sync_duration_ms ${snap.graph.lastSyncDurationMs}`,
        ]
      : []),
  ];
  return `${lines.join('\n')}\n`;
}
