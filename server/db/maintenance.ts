import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import zlib from 'zlib';
import { closePool, getPool, isDatabaseConfigured } from './pool.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface RetentionReport {
  sessionsDeleted: number;
  oidcStatesDeleted: number;
  distributedLocksDeleted: number;
  authLockoutsDeleted: number;
  rateLimitBucketsDeleted: number;
  auditLogsArchived: number;
  archiveLogsExportedAndPurged: number;
  systemEventsDeleted: number;
  archiveExportPath: string | null;
}

function writeColdArchiveFile(rows: Record<string, unknown>[]): string {
  const archiveDir = path.resolve(process.env.ARCHIVE_DIR || './archives');
  fs.mkdirSync(archiveDir, { recursive: true, mode: 0o700 });

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const jsonl = rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
  const gzipped = zlib.gzipSync(Buffer.from(jsonl, 'utf8'));

  const encryptionKey = (process.env.BACKUP_ENCRYPTION_KEY || '').trim();
  let outputBuffer: Buffer = gzipped;
  let ext = 'jsonl.gz';

  if (encryptionKey) {
    const salt = crypto.randomBytes(16);
    const key = crypto.scryptSync(encryptionKey, salt, 32);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([cipher.update(gzipped), cipher.final()]);
    const authTag = cipher.getAuthTag();
    outputBuffer = Buffer.concat([Buffer.from('IUMARC01', 'utf8'), salt, iv, authTag, encrypted]);
    ext = 'jsonl.gz.enc';
  }

  const outPath = path.join(archiveDir, `audit_archive_${stamp}.${ext}`);
  fs.writeFileSync(outPath, outputBuffer, { mode: 0o600 });

  const sha256 = crypto.createHash('sha256').update(outputBuffer).digest('hex');
  fs.writeFileSync(`${outPath}.sha256`, `${sha256}  ${path.basename(outPath)}\n`, { mode: 0o600 });

  return outPath;
}

/**
 * R2.3: Atomic Data Retention & Audit Cold-Archiving Maintenance
 * - Moves aged audit_logs into audit_logs_archive without losing audit history.
 * - Exports aged audit_logs_archive rows to compressed/encrypted cold JSONL files before purging.
 * - Cleans expired sessions, OIDC states, distributed locks, and aged system events.
 * - Records every run in retention_runs.
 */
