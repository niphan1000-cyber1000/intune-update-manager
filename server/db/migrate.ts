import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { mockStore } from '../data/mockIntuneStore.ts';
import { closePool, getPool, isDatabaseConfigured } from './pool.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MIGRATIONS_DIR =
  [
    path.join(__dirname, 'migrations'),
    path.join(__dirname, 'server', 'db', 'migrations'),
    path.resolve(process.cwd(), 'server', 'db', 'migrations'),
  ].find((dir) => fs.existsSync(dir)) ?? path.join(__dirname, 'migrations');

let migrationPromise: Promise<boolean> | null = null;

export interface MigrationDescriptor {
  version: string;
  filename: string;
  filePath: string;
  sql: string;
  checksumSha256: string;
}

export interface MigrationStatusEntry {
  version: string;
  filename: string;
  checksumSha256: string;
  applied: boolean;
  appliedAt: string | null;
  executionMs: number | null;
  checksumMatch: boolean;
}

export function discoverMigrations(): MigrationDescriptor[] {
  if (!fs.existsSync(MIGRATIONS_DIR)) {
    throw new Error(`Migrations directory not found: ${MIGRATIONS_DIR}`);
  }
  const files = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => /^\d+_.*\.sql$/i.test(f))
    .sort((a, b) => a.localeCompare(b, 'en'));

  return files.map((filename) => {
    const filePath = path.join(MIGRATIONS_DIR, filename);
    const sql = fs.readFileSync(filePath, 'utf8');
    const version = filename.replace(/\.sql$/i, '');
    const checksumSha256 = crypto.createHash('sha256').update(sql, 'utf8').digest('hex');
    return { version, filename, filePath, sql, checksumSha256 };
  });
}

export async function getMigrationStatus(): Promise<{
  configured: boolean;
  migrations: MigrationStatusEntry[];
  pendingCount: number;
  checksumMismatches: string[];
}> {
  const local = discoverMigrations();
  if (!isDatabaseConfigured()) {
    return {
      configured: false,
      migrations: local.map((m) => ({
        version: m.version,
        filename: m.filename,
        checksumSha256: m.checksumSha256,
        applied: false,
        appliedAt: null,
        executionMs: null,
        checksumMatch: true,
      })),
      pendingCount: local.length,
      checksumMismatches: [],
    };
  }

  const pool = getPool();
  if (!pool) {
    throw new Error('Failed to initialize PostgreSQL pool for migration status check.');
  }

  const tableExistsRes = await pool.query<{ exists: boolean }>(
    `SELECT to_regclass('public.schema_migrations') IS NOT NULL AS exists`
  );
  const appliedMap = new Map<string, { checksum: string; appliedAt: string; executionMs: number }>();

  if (tableExistsRes.rows[0]?.exists) {
    const rowsRes = await pool.query<{
      version: string;
      checksum_sha256: string;
      applied_at: Date;
      execution_ms: number;
    }>(`SELECT version, checksum_sha256, applied_at, execution_ms FROM schema_migrations ORDER BY version ASC`);
    for (const r of rowsRes.rows) {
      appliedMap.set(r.version, {
        checksum: r.checksum_sha256.trim(),
        appliedAt: new Date(r.applied_at).toISOString(),
        executionMs: r.execution_ms,
      });
    }
  }

  const checksumMismatches: string[] = [];
  const entries: MigrationStatusEntry[] = local.map((m) => {
    const rec = appliedMap.get(m.version);
    const checksumMatch = rec ? rec.checksum === m.checksumSha256 : true;
    if (rec && !checksumMatch) {
      checksumMismatches.push(m.filename);
    }
    return {
      version: m.version,
      filename: m.filename,
      checksumSha256: m.checksumSha256,
      applied: Boolean(rec),
      appliedAt: rec?.appliedAt ?? null,
      executionMs: rec?.executionMs ?? null,
      checksumMatch,
    };
  });

  return {
    configured: true,
    migrations: entries,
    pendingCount: entries.filter((e) => !e.applied).length,
    checksumMismatches,
  };
}

/**
 * Applies versioned SQL migrations idempotently using PostgreSQL advisory locks and SHA-256 checksum validation.
 * In mock mode (INTUNE_DATA_SOURCE !== 'graph'), seeds baseline demonstration entities once if empty.
 */
