export type DataSourceMode = 'mock-demo' | 'microsoft-graph-live';

export type AdminRole =
  | 'Global Update Administrator'
  | 'Intune Policy Operator'
  | 'Compliance Auditor';

export type UpdateStatus =
  | 'Up to date'
  | 'Pending restart'
  | 'Downloading'
  | 'Pending install'
  | 'Failed'
  | 'Stale (>90d)';

export type ComplianceStatus = 'Compliant' | 'Non-compliant' | 'In grace period';

export type SecurityUpdateState =
  | 'Current'
  | 'Exposed'
  | 'Critical'
  | 'Unknown build'
  | 'Not checked in 90+ days';

export type DeploymentGroupType = 'Pilot' | 'Production' | 'Critical Systems';

export type ApiPlane = 'Intune WUfB Ring API' | 'WUfB Deployment Service (Graph)';

export interface DeviceUpdateHistoryItem {
  id: string;
  kbNumber: string;
  title: string;
  category: 'Security Quality Update' | 'Feature Update' | 'Driver Update' | 'Servicing Stack';
  installedAt: string;
  result: 'Succeeded' | 'Failed' | 'Pending Restart' | 'In Progress';
  errorCode?: string;
}

export interface ManagedWindowsDevice {
  id: string;
  deviceId: string;
  azureAdDeviceId: string;
  deviceName: string;
  assignedUser: string;
  userPrincipalName: string;
  department: string;
  windowsEdition: 'Windows 11 Enterprise' | 'Windows 11 Pro' | 'Windows 10 Enterprise' | 'Windows 10 Pro';
  windowsVersion: '24H2' | '23H2' | '22H2' | '21H2';
  osBuild: string;
  targetVersion: string;
  lastCheckIn: string;
  daysSinceCheckIn: number;
  updateStatus: UpdateStatus;
  complianceStatus: ComplianceStatus;
  securityState: SecurityUpdateState;
  deploymentGroupId: string;
  deploymentGroup: DeploymentGroupType;
  ringName: string;
  pendingUpdatesCount: number;
  lastErrorCode?: string;
  lastErrorMessage?: string;
  bitLockerEncrypted: boolean;
  windows11Eligible: boolean;
  updateHistory: DeviceUpdateHistoryItem[];
}

export interface UpdateRingPolicy {
  id: string;
  name: string;
  description: string;
  apiPlane: ApiPlane;
  deploymentGroup: DeploymentGroupType;
  assignedGroupId: string;
  qualityUpdateDeferralDays: number;
  featureUpdateDeferralDays: number;
  deadlineForQualityUpdatesDays: number;
  deadlineForFeatureUpdatesDays: number;
  gracePeriodDays: number;
  autoRestartBehavior: 'Auto install and restart at maintenance time' | 'Auto install and restart without end-user control' | 'Reset to default' | 'Notify download';
  activeHoursStart: string;
  activeHoursEnd: string;
  allowWindows11Upgrade: boolean;
  status: 'Active' | 'Paused' | 'Draft';
  assignedDevices: number;
  complianceRate: number;
  lastModified: string;
  modifiedBy: string;
}

export interface FeatureUpdatePolicy {
  id: string;
  name: string;
  description: string;
  apiPlane: ApiPlane;
  targetVersion: string;
  rolloutMode: 'Immediate' | 'Gradual Rollout' | 'Scheduled Offer';
  offerStartDate: string;
  offerIntervalDays?: number;
  devicesPerOffer?: number;
  assignedGroupId: string;
  deploymentGroup: DeploymentGroupType;
  status: 'Active' | 'Paused' | 'Completed';
  succeededCount: number;
  inProgressCount: number;
  failedCount: number;
  lastModified: string;
}

export interface QualityUpdatePolicy {
  id: string;
  name: string;
  description: string;
  apiPlane: ApiPlane;
  releaseId: string;
  kbArticle: string;
  expediteEnabled: boolean;
  daysUntilForcedReboot: number;
  assignedGroupId: string;
  deploymentGroup: DeploymentGroupType;
  status: 'Active' | 'Monitoring' | 'Completed';
  installedCount: number;
  pendingCount: number;
  failedCount: number;
  lastModified: string;
}

export interface DriverUpdatePolicy {
  id: string;
  name: string;
  description: string;
  apiPlane: ApiPlane;
  approvalMethod: 'Automatic' | 'Manual Review';
  deferralDays: number;
  assignedGroupId: string;
  deploymentGroup: DeploymentGroupType;
  approvedDriversCount: number;
  pendingReviewCount: number;
  status: 'Active' | 'Paused';
  lastModified: string;
}

export interface PolicyConflictWarning {
  id: string;
  severity: 'High' | 'Medium';
  entraGroupId: string;
  groupName: string;
  conflictingPolicies: string[];
  recommendation: string;
}

export interface DeploymentGroup {
  id: string;
  entraGroupId: string;
  name: string;
  tier: DeploymentGroupType;
  description: string;
  ringId: string;
  ringName: string;
  deviceCount: number;
  upToDateCount: number;
  pendingCount: number;
  failedCount: number;
  compliancePercent: number;
  maintenanceWindow: string;
  ownerEmail: string;
}

export interface AuditLogEntry {
  id: string;
  timestamp: string;
  actorName: string;
  actorEmail: string;
  actorRole: AdminRole;
  action: string;
  targetType: 'Update Ring' | 'Feature Policy' | 'Quality Policy' | 'Driver Policy' | 'Deployment Group' | 'System Setting' | 'RBAC' | 'Report Export' | 'Authentication';
  targetName: string;
  result: 'Success' | 'Blocked (Read-Only)' | 'Denied (RBAC)';
  details: string;
  sourceIp: string;
  dataSource: DataSourceMode;
}

export interface NotificationAlert {
  id: string;
  severity: 'Critical' | 'Warning' | 'Info';
  category: 'Update Failure' | 'Compliance Breach' | 'Policy Conflict' | 'Stale Device' | 'Release Advisory';
  title: string;
  message: string;
  affectedCount: number;
  createdAt: string;
  acknowledged: boolean;
  recommendedAction: string;
  relatedModule: 'devices' | 'compliance' | 'policies' | 'groups';
}

export interface RbacMember {
  id: string;
  displayName: string;
  email: string;
  entraObjectId: string;
  role: AdminRole;
  department: string;
  lastSignIn: string;
  mfaEnabled: boolean;
}

export interface SystemSettings {
  readOnlyDemoMode: boolean;
  requireChangeConfirmation: boolean;
  staleDeviceThresholdDays: number;
  complianceSlaTargetPercent: number;
  alertOnFailureCountThreshold: number;
  autoDetectApiOverlap: boolean;
}

export interface SessionUser {
  id: string;
  displayName: string;
  email: string;
  role: AdminRole;
  tenantName: string;
  tenantId: string;
  authMode: 'demo-session' | 'entra-id-oauth';
  scopes: string[];
}
