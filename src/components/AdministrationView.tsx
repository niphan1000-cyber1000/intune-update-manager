import {
  AlertTriangle,
  CheckCircle2,
  Cloud,
  Database,
  History,
  KeyRound,
  Lock,
  RefreshCw,
  Search,
  Settings,
  Shield,
  Unlock,
  Users,
} from 'lucide-react';
import React, { useEffect, useState } from 'react';
import type {
  AdminRole,
  AuditIntegrityReport,
  AuditLogEntry,
  BreakGlassEvent,
  DeviceScope,
  RbacMember,
  SessionUser,
  SystemSettings,
} from '../../server/types';
import {
  apiClient,
  ApiError,
  type AdminBootstrapStatus,
  type SystemStatusResponse,
} from '../services/apiClient';
import { ConfirmActionModal } from './ConfirmActionModal';
import { DeviceScopeDialog, describeDeviceScope } from './DeviceScopeDialog';
import { UpdateStatusText } from './StatusIndicator';

interface AdministrationViewProps {
  sessionUser: SessionUser;
  onSettingsChanged: (settings: SystemSettings) => void;
  onSessionElevated: (user: SessionUser) => void;
}

type AdminTab = 'entra' | 'rbac' | 'audit' | 'settings';

export const AdministrationView: React.FC<AdministrationViewProps> = ({
  sessionUser,
  onSettingsChanged,
  onSessionElevated,
}) => {
  const [activeTab, setActiveTab] = useState<AdminTab>('entra');
  const [sysStatus, setSysStatus] = useState<SystemStatusResponse | null>(null);
  const [bootstrap, setBootstrap] = useState<AdminBootstrapStatus | null>(null);
  const [members, setMembers] = useState<RbacMember[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLogEntry[]>([]);
  const [auditIntegrity, setAuditIntegrity] = useState<AuditIntegrityReport | null>(null);
  const [breakGlassEvents, setBreakGlassEvents] = useState<BreakGlassEvent[]>([]);
  const [auditSearch, setAuditSearch] = useState('');
  const [auditResultFilter, setAuditResultFilter] = useState('all');

  const [passcodeInput, setPasscodeInput] = useState('');
  const [selectedElevationRole, setSelectedElevationRole] = useState<AdminRole>('Global Update Administrator');
  const [authBusy, setAuthBusy] = useState(false);
  const [syncingEntraRbac, setSyncingEntraRbac] = useState(false);

  const [notice, setNotice] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [pendingRoleChange, setPendingRoleChange] = useState<{
    member: RbacMember;
    newRole: AdminRole;
  } | null>(null);
  const [scopeEdit, setScopeEdit] = useState<{
    member: RbacMember;
    categories: string[];
    groups: Array<{ id: string; name: string }>;
  } | null>(null);
  const [scopeLoading, setScopeLoading] = useState(false);
  const [scopeError, setScopeError] = useState<string | null>(null);
  const [roleLoading, setRoleLoading] = useState(false);
  const [roleError, setRoleError] = useState<string | null>(null);

  const isGlobalAdmin = sessionUser.role === 'Global Update Administrator';
  const canSyncOrProbe = isGlobalAdmin || sessionUser.role === 'Intune Policy Operator';
  const canVerifyAuditIntegrity =
    sessionUser.role === 'Global Update Administrator' || sessionUser.role === 'Compliance Auditor';

  const loadAll = async () => {
    const [statusRes, bootstrapRes, rbacRes, logsRes, integrityRes] = await Promise.all([
      apiClient.getSystemStatus(),
      apiClient.getAdminBootstrapStatus(),
      isGlobalAdmin ? apiClient.getRbacMembers().catch(() => null) : Promise.resolve(null),
      apiClient.getAuditLogs({ search: auditSearch, result: auditResultFilter }),
      canVerifyAuditIntegrity ? apiClient.getAuditIntegrity().catch(() => null) : Promise.resolve(null),
    ]);
    setSysStatus(statusRes);
    setBootstrap(bootstrapRes);
    setMembers(rbacRes ? rbacRes.members : []);
    setAuditLogs(logsRes.logs);
    if (integrityRes) {
      setAuditIntegrity(integrityRes.integrity);
      setBreakGlassEvents(integrityRes.breakGlassEvents);
    }
  };

  useEffect(() => {
    loadAll();
  }, [sessionUser.role]);

  useEffect(() => {
    apiClient
      .getAuditLogs({ search: auditSearch, result: auditResultFilter })
      .then((res) => setAuditLogs(res.logs));
  }, [auditSearch, auditResultFilter]);

  const handleSettingUpdate = async (patch: Partial<SystemSettings>) => {
    setNotice(null);
    try {
      const res = await apiClient.updateSystemSettings(patch);
      setSysStatus((prev) => (prev ? { ...prev, settings: res.settings } : prev));
      onSettingsChanged(res.settings);
      setNotice({ type: 'success', text: 'Application settings updated and logged in Audit Trail.' });
      const logsRes = await apiClient.getAuditLogs({ search: auditSearch, result: auditResultFilter });
      setAuditLogs(logsRes.logs);
    } catch (err) {
      setNotice({
        type: 'error',
        text: err instanceof ApiError ? err.message : 'Unable to update settings.',
      });
    }
  };

  const handleClaimAdmin = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthBusy(true);
    setNotice(null);
    try {
      const res = await apiClient.claimSandboxAdmin(passcodeInput);
      setPasscodeInput('');
      onSessionElevated(res.user);
      setNotice({ type: 'success', text: 'Sandbox Admin passcode claimed. Session elevated to Global Update Administrator.' });
      await loadAll();
    } catch (err) {
      setNotice({ type: 'error', text: err instanceof ApiError ? err.message : 'Unable to claim admin passcode.' });
    } finally {
      setAuthBusy(false);
    }
  };

  const handleElevateSession = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthBusy(true);
    setNotice(null);
    try {
      const res = await apiClient.elevateSession({
        passcode: passcodeInput,
        targetRole: selectedElevationRole,
      });
      setPasscodeInput('');
      onSessionElevated(res.user);
      setNotice({ type: 'success', text: `Session elevated to ${res.user.role}.` });
      await loadAll();
    } catch (err) {
      setNotice({ type: 'error', text: err instanceof ApiError ? err.message : 'Elevation failed.' });
    } finally {
      setAuthBusy(false);
    }
  };

  const handleTriggerSync = async () => {
    setNotice(null);
    try {
      const res = await apiClient.triggerSync();
      setNotice({
        type: 'success',
        text: `Sync job ${res.job.id} finished (${res.job.status}: ${res.job.devicesSynced} devices).`,
      });
      await loadAll();
    } catch (err) {
      setNotice({ type: 'error', text: err instanceof ApiError ? err.message : 'Sync failed.' });
    }
  };

  const handleProbeGraph = async () => {
    setNotice(null);
    try {
      const res = await apiClient.probeGraphConnectivity();
      setNotice({
        type: res.connected ? 'success' : 'error',
        text: res.connected
          ? 'Microsoft Graph connectivity probe succeeded.'
          : `Graph probe inactive: ${res.graph.connectionHealth.lastError || 'Entra credentials not set.'}`,
      });
      await loadAll();
    } catch (err) {
      setNotice({ type: 'error', text: err instanceof ApiError ? err.message : 'Probe failed.' });
    }
  };

  const openScopeEditor = async (member: RbacMember) => {
    setScopeError(null);
    try {
      const { groups } = await apiClient.getGroups();
      const categories = new Set(groups.flatMap((g) => g.devices.map((d) => d.department)));
      categories.delete('Unassigned');
      setScopeEdit({
        member,
        categories: [...categories],
        groups: groups.map((g) => ({ id: g.id, name: g.name })),
      });
    } catch (err) {
      setNotice({ type: 'error', text: err instanceof ApiError ? err.message : 'Could not load categories.' });
    }
  };

  const saveDeviceScope = async (scope: DeviceScope | null) => {
    if (!scopeEdit) return;
    setScopeLoading(true);
    setScopeError(null);
    try {
      await apiClient.updateRbacDeviceScope(scopeEdit.member.id, scope, true);
      setNotice({ type: 'success', text: `Updated device scope for ${scopeEdit.member.displayName}.` });
      setScopeEdit(null);
      await loadAll();
    } catch (err) {
      setScopeError(err instanceof ApiError ? err.message : 'Failed to update device scope.');
    } finally {
      setScopeLoading(false);
    }
  };

  const confirmRbacUpdate = async () => {
    if (!pendingRoleChange) return;
    setRoleLoading(true);
    setRoleError(null);
    try {
      await apiClient.updateRbacRole(pendingRoleChange.member.id, pendingRoleChange.newRole, true);
      setPendingRoleChange(null);
      setNotice({
        type: 'success',
        text: `Updated RBAC role for ${pendingRoleChange.member.displayName} to ${pendingRoleChange.newRole} and revoked stale sessions.`,
      });
      await loadAll();
    } catch (err) {
      setRoleError(err instanceof ApiError ? err.message : 'Failed to update RBAC role.');
    } finally {
      setRoleLoading(false);
    }
  };

  const handleSyncEntraRbac = async () => {
    setSyncingEntraRbac(true);
    setNotice(null);
    try {
      const res = await apiClient.syncEntraRbac();
      setMembers(res.members);
      setNotice({
        type: 'success',
        text: res.syncResult.skippedReason
          ? `Entra RBAC sync skipped: ${res.syncResult.skippedReason}`
          : `Synchronized ${res.syncResult.syncedCount} Entra principals (${res.syncResult.roleUpdates} role updates, ${res.syncResult.revokedSessions} revoked sessions).`,
      });
      await loadAll();
    } catch (err) {
      setNotice({ type: 'error', text: err instanceof ApiError ? err.message : 'Entra RBAC sync failed.' });
    } finally {
      setSyncingEntraRbac(false);
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-slate-900 dark:text-slate-100">
            Administration &amp; Governance
          </h1>
          <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
            Microsoft Entra ID OIDC SSO, Graph sync health, RBAC verification, immutable audit logs, and read-only safeguards.
          </p>
        </div>

        <div className="inline-flex flex-wrap self-start items-center p-1 rounded bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shrink-0">
          {(
            [
              { id: 'entra', label: 'Entra ID & Sync', icon: Cloud },
              { id: 'rbac', label: 'RBAC & Elevation', icon: Users },
              { id: 'audit', label: 'Audit Logs', icon: History },
              { id: 'settings', label: 'Settings', icon: Settings },
            ] as const
          ).map((tab) => {
            const Icon = tab.icon;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
                  activeTab === tab.id
                    ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                {tab.label}
              </button>
            );
          })}
        </div>
      </div>

      {notice && (
        <div
          className={`p-3 rounded border text-xs flex items-center justify-between ${
            notice.type === 'success'
              ? 'bg-emerald-50 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-800 text-emerald-900 dark:text-emerald-200'
              : 'bg-red-50 dark:bg-red-950/30 border-red-200 dark:border-red-800 text-red-900 dark:text-red-200'
          }`}
        >
          <span>{notice.text}</span>
          <button type="button" onClick={() => setNotice(null)} className="underline font-medium">
            Dismiss
          </button>
        </div>
      )}

      {/* TAB 1: MICROSOFT ENTRA ID, GRAPH HEALTH & SYNC WORKER */}
      {activeTab === 'entra' && sysStatus && (
        <div className="space-y-5">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="p-4 rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
              <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
                <span>Active Data Source</span>
                <Cloud className="w-4 h-4 text-sky-600 dark:text-sky-400" />
              </div>
              <div className="mt-2 text-sm font-semibold text-slate-900 dark:text-slate-100">
                {sysStatus.graph.activeMode === 'mock-demo'
                  ? 'Phase 1: Mock Demonstration Dataset'
                  : sysStatus.graph.activeMode === 'graph-disconnected'
                    ? 'Live Microsoft Graph Disconnected (Mock Fallback Disabled)'
                    : 'Phase 2/3: Live Microsoft Graph API'}
              </div>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                Circuit Breaker: <span className="font-mono">{sysStatus.graph.connectionHealth.circuitBreakerState}</span>
              </p>
            </div>

            <div className="p-4 rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
              <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
                <span>Granular Graph Readiness</span>
                <KeyRound className="w-4 h-4 text-slate-500" />
              </div>
              <div className="mt-2 grid grid-cols-2 gap-1 text-[11px] font-mono">
                <span>configured: {String(sysStatus.graph.connectionHealth.configured)}</span>
                <span>authenticated: {String(sysStatus.graph.connectionHealth.authenticated)}</span>
                <span>connected: {String(sysStatus.graph.connectionHealth.connected)}</span>
                <span>healthy: {String(sysStatus.graph.connectionHealth.healthy)}</span>
              </div>
            </div>

            <div className="p-4 rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
              <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
                <span>System of Record</span>
                <Database className="w-4 h-4 text-slate-500" />
              </div>
              <div className="mt-2 text-sm font-semibold text-slate-900 dark:text-slate-100">
                {sysStatus.graph.storageMode === 'postgresql'
                  ? 'PostgreSQL Connected'
                  : 'In-Memory Preview Store'}
              </div>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400 font-mono">
                Last synced: {sysStatus.sync.lastSyncedAt ? new Date(sysStatus.sync.lastSyncedAt).toLocaleString('en-GB') : 'Not yet synced'}
              </p>
            </div>
          </div>

          {sysStatus.graphTelemetry && (
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
              {[
                { label: 'Graph Requests', value: sysStatus.graphTelemetry.requestsTotal },
                { label: 'Retries', value: sysStatus.graphTelemetry.retriesTotal },
                { label: '429 Throttles', value: sysStatus.graphTelemetry.throttles429Total },
                { label: 'Token Refreshes', value: sysStatus.graphTelemetry.tokenRefreshesTotal },
                { label: 'Circuit Opens', value: sysStatus.graphTelemetry.circuitOpensTotal },
                {
                  label: 'Last Sync Duration',
                  value:
                    sysStatus.graphTelemetry.lastSyncDurationMs !== null
                      ? `${sysStatus.graphTelemetry.lastSyncDurationMs} ms`
                      : '—',
                },
              ].map((stat) => (
                <div
                  key={stat.label}
                  className="px-3.5 py-2.5 rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800"
                >
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">{stat.label}</div>
                  <div className="mt-0.5 text-sm font-semibold font-mono tabular-nums text-slate-900 dark:text-slate-100">
                    {stat.value}
                  </div>
                </div>
              ))}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2.5">
            {bootstrap?.entraSsoConfigured && (
              <a
                href="/api/auth/entra/login"
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-white bg-sky-700 hover:bg-sky-800 rounded"
              >
                <KeyRound className="w-3.5 h-3.5" /> Sign In with Microsoft Entra ID SSO
              </a>
            )}
            {canSyncOrProbe && (
              <>
                <button
                  type="button"
                  onClick={handleProbeGraph}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded hover:bg-slate-50 dark:hover:bg-slate-800"
                >
                  Probe Graph Connectivity
                </button>
                <button
                  type="button"
                  onClick={handleTriggerSync}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded hover:bg-slate-50 dark:hover:bg-slate-800"
                >
                  <RefreshCw className="w-3.5 h-3.5" /> Run Manual Device Sync
                </button>
              </>
            )}
          </div>

          {/* Sync Job History */}
          <section className="rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Device &amp; Policy Synchronization Jobs
              </h2>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 text-slate-600 dark:text-slate-400 font-medium">
                    <th className="py-2.5 px-4">Job ID</th>
                    <th className="py-2.5 px-4">Type</th>
                    <th className="py-2.5 px-4">Status</th>
                    <th className="py-2.5 px-4 text-right">Devices / Policies / Pages</th>
                    <th className="py-2.5 px-4">Completed</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {sysStatus.sync.recentJobs.map((job) => (
                    <tr key={job.id}>
                      <td className="py-2.5 px-4 font-mono text-slate-900 dark:text-slate-100">{job.id}</td>
                      <td className="py-2.5 px-4 text-slate-700 dark:text-slate-300">{job.syncType}</td>
                      <td className="py-2.5 px-4 font-medium text-slate-800 dark:text-slate-200">
                        <div>{job.status}</div>
                        {job.truncated && (
                          <div className="text-[11px] font-normal text-amber-700 dark:text-amber-400">
                            Pagination cap reached (partial result)
                          </div>
                        )}
                        {job.warnings && job.warnings.length > 0 && (
                          <div className="text-[11px] font-normal text-amber-700 dark:text-amber-400">
                            {job.warnings.length} reliability warning(s): {job.warnings[0]}
                          </div>
                        )}
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300">
                        {job.devicesSynced} / {job.policiesSynced} / {job.pagesFetched}
                      </td>
                      <td className="py-2.5 px-4 font-mono text-slate-500 dark:text-slate-400">
                        {job.completedAt ? new Date(job.completedAt).toLocaleString('en-GB') : 'In progress'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          {/* Least-Privilege Scopes Table */}
          <section className="rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Microsoft Graph Least-Privilege Permission Architecture
              </h2>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 text-slate-600 dark:text-slate-400 font-medium">
                    <th className="py-2.5 px-4">Graph Permission Scope</th>
                    <th className="py-2.5 px-4 whitespace-nowrap">Rollout Phase</th>
                    <th className="py-2.5 px-4">Intended Purpose</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {sysStatus.graph.requiredLeastPrivilegeScopes.map((item) => (
                    <tr key={item.scope}>
                      <td className="py-2.5 px-4 font-mono text-slate-900 dark:text-slate-100 whitespace-nowrap">
                        {item.scope}
                      </td>
                      <td className="py-2.5 px-4 whitespace-nowrap text-slate-700 dark:text-slate-300">
                        {item.phase}
                      </td>
                      <td className="py-2.5 px-4 text-slate-600 dark:text-slate-400">{item.purpose}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      )}

      {/* TAB 2: RBAC & SANDBOX ADMIN ELEVATION */}
      {activeTab === 'rbac' && (
        <div className="space-y-5">
          {bootstrap?.demoAllowed && (
            <section className="p-5 rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-3 text-xs">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    Preview Session Security &amp; Role Elevation
                  </h2>
                  <p className="text-slate-600 dark:text-slate-400 mt-0.5">
                    Preview sessions start as least-privilege <strong>Compliance Auditor</strong>. Claim or verify the
                    server-hashed Sandbox Admin passcode to elevate privileges.
                  </p>
                </div>
                <span className="font-medium text-sky-700 dark:text-sky-400">
                  Current: {sessionUser.role}
                </span>
              </div>

              {!bootstrap.envPasscodeConfigured && !bootstrap.claimed ? (
                <form onSubmit={handleClaimAdmin} className="flex flex-wrap items-center gap-2.5 pt-1">
                  <input
                    required
                    type="password"
                    minLength={8}
                    value={passcodeInput}
                    onChange={(e) => setPasscodeInput(e.target.value)}
                    placeholder="Choose initial Sandbox Admin passcode (min 8 chars)"
                    className="w-72 px-3 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                  />
                  <button
                    type="submit"
                    disabled={authBusy}
                    className="px-3.5 py-1.5 bg-sky-700 hover:bg-sky-800 text-white font-medium rounded disabled:opacity-50"
                  >
                    {authBusy ? 'Claiming...' : 'Claim Sandbox Admin'}
                  </button>
                </form>
              ) : (
                <form onSubmit={handleElevateSession} className="flex flex-wrap items-center gap-2.5 pt-1">
                  <select
                    value={selectedElevationRole}
                    onChange={(e) => setSelectedElevationRole(e.target.value as AdminRole)}
                    aria-label="Target elevation role"
                    className="px-3 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                  >
                    <option value="Global Update Administrator">Global Update Administrator</option>
                    <option value="Intune Policy Operator">Intune Policy Operator</option>
                    <option value="Compliance Auditor">Compliance Auditor</option>
                  </select>
                  <input
                    required
                    type="password"
                    value={passcodeInput}
                    onChange={(e) => setPasscodeInput(e.target.value)}
                    placeholder="Enter Sandbox Admin passcode"
                    className="w-60 px-3 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                  />
                  <button
                    type="submit"
                    disabled={authBusy}
                    className="px-3.5 py-1.5 bg-sky-700 hover:bg-sky-800 text-white font-medium rounded disabled:opacity-50"
                  >
                    {authBusy ? 'Verifying...' : 'Elevate Role'}
                  </button>
                </form>
              )}
            </section>
          )}

          <div className="rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Role-Based Access Control (RBAC) Directory
              </h2>
              <div className="flex flex-wrap items-center gap-3">
                <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                  Active Session: <span className="text-sky-700 dark:text-sky-400">{sessionUser.role}</span>
                </span>
                {isGlobalAdmin && (
                  <button
                    type="button"
                    disabled={syncingEntraRbac}
                    onClick={handleSyncEntraRbac}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50"
                  >
                    <RefreshCw className={`w-3 h-3 ${syncingEntraRbac ? 'animate-spin' : ''}`} />
                    {syncingEntraRbac ? 'Syncing Entra...' : 'Sync Entra Roles'}
                  </button>
                )}
              </div>
            </div>
            <div className="overflow-x-auto">
              {!isGlobalAdmin ? (
                <div className="px-5 py-6 text-xs text-slate-600 dark:text-slate-400">
                  RBAC directory enumeration is restricted to <span className="font-semibold">Global Update Administrator</span> sessions. Your current role is <span className="font-semibold">{sessionUser.role}</span>.
                </div>
              ) : (
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 text-slate-600 dark:text-slate-400 font-medium">
                    <th className="py-2.5 px-4">Administrator</th>
                    <th className="py-2.5 px-4">Department</th>
                    <th className="py-2.5 px-4">Entra Object ID</th>
                    <th className="py-2.5 px-4">Assigned Role</th>
                    <th className="py-2.5 px-4">Device Scope</th>
                    <th className="py-2.5 px-4">Provenance</th>
                    <th className="py-2.5 px-4">MFA</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {members.map((m) => {
                    const isSelf =
                      m.id === sessionUser.id ||
                      m.email.trim().toLowerCase() === sessionUser.email.trim().toLowerCase();
                    return (
                      <tr key={m.id} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                        <td className="py-3 px-4 whitespace-nowrap">
                          <div className="font-medium text-slate-900 dark:text-slate-100">{m.displayName}</div>
                          <div className="text-[11px] font-mono text-slate-500 dark:text-slate-400">{m.email}</div>
                        </td>
                        <td className="py-3 px-4 whitespace-nowrap text-slate-700 dark:text-slate-300">{m.department}</td>
                        <td className="py-3 px-4 whitespace-nowrap font-mono text-[11px] text-slate-500 dark:text-slate-400">
                          {m.entraObjectId}
                        </td>
                        <td className="py-3 px-4 whitespace-nowrap">
                          {isGlobalAdmin && !isSelf ? (
                            <select
                              aria-label={`Role for ${m.displayName}`}
                              value={m.role}
                              onChange={(e) => {
                                const next = e.target.value as AdminRole;
                                if (next !== m.role) {
                                  setRoleError(null);
                                  setPendingRoleChange({ member: m, newRole: next });
                                }
                              }}
                              className="px-2 py-1 text-xs rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                            >
                              <option value="Global Update Administrator">Global Update Administrator</option>
                              <option value="Intune Policy Operator">Intune Policy Operator</option>
                              <option value="Compliance Auditor">Compliance Auditor</option>
                            </select>
                          ) : (
                            <span className="text-slate-800 dark:text-slate-200">
                              {m.role}
                              {isSelf ? ' (Self)' : ''}
                            </span>
                          )}
                        </td>
                        <td className="py-3 px-4 text-xs text-slate-700 dark:text-slate-300">
                          {m.role === 'Global Update Administrator' ? (
                            <span className="text-slate-500 dark:text-slate-400">All devices (cannot be limited)</span>
                          ) : (
                            <div className="flex items-center gap-2">
                              <span className="max-w-[16rem] truncate" title={describeDeviceScope(m.deviceScope)}>
                                {describeDeviceScope(m.deviceScope)}
                              </span>
                              {isGlobalAdmin && !isSelf && (
                                <button
                                  type="button"
                                  onClick={() => openScopeEditor(m)}
                                  aria-label={`Edit device scope for ${m.displayName}`}
                                  className="text-sky-700 dark:text-sky-400 hover:underline font-medium"
                                >
                                  Edit
                                </button>
                              )}
                            </div>
                          )}
                        </td>
                        <td className="py-3 px-4 whitespace-nowrap text-[11px] text-slate-500 dark:text-slate-400">
                          {m.syncSource || 'Seeded'}
                        </td>
                        <td className="py-3 px-4 whitespace-nowrap text-emerald-700 dark:text-emerald-400 font-medium">
                          {m.mfaEnabled ? 'Enforced' : 'Pending'}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              )}
            </div>
          </div>
        </div>
      )}

      {/* TAB 3: AUDIT LOGS */}
      {activeTab === 'audit' && (
        <div className="space-y-4">
          {auditIntegrity && (
            <div
              className={`p-3.5 rounded border text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-2 ${
                auditIntegrity.verified
                  ? 'bg-emerald-50 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-800 text-emerald-900 dark:text-emerald-200'
                  : 'bg-red-50 dark:bg-red-950/30 border-red-200 dark:border-red-800 text-red-900 dark:text-red-200'
              }`}
            >
              <div className="flex items-center gap-2 font-medium">
                {auditIntegrity.verified ? (
                  <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                ) : (
                  <AlertTriangle className="w-4 h-4 shrink-0 text-red-600 dark:text-red-400" />
                )}
                <span>
                  {auditIntegrity.verified
                    ? `Audit Hash Chain Verified (${auditIntegrity.chainedEntriesCount} chained entries)`
                    : `Audit Hash Chain Tamper Alert (${auditIntegrity.brokenEntryIds.length} mismatched entries)`}
                </span>
              </div>
              {auditIntegrity.latestEntryHash && (
                <span className="font-mono text-[11px] opacity-80">
                  Tip: {auditIntegrity.latestEntryHash.slice(0, 16)}&hellip;
                </span>
              )}
            </div>
          )}

          {breakGlassEvents.length > 0 && (
            <div className="p-3.5 rounded border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 text-xs text-amber-950 dark:text-amber-200 space-y-1">
              <div className="font-semibold flex items-center gap-1.5">
                <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
                <span>Recent Break-Glass Emergency Approvals ({breakGlassEvents.length})</span>
              </div>
              {breakGlassEvents.slice(0, 3).map((ev) => (
                <div key={ev.id} className="text-[11px] text-amber-900 dark:text-amber-200/90">
                  <span className="font-mono font-medium">{ev.incidentTicket}</span> &middot; {ev.actorEmail} &middot;{' '}
                  {ev.justification}
                </div>
              ))}
            </div>
          )}

          <div className="p-3.5 rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 flex flex-wrap items-center gap-3">
            <div className="relative flex-1 min-w-[220px]">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={auditSearch}
                onChange={(e) => setAuditSearch(e.target.value)}
                placeholder="Search actor, action, target policy, or audit details..."
                className="w-full pl-8 pr-3 py-1.5 text-xs rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
              />
            </div>
            <select
              value={auditResultFilter}
              onChange={(e) => setAuditResultFilter(e.target.value)}
              aria-label="Filter audit logs by result"
              className="px-2.5 py-1.5 text-xs rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-800 dark:text-slate-200"
            >
              <option value="all">Result: All</option>
              <option value="Success">Success</option>
              <option value="Blocked (Read-Only)">Blocked (Read-Only)</option>
              <option value="Denied (RBAC)">Denied (RBAC)</option>
            </select>
          </div>

          <div className="rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 text-slate-600 dark:text-slate-400 font-medium">
                  <th className="py-2.5 px-4 whitespace-nowrap">Timestamp (UTC)</th>
                  <th className="py-2.5 px-4 whitespace-nowrap">Actor &amp; Role</th>
                  <th className="py-2.5 px-4 whitespace-nowrap">Action &amp; Target</th>
                  <th className="py-2.5 px-4 whitespace-nowrap">Outcome</th>
                  <th className="py-2.5 px-4">Details</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {auditLogs.map((log) => (
                  <tr key={log.id} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                    <td className="py-2.5 px-4 font-mono tabular-nums text-slate-500 dark:text-slate-400 whitespace-nowrap">
                      {new Date(log.timestamp).toLocaleString('en-GB')}
                    </td>
                    <td className="py-2.5 px-4 whitespace-nowrap">
                      <div className="font-medium text-slate-900 dark:text-slate-100">{log.actorName}</div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400">{log.actorRole}</div>
                    </td>
                    <td className="py-2.5 px-4">
                      <div className="font-medium text-slate-900 dark:text-slate-100">{log.action}</div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400">
                        {log.targetType} &middot; {log.targetName}
                      </div>
                    </td>
                    <td className="py-2.5 px-4 whitespace-nowrap">
                      <UpdateStatusText value={log.result} />
                    </td>
                    <td className="py-2.5 px-4 text-slate-600 dark:text-slate-400 max-w-md">{log.details}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* TAB 4: APPLICATION SETTINGS & SAFEGUARDS */}
      {activeTab === 'settings' && sysStatus && (
        <div className="rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 divide-y divide-slate-200 dark:divide-slate-800">
          <div className="p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="space-y-1">
              <div className="flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-slate-100">
                {sysStatus.settings.readOnlyDemoMode ? (
                  <Lock className="w-4 h-4 text-amber-600 dark:text-amber-400" />
                ) : (
                  <Unlock className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                )}
                <span>Read-Only Demonstration Safeguard</span>
              </div>
              <p className="text-xs text-slate-600 dark:text-slate-400 max-w-2xl">
                When enabled, all policy mutations are blocked at the backend API layer. Elevate to Global Update
                Administrator under RBAC &amp; Elevation to toggle this safeguard in sandbox mode.
              </p>
            </div>
            <button
              type="button"
              disabled={!isGlobalAdmin}
              onClick={() => handleSettingUpdate({ readOnlyDemoMode: !sysStatus.settings.readOnlyDemoMode })}
              className={`px-4 py-2 text-xs font-medium rounded whitespace-nowrap shrink-0 transition-colors disabled:opacity-45 ${
                sysStatus.settings.readOnlyDemoMode
                  ? 'bg-sky-700 hover:bg-sky-800 text-white'
                  : 'bg-amber-700 hover:bg-amber-800 text-white'
              }`}
            >
              {sysStatus.settings.readOnlyDemoMode ? 'Unlock Sandbox Write Mode' : 'Re-Enable Read-Only Lock'}
            </button>
          </div>

          <div className="p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="space-y-1">
              <div className="flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-slate-100">
                <Shield className="w-4 h-4 text-sky-600 dark:text-sky-400" />
                <span>Require Explicit Confirmation for Policy Changes</span>
              </div>
              <p className="text-xs text-slate-600 dark:text-slate-400 max-w-2xl">
                Enforces an interactive confirmation gate and audit acknowledgement before any policy mutation is accepted.
              </p>
            </div>
            <button
              type="button"
              disabled={!isGlobalAdmin}
              onClick={() =>
                handleSettingUpdate({ requireChangeConfirmation: !sysStatus.settings.requireChangeConfirmation })
              }
              className="px-3.5 py-1.5 text-xs font-medium border border-slate-300 dark:border-slate-700 rounded text-slate-800 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-45 whitespace-nowrap"
            >
              {sysStatus.settings.requireChangeConfirmation ? 'Enabled (Recommended)' : 'Disabled'}
            </button>
          </div>
        </div>
      )}

      {scopeEdit && (
        <DeviceScopeDialog
          member={scopeEdit.member}
          categories={scopeEdit.categories}
          groups={scopeEdit.groups}
          readOnlyDemoMode={sysStatus?.settings.readOnlyDemoMode ?? true}
          loading={scopeLoading}
          error={scopeError}
          onCancel={() => setScopeEdit(null)}
          onSave={saveDeviceScope}
        />
      )}

      <ConfirmActionModal
        open={Boolean(pendingRoleChange)}
        title="Modify RBAC Administrator Role"
        description={
          pendingRoleChange
            ? `Change role for ${pendingRoleChange.member.displayName} (${pendingRoleChange.member.email}) from ${pendingRoleChange.member.role} to ${pendingRoleChange.newRole}?`
            : ''
        }
        impactSummary="Role changes immediately adjust server-side authorization checks for policy mutations and administration endpoints."
        confirmLabel="Update RBAC Role"
        readOnlyDemoMode={sysStatus?.settings.readOnlyDemoMode ?? true}
        loading={roleLoading}
        error={roleError}
        onCancel={() => {
          setPendingRoleChange(null);
          setRoleError(null);
        }}
        onConfirm={confirmRbacUpdate}
      />
    </div>
  );
};
