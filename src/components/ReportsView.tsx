import { Download, FileSpreadsheet, FileText } from 'lucide-react';
import React, { useEffect, useState } from 'react';
import { apiClient } from '../services/apiClient';

interface ReportsViewProps {
  onAuditChanged: () => void;
}

const REPORT_TYPES = [
  {
    id: 'compliance',
    label: 'Update Compliance Report',
    description: 'Complete fleet posture with compliance status, security state, pending counts, and last Intune check-in.',
  },
  {
    id: 'failed',
    label: 'Failed Update Report',
    description: 'Actionable list of update installation errors, HRESULT error codes, and stale >90-day endpoints.',
  },
  {
    id: 'versions',
    label: 'Windows Version Report',
    description: 'OS editions, build numbers, target Windows versions, BitLocker status, and Windows 11 hardware eligibility.',
  },
  {
    id: 'history',
    label: 'Device-Level Update History',
    description: 'Granular KB installation audit log per Windows endpoint including cumulative, feature, and driver packages.',
  },
] as const;

export const ReportsView: React.FC<ReportsViewProps> = ({ onAuditChanged }) => {
  const [selectedType, setSelectedType] = useState<string>('compliance');
  const [rows, setRows] = useState<Record<string, string | number>[]>([]);
  const [loading, setLoading] = useState(true);
  const [exporting, setExporting] = useState<'csv' | 'xlsx' | null>(null);
  const [downloadNotice, setDownloadNotice] = useState<string | null>(null);

  useEffect(() => {
    setLoading(true);
    apiClient
      .getReportPreview(selectedType)
      .then((res) => setRows(res.rows))
      .finally(() => setLoading(false));
  }, [selectedType]);

  const handleExport = async (format: 'csv' | 'xlsx') => {
    setExporting(format);
    setDownloadNotice(null);
    try {
      const filename = await apiClient.downloadReport(selectedType, format);
      setDownloadNotice(`Downloaded ${filename} and recorded export event in Audit Logs.`);
      onAuditChanged();
    } finally {
      setExporting(null);
    }
  };

  const columns = rows.length > 0 ? Object.keys(rows[0]) : [];

  return (
    <div className="space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-slate-900 dark:text-slate-100">
            Compliance &amp; Executive Reports
          </h1>
          <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
            Preview live telemetry tables and export audit-ready CSV or Microsoft Excel (.xlsx) workbooks.
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={exporting !== null}
            onClick={() => handleExport('csv')}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors whitespace-nowrap disabled:opacity-50"
          >
            <FileText className="w-3.5 h-3.5" />
            {exporting === 'csv' ? 'Exporting...' : 'Export CSV'}
          </button>
          <button
            type="button"
            disabled={exporting !== null}
            onClick={() => handleExport('xlsx')}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-white bg-sky-700 hover:bg-sky-800 rounded transition-colors whitespace-nowrap disabled:opacity-50"
          >
            <FileSpreadsheet className="w-3.5 h-3.5" />
            {exporting === 'xlsx' ? 'Generating...' : 'Export Excel (.xlsx)'}
          </button>
        </div>
      </div>

      {downloadNotice && (
        <div className="p-3 rounded bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800 text-xs text-emerald-900 dark:text-emerald-200 flex items-center justify-between">
          <span className="inline-flex items-center gap-2">
            <Download className="w-3.5 h-3.5" />
            {downloadNotice}
          </span>
          <button type="button" onClick={() => setDownloadNotice(null)} className="underline font-medium">
            Dismiss
          </button>
        </div>
      )}

      {/* Report Selector Grid */}
      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-3.5">
        {REPORT_TYPES.map((rep) => {
          const active = selectedType === rep.id;
          return (
            <button
              key={rep.id}
              type="button"
              onClick={() => setSelectedType(rep.id)}
              className={`text-left p-4 rounded border transition-colors bg-white dark:bg-slate-900 ${
                active
                  ? 'border-sky-600 dark:border-sky-500 ring-1 ring-sky-600/20'
                  : 'border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-700'
              }`}
            >
              <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">{rep.label}</div>
              <p className="mt-1 text-xs text-slate-600 dark:text-slate-400 leading-relaxed">{rep.description}</p>
            </button>
          );
        })}
      </div>

      {/* Report Data Preview Table */}
      <section className="rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 overflow-hidden">
        <div className="px-5 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between text-xs">
          <span className="font-semibold text-slate-900 dark:text-slate-100">
            Report Data Preview ({rows.length} rows)
          </span>
          <span className="text-slate-500 dark:text-slate-400">
            CSV formula-injection protection enabled
          </span>
        </div>

        <div className="overflow-x-auto max-h-[480px]">
          <table className="w-full text-left border-collapse text-xs">
            <thead className="sticky top-0 z-10">
              <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 text-slate-600 dark:text-slate-400 font-medium">
                {columns.map((col) => (
                  <th key={col} className="py-2.5 px-3.5 whitespace-nowrap">
                    {col}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {loading ? (
                [1, 2, 3, 4].map((n) => (
                  <tr key={n}>
                    <td colSpan={Math.max(1, columns.length)} className="px-4 py-3">
                      <div className="h-4 bg-slate-100 dark:bg-slate-800 rounded animate-pulse" />
                    </td>
                  </tr>
                ))
              ) : (
                rows.map((row, idx) => (
                  <tr key={idx} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                    {columns.map((col) => (
                      <td key={col} className="py-2 px-3.5 whitespace-nowrap text-slate-700 dark:text-slate-300 font-mono text-[11px]">
                        {String(row[col] ?? '')}
                      </td>
                    ))}
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
};
