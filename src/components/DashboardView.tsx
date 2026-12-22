import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Clock,
  Info,
  Monitor,
  RefreshCw,
  ShieldAlert,
} from 'lucide-react';
import React from 'react';
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import type { DashboardOverviewResponse } from '../services/apiClient';

interface DashboardViewProps {
  data: DashboardOverviewResponse | null;
  loading: boolean;
  darkMode: boolean;
  onRefresh: () => void;
  onNavigate: (tab: string, presetFilter?: { updateStatus?: string; complianceStatus?: string; deploymentGroup?: string }) => void;
}

export const DashboardView: React.FC<DashboardViewProps> = ({
  data,
  loading,
  darkMode,
  onRefresh,
  onNavigate,
}) => {
  if (loading && !data) {
    return (
      <div className="space-y-5">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          {[1, 2, 3, 4].map((i) => (
            <div key={i} className="h-28 rounded border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 animate-pulse" />
          ))}
        </div>
        <div className="h-64 rounded border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 animate-pulse" />
      </div>
    );
  }

  if (!data) return null;

  const { kpis, securityBreakdown, versionDistribution, featureCompliance, deploymentTrends, ringSummaries, policyConflicts, recentAlerts } = data;

  const gridColor = darkMode ? '#1E293B' : '#E2E8F0';
  const axisColor = darkMode ? '#94A3B8' : '#64748B';
  const tooltipStyle = {
    backgroundColor: darkMode ? '#0F172A' : '#FFFFFF',
    borderColor: darkMode ? '#334155' : '#CBD5E1',
    borderRadius: '4px',
    fontSize: '12px',
    color: darkMode ? '#F1F5F9' : '#0F172A',
  };

  // Active check-in devices for horizontal Intune security risk bar (excluding >90d like Intune Admin Center)
  const activeBarSegments = securityBreakdown.filter((s) => s.key !== 'Not checked in 90+ days');
  const activeTotal = activeBarSegments.reduce((acc, s) => acc + s.count, 0) || 1;

  const securityDonutData = [
    { name: 'Current', value: securityBreakdown.find((s) => s.key === 'Current')?.count ?? 0, color: '#16A34A' },
    { name: 'Exposed', value: securityBreakdown.find((s) => s.key === 'Exposed')?.count ?? 0, color: '#D97706' },
    { name: 'Critical', value: securityBreakdown.find((s) => s.key === 'Critical')?.count ?? 0, color: '#DC2626' },
    {
      name: 'Stale / Unknown',
      value:
        (securityBreakdown.find((s) => s.key === 'Unknown build')?.count ?? 0) +
        (securityBreakdown.find((s) => s.key === 'Not checked in 90+ days')?.count ?? 0),
      color: '#64748B',
    },
  ];

  const fleetRiskLevel =
    kpis.failedUpdates >= 4 ? 'Elevated risk' : kpis.failedUpdates > 0 ? 'Medium risk' : 'Low risk';

  return (
    <div className="space-y-6">
      {/* Page Title Row */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-slate-900 dark:text-slate-100">
            Windows Update Overview
          </h1>
          <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
            Fleet-wide security patch posture, OS version compliance, and deployment ring health across managed Windows endpoints.
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={onRefresh}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors whitespace-nowrap"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh Telemetry
          </button>
          <button
            type="button"
            onClick={() => onNavigate('reports')}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-white bg-sky-700 hover:bg-sky-800 rounded transition-colors whitespace-nowrap"
          >
            Export Compliance Report
          </button>
        </div>
      </div>

      {/* Primary KPI Strip (Single elevation, flat hairline borders) */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-5 gap-4">
        <button
          type="button"
          onClick={() => onNavigate('devices')}
          className="text-left p-4 rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 hover:border-sky-400 dark:hover:border-sky-700 transition-colors"
        >
          <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
            <span>Total Windows Devices</span>
            <Monitor className="w-4 h-4 text-slate-400" />
          </div>
          <div className="mt-2 text-2xl font-semibold text-slate-900 dark:text-slate-100 font-mono tabular-nums">
            {kpis.totalDevices}
          </div>
          <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            {kpis.win11EligibleCount} Win 10 eligible for Win 11
            {kpis.unassignedGroupDevices ? ` · ${kpis.unassignedGroupDevices} unassigned` : ''}
          </div>
        </button>

        <button
          type="button"
          onClick={() => onNavigate('devices', { updateStatus: 'Up to date' })}
          className="text-left p-4 rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 hover:border-emerald-400 dark:hover:border-emerald-700 transition-colors"
        >
          <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
            <span>Devices Up to Date</span>
            <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
          </div>
          <div className="mt-2 text-2xl font-semibold text-emerald-700 dark:text-emerald-400 font-mono tabular-nums">
            {kpis.upToDate}
          </div>
          <div className="mt-1 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
            {((kpis.upToDate / Math.max(1, kpis.totalDevices)) * 100).toFixed(1)}% of enrolled fleet
          </div>
        </button>

        <button
          type="button"
          onClick={() => onNavigate('devices', { updateStatus: 'Pending restart' })}
          className="text-left p-4 rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 hover:border-amber-400 dark:hover:border-amber-700 transition-colors"
        >
          <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
            <span>Pending Updates</span>
            <Clock className="w-4 h-4 text-amber-600 dark:text-amber-400" />
          </div>
          <div className="mt-2 text-2xl font-semibold text-amber-700 dark:text-amber-400 font-mono tabular-nums">
            {kpis.pendingUpdates}
          </div>
          <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            Downloading, installing, or awaiting reboot
          </div>
        </button>

        <button
          type="button"
          onClick={() => onNavigate('devices', { updateStatus: 'Failed' })}
          className="text-left p-4 rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 hover:border-red-400 dark:hover:border-red-700 transition-colors"
        >
          <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
            <span>Update Failures</span>
            <ShieldAlert className="w-4 h-4 text-red-600 dark:text-red-400" />
          </div>
          <div className="mt-2 text-2xl font-semibold text-red-700 dark:text-red-400 font-mono tabular-nums">
            {kpis.failedUpdates}
          </div>
          <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            +{kpis.staleDevices} stale (&gt;90d check-in)
          </div>
        </button>

        <button
          type="button"
          onClick={() => onNavigate('compliance')}
          className="text-left p-4 rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 hover:border-sky-400 dark:hover:border-sky-700 transition-colors"
        >
          <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
            <span>Update Compliance</span>
            <Info className="w-4 h-4 text-sky-600 dark:text-sky-400" />
          </div>
          <div className="mt-2 text-2xl font-semibold text-slate-900 dark:text-slate-100 font-mono tabular-nums">
            {kpis.compliancePercentage}%
          </div>
          <div className="mt-1 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
            Target SLA: {kpis.slaTargetPercent}% &middot; {kpis.compliantDevices}/{kpis.totalDevices}
          </div>
        </button>
      </div>

      {/* Policy Overlap Warning Banner if detected */}
      {policyConflicts.length > 0 && (
        <div className="p-4 rounded bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/80 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-3">
            <AlertTriangle className="w-4 h-4 text-amber-700 dark:text-amber-400 mt-0.5 shrink-0" />
            <div className="text-xs space-y-0.5">
              <div className="font-semibold text-amber-950 dark:text-amber-200">
                Microsoft Graph API Policy Overlap Guardrail ({policyConflicts.length} detected)
              </div>
              <p className="text-amber-900/90 dark:text-amber-300/90">
                {policyConflicts[0].recommendation}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('policies')}
            className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-amber-950 dark:text-amber-200 bg-white dark:bg-slate-900 border border-amber-300 dark:border-amber-700 rounded hover:bg-amber-100 dark:hover:bg-amber-900/40 transition-colors whitespace-nowrap shrink-0"
          >
            Resolve in Policies
            <ArrowRight className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Intune-Style Security Update Status + Update Compliance Donuts */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        {/* Left 5 cols: Intune Admin Center Security Update Status Card */}
        <section className="lg:col-span-5 p-5 rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Security Update Status — Windows Client
              </h2>
              <span className="text-xs font-medium text-amber-700 dark:text-amber-400 whitespace-nowrap">
                {fleetRiskLevel}
              </span>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
              {kpis.totalDevices} total managed devices &middot; Bar excludes devices not checked in 90+ days
            </p>

            {/* Stacked Horizontal Risk Bar (exact Intune reference pattern) */}
            <div
              className="mt-4 h-3.5 w-full rounded-sm overflow-hidden flex bg-slate-100 dark:bg-slate-800"
              role="img"
              aria-label="Security update risk distribution bar"
            >
              {activeBarSegments.map((seg) => {
          const barPct = Number(((seg.count / activeTotal) * 100).toFixed(1));
        {activeBarSegments.map((seg) => {
          const barPct = Number(((seg.count / activeTotal) * 100).toFixed(1));
          if (barPct <= 0) return null;
          return (
            <div
              key={seg.key}
                style={{ width: `${barPct}%`, backgroundColor: seg.color }}
              title={${seg.key}:   (%)}
            />
          );
        })}
              title={`${seg.key}: ${seg.count} ${seg.count === 1 ? 'device' : 'devices'} (${barPct}%)`}
                  />
                );
              })}
            </div>

            {/* Detailed Security Posture Rows */}
            <div className="mt-4 divide-y divide-slate-100 dark:divide-slate-800">
              {securityBreakdown.map((item) => (
                <div key={item.key} className="py-2 flex items-center justify-between text-xs">
                  <div className="flex items-center gap-2 text-slate-700 dark:text-slate-300">
                    <span
                      className="w-2.5 h-2.5 rounded-[2px] shrink-0"
                      style={{ backgroundColor: item.color }}
                      aria-hidden="true"
                    />
                    <span>{item.key}</span>
                  </div>
                  <div className="font-mono tabular-nums text-slate-900 dark:text-slate-100">
                  {Number(((item.count / activeTotal) * 100).toFixed(1))}%{' '}
                    <span className="text-slate-500 dark:text-slate-400">({item.count})</span>
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="mt-4 pt-3 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between">
            <span className="text-xs text-slate-500 dark:text-slate-400">
              Current = patched within 3 days of release
            </span>
            <button
              type="button"
              onClick={() => onNavigate('compliance')}
              className="text-xs font-medium text-sky-700 dark:text-sky-400 hover:underline whitespace-nowrap"
            >
              Inspect non-compliant &rarr;
            </button>
          </div>
        </section>

        {/* Right 7 cols: Update Compliance Dual Donuts (Intune Update Compliance reference) */}
        <section className="lg:col-span-7 p-5 rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Update Compliance Breakdown
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                Quality security patch coverage vs. target Windows feature version alignment
              </p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('devices')}
              className="text-xs font-medium text-sky-700 dark:text-sky-400 hover:underline whitespace-nowrap"
            >
              View inventory
            </button>
          </div>

          <div className="mt-4 grid grid-cols-1 md:grid-cols-2 gap-6">
            {/* Quality Security Donut */}
            <div className="flex items-center gap-4">
              <div className="w-36 h-36 shrink-0 relative">
                <ResponsiveContainer width="100%" height="100%">
                  <PieChart>
                    <Pie
                      data={securityDonutData}
                      dataKey="value"
                      nameKey="name"
                      cx="50%"
                      cy="50%"
                      innerRadius={42}
                      outerRadius={62}
                      paddingAngle={2}
                      stroke="none"
                    >
                      {securityDonutData.map((entry) => (
                        <Cell key={entry.name} fill={entry.color} />
                      ))}
                    </Pie>
                    <Tooltip contentStyle={tooltipStyle} />
                  </PieChart>
                </ResponsiveContainer>
                <div className="absolute inset-0 flex flex-col items-center justify-center pointer-events-none">
                  <span className="text-lg font-semibold font-mono tabular-nums text-slate-900 dark:text-slate-100">
                    {kpis.totalDevices}
                  </span>
                  <span className="text-[11px] text-slate-500 dark:text-slate-400">Quality</span>
                </div>
              </div>
              <div className="space-y-2 flex-1 min-w-0">
                <div className="text-xs font-medium text-slate-900 dark:text-slate-100">Security Quality Status</div>
                {securityDonutData.map((row) => (
                  <div key={row.name} className="flex items-center justify-between text-xs">
                    <span className="flex items-center gap-1.5 text-slate-600 dark:text-slate-400 truncate">
                      <span className="w-2 h-2 rounded-[2px] shrink-0" style={{ backgroundColor: row.color }} />
                      <span className="truncate">{row.name}</span>
                    </span>
                    <span className="font-mono tabular-nums font-medium text-slate-900 dark:text-slate-100">
                      {row.value}
                    </span>
                  </div>
                ))}
              </div>
            </div>

            {/* Feature Update Donut */}
            <div className="flex items-center gap-4">
              <div className="w-36 h-36 shrink-0 relative">
                <ResponsiveContainer width="100%" height="100%">
                  <PieChart>
                    <Pie
                      data={featureCompliance}
                      dataKey="value"
                      nameKey="name"
                      cx="50%"
                      cy="50%"
                      innerRadius={42}
                      outerRadius={62}
                      paddingAngle={2}
                      stroke="none"
                    >
                      {featureCompliance.map((entry) => (
                        <Cell key={entry.name} fill={entry.color} />
                      ))}
                    </Pie>
                    <Tooltip contentStyle={tooltipStyle} />
                  </PieChart>
                </ResponsiveContainer>
                <div className="absolute inset-0 flex flex-col items-center justify-center pointer-events-none">
                  <span className="text-lg font-semibold font-mono tabular-nums text-slate-900 dark:text-slate-100">
                    {featureCompliance[0]?.value ?? 0}
                  </span>
                  <span className="text-[11px] text-slate-500 dark:text-slate-400">Target OS</span>
                </div>
              </div>
              <div className="space-y-2 flex-1 min-w-0">
                <div className="text-xs font-medium text-slate-900 dark:text-slate-100">Feature Version Alignment</div>
                {featureCompliance.map((row) => (
                  <div key={row.name} className="flex items-center justify-between text-xs">
                    <span className="flex items-center gap-1.5 text-slate-600 dark:text-slate-400 truncate">
                      <span className="w-2 h-2 rounded-[2px] shrink-0" style={{ backgroundColor: row.color }} />
                      <span className="truncate">{row.name}</span>
                    </span>
                    <span className="font-mono tabular-nums font-medium text-slate-900 dark:text-slate-100">
                      {row.value}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>

          {/* Ring Health Mini-Summary inside bottom band separated by hairline */}
          <div className="mt-5 pt-4 border-t border-slate-100 dark:border-slate-800 grid grid-cols-1 sm:grid-cols-3 gap-4">
            {ringSummaries.map((ring) => (
              <button
                key={ring.id}
                type="button"
                onClick={() => onNavigate('devices', { deploymentGroup: ring.tier })}
                className="text-left group"
              >
                <div className="flex items-center justify-between text-xs">
                  <span className="font-medium text-slate-800 dark:text-slate-200 group-hover:text-sky-700 dark:group-hover:text-sky-400 transition-colors">
                    {ring.tier}
                  </span>
                  <span className="font-mono tabular-nums text-slate-900 dark:text-slate-100">
                    {ring.compliancePercent}%
                  </span>
                </div>
                <div className="mt-1.5 h-1.5 w-full bg-slate-100 dark:bg-slate-800 rounded-sm overflow-hidden">
                  <div
                    className="h-full bg-sky-600 dark:bg-sky-500"
                    style={{ width: `${ring.compliancePercent}%` }}
                  />
                </div>
                <div className="mt-1 text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                  {ring.upToDateCount}/{ring.deviceCount} current &middot; {ring.failedCount} failed
                </div>
              </button>
            ))}
          </div>
        </section>
      </div>

      {/* Trends & Windows Version Distribution Row */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        <section className="lg:col-span-7 p-5 rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
          <div className="flex items-center justify-between gap-2 mb-4">
            <div>
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Update Deployment Trends{deploymentTrends.length > 1 ? ` (${deploymentTrends.length} Snapshots)` : ''}
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                {deploymentTrends.length === 0
                  ? 'Run Microsoft Graph synchronization to record live compliance trend snapshots'
                  : deploymentTrends.length === 1
                    ? 'Current fleet snapshot — multi-cycle trends populate as scheduled syncs complete'
                    : 'Recorded fleet compliance percentage across synchronization cycles'}
              </p>
            </div>
            <div className="flex items-center gap-4 text-xs text-slate-500 dark:text-slate-400">
              <span className="flex items-center gap-1.5">
                <span className="w-2.5 h-0.5 bg-sky-600 inline-block" /> Compliant %
              </span>
              <span className="flex items-center gap-1.5">
                <span className="w-2.5 h-0.5 bg-emerald-600 inline-block" /> Up to date %
              </span>
            </div>
          </div>
          <div className="h-60 w-full">
            {deploymentTrends.length === 0 ? (
              <div className="h-full flex items-center justify-center text-xs text-slate-500 dark:text-slate-400 border border-dashed border-slate-200 dark:border-slate-800 rounded">
                No compliance snapshots recorded yet.
              </div>
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={deploymentTrends} margin={{ top: 6, right: 8, left: -16, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke={gridColor} vertical={false} />
                  <XAxis dataKey="week" tick={{ fontSize: 11, fill: axisColor }} axisLine={false} tickLine={false} />
                  <YAxis
                    domain={[0, 100]}
                    tick={{ fontSize: 11, fill: axisColor }}
                    axisLine={false}
                    tickLine={false}
                    tickFormatter={(v) => `${v}%`}
                  />
                  <Tooltip contentStyle={tooltipStyle} formatter={(value) => [`${value ?? 0}%`, '']} />
                  <Area
                    type="monotone"
                    dataKey="compliant"
                    name="Compliant"
                    stroke="#0284C7"
                    strokeWidth={2}
                    fill="#0284C7"
                    fillOpacity={darkMode ? 0.16 : 0.1}
                  />
                  <Area
                    type="monotone"
                    dataKey="upToDate"
                    name="Up to Date"
                    stroke="#16A34A"
                    strokeWidth={2}
                    fill="#16A34A"
                    fillOpacity={darkMode ? 0.1 : 0.06}
                  />
                </AreaChart>
              </ResponsiveContainer>
            )}
          </div>
        </section>

        <section className="lg:col-span-5 p-5 rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
          <div className="mb-4">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Windows Version Distribution
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Active OS builds reported by Intune managed Windows devices
            </p>
          </div>
          <div className="h-60 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={versionDistribution} layout="vertical" margin={{ top: 4, right: 20, left: 10, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke={gridColor} horizontal={false} />
                <XAxis type="number" allowDecimals={false} tick={{ fontSize: 11, fill: axisColor }} axisLine={false} tickLine={false} />
                <YAxis
                  type="category"
                  dataKey="version"
                  width={90}
                  tick={{ fontSize: 11, fill: axisColor }}
                  axisLine={false}
                  tickLine={false}
                />
                <Tooltip contentStyle={tooltipStyle} formatter={(value) => [`${value ?? 0} devices`, 'Count']} />
                <Bar dataKey="count" radius={[0, 3, 3, 0]} barSize={22}>
                  {versionDistribution.map((entry, idx) => (
                    <Cell
                      key={entry.version}
                      fill={entry.version.includes('25H2') || entry.version.includes('24H2') ? '#0284C7' : entry.version.includes('23H2') ? '#0EA5E9' : idx % 2 === 0 ? '#D97706' : '#64748B'}
                    />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>
        </section>
      </div>

      {/* Active Alerts Table Strip */}
      <section className="rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
          <div>
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Active Operational Alerts
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Priority update failures, policy overlap guardrails, and stale endpoint advisories
            </p>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('notifications')}
            className="text-xs font-medium text-sky-700 dark:text-sky-400 hover:underline whitespace-nowrap"
          >
            Open Notification Center &rarr;
          </button>
        </div>
        <div className="divide-y divide-slate-100 dark:divide-slate-800">
          {recentAlerts.map((alert) => (
            <div key={alert.id} className="px-5 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 hover:bg-slate-50/70 dark:hover:bg-slate-800/40 transition-colors">
              <div className="min-w-0">
                <div className="flex items-center gap-2 text-xs">
                  <span
                    className={`font-semibold ${
                      alert.severity === 'Critical'
                        ? 'text-red-700 dark:text-red-400'
                        : alert.severity === 'Warning'
                        ? 'text-amber-700 dark:text-amber-400'
                        : 'text-sky-700 dark:text-sky-400'
                    }`}
                  >
                    {alert.severity}
                  </span>
                  <span className="text-slate-300 dark:text-slate-700">&middot;</span>
                  <span className="text-slate-500 dark:text-slate-400">{alert.category}</span>
                  <span className="text-slate-300 dark:text-slate-700">&middot;</span>
                  <span className="font-mono tabular-nums text-slate-500 dark:text-slate-400">
                    {alert.affectedCount} {alert.affectedCount === 1 ? 'device' : 'devices'}
                  </span>
                </div>
                <div className="text-sm font-medium text-slate-900 dark:text-slate-100 mt-0.5 truncate">
                  {alert.title}
                </div>
              </div>
              <button
                type="button"
                onClick={() => onNavigate(alert.relatedModule)}
                className="text-xs font-medium text-sky-700 dark:text-sky-400 hover:underline whitespace-nowrap shrink-0"
              >
                Investigate &rarr;
              </button>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
};
