import type {
  AdminRole,
  AuditLogEntry,
  DataSourceMode,
  DeploymentGroup,
  DriverUpdatePolicy,
  FeatureUpdatePolicy,
  ManagedWindowsDevice,
  NotificationAlert,
  PolicyConflictWarning,
  QualityUpdatePolicy,
  RbacMember,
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

export interface DashboardOverviewResponse {
  kpis: {
    totalDevices: number;
    upToDate: number;
    pendingUpdates: number;
    failedUpdates: number;
    staleDevices: number;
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
  meta: ApiMeta;
}

export interface ComplianceResponse {
  summary: {
    totalDevices: number;
    compliantCount: number;
    nonCompliantCount: number;
    gracePeriodCount: number;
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
    tenantIdMasked: string | null;
    clientIdMasked: string | null;
    graphBaseUrl: string;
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
  if (inMemoryAuthToken) {
    headers.set('Authorization', `Bearer ${inMemoryAuthToken}`);
  }

  const response = await fetch(path, { ...options, headers });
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
  async demoLogin(memberId?: string): Promise<{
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
      body: JSON.stringify({ memberId }),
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
  }): Promise<{ devices: ManagedWindowsDevice[]; totalCount: number; filteredCount: number; meta: ApiMeta }> {
    const qs = new URLSearchParams();
    if (params?.search) qs.set('search', params.search);
    if (params?.updateStatus && params.updateStatus !== 'all') qs.set('updateStatus', params.updateStatus);
    if (params?.complianceStatus && params.complianceStatus !== 'all') qs.set('complianceStatus', params.complianceStatus);
    if (params?.deploymentGroup && params.deploymentGroup !== 'all') qs.set('deploymentGroup', params.deploymentGroup);
    if (params?.osVersion && params.osVersion !== 'all') qs.set('osVersion', params.osVersion);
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

  async downloadReport(type: string, format: 'csv' | 'xlsx'): Promise<string> {
    const headers = new Headers();
    if (inMemoryAuthToken) {
      headers.set('Authorization', `Bearer ${inMemoryAuthToken}`);
    }
    const response = await fetch(
      `/api/reports/export?type=${encodeURIComponent(type)}&format=${encodeURIComponent(format)}`,
      { headers }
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
};
