import { ArrowRightLeft, Clock, Shield, Users } from 'lucide-react';
import React, { useEffect, useState } from 'react';
import type { AdminRole, DeploymentGroup, ManagedWindowsDevice } from '../../server/types';
import { apiClient, ApiError } from '../services/apiClient';
import { ConfirmActionModal } from './ConfirmActionModal';
import { UpdateStatusText } from './StatusIndicator';

interface DeploymentGroupsViewProps {
  userRole: AdminRole;
  readOnlyDemoMode: boolean;
  onDataChanged: () => void;
}

type GroupWithDevices = DeploymentGroup & { devices: ManagedWindowsDevice[] };

export const DeploymentGroupsView: React.FC<DeploymentGroupsViewProps> = ({
  userRole,
  readOnlyDemoMode,
  onDataChanged,
}) => {
  const [groups, setGroups] = useState<GroupWithDevices[]>([]);
  const [selectedGroupId, setSelectedGroupId] = useState<string>('grp-pilot');
  const [loading, setLoading] = useState(true);
  const [feedback, setFeedback] = useState<string | null>(null);

  const [moveTarget, setMoveTarget] = useState<{
    device: ManagedWindowsDevice;
    targetGroup: GroupWithDevices;
  } | null>(null);
  const [moveLoading, setMoveLoading] = useState(false);
  const [moveError, setMoveError] = useState<string | null>(null);

  const canWrite = userRole === 'Global Update Administrator' || userRole === 'Intune Policy Operator';

  const loadGroups = async () => {
    setLoading(true);
    try {
      const res = await apiClient.getGroups();
      setGroups(res.groups);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadGroups();
  }, []);

  const activeGroup = groups.find((g) => g.id === selectedGroupId) ?? groups[0];

  const handleConfirmMove = async () => {
    if (!moveTarget) return;
    setMoveLoading(true);
    setMoveError(null);
    try {
      await apiClient.reassignDeviceGroup(moveTarget.device.id, moveTarget.targetGroup.id, true);
      setFeedback(`Moved ${moveTarget.device.deviceName} to ${moveTarget.targetGroup.name}.`);
      setMoveTarget(null);
      await loadGroups();
      onDataChanged();
    } catch (err) {
      setMoveError(err instanceof ApiError ? err.message : 'Failed to reassign device.');
    } finally {
      setMoveLoading(false);
    }
  };

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-xl font-semibold tracking-tight text-slate-900 dark:text-slate-100">
          Deployment Groups (Microsoft Entra ID)
        </h1>
        <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
          Staged rollout rings separating Pilot validation, Production fleet, and Critical Systems maintenance windows.
        </p>
      </div>

      {feedback && (
        <div className="p-3 rounded bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800 text-xs text-emerald-900 dark:text-emerald-200 flex items-center justify-between">
          <span>{feedback}</span>
          <button type="button" onClick={() => setFeedback(null)} className="underline font-medium">
            Dismiss
          </button>
        </div>
      )}

      {/* Three Staged Rollout Group Cards */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        {loading && groups.length === 0
          ? [1, 2, 3].map((i) => (
              <div key={i} className="h-44 rounded border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 animate-pulse" />
            ))
          : groups.map((group) => {
              const selected = activeGroup?.id === group.id;
              return (
                <button
                  key={group.id}
                  type="button"
                  onClick={() => setSelectedGroupId(group.id)}
                  className={`text-left p-5 rounded border transition-colors bg-white dark:bg-slate-900 ${
                    selected
                      ? 'border-sky-600 dark:border-sky-500 ring-1 ring-sky-600/20'
                      : 'border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-700'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-sky-700 dark:text-sky-400">{group.tier}</span>
                    <span className="text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100 font-semibold">
                      {group.compliancePercent}% compliant
                    </span>
                  </div>
                  <div className="mt-1.5 text-sm font-semibold text-slate-900 dark:text-slate-100">
                    {group.name}
                  </div>
                  <p className="mt-1 text-xs text-slate-600 dark:text-slate-400 line-clamp-2">
                    {group.description}
                  </p>

                  <div className="mt-4 pt-3 border-t border-slate-100 dark:border-slate-800 grid grid-cols-3 gap-2 text-xs font-mono tabular-nums">
                    <div>
                      <div className="text-slate-500 dark:text-slate-400 text-[11px] font-sans">Devices</div>
                      <div className="font-semibold text-slate-900 dark:text-slate-100">{group.deviceCount}</div>
                    </div>
                    <div>
                      <div className="text-slate-500 dark:text-slate-400 text-[11px] font-sans">Current</div>
                      <div className="font-semibold text-emerald-700 dark:text-emerald-400">{group.upToDateCount}</div>
                    </div>
                    <div>
                      <div className="text-slate-500 dark:text-slate-400 text-[11px] font-sans">Failed</div>
                      <div className="font-semibold text-red-700 dark:text-red-400">{group.failedCount}</div>
                    </div>
                  </div>
                </button>
              );
            })}
      </div>

      {/* Selected Group Membership & Governance Details */}
      {activeGroup && (
        <section className="rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex flex-col md:flex-row md:items-center justify-between gap-3">
            <div>
              <div className="flex items-center gap-2">
                <Users className="w-4 h-4 text-sky-700 dark:text-sky-400" />
                <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  {activeGroup.name} — Member Endpoints ({activeGroup.devices.length})
                </h2>
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-500 dark:text-slate-400">
                <span className="font-mono">Entra ID: {activeGroup.entraGroupId}</span>
                <span>&middot;</span>
                <span className="inline-flex items-center gap-1">
                  <Shield className="w-3.5 h-3.5" /> {activeGroup.ringName}
                </span>
                <span>&middot;</span>
                <span className="inline-flex items-center gap-1">
                  <Clock className="w-3.5 h-3.5" /> {activeGroup.maintenanceWindow}
                </span>
              </div>
            </div>
            <div className="text-xs text-slate-500 dark:text-slate-400">
              Owner: <span className="font-mono text-slate-800 dark:text-slate-200">{activeGroup.ownerEmail}</span>
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 text-slate-600 dark:text-slate-400 font-medium">
                  <th className="py-2.5 px-4">Device Name</th>
                  <th className="py-2.5 px-4">Assigned User &amp; Department</th>
                  <th className="py-2.5 px-4">Windows Version &amp; Build</th>
                  <th className="py-2.5 px-4">Update Status</th>
                  <th className="py-2.5 px-4 text-right">Move Deployment Group</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {activeGroup.devices.map((device) => (
                  <tr key={device.id} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                    <td className="py-2.5 px-4 font-medium text-slate-900 dark:text-slate-100 whitespace-nowrap">
                      {device.deviceName}
                    </td>
                    <td className="py-2.5 px-4 whitespace-nowrap">
                      <span className="text-slate-900 dark:text-slate-100">{device.assignedUser}</span>
                      <span className="text-slate-400"> &middot; </span>
                      <span className="text-slate-500 dark:text-slate-400">{device.department}</span>
                    </td>
                    <td className="py-2.5 px-4 font-mono tabular-nums text-slate-700 dark:text-slate-300 whitespace-nowrap">
                      {device.windowsEdition === 'Unknown'
                        ? `Unknown OS (${device.osBuild})`
                        : `${device.windowsEdition.replace('Windows ', 'Win')} ${device.windowsVersion} (${device.osBuild})`}
                    </td>
                    <td className="py-2.5 px-4 whitespace-nowrap">
                      <UpdateStatusText value={device.updateStatus} />
                    </td>
                    <td className="py-2.5 px-4 text-right whitespace-nowrap">
                      {canWrite ? (
                        <div className="inline-flex items-center gap-1.5">
                          <ArrowRightLeft className="w-3.5 h-3.5 text-slate-400" />
                          <select
                            aria-label={`Reassign ${device.deviceName} group`}
                            value={activeGroup.id}
                            onChange={(e) => {
                              const dest = groups.find((g) => g.id === e.target.value);
                              if (dest && dest.id !== activeGroup.id) {
                                setMoveError(null);
                                setMoveTarget({ device, targetGroup: dest });
                              }
                            }}
                            className="px-2 py-1 text-xs rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-800 dark:text-slate-200"
                          >
                            {groups.map((g) => (
                              <option key={g.id} value={g.id}>
                                {g.tier}
                              </option>
                            ))}
                          </select>
                        </div>
                      ) : (
                        <span className="text-slate-400">Auditor (Read-only)</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <ConfirmActionModal
        open={Boolean(moveTarget)}
        title="Reassign Device Deployment Group"
        description={
          moveTarget
            ? `Move "${moveTarget.device.deviceName}" from ${moveTarget.device.deploymentGroup} to ${moveTarget.targetGroup.tier}?`
            : ''
        }
        impactSummary={
          moveTarget
            ? `Endpoint will inherit ring "${moveTarget.targetGroup.ringName}" and maintenance window (${moveTarget.targetGroup.maintenanceWindow}).`
            : ''
        }
        confirmLabel="Confirm Group Change"
        readOnlyDemoMode={readOnlyDemoMode}
        loading={moveLoading}
        error={moveError}
        onCancel={() => {
          setMoveTarget(null);
          setMoveError(null);
        }}
        onConfirm={handleConfirmMove}
      />
    </div>
  );
};
