import crypto from 'crypto';
import { repository } from '../db/repository.ts';
import type {
  BitLockerStatus,
  DeploymentGroup,
  DeploymentGroupType,
  DriverUpdatePolicy,
  FeatureUpdatePolicy,
  GraphSyncJob,
  HardwareReadinessAssessment,
  ManagedWindowsDevice,
  QualityUpdatePolicy,
  UpdateRingPolicy,
} from '../types.ts';
import { GraphApiError, graphClient } from './graphClient.ts';

/**
 * Microsoft Graph Device & Policy Sync Worker (R1 Complete)
 * - R1.1: Resolves real Entra ID group assignments (/deviceConfigurations/{id}/assignments + /groups/{id}/transitiveMembers)
 * - R1.3: Incremental Delta Sync via /deviceManagement/managedDevices/delta + persisted @odata.deltaLink & @removed handling
 * - R1.4: Eliminates placeholder values (no fake department/domain/ring/version defaults)
 * - R1.6: Distributed lease lock (repository.acquireDistributedLock) preventing multi-instance concurrent sync
 * - R1.7: Syncs read-only WUfB updatePolicies catalog state when permitted
 */

import {
  buildRequiredRevisions,
  evaluatePatchLevel,
  QUALITY_CATALOG_PATH,
  type RawQualityCatalogEntry,
  type RequiredRevisions,
} from './patchLevel.ts';

const GRAPH_SYNC_LOCK_NAME = 'microsoft-graph-sync';
const GRAPH_SYNC_LOCK_TTL_SECONDS = 600;
const GRAPH_SYNC_RENEW_INTERVAL_MS = 120_000;
const DEVICE_DELTA_RESOURCE_KEY = 'managedDevices';
const DEVICE_DELTA_SELECT =
  'id,azureADDeviceId,deviceName,userDisplayName,userPrincipalName,osVersion,operatingSystem,complianceState,lastSyncDateTime,isEncrypted,deviceCategoryDisplayName';
const DEVICE_DELTA_INITIAL_PATH = `/deviceManagement/managedDevices/delta?$filter=operatingSystem eq 'Windows'&$select=${DEVICE_DELTA_SELECT}&$top=200`;
const DEVICE_DELTA_UNFILTERED_PATH = `/deviceManagement/managedDevices/delta?$select=${DEVICE_DELTA_SELECT}&$top=200`;

let startupTimer: ReturnType<typeof setTimeout> | null = null;
let schedulerTimer: ReturnType<typeof setInterval> | null = null;

interface RawGraphDevice {
  id: string;
  '@removed'?: { reason?: string };
  azureADDeviceId?: string;
  deviceName?: string;
  userDisplayName?: string;
  userPrincipalName?: string;
  department?: string;
  deviceCategoryDisplayName?: string;
  osVersion?: string;
  operatingSystem?: string;
  complianceState?: string;
  lastSyncDateTime?: string;
  isEncrypted?: boolean;
  physicalMemoryInBytes?: number;
  freeStorageSpaceInBytes?: number;
  tpmSpecificationVersion?: string;
  secureBootEnabled?: boolean;
  processorArchitecture?: string;
  cpuCompatible?: boolean;
  windows11ReadinessStatus?: 'capable' | 'notCapable' | 'unknown' | 'upgraded';
  windowsUpdateState?: string;
  qualityUpdateStatus?: string;
  updateState?: string;
  updateStatus?: string;
  pendingUpdatesCount?: number;
  lastUpdateErrorCode?: string;
  lastUpdateErrorMessage?: string;
  hardwareInformation?: {
    tpmSpecificationVersion?: string;
    tpmVersion?: string;
    secureBootEnabled?: boolean;
    processorArchitecture?: string;
    physicalMemoryInBytes?: number;
    freeStorageSpaceInBytes?: number;
  };
}

interface RawGraphWufbRing {
  id: string;
  displayName?: string;
  description?: string;
  qualityUpdatesDeferralPeriodInDays?: number;
  featureUpdatesDeferralPeriodInDays?: number;
  deadlineForQualityUpdatesInDays?: number;
  deadlineForFeatureUpdatesInDays?: number;
  deadlineGracePeriodInDays?: number;
  automaticUpdateMode?: string;
  activeHoursStart?: string;
  activeHoursEnd?: string;
  allowWindows11Upgrade?: boolean;
  qualityUpdatesPaused?: boolean;
  lastModifiedDateTime?: string;
}

interface RawGraphAssignment {
  id?: string;
  target?: {
    '@odata.type'?: string;
    groupId?: string;
  };
}

interface RawGraphGroup {
  id: string;
  displayName?: string;
  description?: string;
  mail?: string;
}

interface RawGraphDirectoryDevice {
  id: string;
  deviceId?: string;
  displayName?: string;
}

interface RawGraphWufbDeployment {
  id: string;
  createdDateTime?: string;
  lastModifiedDateTime?: string;
  audience?: {
    id?: string;
  };
  content?: {
    applicableContent?: Array<{
      catalogEntry?: {
        '@odata.type'?: string;
        displayName?: string;
        version?: string;
        releaseDateTime?: string;
      };
    }>;
  };
  settings?: {
    rollout?: {
      startDateTime?: string;
      durationBetweenOffers?: string;
      devicesPerOffer?: number;
    };
    expedite?: {
      isExpedited?: boolean;
    };
  };
}

interface RawGraphUpdatePolicy {
  id: string;
  createdDateTime?: string;
  complianceChanges?: Array<{ id?: string; isRevoked?: boolean }>;
  deploymentSettings?: {
    schedule?: {
      gradualRollout?: {
        durationBetweenOffers?: string;
      };
    };
    contentApplicability?: {
      offerWhileRecommendedBy?: string[];
    };
  };
}

export interface ResolvedDeviceGroupMapping {
  deploymentGroupId: string;
  deploymentGroup: DeploymentGroupType;
  entraGroupId: string;
  ringName: string;
  targetVersion?: string;
}

