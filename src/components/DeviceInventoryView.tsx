import {
  AlertCircle,
  ChevronRight,
  Download,
  HelpCircle,
  Laptop,
  RotateCcw,
  Search,
  ShieldAlert,
  ShieldCheck,
  X,
} from 'lucide-react';
import React, { useEffect, useState } from 'react';
import { useEscapeKey } from '../hooks/useEscapeKey';
import type { ManagedWindowsDevice } from '../../server/types';
import { apiClient } from '../services/apiClient';
import { ComplianceText, UpdateStatusText } from './StatusIndicator';

interface DeviceInventoryViewProps {
  initialFilters?: {
    updateStatus?: string;
    complianceStatus?: string;
    deploymentGroup?: string;
  };
  onExportCsv: (filters: Record<string, string>) => void;
}

export const DeviceInventoryView: React.FC<DeviceInventoryViewProps> = ({
  initialFilters,
  onExportCsv,
}) => {
  const [devices, setDevices] = useState<ManagedWindowsDevice[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [search, setSearch] = useState('');
  const [updateStatus, setUpdateStatus] = useState(initialFilters?.updateStatus || 'all');
  const [complianceStatus, setComplianceStatus] = useState(initialFilters?.complianceStatus || 'all');
  const [deploymentGroup, setDeploymentGroup] = useState(initialFilters?.deploymentGroup || 'all');
  const [osVersion, setOsVersion] = useState('all');

  const [filteredCount, setFilteredCount] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [sort, setSort] = useState<{ key: string; dir: 'asc' | 'desc' }>({ key: 'deviceName', dir: 'asc' });

  // The page number belongs to one set of filters; any change to them starts again at page 1.
  const viewKey = JSON.stringify([search, updateStatus, complianceStatus, deploymentGroup, osVersion, sort, pageSize]);
  const [pageState, setPageState] = useState({ viewKey, page: 1 });
  const page = pageState.viewKey === viewKey ? pageState.page : 1;

  const [selectedDevice, setSelectedDevice] = useState<ManagedWindowsDevice | null>(null);

  useEffect(() => {
    if (initialFilters) {
      setUpdateStatus(initialFilters.updateStatus || 'all');
      setComplianceStatus(initialFilters.complianceStatus || 'all');
      setDeploymentGroup(initialFilters.deploymentGroup || 'all');
    }
  }, [initialFilters]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    apiClient
      .getDevices({
        search,
        updateStatus,
        complianceStatus,
        deploymentGroup,
        osVersion,
        sort: sort.key,
        dir: sort.dir,
        page,
        pageSize,
      })
      .then((res) => {
        if (!cancelled) {
          setDevices(res.devices);
          setTotalCount(res.totalCount);
          setFilteredCount(res.filteredCount);
          setTotalPages(res.totalPages);
        }
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Failed to load device inventory.');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [search, updateStatus, complianceStatus, deploymentGroup, osVersion, sort, page, pageSize]);

  useEscapeKey(selectedDevice !== null, () => setSelectedDevice(null));

  const resetFilters = () => {
    setSearch('');
    setUpdateStatus('all');
    setComplianceStatus('all');
    setDeploymentGroup('all');
    setOsVersion('all');
  };

  const hasFilters =
    Boolean(search) ||
    updateStatus !== 'all' ||
    complianceStatus !== 'all' ||
    deploymentGroup !== 'all' ||
    osVersion !== 'all';

  const sortHeader = (key: string, label: string, className: string) => (
    <th className={className} aria-sort={sort.key === key ? (sort.dir === 'asc' ? 'ascending' : 'descending') : undefined}>
      <button
        type="button"
        onClick={() => setSort({ key, dir: sort.key === key && sort.dir === 'asc' ? 'desc' : 'asc' })}
        className="inline-flex items-center gap-1 text-left font-medium hover:underline hover:text-slate-900 dark:hover:text-slate-100"
      >
        {label}
        {sort.key === key && <span aria-hidden="true">{sort.dir === 'asc' ? '▲' : '▼'}</span>}
      </button>
    </th>
  );

  const firstRow = filteredCount === 0 ? 0 : (page - 1) * pageSize + 1;
  const lastRow = Math.min(page * pageSize, filteredCount);
  const pageButtonClass =
    'px-2.5 py-1 rounded border border-slate-300 dark:border-slate-700 font-medium hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-40';

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-slate-900 dark:text-slate-100">
            Device Inventory &amp; Update Status
          </h1>
          <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
            Showing <span className="font-mono tabular-nums font-medium">{filteredCount}</span> of{' '}
            <span className="font-mono tabular-nums font-medium">{totalCount}</span> Windows endpoints enrolled in Intune
          </p>
        </div>
        <button
          type="button"
          onClick={() => onExportCsv({ search, updateStatus, complianceStatus, deploymentGroup, osVersion })}
          className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0"
        >
          <Download className="w-3.5 h-3.5" />
          Export Inventory CSV
        </button>
      </div>

      {/* Filter Toolbar */}
      <div className="p-3.5 rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 flex flex-wrap items-center gap-3">
        <div className="relative flex-1 min-w-[220px]">
          <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search hostname, Device ID, user, department, or build..."
            className="w-full pl-8 pr-3 py-1.5 text-xs rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:border-sky-600"
          />
        </div>

        <select
          value={updateStatus}
          onChange={(e) => setUpdateStatus(e.target.value)}
          aria-label="Filter by update status"
          className="px-2.5 py-1.5 text-xs rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-800 dark:text-slate-200 focus:outline-none focus:border-sky-600"
        >
          <option value="all">Update Status: All</option>
          <option value="Up to date">Up to date</option>
          <option value="Pending restart">Pending restart</option>
          <option value="Downloading">Downloading</option>
          <option value="Pending install">Pending install</option>
          <option value="Failed">Failed</option>
          <option value="Stale (>90d)">Stale (&gt;90d)</option>
          <option value="Unknown">Unknown</option>
        </select>

        <select
          value={complianceStatus}
          onChange={(e) => setComplianceStatus(e.target.value)}
          aria-label="Filter by compliance status"
          className="px-2.5 py-1.5 text-xs rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-800 dark:text-slate-200 focus:outline-none focus:border-sky-600"
        >
          <option value="all">Compliance: All</option>
          <option value="Compliant">Compliant</option>
          <option value="In grace period">In grace period</option>
          <option value="Non-compliant">Non-compliant</option>
          <option value="Unknown">Unknown</option>
        </select>

        <select
          value={deploymentGroup}
          onChange={(e) => setDeploymentGroup(e.target.value)}
          aria-label="Filter by deployment group"
          className="px-2.5 py-1.5 text-xs rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-800 dark:text-slate-200 focus:outline-none focus:border-sky-600"
        >
          <option value="all">Group: All</option>
          <option value="Pilot">Pilot</option>
          <option value="Production">Production</option>
          <option value="Critical Systems">Critical Systems</option>
          <option value="Unassigned">Unassigned</option>
        </select>

        <select
          value={osVersion}
          onChange={(e) => setOsVersion(e.target.value)}
          aria-label="Filter by Windows version"
          className="px-2.5 py-1.5 text-xs rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-800 dark:text-slate-200 focus:outline-none focus:border-sky-600"
        >
          <option value="all">OS Version: All</option>
          <option value="25H2">25H2</option>
          <option value="24H2">24H2</option>
          <option value="23H2">23H2</option>
          <option value="22H2">22H2</option>
          <option value="Unknown">Unknown</option>
        </select>

        {hasFilters && (
          <button
            type="button"
            onClick={resetFilters}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white whitespace-nowrap"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            Reset
          </button>
        )}
      </div>

      {/* Data Table */}
      <div className="rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 overflow-hidden">
        {error ? (
          <div className="p-6 text-center text-sm text-red-700 dark:text-red-400">{error}</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 text-xs font-medium text-slate-600 dark:text-slate-400">
                  {sortHeader('deviceName', 'Device Name & ID', 'py-2.5 px-2 xl:px-3')}
                  {sortHeader('assignedUser', 'Assigned User', 'hidden md:table-cell py-2.5 px-2 xl:px-3')}
                  {sortHeader('osBuild', 'Windows Edition / Version', 'hidden md:table-cell py-2.5 px-2 xl:px-3')}
                  {sortHeader('deploymentGroup', 'Deployment Ring', 'hidden md:table-cell py-2.5 px-2 xl:px-3')}
                  {sortHeader('lastCheckIn', 'Last Check-In', 'hidden md:table-cell py-2.5 px-2 xl:px-3')}
                  {sortHeader('updateStatus', 'Update Status', 'py-2.5 px-2 xl:px-3')}
                  {sortHeader('complianceStatus', 'Compliance', 'hidden md:table-cell py-2.5 px-2 xl:px-3')}
                  <th className="py-2.5 px-2 xl:px-3 text-right whitespace-nowrap">
                    <span className="sr-only 2xl:not-sr-only">Details</span>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
                {loading ? (
                  [1, 2, 3, 4, 5, 6].map((n) => (
                    <tr key={n} className="h-11">
                      <td colSpan={8} className="px-4 py-2">
                        <div className="h-4 bg-slate-100 dark:bg-slate-800 rounded animate-pulse" />
                      </td>
                    </tr>
                  ))
                ) : devices.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="py-10 px-4 text-center text-slate-500 dark:text-slate-400">
                      <p className="text-sm font-medium text-slate-700 dark:text-slate-300">No matching Windows devices found</p>
                      <p className="text-xs mt-1">Adjust your search keywords or reset active filters to inspect all endpoints.</p>
                      {hasFilters && (
                        <button
                          type="button"
                          onClick={resetFilters}
                          className="mt-3 px-3 py-1.5 text-xs font-medium text-white bg-sky-700 hover:bg-sky-800 rounded"
                        >
                          Clear Filters
                        </button>
                      )}
                    </td>
                  </tr>
                ) : (
                  devices.map((device) => (
                    <tr
                      key={device.id}
                      onClick={() => setSelectedDevice(device)}
                      className="hover:bg-slate-50 dark:hover:bg-slate-800/50 cursor-pointer transition-colors"
                    >
                      <td className="py-2.5 px-2 xl:px-3 whitespace-nowrap">
                        <div className="font-medium text-slate-900 dark:text-slate-100">{device.deviceName}</div>
                        <div className="text-[11px] font-mono text-slate-500 dark:text-slate-400">{device.deviceId}</div>
                        <div className="md:hidden text-[11px] text-slate-500 dark:text-slate-400">{device.assignedUser}</div>
                      </td>
                      <td className="hidden md:table-cell py-2.5 px-2 xl:px-3 2xl:whitespace-nowrap">
                        <div className="text-slate-900 dark:text-slate-100">{device.assignedUser}</div>
                        <div className="text-[11px] text-slate-500 dark:text-slate-400">{device.department}</div>
                      </td>
                      <td className="hidden md:table-cell py-2.5 px-2 xl:px-3 2xl:whitespace-nowrap">
                        <div className="text-slate-900 dark:text-slate-100">
                          {device.windowsEdition} &middot; {device.windowsVersion}
                        </div>
                        <div className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                          Build {device.osBuild} <span className="block 2xl:inline">(Target {device.targetVersion})</span>
                        </div>
                      </td>
                      <td className="hidden md:table-cell py-2.5 px-2 xl:px-3 whitespace-nowrap text-slate-700 dark:text-slate-300">
                        {device.deploymentGroup}
                      </td>
                      <td className="hidden md:table-cell py-2.5 px-2 xl:px-3 whitespace-nowrap font-mono tabular-nums text-slate-600 dark:text-slate-400">
                        {device.lastCheckIn ? (
                          <>
                            {new Date(device.lastCheckIn).toLocaleString('en-GB', {
                              month: 'short',
                              day: '2-digit',
                              hour: '2-digit',
                              minute: '2-digit',
                            })}
                            {device.daysSinceCheckIn !== null && device.daysSinceCheckIn > 0 && (
                              <div className="text-[11px] text-amber-700 dark:text-amber-400">
                                {device.daysSinceCheckIn}d ago
                              </div>
                            )}
                          </>
                        ) : (
                          <span className="text-slate-400 dark:text-slate-500">Unknown</span>
                        )}
                      </td>
                      <td className="py-2.5 px-2 xl:px-3 whitespace-nowrap">
                        <UpdateStatusText value={device.updateStatus} />
                        {device.lastErrorCode && (
                          <div className="text-[11px] font-mono text-red-700 dark:text-red-400 mt-0.5">
                            {device.lastErrorCode}
                          </div>
                        )}
                      </td>
                      <td className="hidden md:table-cell py-2.5 px-2 xl:px-3 whitespace-nowrap">
                        <ComplianceText value={device.complianceStatus} />
                      </td>
                      <td className="py-2.5 px-2 xl:px-3 text-right whitespace-nowrap">
                        <span className="inline-flex items-center gap-0.5 text-sky-700 dark:text-sky-400 font-medium">
                          <span className="hidden 2xl:inline">Inspect</span>
                          <ChevronRight className="w-3.5 h-3.5" />
                        </span>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Pagination */}
      {!error && (
        <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-slate-600 dark:text-slate-400">
          <span className="font-mono tabular-nums">
            {firstRow}-{lastRow} of {filteredCount}
          </span>
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={pageSize}
              onChange={(e) => setPageSize(Number(e.target.value))}
              aria-label="Rows per page"
              className="px-2 py-1 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950"
            >
              {[25, 50, 100].map((size) => (
                <option key={size} value={size}>
                  {size} per page
                </option>
              ))}
            </select>
            <button
              type="button"
              disabled={loading || page <= 1}
              onClick={() => setPageState({ viewKey, page: page - 1 })}
              className={pageButtonClass}
            >
              Previous
            </button>
            <span className="font-mono tabular-nums">
              Page {page} / {totalPages}
            </span>
            <button
              type="button"
              disabled={loading || page >= totalPages}
              onClick={() => setPageState({ viewKey, page: page + 1 })}
              className={pageButtonClass}
            >
              Next
            </button>
          </div>
        </div>
      )}

      {/* Slide-over Device Inspector Drawer */}
      {selectedDevice && (
        <div
          className="fixed inset-0 z-50 flex justify-end bg-slate-950/40 backdrop-blur-[1px]"
          role="dialog"
          aria-modal="true"
          aria-labelledby="device-drawer-title"
        >
          <div className="w-full max-w-xl h-full bg-white dark:bg-slate-900 border-l border-slate-200 dark:border-slate-800 flex flex-col shadow-xl overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-start justify-between gap-4">
              <div className="flex items-center gap-3 min-w-0">
                <div className="p-2 rounded bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 shrink-0">
                  <Laptop className="w-5 h-5" />
                </div>
                <div className="min-w-0">
                  <h2 id="device-drawer-title" className="text-base font-semibold text-slate-900 dark:text-slate-100 truncate">
                    {selectedDevice.deviceName}
                  </h2>
                  <div className="text-xs font-mono text-slate-500 dark:text-slate-400 truncate">
                    {selectedDevice.deviceId} &middot; {selectedDevice.userPrincipalName}
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setSelectedDevice(null)}
                className="p-1.5 text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100 rounded"
                aria-label="Close device details"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-5 space-y-5 text-xs">
              {/* Error Diagnostic Alert */}
              {selectedDevice.lastErrorCode && (
                <div className="p-3.5 rounded bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 space-y-1">
                  <div className="flex items-center gap-1.5 font-semibold text-red-800 dark:text-red-300">
                    <AlertCircle className="w-4 h-4 shrink-0" />
                    <span>Windows Update Error {selectedDevice.lastErrorCode}</span>
                  </div>
                  <p className="text-red-700 dark:text-red-300/90 leading-relaxed">
                    {selectedDevice.lastErrorMessage}
                  </p>
                </div>
              )}

              {/* Metadata Specification Grid */}
              <div className="grid grid-cols-2 gap-x-4 gap-y-3 pb-4 border-b border-slate-200 dark:border-slate-800">
                <div>
                  <div className="text-slate-500 dark:text-slate-400">Assigned User</div>
                  <div className="font-medium text-slate-900 dark:text-slate-100 mt-0.5">{selectedDevice.assignedUser}</div>
                </div>
                <div>
                  <div className="text-slate-500 dark:text-slate-400">Department</div>
                  <div className="font-medium text-slate-900 dark:text-slate-100 mt-0.5">{selectedDevice.department}</div>
                </div>
                <div>
                  <div className="text-slate-500 dark:text-slate-400">Operating System</div>
                  <div className="font-medium text-slate-900 dark:text-slate-100 mt-0.5">
                    {selectedDevice.windowsEdition} {selectedDevice.windowsVersion}
                  </div>
                </div>
                <div>
                  <div className="text-slate-500 dark:text-slate-400">OS Build / Target</div>
                  <div className="font-mono tabular-nums font-medium text-slate-900 dark:text-slate-100 mt-0.5">
                    {selectedDevice.osBuild} &rarr; {selectedDevice.targetVersion}
                  </div>
                </div>
                <div>
                  <div className="text-slate-500 dark:text-slate-400">Update Status</div>
                  <div className="mt-1">
                    <UpdateStatusText value={selectedDevice.updateStatus} />
                  </div>
                </div>
                <div>
                  <div className="text-slate-500 dark:text-slate-400">Compliance State</div>
                  <div className="mt-1">
                    <ComplianceText value={selectedDevice.complianceStatus} />
                  </div>
                </div>
                <div>
                  <div className="text-slate-500 dark:text-slate-400">Assigned Update Ring</div>
                  <div className="font-medium text-slate-900 dark:text-slate-100 mt-0.5">{selectedDevice.ringName}</div>
                </div>
                <div>
                  <div className="text-slate-500 dark:text-slate-400">Entra ID Device ID</div>
                  <div className="font-mono text-slate-900 dark:text-slate-100 mt-0.5">{selectedDevice.azureAdDeviceId}</div>
                </div>
                <div>
                  <div className="text-slate-500 dark:text-slate-400">BitLocker Encryption</div>
                  <div className="font-medium text-slate-900 dark:text-slate-100 mt-0.5 flex items-center gap-1">
                    {selectedDevice.bitLockerStatus === 'Encrypted' ? (
                      <>
                        <ShieldCheck className="w-3.5 h-3.5 text-emerald-600" />
                        <span>Encrypted</span>
                      </>
                    ) : selectedDevice.bitLockerStatus === 'Not Encrypted' ? (
                      <>
                        <ShieldAlert className="w-3.5 h-3.5 text-red-600" />
                        <span>Not Encrypted</span>
                      </>
                    ) : (
                      <>
                        <HelpCircle className="w-3.5 h-3.5 text-slate-500" />
                        <span>Unknown</span>
                      </>
                    )}
                  </div>
                </div>
                <div>
                  <div className="text-slate-500 dark:text-slate-400">Windows 11 Readiness</div>
                  <div className="font-medium text-slate-900 dark:text-slate-100 mt-0.5">
                    {selectedDevice.hardwareReadiness?.status ?? 'Unknown'}
                  </div>
                </div>
              </div>

              {/* Hardware Readiness Assessment */}
              {selectedDevice.hardwareReadiness && (
                <div className="p-3.5 rounded bg-slate-50 dark:bg-slate-950/60 border border-slate-200 dark:border-slate-800 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-slate-900 dark:text-slate-100">
                      Windows 11 Hardware Readiness Assessment
                    </span>
                    <span className="text-[11px] text-slate-500 dark:text-slate-400">
                      {selectedDevice.hardwareReadiness.assessmentSource}
                    </span>
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px]">
                    <div>
                      <div className="text-slate-500 dark:text-slate-400">TPM</div>
                      <div className="font-medium text-slate-800 dark:text-slate-200">
                        {selectedDevice.hardwareReadiness.tpmStatus}
                      </div>
                    </div>
                    <div>
                      <div className="text-slate-500 dark:text-slate-400">Secure Boot</div>
                      <div className="font-medium text-slate-800 dark:text-slate-200">
                        {selectedDevice.hardwareReadiness.secureBootStatus}
                      </div>
                    </div>
                    <div>
                      <div className="text-slate-500 dark:text-slate-400">CPU</div>
                      <div className="font-medium text-slate-800 dark:text-slate-200">
                        {selectedDevice.hardwareReadiness.cpuCompatible === true
                          ? 'Compatible'
                          : selectedDevice.hardwareReadiness.cpuCompatible === false
                          ? 'Unsupported'
                          : 'Unknown'}
                      </div>
                    </div>
                    <div>
                      <div className="text-slate-500 dark:text-slate-400">RAM / Storage</div>
                      <div className="font-mono text-slate-800 dark:text-slate-200">
                        {selectedDevice.hardwareReadiness.ramGb !== null
                          ? `${selectedDevice.hardwareReadiness.ramGb} GB`
                          : 'N/A'}{' '}
                        /{' '}
                        {selectedDevice.hardwareReadiness.storageFreeGb !== null
                          ? `${selectedDevice.hardwareReadiness.storageFreeGb} GB`
                          : 'N/A'}
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {/* Device Update History */}
              <div>
                <h3 className="text-xs font-semibold text-slate-900 dark:text-slate-100 mb-3">
                  Device Update Installation History
                </h3>
                <div className="divide-y divide-slate-100 dark:divide-slate-800 border border-slate-200 dark:border-slate-800 rounded">
                  {selectedDevice.updateHistory.map((item) => (
                    <div key={item.id} className="p-3 flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="font-mono font-semibold text-slate-900 dark:text-slate-100">
                            {item.kbNumber}
                          </span>
                          <span className="text-slate-400">&middot;</span>
                          <span className="text-slate-500 dark:text-slate-400">{item.category}</span>
                        </div>
                        <div className="text-slate-700 dark:text-slate-300 mt-0.5">{item.title}</div>
                        <div className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400 mt-1">
                          {new Date(item.installedAt).toLocaleString('en-GB')}
                          {item.errorCode ? ` · Error ${item.errorCode}` : ''}
                        </div>
                      </div>
                      <UpdateStatusText value={item.result} />
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
