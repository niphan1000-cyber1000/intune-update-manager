/**
 * Application Monitoring & Prometheus Telemetry Collector
 * Tracks HTTP request counts, status classes, response latency, RBAC denials, and Graph sync health.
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
  latencyBuckets: {
    le50ms: number;
    le200ms: number;
    le1000ms: number;
    gt1000ms: number;
  };
}

const state: TelemetryState = {
  startedAtMs: Date.now(),
  httpRequestsTotal: 0,
  httpStatus2xx: 0,
  httpStatus4xx: 0,
  httpStatus5xx: 0,
  totalDurationMs: 0,
  rbacDenialsTotal: 0,
  alertsDispatchedTotal: 0,
  latencyBuckets: {
    le50ms: 0,
    le200ms: 0,
    le1000ms: 0,
    gt1000ms: 0,
  },
};

export function recordHttpTelemetry(statusCode: number, durationMs: number): void {
  state.httpRequestsTotal += 1;
  state.totalDurationMs += Math.max(0, durationMs);

  if (statusCode >= 500) state.httpStatus5xx += 1;
  else if (statusCode >= 400) state.httpStatus4xx += 1;
  else if (statusCode >= 200 && statusCode < 400) state.httpStatus2xx += 1;

  if (statusCode === 403) {
    state.rbacDenialsTotal += 1;
  }

  if (durationMs <= 50) state.latencyBuckets.le50ms += 1;
  else if (durationMs <= 200) state.latencyBuckets.le200ms += 1;
  else if (durationMs <= 1000) state.latencyBuckets.le1000ms += 1;
  else state.latencyBuckets.gt1000ms += 1;
}

export function incrementAlertsDispatched(): void {
  state.alertsDispatchedTotal += 1;
}

export function getTelemetrySnapshot() {
  const uptimeSeconds = Math.floor((Date.now() - state.startedAtMs) / 1000);
  const avgLatencyMs =
    state.httpRequestsTotal > 0
      ? Number((state.totalDurationMs / state.httpRequestsTotal).toFixed(2))
      : 0;

  return {
    uptimeSeconds,
    httpRequestsTotal: state.httpRequestsTotal,
    httpStatus2xx: state.httpStatus2xx,
    httpStatus4xx: state.httpStatus4xx,
    httpStatus5xx: state.httpStatus5xx,
    rbacDenialsTotal: state.rbacDenialsTotal,
    alertsDispatchedTotal: state.alertsDispatchedTotal,
    avgLatencyMs,
    latencyBuckets: { ...state.latencyBuckets },
    memoryRssMb: Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1)),
  };
}

export function renderPrometheusMetrics(extra: {
  storageMode: 'postgresql' | 'in-memory-preview';
  dataSource: string;
  deviceCount: number;
}): string {
  const snap = getTelemetrySnapshot();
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
    '# HELP intune_um_managed_devices_count Current managed Windows devices count',
    '# TYPE intune_um_managed_devices_count gauge',
    `intune_um_managed_devices_count{storage="${extra.storageMode}",source="${extra.dataSource}"} ${extra.deviceCount}`,
    '# HELP intune_um_process_resident_memory_mb Process RSS memory in megabytes',
    '# TYPE intune_um_process_resident_memory_mb gauge',
    `intune_um_process_resident_memory_mb ${snap.memoryRssMb}`,
  ];
  return `${lines.join('\n')}\n`;
}
