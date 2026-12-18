import {
  Bell,
  FileBarChart2,
  Laptop,
  Layers,
  LayoutDashboard,
  Lock,
  Menu,
  Moon,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Sun,
  Unlock,
  X,
} from 'lucide-react';
import React, { useCallback, useEffect, useState } from 'react';
import type { SessionUser, SystemSettings } from '../server/types';
import { AdministrationView } from './components/AdministrationView';
import { ComplianceView } from './components/ComplianceView';
import { DashboardView } from './components/DashboardView';
import { DeploymentGroupsView } from './components/DeploymentGroupsView';
import { DeviceInventoryView } from './components/DeviceInventoryView';
import { NotificationsView } from './components/NotificationsView';
import { ReportsView } from './components/ReportsView';
import { UpdatePoliciesView } from './components/UpdatePoliciesView';
import {
  apiClient,
  ApiError,
  type ApiMeta,
  type DashboardOverviewResponse,
} from './services/apiClient';

type NavModule =
  | 'dashboard'
  | 'devices'
  | 'policies'
  | 'groups'
  | 'compliance'
  | 'reports'
  | 'notifications'
  | 'admin';

const MODULE_LABELS: Record<NavModule, { title: string; section: string }> = {
  dashboard: { title: 'Dashboard', section: 'Monitoring' },
  devices: { title: 'Device Inventory', section: 'Monitoring' },
  compliance: { title: 'Compliance', section: 'Monitoring' },
  policies: { title: 'Update Policies', section: 'Update Management' },
  groups: { title: 'Deployment Groups', section: 'Update Management' },
  reports: { title: 'Reports', section: 'Update Management' },
  notifications: { title: 'Notifications', section: 'Operations' },
  admin: { title: 'Administration', section: 'Operations' },
};

/** The page is kept in location.hash so reload, Back and shared links work. */
function moduleFromHash(): NavModule {
  const name = window.location.hash.slice(1);
  return Object.prototype.hasOwnProperty.call(MODULE_LABELS, name) ? (name as NavModule) : 'dashboard';
}

