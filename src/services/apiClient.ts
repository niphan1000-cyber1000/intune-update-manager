import type {
  AdminRole,
  AuditIntegrityReport,
  AuditLogEntry,
  BreakGlassEvent,
  DataSourceMode,
  DeploymentGroup,
  DriverUpdatePolicy,
  FeatureUpdatePolicy,
  GraphConnectionHealth,
  GraphSyncJob,
  GraphTelemetryMetrics,
  ManagedWindowsDevice,
  NotificationAlert,
  PolicyChangeRequest,
  PolicyConflictWarning,
  PolicyVersionRecord,
  QualityUpdatePolicy,
  RbacMember,
  DeviceScope,
  SessionUser,
  SystemSettings,
  UpdateRingPolicy,
} from '../../server/types';

// In-memory session token store (never persisted to localStorage/sessionStorage)
let inMemoryAuthToken: string | null = null;

export function setAuthToken(token: string | null): void {
  inMemoryAuthToken = token;
}

export function getAuthToken(): string | null {
  return inMemoryAuthToken;
}

export interface ApiMeta {
  dataSource: DataSourceMode;
  readOnlyDemoMode: boolean;
  storageMode: 'postgresql' | 'in-memory-preview';
  demoModeAllowed: boolean;
  lastSyncedAt: string | null;
  disclaimer: string;
  generatedAt: string;
}

export interface ProfileSummary {
  id: string;
  displayName: string;
  email: string;
  role: AdminRole;
  department: string;
}

export interface AdminBootstrapStatus {
  demoAllowed: boolean;
  envPasscodeConfigured: boolean;
  claimed: boolean;
  entraSsoConfigured: boolean;
}

export interface DashboardOverviewResponse {
  kpis: {
    totalDevices: number;
    upToDate: number;
    pendingUpdates: number;
    failedUpdates: number;
    staleDevices: number;
    unknownDevices?: number;
    unassignedGroupDevices?: number;
    compliantDevices: number;
    compliancePercentage: number;
    slaTargetPercent: number;
    win11EligibleCount: number;
    activeAlertsCount: number;
  };
  securityBreakdown: Array<{
    key: string;
    count: number;
    percent: number;
    color: string;
  }>;
  versionDistribution: Array<{
    version: string;
    count: number;
    percent: number;
  }>;
  featureCompliance: Array<{
    name: string;
    value: number;
    color: string;
  }>;
  deploymentTrends: Array<{
    week: string;
    compliant: number;
    upToDate: number;
    failed: number;
  }>;
  ringSummaries: DeploymentGroup[];
  policyConflicts: PolicyConflictWarning[];
  recentAlerts: NotificationAlert[];
  meta: ApiMeta;
}

export interface PoliciesResponse {
  updateRings: UpdateRingPolicy[];
  featurePolicies: FeatureUpdatePolicy[];
  qualityPolicies: QualityUpdatePolicy[];
  driverPolicies: DriverUpdatePolicy[];
  conflicts: PolicyConflictWarning[];
  groups: DeploymentGroup[];
  changeRequests: PolicyChangeRequest[];
  policyVersions: PolicyVersionRecord[];
  meta: ApiMeta;
}

export interface ComplianceResponse {
  summary: {
    totalDevices: number;
    compliantCount: number;
    nonCompliantCount: number;
    gracePeriodCount: number;
    unknownCount?: number;
    failedCount: number;
    staleCount: number;
    slaTargetPercent: number;
  };
  nonCompliantDevices: ManagedWindowsDevice[];
  errorCodeBreakdown: Array<{
    code: string;
    count: number;
    message: string;
    devices: string[];
  }>;
  departmentCompliance: Array<{
    department: string;
    total: number;
    compliant: number;
    failed: number;
    compliancePercent: number;
  }>;
  policyConflicts: PolicyConflictWarning[];
  meta: ApiMeta;
}

