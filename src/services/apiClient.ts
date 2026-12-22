import type {
  AdminRole,
  ApiPlane,
  AuditIntegrityReport,
  AuditLogEntry,
  BreakGlassEvent,
  DataSourceMode,
  DeploymentGroup,
  DeploymentGroupType,
  DeviceScope,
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
  SessionUser,
  SystemSettings,
  UpdateRingPolicy,
} from '../../server/types';
let inMemoryAuthToken: string | null = null;
let staticDemoForced = false;
export function setAuthToken(token: string | null): void {
  inMemoryAuthToken = token;
}
export function getAuthToken(): string | null {
  return inMemoryAuthToken;
}
export function setStaticDemoMode(enabled: boolean): void {
  staticDemoForced = enabled;
}
export function isStaticDemoMode(): boolean {
  if (staticDemoForced) return true;
  if (import.meta.env.VITE_STATIC_DEMO === 'true') return true;
  if (typeof window !== 'undefined' && window.location.hostname.endsWith('github.io')) {
    return true;
  }
  return false;
}
export interface ApiMeta {
  dataSource: DataSourceMode;
  readOnlyDemoMode: boolean;
  storageMode: 'postgresql' | 'in-memory-preview' | 'static-browser-demo';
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
    storageMode: 'postgresql' | 'in-memory-preview' | 'static-browser-demo';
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
interface DemoState {
  user: SessionUser;
  settings: SystemSettings;
  lastSyncedAt: string;
  devices: ManagedWindowsDevice[];
  groups: DeploymentGroup[];
  updateRings: UpdateRingPolicy[];
  featurePolicies: FeatureUpdatePolicy[];
  qualityPolicies: QualityUpdatePolicy[];
  driverPolicies: DriverUpdatePolicy[];
  changeRequests: PolicyChangeRequest[];
  policyVersions: PolicyVersionRecord[];
  notifications: NotificationAlert[];
  auditLogs: AuditLogEntry[];
  members: RbacMember[];
  syncJobs: GraphSyncJob[];
}
const DEMO_PENDING_STATUSES = ['Downloading', 'Pending install', 'Pending restart'];
function demoTierCounts(devices: ManagedWindowsDevice[], tier: string) {
  const members = devices.filter((d) => d.deploymentGroup === tier);
  return {
    total: members.length,
    upToDate: members.filter((d) => d.updateStatus === 'Up to date').length,
    pending: members.filter((d) => DEMO_PENDING_STATUSES.includes(d.updateStatus)).length,
    failed: members.filter((d) => d.updateStatus === 'Failed').length,
  };
}
function createInitialDemoState(): DemoState {
  const now = '2026-12-21T01:00:00.000Z';
  const user: SessionUser = {
    id: 'demo-admin-01',
    displayName: 'Sandbox Update Admin',
    email: 'admin-demo@contoso-intune.local',
    role: 'Global Update Administrator',
    tenantName: 'Contoso Sandbox',
    tenantId: '00000000-0000-0000-0000-000000000001',
    authMode: 'demo-session',
    scopes: ['DeviceManagementManagedDevices.Read.All'],
    deviceScope: null,
  };
  const groups: DeploymentGroup[] = [
    {
      id: 'grp-pilot',
      name: 'Ring 0/1 - Pilot Validation',
      tier: 'Pilot',
      description: 'IT engineering, security reviewers, and early validation workstations.',
      entraGroupId: 'ent-grp-pilot-001',
      ringId: 'ring-pilot',
      ringName: 'Pilot Ring - Early Validation',
      maintenanceWindow: 'Daily 01:00-04:00 ICT',
      ownerEmail: 'pilot-lead@contoso-intune.local',
      deviceCount: 1,
      upToDateCount: 1,
      failedCount: 0,
      pendingCount: 0,
      compliancePercent: 100,
    },
    {
      id: 'grp-prod',
      name: 'Ring 2 - General Production Fleet',
      tier: 'Production',
      description: 'Standard enterprise laptops and desktops across corporate departments.',
      entraGroupId: 'ent-grp-prod-002',
      ringId: 'ring-prod',
      ringName: 'Production Ring - General Fleet',
      maintenanceWindow: 'Weekdays 22:00-05:00 ICT',
      ownerEmail: 'endpoint-ops@contoso-intune.local',
      deviceCount: 3,
      upToDateCount: 1,
      failedCount: 1,
      pendingCount: 1,
      compliancePercent: 33.3,
    },
    {
      id: 'grp-crit',
      name: 'Ring 3 - Critical Systems & Operations',
      tier: 'Critical Systems',
      description: 'High-availability operational endpoints with controlled maintenance windows.',
      entraGroupId: 'ent-grp-crit-003',
      ringId: 'ring-crit',
      ringName: 'Critical Systems Ring - Controlled',
      maintenanceWindow: 'Sunday 00:00-04:00 ICT',
      ownerEmail: 'soc-ops@contoso-intune.local',
      deviceCount: 1,
      upToDateCount: 0,
      failedCount: 1,
      pendingCount: 0,
      compliancePercent: 0,
    },
  ];
  const devices: ManagedWindowsDevice[] = [
    {
      id: 'dev-001',
      deviceName: 'WIN11-FIN-014',
      deviceId: 'intune-8821-fin014',
      azureAdDeviceId: 'aad-9910-fin014',
      assignedUser: 'Niran Wattana',
      userPrincipalName: 'niran.w@contoso-intune.local',
      department: 'Finance',
      windowsEdition: 'Windows 11 Enterprise',
      windowsVersion: '24H2',
      osBuild: '26100.2605',
      targetVersion: '24H2',
      deploymentGroupId: 'grp-prod',
      deploymentGroup: 'Production',
      ringName: 'Production Ring - General Fleet',
      lastCheckIn: '2026-12-20T23:40:00.000Z',
      daysSinceCheckIn: 0,
      updateStatus: 'Up to date',
      complianceStatus: 'Compliant',
      securityState: 'Current',
      pendingUpdatesCount: 0,
      lastErrorCode: undefined,
      lastErrorMessage: undefined,
      bitLockerStatus: 'Encrypted',

      bitLockerEncrypted: true,

      windows11Eligible: true,
      hardwareReadiness: {
      status: 'Eligible',
      tpmStatus: 'TPM 2.0 Verified',
      secureBootStatus: 'Enabled',
      cpuCompatible: true,
      ramGb: 16,
      storageFreeGb: 128,
      assessmentSource: 'Static Demo Telemetry',
      },
      updateHistory: [
        {
          id: 'uh-1',
          kbNumber: 'KB5048667',
          title: '2026-12 Cumulative Update for Windows 11 Version 24H2 (x64)',
          category: 'Security Quality Update',
          installedAt: now,
          result: 'Succeeded',
          },
      ],
    },
    {
      id: 'dev-002',
      deviceName: 'WIN11-ENG-003',
      deviceId: 'intune-8822-eng003',
      azureAdDeviceId: 'aad-9911-eng003',
      assignedUser: 'Kamon Chai',
      userPrincipalName: 'kamon.c@contoso-intune.local',
      department: 'Platform Engineering',
      windowsEdition: 'Windows 11 Enterprise',
      windowsVersion: '25H2',
      osBuild: '26200.2161',
      targetVersion: '25H2',
      deploymentGroupId: 'grp-pilot',
      deploymentGroup: 'Pilot',
      ringName: 'Pilot Ring - Early Validation',
      lastCheckIn: '2026-12-21T00:10:00.000Z',
      daysSinceCheckIn: 0,
      updateStatus: 'Up to date',
      complianceStatus: 'Compliant',
      securityState: 'Current',
      pendingUpdatesCount: 0,
      lastErrorCode: undefined,
      lastErrorMessage: undefined,
      bitLockerStatus: 'Encrypted',

      bitLockerEncrypted: true,

      windows11Eligible: true,
      hardwareReadiness: {
      status: 'Eligible',
      tpmStatus: 'TPM 2.0 Verified',
      secureBootStatus: 'Enabled',
      cpuCompatible: true,
      ramGb: 16,
      storageFreeGb: 128,
      assessmentSource: 'Static Demo Telemetry',
      },
      updateHistory: [
        {
          id: 'uh-2',
          kbNumber: 'KB5048685',
          title: '2026-12 Cumulative Update for Windows 11 Version 25H2 (x64)',
          category: 'Security Quality Update',
          installedAt: now,
          result: 'Succeeded',
          },
      ],
    },
    {
      id: 'dev-003',
      deviceName: 'WIN11-OPS-029',
      deviceId: 'intune-8823-ops029',
      azureAdDeviceId: 'aad-9912-ops029',
      assignedUser: 'Suda Boonmee',
      userPrincipalName: 'suda.b@contoso-intune.local',
      department: 'Operations',
      windowsEdition: 'Windows 11 Enterprise',
      windowsVersion: '24H2',
      osBuild: '26100.2314',
      targetVersion: '24H2',
      deploymentGroupId: 'grp-prod',
      deploymentGroup: 'Production',
      ringName: 'Production Ring - General Fleet',
      lastCheckIn: '2026-12-20T21:15:00.000Z',
      daysSinceCheckIn: 0,
      updateStatus: 'Failed',
      complianceStatus: 'Non-compliant',
      securityState: 'Critical',
      pendingUpdatesCount: 1,
      lastErrorCode: '0x800f0922',
      lastErrorMessage: 'Update installation failed during servicing phase.',
      bitLockerStatus: 'Encrypted',

      bitLockerEncrypted: true,

      windows11Eligible: true,
      hardwareReadiness: {
      status: 'Eligible',
      tpmStatus: 'TPM 2.0 Verified',
      secureBootStatus: 'Enabled',
      cpuCompatible: true,
      ramGb: 16,
      storageFreeGb: 128,
      assessmentSource: 'Static Demo Telemetry',
      },
      updateHistory: [
        {
          id: 'uh-3',
          kbNumber: 'KB5048667',
          title: '2026-12 Cumulative Update for Windows 11 Version 24H2 (x64)',
          category: 'Security Quality Update',
          installedAt: now,
          result: 'Succeeded',
                errorCode: '0x800f0922',
        },
      ],
    },
    {
      id: 'dev-004',
      deviceName: 'WIN11-SEC-008',
      deviceId: 'intune-8824-sec008',
      azureAdDeviceId: 'aad-9913-sec008',
      assignedUser: 'Prasert K.',
      userPrincipalName: 'prasert.k@contoso-intune.local',
      department: 'Security',
      windowsEdition: 'Windows 11 Enterprise',
      windowsVersion: '24H2',
      osBuild: '26100.2454',
      targetVersion: '24H2',
      deploymentGroupId: 'grp-crit',
      deploymentGroup: 'Critical Systems',
      ringName: 'Critical Systems Ring - Controlled',
      lastCheckIn: '2026-12-20T18:50:00.000Z',
      daysSinceCheckIn: 0,
      updateStatus: 'Pending restart',
      complianceStatus: 'In grace period',
      securityState: 'Exposed',
      pendingUpdatesCount: 1,
      lastErrorCode: undefined,
      lastErrorMessage: undefined,
      bitLockerStatus: 'Encrypted',

      bitLockerEncrypted: true,

      windows11Eligible: true,
      hardwareReadiness: {
      status: 'Eligible',
      tpmStatus: 'TPM 2.0 Verified',
      secureBootStatus: 'Enabled',
      cpuCompatible: true,
      ramGb: 16,
      storageFreeGb: 128,
      assessmentSource: 'Static Demo Telemetry',
      },
      updateHistory: [
        {
          id: 'uh-4',
          kbNumber: 'KB5048667',
          title: '2026-12 Cumulative Update for Windows 11 Version 24H2 (x64)',
          category: 'Security Quality Update',
          installedAt: now,
          result: 'Succeeded',
          },
      ],
    },
    {
      id: 'dev-005',
      deviceName: 'WIN10-LEG-041',
      deviceId: 'intune-8825-leg041',
      azureAdDeviceId: 'aad-9914-leg041',
      assignedUser: 'Wipa T.',
      userPrincipalName: 'wipa.t@contoso-intune.local',
      department: 'Logistics',
      windowsEdition: 'Windows 10 Enterprise',
      windowsVersion: '22H2',
      osBuild: '19045.5131',
      targetVersion: '24H2',
      deploymentGroupId: 'grp-prod',
      deploymentGroup: 'Production',
      ringName: 'Production Ring - General Fleet',
      lastCheckIn: '2026-08-10T10:00:00.000Z',
      daysSinceCheckIn: 133,
      updateStatus: 'Stale (>90d)',
      complianceStatus: 'Non-compliant',
      securityState: 'Not checked in 90+ days',
      pendingUpdatesCount: 3,
      lastErrorCode: '0x80070070',
      lastErrorMessage: 'Insufficient disk space on system drive for feature upgrade package.',
      bitLockerStatus: 'Not Encrypted',

      bitLockerEncrypted: true,

      windows11Eligible: true,
      hardwareReadiness: {
      status: 'Eligible',
      tpmStatus: 'TPM 2.0 Verified',
      secureBootStatus: 'Enabled',
      cpuCompatible: true,
      ramGb: 16,
      storageFreeGb: 128,
      assessmentSource: 'Static Demo Telemetry',
      },
      updateHistory: [
        {
          id: 'uh-5',
          kbNumber: 'KB5046613',
          title: '2026-11 Cumulative Update for Windows 10 Version 22H2',
          category: 'Security Quality Update',
          installedAt: now,
          result: 'Succeeded',
                errorCode: '0x80070070',
        },
      ],
    },
  ];
  const updateRings: UpdateRingPolicy[] = [
    {
      id: 'ring-pilot',
      name: 'Pilot Ring - Early Validation',
      description: 'Fast validation ring for Windows 11 quality and feature updates.',
      deploymentGroup: 'Pilot',
      assignedGroupId: 'ent-grp-pilot-001',
      apiPlane: 'Intune WUfB Ring API',
      qualityUpdateDeferralDays: 0,
      featureUpdateDeferralDays: 0,
      deadlineForQualityUpdatesDays: 2,
      deadlineForFeatureUpdatesDays: 7,
      gracePeriodDays: 1,
      autoRestartBehavior: 'Auto install and restart without end-user control',
      activeHoursStart: '08:00',
      activeHoursEnd: '18:00',
      allowWindows11Upgrade: true,
      assignedDevices: 1,
      complianceRate: 100,
      status: 'Active',
      lastModified: now,
      modifiedBy: user.email,
    },
    {
      id: 'ring-prod',
      name: 'Production Ring - General Fleet',
      description: 'Standard enterprise ring with controlled deferral and grace window.',
      deploymentGroup: 'Production',
      assignedGroupId: 'ent-grp-prod-002',
      apiPlane: 'Intune WUfB Ring API',
      qualityUpdateDeferralDays: 4,
      featureUpdateDeferralDays: 14,
      deadlineForQualityUpdatesDays: 7,
      deadlineForFeatureUpdatesDays: 21,
      gracePeriodDays: 3,
      autoRestartBehavior: 'Auto install and restart without end-user control',
      activeHoursStart: '08:00',
      activeHoursEnd: '18:00',
      allowWindows11Upgrade: true,
      assignedDevices: 3,
      complianceRate: 33.3,
      status: 'Active',
      lastModified: now,
      modifiedBy: user.email,
    },
    {
      id: 'ring-crit',
      name: 'Critical Systems Ring - Controlled',
      description: 'Strict maintenance window governance for critical operational endpoints.',
      deploymentGroup: 'Critical Systems',
      assignedGroupId: 'ent-grp-crit-003',
      apiPlane: 'Intune WUfB Ring API',
      qualityUpdateDeferralDays: 7,
      featureUpdateDeferralDays: 0,
      deadlineForQualityUpdatesDays: 10,
      deadlineForFeatureUpdatesDays: 14,
      gracePeriodDays: 2,
      autoRestartBehavior: 'Auto install and restart without end-user control',
      activeHoursStart: '07:00',
      activeHoursEnd: '19:00',
      allowWindows11Upgrade: false,
      assignedDevices: 1,
      complianceRate: 0,
      status: 'Active',
      lastModified: now,
      modifiedBy: user.email,
    },
  ];
  const featurePolicies: FeatureUpdatePolicy[] = [
    {
      id: 'fp-24h2',
      name: 'Enterprise Windows 11 24H2 Rollout',
      description: 'Standardizes Windows 11 feature level on version 24H2.',
      targetVersion: 'Windows 11, version 24H2',
      rolloutMode: 'Gradual Rollout',
      offerStartDate: '2026-11-01',
      deploymentGroup: 'Production',
      assignedGroupId: 'ent-grp-prod-002',
      apiPlane: 'WUfB Deployment Service (Graph)',
      succeededCount: demoTierCounts(devices, 'Production').upToDate,
      inProgressCount: demoTierCounts(devices, 'Production').pending,
      failedCount: demoTierCounts(devices, 'Production').failed,
      status: 'Active',
      lastModified: now,
    },
  ];
  const qualityPolicies: QualityUpdatePolicy[] = [
    {
      id: 'qp-2026-12b',
      name: 'December 2026 Security Baseline',
      description: 'Expedites high-severity security updates across pilot and production.',
      releaseId: '2026.12 B',
      kbArticle: 'KB5048667',
      expediteEnabled: true,
      daysUntilForcedReboot: 2,
      deploymentGroup: 'Pilot',
      assignedGroupId: 'ent-grp-pilot-001',
      apiPlane: 'WUfB Deployment Service (Graph)',
      installedCount: demoTierCounts(devices, 'Pilot').upToDate,
      pendingCount: demoTierCounts(devices, 'Pilot').pending,
      failedCount: demoTierCounts(devices, 'Pilot').failed,
      status: 'Active',
      lastModified: now,
    },
  ];
  const driverPolicies: DriverUpdatePolicy[] = [
    {
      id: 'dp-prod',
      name: 'Production Firmware & Driver Gate',
      description: 'Reviews recommended chipset, NIC, and storage drivers before deployment.',
      deploymentGroup: 'Production',
      assignedGroupId: 'ent-grp-prod-002',
      apiPlane: 'WUfB Deployment Service (Graph)',
      approvalMethod: 'Manual Review',
      deferralDays: 5,
      approvedDriversCount: 14,
      pendingReviewCount: 3,
      status: 'Active',
      lastModified: now,
    },
  ];
  const changeRequests: PolicyChangeRequest[] = [
    {
      id: 'CR-2026-018',
      title: 'Align Production Feature Deferral with WUfB DS Policy',
      changeType: 'Modify Update Ring',
      targetPolicyId: 'ring-prod',
      targetPolicyName: 'Production Ring - General Fleet',
      requestedByName: 'Niran Wattana',
      requestedByEmail: 'niran.w@contoso-intune.local',
      requestedAt: now,
      status: 'Pending Approval',
      payload: { featureUpdateDeferralDays: 0 },
      impact: {
        affectedDevicesCount: demoTierCounts(devices, 'Production').total,
        targetGroup: 'Production',
        apiPlane: 'Intune WUfB Ring API',
        conflictDetected: true,
      },
    },
  ];
  const policyVersions: PolicyVersionRecord[] = [
    {
      id: 'pv-001',
      policyId: 'ring-prod',
      policyName: 'Production Ring - General Fleet',
      versionNumber: 4,
      changeRequestId: 'CR-2026-014',
      createdAt: now,
      changedBy: 'admin-demo@contoso-intune.local',      snapshot: { qualityUpdateDeferralDays: 4, featureUpdateDeferralDays: 14 },
    },
  ];
  const notifications: NotificationAlert[] = [
    {
      id: 'alert-001',
      severity: 'Critical',
      category: 'Update Failure',
      title: 'Windows Update error 0x800f0922 on WIN11-OPS-029',
      message: 'Cumulative update installation failed on endpoint WIN11-OPS-029 in Operations.',
      recommendedAction: 'Inspect CBS/WindowsUpdate logs and verify CDN / partition health.',
      affectedCount: 1,
      acknowledged: false,
      createdAt: now,
      relatedModule: 'compliance',
    },
    {
      id: 'alert-002',
      severity: 'Warning',
      category: 'Policy Conflict',
      title: 'Ring feature deferral > 0d alongside active Feature Policy on Production',
      message: 'Both ring-level feature deferral (14d) and WUfB Feature Policy are configured.',
      recommendedAction: 'Set ring featureUpdateDeferralDays to 0d to prevent conflicting evaluation.',
      affectedCount: demoTierCounts(devices, 'Production').total,
      acknowledged: false,
      createdAt: now,
      relatedModule: 'policies',
    },
    {
      id: 'alert-003',
      severity: 'Info',
      category: 'Stale Device',
      title: 'Endpoint WIN10-LEG-041 has not checked in for >90 days',
      message: 'Last Intune check-in was over 90 days ago with low free storage.',
      recommendedAction: 'Verify physical connectivity and free up disk space before upgrade.',
      affectedCount: 1,
      acknowledged: false,
      createdAt: now,
      relatedModule: 'devices',
    },
  ];
  const auditLogs: AuditLogEntry[] = [
    {
      id: 'aud-001',      actorName: user.displayName,
      timestamp: now,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'System Setting',
      targetType: 'System Setting',
      targetName: user.email,
      result: 'Success',
      details: 'Seeded static demo audit entry.',
      sourceIp: '127.0.0.1',
      dataSource: 'mock-demo',
    },
    {
      id: 'aud-seed-01',
      timestamp: now,
      actorName: user.displayName,
      actorRole: user.role,
      action: 'System Setting',
      targetType: 'System Setting',
      targetName: user.email,
      result: 'Success',
      details: 'Initialized static browser demonstration dataset for GitHub Pages / offline preview.',
      actorEmail: user.email,
      sourceIp: '127.0.0.1',
      dataSource: 'mock-demo'
    },
  ];
  const members: RbacMember[] = [
    {
      id: 'rb-01',
      displayName: 'Sandbox Update Admin',
      email: 'admin-demo@contoso-intune.local',
      role: 'Global Update Administrator',
      department: 'IT Platform',
      entraObjectId: '00000000-0000-0000-0000-000000000101',
      deviceScope: null,
      syncSource: 'Seeded',
      lastSignIn: now,
      mfaEnabled: true,
    },
    {
      id: 'rb-02',
      displayName: 'Niran Wattana',
      email: 'niran.w@contoso-intune.local',
      role: 'Intune Policy Operator',
      department: 'Finance',
      entraObjectId: '00000000-0000-0000-0000-000000000102',
      deviceScope: { categories: ['Finance'] },
      syncSource: 'Seeded',
      lastSignIn: now,
      mfaEnabled: true,
    },
    {
      id: 'rb-03',
      displayName: 'Audit Reviewer',
      email: 'auditor-demo@contoso-intune.local',
      role: 'Compliance Auditor',
      department: 'Risk & Compliance',
      entraObjectId: '00000000-0000-0000-0000-000000000103',
      deviceScope: null,
      syncSource: 'Seeded',
      lastSignIn: now,
      mfaEnabled: true,
    },
  ];
  const syncJobs: GraphSyncJob[] = [
    {
      id: 'sync-demo-01',
      syncType: 'Manual',      devicesSynced: devices.length,
      status: 'Succeeded',
      policiesSynced: updateRings.length + featurePolicies.length + qualityPolicies.length,
      pagesFetched: 1,
      truncated: false,
      startedAt: now,
      completedAt: now,
    },
  ];
  return {
    user,
    settings: {
      readOnlyDemoMode: false,
      requireChangeConfirmation: true,
      staleDeviceThresholdDays: 90,
      complianceSlaTargetPercent: 90,
      alertOnFailureCountThreshold: 3,
      autoDetectApiOverlap: true,
    },
    lastSyncedAt: now,
    devices,
    groups,
    updateRings,
    featurePolicies,
    qualityPolicies,
    driverPolicies,
    changeRequests,
    policyVersions,
    notifications,
    auditLogs,
    members,
    syncJobs,
  };
}
let demoState: DemoState = createInitialDemoState();
function buildDemoMeta(): ApiMeta {
  return {
    dataSource: 'mock-demo',
    readOnlyDemoMode: demoState.settings.readOnlyDemoMode,
    storageMode: 'static-browser-demo',
    demoModeAllowed: true,
    lastSyncedAt: demoState.lastSyncedAt,
    disclaimer: 'Static browser demo mode on GitHub Pages: simulated Windows fleet telemetry and client-side state (no Express /api/* or PostgreSQL backend connected).',
    generatedAt: new Date().toISOString(),
  };
}
function recordDemoAudit(action: AuditLogEntry['action'], targetType: AuditLogEntry['targetType'], targetName: string, details: string): void {
  demoState.auditLogs = [{ id: `aud-${Date.now()}`, timestamp: new Date().toISOString(), actorName: demoState.user.displayName, actorRole: demoState.user.role, action, targetType, targetName, result: 'Success', details, actorEmail: demoState.user.email, sourceIp: '127.0.0.1', dataSource: 'mock-demo' }, ...demoState.auditLogs];
}
function computeConflicts(rings: UpdateRingPolicy[]): PolicyConflictWarning[] {
  return rings.filter((r) => r.featureUpdateDeferralDays > 0).map((r) => ({ id: `conflict-${r.id}`, groupName: r.deploymentGroup, entraGroupId: r.assignedGroupId || 'ent-grp-prod-002', severity: 'Medium', conflictingPolicies: [r.name, 'Enterprise Windows 11 24H2 Rollout'], recommendation: `Set feature deferral to 0 days on "${r.name}" so Feature Update policies govern OS upgrades without overlap.` }));
}
function buildDashboardOverview(): DashboardOverviewResponse {
  const totalDevices = demoState.devices.length;
  const upToDate = demoState.devices.filter((d) => d.updateStatus === 'Up to date').length;
  const pendingUpdates = demoState.devices.filter((d) => ['Pending restart', 'Downloading', 'Pending install'].includes(d.updateStatus)).length;
  const failedUpdates = demoState.devices.filter((d) => d.updateStatus === 'Failed').length;
  const staleDevices = demoState.devices.filter((d) => d.updateStatus === 'Stale (>90d)' || (d.daysSinceCheckIn !== null && d.daysSinceCheckIn > 90)).length;
  const compliantDevices = demoState.devices.filter((d) => d.complianceStatus === 'Compliant').length;
  const compliancePercentage = Number(((compliantDevices / Math.max(1, totalDevices)) * 100).toFixed(1));
  const win11EligibleCount = demoState.devices.filter((d) => d.windowsEdition.startsWith('Windows 10') && d.windows11Eligible === true).length;
  const activeAlertsCount = demoState.notifications.filter((n) => !n.acknowledged).length;
  const pct = (n: number) => Number(((n / Math.max(1, totalDevices)) * 100).toFixed(1));
  return {
    kpis: { totalDevices, upToDate, pendingUpdates, failedUpdates, staleDevices, unknownDevices: 0, unassignedGroupDevices: 0, compliantDevices, compliancePercentage, slaTargetPercent: demoState.settings.complianceSlaTargetPercent, win11EligibleCount, activeAlertsCount },
    securityBreakdown: [
      { key: 'Current', count: upToDate, percent: pct(upToDate), color: '#16A34A' },
      { key: 'Exposed', count: pendingUpdates, percent: pct(pendingUpdates), color: '#D97706' },
      { key: 'Critical', count: failedUpdates, percent: pct(failedUpdates), color: '#DC2626' },
      { key: 'Unknown build', count: 0, percent: 0, color: '#64748B' },
      { key: 'Not checked in 90+ days', count: staleDevices, percent: pct(staleDevices), color: '#475569' },
    ],
    versionDistribution: [
      { version: 'Win11 24H2', count: demoState.devices.filter((d) => d.windowsVersion === '24H2').length, percent: pct(demoState.devices.filter((d) => d.windowsVersion === '24H2').length) },
      { version: 'Win11 25H2', count: demoState.devices.filter((d) => d.windowsVersion === '25H2').length, percent: pct(demoState.devices.filter((d) => d.windowsVersion === '25H2').length) },
      { version: 'Win10 22H2', count: demoState.devices.filter((d) => d.windowsVersion === '22H2').length, percent: pct(demoState.devices.filter((d) => d.windowsVersion === '22H2').length) },
    ],
    featureCompliance: [
      { name: 'Target OS Aligned', value: totalDevices - staleDevices, color: '#0284C7' },
      { name: 'Feature Lag / Stale', value: staleDevices, color: '#D97706' },
    ],
    deploymentTrends: [
          { week: 'W-3', compliant: 0, upToDate: 0, failed: 1 },
          { week: 'W-2', compliant: 20, upToDate: 20, failed: 1 },
          { week: 'W-1', compliant: 20, upToDate: 20, failed: 1 },
          { week: 'Current', compliant: compliancePercentage, upToDate: pct(upToDate), failed: failedUpdates },
        ],
    ringSummaries: demoGroupTotals(),
    policyConflicts: computeConflicts(demoState.updateRings),
    recentAlerts: demoState.notifications.filter((n) => !n.acknowledged).slice(0, 4),
    meta: buildDemoMeta(),
  };
}
function buildReportRows(type: string): Record<string, string | number>[] {
  if (type === "failed") {
    return demoState.devices
      .filter((d) => d.updateStatus === "Failed" || d.complianceStatus === "Non-compliant")
      .map((d) => ({
        DeviceName: d.deviceName,
        User: d.assignedUser,
        Department: d.department,
        UpdateStatus: d.updateStatus,
        ComplianceStatus: d.complianceStatus,
        ErrorCode: d.lastErrorCode || "N/A",
        DaysSinceCheckIn: d.daysSinceCheckIn ?? 0,
      }));
  }
  if (type === "versions") {
    return demoState.devices.map((d) => ({
      DeviceName: d.deviceName,
      Edition: d.windowsEdition,
      Version: d.windowsVersion,
      Build: d.osBuild,
      TargetVersion: d.targetVersion,
      BitLocker: d.bitLockerStatus,
    }));
  }
  if (type === "history") {
    return demoState.devices.flatMap((d) =>
      d.updateHistory.map((h) => ({
        DeviceName: d.deviceName,
        KB: h.result,
        Category: h.category,
        Title: h.title,
        Status: h.result,
        InstalledAt: h.installedAt,
      }))
    );
  }
  return demoState.devices.map((d) => ({
    DeviceName: d.deviceName,
    AssignedUser: d.assignedUser,
    Department: d.department,
    DeploymentGroup: d.deploymentGroup,
    OSVersion: d.windowsEdition + " " + d.windowsVersion,
    UpdateStatus: d.updateStatus,
    ComplianceStatus: d.complianceStatus,
  }));
}
function escapeCsvCell(value: unknown): string {
  let str = String(value ?? "");
  if (/^[=+\-@\t\r]/.test(str)) str = "'" + str;
  return /[",\n\r]/.test(str) ? '"' + str.replace(/"/g, '""') + '"' : str;
}
function demoGroupTotals(): DeploymentGroup[] {
  return demoState.groups.map((group) => {
    const members = demoState.devices.filter((d) => d.deploymentGroup === group.tier);
    const compliant = members.filter((d) => d.complianceStatus === 'Compliant').length;
    return {
      ...group,
      deviceCount: members.length,
      upToDateCount: members.filter((d) => d.updateStatus === 'Up to date').length,
      pendingCount: members.filter((d) => ['Downloading', 'Pending install', 'Pending restart'].includes(d.updateStatus)).length,
      failedCount: members.filter((d) => d.updateStatus === 'Failed').length,
      compliancePercent: members.length ? Number(((compliant / members.length) * 100).toFixed(1)) : 100,
    };
  });
}
async function handleStaticDemo<T>(path: string, options: RequestInit = {}): Promise<T> {
  const [rawPath] = path.split('?');
  const method = (options.method || 'GET').toUpperCase();
  if (rawPath === '/api/auth/session' || rawPath === '/api/auth/demo-login') return { token: 'static-demo-token', user: demoState.user, availableProfiles: [{ id: demoState.user.id, displayName: demoState.user.displayName, email: demoState.user.email, role: demoState.user.role }], meta: buildDemoMeta() } as T;
  if (rawPath === '/api/auth/admin-bootstrap-status') return { demoAllowed: true, envPasscodeConfigured: false, claimed: true, entraSsoConfigured: false } as T;
  if (rawPath === '/api/dashboard/overview') return buildDashboardOverview() as T;
  if (rawPath === '/api/devices') {
    const sp = new URLSearchParams(path.includes('?') ? path.split('?')[1] : '');
    const search = (sp.get('search') || '').trim().toLowerCase();
    const updFilter = sp.get('updateStatus') || 'all';
    const compFilter = sp.get('complianceStatus') || 'all';
    const grpFilter = sp.get('deploymentGroup') || 'all';
    const verFilter = sp.get('osVersion') || 'all';
    const sortKey = (sp.get('sort') || 'deviceName') as keyof ManagedWindowsDevice;
    const sortDir = sp.get('dir') === 'desc' ? -1 : 1;
    const page = Math.max(1, Number(sp.get('page') || 1));
    const pageSize = Math.max(1, Number(sp.get('pageSize') || 50));
    let filtered = [...demoState.devices];
    if (search) filtered = filtered.filter((d) => d.deviceName.toLowerCase().includes(search) || d.deviceId.toLowerCase().includes(search) || d.assignedUser.toLowerCase().includes(search) || d.department.toLowerCase().includes(search) || d.osBuild.toLowerCase().includes(search));
    if (updFilter !== 'all') filtered = filtered.filter((d) => d.updateStatus === updFilter);
    if (compFilter !== 'all') filtered = filtered.filter((d) => d.complianceStatus === compFilter);
    if (grpFilter !== 'all') filtered = filtered.filter((d) => d.deploymentGroup === grpFilter);
    if (verFilter !== 'all') filtered = filtered.filter((d) => d.windowsVersion === verFilter);
    filtered.sort((a, b) => String(a[sortKey] ?? '').localeCompare(String(b[sortKey] ?? '')) * sortDir);
    const filteredCount = filtered.length;
    const totalPages = Math.max(1, Math.ceil(filteredCount / pageSize));
    const safePage = Math.min(page, totalPages);
    return { devices: filtered.slice((safePage - 1) * pageSize, safePage * pageSize), totalCount: demoState.devices.length, filteredCount, page: safePage, pageSize, totalPages, meta: buildDemoMeta() } as T;
  }
  if (rawPath === '/api/policies') return { updateRings: demoState.updateRings, featurePolicies: demoState.featurePolicies, qualityPolicies: demoState.qualityPolicies, driverPolicies: demoState.driverPolicies, conflicts: computeConflicts(demoState.updateRings), groups: demoGroupTotals(), changeRequests: demoState.changeRequests, policyVersions: demoState.policyVersions, meta: buildDemoMeta() } as T;
  if (rawPath.startsWith('/api/policies/rings/') && method === 'PATCH') {
    const id = decodeURIComponent(rawPath.replace('/api/policies/rings/', ''));
    const body = options.body ? (JSON.parse(String(options.body)) as Partial<UpdateRingPolicy>) : {};
    demoState.updateRings = demoState.updateRings.map((r) => r.id === id ? { ...r, ...body, lastModified: new Date().toISOString(), modifiedBy: demoState.user.email } : r);
    recordDemoAudit('Update Ring', 'Update Ring', id, `Updated ring fields: ${Object.keys(body).join(', ')}`);
    return { ok: true, meta: buildDemoMeta() } as T;
  }
  if (rawPath === '/api/policies/rings' && method === 'POST') {
    const body = options.body ? (JSON.parse(String(options.body)) as Partial<UpdateRingPolicy>) : {};
    const now = new Date().toISOString();
    const newRing: UpdateRingPolicy = { id: `ring-${Date.now()}`, name: String(body.name || 'Custom Ring'), description: String(body.description || 'Created in static browser demo.'), deploymentGroup: (body.deploymentGroup as DeploymentGroupType) || 'Production', assignedGroupId: 'ent-grp-prod-002', apiPlane: 'Intune WUfB Ring API', qualityUpdateDeferralDays: Number(body.qualityUpdateDeferralDays ?? 5), featureUpdateDeferralDays: Number(body.featureUpdateDeferralDays ?? 0), deadlineForQualityUpdatesDays: Number(body.deadlineForQualityUpdatesDays ?? 5), deadlineForFeatureUpdatesDays: Number(body.deadlineForFeatureUpdatesDays ?? 14), gracePeriodDays: Number(body.gracePeriodDays ?? 2), autoRestartBehavior: (body.autoRestartBehavior as UpdateRingPolicy['autoRestartBehavior']) || 'Auto install and restart without end-user control', activeHoursStart: '08:00', activeHoursEnd: '18:00', allowWindows11Upgrade: Boolean(body.allowWindows11Upgrade ?? true), assignedDevices: 3, complianceRate: 85, status: 'Active', lastModified: now, modifiedBy: demoState.user.email };
    demoState.updateRings = [...demoState.updateRings, newRing];
    recordDemoAudit('Update Ring', 'Update Ring', newRing.name, 'Created ring in static browser demo.');
    return { ring: newRing, meta: buildDemoMeta() } as T;
  }
  if (rawPath === '/api/policies/feature' && method === 'POST') {
    const body = options.body ? (JSON.parse(String(options.body)) as Partial<FeatureUpdatePolicy>) : {};
    const created: FeatureUpdatePolicy = { id: `fp-${Date.now()}`, name: String(body.name || 'Feature Rollout'), description: String(body.description || 'Static demo feature policy.'), targetVersion: String(body.targetVersion || 'Windows 11, version 24H2'), rolloutMode: (body.rolloutMode as FeatureUpdatePolicy['rolloutMode']) || 'Gradual Rollout', offerStartDate: String(body.offerStartDate || '2026-12-21'), deploymentGroup: (body.deploymentGroup as DeploymentGroupType) || 'Production', assignedGroupId: 'ent-grp-prod-002', apiPlane: 'WUfB Deployment Service (Graph)', succeededCount: 0, inProgressCount: 5, failedCount: 0, status: 'Active', lastModified: new Date().toISOString() };
    demoState.featurePolicies = [...demoState.featurePolicies, created];
    recordDemoAudit('Feature Policy', 'Feature Policy', created.name, 'Created feature policy in demo.');
    return { policy: created, meta: buildDemoMeta() } as T;
  }
  if (rawPath === '/api/policies/quality' && method === 'POST') {
    const body = options.body ? (JSON.parse(String(options.body)) as Partial<QualityUpdatePolicy>) : {};
    const created: QualityUpdatePolicy = { id: `qp-${Date.now()}`, name: String(body.name || 'Quality Rollout'), description: String(body.description || 'Static demo quality policy.'), releaseId: String(body.releaseId || '2026.12 B'), kbArticle: String(body.kbArticle || 'KB5048667'), expediteEnabled: Boolean(body.expediteEnabled ?? true), daysUntilForcedReboot: Number(body.daysUntilForcedReboot ?? 2), deploymentGroup: (body.deploymentGroup as DeploymentGroupType) || 'Pilot', assignedGroupId: 'ent-grp-pilot-001', apiPlane: 'WUfB Deployment Service (Graph)', installedCount: 0, pendingCount: 8, failedCount: 0, status: 'Active', lastModified: new Date().toISOString() };
    demoState.qualityPolicies = [...demoState.qualityPolicies, created];
    recordDemoAudit('Quality Policy', 'Quality Policy', created.name, 'Created quality policy in demo.');
    return { policy: created, meta: buildDemoMeta() } as T;
  }
  if (rawPath.startsWith('/api/policies/driver/') && method === 'PATCH') {
    const id = decodeURIComponent(rawPath.replace('/api/policies/driver/', ''));
    demoState.driverPolicies = demoState.driverPolicies.map((dp) => dp.id === id ? { ...dp, approvedDriversCount: dp.approvedDriversCount + dp.pendingReviewCount, pendingReviewCount: 0 } : dp);
    recordDemoAudit('Driver Policy', 'Driver Policy', id, 'Approved pending drivers in static demo.');
    return { ok: true, meta: buildDemoMeta() } as T;
  }
  if (rawPath === '/api/change-requests' && method === 'POST') {
    const body = options.body ? (JSON.parse(String(options.body)) as { title?: string; changeType?: PolicyChangeRequest['changeType']; targetPolicyId?: string; targetPolicyName?: string; deploymentGroup?: DeploymentGroupType; payload?: Record<string, unknown>; }) : {};
    const targetGroup: DeploymentGroupType = body.deploymentGroup || 'Production';
    const apiPlane: ApiPlane = 'Intune WUfB Ring API';
    const cr: PolicyChangeRequest = { id: `CR-2026-${Math.floor(100 + Math.random() * 899)}`, title: String(body.title || 'Policy Change Request'), changeType: body.changeType || 'Modify Update Ring', targetPolicyId: body.targetPolicyId || 'ring-prod', targetPolicyName: String(body.targetPolicyName || 'Production Ring - General Fleet'), requestedByName: demoState.user.displayName, requestedByEmail: demoState.user.email, requestedAt: new Date().toISOString(), status: 'Approved', payload: body.payload || {}, impact: { affectedDevicesCount: 16, targetGroup, apiPlane, conflictDetected: false } };
    demoState.changeRequests = [cr, ...demoState.changeRequests];
    recordDemoAudit('Update Ring', 'Update Ring', cr.id, cr.title);
    return { changeRequest: cr, meta: buildDemoMeta() } as T;
  }
  if (rawPath.includes('/api/change-requests/') && method === 'POST') {
    const parts = rawPath.split('/');
    const crId = decodeURIComponent(parts[3] || '');
    const action = parts[4] || '';
    demoState.changeRequests = demoState.changeRequests.map((cr) => {
      if (cr.id !== crId) return cr;
      if (action === 'approve' || action === 'break-glass-approve') return { ...cr, status: 'Approved' };
      if (action === 'deploy') return { ...cr, status: 'Deployed' };
      if (action === 'rollback') return { ...cr, status: 'Rolled Back', rollbackNotes: 'Reverted in static demo.' };
      if (action === 'reconcile') return { ...cr, recoveryNotes: 'Reconciled in static demo.' };
      return cr;
    });
    recordDemoAudit('Update Ring', 'Update Ring', crId, `Action ${action} in static demo.`);
    return { ok: true, meta: buildDemoMeta() } as T;
  }
  if (rawPath === '/api/groups') return { groups: demoGroupTotals().map((g) => ({ ...g, devices: demoState.devices.filter((d) => d.deploymentGroup === g.tier) })), meta: buildDemoMeta() } as T;
  if (rawPath === '/api/groups/reassign-device' && method === 'PATCH') {
    const body = options.body ? (JSON.parse(String(options.body)) as { deviceId?: string; targetGroupId?: string }) : {};
    const targetGrp = demoState.groups.find((g) => g.id === body.targetGroupId);
    if (body.deviceId && targetGrp) {
      demoState.devices = demoState.devices.map((d) => d.id === body.deviceId ? { ...d, deploymentGroupId: targetGrp.id, deploymentGroup: targetGrp.tier, ringName: targetGrp.ringName } : d);
      recordDemoAudit('Deployment Group', 'Deployment Group', body.deviceId, `Moved to ${targetGrp.tier}`);
    }
    return { ok: true, meta: buildDemoMeta() } as T;
  }
  if (rawPath === '/api/compliance') {
    const totalDevices = demoState.devices.length;
    const compliantCount = demoState.devices.filter((d) => d.complianceStatus === 'Compliant').length;
    const nonCompliantDevices = demoState.devices.filter((d) => d.complianceStatus !== 'Compliant');
    const gracePeriodCount = demoState.devices.filter((d) => d.complianceStatus === 'In grace period').length;
    const failedCount = demoState.devices.filter((d) => d.updateStatus === 'Failed').length;
    const staleCount = demoState.devices.filter((d) => d.updateStatus === 'Stale (>90d)' || (d.daysSinceCheckIn !== null && d.daysSinceCheckIn > 90)).length;
    return { summary: { totalDevices, compliantCount, nonCompliantCount: nonCompliantDevices.length, gracePeriodCount, unknownCount: 0, failedCount, staleCount, slaTargetPercent: demoState.settings.complianceSlaTargetPercent }, nonCompliantDevices, errorCodeBreakdown: [{ code: '0x800f0922', count: 1, message: 'Servicing / CDN reachability check failed during cumulative update installation.', devices: ['WIN11-OPS-029'] }, { code: '0x80070070', count: 1, message: 'Low free disk space on system partition during update package staging.', devices: ['WIN10-LEG-041'] }], departmentCompliance: ['Finance', 'Platform Engineering', 'Operations', 'Security', 'Logistics'].map((dept) => { const list = demoState.devices.filter((d) => d.department === dept); const comp = list.filter((d) => d.complianceStatus === 'Compliant').length; const fail = list.filter((d) => d.updateStatus === 'Failed').length; return { department: dept, total: list.length, compliant: comp, failed: fail, compliancePercent: Number(((comp / Math.max(1, list.length)) * 100).toFixed(1)) }; }), policyConflicts: computeConflicts(demoState.updateRings), meta: buildDemoMeta() } as T;
  }
  if (rawPath === '/api/reports/preview') {
    const type = new URLSearchParams(path.includes('?') ? path.split('?')[1] : '').get('type') || 'compliance';
    const rows = buildReportRows(type);
    return { title: `Report Preview (${type})`, type, totalRows: rows.length, rows, meta: buildDemoMeta() } as T;
  }
  if (rawPath === '/api/notifications') return { notifications: demoState.notifications, unreadCount: demoState.notifications.filter((n) => !n.acknowledged).length, meta: buildDemoMeta() } as T;
  if (rawPath.startsWith('/api/notifications/') && rawPath.endsWith('/acknowledge') && method === 'PATCH') {
    const id = decodeURIComponent(rawPath.replace('/api/notifications/', '').replace('/acknowledge', ''));
    const body = options.body ? (JSON.parse(String(options.body)) as { acknowledged?: boolean }) : {};
    demoState.notifications = demoState.notifications.map((n) => n.id === id ? { ...n, acknowledged: Boolean(body.acknowledged) } : n);
    return { ok: true, meta: buildDemoMeta() } as T;
  }
  if (rawPath === '/api/audit-logs') {
    const sp = new URLSearchParams(path.includes('?') ? path.split('?')[1] : '');
    const search = (sp.get('search') || '').trim().toLowerCase();
    const resultFilter = sp.get('result') || 'all';
    let logs = [...demoState.auditLogs];
    if (search) logs = logs.filter((l) => l.actorName.toLowerCase().includes(search) || l.action.toLowerCase().includes(search) || l.targetName.toLowerCase().includes(search) || l.details.toLowerCase().includes(search));
    if (resultFilter !== 'all') logs = logs.filter((l) => l.result === resultFilter);
    return { logs, totalCount: logs.length, meta: buildDemoMeta() } as T;
  }
  if (rawPath === '/api/system/status') return { graph: { activeMode: 'mock-demo', requestedMode: 'static-browser-demo', entraConfigured: false, databaseConfigured: false, storageMode: 'static-browser-demo', tenantIdMasked: null, clientIdMasked: null, graphBaseUrl: 'https://graph.microsoft.com/beta', connectionHealth: { configured: false, authenticated: false, connected: false, healthy: false, circuitBreakerState: 'CLOSED', lastError: 'Static browser demo mode (no backend server connected).' }, requiredLeastPrivilegeScopes: [{ scope: 'DeviceManagementManagedDevices.Read.All', phase: 'Phase 2', purpose: 'Read managed Windows endpoint inventory, OS builds, and compliance states.' }], graphEndpoints: [{ module: 'Devices', method: 'GET', endpoint: '/deviceManagement/managedDevices', apiPlane: 'Microsoft Graph Beta' }], disclaimer: buildDemoMeta().disclaimer }, graphTelemetry: { requestsTotal: 0, retriesTotal: 0, throttles429Total: 0, tokenRefreshesTotal: 0, circuitOpensTotal: 0, lastSyncDurationMs: 12 }, sync: { syncInFlight: false, lastSyncedAt: demoState.lastSyncedAt, recentJobs: demoState.syncJobs }, settings: demoState.settings, meta: buildDemoMeta() } as T;
  if (rawPath === '/api/system/settings' && method === 'PATCH') {
    const body = options.body ? (JSON.parse(String(options.body)) as Partial<SystemSettings>) : {};
    demoState.settings = { ...demoState.settings, ...body };
    recordDemoAudit('System Setting', 'System Setting', 'SystemSettings', JSON.stringify(body));
    return { settings: demoState.settings, meta: buildDemoMeta() } as T;
  }
  if (rawPath === '/api/sync/trigger' && method === 'POST') {
    const now = new Date().toISOString();
    demoState.lastSyncedAt = now;
    const job: GraphSyncJob = { id: `sync-demo-${Date.now()}`, syncType: 'Manual', status: 'Succeeded', devicesSynced: demoState.devices.length, policiesSynced: demoState.updateRings.length + demoState.featurePolicies.length + demoState.qualityPolicies.length, pagesFetched: 1, truncated: false, startedAt: now, completedAt: now };
    demoState.syncJobs = [job, ...demoState.syncJobs];
    recordDemoAudit('System Setting', 'System Setting', job.id, 'Refreshed static demo dataset.');
    return { job, sync: { syncInFlight: false, lastSyncedAt: now, recentJobs: demoState.syncJobs }, meta: buildDemoMeta() } as T;
  }
  if (rawPath === '/api/admin/rbac') return { members: demoState.members, meta: buildDemoMeta() } as T;
  if (rawPath === '/api/admin/audit-integrity') return { integrity: { verified: true, chainedEntriesCount: demoState.auditLogs.length, brokenEntryIds: [], latestEntryHash: 'static-demo-chain-verified' }, breakGlassEvents: [], meta: buildDemoMeta() } as T;
  return { ok: true, meta: buildDemoMeta() } as T;
}
async function requestJson<T>(path: string, options: RequestInit = {}): Promise<T> {
  if (isStaticDemoMode()) return handleStaticDemo<T>(path, options);
  const headers = new Headers(options.headers);
  if (!headers.has('Content-Type') && options.body) headers.set('Content-Type', 'application/json');
  headers.set('X-Requested-With', 'XMLHttpRequest');
  if (inMemoryAuthToken) headers.set('Authorization', `Bearer ${inMemoryAuthToken}`);
  try {
    const response = await fetch(path, { ...options, headers, credentials: 'same-origin' });
    const text = await response.text();
    let parsed: unknown = {};
    if (text) { try { parsed = JSON.parse(text); } catch { parsed = { error: text }; } }
    if (!response.ok) {
      const errObj = parsed as { error?: string; code?: string };
      throw new ApiError(errObj.error || `Request failed (${response.status})`, response.status, errObj.code);
    }
    return parsed as T;
  } catch (err) {
    if (err instanceof ApiError) throw err;
    // Never fall back to fabricated data when the real API is unreachable: an admin could mistake it for live fleet data.
    // Static demo mode is only entered explicitly (VITE_STATIC_DEMO build flag, *.github.io host, or setStaticDemoMode).
    throw new ApiError('Cannot reach the API. Check the connection and try again.', 0, 'NETWORK_ERROR');
  }
}
export const apiClient = {
  getSession: () => requestJson<{ user: SessionUser; availableProfiles: ProfileSummary[]; meta: ApiMeta }>('/api/auth/session'),
  async demoLogin() { const data = await requestJson<{ token: string; user: SessionUser; availableProfiles: ProfileSummary[]; meta: ApiMeta }>('/api/auth/demo-login', { method: 'POST', body: JSON.stringify({}) }); setAuthToken(data.token); return data; },
  getAdminBootstrapStatus: () => requestJson<AdminBootstrapStatus>('/api/auth/admin-bootstrap-status'),
  async claimSandboxAdmin(passcode: string) { const data = await requestJson<{ token: string; user: SessionUser; meta: ApiMeta }>('/api/auth/claim-admin', { method: 'POST', body: JSON.stringify({ passcode }) }); setAuthToken(data.token); return data; },
  async elevateSession(params: { passcode: string; targetRole?: AdminRole; memberId?: string }) { const data = await requestJson<{ token: string; user: SessionUser; meta: ApiMeta }>('/api/auth/elevate', { method: 'POST', body: JSON.stringify(params) }); setAuthToken(data.token); return data; },
  async logout() { await requestJson('/api/auth/logout', { method: 'POST' }); setAuthToken(null); },
  getDashboardOverview: () => requestJson<DashboardOverviewResponse>('/api/dashboard/overview'),
  getDevices: (params?: { search?: string; updateStatus?: string; complianceStatus?: string; deploymentGroup?: string; osVersion?: string; sort?: string; dir?: 'asc' | 'desc'; page?: number; pageSize?: number; }) => { const qs = new URLSearchParams(); if (params?.search) qs.set('search', params.search); if (params?.updateStatus && params.updateStatus !== 'all') qs.set('updateStatus', params.updateStatus); if (params?.complianceStatus && params.complianceStatus !== 'all') qs.set('complianceStatus', params.complianceStatus); if (params?.deploymentGroup && params.deploymentGroup !== 'all') qs.set('deploymentGroup', params.deploymentGroup); if (params?.osVersion && params.osVersion !== 'all') qs.set('osVersion', params.osVersion); if (params?.sort) { qs.set('sort', params.sort); qs.set('dir', params.dir ?? 'asc'); } if (params?.page) qs.set('page', String(params.page)); if (params?.pageSize) qs.set('pageSize', String(params.pageSize)); return requestJson<{ devices: ManagedWindowsDevice[]; totalCount: number; filteredCount: number; page: number; pageSize: number; totalPages: number; meta: ApiMeta }>(`/api/devices${qs.toString() ? `?${qs.toString()}` : ''}`); },
  getDeviceDetail: (id: string) => requestJson<{ device: ManagedWindowsDevice; meta: ApiMeta }>(`/api/devices/${encodeURIComponent(id)}`),
  getPolicies: () => requestJson<PoliciesResponse>('/api/policies'),
  createRing: (payload: Record<string, unknown>) => requestJson('/api/policies/rings', { method: 'POST', body: JSON.stringify(payload) }),
  updateRing: (id: string, payload: Record<string, unknown>) => requestJson(`/api/policies/rings/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(payload) }),
  createFeaturePolicy: (payload: Record<string, unknown>) => requestJson('/api/policies/feature', { method: 'POST', body: JSON.stringify(payload) }),
  createQualityPolicy: (payload: Record<string, unknown>) => requestJson('/api/policies/quality', { method: 'POST', body: JSON.stringify(payload) }),
  updateDriverPolicy: (id: string, payload: Record<string, unknown>) => requestJson(`/api/policies/driver/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(payload) }),
  createChangeRequest: (payload: { title: string; changeType: PolicyChangeRequest['changeType']; targetPolicyId?: string; targetPolicyName: string; deploymentGroup: DeploymentGroupType; payload: Record<string, unknown>; }) => requestJson<{ changeRequest: PolicyChangeRequest; meta: ApiMeta }>('/api/change-requests', { method: 'POST', body: JSON.stringify(payload) }),
  approveChangeRequest: (id: string, decision: 'Approved' | 'Rejected', notes?: string) => requestJson(`/api/change-requests/${encodeURIComponent(id)}/approve`, { method: 'POST', body: JSON.stringify({ decision, notes }) }),
  breakGlassApproveChangeRequest: (id: string, payload: { incidentTicket: string; justification: string; breakGlassPassphrase?: string }) => requestJson<{ changeRequest: PolicyChangeRequest; breakGlassEvent: BreakGlassEvent; meta: ApiMeta }>(`/api/change-requests/${encodeURIComponent(id)}/break-glass-approve`, { method: 'POST', body: JSON.stringify({ ...payload, confirmBreakGlass: true }) }),
  deployChangeRequest: (id: string, idempotencyKey: string) => requestJson(`/api/change-requests/${encodeURIComponent(id)}/deploy`, { method: 'POST', headers: { 'Idempotency-Key': idempotencyKey }, body: JSON.stringify({ confirmed: true }) }),
  rollbackChangeRequest: (id: string, idempotencyKey: string) => requestJson(`/api/change-requests/${encodeURIComponent(id)}/rollback`, { method: 'POST', headers: { 'Idempotency-Key': idempotencyKey }, body: JSON.stringify({ confirmed: true }) }),
  reconcileChangeRequest: (id: string) => requestJson<{ reconciled: boolean; outcome: string; changeRequest: PolicyChangeRequest; meta: ApiMeta }>(`/api/change-requests/${encodeURIComponent(id)}/reconcile`, { method: 'POST', body: JSON.stringify({}) }),
  reconcileStuckChangeRequests: () => requestJson<{ inspected: number; reconciled: number; errors: number; meta: ApiMeta }>('/api/change-requests/reconcile', { method: 'POST', body: JSON.stringify({}) }),
  getGroups: () => requestJson<{ groups: Array<DeploymentGroup & { devices: ManagedWindowsDevice[] }>; meta: ApiMeta }>('/api/groups'),
  reassignDeviceGroup: (deviceId: string, targetGroupId: string, confirmed: boolean) => requestJson('/api/groups/reassign-device', { method: 'PATCH', body: JSON.stringify({ deviceId, targetGroupId, confirmed }) }),
  getCompliance: () => requestJson<ComplianceResponse>('/api/compliance'),
  getReportPreview: (type: string) => requestJson<{ title: string; type: string; totalRows: number; rows: Record<string, string | number>[]; meta: ApiMeta }>(`/api/reports/preview?type=${encodeURIComponent(type)}`),
  async downloadReport(type: string, format: 'csv' | 'xlsx', filters: Record<string, string> = {}): Promise<string> {
    if (isStaticDemoMode()) {
      const rows = buildReportRows(type);
      const cols = rows.length > 0 ? Object.keys(rows[0]) : ['Info'];
      const lines = [cols.map(escapeCsvCell).join(','), ...rows.map((r) => cols.map((c) => escapeCsvCell(r[c])).join(','))];
      const filename = `intune_demo_report_${type}.${format === 'xlsx' ? 'csv' : format}`;
      if (typeof document !== 'undefined') {
        const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url; link.download = filename; document.body.appendChild(link); link.click(); link.remove(); URL.revokeObjectURL(url);
      }
      recordDemoAudit('Report Export', 'Report Export', filename, `Exported ${type} (${format}) in static demo.`);
      return filename;
    }
    const headers = new Headers();
    if (inMemoryAuthToken) headers.set('Authorization', `Bearer ${inMemoryAuthToken}`);
    const response = await fetch(`/api/reports/export?${new URLSearchParams({ ...filters, type, format })}`, { headers, credentials: 'same-origin' });
    if (!response.ok) throw new ApiError('Report export failed.', response.status);
    const blob = await response.blob();
    const disposition = response.headers.get('Content-Disposition') || '';
    const match = disposition.match(/filename="([^"]+)"/);
    const filename = match ? match[1] : `intune_report_${type}.${format}`;
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = objectUrl; link.download = filename; document.body.appendChild(link); link.click(); link.remove(); URL.revokeObjectURL(objectUrl);
    return filename;
  },
  getNotifications: () => requestJson<{ notifications: NotificationAlert[]; unreadCount: number; meta: ApiMeta }>('/api/notifications'),
  acknowledgeNotification: (id: string, acknowledged: boolean) => requestJson(`/api/notifications/${encodeURIComponent(id)}/acknowledge`, { method: 'PATCH', body: JSON.stringify({ acknowledged }) }),
  getAuditLogs: (params?: { search?: string; result?: string }) => { const qs = new URLSearchParams(); if (params?.search) qs.set('search', params.search); if (params?.result && params.result !== 'all') qs.set('result', params.result); return requestJson<{ logs: AuditLogEntry[]; totalCount: number; meta: ApiMeta }>(`/api/audit-logs${qs.toString() ? `?${qs.toString()}` : ''}`); },
  getSystemStatus: () => requestJson<SystemStatusResponse>('/api/system/status'),
  probeGraphConnectivity: () => requestJson<{ connected: boolean; graph: SystemStatusResponse['graph']; meta: ApiMeta }>('/api/system/probe-graph', { method: 'POST', body: JSON.stringify({}) }),
  triggerSync: () => requestJson<{ job: GraphSyncJob; sync: SystemStatusResponse['sync']; meta: ApiMeta }>('/api/sync/trigger', { method: 'POST', body: JSON.stringify({}) }),
  updateSystemSettings: (payload: Partial<SystemSettings>) => requestJson<{ settings: SystemSettings; meta: ApiMeta }>('/api/system/settings', { method: 'PATCH', body: JSON.stringify(payload) }),
  getRbacMembers: () => requestJson<{ members: RbacMember[]; meta: ApiMeta }>('/api/admin/rbac'),
  updateRbacRole: (memberId: string, role: AdminRole, confirmed: boolean) => requestJson(`/api/admin/rbac/${encodeURIComponent(memberId)}`, { method: 'PATCH', body: JSON.stringify({ role, confirmed }) }),
  updateRbacDeviceScope: (memberId: string, deviceScope: DeviceScope | null, confirmed: boolean) => requestJson(`/api/admin/rbac/${encodeURIComponent(memberId)}/device-scope`, { method: 'PATCH', body: JSON.stringify({ deviceScope, confirmed }) }),
  syncEntraRbac: () => requestJson<{ syncResult: { syncedCount: number; roleUpdates: number; revokedSessions: number; skippedReason?: string }; members: RbacMember[]; meta: ApiMeta }>('/api/admin/rbac/sync-entra', { method: 'POST', body: JSON.stringify({}) }),
  getAuditIntegrity: () => requestJson<{ integrity: AuditIntegrityReport; breakGlassEvents: BreakGlassEvent[]; meta: ApiMeta }>('/api/admin/audit-integrity'),
};
