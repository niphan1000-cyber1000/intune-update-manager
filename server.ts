import crypto from 'crypto';
import 'dotenv/config';
import express, { type NextFunction, type Request, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import fs from 'fs';
import helmet from 'helmet';
import path from 'path';
import { fileURLToPath } from 'url';
import { isProductionEnvironment, validateRuntimeConfiguration } from './server/config/envValidation.ts';
import { ensureDatabaseSchema, verifySchemaUpToDate } from './server/db/migrate.ts';
import { closePool, isDatabaseConfigured, verifyDatabaseHealth } from './server/db/pool.ts';
import { ConflictError, DatabaseUnavailableError, repository } from './server/db/repository.ts';
import {
  isSessionSecretValidForProduction,
  requireAuth,
  requireRole,
  verifyPlaintextSecretConstantTime,
} from './server/middleware/auth.ts';
import { PostgresRateLimitStore } from './server/middleware/bruteForce.ts';
import { apiRouter } from './server/routes/api.ts';
import { isEntraSsoConfigured } from './server/services/entraAuth.ts';
import { getGraphIntegrationStatus } from './server/services/graphAdapter.ts';
import { reconcileStuckChangeRequests } from './server/services/deploymentRecovery.ts';
import { startSyncScheduler, stopSyncScheduler } from './server/services/syncWorker.ts';
import { recordHttpTelemetry, renderPrometheusMetrics } from './server/services/telemetry.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let serverDraining = false;
export function isServerDraining(): boolean {
  return serverDraining;
}
export function setServerDraining(value: boolean): void {
  serverDraining = value;
}

export function createApiApp() {
  const app = express();
  const isProduction = process.env.NODE_ENV === 'production';
  const proxyHops = Number(process.env.TRUST_PROXY_HOPS ?? 1);

  app.set('trust proxy', Number.isFinite(proxyHops) ? proxyHops : 1);
  app.disable('x-powered-by');

  // Security headers on API endpoints (keep Vite dev HTML/ESM routes clean for preview iframe)
  app.use(
    '/api',
    helmet({
      contentSecurityPolicy: false,
      frameguard: false,
      crossOriginEmbedderPolicy: false,
      crossOriginOpenerPolicy: false,
      crossOriginResourcePolicy: false,
      originAgentCluster: isProduction,
      hsts: isProduction ? undefined : false,
      referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
      noSniff: true,
    })
  );

  // Enterprise API Cache-Control & Permissions-Policy: prevent browser/proxy caching of confidential compliance and device data
  app.use('/api', (_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0, private');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    next();
  });

  app.use(express.json({ limit: '1mb' }));

  // Correlation ID & HTTP latency telemetry middleware
  app.use((req: Request & { correlationId?: string }, res: Response, next: NextFunction) => {
    const startNs = process.hrtime.bigint();
    const incomingId = typeof req.headers['x-correlation-id'] === 'string' ? req.headers['x-correlation-id'] : '';
    const correlationId = /^[a-zA-Z0-9_-]{8,64}$/.test(incomingId)
      ? incomingId
      : crypto.randomUUID();
    req.correlationId = correlationId;
    res.setHeader('X-Correlation-Id', correlationId);
    res.on('finish', () => {
      if (req.path.startsWith('/api')) {
        const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
        recordHttpTelemetry(res.statusCode, elapsedMs);
      }
    });
    next();
  });

  // Rate limiting for API and stricter limiter for authentication endpoints (shared across replicas via PostgreSQL)
  const apiLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: process.env.NODE_ENV === 'test' ? 2000 : 240,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    store: new PostgresRateLimitStore('api:'),
    message: { error: 'Too many API requests. Please slow down.', code: 'RATE_LIMITED' },
  });

  const authLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: process.env.NODE_ENV === 'test' ? 500 : 30,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    store: new PostgresRateLimitStore('auth:'),
    message: { error: 'Too many authentication attempts. Try again shortly.', code: 'AUTH_RATE_LIMITED' },
  });

  app.use('/api/auth', authLimiter);
  app.use('/api', apiLimiter);

  // Health, liveness, readiness, and authenticated Prometheus metrics endpoints
  app.get('/api/health/live', (_req, res) => {
    res.json({ status: 'alive', timestamp: new Date().toISOString() });
  });

  app.get('/api/health/ready', async (_req, res) => {
    if (isServerDraining()) {
      res.status(503).json({
        status: 'draining',
        message: 'Server is terminating and draining active connections',
        uptimeSeconds: Math.floor(process.uptime()),
        timestamp: new Date().toISOString(),
      });
      return;
    }

    const prod = isProductionEnvironment();
    const db = await verifyDatabaseHealth();
    const configValidation = validateRuntimeConfiguration();
    const dbReady = prod ? db.configured && db.healthy : !isDatabaseConfigured() || db.healthy;
    const secretReady = !prod || isSessionSecretValidForProduction();
    const configReady = !prod || configValidation.valid;
    const ready = dbReady && secretReady && configReady;

    const diagnostics: string[] = [];
    if (!dbReady) diagnostics.push(`Database not ready: ${db.error || 'unhealthy'}`);
    if (!secretReady) diagnostics.push('Session secret is insecure or default');
    if (!configReady) diagnostics.push(`Invalid runtime configuration: ${configValidation.errors.length} errors`);

    res.status(ready ? 200 : 503).json({
      status: ready ? 'ready' : 'not_ready',
      databaseConfigured: db.configured,
      databaseHealthy: db.healthy,
      sessionSecretReady: secretReady,
      configValid: configReady,
      configErrorCount: configValidation.errors.length,
      uptimeSeconds: Math.floor(process.uptime()),
      diagnostics: ready ? [] : diagnostics,
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/api/health', async (_req, res) => {
    const db = await verifyDatabaseHealth();
    const graph = getGraphIntegrationStatus();
    res.json({
      status: 'ok',
      service: 'intune-update-manager',
      environment: isProduction ? 'production' : 'development',
      storageMode: db.configured && db.healthy ? 'postgresql' : 'in-memory-preview',
      dataSource: graph.activeMode,
      entraSsoConfigured: isEntraSsoConfigured(),
      sessionSecretConfigured: isSessionSecretValidForProduction(),
      timestamp: new Date().toISOString(),
    });
  });

  app.get(
    '/api/metrics',
    async (req, res, next) => {
      const scrapeToken = process.env.METRICS_SCRAPE_TOKEN?.trim();
      const authHeader = req.headers.authorization;
      if (scrapeToken && authHeader?.startsWith('Bearer ')) {
        const provided = authHeader.slice(7).trim();
        if (verifyPlaintextSecretConstantTime(provided, scrapeToken)) {
          next();
          return;
        }
      }
      await requireAuth(req, res, () => {
        requireRole(['Global Update Administrator', 'Intune Policy Operator'])(req, res, next);
      });
    },
    async (_req, res) => {
      const [db, devices] = await Promise.all([verifyDatabaseHealth(), repository.listDevices()]);
      const graph = getGraphIntegrationStatus();
      res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
      res.send(
        renderPrometheusMetrics({
          storageMode: db.configured && db.healthy ? 'postgresql' : 'in-memory-preview',
          dataSource: graph.activeMode,
          deviceCount: devices.length,
        })
      );
    }
  );

  // Mount Intune Update Manager API routes
  app.use('/api', apiRouter);

  // Reject unmatched /api routes with JSON 404
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  // Centralized error handler that never leaks internal stack traces to callers
  app.use((err: Error, req: Request & { correlationId?: string }, res: Response, _next: NextFunction) => {
    console.error(
      JSON.stringify({
        level: 'error',
        correlationId: req.correlationId,
        method: req.method,
        path: req.path,
        message: err.message,
      })
    );
    if (res.headersSent) return;
    if (err instanceof DatabaseUnavailableError) {
      res.status(503).json({
        error: err.message,
        code: 'DATABASE_UNAVAILABLE',
        correlationId: req.correlationId,
      });
      return;
    }
    if (err instanceof ConflictError) {
      res.status(409).json({
        error: err.message,
        code: err.code,
        correlationId: req.correlationId,
      });
      return;
    }
    res.status(500).json({
      error: 'Internal server error occurred. Reference correlation ID when contacting support.',
      correlationId: req.correlationId,
    });
  });

  return app;
}

function parseCliFlag(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && process.argv[idx + 1] && !process.argv[idx + 1].startsWith('--')) {
    return process.argv[idx + 1];
  }
  const prefix = `${flag}=`;
  const match = process.argv.find((arg) => arg.startsWith(prefix));
  return match ? match.slice(prefix.length) : undefined;
}

