import type { DataSourceMode } from '../types.ts';

/**
 * Microsoft Graph API & Entra ID Integration Layer (Phase 2/3 Architecture)
 *
 * Security boundaries:
 * - Credentials (AZURE_TENANT_ID, AZURE_CLIENT_ID, AZURE_CLIENT_SECRET) exist ONLY in server process.env.
 * - Never exposed to the React frontend.
 * - Clearly distinguishes between Phase 1 'mock-demo' data and live 'microsoft-graph-live' responses.
 */

export interface GraphIntegrationStatus {
  activeMode: DataSourceMode;
  requestedMode: string;
  entraConfigured: boolean;
  databaseConfigured: boolean;
  tenantIdMasked: string | null;
  clientIdMasked: string | null;
  graphBaseUrl: string;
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
  const clientSecret = process.env.AZURE_CLIENT_SECRET?.trim();
  const requestedMode = (process.env.INTUNE_DATA_SOURCE || 'mock').toLowerCase();
  const entraConfigured = Boolean(tenantId && clientId && clientSecret);
  const databaseConfigured = Boolean(process.env.DATABASE_URL?.trim());

  // Only switch to live Graph mode if explicitly requested AND all Entra ID server credentials are present
  const activeMode: DataSourceMode =
    requestedMode === 'graph' && entraConfigured ? 'microsoft-graph-live' : 'mock-demo';

  return {
    activeMode,
    requestedMode,
    entraConfigured,
    databaseConfigured,
    tenantIdMasked: maskGuid(tenantId),
    clientIdMasked: maskGuid(clientId),
    graphBaseUrl: process.env.MICROSOFT_GRAPH_BASE_URL || 'https://graph.microsoft.com/v1.0',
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
        purpose: 'Orchestrate Feature, Expedited Quality, and Driver update deployments via Graph.',
      },
    ],
    graphEndpoints: [
      {
        module: 'Device Inventory',
        method: 'GET',
        endpoint: '/deviceManagement/managedDevices?$filter=operatingSystem eq \'Windows\'',
        apiPlane: 'Intune Device Management',
      },
      {
        module: 'Update Rings',
        method: 'GET / PATCH',
        endpoint: '/deviceManagement/deviceConfigurations?$filter=isof(\'microsoft.graph.windowsUpdateForBusinessConfiguration\')',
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
    disclaimer:
      activeMode === 'mock-demo'
        ? 'Demonstration Dataset Active: Displaying simulated enterprise telemetry. No live Microsoft Intune tenant is currently connected.'
        : 'Connected to Microsoft Graph API via server-side Entra ID confidential client flow.',
  };
}

/**
 * Phase 2/3 Server-Side Client Credentials / OBO Token Acquirer
 * Validates strict allowlisted Microsoft login host before outbound token request.
 */
export async function acquireGraphAccessToken(): Promise<string> {
  const tenantId = process.env.AZURE_TENANT_ID?.trim();
  const clientId = process.env.AZURE_CLIENT_ID?.trim();
  const clientSecret = process.env.AZURE_CLIENT_SECRET?.trim();

  if (!tenantId || !clientId || !clientSecret) {
    throw new Error('Microsoft Entra ID credentials are not configured in server environment variables.');
  }

  // Strict tenant GUID/domain format validation to prevent path injection
  if (!/^[a-zA-Z0-9.-]{6,128}$/.test(tenantId)) {
    throw new Error('Invalid AZURE_TENANT_ID format.');
  }

  const tokenUrl = new URL(`https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`);
  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    scope: 'https://graph.microsoft.com/.default',
    grant_type: 'client_credentials',
  });

  const response = await fetch(tokenUrl.toString(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });

  if (!response.ok) {
    throw new Error(`Microsoft Entra ID token acquisition failed (HTTP ${response.status}).`);
  }

  const payload = (await response.json()) as { access_token?: string };
  if (!payload.access_token) {
    throw new Error('Microsoft Entra ID response did not include an access token.');
  }

  return payload.access_token;
}