export async function ensureDatabaseSchema(options?: { required?: boolean; force?: boolean }): Promise<boolean> {
  const required = options?.required ?? (process.env.NODE_ENV || '').toLowerCase() === 'production';
  if (!isDatabaseConfigured()) {
    if (required) {
      throw new Error('PostgreSQL migration aborted: DATABASE_URL is required in production.');
    }
    return false;
  }
  if (migrationPromise && !options?.force) return migrationPromise;

  migrationPromise = (async () => {
    const pool = getPool();
    if (!pool) {
      if (required) {
        throw new Error('PostgreSQL migration aborted: failed to initialize database pool.');
      }
      return false;
    }

    const migrations = discoverMigrations();
    const client = await pool.connect();

    try {
      await client.query('BEGIN');
      // Prevent concurrent migrations across horizontally scaled instances
      await client.query('SELECT pg_advisory_xact_lock(74219011)');

      await client.query(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          version         VARCHAR(64) PRIMARY KEY,
          filename        VARCHAR(255) NOT NULL,
          checksum_sha256 CHAR(64) NOT NULL,
          execution_ms    INT NOT NULL DEFAULT 0,
          applied_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);

      const existingRes = await client.query<{ version: string; checksum_sha256: string }>(
        'SELECT version, checksum_sha256 FROM schema_migrations'
      );
      const appliedChecksums = new Map(
        existingRes.rows.map((r) => [r.version, r.checksum_sha256.trim()])
      );

      for (const mig of migrations) {
        const prevChecksum = appliedChecksums.get(mig.version);
        if (prevChecksum) {
          if (prevChecksum !== mig.checksumSha256) {
            throw new Error(
              `Migration checksum mismatch for ${mig.filename}: applied=${prevChecksum}, disk=${mig.checksumSha256}. Create a new migration instead of editing applied files.`
            );
          }
          continue;
        }

        const startedMs = Date.now();
        await client.query(mig.sql);
        const executionMs = Date.now() - startedMs;

        await client.query(
          `INSERT INTO schema_migrations (version, filename, checksum_sha256, execution_ms)
           VALUES ($1, $2, $3, $4)`,
          [mig.version, mig.filename, mig.checksumSha256, executionMs]
        );
      }

      // Seed demo records ONLY if non-live mode, non-production, and tables are freshly created
      const isProd = (process.env.NODE_ENV || '').toLowerCase() === 'production';
      const isGraphMode = (process.env.INTUNE_DATA_SOURCE || 'mock').toLowerCase() === 'graph';
      const { rows: groupCountRows } = await client.query<{ cnt: string }>('SELECT COUNT(*)::text AS cnt FROM deployment_groups');
      const isEmpty = Number(groupCountRows[0]?.cnt || '0') === 0;

      if (!isProd && !isGraphMode && isEmpty) {
        for (const grp of mockStore.deploymentGroups) {
          await client.query(
            `INSERT INTO deployment_groups (id, entra_group_id, name, tier, description, ring_id, ring_name, maintenance_window, owner_email)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (id) DO NOTHING`,
            [grp.id, grp.entraGroupId, grp.name, grp.tier, grp.description, grp.ringId, grp.ringName, grp.maintenanceWindow, grp.ownerEmail]
          );
        }

        for (const ring of mockStore.updateRings) {
          await client.query(
            `INSERT INTO update_rings (
               id, name, description, api_plane, deployment_group, assigned_group_id,
               quality_update_deferral_days, feature_update_deferral_days, deadline_quality_days,
               deadline_feature_days, grace_period_days, auto_restart_behavior,
               active_hours_start, active_hours_end, allow_windows11_upgrade, status, modified_by, updated_at
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
             ON CONFLICT (id) DO NOTHING`,
            [
              ring.id,
              ring.name,
              ring.description,
              ring.apiPlane,
              ring.deploymentGroup,
              ring.assignedGroupId,
              ring.qualityUpdateDeferralDays,
              ring.featureUpdateDeferralDays,
              ring.deadlineForQualityUpdatesDays,
              ring.deadlineForFeatureUpdatesDays,
              ring.gracePeriodDays,
              ring.autoRestartBehavior,
              ring.activeHoursStart,
              ring.activeHoursEnd,
              ring.allowWindows11Upgrade,
              ring.status,
              ring.modifiedBy,
              new Date(ring.lastModified),
            ]
          );
        }

        for (const fp of mockStore.featurePolicies) {
          await client.query(
            `INSERT INTO feature_update_policies (
               id, name, description, api_plane, target_version, rollout_mode, offer_start_date,
               offer_interval_days, devices_per_offer, assigned_group_id, deployment_group, status,
               succeeded_count, in_progress_count, failed_count, updated_at
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
             ON CONFLICT (id) DO NOTHING`,
            [
              fp.id,
              fp.name,
              fp.description,
              fp.apiPlane,
              fp.targetVersion,
              fp.rolloutMode,
              fp.offerStartDate,
              fp.offerIntervalDays ?? null,
              fp.devicesPerOffer ?? null,
              fp.assignedGroupId,
              fp.deploymentGroup,
              fp.status,
              fp.succeededCount,
              fp.inProgressCount,
              fp.failedCount,
              new Date(fp.lastModified),
            ]
          );
        }

        for (const qp of mockStore.qualityPolicies) {
          await client.query(
            `INSERT INTO quality_update_policies (
               id, name, description, api_plane, release_id, kb_article, expedite_enabled,
               days_until_forced_reboot, assigned_group_id, deployment_group, status,
               installed_count, pending_count, failed_count, updated_at
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
             ON CONFLICT (id) DO NOTHING`,
            [
              qp.id,
              qp.name,
              qp.description,
              qp.apiPlane,
              qp.releaseId,
              qp.kbArticle,
              qp.expediteEnabled,
              qp.daysUntilForcedReboot,
              qp.assignedGroupId,
              qp.deploymentGroup,
              qp.status,
              qp.installedCount,
              qp.pendingCount,
              qp.failedCount,
              new Date(qp.lastModified),
            ]
          );
        }

        for (const dp of mockStore.driverPolicies) {
          await client.query(
            `INSERT INTO driver_update_policies (
               id, name, description, api_plane, approval_method, deferral_days,
               assigned_group_id, deployment_group, approved_drivers_count, pending_review_count, status, updated_at
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
             ON CONFLICT (id) DO NOTHING`,
            [
              dp.id,
              dp.name,
              dp.description,
              dp.apiPlane,
              dp.approvalMethod,
              dp.deferralDays,
              dp.assignedGroupId,
              dp.deploymentGroup,
              dp.approvedDriversCount,
              dp.pendingReviewCount,
              dp.status,
              new Date(dp.lastModified),
            ]
          );
        }

        for (const dev of mockStore.devices) {
          await client.query(
            `INSERT INTO managed_devices (
               id, intune_device_id, azure_ad_device_id, device_name, assigned_user, user_principal_name,
               department, windows_edition, windows_version, os_build, target_version, last_check_in,
               days_since_check_in, update_status, compliance_status, security_state, deployment_group_id,
               deployment_group, ring_name, pending_updates_count, last_error_code, last_error_message,
               bitlocker_encrypted, bitlocker_status, windows11_eligible, win11_eligibility_status, hardware_readiness_json
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27::jsonb)
             ON CONFLICT (id) DO NOTHING`,
            [
              dev.id,
              dev.deviceId,
              dev.azureAdDeviceId,
              dev.deviceName,
              dev.assignedUser,
              dev.userPrincipalName,
              dev.department,
              dev.windowsEdition,
              dev.windowsVersion,
              dev.osBuild,
              dev.targetVersion,
              dev.lastCheckIn ? new Date(dev.lastCheckIn) : null,
              dev.daysSinceCheckIn,
              dev.updateStatus,
              dev.complianceStatus,
              dev.securityState,
              dev.deploymentGroupId || null,
              dev.deploymentGroup,
              dev.ringName,
              dev.pendingUpdatesCount,
              dev.lastErrorCode ?? null,
              dev.lastErrorMessage ?? null,
              dev.bitLockerEncrypted,
              dev.bitLockerStatus,
              dev.windows11Eligible,
              dev.hardwareReadiness.status,
              JSON.stringify(dev.hardwareReadiness),
            ]
          );

          for (const h of dev.updateHistory) {
            await client.query(
              `INSERT INTO device_update_history (id, device_id, kb_number, title, category, installed_at, result, error_code)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO NOTHING`,
              [h.id, dev.id, h.kbNumber, h.title, h.category, new Date(h.installedAt), h.result, h.errorCode ?? null]
            );
          }
        }

        for (const member of mockStore.rbacMembers) {
          await client.query(
            `INSERT INTO rbac_assignments (id, entra_object_id, display_name, email, role, department, mfa_enabled, last_sign_in)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO NOTHING`,
            [
              member.id,
              member.entraObjectId,
              member.displayName,
              member.email,
              member.role,
              member.department,
              member.mfaEnabled,
              new Date(member.lastSignIn),
            ]
          );
        }

        for (const alert of mockStore.notifications) {
          await client.query(
            `INSERT INTO operational_alerts (id, severity, category, title, message, affected_count, created_at, acknowledged, recommended_action, related_module)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (id) DO NOTHING`,
            [
              alert.id,
              alert.severity,
              alert.category,
              alert.title,
              alert.message,
              alert.affectedCount,
              new Date(alert.createdAt),
              alert.acknowledged,
              alert.recommendedAction,
              alert.relatedModule,
            ]
          );
        }

        await client.query(
          `INSERT INTO system_settings (key, settings_json) VALUES ('global', $1::jsonb) ON CONFLICT (key) DO NOTHING`,
          [JSON.stringify(mockStore.settings)]
        );
      }

      await client.query('COMMIT');
      return true;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      const msg = err instanceof Error ? err.message : String(err);
      console.error('[Database Migration Error]', msg);
      migrationPromise = null;
      if (required) {
        throw new Error(`PostgreSQL schema migration failed: ${msg}`);
      }
      return false;
    } finally {
      client.release();
    }
  })();

  return migrationPromise;
}

