import {
  AlertTriangle,
  Check,
  ClipboardCheck,
  Cpu,
  Layers,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Shield,
  Sliders,
} from 'lucide-react';
import React, { useEffect, useState } from 'react';
import { useEscapeKey } from '../hooks/useEscapeKey';
import type {
  AdminRole,
  DataSourceMode,
  DeploymentGroupType,
  PolicyChangeRequest,
  UpdateRingPolicy,
} from '../../server/types';
import { apiClient, ApiError, type PoliciesResponse } from '../services/apiClient';
import { ConfirmActionModal } from './ConfirmActionModal';
import { UpdateStatusText } from './StatusIndicator';

interface UpdatePoliciesViewProps {
  userRole: AdminRole;
  currentUserEmail?: string;
  readOnlyDemoMode: boolean;
  dataSource?: DataSourceMode;
  onDataChanged: () => void;
}

type PolicyTab = 'rings' | 'feature' | 'quality' | 'drivers' | 'governance';

interface PendingAction {
  title: string;
  description: string;
  impactSummary: string;
  confirmLabel: string;
  run: () => Promise<void>;
}

export const UpdatePoliciesView: React.FC<UpdatePoliciesViewProps> = ({
  userRole,
  currentUserEmail,
  readOnlyDemoMode,
  dataSource,
  onDataChanged,
}) => {
  const [activeTab, setActiveTab] = useState<PolicyTab>('rings');
  const [data, setData] = useState<PoliciesResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const [pendingAction, setPendingAction] = useState<PendingAction | null>(null);
  const [actionLoading, setActionLoading] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const [breakGlassTarget, setBreakGlassTarget] = useState<PolicyChangeRequest | null>(null);
  const [breakGlassForm, setBreakGlassForm] = useState({
    incidentTicket: '',
    justification: '',
    breakGlassPassphrase: '',
  });
  const [breakGlassBusy, setBreakGlassBusy] = useState(false);
  const [breakGlassError, setBreakGlassError] = useState<string | null>(null);

  // Create Ring Form state
  useEscapeKey(breakGlassTarget !== null, () => setBreakGlassTarget(null));

  const [editingRing, setEditingRing] = useState<UpdateRingPolicy | null>(null);
  const [editForm, setEditForm] = useState({
    qualityUpdateDeferralDays: 0,
    featureUpdateDeferralDays: 0,
    deadlineForQualityUpdatesDays: 1,
    gracePeriodDays: 0,
  });
  useEscapeKey(editingRing !== null, () => setEditingRing(null));

  const [showCreateRing, setShowCreateRing] = useState(false);
  const [ringForm, setRingForm] = useState({
    name: '',
    description: '',
    deploymentGroup: 'Production' as DeploymentGroupType,
    qualityUpdateDeferralDays: 5,
    featureUpdateDeferralDays: 0,
    deadlineForQualityUpdatesDays: 5,
    deadlineForFeatureUpdatesDays: 14,
    gracePeriodDays: 2,
    autoRestartBehavior: 'Auto install and restart at maintenance time',
    activeHoursStart: '08:00',
    activeHoursEnd: '18:00',
    allowWindows11Upgrade: true,
  });

  // Create Feature Policy state
  const [showCreateFeature, setShowCreateFeature] = useState(false);
  const [featureForm, setFeatureForm] = useState({
    name: '',
    description: '',
    targetVersion: 'Windows 11, version 24H2',
    rolloutMode: 'Gradual Rollout',
    offerStartDate: '2026-12-15',
    deploymentGroup: 'Production' as DeploymentGroupType,
  });

  // Create Quality Policy state
  const [showCreateQuality, setShowCreateQuality] = useState(false);
  const [qualityForm, setQualityForm] = useState({
    name: '',
    description: '',
    releaseId: '2026.12 B',
    kbArticle: 'KB5053598',
    expediteEnabled: true,
    daysUntilForcedReboot: 2,
    deploymentGroup: 'Pilot' as DeploymentGroupType,
  });

  const canWrite = userRole === 'Global Update Administrator' || userRole === 'Intune Policy Operator';

  const loadPolicies = async () => {
    setLoading(true);
    try {
      const res = await apiClient.getPolicies();
      setData(res);
    } catch (err) {
      setFeedback({ type: 'error', text: err instanceof Error ? err.message : 'Failed to fetch update policies.' });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadPolicies();
  }, []);

  const executeConfirmedAction = async () => {
    if (!pendingAction) return;
    setActionLoading(true);
    setActionError(null);
    try {
      await pendingAction.run();
      setPendingAction(null);
      setFeedback({ type: 'success', text: `${pendingAction.title} completed and logged to audit trail.` });
      await loadPolicies();
      onDataChanged();
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : 'Policy operation failed.';
      setActionError(msg);
    } finally {
      setActionLoading(false);
    }
  };

  const handleBreakGlassSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!breakGlassTarget) return;
    setBreakGlassBusy(true);
    setBreakGlassError(null);
    try {
      await apiClient.breakGlassApproveChangeRequest(breakGlassTarget.id, {
        incidentTicket: breakGlassForm.incidentTicket.trim(),
        justification: breakGlassForm.justification.trim(),
        breakGlassPassphrase: breakGlassForm.breakGlassPassphrase.trim() || undefined,
      });
      const approvedCrId = breakGlassTarget.id;
      setBreakGlassTarget(null);
      setBreakGlassForm({ incidentTicket: '', justification: '', breakGlassPassphrase: '' });
      setFeedback({
        type: 'success',
        text: `Break-Glass emergency approval executed on ${approvedCrId} and Critical security alert logged.`,
      });
      await loadPolicies();
      onDataChanged();
    } catch (err) {
      setBreakGlassError(err instanceof ApiError ? err.message : 'Break-Glass emergency approval failed.');
    } finally {
      setBreakGlassBusy(false);
    }
  };

  const requestToggleRingStatus = (ring: UpdateRingPolicy) => {
    const nextStatus = ring.status === 'Active' ? 'Paused' : 'Active';
    setActionError(null);
    setPendingAction({
      title: `${nextStatus === 'Paused' ? 'Pause' : 'Resume'} Update Ring`,
      description: `Change status of "${ring.name}" from ${ring.status} to ${nextStatus}.`,
      impactSummary: `Affects ${ring.assignedDevices} {ring.assignedDevices === 1 ? 'device' : 'devices'} in ${ring.deploymentGroup} (${ring.assignedGroupId}) via ${ring.apiPlane}.`,
      confirmLabel: nextStatus === 'Paused' ? 'Pause Ring' : 'Resume Ring',
      run: async () => {
        await apiClient.updateRing(ring.id, { status: nextStatus, confirmed: true });
      },
    });
  };

  const openEditRing = (ring: UpdateRingPolicy) => {
    setEditForm({
      qualityUpdateDeferralDays: ring.qualityUpdateDeferralDays,
      featureUpdateDeferralDays: ring.featureUpdateDeferralDays,
      deadlineForQualityUpdatesDays: ring.deadlineForQualityUpdatesDays,
      gracePeriodDays: ring.gracePeriodDays,
    });
    setEditingRing(ring);
  };

  const RING_FIELD_LIMITS = {
    qualityUpdateDeferralDays: { label: 'Quality update deferral (days)', min: 0, max: 30 },
    featureUpdateDeferralDays: { label: 'Feature update deferral (days)', min: 0, max: 365 },
    deadlineForQualityUpdatesDays: { label: 'Quality update deadline (days)', min: 1, max: 30 },
    gracePeriodDays: { label: 'Grace period (days)', min: 0, max: 7 },
  } as const;

  const editedFields = (): Partial<typeof editForm> => {
    if (!editingRing) return {};
    return Object.fromEntries(
      (Object.keys(editForm) as Array<keyof typeof editForm>)
        .filter((key) => editForm[key] !== editingRing[key])
        .map((key) => [key, editForm[key]])
    );
  };

  const editFormError = (): string | null => {
    for (const key of Object.keys(RING_FIELD_LIMITS) as Array<keyof typeof RING_FIELD_LIMITS>) {
      const { label, min, max } = RING_FIELD_LIMITS[key];
      const value = editForm[key];
      if (!Number.isInteger(value) || value < min || value > max) return `${label} must be a whole number from ${min} to ${max}.`;
    }
    return null;
  };

  const submitEditRing = (e: React.FormEvent) => {
    e.preventDefault();
    const ring = editingRing;
    const changes = editedFields();
    if (!ring || editFormError() || Object.keys(changes).length === 0) return;
    const live = Boolean(dataSource && dataSource !== 'mock-demo');
    const summary = Object.entries(changes)
      .map(([key, value]) => `${RING_FIELD_LIMITS[key as keyof typeof RING_FIELD_LIMITS].label}: ${ring[key as keyof typeof editForm]} → ${value}`)
      .join('; ');
    setEditingRing(null);
    setActionError(null);
    setPendingAction({
      title: live ? 'Submit Ring Change Request' : 'Edit Update Ring',
      description: live
        ? `Create a Change Request for "${ring.name}". It is applied to Microsoft Graph only after an independent administrator approves it. ${summary}.`
        : `Apply these settings to "${ring.name}" in the sandbox. ${summary}.`,
      impactSummary: `Affects ${ring.assignedDevices} {ring.assignedDevices === 1 ? 'device' : 'devices'} in ${ring.deploymentGroup} (${ring.assignedGroupId}) via ${ring.apiPlane}.`,
      confirmLabel: live ? 'Submit Change Request' : 'Save Changes',
      run: async () => {
        if (live) {
          await apiClient.createChangeRequest({
            title: `Update ${ring.name}`,
            changeType: 'Modify Update Ring',
            targetPolicyId: ring.id,
            targetPolicyName: ring.name,
            // The server resolves the real group from the ring id; this is only a schema default.
            deploymentGroup: ring.deploymentGroup === 'Unassigned' ? 'Production' : ring.deploymentGroup,
            payload: changes,
          });
        } else {
          await apiClient.updateRing(ring.id, { ...changes, confirmed: true });
        }
      },
    });
  };

  const requestResolveConflict = (ring: UpdateRingPolicy) => {
    setActionError(null);
    setPendingAction({
      title: 'Resolve Intune / Graph Policy Overlap',
      description: `Set Feature Update Deferral to 0 days on "${ring.name}" so Microsoft Graph WUfB Deployment Service Feature Policies control OS upgrades cleanly without conflict.`,
      impactSummary: `Modifies featureUpdateDeferralDays (${ring.featureUpdateDeferralDays}d -> 0d) on ${ring.name}.`,
      confirmLabel: 'Set Deferral to 0 Days',
      run: async () => {
        await apiClient.updateRing(ring.id, { featureUpdateDeferralDays: 0, confirmed: true });
      },
    });
  };

  const handleCreateRingSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!ringForm.name.trim()) return;
    setActionError(null);
    setPendingAction({
      title: 'Create Windows Update Ring',
      description: `Deploy new update ring "${ringForm.name}" targeting ${ringForm.deploymentGroup}.`,
      impactSummary: `Quality deferral ${ringForm.qualityUpdateDeferralDays}d, Feature deferral ${ringForm.featureUpdateDeferralDays}d, Deadline ${ringForm.deadlineForQualityUpdatesDays}d, Grace ${ringForm.gracePeriodDays}d.`,
      confirmLabel: 'Create Update Ring',
      run: async () => {
        await apiClient.createRing({ ...ringForm, confirmed: true });
        setShowCreateRing(false);
        setRingForm((prev) => ({ ...prev, name: '', description: '' }));
      },
    });
  };

  const handleCreateFeatureSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!featureForm.name.trim()) return;
    setActionError(null);
    setPendingAction({
      title: 'Create Feature Update Policy',
      description: `Target ${featureForm.targetVersion} for ${featureForm.deploymentGroup} via WUfB Deployment Service.`,
      impactSummary: `Rollout mode: ${featureForm.rolloutMode}, Offer Start: ${featureForm.offerStartDate}.`,
      confirmLabel: 'Deploy Feature Policy',
      run: async () => {
        await apiClient.createFeaturePolicy({ ...featureForm, confirmed: true });
        setShowCreateFeature(false);
        setFeatureForm((prev) => ({ ...prev, name: '', description: '' }));
      },
    });
  };

  const handleCreateQualitySubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!qualityForm.name.trim()) return;
    setActionError(null);
    setPendingAction({
      title: 'Create Quality Security Update Policy',
      description: `Deploy ${qualityForm.releaseId} (${qualityForm.kbArticle}) to ${qualityForm.deploymentGroup}.`,
      impactSummary: `Expedited: ${qualityForm.expediteEnabled ? 'Yes (WUfB DS)' : 'No (Standard Ring)'}, Forced reboot after ${qualityForm.daysUntilForcedReboot} days.`,
      confirmLabel: 'Create Quality Policy',
      run: async () => {
        await apiClient.createQualityPolicy({ ...qualityForm, confirmed: true });
        setShowCreateQuality(false);
        setQualityForm((prev) => ({ ...prev, name: '', description: '' }));
      },
    });
  };

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-slate-900 dark:text-slate-100">
            Update Policies &amp; Rings
          </h1>
          <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
            Govern Windows Update Rings, Feature targets, Quality security patches, Driver gates, deadlines, and restart behavior.
          </p>
        </div>

        {/* Sub-tab Segmented Control */}
        <div className="inline-flex items-center p-1 rounded bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 overflow-x-auto">
          {(
            [
              { id: 'rings', label: 'Update Rings', icon: Layers },
              { id: 'feature', label: 'Feature Updates', icon: Sliders },
              { id: 'quality', label: 'Quality Updates', icon: Shield },
              { id: 'drivers', label: 'Driver Updates', icon: Cpu },
              { id: 'governance', label: 'Change Approvals', icon: ClipboardCheck },
            ] as const
          ).map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
                  active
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

      {/* Feedback Notification */}
      {feedback && (
        <div
          className={`p-3 rounded border text-xs flex items-center justify-between ${
            feedback.type === 'success'
              ? 'bg-emerald-50 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-800 text-emerald-900 dark:text-emerald-200'
              : 'bg-red-50 dark:bg-red-950/30 border-red-200 dark:border-red-800 text-red-900 dark:text-red-200'
          }`}
        >
          <span>{feedback.text}</span>
          <button type="button" onClick={() => setFeedback(null)} className="font-medium underline ml-4">
            Dismiss
          </button>
        </div>
      )}

      {/* Microsoft API Plane Overlap Guardrail */}
      {data && data.conflicts.length > 0 && (
        <div className="p-4 rounded bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 space-y-2.5">
          <div className="flex items-center gap-2 text-xs font-semibold text-amber-950 dark:text-amber-200">
            <AlertTriangle className="w-4 h-4 text-amber-700 dark:text-amber-400 shrink-0" />
            <span>API Governance Guardrail: Intune Update Ring vs. WUfB Deployment Service Overlap</span>
          </div>
          {data.conflicts.map((conflict) => {
            const matchingRing = data.updateRings.find((r) => `conflict-${r.id}` === conflict.id);
            return (
              <div
                key={conflict.id}
                className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-2 border-t border-amber-200/70 dark:border-amber-800/60 text-xs"
              >
                <div className="space-y-0.5 text-amber-900 dark:text-amber-200/90">
                  <div className="font-medium">
                    Group <span className="font-mono">{conflict.groupName}</span> ({conflict.conflictingPolicies.join(' + ')})
                  </div>
                  <p>{conflict.recommendation}</p>
                </div>
                {matchingRing && canWrite && (
                  <button
                    type="button"
                    onClick={() => requestResolveConflict(matchingRing)}
                    className="px-3 py-1.5 text-xs font-medium text-amber-950 dark:text-amber-100 bg-white dark:bg-slate-900 border border-amber-300 dark:border-amber-700 rounded hover:bg-amber-100 dark:hover:bg-amber-900/40 whitespace-nowrap shrink-0"
                  >
                    Fix Deferral (Set 0d)
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      {loading && !data ? (
        <div className="h-64 rounded border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 animate-pulse" />
      ) : data ? (
        <>
          {/* TAB 1: UPDATE RINGS */}
          {activeTab === 'rings' && (
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <div className="text-xs text-slate-600 dark:text-slate-400">
                  {data.updateRings.length} configured Windows Update Rings &middot; Managed via Intune WUfB Ring API
                </div>
                {canWrite && (
                  <button
                    type="button"
                    onClick={() => setShowCreateRing((v) => !v)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-sky-700 hover:bg-sky-800 rounded transition-colors whitespace-nowrap"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    New Update Ring
                  </button>
                )}
              </div>

              {showCreateRing && (
                <form
                  onSubmit={handleCreateRingSubmit}
                  className="p-5 rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-4 text-xs"
                >
                  <div className="font-semibold text-sm text-slate-900 dark:text-slate-100">
                    Create Windows Update Ring Policy
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                    <div>
                      <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Ring Name *</label>
                      <input
                        required
                        type="text"
                        value={ringForm.name}
                        onChange={(e) => setRingForm({ ...ringForm, name: e.target.value })}
                        placeholder="e.g., Executive VIP Ring"
                        className="w-full px-3 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                      />
                    </div>
                    <div>
                      <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Deployment Group</label>
                      <select
                        value={ringForm.deploymentGroup}
                        onChange={(e) => setRingForm({ ...ringForm, deploymentGroup: e.target.value as DeploymentGroupType })}
                        className="w-full px-3 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                      >
                        <option value="Pilot">Pilot</option>
                        <option value="Production">Production</option>
                        <option value="Critical Systems">Critical Systems</option>
                      </select>
                    </div>
                    <div>
                      <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Restart Policy</label>
                      <select
                        value={ringForm.autoRestartBehavior}
                        onChange={(e) => setRingForm({ ...ringForm, autoRestartBehavior: e.target.value })}
                        className="w-full px-3 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                      >
                        <option value="Auto install and restart at maintenance time">Auto install &amp; restart at maintenance time</option>
                        <option value="Auto install and restart without end-user control">Auto install &amp; restart (enforced)</option>
                        <option value="Notify download">Notify download only</option>
                      </select>
                    </div>
                    <div>
                      <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Quality Deferral (days)</label>
                      <input
                        type="number"
                        min={0}
                        max={30}
                        value={ringForm.qualityUpdateDeferralDays}
                        onChange={(e) => setRingForm({ ...ringForm, qualityUpdateDeferralDays: Number(e.target.value) })}
                        className="w-full px-3 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-mono"
                      />
                    </div>
                    <div>
                      <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Feature Deferral (0 recommended with Feature Policy)</label>
                      <input
                        type="number"
                        min={0}
                        max={365}
                        value={ringForm.featureUpdateDeferralDays}
                        onChange={(e) => setRingForm({ ...ringForm, featureUpdateDeferralDays: Number(e.target.value) })}
                        className="w-full px-3 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-mono"
                      />
                    </div>
                    <div>
                      <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Quality Deadline / Grace (days)</label>
                      <div className="grid grid-cols-2 gap-2">
                        <input
                          type="number"
                          min={1}
                          max={30}
                          value={ringForm.deadlineForQualityUpdatesDays}
                          onChange={(e) => setRingForm({ ...ringForm, deadlineForQualityUpdatesDays: Number(e.target.value) })}
                          aria-label="Quality deadline days"
                          className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-mono"
                        />
                        <input
                          type="number"
                          min={0}
                          max={7}
                          value={ringForm.gracePeriodDays}
                          onChange={(e) => setRingForm({ ...ringForm, gracePeriodDays: Number(e.target.value) })}
                          aria-label="Grace period days"
                          className="w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-mono"
                        />
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setShowCreateRing(false)}
                      className="px-3 py-1.5 border border-slate-300 dark:border-slate-700 rounded text-slate-700 dark:text-slate-300"
                    >
                      Cancel
                    </button>
                    <button type="submit" className="px-4 py-1.5 bg-sky-700 hover:bg-sky-800 text-white font-medium rounded">
                      Review &amp; Confirm
                    </button>
                  </div>
                </form>
              )}

              <div className="rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 text-slate-600 dark:text-slate-400 font-medium">
                      <th className="py-2.5 px-4">Ring Policy &amp; Group</th>
                      <th className="py-2.5 px-4 whitespace-nowrap">Deferrals (Q / F)</th>
                      <th className="py-2.5 px-4 whitespace-nowrap">Deadlines &amp; Grace</th>
                      <th className="py-2.5 px-4">Restart Policy &amp; Active Hours</th>
                      <th className="py-2.5 px-4 whitespace-nowrap text-right">Devices / Compliance</th>
                      <th className="py-2.5 px-4 whitespace-nowrap">Status</th>
                      <th className="py-2.5 px-4 text-right whitespace-nowrap">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                    {data.updateRings.map((ring) => (
                      <tr key={ring.id} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                        <td className="py-3 px-4">
                          <div className="font-medium text-slate-900 dark:text-slate-100">{ring.name}</div>
                          <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                            {ring.deploymentGroup} &middot; <span className="font-mono">{ring.assignedGroupId}</span>
                          </div>
                        </td>
                        <td className="py-3 px-4 font-mono tabular-nums whitespace-nowrap text-slate-800 dark:text-slate-200">
                          {ring.qualityUpdateDeferralDays}d / {ring.featureUpdateDeferralDays}d
                        </td>
                        <td className="py-3 px-4 font-mono tabular-nums whitespace-nowrap text-slate-800 dark:text-slate-200">
                          Q:{ring.deadlineForQualityUpdatesDays}d &middot; F:{ring.deadlineForFeatureUpdatesDays}d &middot; Grace:{ring.gracePeriodDays}d
                        </td>
                        <td className="py-3 px-4 text-slate-700 dark:text-slate-300">
                          <div>{ring.autoRestartBehavior}</div>
                          <div className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
                            Active hours {ring.activeHoursStart}–{ring.activeHoursEnd}
                          </div>
                        </td>
                        <td className="py-3 px-4 text-right font-mono tabular-nums whitespace-nowrap">
                          <div className="font-medium text-slate-900 dark:text-slate-100">{ring.assignedDevices} {ring.assignedDevices === 1 ? 'device' : 'devices'}</div>
                          <div className="text-[11px] text-slate-500 dark:text-slate-400">{ring.complianceRate}% compliant</div>
                        </td>
                        <td className="py-3 px-4 whitespace-nowrap">
                          <UpdateStatusText value={ring.status} />
                        </td>
                        <td className="py-3 px-4 text-right whitespace-nowrap">
                          {canWrite ? (
                            <div className="inline-flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() => openEditRing(ring)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 border border-slate-300 dark:border-slate-700 rounded hover:bg-slate-100 dark:hover:bg-slate-800"
                            >
                              <Pencil className="w-3 h-3" /> Edit
                            </button>
                            <button
                              type="button"
                              onClick={() => requestToggleRingStatus(ring)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 border border-slate-300 dark:border-slate-700 rounded hover:bg-slate-100 dark:hover:bg-slate-800"
                            >
                              {ring.status === 'Active' ? (
                                <>
                                  <Pause className="w-3 h-3" /> Pause
                                </>
                              ) : (
                                <>
                                  <Play className="w-3 h-3" /> Resume
                                </>
                              )}
                            </button>
                            </div>
                          ) : (
                            <span className="text-slate-400">Read-only</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* TAB 2: FEATURE UPDATE POLICIES */}
          {activeTab === 'feature' && (
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <div className="text-xs text-slate-600 dark:text-slate-400">
                  Control target Windows 10/11 feature versions via Windows Update for Business Deployment Service
                </div>
                {canWrite && (
                  <button
                    type="button"
                    onClick={() => setShowCreateFeature((v) => !v)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-sky-700 hover:bg-sky-800 rounded whitespace-nowrap"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    New Feature Policy
                  </button>
                )}
              </div>

              {showCreateFeature && (
                <form
                  onSubmit={handleCreateFeatureSubmit}
                  className="p-5 rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-4 text-xs"
                >
                  <div className="font-semibold text-sm text-slate-900 dark:text-slate-100">Create Feature Update Policy</div>
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                    <div>
                      <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Policy Name *</label>
                      <input
                        required
                        type="text"
                        value={featureForm.name}
                        onChange={(e) => setFeatureForm({ ...featureForm, name: e.target.value })}
                        placeholder="e.g., Finance 24H2 Wave 2"
                        className="w-full px-3 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                      />
                    </div>
                    <div>
                      <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Target Windows Version</label>
                      <select
                        value={featureForm.targetVersion}
                        onChange={(e) => setFeatureForm({ ...featureForm, targetVersion: e.target.value })}
                        className="w-full px-3 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                      >
                        <option value="Windows 11, version 24H2">Windows 11, version 24H2</option>
                        <option value="Windows 11, version 23H2">Windows 11, version 23H2</option>
                        <option value="Windows 10, version 22H2">Windows 10, version 22H2</option>
                      </select>
                    </div>
                    <div>
                      <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Deployment Group</label>
                      <select
                        value={featureForm.deploymentGroup}
                        onChange={(e) => setFeatureForm({ ...featureForm, deploymentGroup: e.target.value as DeploymentGroupType })}
                        className="w-full px-3 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                      >
                        <option value="Pilot">Pilot</option>
                        <option value="Production">Production</option>
                        <option value="Critical Systems">Critical Systems</option>
                      </select>
                    </div>
                    <div>
                      <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Rollout Option</label>
                      <select
                        value={featureForm.rolloutMode}
                        onChange={(e) => setFeatureForm({ ...featureForm, rolloutMode: e.target.value })}
                        className="w-full px-3 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                      >
                        <option value="Gradual Rollout">Gradual Rollout</option>
                        <option value="Immediate">Immediate</option>
                        <option value="Scheduled Offer">Scheduled Offer</option>
                      </select>
                    </div>
                    <div>
                      <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Offer Start Date</label>
                      <input
                        type="date"
                        value={featureForm.offerStartDate}
                        onChange={(e) => setFeatureForm({ ...featureForm, offerStartDate: e.target.value })}
                        className="w-full px-3 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-mono"
                      />
                    </div>
                  </div>
                  <div className="flex justify-end gap-2">
                    <button type="button" onClick={() => setShowCreateFeature(false)} className="px-3 py-1.5 border border-slate-300 dark:border-slate-700 rounded">
                      Cancel
                    </button>
                    <button type="submit" className="px-4 py-1.5 bg-sky-700 hover:bg-sky-800 text-white font-medium rounded">
                      Review &amp; Confirm
                    </button>
                  </div>
                </form>
              )}

              <div className="rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 text-slate-600 dark:text-slate-400 font-medium">
                      <th className="py-2.5 px-4">Feature Update Policy</th>
                      <th className="py-2.5 px-4 whitespace-nowrap">Target Version</th>
                      <th className="py-2.5 px-4 whitespace-nowrap">Rollout Schedule</th>
                      <th className="py-2.5 px-4 whitespace-nowrap">Target Group</th>
                      <th className="py-2.5 px-4 text-right whitespace-nowrap">Progress (OK / Active / Err)</th>
                      <th className="py-2.5 px-4 whitespace-nowrap">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                    {data.featurePolicies.map((fp) => (
                      <tr key={fp.id} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                        <td className="py-3 px-4">
                          <div className="font-medium text-slate-900 dark:text-slate-100">{fp.name}</div>
                          <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">{fp.apiPlane}</div>
                        </td>
                        <td className="py-3 px-4 font-medium text-slate-800 dark:text-slate-200 whitespace-nowrap">
                          {fp.targetVersion}
                        </td>
                        <td className="py-3 px-4 text-slate-700 dark:text-slate-300 whitespace-nowrap">
                          <div>{fp.rolloutMode}</div>
                          <div className="text-[11px] font-mono text-slate-500">Start {fp.offerStartDate}</div>
                        </td>
                        <td className="py-3 px-4 whitespace-nowrap text-slate-700 dark:text-slate-300">{fp.deploymentGroup}</td>
                        <td className="py-3 px-4 text-right font-mono tabular-nums whitespace-nowrap">
                          <span className="text-emerald-700 dark:text-emerald-400">{fp.succeededCount}</span>
                          {' / '}
                          <span className="text-sky-700 dark:text-sky-400">{fp.inProgressCount}</span>
                          {' / '}
                          <span className="text-red-700 dark:text-red-400">{fp.failedCount}</span>
                        </td>
                        <td className="py-3 px-4 whitespace-nowrap">
                          <UpdateStatusText value={fp.status} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* TAB 3: QUALITY UPDATE POLICIES */}
          {activeTab === 'quality' && (
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <div className="text-xs text-slate-600 dark:text-slate-400">
                  Manage Patch Tuesday security rollouts and expedited zero-day vulnerability remediation
                </div>
                {canWrite && (
                  <button
                    type="button"
                    onClick={() => setShowCreateQuality((v) => !v)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-sky-700 hover:bg-sky-800 rounded whitespace-nowrap"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    New Quality Policy
                  </button>
                )}
              </div>

              {showCreateQuality && (
                <form
                  onSubmit={handleCreateQualitySubmit}
                  className="p-5 rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-4 text-xs"
                >
                  <div className="font-semibold text-sm text-slate-900 dark:text-slate-100">Create Quality Security Update Policy</div>
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                    <div>
                      <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Policy Name *</label>
                      <input
                        required
                        type="text"
                        value={qualityForm.name}
                        onChange={(e) => setQualityForm({ ...qualityForm, name: e.target.value })}
                        placeholder="e.g., Emergency Out-of-Band CVE Patch"
                        className="w-full px-3 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                      />
                    </div>
                    <div>
                      <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Release / KB Article</label>
                      <input
                        type="text"
                        value={qualityForm.kbArticle}
                        onChange={(e) => setQualityForm({ ...qualityForm, kbArticle: e.target.value })}
                        className="w-full px-3 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-mono"
                      />
                    </div>
                    <div>
                      <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Deployment Group</label>
                      <select
                        value={qualityForm.deploymentGroup}
                        onChange={(e) => setQualityForm({ ...qualityForm, deploymentGroup: e.target.value as DeploymentGroupType })}
                        className="w-full px-3 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                      >
                        <option value="Pilot">Pilot</option>
                        <option value="Production">Production</option>
                        <option value="Critical Systems">Critical Systems</option>
                      </select>
                    </div>
                    <div>
                      <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">Forced Reboot Deadline (days)</label>
                      <input
                        type="number"
                        min={0}
                        max={14}
                        value={qualityForm.daysUntilForcedReboot}
                        onChange={(e) => setQualityForm({ ...qualityForm, daysUntilForcedReboot: Number(e.target.value) })}
                        className="w-full px-3 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-mono"
                      />
                    </div>
                    <label className="flex items-center gap-2 pt-5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={qualityForm.expediteEnabled}
                        onChange={(e) => setQualityForm({ ...qualityForm, expediteEnabled: e.target.checked })}
                        className="rounded border-slate-300 dark:border-slate-700 text-sky-600"
                      />
                      <span className="text-slate-700 dark:text-slate-300">Expedite installation (bypass deferral days)</span>
                    </label>
                  </div>
                  <div className="flex justify-end gap-2">
                    <button type="button" onClick={() => setShowCreateQuality(false)} className="px-3 py-1.5 border border-slate-300 dark:border-slate-700 rounded">
                      Cancel
                    </button>
                    <button type="submit" className="px-4 py-1.5 bg-sky-700 hover:bg-sky-800 text-white font-medium rounded">
                      Review &amp; Confirm
                    </button>
                  </div>
                </form>
              )}

              <div className="rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 text-slate-600 dark:text-slate-400 font-medium">
                      <th className="py-2.5 px-4">Quality Update Policy</th>
                      <th className="py-2.5 px-4 whitespace-nowrap">Release &amp; KB</th>
                      <th className="py-2.5 px-4 whitespace-nowrap">Expedite Mode</th>
                      <th className="py-2.5 px-4 whitespace-nowrap">Reboot Deadline</th>
                      <th className="py-2.5 px-4 text-right whitespace-nowrap">Installed / Pending / Failed</th>
                      <th className="py-2.5 px-4 whitespace-nowrap">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                    {data.qualityPolicies.map((qp) => (
                      <tr key={qp.id} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                        <td className="py-3 px-4">
                          <div className="font-medium text-slate-900 dark:text-slate-100">{qp.name}</div>
                          <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                            {qp.deploymentGroup} &middot; {qp.apiPlane}
                          </div>
                        </td>
                        <td className="py-3 px-4 font-mono text-slate-800 dark:text-slate-200 whitespace-nowrap">
                          <div>{qp.releaseId}</div>
                          <div className="text-[11px] text-slate-500">{qp.kbArticle}</div>
                        </td>
                        <td className="py-3 px-4 whitespace-nowrap">
                          <span className={qp.expediteEnabled ? 'font-semibold text-amber-700 dark:text-amber-400' : 'text-slate-600 dark:text-slate-400'}>
                            {qp.expediteEnabled ? 'Expedited (Zero-Day)' : 'Standard Cadence'}
                          </span>
                        </td>
                        <td className="py-3 px-4 font-mono tabular-nums whitespace-nowrap text-slate-800 dark:text-slate-200">
                          {qp.daysUntilForcedReboot} days
                        </td>
                        <td className="py-3 px-4 text-right font-mono tabular-nums whitespace-nowrap">
                          <span className="text-emerald-700 dark:text-emerald-400">{qp.installedCount}</span>
                          {' / '}
                          <span className="text-amber-700 dark:text-amber-400">{qp.pendingCount}</span>
                          {' / '}
                          <span className="text-red-700 dark:text-red-400">{qp.failedCount}</span>
                        </td>
                        <td className="py-3 px-4 whitespace-nowrap">
                          <UpdateStatusText value={qp.status} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* TAB 4: DRIVER UPDATE POLICIES */}
          {activeTab === 'drivers' && (
            <div className="space-y-3">
              {dataSource && dataSource !== 'mock-demo' && (
                <div className="p-3 rounded border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 text-xs text-amber-900 dark:text-amber-200">
                  Driver Update policies are currently synchronized in <strong>read-only mode</strong> from Microsoft Graph WUfB Deployment Service. Driver catalog approvals remain disabled until full catalog approval integration is enabled.
                </div>
              )}
              <div className="rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 text-slate-600 dark:text-slate-400 font-medium">
                      <th className="py-2.5 px-4">Driver Update Profile</th>
                      <th className="py-2.5 px-4 whitespace-nowrap">Deployment Group</th>
                      <th className="py-2.5 px-4 whitespace-nowrap">Approval Method</th>
                      <th className="py-2.5 px-4 whitespace-nowrap">Deferral</th>
                      <th className="py-2.5 px-4 text-right whitespace-nowrap">Approved / Pending Review</th>
                      <th className="py-2.5 px-4 text-right whitespace-nowrap">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                    {data.driverPolicies.map((dp) => {
                      const driverWriteAllowed = canWrite && (!dataSource || dataSource === 'mock-demo');
                      return (
                        <tr key={dp.id} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                          <td className="py-3 px-4">
                            <div className="font-medium text-slate-900 dark:text-slate-100">{dp.name}</div>
                            <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">{dp.description}</div>
                          </td>
                          <td className="py-3 px-4 whitespace-nowrap text-slate-700 dark:text-slate-300">{dp.deploymentGroup}</td>
                          <td className="py-3 px-4 whitespace-nowrap text-slate-800 dark:text-slate-200">{dp.approvalMethod}</td>
                          <td className="py-3 px-4 font-mono tabular-nums whitespace-nowrap text-slate-700 dark:text-slate-300">
                            {dp.deferralDays} days
                          </td>
                          <td className="py-3 px-4 text-right font-mono tabular-nums whitespace-nowrap">
                            <span className="text-emerald-700 dark:text-emerald-400">{dp.approvedDriversCount}</span>
                            {' / '}
                            <span className={dp.pendingReviewCount > 0 ? 'font-semibold text-amber-700 dark:text-amber-400' : 'text-slate-500'}>
                              {dp.pendingReviewCount} pending
                            </span>
                          </td>
                          <td className="py-3 px-4 text-right whitespace-nowrap">
                            {driverWriteAllowed && dp.pendingReviewCount > 0 ? (
                              <button
                                type="button"
                                onClick={() => {
                                  setActionError(null);
                                  setPendingAction({
                                    title: 'Approve Pending Firmware & Drivers',
                                    description: `Approve ${dp.pendingReviewCount} queued recommended driver updates under "${dp.name}".`,
                                    impactSummary: `Targets ${dp.deploymentGroup} endpoints with ${dp.deferralDays}-day rollout deferral.`,
                                    confirmLabel: 'Approve Drivers',
                                    run: async () => {
                                      await apiClient.updateDriverPolicy(dp.id, { approvePendingDrivers: true, confirmed: true });
                                    },
                                  });
                                }}
                                className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-white bg-sky-700 hover:bg-sky-800 rounded"
                              >
                                <Check className="w-3 h-3" /> Approve Queue
                              </button>
                            ) : (
                              <span className="text-slate-400">
                                {dataSource && dataSource !== 'mock-demo'
                                  ? 'Disabled (Live Read-Only)'
                                  : dp.pendingReviewCount === 0
                                    ? 'Queue clear'
                                    : 'Read-only'}
                              </span>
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

          {/* TAB 5: CHANGE REQUESTS & APPROVAL GOVERNANCE */}
          {activeTab === 'governance' && (
            <div className="space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div className="text-xs text-slate-600 dark:text-slate-400">
                  Policy Change Lifecycle: Create Request &rarr; Impact Analysis &rarr; Independent Approval &rarr; Idempotent Deployment &rarr; Versioned Rollback
                </div>
                {canWrite && (
                  <button
                    type="button"
                    onClick={() => {
                      setActionError(null);
                      setPendingAction({
                        title: 'Submit Policy Change Request (Production Ring)',
                        description:
                          'Create a governed Change Request to set Production Ring Quality Deferral to 3 days and Feature Deferral to 0 days.',
                        impactSummary:
                          'Affects 16 Production endpoints via Intune WUfB Ring API. Requires independent Global Update Administrator approval before deployment.',
                        confirmLabel: 'Submit Change Request',
                        run: async () => {
                          await apiClient.createChangeRequest({
                            title: 'Tighten Production Quality Deferral to 3 Days',
                            changeType: 'Modify Update Ring',
                            targetPolicyId: 'ring-prod',
                            targetPolicyName: 'Production Ring — General Fleet',
                            deploymentGroup: 'Production',
                            payload: { qualityUpdateDeferralDays: 3, featureUpdateDeferralDays: 0 },
                          });
                        },
                      });
                    }}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-sky-700 hover:bg-sky-800 rounded whitespace-nowrap"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    New Change Request
                  </button>
                )}
              </div>

              <div className="rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 divide-y divide-slate-100 dark:divide-slate-800">
                {data.changeRequests.map((cr: PolicyChangeRequest) => (
                  <div key={cr.id} className="p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-4 text-xs">
                    <div className="space-y-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono font-semibold text-slate-900 dark:text-slate-100">{cr.id}</span>
                        <span className="text-slate-400">&middot;</span>
                        <span className="font-medium text-sky-700 dark:text-sky-400">{cr.status}</span>
                        <span className="text-slate-400">&middot;</span>
                        <span className="text-slate-600 dark:text-slate-400">{cr.changeType}</span>
                        <span className="text-slate-400">&middot;</span>
                        <span className="font-mono tabular-nums text-slate-500 dark:text-slate-400">
                          Impact: {cr.impact.affectedDevicesCount} {cr.impact.affectedDevicesCount === 1 ? 'device' : 'devices'} ({cr.impact.targetGroup})
                        </span>
                      </div>
                      <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">{cr.title}</div>
                      <div className="text-slate-600 dark:text-slate-400">
                        Target: {cr.targetPolicyName} &middot; Requested by {cr.requestedByName} ({cr.requestedByEmail})
                      </div>
                      {cr.rollbackNotes && (
                        <div className="text-amber-700 dark:text-amber-400 pt-1">{cr.rollbackNotes}</div>
                      )}
                      {cr.lastDeploymentError && (
                        <div className="text-red-700 dark:text-red-400 pt-1">{cr.lastDeploymentError}</div>
                      )}
                      {cr.recoveryNotes && (
                        <div className="text-sky-700 dark:text-sky-400 pt-1">{cr.recoveryNotes}</div>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      {cr.status === 'Pending Approval' &&
                        userRole === 'Global Update Administrator' &&
                        (currentUserEmail && cr.requestedByEmail.toLowerCase() === currentUserEmail.toLowerCase() ? (
                          <div className="flex flex-wrap items-center gap-2">
                            <span
                              className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-slate-500 dark:text-slate-400 border border-slate-200 dark:border-slate-700 rounded whitespace-nowrap"
                              title="Separation of Duties requires a different Global Update Administrator to approve this change request."
                            >
                              Awaiting Peer Admin Approval
                            </span>
                            <button
                              type="button"
                              onClick={() => {
                                setBreakGlassError(null);
                                setBreakGlassForm({ incidentTicket: '', justification: '', breakGlassPassphrase: '' });
                                setBreakGlassTarget(cr);
                              }}
                              className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-amber-800 dark:text-amber-200 border border-amber-300 dark:border-amber-700 rounded hover:bg-amber-50 dark:hover:bg-amber-900/30 whitespace-nowrap"
                            >
                              <AlertTriangle className="w-3.5 h-3.5" /> Break-Glass Emergency
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => {
                              setActionError(null);
                              setPendingAction({
                                title: 'Approve Policy Change Request',
                                description: `Approve "${cr.title}" (${cr.id}) for deployment to ${cr.impact.affectedDevicesCount} endpoints?`,
                                impactSummary: `API Plane: ${cr.impact.apiPlane}. Dual-control audit record will be stamped.`,
                                confirmLabel: 'Approve Request',
                                run: async () => {
                                  await apiClient.approveChangeRequest(
                                    cr.id,
                                    'Approved',
                                    'Approved via Change Governance board.'
                                  );
                                },
                              });
                            }}
                            className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-white bg-emerald-700 hover:bg-emerald-800 rounded whitespace-nowrap"
                          >
                            <Check className="w-3.5 h-3.5" /> Approve
                          </button>
                        ))}

                      {(cr.status === 'Approved' || cr.status === 'Deployment Failed') && canWrite && (
                        <button
                          type="button"
                          onClick={() => {
                            setActionError(null);
                            const idempotencyKey = `deploy-${cr.id}-${Date.now()}`;
                            setPendingAction({
                              title:
                                cr.status === 'Deployment Failed'
                                  ? 'Retry Policy Deployment'
                                  : 'Deploy Approved Change Request',
                              description: `Apply "${cr.title}" (${cr.id}) with Idempotency-Key protection?`,
                              impactSummary: `Updates ${cr.targetPolicyName} and snapshots immutable Policy Version history.`,
                              confirmLabel: cr.status === 'Deployment Failed' ? 'Retry Deploy' : 'Deploy Change',
                              run: async () => {
                                await apiClient.deployChangeRequest(cr.id, idempotencyKey);
                              },
                            });
                          }}
                          className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-white bg-sky-700 hover:bg-sky-800 rounded whitespace-nowrap"
                        >
                          <Play className="w-3.5 h-3.5" />{' '}
                          {cr.status === 'Deployment Failed' ? 'Retry Deploy' : 'Deploy'}
                        </button>
                      )}

                      {(cr.status === 'Deploying' ||
                        cr.status === 'Graph Applied' ||
                        cr.status === 'Rolling Back' ||
                        cr.status === 'Rollback Applied') &&
                        canWrite && (
                          <button
                            type="button"
                            onClick={() => {
                              setActionError(null);
                              setPendingAction({
                                title: 'Reconcile Deployment State',
                                description: `Verify live Microsoft Graph state for "${cr.title}" (${cr.id}) and synchronize local PostgreSQL state without repeating Graph writes.`,
                                impactSummary: `Checks checkpoint state (${cr.status}) safely and resolves any partial completion.`,
                                confirmLabel: 'Reconcile State',
                                run: async () => {
                                  await apiClient.reconcileChangeRequest(cr.id);
                                },
                              });
                            }}
                            className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-sky-800 dark:text-sky-200 border border-sky-300 dark:border-sky-700 rounded hover:bg-sky-50 dark:hover:bg-sky-900/30 whitespace-nowrap"
                          >
                            <RefreshCw className="w-3.5 h-3.5" /> Reconcile State
                          </button>
                        )}

                      {(cr.status === 'Deployed' || cr.status === 'Rollback Failed') &&
                        userRole === 'Global Update Administrator' && (
                          <button
                            type="button"
                            onClick={() => {
                              setActionError(null);
                              const idempotencyKey = `rollback-${cr.id}-${Date.now()}`;
                              setPendingAction({
                                title:
                                  cr.status === 'Rollback Failed'
                                    ? 'Retry Intune Policy Rollback'
                                    : 'Rollback Intune Policy Configuration',
                                description: `Revert ${cr.targetPolicyName} configuration back to pre-change snapshot? (Note: already-installed Windows OS patches are not uninstalled automatically.)`,
                                impactSummary: `Reverts Intune ring settings for ${cr.impact.targetGroup} and records new Policy Version.`,
                                confirmLabel:
                                  cr.status === 'Rollback Failed' ? 'Retry Rollback' : 'Rollback Configuration',
                                run: async () => {
                                  await apiClient.rollbackChangeRequest(cr.id, idempotencyKey);
                                },
                              });
                            }}
                            className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-amber-800 dark:text-amber-200 border border-amber-300 dark:border-amber-700 rounded hover:bg-amber-50 dark:hover:bg-amber-900/30 whitespace-nowrap"
                          >
                            <RotateCcw className="w-3.5 h-3.5" />{' '}
                            {cr.status === 'Rollback Failed' ? 'Retry Rollback' : 'Rollback Config'}
                          </button>
                        )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </>
      ) : null}

      <ConfirmActionModal
        open={Boolean(pendingAction)}
        title={pendingAction?.title ?? ''}
        description={pendingAction?.description ?? ''}
        impactSummary={pendingAction?.impactSummary ?? ''}
        confirmLabel={pendingAction?.confirmLabel}
        readOnlyDemoMode={readOnlyDemoMode}
        loading={actionLoading}
        error={actionError}
        onCancel={() => {
          setPendingAction(null);
          setActionError(null);
        }}
        onConfirm={executeConfirmedAction}
      />

      {editingRing && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="edit-ring-title"
        >
          <form
            onSubmit={submitEditRing}
            className="w-full max-w-lg rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-lg p-5 space-y-4 text-xs"
          >
            <div>
              <h2 id="edit-ring-title" className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Edit {editingRing.name}
              </h2>
              <p className="text-slate-600 dark:text-slate-400 mt-1">
                {dataSource && dataSource !== 'mock-demo'
                  ? 'Changes are submitted as a Change Request and need independent approval before they reach Microsoft Graph.'
                  : 'Sandbox mode: changes apply immediately and are written to the audit log.'}
              </p>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              {(Object.keys(RING_FIELD_LIMITS) as Array<keyof typeof RING_FIELD_LIMITS>).map((key) => (
                <label key={key} className="block">
                  <span className="block font-medium text-slate-700 dark:text-slate-300 mb-1">
                    {RING_FIELD_LIMITS[key].label}
                  </span>
                  <input
                    type="number"
                    min={RING_FIELD_LIMITS[key].min}
                    max={RING_FIELD_LIMITS[key].max}
                    value={editForm[key]}
                    onChange={(e) => setEditForm({ ...editForm, [key]: e.target.value === '' ? NaN : Number(e.target.value) })}
                    className="w-full px-3 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-mono"
                  />
                </label>
              ))}
            </div>
            {editFormError() && (
              <div role="alert" className="p-2.5 rounded bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 text-red-900 dark:text-red-200">
                {editFormError()}
              </div>
            )}
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setEditingRing(null)}
                className="px-3 py-1.5 border border-slate-300 dark:border-slate-700 rounded text-slate-700 dark:text-slate-300"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={Boolean(editFormError()) || Object.keys(editedFields()).length === 0}
                className="px-3 py-1.5 font-medium text-white bg-sky-700 hover:bg-sky-800 rounded disabled:opacity-50 disabled:cursor-not-allowed"
              >
                Review Changes
              </button>
            </div>
          </form>
        </div>
      )}

      {breakGlassTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="break-glass-title"
        >
          <form
            onSubmit={handleBreakGlassSubmit}
            className="w-full max-w-md rounded bg-white dark:bg-slate-900 border border-amber-300 dark:border-amber-800 shadow-lg p-5 space-y-4 text-xs"
          >
            <div className="flex items-start gap-2.5">
              <AlertTriangle className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
              <div>
                <h2 id="break-glass-title" className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Break-Glass Emergency Approval ({breakGlassTarget.id})
                </h2>
                <p className="text-slate-600 dark:text-slate-400 mt-1">
                  Single-admin emergency overrides bypass peer approval, record an immutable incident audit entry, and
                  dispatch a Critical security alert.
                </p>
              </div>
            </div>

            {breakGlassError && (
              <div className="p-2.5 rounded bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 text-red-900 dark:text-red-200">
                {breakGlassError}
              </div>
            )}

            <div className="space-y-3">
              <div>
                <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Incident Ticket ID *
                </label>
                <input
                  required
                  type="text"
                  value={breakGlassForm.incidentTicket}
                  onChange={(e) => setBreakGlassForm({ ...breakGlassForm, incidentTicket: e.target.value })}
                  placeholder="e.g., INC-2026-0912"
                  className="w-full px-3 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-mono"
                />
              </div>
              <div>
                <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Emergency Justification (min 15 chars) *
                </label>
                <textarea
                  required
                  minLength={15}
                  rows={3}
                  value={breakGlassForm.justification}
                  onChange={(e) => setBreakGlassForm({ ...breakGlassForm, justification: e.target.value })}
                  placeholder="Describe critical outage or zero-day remediation reason..."
                  className="w-full px-3 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                />
              </div>
              <div>
                <label className="block font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Break-Glass Passphrase (if configured on server)
                </label>
                <input
                  type="password"
                  value={breakGlassForm.breakGlassPassphrase}
                  onChange={(e) => setBreakGlassForm({ ...breakGlassForm, breakGlassPassphrase: e.target.value })}
                  placeholder="Optional unless BREAK_GLASS_PASSPHRASE is set"
                  className="w-full px-3 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100"
                />
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setBreakGlassTarget(null)}
                className="px-3 py-1.5 border border-slate-300 dark:border-slate-700 rounded text-slate-700 dark:text-slate-300"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={breakGlassBusy || readOnlyDemoMode}
                className="px-3.5 py-1.5 bg-amber-700 hover:bg-amber-800 text-white font-medium rounded disabled:opacity-50"
              >
                {breakGlassBusy ? 'Executing...' : 'Confirm Break-Glass Override'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