export interface SystemStatusResponse {
  graph: {
    activeMode: DataSourceMode;
    requestedMode: string;
    entraConfigured: boolean;
    databaseConfigured: boolean;
    storageMode: 'postgresql' | 'in-memory-preview';
    tenantIdMasked: string | null;
    clientIdMasked: string | null;
    graphBaseUrl: string;
    connectionHealth: GraphConnectionHealth;
    requiredLeastPrivilegeScopes: Array<{
      scope: string;
      phase: string;
      purpose: string;
    }>;
    graphEndpoints: Array<{
      module: string;
      method: string;
      endpoint: string;
      apiPlane: string;
    }>;
    disclaimer: string;
  };
  graphTelemetry?: GraphTelemetryMetrics;
  sync: {
    syncInFlight: boolean;
    lastSyncedAt: string | null;
    recentJobs: GraphSyncJob[];
  };
  settings: SystemSettings;
  meta: ApiMeta;
}

export class ApiError extends Error {
  status: number;
  code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function requestJson<T>(path: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers);
  if (!headers.has('Content-Type') && options.body) {
    headers.set('Content-Type', 'application/json');
  }
  headers.set('X-Requested-With', 'XMLHttpRequest');
  if (inMemoryAuthToken) {
    headers.set('Authorization', `Bearer ${inMemoryAuthToken}`);
  }

  const response = await fetch(path, { ...options, headers, credentials: 'same-origin' });
  const text = await response.text();
  let parsed: unknown = {};
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { error: text };
    }
  }

  if (!response.ok) {
    const errObj = parsed as { error?: string; code?: string };
    throw new ApiError(errObj.error || `Request failed (${response.status})`, response.status, errObj.code);
  }

  return parsed as T;
}