export async function verifySchemaUpToDate(): Promise<{
  ok: boolean;
  configured: boolean;
  pendingCount: number;
  checksumMismatches: string[];
  reason?: string;
}> {
  const status = await getMigrationStatus();
  if (!status.configured) {
    return {
      ok: false,
      configured: false,
      pendingCount: status.pendingCount,
      checksumMismatches: status.checksumMismatches,
      reason: 'DATABASE_URL is not configured.',
    };
  }
  if (status.checksumMismatches.length > 0) {
    return {
      ok: false,
      configured: true,
      pendingCount: status.pendingCount,
      checksumMismatches: status.checksumMismatches,
      reason: `Migration checksum mismatch detected: ${status.checksumMismatches.join(', ')}`,
    };
  }
  if (status.pendingCount > 0) {
    return {
      ok: false,
      configured: true,
      pendingCount: status.pendingCount,
      checksumMismatches: [],
      reason: `${status.pendingCount} pending database migration(s) must be applied by the Migration Job before API startup.`,
    };
  }
  return {
    ok: true,
    configured: true,
    pendingCount: 0,
    checksumMismatches: [],
  };
}

// Match on the file name: esbuild merges modules into server.mjs, where an import.meta.url comparison is true for all of them.
const isEntryFile = /^migrate\.(ts|js|mjs)$/.test(path.basename(process.argv[1] || ''));
if (isEntryFile) {
  if (process.argv.includes('--status')) {
    getMigrationStatus()
      .then(async (status) => {
        console.log(JSON.stringify(status, null, 2));
        await closePool();
        process.exit(status.checksumMismatches.length > 0 ? 1 : 0);
      })
      .catch(async (err) => {
        console.error('Migration status failed:', err instanceof Error ? err.message : err);
        await closePool();
        process.exit(1);
      });
  } else if (process.argv.includes('--verify-only')) {
    verifySchemaUpToDate()
      .then(async (res) => {
        console.log(JSON.stringify(res, null, 2));
        await closePool();
        process.exit(res.ok ? 0 : 1);
      })
      .catch(async (err) => {
        console.error('Schema verification failed:', err instanceof Error ? err.message : err);
        await closePool();
        process.exit(1);
      });
  } else {
    const requireDb =
      process.argv.includes('--require-db') || (process.env.NODE_ENV || '').toLowerCase() === 'production';
    ensureDatabaseSchema({ required: requireDb })
      .then(async (ok) => {
        if (!ok && requireDb) {
          console.error('Migration failed: DATABASE_URL is required.');
          await closePool();
          process.exit(1);
        }
        console.log(ok ? 'PostgreSQL versioned migrations complete.' : 'Skipped: DATABASE_URL not configured.');
        await closePool();
        process.exit(0);
      })
      .catch(async (err) => {
        console.error('Migration failed:', err instanceof Error ? err.message : err);
        await closePool();
        process.exit(1);
      });
  }
}
