import { AlertOctagon, CheckCircle2, ShieldAlert, Wrench } from 'lucide-react';
import React, { useEffect, useState } from 'react';
import { apiClient, type ComplianceResponse } from '../services/apiClient';
import { ComplianceText, UpdateStatusText } from './StatusIndicator';

const ERROR_REMEDIATION: Record<string, string> = {
  '0x800f0922': 'Verify System Reserved Partition has >= 50 MB free and confirm corporate VPN split-tunnel allows Windows Update CDN.',
  '0x80070070': 'Run Intune Remediation script to clear temp caches and ensure >= 20 GB free disk space on C:\\ before retrying.',
  '0x80248007': 'Stop wuauserv and bits services, rename C:\\Windows\\SoftwareDistribution, and trigger Intune device sync.',
  '0x800705b4': 'Extend Critical Systems maintenance window duration and retry cumulative update outside backup schedule.',
};

export const ComplianceView: React.FC = () => {
  const [data, setData] = useState<ComplianceResponse | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    apiClient
      .getCompliance()
      .then(setData)
      .finally(() => setLoading(false));
  }, []);

  if (loading && !data) {
    return <div className="h-64 rounded border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 animate-pulse" />;
  }
  if (!data) return null;

  const { summary, nonCompliantDevices, errorCodeBreakdown, departmentCompliance } = data;
  const compliancePct = Number(((summary.compliantCount / Math.max(1, summary.totalDevices)) * 100).toFixed(1));
  const meetsSla = compliancePct >= summary.slaTargetPercent;

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-xl font-semibold tracking-tight text-slate-900 dark:text-slate-100">
          Update Compliance &amp; Remediation
        </h1>
        <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
          Track non-compliant endpoints, Windows Update Agent error diagnostics, and departmental SLA adherence.
        </p>
      </div>

      {/* Compliance KPI Summary */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="p-4 rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
          <div className="text-xs text-slate-500 dark:text-slate-400">Overall Compliance vs. SLA</div>
          <div className="mt-1.5 flex items-baseline gap-2">
            <span className={`text-2xl font-semibold font-mono tabular-nums ${meetsSla ? 'text-emerald-700 dark:text-emerald-400' : 'text-amber-700 dark:text-amber-400'}`}>
              {compliancePct}%
            </span>
            <span className="text-xs text-slate-500 dark:text-slate-400 font-mono">
              / {summary.slaTargetPercent}% target
            </span>
          </div>
        </div>
        <div className="p-4 rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
          <div className="text-xs text-slate-500 dark:text-slate-400">Non-Compliant Devices</div>
          <div className="mt-1.5 text-2xl font-semibold font-mono tabular-nums text-red-700 dark:text-red-400">
            {summary.nonCompliantCount}
          </div>
          <div className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">Immediate remediation required</div>
        </div>
        <div className="p-4 rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
          <div className="text-xs text-slate-500 dark:text-slate-400">In Grace Period</div>
          <div className="mt-1.5 text-2xl font-semibold font-mono tabular-nums text-amber-700 dark:text-amber-400">
            {summary.gracePeriodCount}
          </div>
          <div className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">Pending restart or download</div>
        </div>
        <div className="p-4 rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
          <div className="text-xs text-slate-500 dark:text-slate-400">Stale Check-In (&gt;90 Days)</div>
          <div className="mt-1.5 text-2xl font-semibold font-mono tabular-nums text-slate-800 dark:text-slate-200">
            {summary.staleCount}
          </div>
          <div className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            {summary.unknownCount ? `+${summary.unknownCount} unknown telemetry` : 'Verify physical asset status'}
          </div>
        </div>
      </div>

      {/* Error Diagnostics & Department SLA Split */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        <section className="lg:col-span-7 rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center gap-2">
            <AlertOctagon className="w-4 h-4 text-red-600 dark:text-red-400" />
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Windows Update Error Code Diagnostics
            </h2>
          </div>
          <div className="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
            {errorCodeBreakdown.map((errItem) => (
              <div key={errItem.code} className="p-4 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="font-mono font-semibold text-red-700 dark:text-red-400">{errItem.code}</span>
                    <span className="text-slate-400">&middot;</span>
                    <span className="font-medium text-slate-900 dark:text-slate-100">
                      {errItem.devices.join(', ')}
                    </span>
                  </div>
                  <span className="font-mono tabular-nums text-slate-500 dark:text-slate-400">
                    {errItem.count} endpoint{errItem.count > 1 ? 's' : ''}
                  </span>
                </div>
                <p className="text-slate-600 dark:text-slate-400">{errItem.message}</p>
                <div className="flex items-start gap-2 pt-1 text-slate-700 dark:text-slate-300">
                  <Wrench className="w-3.5 h-3.5 text-sky-700 dark:text-sky-400 mt-0.5 shrink-0" />
                  <span>
                    <strong>Recommended Remediation:</strong>{' '}
                    {ERROR_REMEDIATION[errItem.code] || 'Collect WindowsUpdate.log via Intune diagnostics and retry.'}
                  </span>
                </div>
              </div>
            ))}
          </div>
        </section>

        <section className="lg:col-span-5 rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Department Compliance Breakdown
            </h2>
          </div>
          <div className="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
            {departmentCompliance.map((dept) => (
              <div key={dept.department} className="px-5 py-2.5 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="font-medium text-slate-900 dark:text-slate-100 truncate">{dept.department}</div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                    {dept.compliant}/{dept.total} compliant {dept.failed > 0 ? `· ${dept.failed} failed` : ''}
                  </div>
                </div>
                <div className="flex items-center gap-2.5 shrink-0">
                  <div className="w-20 h-1.5 bg-slate-100 dark:bg-slate-800 rounded-sm overflow-hidden">
                    <div
                      className={`h-full ${
                        dept.compliancePercent >= 90
                          ? 'bg-emerald-600'
                          : dept.compliancePercent >= 65
                          ? 'bg-amber-600'
                          : 'bg-red-600'
                      }`}
                      style={{ width: `${dept.compliancePercent}%` }}
                    />
                  </div>
                  <span className="w-11 text-right font-mono tabular-nums font-medium text-slate-900 dark:text-slate-100">
                    {dept.compliancePercent}%
                  </span>
                </div>
              </div>
            ))}
          </div>
        </section>
      </div>

      {/* Non-Compliant & Grace Period Table */}
      <section className="rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <ShieldAlert className="w-4 h-4 text-amber-600 dark:text-amber-400" />
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Devices Requiring Attention ({nonCompliantDevices.length})
            </h2>
          </div>
          {nonCompliantDevices.length === 0 && (
            <span className="inline-flex items-center gap-1 text-xs text-emerald-700 dark:text-emerald-400">
              <CheckCircle2 className="w-3.5 h-3.5" /> All devices compliant
            </span>
          )}
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 text-slate-600 dark:text-slate-400 font-medium">
                <th className="py-2.5 px-4">Device Name</th>
                <th className="py-2.5 px-4">User &amp; Group</th>
                <th className="py-2.5 px-4">OS Build</th>
                <th className="py-2.5 px-4">Update Status</th>
                <th className="py-2.5 px-4">Compliance</th>
                <th className="py-2.5 px-4">Reason / Error Code</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {nonCompliantDevices.map((d) => (
                <tr key={d.id} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                  <td className="py-2.5 px-4 font-medium text-slate-900 dark:text-slate-100 whitespace-nowrap">{d.deviceName}</td>
                  <td className="py-2.5 px-4 whitespace-nowrap text-slate-700 dark:text-slate-300">
                    {d.assignedUser} &middot; {d.deploymentGroup}
                  </td>
                  <td className="py-2.5 px-4 font-mono tabular-nums text-slate-600 dark:text-slate-400 whitespace-nowrap">
                    {d.windowsVersion} ({d.osBuild})
                  </td>
                  <td className="py-2.5 px-4 whitespace-nowrap">
                    <UpdateStatusText value={d.updateStatus} />
                  </td>
                  <td className="py-2.5 px-4 whitespace-nowrap">
                    <ComplianceText value={d.complianceStatus} />
                  </td>
                  <td className="py-2.5 px-4 text-slate-600 dark:text-slate-400">
                    {d.lastErrorCode ? (
                      <span className="font-mono text-red-700 dark:text-red-400">{d.lastErrorCode}</span>
                    ) : d.daysSinceCheckIn !== null && d.daysSinceCheckIn > 90 ? (
                      `Stale check-in (${d.daysSinceCheckIn} days)`
                    ) : d.complianceStatus === 'Unknown' ? (
                      'Missing or unverified Graph sync / OS telemetry'
                    ) : (
                      'Within installation / restart grace window'
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
};