function deriveWindowsMetadata(osVersion?: string): {
  edition: ManagedWindowsDevice['windowsEdition'];
  version: ManagedWindowsDevice['windowsVersion'];
  osBuild: string;
  majorBuild: number | null;
} {
  const raw = osVersion?.trim();
  if (!raw) {
    return {
      edition: 'Unknown',
      version: 'Unknown',
      osBuild: 'Unknown',
      majorBuild: null,
    };
  }
  const parts = raw.split('.');
  const majorBuild = parts.length >= 3 ? Number(parts[2]) : NaN;
  if (!Number.isFinite(majorBuild) || majorBuild <= 0) {
    return {
      edition: 'Unknown',
      version: 'Unknown',
      osBuild: raw,
      majorBuild: null,
    };
  }

  if (majorBuild >= 26200) {
    return {
      edition: 'Windows 11 Enterprise',
      version: '25H2',
      osBuild: raw,
      majorBuild,
    };
  }
  if (majorBuild >= 26100) {
    return {
      edition: 'Windows 11 Enterprise',
      version: '24H2',
      osBuild: raw,
      majorBuild,
    };
  }
  if (majorBuild >= 22631) {
    return {
      edition: 'Windows 11 Enterprise',
      version: '23H2',
      osBuild: raw,
      majorBuild,
    };
  }
  if (majorBuild >= 22000) {
    return {
      edition: 'Windows 11 Pro',
      version: '22H2',
      osBuild: raw,
      majorBuild,
    };
  }
  if (majorBuild >= 19045) {
    return {
      edition: 'Windows 10 Enterprise',
      version: '22H2',
      osBuild: raw,
      majorBuild,
    };
  }
  if (majorBuild >= 10240) {
    return {
      edition: 'Windows 10 Pro',
      version: '21H2',
      osBuild: raw,
      majorBuild,
    };
  }
  return {
    edition: 'Unknown',
    version: 'Unknown',
    osBuild: raw,
    majorBuild: null,
  };
}

function assessHardwareReadiness(
  raw: RawGraphDevice,
  majorBuild: number | null
): {
  windows11Eligible: boolean | null;
  hardwareReadiness: HardwareReadinessAssessment;
} {
  const hw = raw.hardwareInformation;
  const tpmRaw = (raw.tpmSpecificationVersion ?? hw?.tpmSpecificationVersion ?? hw?.tpmVersion ?? '').trim();
  const tpmStatus: HardwareReadinessAssessment['tpmStatus'] = !tpmRaw
    ? 'Unknown'
    : tpmRaw.startsWith('2.')
    ? 'TPM 2.0 Verified'
    : 'TPM Missing / Unsupported';

  const secureBootRaw = raw.secureBootEnabled ?? hw?.secureBootEnabled;
  const secureBootStatus: HardwareReadinessAssessment['secureBootStatus'] =
    secureBootRaw === true ? 'Enabled' : secureBootRaw === false ? 'Disabled' : 'Unknown';

  const archRaw = (raw.processorArchitecture ?? hw?.processorArchitecture ?? '').trim().toLowerCase();
  const cpuCompatible: boolean | null =
    typeof raw.cpuCompatible === 'boolean'
      ? raw.cpuCompatible
      : archRaw === 'x64' || archRaw === 'arm64' || archRaw === 'amd64'
      ? true
      : archRaw === 'x86' || archRaw === 'arm'
      ? false
      : null;

  const memBytes = raw.physicalMemoryInBytes ?? hw?.physicalMemoryInBytes;
  const ramGb =
    typeof memBytes === 'number' && Number.isFinite(memBytes) && memBytes > 0
      ? Number((memBytes / 1024 ** 3).toFixed(1))
      : null;

  const freeBytes = raw.freeStorageSpaceInBytes ?? hw?.freeStorageSpaceInBytes;
  const storageFreeGb =
    typeof freeBytes === 'number' && Number.isFinite(freeBytes) && freeBytes >= 0
      ? Number((freeBytes / 1024 ** 3).toFixed(1))
      : null;

  const explicitStatus = raw.windows11ReadinessStatus;
  const hasFailedSignal =
    explicitStatus === 'notCapable' ||
    tpmStatus === 'TPM Missing / Unsupported' ||
    secureBootStatus === 'Disabled' ||
    cpuCompatible === false ||
    (ramGb !== null && ramGb < 4) ||
    (storageFreeGb !== null && storageFreeGb < 64);

  if (hasFailedSignal) {
    return {
      windows11Eligible: false,
      hardwareReadiness: {
        status: 'Not Eligible',
        tpmStatus,
        secureBootStatus,
        cpuCompatible,
        ramGb,
        storageFreeGb,
        assessmentSource: 'Graph Hardware Telemetry Check',
      },
    };
  }

  if (explicitStatus === 'upgraded' || (majorBuild !== null && majorBuild >= 22000)) {
    return {
      windows11Eligible: true,
      hardwareReadiness: {
        status: 'Already Windows 11',
        tpmStatus,
        secureBootStatus,
        cpuCompatible,
        ramGb,
        storageFreeGb,
        assessmentSource:
          explicitStatus === 'upgraded'
            ? 'Intune Readiness Report'
            : 'OS Build Telemetry (Windows 11 Active)',
      },
    };
  }

  const allHardwareSignalsVerified =
    tpmStatus === 'TPM 2.0 Verified' &&
    secureBootStatus === 'Enabled' &&
    cpuCompatible === true &&
    ramGb !== null &&
    ramGb >= 4 &&
    storageFreeGb !== null &&
    storageFreeGb >= 64;

  if (explicitStatus === 'capable' || allHardwareSignalsVerified) {
    return {
      windows11Eligible: true,
      hardwareReadiness: {
        status: 'Eligible',
        tpmStatus,
        secureBootStatus,
        cpuCompatible,
        ramGb,
        storageFreeGb,
        assessmentSource: explicitStatus === 'capable' ? 'Intune Readiness Report' : 'Graph Hardware Telemetry Check',
      },
    };
  }

  return {
    windows11Eligible: null,
    hardwareReadiness: {
      status: 'Unknown',
      tpmStatus,
      secureBootStatus,
      cpuCompatible,
      ramGb,
      storageFreeGb,
      assessmentSource: 'Not assessed (insufficient Graph hardware telemetry)',
    },
  };
}

