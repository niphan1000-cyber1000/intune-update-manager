import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Clock,
  Download,
  HelpCircle,
  PauseCircle,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import React from 'react';

interface StatusProps {
  value: string;
}

export const UpdateStatusText: React.FC<StatusProps> = ({ value }) => {
  switch (value) {
    case 'Up to date':
    case 'Succeeded':
    case 'Active':
    case 'Completed':
    case 'Success':
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-400 whitespace-nowrap">
          <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span>{value}</span>
        </span>
      );
    case 'Downloading':
    case 'In Progress':
    case 'Monitoring':
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-sky-700 dark:text-sky-400 whitespace-nowrap">
          <Download className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span>{value}</span>
        </span>
      );
    case 'Pending restart':
    case 'Pending Restart':
    case 'Pending install':
    case 'In grace period':
    case 'Warning':
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-amber-700 dark:text-amber-400 whitespace-nowrap">
          <Clock className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span>{value}</span>
        </span>
      );
    case 'Failed':
    case 'Critical':
    case 'Non-compliant':
    case 'Denied (RBAC)':
    case 'Blocked (Read-Only)':
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-red-700 dark:text-red-400 whitespace-nowrap">
          <AlertCircle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span>{value}</span>
        </span>
      );
    case 'Paused':
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 dark:text-slate-400 whitespace-nowrap">
          <PauseCircle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span>{value}</span>
        </span>
      );
    case 'Stale (>90d)':
    case 'Not checked in 90+ days':
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 dark:text-slate-400 whitespace-nowrap">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span>{value}</span>
        </span>
      );
    default:
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 dark:text-slate-400 whitespace-nowrap">
          <HelpCircle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span>{value}</span>
        </span>
      );
  }
};

export const ComplianceText: React.FC<StatusProps> = ({ value }) => {
  if (value === 'Compliant') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-400 whitespace-nowrap">
        <ShieldCheck className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
        <span>Compliant</span>
      </span>
    );
  }
  if (value === 'In grace period') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-amber-700 dark:text-amber-400 whitespace-nowrap">
        <Clock className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
        <span>In grace period</span>
      </span>
    );
  }
  if (value === 'Unknown') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 dark:text-slate-400 whitespace-nowrap">
        <HelpCircle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
        <span>Unknown</span>
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 text-xs font-medium text-red-700 dark:text-red-400 whitespace-nowrap">
      <ShieldAlert className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
      <span>Non-compliant</span>
    </span>
  );
};
