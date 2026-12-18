import { Lock, X } from 'lucide-react';
import React, { useState } from 'react';
import type { DeviceScope, RbacMember } from '../../server/types';
import { useEscapeKey } from '../hooks/useEscapeKey';

interface DeviceScopeDialogProps {
  member: RbacMember;
  /** Intune device categories seen in the fleet. */
  categories: string[];
  groups: Array<{ id: string; name: string }>;
  readOnlyDemoMode: boolean;
  loading: boolean;
  error: string | null;
  onCancel: () => void;
  onSave: (scope: DeviceScope | null) => void;
}

const boxClass = 'rounded border-slate-300 dark:border-slate-700 text-sky-600 focus:ring-sky-500';

export const DeviceScopeDialog: React.FC<DeviceScopeDialogProps> = ({
  member,
  categories,
  groups,
  readOnlyDemoMode,
  loading,
  error,
  onCancel,
  onSave,
}) => {
  const current = member.deviceScope ?? null;
  const [limited, setLimited] = useState(current !== null);
  const [chosenCategories, setChosenCategories] = useState<string[]>(current?.categories ?? []);
  const [chosenGroups, setChosenGroups] = useState<string[]>(current?.groupIds ?? []);
  const [limitCategories, setLimitCategories] = useState(current ? current.categories !== undefined : true);
  const [limitGroups, setLimitGroups] = useState(current ? current.groupIds !== undefined : false);

  useEscapeKey(!loading, onCancel);

  // A saved choice may name a category or group that no longer has devices; keep it visible so it can be removed.
  const categoryOptions = [...new Set([...categories, ...chosenCategories])].sort((a, b) => a.localeCompare(b));
  const groupOptions = [
    ...groups,
    ...chosenGroups.filter((id) => !groups.some((g) => g.id === id)).map((id) => ({ id, name: id })),
  ];

  const toggle = (list: string[], value: string) =>
    list.includes(value) ? list.filter((v) => v !== value) : [...list, value];

  const nextScope = (): DeviceScope | null =>
    limited
      ? {
          ...(limitCategories && { categories: chosenCategories }),
          ...(limitGroups && { groupIds: chosenGroups }),
        }
      : null;

  const emptyLimit =
    limited && ((limitCategories && chosenCategories.length === 0) || (limitGroups && chosenGroups.length === 0));
  const noLimitChosen = limited && !limitCategories && !limitGroups;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 backdrop-blur-[1px] p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="device-scope-title"
    >
      <div className="w-full max-w-lg max-h-[90vh] flex flex-col rounded-md border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-lg">
        <div className="flex items-start justify-between gap-4 px-5 py-4 border-b border-slate-200 dark:border-slate-800">
          <div>
            <h3 id="device-scope-title" className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Device scope
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {member.displayName} &middot; {member.email}
            </p>
          </div>
          <button
            type="button"
            onClick={onCancel}
            className="p-1 text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200 rounded"
            aria-label="Close device scope dialog"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="px-5 py-4 space-y-4 overflow-y-auto text-sm text-slate-700 dark:text-slate-300">
          <fieldset className="space-y-2">
            <label className="flex items-center gap-2 cursor-pointer">
              <input type="radio" name="scope-mode" checked={!limited} onChange={() => setLimited(false)} />
              <span>All devices</span>
            </label>
            <label className="flex items-center gap-2 cursor-pointer">
              <input type="radio" name="scope-mode" checked={limited} onChange={() => setLimited(true)} />
              <span>Only the devices selected below (read-only access)</span>
            </label>
          </fieldset>

          {limited && (
            <div className="space-y-4">
              <fieldset className="space-y-1.5">
                <label className="flex items-center gap-2 text-xs font-medium text-slate-900 dark:text-slate-100 cursor-pointer">
                  <input
                    type="checkbox"
                    className={boxClass}
                    checked={limitCategories}
                    onChange={(e) => setLimitCategories(e.target.checked)}
                  />
                  Limit by Intune device category (branch or department)
                </label>
                {limitCategories && (
                  <div className="ml-6 grid grid-cols-1 sm:grid-cols-2 gap-1 text-xs">
                    {categoryOptions.length === 0 && <span className="text-slate-500">No categories found.</span>}
                    {categoryOptions.map((category) => (
                      <label key={category} className="flex items-center gap-2 cursor-pointer">
                        <input
                          type="checkbox"
                          className={boxClass}
                          checked={chosenCategories.includes(category)}
                          onChange={() => setChosenCategories(toggle(chosenCategories, category))}
                        />
                        <span>{category}</span>
                      </label>
                    ))}
                  </div>
                )}
              </fieldset>

              <fieldset className="space-y-1.5">
                <label className="flex items-center gap-2 text-xs font-medium text-slate-900 dark:text-slate-100 cursor-pointer">
                  <input
                    type="checkbox"
                    className={boxClass}
                    checked={limitGroups}
                    onChange={(e) => setLimitGroups(e.target.checked)}
                  />
                  Limit by deployment group
                </label>
                {limitGroups && (
                  <div className="ml-6 grid grid-cols-1 sm:grid-cols-2 gap-1 text-xs">
                    {groupOptions.map((group) => (
                      <label key={group.id} className="flex items-center gap-2 cursor-pointer">
                        <input
                          type="checkbox"
                          className={boxClass}
                          checked={chosenGroups.includes(group.id)}
                          onChange={() => setChosenGroups(toggle(chosenGroups, group.id))}
                        />
                        <span>{group.name}</span>
                      </label>
                    ))}
                  </div>
                )}
              </fieldset>

              <p className="text-xs text-slate-500 dark:text-slate-400">
                When both are ticked a device must match both. Devices with no category are never shown to a limited
                account.
              </p>
            </div>
          )}

          {(emptyLimit || noLimitChosen) && (
            <div className="p-3 rounded bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-xs text-amber-900 dark:text-amber-200">
              Nothing is selected, so this account will see no devices at all.
            </div>
          )}

          {readOnlyDemoMode && (
            <div className="p-3 rounded bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-xs text-amber-900 dark:text-amber-200 flex gap-2">
              <Lock className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              <span>
                <strong>Read-Only Demonstration Mode is enabled.</strong> Saving will be blocked and logged. Disable
                it under Administration &rarr; Settings to test.
              </span>
            </div>
          )}

          {error && (
            <div className="p-3 rounded bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 text-xs text-red-800 dark:text-red-300">
              {error}
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2.5 px-5 py-3.5 border-t border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/70">
          <button
            type="button"
            onClick={onCancel}
            disabled={loading}
            className="px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-300 border border-slate-300 dark:border-slate-700 rounded hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={loading}
            onClick={() => onSave(nextScope())}
            className="px-4 py-2 text-xs font-medium text-white bg-sky-700 hover:bg-sky-800 disabled:opacity-45 rounded whitespace-nowrap"
          >
            {loading ? 'Saving...' : 'Save device scope'}
          </button>
        </div>
      </div>
    </div>
  );
};

/** Short description of a member's scope for the directory table. */
export function describeDeviceScope(scope: DeviceScope | null | undefined): string {
  if (!scope) return 'All devices';
  const parts = [
    scope.categories && `Categories: ${scope.categories.length ? scope.categories.join(', ') : 'none'}`,
    scope.groupIds && `Groups: ${scope.groupIds.length ? scope.groupIds.length : 'none'}`,
  ].filter(Boolean);
  return parts.length ? parts.join(' · ') : 'No devices';
}