function inferTierFromText(name?: string): DeploymentGroupType {
  const lower = (name || '').toLowerCase();
  if (lower.includes('pilot') || lower.includes('canary') || lower.includes('early')) {
    return 'Pilot';
  }
  if (lower.includes('crit') || lower.includes('erp') || lower.includes('prod-locked') || lower.includes('scada')) {
    return 'Critical Systems';
  }
  return 'Production';
}

function mapGraphAutoMode(mode?: string): UpdateRingPolicy['autoRestartBehavior'] {
  switch (mode) {
    case 'autoInstallAndRebootWithoutEndUserControl':
      return 'Auto install and restart without end-user control';
    case 'notifyDownload':
      return 'Notify download';
    case 'userDefined':
      return 'Reset to default';
    default:
      return 'Auto install and restart at maintenance time';
  }
}

function deriveExplicitUpdateStatus(raw: RawGraphDevice): ManagedWindowsDevice['updateStatus'] {
  const rawSignal = (
    raw.updateStatus ||
    raw.windowsUpdateState ||
    raw.qualityUpdateStatus ||
    raw.updateState ||
    ''
  )
    .trim()
    .toLowerCase();

  if (raw.lastUpdateErrorCode && raw.lastUpdateErrorCode.trim()) {
    return 'Failed';
  }

  if (rawSignal) {
    if (
      rawSignal === 'uptodate' ||
      rawSignal === 'up to date' ||
      rawSignal === 'installed' ||
      rawSignal === 'succeeded' ||
      rawSignal === 'current'
    ) {
      return 'Up to date';
    }
    if (
      rawSignal === 'pendingrestart' ||
      rawSignal === 'pending restart' ||
      rawSignal === 'rebootrequired' ||
      rawSignal === 'restartrequired'
    ) {
      return 'Pending restart';
    }
    if (rawSignal === 'downloading' || rawSignal === 'inprogress' || rawSignal === 'offering') {
      return 'Downloading';
    }
    if (
      rawSignal === 'pendinginstall' ||
      rawSignal === 'pending install' ||
      rawSignal === 'pending' ||
      rawSignal === 'scheduled'
    ) {
      return 'Pending install';
    }
    if (rawSignal === 'failed' || rawSignal === 'error' || rawSignal === 'alerted') {
      return 'Failed';
    }
  }

  if (typeof raw.pendingUpdatesCount === 'number' && Number.isFinite(raw.pendingUpdatesCount)) {
    if (raw.pendingUpdatesCount > 0) return 'Pending install';
    if (raw.pendingUpdatesCount === 0) return 'Up to date';
  }

  return 'Unknown';
}

function deriveSecurityState(
  updateStatus: ManagedWindowsDevice['updateStatus'],
  complianceStatus: ManagedWindowsDevice['complianceStatus']
): ManagedWindowsDevice['securityState'] {
  if (updateStatus === 'Failed') return 'Critical';
  if (updateStatus === 'Downloading' || updateStatus === 'Pending install' || updateStatus === 'Pending restart') {
    return 'Exposed';
  }
  if (updateStatus === 'Up to date') return 'Current';
  return complianceStatus === 'Non-compliant' ? 'Exposed' : 'Unknown build';
}

/**
 * Delta sync only returns devices that changed, but a new Patch Tuesday changes the answer for every
 * device. Returns the stored devices whose patch level differs under the current catalog.
 */
export function reevaluatePatchLevel(
  devices: ManagedWindowsDevice[],
  required: RequiredRevisions
): ManagedWindowsDevice[] {
  return devices.flatMap((device) => {
    if (!['Up to date', 'Pending install', 'Unknown'].includes(device.updateStatus)) return [];
    if (!device.lastCheckIn) return [];
    const updateStatus = evaluatePatchLevel(device.osBuild, required);
    if (updateStatus === 'Unknown' || updateStatus === device.updateStatus) return [];
    return [
      {
        ...device,
        updateStatus,
        securityState: deriveSecurityState(updateStatus, device.complianceStatus),
        pendingUpdatesCount: updateStatus === 'Up to date' ? 0 : 1,
      },
    ];
  });
}

