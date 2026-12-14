import fs from 'fs';
import { Pool } from 'pg';
import type { ConnectionOptions } from 'tls';
import { isProductionEnvironment } from '../config/envValidation.ts';

let pool: Pool | null = null;
let dbInitAttempted = false;
let dbHealthy = false;
let lastDbError: string | null = null;

export function isDatabaseConfigured(): boolean {
  return Boolean(process.env.DATABASE_URL?.trim());
}

export function resolvePostgresSslConfig(
  connectionString: string,
  env: NodeJS.ProcessEnv = process.env
): ConnectionOptions | undefined {
  const isProd = isProductionEnvironment(env);
  const sslFlag = (env.DATABASE_SSL || '').toLowerCase() === 'true';
  const allowInsecure = (env.DATABASE_SSL_ALLOW_INSECURE_LOCAL || '').toLowerCase() === 'true';
  const rejectUnauthorizedFalse = (env.DATABASE_SSL_REJECT_UNAUTHORIZED || '').toLowerCase() === 'false';

  let sslMode = '';
  try {
    sslMode = (new URL(connectionString).searchParams.get('sslmode') || '').toLowerCase();
  } catch {
    sslMode = '';
  }

  if (isProd) {
    if (allowInsecure) {
      throw new Error('DATABASE_SSL_ALLOW_INSECURE_LOCAL=true is forbidden in production.');
    }
    if (rejectUnauthorizedFalse) {
      throw new Error('DATABASE_SSL_REJECT_UNAUTHORIZED=false is forbidden in production.');
    }
    if (['disable', 'allow', 'prefer'].includes(sslMode)) {
      throw new Error(`PostgreSQL sslmode=${sslMode} is forbidden in production.`);
    }
  }

  let ca: string | undefined;
  const inlineCa = env.DATABASE_SSL_CA?.trim();
  const caPath = env.DATABASE_SSL_CA_PATH?.trim();
  if (inlineCa) {
    ca = inlineCa.replace(/\\n/g, '\n');
  } else if (caPath && fs.existsSync(caPath)) {
    ca = fs.readFileSync(caPath, 'utf8');
  }

  const tlsRequestedByUrl = ['require', 'verify-ca', 'verify-full'].includes(sslMode);
  if (isProd || sslFlag || tlsRequestedByUrl) {
    return {
      rejectUnauthorized: isProd ? true : !rejectUnauthorizedFalse,
      ...(ca ? { ca } : {}),
    };
  }

  return undefined;
}

export function getPool(): Pool | null {
  if (!isDatabaseConfigured()) return null;
  if (!pool) {
    const connectionString = process.env.DATABASE_URL!;
    const ssl = resolvePostgresSslConfig(connectionString);
    pool = new Pool({
      connectionString,
      max: 10,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
      ssl,
    });

    pool.on('error', (err) => {
      dbHealthy = false;
      lastDbError = err.message;
      console.error('[PostgreSQL Pool Error]', err.message);
    });
  }
  return pool;
}

export async function verifyDatabaseHealth(): Promise<{
  configured: boolean;
  healthy: boolean;
  error: string | null;
}> {
  const activePool = getPool();
  if (!activePool) {
    return { configured: false, healthy: false, error: null };
  }

  dbInitAttempted = true;
  try {
    await activePool.query('SELECT 1 AS ok');
    dbHealthy = true;
    lastDbError = null;
    return { configured: true, healthy: true, error: null };
  } catch (err) {
    dbHealthy = false;
    lastDbError = err instanceof Error ? err.message : 'Database connection check failed.';
    return { configured: true, healthy: false, error: lastDbError };
  }
}

export function getDatabaseStatusSnapshot() {
  return {
    configured: isDatabaseConfigured(),
    initAttempted: dbInitAttempted,
    healthy: dbHealthy,
    storageMode: isDatabaseConfigured() && dbHealthy ? ('postgresql' as const) : ('in-memory-preview' as const),
    lastError: lastDbError,
  };
}

export async function closePool(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = null;
    dbHealthy = false;
  }
}
