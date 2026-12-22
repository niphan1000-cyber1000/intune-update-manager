import { AlertCircle, AlertTriangle, ArrowRight, Check, Info } from 'lucide-react';
import React, { useEffect, useState } from 'react';
import type { NotificationAlert } from '../../server/types';
import { apiClient } from '../services/apiClient';

interface NotificationsViewProps {
  onNavigate: (tab: string) => void;
  onCountChange: (unread: number) => void;
}

export const NotificationsView: React.FC<NotificationsViewProps> = ({
  onNavigate,
  onCountChange,
}) => {
  const [alerts, setAlerts] = useState<NotificationAlert[]>([]);
  const [filter, setFilter] = useState<'all' | 'unacknowledged' | 'Critical'>('all');
  const [loading, setLoading] = useState(true);

  const loadAlerts = async () => {
    setLoading(true);
    try {
      const res = await apiClient.getNotifications();
      setAlerts(res.notifications);
      onCountChange(res.unreadCount);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadAlerts();
  }, []);

  const toggleAcknowledge = async (alert: NotificationAlert) => {
    await apiClient.acknowledgeNotification(alert.id, !alert.acknowledged);
    await loadAlerts();
  };

  const visible = alerts.filter((a) => {
    if (filter === 'unacknowledged') return !a.acknowledged;
    if (filter === 'Critical') return a.severity === 'Critical';
    return true;
  });

  return (
    <div className="space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-slate-900 dark:text-slate-100">
            Operational Notifications
          </h1>
          <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
            Proactive alerts for update failures, API policy conflicts, and non-reporting endpoints.
          </p>
        </div>

        <div className="inline-flex items-center p-1 rounded bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
          {(
            [
              { id: 'all', label: 'All Alerts' },
              { id: 'unacknowledged', label: 'Unacknowledged' },
              { id: 'Critical', label: 'Critical Only' },
            ] as const
          ).map((f) => (
            <button
              key={f.id}
              type="button"
              onClick={() => setFilter(f.id)}
              className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                filter === f.id
                  ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
              }`}
            >
              {f.label}
            </button>
          ))}
        </div>
      </div>

      <div className="rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 divide-y divide-slate-100 dark:divide-slate-800">
        {loading && alerts.length === 0 ? (
          <div className="p-6 text-xs text-slate-500">Loading alerts...</div>
        ) : visible.length === 0 ? (
          <div className="p-10 text-center text-xs text-slate-500 dark:text-slate-400">
            No alerts match the selected filter.
          </div>
        ) : (
          visible.map((alert) => (
            <div
              key={alert.id}
              className={`p-5 flex flex-col lg:flex-row lg:items-start justify-between gap-4 ${
                alert.acknowledged ? 'opacity-65' : ''
              }`}
            >
              <div className="flex items-start gap-3 min-w-0">
                {alert.severity === 'Critical' ? (
                  <AlertCircle className="w-4 h-4 text-red-600 dark:text-red-400 mt-0.5 shrink-0" />
                ) : alert.severity === 'Warning' ? (
                  <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 mt-0.5 shrink-0" />
                ) : (
                  <Info className="w-4 h-4 text-sky-600 dark:text-sky-400 mt-0.5 shrink-0" />
                )}
                <div className="space-y-1 min-w-0">
                  <div className="flex flex-wrap items-center gap-2 text-xs">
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
                    <span className="text-slate-600 dark:text-slate-400">{alert.category}</span>
                    <span className="text-slate-300 dark:text-slate-700">&middot;</span>
                    <span className="font-mono tabular-nums text-slate-500 dark:text-slate-400">
                      {alert.affectedCount} {alert.affectedCount === 1 ? 'device' : 'devices'}
                    </span>
                    <span className="text-slate-300 dark:text-slate-700">&middot;</span>
                    <span className="font-mono text-slate-500 dark:text-slate-400">
                      {new Date(alert.createdAt).toLocaleString('en-GB')}
                    </span>
                  </div>
                  <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">{alert.title}</div>
                  <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">{alert.message}</p>
                  <p className="text-xs text-slate-700 dark:text-slate-300 pt-1">
                    <strong>Recommended Action:</strong> {alert.recommendedAction}
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => toggleAcknowledge(alert)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 border border-slate-300 dark:border-slate-700 rounded hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap"
                >
                  <Check className="w-3.5 h-3.5" />
                  {alert.acknowledged ? 'Reopen' : 'Acknowledge'}
                </button>
                <button
                  type="button"
                  onClick={() => onNavigate(alert.relatedModule)}
                  className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-white bg-sky-700 hover:bg-sky-800 rounded whitespace-nowrap"
                >
                  Open Module
                  <ArrowRight className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
};