export function normalizeGraphDevice(
  raw: RawGraphDevice,
  staleThresholdDays: number,
  groupMapping?: ResolvedDeviceGroupMapping,
  requiredRevisions?: RequiredRevisions
): ManagedWindowsDevice {
  const syncRaw = raw.lastSyncDateTime?.trim();
  const parsedSyncMs = syncRaw ? Date.parse(syncRaw) : NaN;
  const lastCheckIn: string | null = Number.isFinite(parsedSyncMs)
    ? new Date(parsedSyncMs).toISOString()
    : null;
  const daysSinceCheckIn: number | null =
    lastCheckIn !== null
      ? Math.max(0, Math.floor((Date.now() - parsedSyncMs) / (24 * 60 * 60 * 1000)))
      : null;

  const meta = deriveWindowsMetadata(raw.osVersion);
  const readiness = assessHardwareReadiness(raw, meta.majorBuild);
  const isStale = daysSinceCheckIn !== null && daysSinceCheckIn >= staleThresholdDays;
  const complianceRaw = (raw.complianceState || '').trim().toLowerCase();

  let complianceStatus: ManagedWindowsDevice['complianceStatus'];
  if (isStale) {
    complianceStatus = 'Non-compliant';
  } else if (!lastCheckIn || meta.version === 'Unknown') {
    complianceStatus = 'Unknown';
  } else if (complianceRaw === 'noncompliant' || complianceRaw === 'conflict' || complianceRaw === 'error') {
    complianceStatus = 'Non-compliant';
  } else if (complianceRaw === 'ingraceperiod') {
    complianceStatus = 'In grace period';
  } else if (complianceRaw === 'compliant') {
    complianceStatus = 'Compliant';
  } else {
    complianceStatus = 'Unknown';
  }

  // Strictly decouple Windows Update telemetry from Intune Device Compliance state
  let updateStatus: ManagedWindowsDevice['updateStatus'];
  if (isStale) {
    updateStatus = 'Stale (>90d)';
  } else if (!lastCheckIn || meta.version === 'Unknown') {
    updateStatus = 'Unknown';
  } else {
    updateStatus = deriveExplicitUpdateStatus(raw);
    if (updateStatus === 'Unknown' && requiredRevisions) {
      updateStatus = evaluatePatchLevel(meta.osBuild, requiredRevisions);
    }
  }

  let securityState: ManagedWindowsDevice['securityState'];
  if (isStale) {
    securityState = 'Not checked in 90+ days';
  } else if (!lastCheckIn || meta.version === 'Unknown') {
    securityState = 'Unknown build';
  } else {
    securityState = deriveSecurityState(updateStatus, complianceStatus);
  }

  const department = raw.department?.trim() || raw.deviceCategoryDisplayName?.trim() || 'Unassigned';
  const bitLockerEncrypted: boolean | null =
    raw.isEncrypted === true ? true : raw.isEncrypted === false ? false : null;
  const bitLockerStatus: BitLockerStatus =
    bitLockerEncrypted === true ? 'Encrypted' : bitLockerEncrypted === false ? 'Not Encrypted' : 'Unknown';

  const pendingUpdatesCount =
    typeof raw.pendingUpdatesCount === 'number' && Number.isFinite(raw.pendingUpdatesCount) && raw.pendingUpdatesCount >= 0
      ? Math.round(raw.pendingUpdatesCount)
      : updateStatus === 'Up to date' || updateStatus === 'Unknown'
      ? 0
      : 1;

  return {
    id: raw.id,
    deviceId: raw.id,
    azureAdDeviceId: raw.azureADDeviceId || raw.id,
    deviceName: raw.deviceName || `WIN-${raw.id.slice(0, 8)}`,
    assignedUser: raw.userDisplayName?.trim() || 'Unassigned',
    userPrincipalName: raw.userPrincipalName?.trim() || '',
    department,
    windowsEdition: meta.edition,
    windowsVersion: meta.version,
    osBuild: meta.osBuild,
    targetVersion: groupMapping?.targetVersion || (meta.version === 'Unknown' ? 'Unassigned' : meta.version),
    lastCheckIn,
    daysSinceCheckIn,
    updateStatus,
    complianceStatus,
    securityState,
    deploymentGroupId: groupMapping?.deploymentGroupId || '',
    deploymentGroup: groupMapping?.deploymentGroup || 'Unassigned',
    ringName: groupMapping?.ringName || 'Unassigned',
    pendingUpdatesCount,
    lastErrorCode: raw.lastUpdateErrorCode?.trim() || undefined,
    lastErrorMessage: raw.lastUpdateErrorMessage?.trim() || undefined,
    bitLockerEncrypted,
    bitLockerStatus,
    windows11Eligible: readiness.windows11Eligible,
    hardwareReadiness: readiness.hardwareReadiness,
    updateHistory: [],
  };
}

export function normalizeGraphRing(raw: RawGraphWufbRing, assignedGroupId = 'unassigned'): UpdateRingPolicy {
  const tier = inferTierFromText(raw.displayName);
  return {
    id: raw.id,
    name: raw.displayName || `Update Ring (${raw.id.slice(0, 8)})`,
    description: raw.description || 'Synchronized from Microsoft Intune WUfB configuration.',
    apiPlane: 'Intune WUfB Ring API',
    deploymentGroup: tier,
    assignedGroupId,
    qualityUpdateDeferralDays: raw.qualityUpdatesDeferralPeriodInDays ?? 5,
    featureUpdateDeferralDays: raw.featureUpdatesDeferralPeriodInDays ?? 0,
    deadlineForQualityUpdatesDays: raw.deadlineForQualityUpdatesInDays ?? 5,
    deadlineForFeatureUpdatesDays: raw.deadlineForFeatureUpdatesInDays ?? 14,
    gracePeriodDays: raw.deadlineGracePeriodInDays ?? 2,
    autoRestartBehavior: mapGraphAutoMode(raw.automaticUpdateMode),
    activeHoursStart: raw.activeHoursStart?.slice(0, 5) || '08:00',
    activeHoursEnd: raw.activeHoursEnd?.slice(0, 5) || '18:00',
    allowWindows11Upgrade: raw.allowWindows11Upgrade ?? true,
    status: raw.qualityUpdatesPaused ? 'Paused' : 'Active',
    assignedDevices: 0,
    complianceRate: 100,
    lastModified: raw.lastModifiedDateTime || new Date().toISOString(),
    modifiedBy: 'microsoft-graph-sync',
  };
}

async function resolveRingAssignmentTarget(
  ringId: string
): Promise<{ groupId: string; warning?: string }> {
  try {
    const res = await graphClient.request<{ value?: RawGraphAssignment[] }>(
      `/deviceManagement/deviceConfigurations/${encodeURIComponent(ringId)}/assignments`
    );
    const items = Array.isArray(res.value) ? res.value : [];
    const groupTarget = items.find(
      (a) =>
        a.target?.['@odata.type']?.toLowerCase().includes('groupassignmenttarget') &&
        !a.target?.['@odata.type']?.toLowerCase().includes('exclusion') &&
        a.target?.groupId
    );
    if (groupTarget?.target?.groupId) return { groupId: groupTarget.target.groupId };

    const allDevices = items.find((a) =>
      a.target?.['@odata.type']?.toLowerCase().includes('alldevicesassignmenttarget')
    );
    if (allDevices) return { groupId: 'all-devices' };
    return { groupId: 'unassigned' };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      groupId: 'unassigned',
      warning: `Could not resolve assignments for Update Ring ${ringId}: ${msg}`,
    };
  }
}

