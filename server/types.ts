export type DataSourceMode = 'mock-demo' | 'microsoft-graph-live' | 'graph-disconnected';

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
  | 'Stale (>90d)'
  | 'Unknown';

export type ComplianceStatus = 'Compliant' | 'Non-compliant' | 'In grace period' | 'Unknown';

export type SecurityUpdateState =
  | 'Current'
  | 'Exposed'
  | 'Critical'
  | 'Unknown build'
  | 'Not checked in 90+ days';

export type DeploymentGroupType = 'Pilot' | 'Production' | 'Critical Systems' | 'Unassigned';

export type BitLockerStatus = 'Encrypted' | 'Not Encrypted' | 'Unknown';

export type Win11EligibilityStatus =
  | 'Eligible'
  | 'Not Eligible'
  | 'Already Windows 11'
  | 'Unknown';

export interface HardwareReadinessAssessment {
  status: Win11EligibilityStatus;
  tpmStatus: 'TPM 2.0 Verified' | 'TPM Missing / Unsupported' | 'Unknown';
  secureBootStatus: 'Enabled' | 'Disabled' | 'Unknown';
  cpuCompatible: boolean | null;
  ramGb: number | null;
  storageFreeGb: number | null;
  assessmentSource: string;
}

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
  windowsEdition:
    | 'Windows 11 Enterprise'
    | 'Windows 11 Pro'
    | 'Windows 10 Enterprise'
    | 'Windows 10 Pro'
    | 'Unknown';
  windowsVersion: '25H2' | '24H2' | '23H2' | '22H2' | '21H2' | 'Unknown';
  osBuild: string;
  targetVersion: string;
  lastCheckIn: string | null;
  daysSinceCheckIn: number | null;
  updateStatus: UpdateStatus;
  complianceStatus: ComplianceStatus;
  securityState: SecurityUpdateState;
  deploymentGroupId: string;
  deploymentGroup: DeploymentGroupType;
  ringName: string;
  pendingUpdatesCount: number;
  lastErrorCode?: string;
  lastErrorMessage?: string;
  bitLockerEncrypted: boolean | null;
  bitLockerStatus: BitLockerStatus;
  windows11Eligible: boolean | null;
  hardwareReadiness: HardwareReadinessAssessment;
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
  prevHash?: string | null;
  entryHash?: string | null;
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

/** Limits the devices a user can see. Omitted fields are unrestricted; an empty list matches nothing. */
export interface DeviceScope {
  /** Intune device categories (stored on devices as `department`). */
  categories?: string[];
  /** Deployment group ids. */
  groupIds?: string[];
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
  syncSource?: 'Seeded' | 'Entra OIDC' | 'Entra Graph Sync' | 'Local Governance Override';
  lastSyncedAt?: string;
  deviceScope?: DeviceScope | null;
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
  /** Read from the directory record on every request, never stored in the session. */
  deviceScope?: DeviceScope | null;
}

export type ChangeRequestStatus =
  | 'Pending Approval'
  | 'Approved'
  | 'Deploying'
  | 'Graph Applied'
  | 'Deployment Failed'
  | 'Deployed'
  | 'Rolling Back'
  | 'Rollback Applied'
  | 'Rollback Failed'
  | 'Rejected'
  | 'Rolled Back';

export interface ChangeRequestImpact {
  targetGroup: DeploymentGroupType;
  affectedDevicesCount: number;
  apiPlane: ApiPlane;
  conflictDetected: boolean;
  conflictSummary?: string;
}

export interface PolicyChangeRequest {
  id: string;
  title: string;
  changeType: 'Create Update Ring' | 'Modify Update Ring' | 'Create Feature Policy' | 'Create Quality Policy' | 'Approve Driver Batch' | 'Reassign Deployment Group';
  targetPolicyId?: string;
  targetPolicyName: string;
  payload: Record<string, unknown>;
  previousSnapshot?: Record<string, unknown>;
  impact: ChangeRequestImpact;
  status: ChangeRequestStatus;
  requestedById?: string;
  requestedByEmail: string;
  requestedByName: string;
  requestedAt: string;
  approvedById?: string;
  approvedByEmail?: string;
  approvedByName?: string;
  approvedAt?: string;
  approvalNotes?: string;
  deployedByEmail?: string;
  deployedAt?: string;
  idempotencyKey?: string;
  rollbackIdempotencyKey?: string;
  rollbackNotes?: string;
  rolledBackAt?: string;
  breakGlassUsed?: boolean;
  breakGlassTicket?: string;
  graphPolicyId?: string;
  deploymentAttempts?: number;
  deploymentStartedAt?: string;
  graphAppliedAt?: string;
  lastDeploymentError?: string;
  recoveryNotes?: string;
}

export interface IdempotencyRecord {
  idempotencyKey: string;
  operation: string;
  resourceId: string;
  actorEmail: string;
  requestHash: string;
  responseStatus: number;
  responseBody: Record<string, unknown>;
  createdAt: string;
  expiresAt: string;
}

export interface BreakGlassEvent {
  id: string;
  changeRequestId?: string;
  actorId: string;
  actorEmail: string;
  actorRole: AdminRole;
  incidentTicket: string;
  justification: string;
  sourceIp: string;
  createdAt: string;
}

export interface AuditIntegrityReport {
  verified: boolean;
  totalEntriesChecked: number;
  chainedEntriesCount: number;
  unhashedLegacyCount: number;
  brokenEntryIds: string[];
  latestEntryHash: string | null;
}

export interface PolicyVersionRecord {
  id: string;
  policyId: string;
  policyName: string;
  versionNumber: number;
  snapshot: Record<string, unknown>;
  changedBy: string;
  changeRequestId: string;
  createdAt: string;
}

export interface ComplianceTrendPoint {
  week: string;
  compliant: number;
  upToDate: number;
  failed: number;
  recordedAt?: string;
}

export interface GraphSyncJob {
  id: string;
  syncType: 'Initial Full' | 'Delta Incremental' | 'Manual';
  status: 'Succeeded' | 'Partial' | 'Failed' | 'Running' | 'Skipped (Mock Mode)';
  startedAt: string;
  completedAt?: string;
  devicesSynced: number;
  policiesSynced: number;
  pagesFetched: number;
  removedCount?: number;
  deltaTokenSaved?: boolean;
  truncated?: boolean;
  warnings?: string[];
  durationMs?: number;
  errorMessage?: string;
}

export interface GraphTelemetryMetrics {
  requestsTotal: number;
  retriesTotal: number;
  throttles429Total: number;
  tokenRefreshesTotal: number;
  unauthorizedRetriesTotal: number;
  circuitOpensTotal: number;
  errorsTotal: number;
  truncatedPaginationTotal: number;
  lastSyncDurationMs: number | null;
  lastSyncWarningsCount: number;
}

export interface GraphConnectionHealth {
  configured: boolean;
  authenticated: boolean;
  connected: boolean;
  syncing: boolean;
  healthy: boolean;
  circuitBreakerState: 'CLOSED' | 'OPEN' | 'HALF_OPEN';
  lastProbeAt: string | null;
  lastSyncedAt: string | null;
  lastError: string | null;
}