function resolveListenConfig(isProduction: boolean): { port: number; host: string } {
  const cliPort = Number(parseCliFlag('--port'));
  const envPort = Number(process.env.PORT);
  const nginxPort = Number(process.env.NGINX_PORT || 8080);
  const defaultAppPort = Number(process.env.DEFAULT_APP_PORT) || 3000;

  let port = defaultAppPort;
  if (Number.isFinite(cliPort) && cliPort > 0) {
    port = cliPort;
  } else if (!isProduction && envPort === nginxPort) {
    // Container shell exports PORT=8080 for nginx; keep dev Express+Vite on port 3000
    port = defaultAppPort;
  } else if (Number.isFinite(envPort) && envPort > 0) {
    port = envPort;
  }

  const host = parseCliFlag('--host') || process.env.HOST || '0.0.0.0';
  return { port, host };
}

async function startServer() {
  const isProduction = isProductionEnvironment();
  const configValidation = validateRuntimeConfiguration();
  if (isProduction && !configValidation.valid) {
    throw new Error(
      `Production startup aborted due to invalid configuration:\n- ${configValidation.errors.join('\n- ')}`
    );
  }
  if (configValidation.warnings.length > 0) {
    console.warn('[Config Warnings]', configValidation.warnings.join(' | '));
  }

  const skipRuntimeMigrations = (process.env.SKIP_RUNTIME_MIGRATIONS || '').toLowerCase() === 'true';
  let schemaReady = false;
  if (skipRuntimeMigrations) {
    const schemaCheck = await verifySchemaUpToDate();
    schemaReady = schemaCheck.ok;
    if (isProduction && !schemaCheck.ok) {
      throw new Error(
        `Production startup aborted: database schema is not ready (${schemaCheck.reason || 'pending migrations'}).`
      );
    }
    if (!schemaCheck.ok) {
      console.warn('[Schema Check Warning]', schemaCheck.reason || 'Schema verification did not pass.');
    }
  } else {
    schemaReady = await ensureDatabaseSchema({ required: isProduction });
  }

  if (isProduction) {
    const dbHealth = await verifyDatabaseHealth();
    if (!schemaReady || !dbHealth.healthy) {
      throw new Error(
        `Production startup aborted: PostgreSQL database health check failed (${dbHealth.error || 'unhealthy'}).`
      );
    }
  }

  const app = createApiApp();
  const { port: PORT, host: HOST } = resolveListenConfig(isProduction);

  if (!isProduction) {
    const disableHmr = process.env.DISABLE_HMR === 'true';

    if (disableHmr) {
      const noHmrViteClient = `
const sheetsMap = new Map();
const linkSheetsMap = new Map();
if (typeof document !== 'undefined') {
  document.querySelectorAll('style[data-vite-dev-id]').forEach((el) => {
    sheetsMap.set(el.getAttribute('data-vite-dev-id'), el);
  });
  document.querySelectorAll('link[rel="stylesheet"][data-vite-dev-id]').forEach((el) => {
    linkSheetsMap.set(el.getAttribute('data-vite-dev-id'), el);
  });
}
let lastInsertedStyle;
export function updateStyle(id, content) {
  if (typeof document === 'undefined' || linkSheetsMap.has(id)) return;
  let style = sheetsMap.get(id);
  if (!style) {
    style = document.createElement('style');
    style.setAttribute('type', 'text/css');
    style.setAttribute('data-vite-dev-id', id);
    style.textContent = content;
    if (!lastInsertedStyle) {
      document.head.appendChild(style);
      setTimeout(() => { lastInsertedStyle = undefined; }, 0);
    } else {
      lastInsertedStyle.insertAdjacentElement('afterend', style);
    }
    lastInsertedStyle = style;
  } else if (style.textContent !== content) {
    style.textContent = content;
  }
  sheetsMap.set(id, style);
}
export function removeStyle(id) {
  if (typeof document === 'undefined') return;
  if (linkSheetsMap.has(id)) {
    document.querySelectorAll(\`link[rel="stylesheet"][data-vite-dev-id="\${CSS.escape(id)}"]\`).forEach((el) => el.remove());
    linkSheetsMap.delete(id);
  }
  const style = sheetsMap.get(id);
  if (style) {
    style.remove();
    sheetsMap.delete(id);
  }
}
export function createHotContext() {
  const noop = () => {};
  return {
    data: {},
    accept: noop,
    acceptExports: noop,
    dispose: noop,
    prune: noop,
    decline: noop,
    invalidate: noop,
    on: noop,
    off: noop,
    send: noop,
  };
}
export function injectQuery(url, queryToInject) {
  if (url[0] !== '.' && url[0] !== '/') return url;
  const pathname = url.replace(/[?#].*$/, '');
  const { search, hash } = new URL(url, 'http://vite.dev');
  return \`\${pathname}?\${queryToInject}\${search ? '&' + search.slice(1) : ''}\${hash || ''}\`;
}
export class ErrorOverlay {}
`;
      app.get('/@vite/client', (_req, res) => {
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.send(noHmrViteClient);
      });
    }

    const vitePromise = import('vite').then(({ createServer: createViteServer }) =>
      createViteServer({
        server: {
          middlewareMode: true,
          hmr: !disableHmr,
          ws: disableHmr ? (false as const) : undefined,
        },
        appType: 'spa',
      })
    );

    // Wait for Vite middleware to finish initializing before handling non-API requests
    // while keeping port 3000 open immediately so proxy probes never receive ECONNREFUSED/502.
    app.use((req, res, next) => {
      vitePromise
        .then((vite) => {
          vite.middlewares(req, res, next);
        })
        .catch(next);
    });
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(
      helmet({
        contentSecurityPolicy: false,
        frameguard: false,
        crossOriginEmbedderPolicy: false,
        crossOriginOpenerPolicy: false,
        crossOriginResourcePolicy: false,
      })
    );
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(503).send('Application bundle not built yet.');
      }
    });
  }

  const server = app.listen(PORT, HOST, () => {
    startSyncScheduler();
    if (schemaReady && process.env.NODE_ENV !== 'test') {
      const recoveryTimer = setTimeout(() => {
        reconcileStuckChangeRequests().catch((err) => {
          console.error('[Startup CR Reconciliation Failed]', err instanceof Error ? err.message : err);
        });
      }, 2000);
      if (typeof recoveryTimer.unref === 'function') {
        recoveryTimer.unref();
      }
    }
    console.log(
      JSON.stringify({
        level: 'info',
        service: 'intune-update-manager',
        host: HOST,
        port: PORT,
        environment: isProduction ? 'production' : 'development',
      })
    );
  });

  let isShuttingDown = false;
  const shutdown = async (signal: string) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    setServerDraining(true);

    console.log(
      JSON.stringify({
        level: 'info',
        service: 'intune-update-manager',
        message: `Received ${signal}. Commencing graceful server shutdown...`,
        timestamp: new Date().toISOString(),
      })
    );

    const forceKillTimer = setTimeout(() => {
      console.error(
        JSON.stringify({
          level: 'error',
          service: 'intune-update-manager',
          message: 'Graceful shutdown timed out after 10s. Forcing exit.',
          timestamp: new Date().toISOString(),
        })
      );
      process.exit(1);
    }, 10_000);
    forceKillTimer.unref();

    try {
      stopSyncScheduler();
      if (typeof (server as any).closeIdleConnections === 'function') {
        (server as any).closeIdleConnections();
      }

      await new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      });

      await closePool();

      console.log(
        JSON.stringify({
          level: 'info',
          service: 'intune-update-manager',
          message: 'Server and database connections drained successfully. Process exiting.',
          timestamp: new Date().toISOString(),
        })
      );
      clearTimeout(forceKillTimer);
      process.exit(0);
    } catch (err) {
      console.error(
        JSON.stringify({
          level: 'error',
          service: 'intune-update-manager',
          message: 'Error during graceful shutdown',
          error: (err as Error)?.message,
          timestamp: new Date().toISOString(),
        })
      );
      process.exit(1);
    }
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

// Start HTTP server only when executed directly (allows Supertest to import createApiApp cleanly)
const isEntryFile =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isEntryFile) {
  startServer().catch((err) => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });
}