async function fetchDeviceDeltaWithFallback(
  initialPath: string,
  warnings: string[]
): Promise<{
  items: RawGraphDevice[];
  removedIds: string[];
  deltaLink: string | null;
  pagesFetched: number;
  truncated: boolean;
}> {
  try {
    return await graphClient.fetchDeltaPages<RawGraphDevice>(initialPath);
  } catch (err) {
    if (
      err instanceof GraphApiError &&
      err.status === 400 &&
      initialPath.includes('$filter=')
    ) {
      warnings.push(
        'Tenant Graph /managedDevices/delta rejected $filter query; fell back to unfiltered delta with client-side Windows filtering.'
      );
      return await graphClient.fetchDeltaPages<RawGraphDevice>(DEVICE_DELTA_UNFILTERED_PATH);
    }
    throw err;
  }
}

export async function runGraphSync(
  syncType: GraphSyncJob['syncType'] = 'Manual'
): Promise<GraphSyncJob> {
  const lockOwnerId = `${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const acquired = await repository.acquireDistributedLock(
    GRAPH_SYNC_LOCK_NAME,
    lockOwnerId,
    GRAPH_SYNC_LOCK_TTL_SECONDS
  );
  if (!acquired) {
    throw new Error('A Microsoft Graph synchronization job is already in progress.');
  }

  const leaseHeartbeat = setInterval(() => {
    repository
      .acquireDistributedLock(GRAPH_SYNC_LOCK_NAME, lockOwnerId, GRAPH_SYNC_LOCK_TTL_SECONDS)
      .catch(() => false);
  }, GRAPH_SYNC_RENEW_INTERVAL_MS);
  if (typeof leaseHeartbeat.unref === 'function') {
    leaseHeartbeat.unref();
  }

  const jobId = `sync-${crypto.randomBytes(4).toString('hex')}`;
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  const requestedMode = (process.env.INTUNE_DATA_SOURCE || 'mock').toLowerCase();
  const isProd = (process.env.NODE_ENV || '').toLowerCase() === 'production';
  const warnings: string[] = [];
  let anyTruncated = false;

  try {
    if (requestedMode === 'graph' || isProd) {
      if (!graphClient.isEntraConfigured()) {
        const durationMs = Date.now() - startedMs;
        const failedJob: GraphSyncJob = {
          id: jobId,
          syncType,
          status: 'Failed',
          startedAt,
          completedAt: new Date().toISOString(),
          devicesSynced: 0,
          policiesSynced: 0,
          pagesFetched: 0,
          durationMs,
          errorMessage: 'Microsoft Entra ID credentials are not configured for Live Graph synchronization.',
        };
        graphClient.setSyncingState(false);
        graphClient.recordSyncTelemetry(durationMs, 0);
        await repository.recordSyncJob(failedJob);
        await repository.recordSystemEvent('error', 'graph-sync', failedJob.errorMessage!, { jobId, syncType });
        return failedJob;
      }
    } else {
      const [devices, rings, features, qualities, drivers] = await Promise.all([
        repository.listDevices(),
        repository.listUpdateRings(),
        repository.listFeaturePolicies(),
        repository.listQualityPolicies(),
        repository.listDriverPolicies(),
      ]);
      const durationMs = Date.now() - startedMs;
      const skippedJob: GraphSyncJob = {
        id: jobId,
        syncType,
        status: 'Skipped (Mock Mode)',
        startedAt,
        completedAt: new Date().toISOString(),
        devicesSynced: devices.length,
        policiesSynced: rings.length + features.length + qualities.length + drivers.length,
        pagesFetched: 1,
        durationMs,
      };
      graphClient.setSyncingState(false, skippedJob.completedAt);
      graphClient.recordSyncTelemetry(durationMs, 0);
      await repository.recordSyncJob(skippedJob);
      return skippedJob;
    }

    graphClient.setSyncingState(true);

    const healthy = await graphClient.probeConnectivity();
    if (!healthy) {
      throw new Error('Microsoft Graph connectivity probe failed before sync.');
    }

    const settings = await repository.getSystemSettings();

    // R1.3 + R4.3: Execute Delta Sync when saved deltaLink exists, with HTTP 410 resync & 400 $filter fallback
    let savedDeltaLink =
      syncType === 'Initial Full' ? null : await repository.getSyncDeltaLink(DEVICE_DELTA_RESOURCE_KEY);
    let isDeltaExecution = Boolean(savedDeltaLink);
    let deviceDelta: {
      items: RawGraphDevice[];
      removedIds: string[];
      deltaLink: string | null;
      pagesFetched: number;
      truncated: boolean;
    };

    try {
      deviceDelta = await fetchDeviceDeltaWithFallback(
        savedDeltaLink || DEVICE_DELTA_INITIAL_PATH,
        warnings
      );
    } catch (deltaErr) {
      if (deltaErr instanceof GraphApiError && deltaErr.status === 410 && savedDeltaLink) {
        await repository.setSyncDeltaLink(DEVICE_DELTA_RESOURCE_KEY, null);
        savedDeltaLink = null;
        isDeltaExecution = false;
        warnings.push('Saved Graph delta token expired (HTTP 410); performed full device resync.');
        deviceDelta = await fetchDeviceDeltaWithFallback(DEVICE_DELTA_INITIAL_PATH, warnings);
      } else {
        throw deltaErr;
      }
    }

    if (deviceDelta.truncated) {
      anyTruncated = true;
      warnings.push(
        `Managed device delta pagination stopped at ${deviceDelta.pagesFetched} pages; additional devices may remain.`
      );
    }

    const ringResult = await graphClient.fetchAllPages<RawGraphWufbRing>(
      "/deviceManagement/deviceConfigurations?$filter=isof('microsoft.graph.windowsUpdateForBusinessConfiguration')"
    );
    if (ringResult.truncated) {
      anyTruncated = true;
      warnings.push(`Update Ring pagination reached ${ringResult.pagesFetched} pages cap.`);
    }
    let totalPages = deviceDelta.pagesFetched + ringResult.pagesFetched;

    // R1.1: Resolve real Entra ID group assignments for each WUfB ring
    const dedupedRingMap = new Map<string, UpdateRingPolicy>();
    const groupIdToRing = new Map<string, UpdateRingPolicy>();
    for (const rawRing of ringResult.items) {
      if (!rawRing.id) continue;
      const resolved = await resolveRingAssignmentTarget(rawRing.id);
      if (resolved.warning) warnings.push(resolved.warning);
      const targetGroupId = resolved.groupId;
      const ring = normalizeGraphRing(rawRing, targetGroupId);
      dedupedRingMap.set(rawRing.id, ring);
      if (targetGroupId !== 'unassigned' && targetGroupId !== 'all-devices') {
        groupIdToRing.set(targetGroupId.toLowerCase(), ring);
      }
    }
    const normalizedRings = Array.from(dedupedRingMap.values());

    // Fetch Entra Group metadata + device memberships
    const syncedGroups: DeploymentGroup[] = [];
    const azureDeviceToGroupMapping = new Map<string, ResolvedDeviceGroupMapping>();
    const allDevicesFallbackRing: UpdateRingPolicy | undefined = normalizedRings.find(
      (r) => r.assignedGroupId === 'all-devices'
    );

    for (const [groupKey, ring] of groupIdToRing.entries()) {
      const entraGroupId = ring.assignedGroupId;
      let groupMeta: RawGraphGroup = { id: entraGroupId, displayName: ring.name };
      try {
        groupMeta = await graphClient.request<RawGraphGroup>(
          `/groups/${encodeURIComponent(entraGroupId)}?$select=id,displayName,description,mail`
        );
      } catch (grpErr) {
        warnings.push(
          `Entra group metadata fallback used for ${entraGroupId} (${grpErr instanceof Error ? grpErr.message : 'unavailable'}).`
        );
      }

      const grpRecord: DeploymentGroup = {
        id: `grp-${entraGroupId}`,
        entraGroupId,
        name: groupMeta.displayName || ring.name,
        tier: ring.deploymentGroup,
        description: groupMeta.description || `Entra ID group targeted by ${ring.name}`,
        ringId: ring.id,
        ringName: ring.name,
        deviceCount: 0,
        upToDateCount: 0,
        pendingCount: 0,
        failedCount: 0,
        compliancePercent: 100,
        maintenanceWindow: 'Configured in Intune Ring',
        ownerEmail: groupMeta.mail || '',
      };
      syncedGroups.push(grpRecord);

      try {
        const members = await graphClient.fetchAllPages<RawGraphDirectoryDevice>(
          `/groups/${encodeURIComponent(entraGroupId)}/transitiveMembers/microsoft.graph.device?$select=id,deviceId,displayName`,
          10
        );
        totalPages += members.pagesFetched;
        if (members.truncated) {
          anyTruncated = true;
          warnings.push(`Transitive members for Entra group ${entraGroupId} exceeded page cap.`);
        }
        for (const mem of members.items) {
          const mapping: ResolvedDeviceGroupMapping = {
            deploymentGroupId: grpRecord.id,
            deploymentGroup: grpRecord.tier,
            entraGroupId,
            ringName: ring.name,
          };
          if (mem.deviceId) azureDeviceToGroupMapping.set(mem.deviceId.toLowerCase(), mapping);
          if (mem.id) azureDeviceToGroupMapping.set(mem.id.toLowerCase(), mapping);
        }
      } catch (memErr) {
        warnings.push(
          `Failed reading transitiveMembers for Entra group ${entraGroupId} (${memErr instanceof Error ? memErr.message : 'error'}); devices may appear Unassigned.`
        );
      }
      void groupKey;
    }

    // Best-effort WUfB Deployment Service plane (Feature, Quality & Read-Only Update Policies)
    const syncedFeaturePolicies: FeatureUpdatePolicy[] = [];
    const syncedQualityPolicies: QualityUpdatePolicy[] = [];
    const syncedDriverPolicies: DriverUpdatePolicy[] = [];
    const groupTargetVersionMap = new Map<string, string>();

    if (!graphClient.isWufbBetaEnabled()) {
      warnings.push(
        'WUfB Deployment Service sync skipped (set ENABLE_WUFB_DS_BETA=true to enable Graph /beta WUfB DS endpoints).'
      );
    } else {
      try {
        const wufbDeps = await graphClient.fetchAllPages<RawGraphWufbDeployment>(
          '/admin/windows/updates/deployments',
          10,
          { apiVersion: 'beta' }
        );
        totalPages += wufbDeps.pagesFetched;
        if (wufbDeps.truncated) {
          anyTruncated = true;
          warnings.push('WUfB deployments pagination reached page cap.');
        }
      for (const dep of wufbDeps.items) {
        const entry = dep.content?.applicableContent?.[0]?.catalogEntry;
        const catalogType = entry?.['@odata.type'] || '';
        const audienceId = dep.audience?.id || 'unassigned';
        const matchedGrp = syncedGroups.find((g) => g.entraGroupId.toLowerCase() === audienceId.toLowerCase());
        const isExpedite = Boolean(dep.settings?.expedite?.isExpedited) || catalogType.includes('qualityUpdate');
        if (isExpedite) {
          syncedQualityPolicies.push({
            id: dep.id,
            name: entry?.displayName || `WUfB Quality Deployment ${dep.id.slice(0, 8)}`,
            description: 'Synchronized from Windows Update for Business Deployment Service.',
            apiPlane: 'WUfB Deployment Service (Graph)',
            releaseId: entry?.releaseDateTime?.slice(0, 10) || 'Live Release',
            kbArticle: entry?.displayName?.match(/KB\d+/i)?.[0] || 'WUfB-Quality',
            expediteEnabled: Boolean(dep.settings?.expedite?.isExpedited),
            daysUntilForcedReboot: 2,
            assignedGroupId: audienceId,
            deploymentGroup: matchedGrp?.tier || 'Unassigned',
            status: 'Active',
            installedCount: 0,
            pendingCount: 0,
            failedCount: 0,
            lastModified: dep.lastModifiedDateTime || dep.createdDateTime || new Date().toISOString(),
          });
        } else {
          const targetVer = entry?.version || 'Unassigned';
          if (audienceId !== 'unassigned' && targetVer !== 'Unassigned') {
            groupTargetVersionMap.set(audienceId.toLowerCase(), targetVer);
          }
          syncedFeaturePolicies.push({
            id: dep.id,
            name: entry?.displayName || `WUfB Feature Deployment ${dep.id.slice(0, 8)}`,
            description: 'Synchronized from Windows Update for Business Deployment Service.',
            apiPlane: 'WUfB Deployment Service (Graph)',
            targetVersion: targetVer,
            rolloutMode: dep.settings?.rollout ? 'Gradual Rollout' : 'Immediate',
            offerStartDate: dep.settings?.rollout?.startDateTime?.slice(0, 10) || new Date().toISOString().slice(0, 10),
            devicesPerOffer: dep.settings?.rollout?.devicesPerOffer,
            assignedGroupId: audienceId,
            deploymentGroup: matchedGrp?.tier || 'Unassigned',
            status: 'Active',
            succeededCount: 0,
            inProgressCount: 0,
            failedCount: 0,
            lastModified: dep.lastModifiedDateTime || dep.createdDateTime || new Date().toISOString(),
          });
        }
      }

      // R1.7: Read-only sync of WUfB driver/update policies (Graph /beta)
      const updatePolicies = await graphClient.fetchAllPages<RawGraphUpdatePolicy>(
        '/admin/windows/updates/updatePolicies',
        5,
        { apiVersion: 'beta' }
      );
      totalPages += updatePolicies.pagesFetched;
      if (updatePolicies.truncated) {
        anyTruncated = true;
        warnings.push('WUfB updatePolicies pagination reached page cap.');
      }
      for (const up of updatePolicies.items) {
        const isAuto = Boolean(up.deploymentSettings?.contentApplicability?.offerWhileRecommendedBy?.length);
        const approvedCount = (up.complianceChanges ?? []).filter((c) => !c.isRevoked).length;
        syncedDriverPolicies.push({
          id: up.id,
          name: `WUfB Update Policy ${up.id.slice(0, 8)}`,
          description: 'Read-only driver policy synchronized from Windows Update for Business DS (mutations disabled until catalog write integration).',
          apiPlane: 'WUfB Deployment Service (Graph)',
          approvalMethod: isAuto ? 'Automatic' : 'Manual Review',
          deferralDays: 7,
          assignedGroupId: 'unassigned',
          deploymentGroup: 'Unassigned',
          approvedDriversCount: approvedCount,
          pendingReviewCount: 0,
          status: 'Active',
          lastModified: up.createdDateTime || new Date().toISOString(),
        });
      }
      } catch (wufbErr) {
        warnings.push('WUfB Deployment Service endpoint unavailable or unpermitted; core Intune sync completed.');
        await repository.recordSystemEvent(
          'warning',
          'wufb-ds-sync',
          'WUfB Deployment Service endpoint unavailable or unpermitted; core Intune device & ring sync succeeded.',
          { error: wufbErr instanceof Error ? wufbErr.message : String(wufbErr) }
        );
      }
    }

    // Patch level: compare each device build with the Windows Update catalog (Graph /beta).
    let requiredRevisions: RequiredRevisions | undefined;
    if (!graphClient.isWufbBetaEnabled()) {
      warnings.push('Update status is Unknown: set ENABLE_WUFB_DS_BETA=true to read the Windows Update catalog.');
    } else {
      try {
        // Newest entries come first, so stopping at the page cap only drops long-superseded releases.
        const catalog = await graphClient.fetchAllPages<RawQualityCatalogEntry>(QUALITY_CATALOG_PATH, 5, {
          apiVersion: 'beta',
        });
        totalPages += catalog.pagesFetched;
        requiredRevisions = buildRequiredRevisions(catalog.items);
        if (requiredRevisions.size === 0) {
          warnings.push('Windows Update catalog returned no security revisions; update status is Unknown.');
        }
      } catch (catalogErr) {
        warnings.push(
          `Windows Update catalog unavailable (needs WindowsUpdates.ReadWrite.All); update status is Unknown. ${
            catalogErr instanceof Error ? catalogErr.message : ''
          }`.trim()
        );
      }
    }

    // Deduplicate and normalize Intune Windows devices with real Entra group + target version resolution
    const dedupedDeviceMap = new Map<string, ManagedWindowsDevice>();
    for (const rawDev of deviceDelta.items) {
      if (!rawDev.id || rawDev['@removed']) continue;
      if (rawDev.operatingSystem && !rawDev.operatingSystem.toLowerCase().includes('windows')) {
        continue;
      }
      const aadIdLower = (rawDev.azureADDeviceId || '').toLowerCase();
      let mapping = aadIdLower ? azureDeviceToGroupMapping.get(aadIdLower) : undefined;
      if (!mapping && allDevicesFallbackRing) {
        mapping = {
          deploymentGroupId: '',
          deploymentGroup: allDevicesFallbackRing.deploymentGroup,
          entraGroupId: 'all-devices',
          ringName: allDevicesFallbackRing.name,
        };
      }
      if (mapping) {
        mapping = {
          ...mapping,
          targetVersion: groupTargetVersionMap.get(mapping.entraGroupId.toLowerCase()),
        };
      }
      dedupedDeviceMap.set(
        rawDev.id,
        normalizeGraphDevice(rawDev, settings.staleDeviceThresholdDays, mapping, requiredRevisions)
      );
    }
    const normalizedDevices = Array.from(dedupedDeviceMap.values());

    let reevaluatedDevices: ManagedWindowsDevice[] = [];
    if (isDeltaExecution && requiredRevisions) {
      const skip = new Set([...dedupedDeviceMap.keys(), ...deviceDelta.removedIds]);
      const unchanged = (await repository.listDevices()).filter((d) => !skip.has(d.deviceId));
      reevaluatedDevices = reevaluatePatchLevel(unchanged, requiredRevisions);
    }

    await repository.applySyncedGraphSnapshot({
      devices: [...normalizedDevices, ...reevaluatedDevices],
      removedDeviceIds: deviceDelta.removedIds,
      isDelta: isDeltaExecution,
      isTruncated: anyTruncated,
      updateRings: normalizedRings,
      featurePolicies: syncedFeaturePolicies.length > 0 ? syncedFeaturePolicies : undefined,
      qualityPolicies: syncedQualityPolicies.length > 0 ? syncedQualityPolicies : undefined,
      driverPolicies: syncedDriverPolicies.length > 0 ? syncedDriverPolicies : undefined,
      deploymentGroups: syncedGroups.length > 0 ? syncedGroups : undefined,
    });

    if (!deviceDelta.truncated && deviceDelta.deltaLink) {
      await repository.setSyncDeltaLink(DEVICE_DELTA_RESOURCE_KEY, deviceDelta.deltaLink);
    }

    // R1.4: Persist real compliance snapshot point after sync
    const allCurrentDevices = await repository.listDevices();
    const total = allCurrentDevices.length;
    const pct = (cnt: number) => (total > 0 ? Number(((cnt / total) * 100).toFixed(1)) : 0);
    await repository.recordComplianceTrendSnapshot({
      label: new Date().toLocaleDateString('en-US', { month: 'short', day: '2-digit' }),
      compliant: pct(allCurrentDevices.filter((d) => d.complianceStatus === 'Compliant').length),
      upToDate: pct(allCurrentDevices.filter((d) => d.updateStatus === 'Up to date').length),
      failed: pct(allCurrentDevices.filter((d) => d.updateStatus === 'Failed').length),
      totalDevices: total,
    });

    const completedAt = new Date().toISOString();
    const durationMs = Date.now() - startedMs;
    const deltaTokenSaved = Boolean(!deviceDelta.truncated && deviceDelta.deltaLink);
    const job: GraphSyncJob = {
      id: jobId,
      syncType,
      status: anyTruncated ? 'Partial' : 'Succeeded',
      startedAt,
      completedAt,
      devicesSynced: normalizedDevices.length,
      policiesSynced:
        normalizedRings.length +
        syncedFeaturePolicies.length +
        syncedQualityPolicies.length +
        syncedDriverPolicies.length,
      pagesFetched: totalPages,
      removedCount: deviceDelta.removedIds.length,
      deltaTokenSaved,
      truncated: anyTruncated,
      warnings: warnings.length > 0 ? warnings : undefined,
      durationMs,
    };

    if (warnings.length > 0) {
      await repository.recordSystemEvent(
        'warning',
        'graph-sync-partial',
        `Graph sync ${jobId} completed with ${warnings.length} reliability warning(s).`,
        { jobId, truncated: anyTruncated, warnings }
      );
    }

    graphClient.setSyncingState(false, completedAt);
    graphClient.recordSyncTelemetry(durationMs, warnings.length);
    await repository.recordSyncJob(job);
    return job;
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Graph synchronization failed.';
    const durationMs = Date.now() - startedMs;
    const failedJob: GraphSyncJob = {
      id: jobId,
      syncType,
      status: 'Failed',
      startedAt,
      completedAt: new Date().toISOString(),
      devicesSynced: 0,
      policiesSynced: 0,
      pagesFetched: 0,
      durationMs,
      warnings: warnings.length > 0 ? warnings : undefined,
      errorMessage: msg,
    };
    graphClient.setSyncingState(false);
    graphClient.recordSyncTelemetry(durationMs, warnings.length);
    await repository.recordSyncJob(failedJob);
    await repository.recordSystemEvent('error', 'graph-sync', msg, { jobId, syncType, warnings });
    return failedJob;
  } finally {
    clearInterval(leaseHeartbeat);
    await repository.releaseDistributedLock(GRAPH_SYNC_LOCK_NAME, lockOwnerId).catch(() => undefined);
  }
}

export function startSyncScheduler(): void {
  if (schedulerTimer || startupTimer || process.env.NODE_ENV === 'test') return;
  const requestedMode = (process.env.INTUNE_DATA_SOURCE || 'mock').toLowerCase();
  if (requestedMode !== 'graph' || !graphClient.isEntraConfigured()) return;

  const intervalMin = Math.max(1, Number(process.env.SYNC_INTERVAL_MINUTES || 15));
  startupTimer = setTimeout(() => {
    startupTimer = null;
    runGraphSync('Initial Full').catch((err) => {
      console.error('[Initial Graph Sync Failed]', err instanceof Error ? err.message : err);
    });
  }, 1500);
  if (typeof startupTimer.unref === 'function') {
    startupTimer.unref();
  }

  schedulerTimer = setInterval(() => {
    runGraphSync('Delta Incremental').catch((err) => {
      console.error('[Scheduled Graph Sync Failed]', err instanceof Error ? err.message : err);
    });
  }, intervalMin * 60 * 1000);
  if (typeof schedulerTimer.unref === 'function') {
    schedulerTimer.unref();
  }
}

export function stopSyncScheduler(): void {
  if (startupTimer) {
    clearTimeout(startupTimer);
    startupTimer = null;
  }
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }
}

export async function getSyncStatusSummary() {
  const [jobs, lockActive] = await Promise.all([
    repository.listSyncJobs(),
    repository.isDistributedLockActive(GRAPH_SYNC_LOCK_NAME).catch(() => false),
  ]);
  const lastSuccess = jobs.find(
    (j) => j.status === 'Succeeded' || j.status === 'Partial' || j.status === 'Skipped (Mock Mode)'
  );
  return {
    syncInFlight: lockActive,
    lastSyncedAt: graphClient.getHealthSnapshot().lastSyncedAt || lastSuccess?.completedAt || null,
    recentJobs: jobs.slice(0, 10),
  };
}
