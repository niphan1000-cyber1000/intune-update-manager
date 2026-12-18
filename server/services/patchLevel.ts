/**
 * Graph managedDevice has no Windows Update status. Patch level is derived instead by comparing the
 * device's OS build with the security revisions published in the Windows Update catalog (/beta).
 * This can only say whether the latest due update is installed, never Downloading / Pending restart / Failed.
 */

/** A security update counts as due this many days after release (matches the dashboard wording). */
export const PATCH_GRACE_DAYS = 3;

export const QUALITY_CATALOG_PATH =
  "/admin/windows/updates/catalog/entries?$filter=isof('microsoft.graph.windowsUpdates.qualityUpdateCatalogEntry')" +
  '&$expand=microsoft.graph.windowsUpdates.qualityUpdateCatalogEntry/productRevisions' +
  '&$orderby=releaseDateTime desc&$top=20';

export interface RawQualityCatalogEntry {
  qualityUpdateClassification?: string;
  releaseDateTime?: string;
  productRevisions?: Array<{
    releaseDateTime?: string;
    isHotpatchUpdate?: boolean;
    osBuild?: { buildNumber?: number; updateBuildRevision?: number };
  }>;
}

export interface RequiredRevision {
  /** Lowest revision that counts as patched through the regular cumulative update. */
  minimum: number;
  /** Hotpatch revisions of the same release; hotpatched devices report exactly one of these. */
  hotpatch: number[];
}

/** Keyed by build number, e.g. 22631. */
export type RequiredRevisions = Map<number, RequiredRevision>;

export function buildRequiredRevisions(entries: RawQualityCatalogEntry[], now = Date.now()): RequiredRevisions {
  const dueBefore = now - PATCH_GRACE_DAYS * 24 * 60 * 60 * 1000;
  const latest = new Map<number, { day: string; regular: number[]; hotpatch: number[] }>();

  for (const entry of entries) {
    if (entry.qualityUpdateClassification !== 'security') continue; // optional previews are never required
    for (const revision of entry.productRevisions ?? []) {
      const released = revision.releaseDateTime || entry.releaseDateTime || '';
      const { buildNumber, updateBuildRevision } = revision.osBuild ?? {};
      if (!(Date.parse(released) <= dueBefore) || !buildNumber || !updateBuildRevision) continue;

      const day = released.slice(0, 10);
      let group = latest.get(buildNumber);
      if (!group || day > group.day) {
        group = { day, regular: [], hotpatch: [] };
        latest.set(buildNumber, group);
      }
      if (day === group.day) {
        (revision.isHotpatchUpdate ? group.hotpatch : group.regular).push(updateBuildRevision);
      }
    }
  }

  return new Map(
    [...latest].map(([build, { regular, hotpatch }]) => [
      build,
      { minimum: Math.max(...(regular.length ? regular : hotpatch)), hotpatch },
    ])
  );
}

/** osBuild is the Graph osVersion, e.g. "10.0.22631.4890". */
export function evaluatePatchLevel(
  osBuild: string,
  required: RequiredRevisions
): 'Up to date' | 'Pending install' | 'Unknown' {
  const match = /^\d+\.\d+\.(\d+)\.(\d+)$/.exec(osBuild.trim());
  const target = match && required.get(Number(match[1]));
  if (!match || !target) return 'Unknown';
  const revision = Number(match[2]);
  return revision >= target.minimum || target.hotpatch.includes(revision) ? 'Up to date' : 'Pending install';
}
