import path from 'path';
import { fileURLToPath } from 'url';
import { closePool, getPool, isDatabaseConfigured } from './pool.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface RetentionReport {
  sessionsDeleted: number;
  oidcStatesDeleted: number;
  auditLogsArchivedDeleted: number;
  systemEventsDeleted: number;
}

/**
 * Purges expired ephemeral auth states/sessions and enforces configurable data retention
 * for historical system events and aged audit records (default 365 days).
 */
export async function runDataRetentionMaintenance(): Promise<RetentionReport> {
  const report: RetentionReport = {
    sessionsDeleted: 0,
    oidcStatesDeleted: 0,
    auditLogsArchivedDeleted: 0,
    systemEventsDeleted: 0,
  };

  if (!isDatabaseConfigured()) return report;
  const pool = getPool();
  if (!pool) return report;

  const auditRetentionDays = Math.max(30, Number(process.env.AUDIT_LOG_RETENTION_DAYS || 365));
  const eventRetentionDays = Math.max(7, Number(process.env.SYSTEM_EVENT_RETENTION_DAYS || 90));

  const sessRes = await pool.query(
    `DELETE FROM user_sessions WHERE expires_at <= NOW() OR (revoked_at IS NOT NULL AND revoked_at < NOW() - INTERVAL '7 days')`
  );
  report.sessionsDeleted = sessRes.rowCount ?? 0;

  const oidcRes = await pool.query(`DELETE FROM oidc_auth_states WHERE expires_at <= NOW()`);
  report.oidcStatesDeleted = oidcRes.rowCount ?? 0;

  const auditRes = await pool.query(
    `DELETE FROM audit_logs WHERE occurred_at < NOW() - ($1::text || ' days')::interval`,
    [String(auditRetentionDays)]
  );
  report.auditLogsArchivedDeleted = auditRes.rowCount ?? 0;

  const eventRes = await pool.query(
    `DELETE FROM system_events WHERE created_at < NOW() - ($1::text || ' days')::interval`,
    [String(eventRetentionDays)]
  );
  report.systemEventsDeleted = eventRes.rowCount ?? 0;

  return report;
}

const isEntryFile =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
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
