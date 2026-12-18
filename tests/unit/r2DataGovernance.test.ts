import fs from 'fs';
import os from 'os';
import path from 'path';
import type { Pool, PoolClient } from 'pg';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApiApp } from '../../server.ts';
import { verifyRestoredDatabase } from '../../server/db/drVerify.ts';
import { runDataRetentionMaintenance } from '../../server/db/maintenance.ts';
import { discoverMigrations, ensureDatabaseSchema, getMigrationStatus } from '../../server/db/migrate.ts';
import * as poolModule from '../../server/db/pool.ts';
import { repository } from '../../server/db/repository.ts';
import { createSessionForUser, ROLE_SCOPES } from '../../server/middleware/auth.ts';

describe('R2 Data Governance Suite (R2.1 – R2.5)', () => {
  const envBackup = { ...process.env };
  const tempDirs: string[] = [];

  beforeEach(() => {
    vi.restoreAllMocks();
    repository._setPreviewAuditHookForTest(null);
  });

  afterEach(() => {
    repository._setPreviewAuditHookForTest(null);
    for (const dir of tempDirs.splice(0, tempDirs.length)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    for (const key of Object.keys(process.env)) {
      if (!(key in envBackup)) delete process.env[key];
    }
    Object.assign(process.env, envBackup);
  });

  it('R2.1: rolls back policy/settings mutation cleanly if transactional audit write fails (HTTP + Repository)', async () => {
    process.env.INTUNE_DATA_SOURCE = 'mock';
    delete process.env.DATABASE_URL;

    const app = createApiApp();
    const adminSession = await createSessionForUser({
      id: 'usr-r21-admin',
      displayName: 'R2.1 Admin',
      email: 'r21@contoso.com',
      role: 'Global Update Administrator',
      tenantName: 'Test',
      tenantId: 't1',
      authMode: 'entra-id-oauth',
      scopes: ROLE_SCOPES['Global Update Administrator'],
    });

    const initialSettings = await repository.getSystemSettings();
    const initialAuditCount = (await repository.listAuditLogs()).length;

    // Force audit write to throw inside transaction
    repository._setPreviewAuditHookForTest(() => {
      throw new Error('Simulated audit constraint failure');
    });

    const patchRes = await request(app)
      .patch('/api/system/settings')
      .set('Authorization', `Bearer ${adminSession.token}`)
      .send({ staleDeviceThresholdDays: 42 });

    expect(patchRes.status).toBe(500);

    // Settings & audit trail must remain completely unchanged due to rollback
    const afterSettings = await repository.getSystemSettings();
    expect(afterSettings.staleDeviceThresholdDays).toBe(initialSettings.staleDeviceThresholdDays);
    expect((await repository.listAuditLogs()).length).toBe(initialAuditCount);

    // Verify PostgreSQL PoolClient transaction sequence: BEGIN -> mutation -> INSERT INTO audit_logs -> ROLLBACK
    process.env.DATABASE_URL = 'postgres://user:pass@localhost:5432/testdb';
    const executedSql: string[] = [];
    let released = false;
    const fakeClient = {
      query: vi.fn(async (sql: string) => {
        executedSql.push(sql);
        if (sql.includes('INSERT INTO audit_logs')) {
          throw new Error('disk full during audit_logs insert');
        }
        return { rows: [], rowCount: 1 };
      }),
      release: vi.fn(() => {
        released = true;
      }),
    } as unknown as PoolClient;

    vi.spyOn(poolModule, 'getPool').mockReturnValue({
      connect: vi.fn(async () => fakeClient),
    } as unknown as Pool);

    await expect(
      repository.withAuditTransaction(async (tx) => {
        await tx?.query(`UPDATE system_settings SET updated_at = NOW() WHERE key = 'global'`);
        return {
          result: true,
          audit: {
            entry: {
              id: 'aud-pg-fail',
              timestamp: new Date().toISOString(),
              actorName: 'Admin',
              actorEmail: 'admin@contoso.com',
              actorRole: 'Global Update Administrator',
              action: 'Test',
              targetType: 'System Setting',
              targetName: 'Test',
              result: 'Success',
              details: 'Test rollback',
              sourceIp: '127.0.0.1',
              dataSource: 'mock-demo',
            },
          },
        };
      })
    ).rejects.toThrow(/disk full/);

    expect(executedSql[0]).toBe('BEGIN');
    expect(executedSql.some((q) => q.includes('UPDATE system_settings'))).toBe(true);
    expect(executedSql.some((q) => q.includes('INSERT INTO audit_logs'))).toBe(true);
    expect(executedSql[executedSql.length - 1]).toBe('ROLLBACK');
    expect(released).toBe(true);
  });

  it('R2.2: discovers ordered SQL migrations with SHA-256 checksums and rejects checksum tampering', () => {
    const migrations = discoverMigrations();
    expect(migrations.length).toBeGreaterThanOrEqual(8);
    expect(migrations.map((m) => m.filename.slice(0, 3))).toEqual([
      '001',
      '002',
      '003',
      '004',
      '005',
      '006',
      '007',
      '008',
    ]);
    for (const m of migrations) {
      expect(m.checksumSha256).toMatch(/^[a-f0-9]{64}$/);
      expect(m.sql.length).toBeGreaterThan(20);
    }
  });

  it('R2.2: enforces advisory lock and throws on applied migration checksum mismatch', async () => {
    process.env.DATABASE_URL = 'postgres://user:pass@localhost:5432/testdb';
    const migrations = discoverMigrations();
    const sqlLog: string[] = [];

    const mismatchClient = {
      query: vi.fn(async (sql: string) => {
        sqlLog.push(sql.trim());
        if (sql.includes('SELECT version, checksum_sha256 FROM schema_migrations')) {
          return {
            rows: [
              {
                version: migrations[0].version,
                checksum_sha256: '0'.repeat(64), // intentionally mismatched checksum
              },
            ],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      }),
      release: vi.fn(),
    } as unknown as PoolClient;

    vi.spyOn(poolModule, 'getPool').mockReturnValue({
      connect: vi.fn(async () => mismatchClient),
    } as unknown as Pool);

    await expect(ensureDatabaseSchema({ required: true, force: true })).rejects.toThrow(
      /Migration checksum mismatch/
    );
    expect(sqlLog.some((s) => s.includes('pg_advisory_xact_lock'))).toBe(true);
    expect(sqlLog[sqlLog.length - 1]).toBe('ROLLBACK');

    // Also test getMigrationStatus reports mismatch accurately
    vi.spyOn(poolModule, 'getPool').mockReturnValue({
      query: vi.fn(async (sql: string) => {
        if (sql.includes('to_regclass')) return { rows: [{ exists: true }] };
        return {
          rows: [
            {
              version: migrations[0].version,
              checksum_sha256: 'f'.repeat(64),
              applied_at: new Date(),
              execution_ms: 12,
            },
          ],
        };
      }),
    } as unknown as Pool);

    const status = await getMigrationStatus();
    expect(status.configured).toBe(true);
    expect(status.checksumMismatches).toEqual([migrations[0].filename]);
    expect(status.pendingCount).toBe(migrations.length - 1);
  });

  it('R2.3: archives aged audit logs into audit_logs_archive and encrypts cold exports before purge', async () => {
    const tmpArchiveDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ium-arc-'));
    tempDirs.push(tmpArchiveDir);

    process.env.DATABASE_URL = 'postgres://user:pass@localhost:5432/testdb';
    process.env.ARCHIVE_DIR = tmpArchiveDir;
    process.env.BACKUP_ENCRYPTION_KEY = 'r2-test-encryption-key-32-bytes!';

    const sqlStatements: string[] = [];
    const mockClient = {
      query: vi.fn(async (sql: string) => {
        sqlStatements.push(sql);
        if (sql.includes('DELETE FROM user_sessions')) return { rowCount: 4, rows: [] };
        if (sql.includes('DELETE FROM oidc_auth_states')) return { rowCount: 2, rows: [] };
        if (sql.includes('DELETE FROM distributed_locks')) return { rowCount: 1, rows: [] };
        if (sql.includes('INSERT INTO audit_logs_archive')) return { rowCount: 7, rows: [] };
        if (sql.includes('DELETE FROM audit_logs WHERE')) return { rowCount: 7, rows: [] };
        if (sql.includes('FROM audit_logs_archive')) {
          return {
            rowCount: 1,
            rows: [
              {
                id: 'aud-old-1',
                occurred_at: new Date('2018-01-01T00:00:00Z'),
                actor_name: 'Legacy Admin',
                actor_email: 'legacy@contoso.com',
                actor_role: 'Global Update Administrator',
                action: 'Create Ring',
                target_type: 'Update Ring',
                target_name: 'Legacy Ring',
                result: 'Success',
                details: 'Cold archive verification row',
                source_ip: '10.0.0.1',
                correlation_id: 'corr-1',
                data_source: 'graph',
                archived_at: new Date('2019-01-01T00:00:00Z'),
              },
            ],
          };
        }
        if (sql.includes('DELETE FROM audit_logs_archive')) return { rowCount: 1, rows: [] };
        if (sql.includes('DELETE FROM system_events')) return { rowCount: 3, rows: [] };
        return { rowCount: 1, rows: [] };
      }),
      release: vi.fn(),
    } as unknown as PoolClient;

    vi.spyOn(poolModule, 'getPool').mockReturnValue({
      connect: vi.fn(async () => mockClient),
    } as unknown as Pool);

    const report = await runDataRetentionMaintenance();
    expect(report.sessionsDeleted).toBe(4);
    expect(report.oidcStatesDeleted).toBe(2);
    expect(report.distributedLocksDeleted).toBe(1);
    expect(report.auditLogsArchived).toBe(7);
    expect(report.archiveLogsExportedAndPurged).toBe(1);
    expect(report.systemEventsDeleted).toBe(3);
    expect(report.archiveExportPath).toBeTruthy();
    expect(report.archiveExportPath!.endsWith('.jsonl.gz.enc')).toBe(true);
    expect(fs.existsSync(report.archiveExportPath!)).toBe(true);
    expect(fs.existsSync(`${report.archiveExportPath!}.sha256`)).toBe(true);

    // Ensure INSERT INTO audit_logs_archive happened BEFORE DELETE FROM audit_logs inside BEGIN/COMMIT
    const insertIdx = sqlStatements.findIndex((s) => s.includes('INSERT INTO audit_logs_archive'));
    const deleteIdx = sqlStatements.findIndex((s) => s.includes('DELETE FROM audit_logs WHERE'));
    const retentionIdx = sqlStatements.findIndex((s) => s.includes('INSERT INTO retention_runs'));
    expect(insertIdx).toBeGreaterThan(0);
    expect(deleteIdx).toBeGreaterThan(insertIdx);
    expect(retentionIdx).toBeGreaterThan(deleteIdx);
    expect(sqlStatements[sqlStatements.length - 1]).toBe('COMMIT');
  });

  it('R2.3: enforces RBAC on /api/admin/data-governance and /api/admin/retention/run', async () => {
    delete process.env.DATABASE_URL;
    const app = createApiApp();

    const auditor = await createSessionForUser({
      id: 'usr-r2-auditor',
      displayName: 'Auditor',
      email: 'auditor@contoso.com',
      role: 'Compliance Auditor',
      tenantName: 'Test',
      tenantId: 't1',
      authMode: 'entra-id-oauth',
      scopes: ROLE_SCOPES['Compliance Auditor'],
    });
    const admin = await createSessionForUser({
      id: 'usr-r2-admin',
      displayName: 'Admin',
      email: 'admin@contoso.com',
      role: 'Global Update Administrator',
      tenantName: 'Test',
      tenantId: 't1',
      authMode: 'entra-id-oauth',
      scopes: ROLE_SCOPES['Global Update Administrator'],
    });

    const govRes = await request(app)
      .get('/api/admin/data-governance')
      .set('Authorization', `Bearer ${auditor.token}`);
    expect(govRes.status).toBe(200);
    expect(govRes.body.migrations.migrations.length).toBeGreaterThanOrEqual(3);
    expect(govRes.body.retentionPolicy.auditArchiveDays).toBe(2555);

    const forbiddenRun = await request(app)
      .post('/api/admin/retention/run')
      .set('Authorization', `Bearer ${auditor.token}`)
      .send({});
    expect(forbiddenRun.status).toBe(403);

    const adminRun = await request(app)
      .post('/api/admin/retention/run')
      .set('Authorization', `Bearer ${admin.token}`)
      .send({});
    expect(adminRun.status).toBe(200);
    expect(adminRun.body.report).toBeDefined();
  });

  it('R2.4: backup/restore scripts and Terraform configure authenticated AES-256-GCM encryption and private Azure Blob storage', () => {
    const backupScript = fs.readFileSync(path.resolve('scripts/dr-backup.sh'), 'utf8');
    const restoreScript = fs.readFileSync(path.resolve('scripts/dr-restore.sh'), 'utf8');
    const verifyScript = fs.readFileSync(path.resolve('scripts/dr-verify.sh'), 'utf8');
    const tfMain = fs.readFileSync(path.resolve('infra/terraform/main.tf'), 'utf8');

    expect(backupScript).toContain('dr-crypto.mjs');
    expect(backupScript).toContain('aes-256-gcm-scrypt');
    expect(backupScript).toContain('BACKUP_ENCRYPTION_KEY');
    expect(backupScript).toContain('manifest.json');
    expect(backupScript).toContain('az storage blob upload');
    expect(restoreScript).toContain('sha256sum -c');
    expect(restoreScript).toContain('isAesGcmArchive');
    expect(restoreScript).toContain('dr-crypto.mjs');
    expect(restoreScript).toContain('npm run db:migrate:status');
    expect(verifyScript).toContain('drVerify.ts');

    expect(tfMain).toContain('azurerm_storage_account');
    expect(tfMain).toContain('container_access_type = "private"');
    expect(tfMain).toMatch(/https_traffic_only_enabled\s+=\s+true/);
    expect(tfMain).toMatch(/public_network_access_enabled\s+=\s+false/);
    expect(tfMain).toContain('Storage Blob Data Contributor');
  });

  it('R2.5: verifies restored database integrity, RPO/RTO compliance, and Azure DR runbook', async () => {
    const diskMigrations = discoverMigrations();
    const recentIso = new Date(Date.now() - 3 * 60 * 1000); // 3 minutes ago (RPO <= 15m)

    const healthyPool = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('to_regclass')) return { rows: [{ exists: true }] };
        if (sql.includes('FROM schema_migrations')) {
          return {
            rows: diskMigrations.map((m) => ({
              version: m.version,
              checksum_sha256: m.checksumSha256,
            })),
          };
        }
        if (sql.includes('GREATEST(')) {
          return { rows: [{ latest_ts: recentIso }] };
        }
        return { rows: [{ cnt: '12' }] };
      }),
    } as unknown as Pool;

    const passResult = await verifyRestoredDatabase({
      poolOverride: healthyPool,
      maxRpoMinutes: 15,
      maxRtoSeconds: 1800,
      restoreDurationSeconds: 145,
    });
    expect(passResult.passed).toBe(true);
    expect(passResult.migrationsHealthy).toBe(true);
    expect(passResult.rpoCompliant).toBe(true);
    expect(passResult.rtoCompliant).toBe(true);
    expect(passResult.tables).toHaveLength(6);

    // Exceeding RPO threshold (45m > 15m) must fail verification
    const staleIso = new Date(Date.now() - 45 * 60 * 1000);
    const stalePool = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('to_regclass')) return { rows: [{ exists: true }] };
        if (sql.includes('FROM schema_migrations')) {
          return {
            rows: diskMigrations.map((m) => ({
              version: m.version,
              checksum_sha256: m.checksumSha256,
            })),
          };
        }
        if (sql.includes('GREATEST(')) {
          return { rows: [{ latest_ts: staleIso }] };
        }
        return { rows: [{ cnt: '12' }] };
      }),
    } as unknown as Pool;

    const failResult = await verifyRestoredDatabase({
      poolOverride: stalePool,
      maxRpoMinutes: 15,
      maxRtoSeconds: 1800,
      restoreDurationSeconds: 2000,
    });
    expect(failResult.passed).toBe(false);
    expect(failResult.rpoCompliant).toBe(false);
    expect(failResult.rtoCompliant).toBe(false);
    expect(failResult.failures.length).toBeGreaterThanOrEqual(2);

    const runbook = fs.readFileSync(path.resolve('docs/operations/disaster-recovery-runbook.md'), 'utf8');
    expect(runbook).toContain('Azure Database for PostgreSQL Flexible Server');
    expect(runbook).toContain('Azure Key Vault');
    expect(runbook).not.toContain('Cloud SQL');
    expect(runbook).not.toContain('Cloud Run');
  });
});
