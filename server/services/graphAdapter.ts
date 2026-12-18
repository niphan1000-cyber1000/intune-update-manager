import { getDatabaseStatusSnapshot } from '../db/pool.ts';
import type { DataSourceMode, GraphConnectionHealth } from '../types.ts';
import { graphClient } from './graphClient.ts';

/**
 * Microsoft Graph API & Entra ID Integration Layer (Phase 2/3 Architecture)
 *
 * Truthfulness Rule:
 * - Never reports `microsoft-graph-live` unless INTUNE_DATA_SOURCE=graph AND Entra credentials
 *   are configured AND a live Graph probe/sync has succeeded.
 * - Exposes separate status flags: configured, authenticated, connected, syncing, healthy.
 */

export interface GraphIntegrationStatus {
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
    phase: 'Phase 2 (Read-Only)' | 'Phase 3 (Policy Write)';
    purpose: string;
  }>;
  graphEndpoints: Array<{
    module: string;
    method: string;
    endpoint: string;
    apiPlane: 'Intune Device Management' | 'Windows Update for Business DS';
  }>;
  disclaimer: string;
}

function maskGuid(val: string | undefined): string | null {
  if (!val || val.trim().length < 8) return null;
  const trimmed = val.trim();
  return `${trimmed.slice(0, 6)}••••••${trimmed.slice(-4)}`;
}

export function getGraphIntegrationStatus(): GraphIntegrationStatus {
  const tenantId = process.env.AZURE_TENANT_ID?.trim();
  const clientId = process.env.AZURE_CLIENT_ID?.trim();
  const requestedMode = (process.env.INTUNE_DATA_SOURCE || 'mock').toLowerCase();
  const entraConfigured = graphClient.isEntraConfigured();
  const dbStatus = getDatabaseStatusSnapshot();
  const connectionHealth = graphClient.getHealthSnapshot();

  // Strictly require BOTH explicit 'graph' request AND verified live Graph connectivity.
  // Never fall back to 'mock-demo' when live Graph mode or production is requested.
  const isProd = (process.env.NODE_ENV || '').toLowerCase() === 'production';
  let activeMode: DataSourceMode = 'mock-demo';
  if (requestedMode === 'graph' || isProd) {
    activeMode =
      entraConfigured && connectionHealth.connected
        ? 'microsoft-graph-live'
        : 'graph-disconnected';
  }

  let disclaimer: string;
  if (activeMode === 'microsoft-graph-live') {
    disclaimer = 'Connected and verified against Microsoft Graph API via server-side Entra ID flow.';
  } else if (activeMode === 'graph-disconnected') {
    disclaimer = entraConfigured
      ? 'Microsoft Graph Live Mode is active, but Graph connectivity probe has not succeeded yet. Mock fallback is disabled.'
      : 'Microsoft Graph Live Mode is active, but Entra ID credentials are missing. Mock fallback is disabled.';
  } else {
    disclaimer =
      'Phase 1 Demonstration Dataset Active: Displaying simulated enterprise telemetry. No live Microsoft Intune tenant is connected.';
  }

  return {
    activeMode,
    requestedMode,
    entraConfigured,
    databaseConfigured: dbStatus.configured,
    storageMode: dbStatus.storageMode,
    tenantIdMasked: maskGuid(tenantId),
    clientIdMasked: maskGuid(clientId),
    graphBaseUrl: graphClient.getBaseUrl(),
    connectionHealth,
    requiredLeastPrivilegeScopes: [
      {
        scope: 'DeviceManagementManagedDevices.Read.All',
        phase: 'Phase 2 (Read-Only)',
        purpose: 'Read Windows 10/11 inventory, OS build versions, check-in timestamps, and compliance state.',
      },
      {
        scope: 'DeviceManagementConfiguration.Read.All',
        phase: 'Phase 2 (Read-Only)',
        purpose: 'Inspect Intune Windows Update Ring policies and group assignments.',
      },
      {
        scope: 'WindowsUpdates.Read.All',
        phase: 'Phase 2 (Read-Only)',
        purpose: 'Read Windows Update for Business Deployment Service feature, quality, and driver deployments.',
      },
      {
        scope: 'Group.Read.All',
        phase: 'Phase 2 (Read-Only)',
        purpose: 'Resolve Entra ID security groups (Pilot, Production, Critical Systems).',
      },
      {
        scope: 'DeviceManagementConfiguration.ReadWrite.All',
        phase: 'Phase 3 (Policy Write)',
        purpose: 'Create or modify Intune Update Ring settings after admin confirmation & RBAC check.',
      },
      {
        scope: 'WindowsUpdates.ReadWrite.All',
        phase: 'Phase 3 (Policy Write)',
        purpose: 'Orchestrate Feature, Expedited Quality, and Driver update deployments via Graph. Also needed to read the Windows Update catalog for device update status.',
      },
    ],
    graphEndpoints: [
      {
        module: 'Device Inventory',
        method: 'GET',
        endpoint: "/deviceManagement/managedDevices?$filter=operatingSystem eq 'Windows'",
        apiPlane: 'Intune Device Management',
      },
      {
        module: 'Update Rings',
        method: 'GET / PATCH',
        endpoint: "/deviceManagement/deviceConfigurations?$filter=isof('microsoft.graph.windowsUpdateForBusinessConfiguration')",
        apiPlane: 'Intune Device Management',
      },
      {
        module: 'Feature & Quality Updates',
        method: 'GET / POST',
        endpoint: '/admin/windows/updates/deployments',
        apiPlane: 'Windows Update for Business DS',
      },
      {
        module: 'Updatable Assets & Compliance',
        method: 'GET',
        endpoint: '/admin/windows/updates/updatableAssets',
        apiPlane: 'Windows Update for Business DS',
      },
      {
        module: 'Driver Update Catalog',
        method: 'GET / PATCH',
        endpoint: '/admin/windows/updates/updatePolicies',
        apiPlane: 'Windows Update for Business DS',
      },
    ],
    disclaimer,
  };
}