export const apiClient = {
  async getSession(): Promise<{
    user: SessionUser;
    availableProfiles: ProfileSummary[];
    meta: ApiMeta;
  }> {
    return requestJson('/api/auth/session');
  },

  async demoLogin(): Promise<{
    token: string;
    user: SessionUser;
    availableProfiles: ProfileSummary[];
    meta: ApiMeta;
  }> {
    const data = await requestJson<{
      token: string;
      user: SessionUser;
      availableProfiles: ProfileSummary[];
      meta: ApiMeta;
    }>('/api/auth/demo-login', {
      method: 'POST',
      body: JSON.stringify({}),
    });
    setAuthToken(data.token);
    return data;
  },

  getAdminBootstrapStatus(): Promise<AdminBootstrapStatus> {
    return requestJson('/api/auth/admin-bootstrap-status');
  },

  async claimSandboxAdmin(passcode: string): Promise<{ token: string; user: SessionUser; meta: ApiMeta }> {
    const data = await requestJson<{ token: string; user: SessionUser; meta: ApiMeta }>('/api/auth/claim-admin', {
      method: 'POST',
      body: JSON.stringify({ passcode }),
    });
    setAuthToken(data.token);
    return data;
  },

  async elevateSession(params: {
    passcode: string;
    targetRole?: AdminRole;
    memberId?: string;
  }): Promise<{ token: string; user: SessionUser; meta: ApiMeta }> {
    const data = await requestJson<{ token: string; user: SessionUser; meta: ApiMeta }>('/api/auth/elevate', {
      method: 'POST',
      body: JSON.stringify(params),
    });
    setAuthToken(data.token);
    return data;
  },

  async logout(): Promise<void> {
    await requestJson('/api/auth/logout', { method: 'POST' });
    setAuthToken(null);
  },

  getDashboardOverview(): Promise<DashboardOverviewResponse> {
    return requestJson('/api/dashboard/overview');
  },

  getDevices(params?: {
    search?: string;
    updateStatus?: string;
    complianceStatus?: string;
    deploymentGroup?: string;
    osVersion?: string;
    sort?: string;
    dir?: 'asc' | 'desc';
    page?: number;
    pageSize?: number;
  }): Promise<{
    devices: ManagedWindowsDevice[];
    totalCount: number;
    filteredCount: number;
    page: number;
    pageSize: number;
    totalPages: number;
    meta: ApiMeta;
  }> {
    const qs = new URLSearchParams();
    if (params?.search) qs.set('search', params.search);
    if (params?.updateStatus && params.updateStatus !== 'all') qs.set('updateStatus', params.updateStatus);
    if (params?.complianceStatus && params.complianceStatus !== 'all') qs.set('complianceStatus', params.complianceStatus);
    if (params?.deploymentGroup && params.deploymentGroup !== 'all') qs.set('deploymentGroup', params.deploymentGroup);
    if (params?.osVersion && params.osVersion !== 'all') qs.set('osVersion', params.osVersion);
    if (params?.sort) {
      qs.set('sort', params.sort);
      qs.set('dir', params.dir ?? 'asc');
    }
    if (params?.page) qs.set('page', String(params.page));
    if (params?.pageSize) qs.set('pageSize', String(params.pageSize));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return requestJson(`/api/devices${suffix}`);
  },

  getDeviceDetail(id: string): Promise<{ device: ManagedWindowsDevice; meta: ApiMeta }> {
    return requestJson(`/api/devices/${encodeURIComponent(id)}`);
  },

  getPolicies(): Promise<PoliciesResponse> {
    return requestJson('/api/policies');
  },

  createRing(payload: Record<string, unknown>) {
    return requestJson('/api/policies/rings', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  updateRing(id: string, payload: Record<string, unknown>) {
    return requestJson(`/api/policies/rings/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  },

  createFeaturePolicy(payload: Record<string, unknown>) {
    return requestJson('/api/policies/feature', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  createQualityPolicy(payload: Record<string, unknown>) {
    return requestJson('/api/policies/quality', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  updateDriverPolicy(id: string, payload: Record<string, unknown>) {
    return requestJson(`/api/policies/driver/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  },

  createChangeRequest(payload: {
    title: string;
    changeType: PolicyChangeRequest['changeType'];
    targetPolicyId?: string;
    targetPolicyName: string;
    deploymentGroup: 'Pilot' | 'Production' | 'Critical Systems';
    payload: Record<string, unknown>;
  }) {
    return requestJson<{ changeRequest: PolicyChangeRequest; meta: ApiMeta }>('/api/change-requests', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  approveChangeRequest(id: string, decision: 'Approved' | 'Rejected', notes?: string) {
    return requestJson(`/api/change-requests/${encodeURIComponent(id)}/approve`, {
      method: 'POST',
      body: JSON.stringify({ decision, notes }),
    });
  },

  breakGlassApproveChangeRequest(
    id: string,
    payload: { incidentTicket: string; justification: string; breakGlassPassphrase?: string }
  ) {
    return requestJson<{ changeRequest: PolicyChangeRequest; breakGlassEvent: BreakGlassEvent; meta: ApiMeta }>(
      `/api/change-requests/${encodeURIComponent(id)}/break-glass-approve`,
      {
        method: 'POST',
        body: JSON.stringify({ ...payload, confirmBreakGlass: true }),
      }
    );
  },

  deployChangeRequest(id: string, idempotencyKey: string) {
    return requestJson(`/api/change-requests/${encodeURIComponent(id)}/deploy`, {
      method: 'POST',
      headers: { 'Idempotency-Key': idempotencyKey },
      body: JSON.stringify({ confirmed: true }),
    });
  },

  rollbackChangeRequest(id: string, idempotencyKey: string) {
    return requestJson(`/api/change-requests/${encodeURIComponent(id)}/rollback`, {
      method: 'POST',
      headers: { 'Idempotency-Key': idempotencyKey },
      body: JSON.stringify({ confirmed: true }),
    });
  },

  reconcileChangeRequest(id: string) {
    return requestJson<{
      reconciled: boolean;
      outcome: string;
      changeRequest: PolicyChangeRequest;
      meta: ApiMeta;
    }>(`/api/change-requests/${encodeURIComponent(id)}/reconcile`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  reconcileStuckChangeRequests() {
    return requestJson<{ inspected: number; reconciled: number; errors: number; meta: ApiMeta }>(
      '/api/change-requests/reconcile',
      {
        method: 'POST',
        body: JSON.stringify({}),
      }
    );
  },

  getGroups(): Promise<{
    groups: Array<DeploymentGroup & { devices: ManagedWindowsDevice[] }>;
    meta: ApiMeta;
  }> {
    return requestJson('/api/groups');
  },

  reassignDeviceGroup(deviceId: string, targetGroupId: string, confirmed: boolean) {
    return requestJson('/api/groups/reassign-device', {
      method: 'PATCH',
      body: JSON.stringify({ deviceId, targetGroupId, confirmed }),
    });
  },

  getCompliance(): Promise<ComplianceResponse> {
    return requestJson('/api/compliance');
  },

  getReportPreview(type: string): Promise<{
    title: string;
    type: string;
    totalRows: number;
    rows: Record<string, string | number>[];
    meta: ApiMeta;
  }> {
    return requestJson(`/api/reports/preview?type=${encodeURIComponent(type)}`);
  },

  async downloadReport(
    type: string,
    format: 'csv' | 'xlsx',
    filters: Record<string, string> = {}
  ): Promise<string> {
    const headers = new Headers();
    if (inMemoryAuthToken) {
      headers.set('Authorization', `Bearer ${inMemoryAuthToken}`);
    }
    const response = await fetch(
      `/api/reports/export?${new URLSearchParams({ ...filters, type, format })}`,
      { headers, credentials: 'same-origin' }
    );
    if (!response.ok) {
      throw new ApiError('Report export failed.', response.status);
    }
    const blob = await response.blob();
    const disposition = response.headers.get('Content-Disposition') || '';
    const match = disposition.match(/filename="([^"]+)"/);
    const filename = match ? match[1] : `intune_report_${type}.${format}`;

    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = objectUrl;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(objectUrl);
    return filename;
  },

  getNotifications(): Promise<{
    notifications: NotificationAlert[];
    unreadCount: number;
    meta: ApiMeta;
  }> {
    return requestJson('/api/notifications');
  },

  acknowledgeNotification(id: string, acknowledged: boolean) {
    return requestJson(`/api/notifications/${encodeURIComponent(id)}/acknowledge`, {
      method: 'PATCH',
      body: JSON.stringify({ acknowledged }),
    });
  },

  getAuditLogs(params?: { search?: string; result?: string }): Promise<{
    logs: AuditLogEntry[];
    totalCount: number;
    meta: ApiMeta;
  }> {
    const qs = new URLSearchParams();
    if (params?.search) qs.set('search', params.search);
    if (params?.result && params.result !== 'all') qs.set('result', params.result);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return requestJson(`/api/audit-logs${suffix}`);
  },

  getSystemStatus(): Promise<SystemStatusResponse> {
    return requestJson('/api/system/status');
  },

  probeGraphConnectivity() {
    return requestJson<{ connected: boolean; graph: SystemStatusResponse['graph']; meta: ApiMeta }>(
      '/api/system/probe-graph',
      { method: 'POST', body: JSON.stringify({}) }
    );
  },

  triggerSync() {
    return requestJson<{ job: GraphSyncJob; sync: SystemStatusResponse['sync']; meta: ApiMeta }>(
      '/api/sync/trigger',
      { method: 'POST', body: JSON.stringify({}) }
    );
  },

  updateSystemSettings(payload: Partial<SystemSettings>): Promise<{ settings: SystemSettings; meta: ApiMeta }> {
    return requestJson('/api/system/settings', {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  },

  getRbacMembers(): Promise<{ members: RbacMember[]; meta: ApiMeta }> {
    return requestJson('/api/admin/rbac');
  },

  updateRbacRole(memberId: string, role: AdminRole, confirmed: boolean) {
    return requestJson(`/api/admin/rbac/${encodeURIComponent(memberId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ role, confirmed }),
    });
  },

  updateRbacDeviceScope(memberId: string, deviceScope: DeviceScope | null, confirmed: boolean) {
    return requestJson(`/api/admin/rbac/${encodeURIComponent(memberId)}/device-scope`, {
      method: 'PATCH',
      body: JSON.stringify({ deviceScope, confirmed }),
    });
  },

  syncEntraRbac(): Promise<{
    syncResult: { syncedCount: number; roleUpdates: number; revokedSessions: number; skippedReason?: string };
    members: RbacMember[];
    meta: ApiMeta;
  }> {
    return requestJson('/api/admin/rbac/sync-entra', {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  getAuditIntegrity(): Promise<{
    integrity: AuditIntegrityReport;
    breakGlassEvents: BreakGlassEvent[];
    meta: ApiMeta;
  }> {
    return requestJson('/api/admin/audit-integrity');
  },
};