export function App() {
  const [darkMode, setDarkMode] = useState<boolean>(() => {
    try {
      return localStorage.getItem('intune-um-theme') === 'dark';
    } catch {
      return false;
    }
  });

  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [activeModule, setActiveModule] = useState<NavModule>(moduleFromHash);

  useEffect(() => {
    const onHashChange = () => setActiveModule(moduleFromHash());
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);
  const [deviceFilterPreset, setDeviceFilterPreset] = useState<
    { updateStatus?: string; complianceStatus?: string; deploymentGroup?: string } | undefined
  >(undefined);

  const [sessionUser, setSessionUser] = useState<SessionUser | null>(null);
  const [apiMeta, setApiMeta] = useState<ApiMeta | null>(null);
  const [dashboardData, setDashboardData] = useState<DashboardOverviewResponse | null>(null);
  const [dashboardLoading, setDashboardLoading] = useState(true);
  const [unreadNotifications, setUnreadNotifications] = useState<number>(3);
  const [bootError, setBootError] = useState<string | null>(null);
  const [requiresEntraSignIn, setRequiresEntraSignIn] = useState(false);

  // Sync Tailwind v4 .dark class on <html>
  useEffect(() => {
    document.documentElement.classList.toggle('dark', darkMode);
    try {
      localStorage.setItem('intune-um-theme', darkMode ? 'dark' : 'light');
    } catch {
      // ignore storage errors in restricted iframes
    }
  }, [darkMode]);

  const loadDashboard = useCallback(async () => {
    setDashboardLoading(true);
    try {
      const overview = await apiClient.getDashboardOverview();
      setDashboardData(overview);
      setApiMeta(overview.meta);
      setUnreadNotifications(overview.kpis.activeAlertsCount);
    } finally {
      setDashboardLoading(false);
    }
  }, []);

  const establishSession = useCallback(async () => {
    try {
      setBootError(null);
      setRequiresEntraSignIn(false);
      // 1. Check if already signed in via Entra ID HttpOnly cookie
      try {
        const existing = await apiClient.getSession();
        setSessionUser(existing.user);
        setApiMeta(existing.meta);
        await loadDashboard();
        return;
      } catch {
        // Not signed in yet; try least-privilege demo preview session if permitted
      }

      const loginRes = await apiClient.demoLogin();
      setSessionUser(loginRes.user);
      setApiMeta(loginRes.meta);
      await loadDashboard();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'DEMO_AUTH_DISABLED') {
        setRequiresEntraSignIn(true);
      } else {
        setBootError(err instanceof Error ? err.message : 'Unable to connect to Intune Update Manager backend.');
      }
    }
  }, [loadDashboard]);

  useEffect(() => {
    establishSession();
  }, [establishSession]);

  const handleNavigate = (
    tab: string,
    presetFilter?: { updateStatus?: string; complianceStatus?: string; deploymentGroup?: string }
  ) => {
    const target = tab as NavModule;
    if (target === 'devices') {
      setDeviceFilterPreset(presetFilter);
    }
    setActiveModule(target);
    window.location.hash = target;
    setMobileNavOpen(false);
  };

  const handleSettingsChanged = (settings: SystemSettings) => {
    setApiMeta((prev) => (prev ? { ...prev, readOnlyDemoMode: settings.readOnlyDemoMode } : prev));
    loadDashboard();
  };

  const navGroups: Array<{
    heading: string;
    items: Array<{ id: NavModule; label: string; icon: React.ComponentType<{ className?: string }>; badge?: number }>;
  }> = [
    {
      heading: 'Monitoring',
      items: [
        { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
        { id: 'devices', label: 'Device Inventory', icon: Laptop },
        { id: 'compliance', label: 'Compliance', icon: ShieldCheck },
      ],
    },
    {
      heading: 'Update Management',
      items: [
        { id: 'policies', label: 'Update Policies', icon: SlidersHorizontal },
        { id: 'groups', label: 'Deployment Groups', icon: Layers },
        { id: 'reports', label: 'Reports', icon: FileBarChart2 },
      ],
    },
    {
      heading: 'Operations',
      items: [
        { id: 'notifications', label: 'Notifications', icon: Bell, badge: unreadNotifications },
        { id: 'admin', label: 'Administration', icon: Settings },
      ],
    },
  ];

  const readOnlyActive = apiMeta?.readOnlyDemoMode ?? true;

  if (requiresEntraSignIn) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-slate-950 p-6">
        <div className="max-w-md w-full p-6 rounded border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 space-y-4">
          <div className="flex items-center gap-2.5">
            <span className="w-8 h-8 rounded bg-sky-700 text-white flex items-center justify-center shrink-0">
              <ShieldCheck className="w-4 h-4" />
            </span>
            <div>
              <h1 className="text-base font-semibold text-slate-900 dark:text-slate-100">Intune Update Manager</h1>
              <p className="text-xs text-slate-500 dark:text-slate-400">Single-Tenant Enterprise Authentication</p>
            </div>
          </div>
          <p className="text-xs text-slate-600 dark:text-slate-400">
            Demo access is disabled in production mode. Sign in with your Microsoft Entra ID organizational account to continue.
          </p>
          <a
            href="/api/auth/entra/login"
            className="inline-flex items-center justify-center w-full px-4 py-2 text-xs font-medium text-white bg-sky-700 hover:bg-sky-800 rounded"
          >
            Sign In with Microsoft Entra ID
          </a>
        </div>
      </div>
    );
  }

  if (bootError) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-slate-950 p-6">
        <div className="max-w-md w-full p-6 rounded border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 space-y-3">
          <h1 className="text-base font-semibold text-slate-900 dark:text-slate-100">Connection Error</h1>
          <p className="text-xs text-slate-600 dark:text-slate-400">{bootError}</p>
          <button
            type="button"
            onClick={() => establishSession()}
            className="px-4 py-2 text-xs font-medium text-white bg-sky-700 hover:bg-sky-800 rounded"
          >
            Retry Connection
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen flex bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100">
      {/* Mobile Sidebar Overlay */}
      {mobileNavOpen && (
        <div
          className="fixed inset-0 z-40 bg-slate-950/50 lg:hidden"
          onClick={() => setMobileNavOpen(false)}
          aria-hidden="true"
        />
      )}

      {/* Left Enterprise Sidebar */}
      <aside
        className={`fixed lg:sticky top-0 left-0 z-40 h-screen w-60 shrink-0 bg-white dark:bg-slate-900 border-r border-slate-200 dark:border-slate-800 flex flex-col transition-transform duration-150 ${
          mobileNavOpen ? 'translate-x-0' : '-translate-x-full lg:translate-x-0'
        }`}
      >
        <div className="h-14 px-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2 shrink-0">
          <button
            type="button"
            onClick={() => handleNavigate('dashboard')}
            className="flex items-center gap-2.5 text-left min-w-0"
          >
            <span className="w-7 h-7 rounded bg-sky-700 text-white flex items-center justify-center shrink-0">
              <ShieldCheck className="w-4 h-4" />
            </span>
            <span className="font-display text-sm font-bold tracking-tight text-slate-900 dark:text-slate-100 truncate whitespace-nowrap">
              Intune Update Manager
            </span>
          </button>
          <button
            type="button"
            onClick={() => setMobileNavOpen(false)}
            className="p-1 text-slate-500 lg:hidden"
            aria-label="Close navigation menu"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <nav className="flex-1 overflow-y-auto py-4 px-2.5 space-y-5" aria-label="Primary navigation">
          {navGroups.map((group) => (
            <div key={group.heading}>
              <div className="px-2.5 mb-1.5 text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                {group.heading}
              </div>
              <div className="space-y-0.5">
                {group.items.map((item) => {
                  const Icon = item.icon;
                  const active = activeModule === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => handleNavigate(item.id)}
                      className={`w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded text-xs font-medium transition-colors whitespace-nowrap ${
                        active
                          ? 'bg-sky-50 dark:bg-sky-950/60 text-sky-800 dark:text-sky-300'
                          : 'text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800/70'
                      }`}
                    >
                      <span className="flex items-center gap-2.5 min-w-0">
                        <Icon
                          className={`w-4 h-4 shrink-0 ${
                            active ? 'text-sky-700 dark:text-sky-400' : 'text-slate-500 dark:text-slate-400'
                          }`}
                        />
                        <span className="truncate">{item.label}</span>
                      </span>
                      {typeof item.badge === 'number' && item.badge > 0 && (
                        <span className="font-mono tabular-nums text-[11px] font-semibold text-red-700 dark:text-red-400">
                          {item.badge}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </nav>

        {/* Bottom Authenticated Principal Info & Elevation Link */}
        {sessionUser && (
          <div className="p-3 border-t border-slate-200 dark:border-slate-800 space-y-1.5 text-xs shrink-0">
            <div className="font-medium text-slate-900 dark:text-slate-100 truncate">
              {sessionUser.displayName}
            </div>
            <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
              {sessionUser.role}
            </div>
            {sessionUser.role === 'Compliance Auditor' && apiMeta?.demoModeAllowed && (
              <button
                type="button"
                onClick={() => handleNavigate('admin')}
                className="text-[11px] font-medium text-sky-700 dark:text-sky-400 hover:underline text-left"
              >
                Elevate / Claim Sandbox Admin &rarr;
              </button>
            )}
          </div>
        )}
      </aside>

      {/* Main Content Workspace */}
      <div className="flex-1 min-w-0 flex flex-col">
        <header className="sticky top-0 z-30 h-14 px-4 lg:px-6 bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-4 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              className="p-1.5 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 rounded lg:hidden"
              aria-label="Open navigation menu"
            >
              <Menu className="w-4 h-4" />
            </button>
            <div className="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400 truncate whitespace-nowrap">
              <span className="hidden sm:inline">{MODULE_LABELS[activeModule].section}</span>
              <span className="hidden sm:inline text-slate-300 dark:text-slate-700">/</span>
              <span className="font-semibold text-slate-900 dark:text-slate-100">
                {MODULE_LABELS[activeModule].title}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-4 shrink-0">
            <button
              type="button"
              onClick={() => handleNavigate('admin')}
              className="hidden md:inline-flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-300 hover:text-sky-700 dark:hover:text-sky-400 whitespace-nowrap"
              title="Manage Read-Only safeguard, Sync Health, and Microsoft Graph configuration"
            >
              {readOnlyActive ? (
                <Lock className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
              ) : (
                <Unlock className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
              )}
              <span>
                {apiMeta?.dataSource === 'microsoft-graph-live'
                  ? 'Live Graph'
                  : apiMeta?.dataSource === 'graph-disconnected'
                    ? 'Graph Disconnected'
                    : 'Mock Demo Data'}{' '}
                &middot; {readOnlyActive ? 'Read-Only' : 'Sandbox Write'}
              </span>
            </button>

            <button
              type="button"
              onClick={() => setDarkMode((d) => !d)}
              className="p-1.5 rounded border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
              aria-label={darkMode ? 'Switch to light mode' : 'Switch to dark mode'}
              title={darkMode ? 'Switch to light mode' : 'Switch to dark mode'}
            >
              {darkMode ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
            </button>
          </div>
        </header>

        {/* Transparent Data Source & Freshness Banner */}
        {apiMeta && apiMeta.dataSource === 'graph-disconnected' && (
          <div className="px-4 lg:px-6 py-2 bg-amber-50 dark:bg-amber-950/40 border-b border-amber-200 dark:border-amber-800 flex flex-wrap items-center justify-between gap-2 text-xs text-amber-900 dark:text-amber-200">
            <span>
              <strong>Live Microsoft Graph Disconnected:</strong>{' '}
              {apiMeta.disclaimer}
            </span>
            <button
              type="button"
              onClick={() => handleNavigate('admin')}
              className="font-medium text-amber-900 dark:text-amber-100 underline whitespace-nowrap"
            >
              Configure &amp; Probe Graph &rarr;
            </button>
          </div>
        )}

        {apiMeta && apiMeta.dataSource === 'mock-demo' && (
          <div className="px-4 lg:px-6 py-2 bg-slate-100 dark:bg-slate-900/80 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600 dark:text-slate-400">
            <span>
              <strong className="text-slate-800 dark:text-slate-200">Phase 1 Demonstration Dataset:</strong>{' '}
              Simulated Windows fleet data &middot; Storage:{' '}
              <span className="font-mono">{apiMeta.storageMode}</span>
              {apiMeta.lastSyncedAt && (
                <> &middot; Last sync: <span className="font-mono">{new Date(apiMeta.lastSyncedAt).toLocaleTimeString('en-GB')}</span></>
              )}
            </span>
            <button
              type="button"
              onClick={() => handleNavigate('admin')}
              className="font-medium text-sky-700 dark:text-sky-400 hover:underline whitespace-nowrap"
            >
              View Entra ID, Sync &amp; RBAC Status &rarr;
            </button>
          </div>
        )}

        <main className="flex-1 p-4 lg:p-6 max-w-[1600px] w-full mx-auto">
          {/* Pages load their own data, so none of them may mount before the session exists. */}
          {sessionUser && sessionUser.role !== 'Global Update Administrator' && sessionUser.deviceScope && (
            <div className="mb-4 p-3 rounded border border-sky-200 dark:border-sky-800 bg-sky-50 dark:bg-sky-950/30 text-xs text-sky-900 dark:text-sky-200">
              <strong>Limited view.</strong> This account sees only part of the fleet and has read-only access. Totals,
              reports and exports cover your devices only.
            </div>
          )}
          {!sessionUser && <p className="text-xs text-slate-500 dark:text-slate-400">Signing in&hellip;</p>}

          {activeModule === 'dashboard' && sessionUser && (
            <DashboardView
              data={dashboardData}
              loading={dashboardLoading}
              darkMode={darkMode}
              onRefresh={loadDashboard}
              onNavigate={handleNavigate}
            />
          )}

          {activeModule === 'devices' && sessionUser && (
            <DeviceInventoryView
              initialFilters={deviceFilterPreset}
              onExportCsv={(filters) => apiClient.downloadReport('inventory', 'csv', filters)}
            />
          )}

          {activeModule === 'policies' && sessionUser && (
            <UpdatePoliciesView
              userRole={sessionUser.role}
              currentUserEmail={sessionUser.email}
              readOnlyDemoMode={readOnlyActive}
              dataSource={apiMeta?.dataSource}
              onDataChanged={loadDashboard}
            />
          )}

          {activeModule === 'groups' && sessionUser && (
            <DeploymentGroupsView
              userRole={sessionUser.role}
              readOnlyDemoMode={readOnlyActive}
              onDataChanged={loadDashboard}
            />
          )}

          {activeModule === 'compliance' && sessionUser && <ComplianceView />}

          {activeModule === 'reports' && sessionUser && <ReportsView onAuditChanged={loadDashboard} />}

          {activeModule === 'notifications' && sessionUser && (
            <NotificationsView
              onNavigate={handleNavigate}
              onCountChange={setUnreadNotifications}
            />
          )}

          {activeModule === 'admin' && sessionUser && (
            <AdministrationView
              sessionUser={sessionUser}
              onSettingsChanged={handleSettingsChanged}
              onSessionElevated={(newUser) => {
                setSessionUser(newUser);
                loadDashboard();
              }}
            />
          )}
        </main>
      </div>
    </div>
  );
}

export default App;
