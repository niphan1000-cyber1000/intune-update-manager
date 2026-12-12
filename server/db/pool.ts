import { Pool } from 'pg';

let pool: Pool | null = null;
let dbInitAttempted = false;
let dbHealthy = false;
let lastDbError: string | null = null;

export function isDatabaseConfigured(): boolean {
  return Boolean(process.env.DATABASE_URL?.trim());
}

export function getPool(): Pool | null {
  if (!isDatabaseConfigured()) return null;
  if (!pool) {
    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      max: 10,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
      ssl:
        process.env.DATABASE_SSL === 'true'
          ? { rejectUnauthorized: process.env.DATABASE_SSL_REJECT_UNAUTHORIZED !== 'false' }
          : undefined,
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
