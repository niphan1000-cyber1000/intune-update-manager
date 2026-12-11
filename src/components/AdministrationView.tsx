import {
  Cloud,
  Database,
  History,
  KeyRound,
  Lock,
  Search,
  Settings,
  Shield,
  Unlock,
  Users,
} from 'lucide-react';
import React, { useEffect, useState } from 'react';
import type {
  AdminRole,
  AuditLogEntry,
  RbacMember,
  SessionUser,
  SystemSettings,
} from '../../server/types';
import { apiClient, ApiError, type SystemStatusResponse } from '../services/apiClient';
import { ConfirmActionModal } from './ConfirmActionModal';
import { UpdateStatusText } from './StatusIndicator';

interface AdministrationViewProps {
  sessionUser: SessionUser;
  onSettingsChanged: (settings: SystemSettings) => void;
  onSwitchProfile: (memberId: string) => Promise<void>;
}

type AdminTab = 'entra' | 'rbac' | 'audit' | 'settings';

export const AdministrationView: React.FC<AdministrationViewProps> = ({
  sessionUser,
  onSettingsChanged,
  onSwitchProfile,
}) => {
  const [activeTab, setActiveTab] = useState<AdminTab>('entra');
  const [sysStatus, setSysStatus] = useState<SystemStatusResponse | null>(null);
  const [members, setMembers] = useState<RbacMember[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLogEntry[]>([]);
  const [auditSearch, setAuditSearch] = useState('');
  const [auditResultFilter, setAuditResultFilter] = useState('all');

  const [notice, setNotice] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [pendingRoleChange, setPendingRoleChange] = useState<{
    member: RbacMember;
    newRole: AdminRole;
  } | null>(null);
  const [roleLoading, setRoleLoading] = useState(false);
  const [roleError, setRoleError] = useState<string | null>(null);

  const isGlobalAdmin = sessionUser.role === 'Global Update Administrator';

  const loadAll = async () => {
    const [statusRes, rbacRes, logsRes] = await Promise.all([
      apiClient.getSystemStatus(),
      apiClient.getRbacMembers(),
      apiClient.getAuditLogs({ search: auditSearch, result: auditResultFilter }),
    ]);
    setSysStatus(statusRes);
    setMembers(rbacRes.members);
    setAuditLogs(logsRes.logs);
  };

  useEffect(() => {
    loadAll();
  }, []);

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

  const confirmRbacUpdate = async () => {
    if (!pendingRoleChange) return;
    setRoleLoading(true);
    setRoleError(null);
    try {
      await apiClient.updateRbacRole(pendingRoleChange.member.id, pendingRoleChange.newRole, true);
      setPendingRoleChange(null);
      setNotice({
        type: 'success',
        text: `Updated RBAC role for ${pendingRoleChange.member.displayName} to ${pendingRoleChange.newRole}.`,
      });
      await loadAll();
    } catch (err) {
      setRoleError(err instanceof ApiError ? err.message : 'Failed to update RBAC role.');
    } finally {
      setRoleLoading(false);
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-slate-900 dark:text-slate-100">
            Administration &amp; Governance
          </h1>
          <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
            Microsoft Entra ID integration status, RBAC role governance, immutable audit logs, and read-only safeguards.
          </p>
        </div>

        <div className="inline-flex items-center p-1 rounded bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 overflow-x-auto">
          {(
            [
              { id: 'entra', label: 'Entra ID & Graph', icon: Cloud },
              { id: 'rbac', label: 'RBAC Roles', icon: Users },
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

      {/* TAB 1: MICROSOFT ENTRA ID & GRAPH API */}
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
                  : 'Phase 2/3: Live Microsoft Graph API'}
              </div>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                Clearly separated from live tenant telemetry until server environment variables are configured.
              </p>
            </div>

            <div className="p-4 rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
              <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
                <span>Entra ID Confidential Client</span>
                <KeyRound className="w-4 h-4 text-slate-500" />
              </div>
              <div className="mt-2 text-sm font-semibold text-slate-900 dark:text-slate-100">
                {sysStatus.graph.entraConfigured ? 'Server Env Configured' : 'Not Connected (Server Env Only)'}
              </div>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400 font-mono">
                {sysStatus.graph.tenantIdMasked ? `Tenant: ${sysStatus.graph.tenantIdMasked}` : 'AZURE_TENANT_ID / CLIENT_SECRET unset'}
              </p>
            </div>

            <div className="p-4 rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
              <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
                <span>PostgreSQL Persistence</span>
                <Database className="w-4 h-4 text-slate-500" />
              </div>
              <div className="mt-2 text-sm font-semibold text-slate-900 dark:text-slate-100">
                {sysStatus.graph.databaseConfigured ? 'DATABASE_URL Connected' : 'In-Memory Sandbox (Schema Ready)'}
              </div>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400 font-mono">
                SQL schema provided at server/db/schema.sql
              </p>
            </div>
          </div>

          {/* Least-Privilege Scopes Table */}
          <section className="rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Microsoft Graph Least-Privilege Permission Architecture
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                All OAuth 2.0 / MSAL tokens are requested strictly by the Node.js backend—no Microsoft secrets ever enter browser code.
              </p>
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

          {/* Graph API Endpoints Reference */}
          <section className="rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Microsoft Graph API Plane Mapping
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                Separates Intune Device Management endpoints from Windows Update for Business Deployment Service endpoints to prevent overlapping policy overwrites.
              </p>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 text-slate-600 dark:text-slate-400 font-medium">
                    <th className="py-2.5 px-4 whitespace-nowrap">Module</th>
                    <th className="py-2.5 px-4 whitespace-nowrap">API Plane</th>
                    <th className="py-2.5 px-4 whitespace-nowrap">Method</th>
                    <th className="py-2.5 px-4">Endpoint</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {sysStatus.graph.graphEndpoints.map((ep) => (
                    <tr key={ep.endpoint}>
                      <td className="py-2.5 px-4 font-medium text-slate-900 dark:text-slate-100 whitespace-nowrap">{ep.module}</td>
                      <td className="py-2.5 px-4 text-slate-700 dark:text-slate-300 whitespace-nowrap">{ep.apiPlane}</td>
                      <td className="py-2.5 px-4 font-mono text-sky-700 dark:text-sky-400 whitespace-nowrap">{ep.method}</td>
                      <td className="py-2.5 px-4 font-mono text-[11px] text-slate-600 dark:text-slate-400">{ep.endpoint}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      )}

      {/* TAB 2: RBAC MANAGEMENT */}
      {activeTab === 'rbac' && (
        <div className="rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Role-Based Access Control (RBAC) Directory
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                Switch active demo persona to test server-side RBAC enforcement across Policy and Administration routes.
              </p>
            </div>
            <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
              Current Session: <span className="text-sky-700 dark:text-sky-400">{sessionUser.role}</span>
            </span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 text-slate-600 dark:text-slate-400 font-medium">
                  <th className="py-2.5 px-4">Administrator</th>
                  <th className="py-2.5 px-4">Department</th>
                  <th className="py-2.5 px-4">Entra Object ID</th>
                  <th className="py-2.5 px-4">Assigned Role</th>
                  <th className="py-2.5 px-4">MFA</th>
                  <th className="py-2.5 px-4 text-right">Test Persona</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {members.map((m) => {
                  const isCurrent = m.id === sessionUser.id;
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
                        {isGlobalAdmin ? (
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
                          <span className="text-slate-800 dark:text-slate-200">{m.role}</span>
                        )}
                      </td>
                      <td className="py-3 px-4 whitespace-nowrap text-emerald-700 dark:text-emerald-400 font-medium">
                        {m.mfaEnabled ? 'Enforced' : 'Pending'}
                      </td>
                      <td className="py-3 px-4 text-right whitespace-nowrap">
                        {isCurrent ? (
                          <span className="font-medium text-sky-700 dark:text-sky-400">Active Session</span>
                        ) : (
                          <button
                            type="button"
                            onClick={() => onSwitchProfile(m.id)}
                            className="px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 border border-slate-300 dark:border-slate-700 rounded hover:bg-slate-100 dark:hover:bg-slate-800"
                          >
                            Switch Session
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* TAB 3: AUDIT LOGS */}
      {activeTab === 'audit' && (
        <div className="space-y-4">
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
                When enabled, all policy creation, ring pausing, driver approvals, and deployment group changes are
                strictly blocked at the backend API layer and logged for review. Disable only to test sandbox policy workflows.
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
                Enforces an interactive confirmation gate and audit acknowledgement before any Intune ring or Graph deployment mutation is accepted.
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

          <div className="p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="space-y-1">
              <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Automatic Intune vs. WUfB DS Policy Overlap Detection
              </div>
              <p className="text-xs text-slate-600 dark:text-slate-400 max-w-2xl">
                Flags security groups targeted simultaneously by non-zero Ring Feature Deferrals and WUfB Deployment Service Feature Policies.
              </p>
            </div>
            <button
              type="button"
              disabled={!isGlobalAdmin}
              onClick={() => handleSettingUpdate({ autoDetectApiOverlap: !sysStatus.settings.autoDetectApiOverlap })}
              className="px-3.5 py-1.5 text-xs font-medium border border-slate-300 dark:border-slate-700 rounded text-slate-800 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-45 whitespace-nowrap"
            >
              {sysStatus.settings.autoDetectApiOverlap ? 'Enabled' : 'Disabled'}
            </button>
          </div>

          <div className="p-5 grid grid-cols-1 md:grid-cols-2 gap-6 text-xs">
            <div>
              <label className="block font-semibold text-slate-900 dark:text-slate-100 mb-1">
                Compliance SLA Target (%)
              </label>
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  min={50}
                  max={100}
                  disabled={!isGlobalAdmin}
                  value={sysStatus.settings.complianceSlaTargetPercent}
                  onChange={(e) => handleSettingUpdate({ complianceSlaTargetPercent: Number(e.target.value) })}
                  className="w-24 px-3 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 font-mono text-slate-900 dark:text-slate-100"
                />
                <span className="text-slate-500 dark:text-slate-400">Enterprise target percentage</span>
              </div>
            </div>
            <div>
              <label className="block font-semibold text-slate-900 dark:text-slate-100 mb-1">
                Stale Device Check-In Threshold (days)
              </label>
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  min={14}
                  max={180}
                  disabled={!isGlobalAdmin}
                  value={sysStatus.settings.staleDeviceThresholdDays}
                  onChange={(e) => handleSettingUpdate({ staleDeviceThresholdDays: Number(e.target.value) })}
                  className="w-24 px-3 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 font-mono text-slate-900 dark:text-slate-100"
                />
                <span className="text-slate-500 dark:text-slate-400">Days before excluding from active bar</span>
              </div>
            </div>
          </div>
        </div>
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