export async function runDataRetentionMaintenance(): Promise<RetentionReport> {
  const report: RetentionReport = {
    sessionsDeleted: 0,
    oidcStatesDeleted: 0,
    distributedLocksDeleted: 0,
    authLockoutsDeleted: 0,
    rateLimitBucketsDeleted: 0,
    auditLogsArchived: 0,
    archiveLogsExportedAndPurged: 0,
    systemEventsDeleted: 0,
    archiveExportPath: null,
  };

  if (!isDatabaseConfigured()) return report;
  const pool = getPool();
  if (!pool) return report;

  const auditHotDays = Math.max(30, Number(process.env.AUDIT_LOG_RETENTION_DAYS || 365));
  const auditArchiveDays = Math.max(auditHotDays + 30, Number(process.env.AUDIT_ARCHIVE_DAYS || 2555));
  const eventRetentionDays = Math.max(7, Number(process.env.SYSTEM_EVENT_RETENTION_DAYS || 90));

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const sessRes = await client.query(
      `DELETE FROM user_sessions WHERE expires_at <= NOW() OR (revoked_at IS NOT NULL AND revoked_at < NOW() - INTERVAL '7 days')`
    );
    report.sessionsDeleted = sessRes.rowCount ?? 0;

    const oidcRes = await client.query(`DELETE FROM oidc_auth_states WHERE expires_at <= NOW()`);
    report.oidcStatesDeleted = oidcRes.rowCount ?? 0;

    const lockRes = await client.query(`DELETE FROM distributed_locks WHERE expires_at <= NOW()`);
    report.distributedLocksDeleted = lockRes.rowCount ?? 0;

    const lockoutRes = await client.query(
      `DELETE FROM auth_lockouts
       WHERE (locked_until IS NOT NULL AND locked_until <= NOW())
          OR (locked_until IS NULL AND last_failure_at < NOW() - INTERVAL '1 hour')`
    );
    report.authLockoutsDeleted = lockoutRes.rowCount ?? 0;

    const rlRes = await client.query(`DELETE FROM rate_limit_buckets WHERE reset_at <= NOW()`);
    report.rateLimitBucketsDeleted = rlRes.rowCount ?? 0;

    // Step 1: Copy aged hot audit records into cold archive table before deleting from audit_logs
    const moveRes = await client.query(
      `INSERT INTO audit_logs_archive (
         id, occurred_at, actor_name, actor_email, actor_role, action,
         target_type, target_name, result, details, source_ip, correlation_id, data_source, prev_hash, entry_hash
       )
       SELECT id, occurred_at, actor_name, actor_email, actor_role, action,
              target_type, target_name, result, details, source_ip, correlation_id, data_source, prev_hash, entry_hash
       FROM audit_logs
       WHERE occurred_at < NOW() - ($1::int * INTERVAL '1 day')
       ON CONFLICT (id) DO NOTHING`,
      [auditHotDays]
    );
    await client.query(
      `DELETE FROM audit_logs WHERE occurred_at < NOW() - ($1::int * INTERVAL '1 day')`,
      [auditHotDays]
    );
    report.auditLogsArchived = moveRes.rowCount ?? 0;

    // Step 2: Export & purge records exceeding cold archive retention window
    const expiredArchiveRes = await client.query<{
      id: string;
      occurred_at: Date;
      actor_name: string;
      actor_email: string;
      actor_role: string;
      action: string;
      target_type: string;
      target_name: string;
      result: string;
      details: string;
      source_ip: string | null;
      correlation_id: string | null;
      data_source: string;
      archived_at: Date;
    }>(
      `SELECT id, occurred_at, actor_name, actor_email, actor_role, action,
              target_type, target_name, result, details, source_ip, correlation_id, data_source, archived_at
       FROM audit_logs_archive
       WHERE occurred_at < NOW() - ($1::int * INTERVAL '1 day')
       ORDER BY occurred_at ASC
       LIMIT 50000`,
      [auditArchiveDays]
    );

    if (expiredArchiveRes.rows.length > 0) {
      report.archiveExportPath = writeColdArchiveFile(expiredArchiveRes.rows);
      const idsToPurge = expiredArchiveRes.rows.map((r) => r.id);
      const purgeRes = await client.query(
        `DELETE FROM audit_logs_archive WHERE id = ANY($1::text[])`,
        [idsToPurge]
      );
      report.archiveLogsExportedAndPurged = purgeRes.rowCount ?? expiredArchiveRes.rows.length;
    }

    const eventRes = await client.query(
      `DELETE FROM system_events WHERE created_at < NOW() - ($1::int * INTERVAL '1 day')`,
      [eventRetentionDays]
    );
    report.systemEventsDeleted = eventRes.rowCount ?? 0;

    await client.query(
      `INSERT INTO retention_runs (
         audit_archived_count, archive_purged_count, sessions_deleted, oidc_states_deleted,
         distributed_locks_deleted, system_events_deleted, archive_export_path, status
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,'Succeeded')`,
      [
        report.auditLogsArchived,
        report.archiveLogsExportedAndPurged,
        report.sessionsDeleted,
        report.oidcStatesDeleted,
        report.distributedLocksDeleted,
        report.systemEventsDeleted,
        report.archiveExportPath,
      ]
    );

    await client.query('COMMIT');
    return report;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

// Match on the file name: esbuild merges modules into server.mjs, where an import.meta.url comparison is true for all of them.
const isEntryFile = /^maintenance\.(ts|js)$/.test(path.basename(process.argv[1] || ''));
if (isEntryFile) {
  runDataRetentionMaintenance()
    .then(async (res) => {
      console.log(JSON.stringify({ level: 'info', task: 'data-retention-maintenance', ...res }));
      await closePool();
      process.exit(0);
    })
    .catch(async (err) => {
      console.error('Maintenance failed:', err);
      await closePool();
      process.exit(1);
    });
}
