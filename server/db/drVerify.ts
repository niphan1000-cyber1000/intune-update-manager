import path from 'path';
import { Pool } from 'pg';
import { fileURLToPath } from 'url';
import { discoverMigrations } from './migrate.ts';

const __filename = fileURLToPath(import.meta.url);

export interface DrVerificationOptions {
  targetDatabaseUrl?: string;
  poolOverride?: Pool;
  maxRpoMinutes?: number;
  maxRtoSeconds?: number;
  restoreDurationSeconds?: number | null;
}

export interface DrTableCheck {
  table: string;
  accessible: boolean;
  rowCount: number;
}

export interface DrVerificationResult {
  passed: boolean;
  verifiedAt: string;
  migrationsHealthy: boolean;
  appliedMigrationsCount: number;
  pendingMigrations: string[];
  checksumMismatches: string[];
  tables: DrTableCheck[];
  latestTelemetryTimestamp: string | null;
  rpoMinutes: number;
  maxRpoMinutes: number;
  rpoCompliant: boolean;
  restoreDurationSeconds: number | null;
  maxRtoSeconds: number;
  rtoCompliant: boolean;
  failures: string[];
}

const CRITICAL_TABLES = [
  'deployment_groups',
  'update_rings',
  'managed_devices',
  'change_requests',
  'audit_logs',
  'audit_logs_archive',
] as const;

/**
 * R2.5: Verifies a restored PostgreSQL database's schema integrity, migration checksums,
 * critical table accessibility, and RPO/RTO SLA compliance.
 */
export async function verifyRestoredDatabase(
  options: DrVerificationOptions = {}
): Promise<DrVerificationResult> {
  const maxRpoMinutes = Math.max(1, options.maxRpoMinutes ?? 15);
  const maxRtoSeconds = Math.max(10, options.maxRtoSeconds ?? 1800);
  const restoreDurationSeconds = options.restoreDurationSeconds ?? null;

  const connStr = options.targetDatabaseUrl ?? process.env.DATABASE_URL ?? '';
  if (!options.poolOverride && !connStr.trim()) {
    throw new Error('DATABASE_URL or targetDatabaseUrl is required for DR restore verification.');
  }

  const shouldClose = !options.poolOverride;
  const pool =
    options.poolOverride ??
    new Pool({
      connectionString: connStr,
      max: 3,
      connectionTimeoutMillis: 10_000,
    });

  const failures: string[] = [];

  try {
    // 1. Validate schema_migrations exists and matches disk checksums with zero pending
    const diskMigrations = discoverMigrations();
    const regRes = await pool.query<{ exists: boolean }>(
      `SELECT to_regclass('public.schema_migrations') IS NOT NULL AS exists`
    );

    const appliedMap = new Map<string, string>();
    if (!regRes.rows[0]?.exists) {
      failures.push('schema_migrations table does not exist in restored database.');
    } else {
      const migRes = await pool.query<{ version: string; checksum_sha256: string }>(
        `SELECT version, checksum_sha256 FROM schema_migrations ORDER BY version ASC`
      );
      for (const row of migRes.rows) {
        appliedMap.set(row.version, row.checksum_sha256.trim());
      }
    }

    const pendingMigrations: string[] = [];
    const checksumMismatches: string[] = [];

    for (const m of diskMigrations) {
      const applied = appliedMap.get(m.version);
      if (!applied) {
        pendingMigrations.push(m.filename);
      } else if (applied !== m.checksumSha256) {
        checksumMismatches.push(m.filename);
      }
    }

    if (pendingMigrations.length > 0) {
      failures.push(`Pending unapplied migrations: ${pendingMigrations.join(', ')}`);
    }
    if (checksumMismatches.length > 0) {
      failures.push(`Migration checksum mismatches: ${checksumMismatches.join(', ')}`);
    }

    const migrationsHealthy =
      Boolean(regRes.rows[0]?.exists) &&
      pendingMigrations.length === 0 &&
      checksumMismatches.length === 0;

    // 2. Verify all critical system-of-record tables exist and are queryable
    const tables: DrTableCheck[] = [];
    for (const table of CRITICAL_TABLES) {
      try {
        const res = await pool.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM ${table}`);
        tables.push({
          table,
          accessible: true,
          rowCount: Number(res.rows[0]?.cnt || '0'),
        });
      } catch {
        tables.push({ table, accessible: false, rowCount: 0 });
        failures.push(`Critical table unavailable: ${table}`);
      }
    }

    // 3. Evaluate RPO data freshness based on latest audit or sync timestamp
    const freshnessRes = await pool.query<{ latest_ts: Date | null }>(
      `SELECT GREATEST(
         (SELECT MAX(occurred_at) FROM audit_logs),
         (SELECT MAX(synced_from_graph_at) FROM managed_devices),
         (SELECT MAX(started_at) FROM graph_sync_jobs)
       ) AS latest_ts`
    );

    const latestTs = freshnessRes.rows[0]?.latest_ts ?? null;
    const latestTelemetryTimestamp = latestTs ? new Date(latestTs).toISOString() : null;
    const rpoMinutes = latestTs
      ? Math.max(0, Number(((Date.now() - new Date(latestTs).getTime()) / 60_000).toFixed(2)))
      : 0;

    const rpoCompliant = rpoMinutes <= maxRpoMinutes;
    if (!rpoCompliant) {
      failures.push(`RPO threshold exceeded: ${rpoMinutes}m > ${maxRpoMinutes}m`);
    }

    const rtoCompliant =
      restoreDurationSeconds === null || restoreDurationSeconds <= maxRtoSeconds;
    if (!rtoCompliant) {
      failures.push(`RTO threshold exceeded: ${restoreDurationSeconds}s > ${maxRtoSeconds}s`);
    }

    return {
      passed: failures.length === 0,
      verifiedAt: new Date().toISOString(),
      migrationsHealthy,
      appliedMigrationsCount: appliedMap.size,
      pendingMigrations,
      checksumMismatches,
      tables,
      latestTelemetryTimestamp,
      rpoMinutes,
      maxRpoMinutes,
      rpoCompliant,
      restoreDurationSeconds,
      maxRtoSeconds,
      rtoCompliant,
      failures,
    };
  } finally {
    if (shouldClose) {
      await pool.end().catch(() => undefined);
    }
  }
}

function parseNumericArg(flag: string): number | undefined {
  const match = process.argv.find((a) => a.startsWith(`${flag}=`));
  if (!match) return undefined;
  const parsed = Number(match.split('=')[1]);
  return Number.isFinite(parsed) ? parsed : undefined;
}

// Match on the file name: esbuild merges modules into server.mjs, where an import.meta.url comparison is true for all of them.
const isEntryFile = /^drVerify\.(ts|js)$/.test(path.basename(process.argv[1] || ''));
if (isEntryFile) {
  verifyRestoredDatabase({
    maxRpoMinutes: parseNumericArg('--max-rpo-minutes'),
    maxRtoSeconds: parseNumericArg('--max-rto-seconds'),
    restoreDurationSeconds: parseNumericArg('--restore-seconds') ?? null,
  })
    .then((result) => {
      console.log(JSON.stringify(result, null, 2));
      process.exit(result.passed ? 0 : 1);
    })
    .catch((err) => {
      console.error('DR restore verification failed:', err instanceof Error ? err.message : err);
      process.exit(1);
    });
}
