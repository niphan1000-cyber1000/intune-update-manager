import crypto from 'crypto';
import { repository } from '../db/repository.ts';
import type {
  DeploymentGroup,
  DeploymentGroupType,
  DriverUpdatePolicy,
  FeatureUpdatePolicy,
  GraphSyncJob,
  ManagedWindowsDevice,
  QualityUpdatePolicy,
  UpdateRingPolicy,
} from '../types.ts';
import { graphClient } from './graphClient.ts';

/**
 * Microsoft Graph Device & Policy Sync Worker
 * Normalizes Intune Device Management + WUfB Deployment Service objects,
 * deduplicates by canonical ID, persists snapshots into PostgreSQL, and supports scheduled background sync.
 */

let syncInFlight = false;
let schedulerTimer: ReturnType<typeof setInterval> | null = null;

interface RawGraphDevice {
  id: string;
  azureADDeviceId?: string;
  deviceName?: string;
  userDisplayName?: string;
  userPrincipalName?: string;
  osVersion?: string;
  operatingSystem?: string;
  complianceState?: string;
  lastSyncDateTime?: string;
  isEncrypted?: boolean;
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

interface RawGraphWufbDeployment {
  id: string;
  createdDateTime?: string;
  lastModifiedDateTime?: string;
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

function deriveWindowsMetadata(osVersion?: string): {
  edition: ManagedWindowsDevice['windowsEdition'];
  version: ManagedWindowsDevice['windowsVersion'];
  osBuild: string;
  win11Eligible: boolean;
} {
  const build = osVersion?.trim() || '10.0.22631.0';
  const parts = build.split('.');
  const majorBuild = Number(parts[2] ?? '0');

  if (majorBuild >= 26100) {
    return {
      edition: 'Windows 11 Enterprise',
      version: '24H2',
      osBuild: build,
      win11Eligible: true,
    };
  }
  if (majorBuild >= 22631) {
    return {
      edition: 'Windows 11 Enterprise',
      version: '23H2',
      osBuild: build,
      win11Eligible: true,
    };
  }
  if (majorBuild >= 22000) {
    return {
      edition: 'Windows 11 Pro',
      version: '22H2',
      osBuild: build,
      win11Eligible: true,
    };
  }
  if (majorBuild >= 19045) {
    return {
      edition: 'Windows 10 Enterprise',
      version: '22H2',
      osBuild: build,
      win11Eligible: true,
    };
  }
  return {
    edition: 'Windows 10 Pro',
    version: '21H2',
    osBuild: build,
    win11Eligible: false,
  };
}

function inferTierFromText(name?: string): { tier: DeploymentGroupType; groupId: string; ringName: string } {
  const lower = (name || '').toLowerCase();
  if (lower.includes('pilot') || lower.includes('canary') || lower.includes('early')) {
    return { tier: 'Pilot', groupId: 'grp-pilot', ringName: name || 'Pilot Ring' };
  }
  if (lower.includes('crit') || lower.includes('erp') || lower.includes('prod-locked') || lower.includes('scada')) {
    return { tier: 'Critical Systems', groupId: 'grp-critical', ringName: name || 'Critical Systems Ring' };
  }
  return { tier: 'Production', groupId: 'grp-prod', ringName: name || 'Production Ring' };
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

export function normalizeGraphDevice(raw: RawGraphDevice, staleThresholdDays: number): ManagedWindowsDevice {
  const lastCheckIn = raw.lastSyncDateTime ? new Date(raw.lastSyncDateTime).toISOString() : new Date().toISOString();
  const daysSinceCheckIn = Math.max(
    0,
    Math.floor((Date.now() - new Date(lastCheckIn).getTime()) / (24 * 60 * 60 * 1000))
  );
  const meta = deriveWindowsMetadata(raw.osVersion);
  const isStale = daysSinceCheckIn >= staleThresholdDays;
  const complianceRaw = (raw.complianceState || '').toLowerCase();

  const complianceStatus: ManagedWindowsDevice['complianceStatus'] = isStale
    ? 'Non-compliant'
    : complianceRaw === 'compliant'
    ? 'Compliant'
    : complianceRaw === 'ingraceperiod'
    ? 'In grace period'
    : 'Non-compliant';

  const updateStatus: ManagedWindowsDevice['updateStatus'] = isStale
    ? 'Stale (>90d)'
    : complianceStatus === 'Compliant'
    ? 'Up to date'
    : complianceStatus === 'In grace period'
    ? 'Pending install'
    : 'Failed';

  const securityState: ManagedWindowsDevice['securityState'] = isStale
    ? 'Not checked in 90+ days'
    : complianceStatus === 'Compliant'
    ? 'Current'
    : complianceStatus === 'In grace period'
    ? 'Exposed'
    : 'Critical';

  return {
    id: raw.id,
    deviceId: raw.id,
    azureAdDeviceId: raw.azureADDeviceId || raw.id,
    deviceName: raw.deviceName || `WIN-${raw.id.slice(0, 8)}`,
    assignedUser: raw.userDisplayName || 'Unassigned Device',
    userPrincipalName: raw.userPrincipalName || 'unassigned@tenant.onmicrosoft.com',
    department: 'Synced from Entra ID',
    windowsEdition: meta.edition,
    windowsVersion: meta.version,
    osBuild: meta.osBuild,
    targetVersion: meta.version === '24H2' ? '24H2' : '24H2',
    lastCheckIn,
    daysSinceCheckIn,
    updateStatus,
    complianceStatus,
    securityState,
    deploymentGroupId: 'grp-prod',
    deploymentGroup: 'Production',
    ringName: 'Production Ring — General Fleet',
    pendingUpdatesCount: updateStatus === 'Up to date' ? 0 : 1,
    bitLockerEncrypted: raw.isEncrypted ?? true,
    windows11Eligible: meta.win11Eligible,
    updateHistory: [],
  };
}

export function normalizeGraphRing(raw: RawGraphWufbRing): UpdateRingPolicy {
  const inferred = inferTierFromText(raw.displayName);
  return {
    id: raw.id,
    name: raw.displayName || `Update Ring (${raw.id.slice(0, 8)})`,
    description: raw.description || 'Synchronized from Microsoft Intune WUfB configuration.',
    apiPlane: 'Intune WUfB Ring API',
    deploymentGroup: inferred.tier,
    assignedGroupId: `entra-${inferred.groupId}`,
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

export async function runGraphSync(
  syncType: GraphSyncJob['syncType'] = 'Manual'
): Promise<GraphSyncJob> {
  if (syncInFlight) {
    throw new Error('A Microsoft Graph synchronization job is already in progress.');
  }

  const jobId = `sync-${crypto.randomBytes(4).toString('hex')}`;
  const startedAt = new Date().toISOString();
  const requestedMode = (process.env.INTUNE_DATA_SOURCE || 'mock').toLowerCase();
  const isProd = (process.env.NODE_ENV || '').toLowerCase() === 'production';

  if (requestedMode === 'graph' || isProd) {
    if (!graphClient.isEntraConfigured()) {
      const failedJob: GraphSyncJob = {
        id: jobId,
        syncType,
        status: 'Failed',
        startedAt,
        completedAt: new Date().toISOString(),
        devicesSynced: 0,
        policiesSynced: 0,
        pagesFetched: 0,
        errorMessage: 'Microsoft Entra ID credentials are not configured for Live Graph synchronization.',
      };
      graphClient.setSyncingState(false);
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
    const skippedJob: GraphSyncJob = {
      id: jobId,
      syncType,
      status: 'Skipped (Mock Mode)',
      startedAt,
      completedAt: new Date().toISOString(),
      devicesSynced: devices.length,
      policiesSynced: rings.length + features.length + qualities.length + drivers.length,
      pagesFetched: 1,
    };
    graphClient.setSyncingState(false, skippedJob.completedAt);
    await repository.recordSyncJob(skippedJob);
    return skippedJob;
  }

  syncInFlight = true;
  graphClient.setSyncingState(true);

  try {
    const healthy = await graphClient.probeConnectivity();
    if (!healthy) {
      throw new Error('Microsoft Graph connectivity probe failed before sync.');
    }

    const settings = await repository.getSystemSettings();

    const deviceResult = await graphClient.fetchAllPages<RawGraphDevice>(
      "/deviceManagement/managedDevices?$filter=operatingSystem eq 'Windows'&$select=id,azureADDeviceId,deviceName,userDisplayName,userPrincipalName,osVersion,operatingSystem,complianceState,lastSyncDateTime,isEncrypted&$top=200"
    );

    const ringResult = await graphClient.fetchAllPages<RawGraphWufbRing>(
      "/deviceManagement/deviceConfigurations?$filter=isof('microsoft.graph.windowsUpdateForBusinessConfiguration')"
    );

    // Deduplicate and normalize Intune devices
    const dedupedDeviceMap = new Map<string, ManagedWindowsDevice>();
    for (const rawDev of deviceResult.items) {
      if (!rawDev.id) continue;
      dedupedDeviceMap.set(rawDev.id, normalizeGraphDevice(rawDev, settings.staleDeviceThresholdDays));
    }
    const normalizedDevices = Array.from(dedupedDeviceMap.values());

    // Deduplicate and normalize WUfB rings
    const dedupedRingMap = new Map<string, UpdateRingPolicy>();
    for (const rawRing of ringResult.items) {
      if (!rawRing.id) continue;
      dedupedRingMap.set(rawRing.id, normalizeGraphRing(rawRing));
    }
    const normalizedRings = Array.from(dedupedRingMap.values());

    // Best-effort WUfB Deployment Service plane (Feature & Quality deployments)
    let totalPages = deviceResult.pagesFetched + ringResult.pagesFetched;
    const syncedFeaturePolicies: FeatureUpdatePolicy[] = [];
    const syncedQualityPolicies: QualityUpdatePolicy[] = [];
    const syncedDriverPolicies: DriverUpdatePolicy[] = [];

    try {
      const wufbDeps = await graphClient.fetchAllPages<RawGraphWufbDeployment>(
        '/admin/windows/updates/deployments',
        10
      );
      totalPages += wufbDeps.pagesFetched;
      for (const dep of wufbDeps.items) {
        const entry = dep.content?.applicableContent?.[0]?.catalogEntry;
        const catalogType = entry?.['@odata.type'] || '';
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
            assignedGroupId: 'entra-grp-prod',
            deploymentGroup: 'Production',
            status: 'Active',
            installedCount: 0,
            pendingCount: normalizedDevices.length,
            failedCount: 0,
            lastModified: dep.lastModifiedDateTime || dep.createdDateTime || new Date().toISOString(),
          });
        } else {
          syncedFeaturePolicies.push({
            id: dep.id,
            name: entry?.displayName || `WUfB Feature Deployment ${dep.id.slice(0, 8)}`,
            description: 'Synchronized from Windows Update for Business Deployment Service.',
            apiPlane: 'WUfB Deployment Service (Graph)',
            targetVersion: entry?.version || 'Windows 11, version 24H2',
            rolloutMode: dep.settings?.rollout ? 'Gradual Rollout' : 'Immediate',
            offerStartDate: dep.settings?.rollout?.startDateTime?.slice(0, 10) || new Date().toISOString().slice(0, 10),
            devicesPerOffer: dep.settings?.rollout?.devicesPerOffer,
            assignedGroupId: 'entra-grp-prod',
            deploymentGroup: 'Production',
            status: 'Active',
            succeededCount: 0,
            inProgressCount: normalizedDevices.length,
            failedCount: 0,
            lastModified: dep.lastModifiedDateTime || dep.createdDateTime || new Date().toISOString(),
          });
        }
      }
    } catch (wufbErr) {
      await repository.recordSystemEvent(
        'warning',
        'wufb-ds-sync',
        'WUfB Deployment Service endpoint unavailable or unpermitted; core Intune device & ring sync succeeded.',
        { error: wufbErr instanceof Error ? wufbErr.message : String(wufbErr) }
      );
    }

    // Canonical deployment groups aligned with synced rings when DB is initially empty
    const existingGroups = await repository.listDeploymentGroups();
    const defaultGroups: DeploymentGroup[] =
      existingGroups.length > 0
        ? existingGroups
        : [
            {
              id: 'grp-prod',
              entraGroupId: 'entra-grp-prod',
              name: 'Entra-Intune-Production',
              tier: 'Production',
              description: 'Production endpoints synchronized from Microsoft Intune.',
              ringId: normalizedRings[0]?.id ?? 'ring-prod',
              ringName: normalizedRings[0]?.name ?? 'Production Ring',
              deviceCount: normalizedDevices.length,
              upToDateCount: 0,
              pendingCount: 0,
              failedCount: 0,
              compliancePercent: 100,
              maintenanceWindow: 'Configured in Intune Ring',
              ownerEmail: 'intune-admins@tenant.onmicrosoft.com',
            },
          ];

    await repository.applySyncedGraphSnapshot({
      devices: normalizedDevices,
      updateRings: normalizedRings,
      featurePolicies: syncedFeaturePolicies.length > 0 ? syncedFeaturePolicies : undefined,
      qualityPolicies: syncedQualityPolicies.length > 0 ? syncedQualityPolicies : undefined,
      driverPolicies: syncedDriverPolicies.length > 0 ? syncedDriverPolicies : undefined,
      deploymentGroups: defaultGroups,
    });

    const completedAt = new Date().toISOString();
    const job: GraphSyncJob = {
      id: jobId,
      syncType,
      status: 'Succeeded',
      startedAt,
      completedAt,
      devicesSynced: normalizedDevices.length,
      policiesSynced:
        normalizedRings.length +
        syncedFeaturePolicies.length +
        syncedQualityPolicies.length +
        syncedDriverPolicies.length,
      pagesFetched: totalPages,
    };

    graphClient.setSyncingState(false, completedAt);
    await repository.recordSyncJob(job);
    return job;
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Graph synchronization failed.';
    const failedJob: GraphSyncJob = {
      id: jobId,
      syncType,
      status: 'Failed',
      startedAt,
      completedAt: new Date().toISOString(),
      devicesSynced: 0,
      policiesSynced: 0,
      pagesFetched: 0,
      errorMessage: msg,
    };
    graphClient.setSyncingState(false);
    await repository.recordSyncJob(failedJob);
    await repository.recordSystemEvent('error', 'graph-sync', msg, { jobId, syncType });
    return failedJob;
  } finally {
    syncInFlight = false;
  }
}

export function startSyncScheduler(): void {
  if (schedulerTimer || process.env.NODE_ENV === 'test') return;
  const requestedMode = (process.env.INTUNE_DATA_SOURCE || 'mock').toLowerCase();
  if (requestedMode !== 'graph' || !graphClient.isEntraConfigured()) return;

  const intervalMin = Math.max(1, Number(process.env.SYNC_INTERVAL_MINUTES || 15));
  // Trigger initial full sync asynchronously without blocking server boot
  setTimeout(() => {
    if (!syncInFlight) {
      runGraphSync('Initial Full').catch((err) => {
        console.error('[Initial Graph Sync Failed]', err instanceof Error ? err.message : err);
      });
    }
  }, 1500);

  schedulerTimer = setInterval(() => {
    if (!syncInFlight) {
      runGraphSync('Delta Incremental').catch((err) => {
        console.error('[Scheduled Graph Sync Failed]', err instanceof Error ? err.message : err);
      });
    }
  }, intervalMin * 60 * 1000);
  if (typeof schedulerTimer.unref === 'function') {
    schedulerTimer.unref();
  }
}

export function stopSyncScheduler(): void {
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }
}

export async function getSyncStatusSummary() {
  const jobs = await repository.listSyncJobs();
  const lastSuccess = jobs.find((j) => j.status === 'Succeeded' || j.status === 'Skipped (Mock Mode)');
  return {
    syncInFlight,
    lastSyncedAt: graphClient.getHealthSnapshot().lastSyncedAt || lastSuccess?.completedAt || null,
    recentJobs: jobs.slice(0, 10),
  };
}
