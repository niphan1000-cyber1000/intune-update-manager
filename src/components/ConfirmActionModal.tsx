import { AlertTriangle, Lock, X } from 'lucide-react';
import React, { useState } from 'react';
import { useEscapeKey } from '../hooks/useEscapeKey';

interface ConfirmActionModalProps {
  open: boolean;
  title: string;
  description: string;
  impactSummary: string;
  confirmLabel?: string;
  readOnlyDemoMode: boolean;
  loading?: boolean;
  error?: string | null;
  onCancel: () => void;
  onConfirm: () => Promise<void> | void;
}

export const ConfirmActionModal: React.FC<ConfirmActionModalProps> = ({
  open,
  title,
  description,
  impactSummary,
  confirmLabel = 'Confirm Policy Change',
  readOnlyDemoMode,
  loading = false,
  error = null,
  onCancel,
  onConfirm,
}) => {
  const [acknowledged, setAcknowledged] = useState(false);

  useEscapeKey(open && !loading, onCancel);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 backdrop-blur-[1px] p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="confirm-modal-title"
    >
      <div className="w-full max-w-lg rounded-md border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-lg">
        <div className="flex items-start justify-between gap-4 px-5 py-4 border-b border-slate-200 dark:border-slate-800">
          <div className="flex items-center gap-2.5">
            {readOnlyDemoMode ? (
              <Lock className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
            ) : (
              <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
            )}
            <h3 id="confirm-modal-title" className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              {title}
            </h3>
          </div>
          <button
            type="button"
            onClick={onCancel}
            className="p-1 text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200 rounded"
            aria-label="Close confirmation dialog"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="px-5 py-4 space-y-3 text-sm text-slate-700 dark:text-slate-300">
          <p>{description}</p>

          <div className="p-3 rounded bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs space-y-1">
            <div className="font-medium text-slate-900 dark:text-slate-100">Change Scope & Audit Record</div>
            <div className="text-slate-600 dark:text-slate-400">{impactSummary}</div>
          </div>

          {readOnlyDemoMode && (
            <div className="p-3 rounded bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-xs text-amber-900 dark:text-amber-200">
              <strong>Read-Only Demonstration Mode is enabled.</strong> Submitting this action will be safely blocked by
              the backend safeguard and logged in the Audit Trail. To test sandbox mutations, disable Read-Only Mode under{' '}
              <em>Administration &rarr; Settings</em>.
            </div>
          )}

          {error && (
            <div className="p-3 rounded bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 text-xs text-red-800 dark:text-red-300">
              {error}
            </div>
          )}

          <label className="flex items-start gap-2.5 pt-1 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={acknowledged}
              onChange={(e) => setAcknowledged(e.target.checked)}
              className="mt-0.5 rounded border-slate-300 dark:border-slate-700 text-sky-600 focus:ring-sky-500"
            />
            <span className="text-xs text-slate-600 dark:text-slate-400">
              I verify this change adheres to our Windows Update ring governance and acknowledge this action will be
              recorded in the immutable audit log.
            </span>
          </label>
        </div>

        <div className="flex items-center justify-end gap-2.5 px-5 py-3.5 border-t border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/70">
          <button
            type="button"
            onClick={onCancel}
            disabled={loading}
            className="px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-300 border border-slate-300 dark:border-slate-700 rounded hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors whitespace-nowrap"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={!acknowledged || loading}
            onClick={() => onConfirm()}
            className="px-4 py-2 text-xs font-medium text-white bg-sky-700 hover:bg-sky-800 disabled:opacity-45 disabled:cursor-not-allowed rounded transition-colors whitespace-nowrap"
          >
            {loading ? 'Applying...' : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
};
