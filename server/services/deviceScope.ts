import type { DeviceScope, ManagedWindowsDevice, SessionUser } from '../types.ts';

/**
 * Per-user limit on which devices are visible. No scope means every device. An empty list means none.
 * Devices without a category ("Unassigned") or without a deployment group never match a limit.
 */

const clean = (values: unknown): string[] | undefined =>
  Array.isArray(values)
    ? [...new Set(values.filter((v): v is string => typeof v === 'string').map((v) => v.trim()).filter(Boolean))]
    : undefined;

/** Reads a stored or submitted scope. A scope that is present but unreadable limits to nothing rather than to everything. */
export function normalizeDeviceScope(value: unknown): DeviceScope | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'object' || Array.isArray(value)) return { categories: [] };
  const raw = value as Record<string, unknown>;
  const categories = clean(raw.categories);
  const groupIds = clean(raw.groupIds);
  // A scope object that names no usable limit (`{}`, unknown keys, unreadable lists) limits to nothing.
  // Only null or undefined means "no limit", so an empty form submission can never widen access.
  if (categories === undefined && groupIds === undefined) return { categories: [] };
  return { ...(categories !== undefined && { categories }), ...(groupIds !== undefined && { groupIds }) };
}

/** The Global Update Administrator role cannot be limited. */
export function activeDeviceScope(user: Pick<SessionUser, 'role' | 'deviceScope'> | undefined): DeviceScope | null {
  if (!user || user.role === 'Global Update Administrator') return null;
  // Re-read here so a malformed value can only ever narrow access, never widen it.
  return normalizeDeviceScope(user.deviceScope);
}

export function isScopeLimited(user: Pick<SessionUser, 'role' | 'deviceScope'> | undefined): boolean {
  return activeDeviceScope(user) !== null;
}

function isInScope(device: ManagedWindowsDevice, scope: DeviceScope): boolean {
  if (scope.categories) {
    const category = device.department.trim().toLowerCase();
    const allowed = scope.categories.some((c) => c.toLowerCase() === category);
    if (!category || category === 'unassigned' || !allowed) return false;
  }
  if (scope.groupIds) {
    if (!device.deploymentGroupId || !scope.groupIds.includes(device.deploymentGroupId)) return false;
  }
  return true;
}

export function scopeDevices(
  devices: ManagedWindowsDevice[],
  user: Pick<SessionUser, 'role' | 'deviceScope'> | undefined
): ManagedWindowsDevice[] {
  const scope = activeDeviceScope(user);
  return scope ? devices.filter((d) => isInScope(d, scope)) : devices;
}
