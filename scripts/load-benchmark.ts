import http from 'http';
import { createApiApp } from '../server.ts';
import { createSessionForUser, ROLE_SCOPES } from '../server/middleware/auth.ts';

/**
 * R3.4: Self-contained Concurrent API Load Benchmark
 * Starts an ephemeral Express instance (with NODE_ENV=test rate-limit headroom),
 * executes concurrent read traffic across core operational routes, and enforces p95 & error-rate SLOs.
 */

export interface LoadBenchmarkResult {
  totalRequests: number;
  concurrency: number;
  succeeded: number;
  failed: number;
  errorRatePercent: number;
  durationMs: number;
  rps: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  sloPassed: boolean;
}

export async function runLoadBenchmark(options?: {
  concurrency?: number;
  requestsPerWorker?: number;
  maxP95Ms?: number;
  maxErrorRatePercent?: number;
}): Promise<LoadBenchmarkResult> {
  const concurrency = Math.max(1, options?.concurrency ?? 20);
  const requestsPerWorker = Math.max(1, options?.requestsPerWorker ?? 15);
  const maxP95Ms = options?.maxP95Ms ?? 250;
  const maxErrorRatePercent = options?.maxErrorRatePercent ?? 1;

  const prevNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'test';

  const app = createApiApp();
  const server = await new Promise<http.Server>((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });

  try {
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to resolve ephemeral benchmark port');
    }
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const session = await createSessionForUser({
      id: 'load-bench-user',
      displayName: 'Load Benchmark Auditor',
      email: 'loadbench@contoso-th.com',
      role: 'Compliance Auditor',
      tenantName: 'Benchmark',
      tenantId: 'bench-tenant',
      authMode: 'entra-id-oauth',
      scopes: ROLE_SCOPES['Compliance Auditor'],
    });

    const paths = [
      '/api/health/live',
      '/api/dashboard/overview',
      '/api/devices',
      '/api/policies',
      '/api/audit-logs',
    ];

    const durations: number[] = [];
    let succeeded = 0;
    let failed = 0;

    const worker = async (workerIdx: number, perWorker: number, record: boolean) => {
      for (let i = 0; i < perWorker; i += 1) {
        const targetPath = paths[(workerIdx + i) % paths.length];
        const reqStart = performance.now();
        try {
          const res = await fetch(`${baseUrl}${targetPath}`, {
            headers:
              targetPath === '/api/health/live'
                ? undefined
                : { Authorization: `Bearer ${session.token}` },
          });
          await res.arrayBuffer();
          if (!record) continue;
          const elapsed = performance.now() - reqStart;
          durations.push(elapsed);
          if (res.ok) succeeded += 1;
          else failed += 1;
        } catch {
          if (!record) continue;
          durations.push(performance.now() - reqStart);
          failed += 1;
        }
      }
    };

    // Warm-up round (not measured): the first requests pay for JIT compilation and new connections,
    // which on a shared CI runner made a 300-request p95 swing past the SLO at random.
    // The SLO itself is unchanged; only the cold start is left out of the sample.
    await Promise.all(Array.from({ length: concurrency }, (_, idx) => worker(idx, paths.length, false)));

    const startedAt = performance.now();
    await Promise.all(Array.from({ length: concurrency }, (_, idx) => worker(idx, requestsPerWorker, true)));

    const totalDurationMs = Math.max(1, performance.now() - startedAt);
    const totalRequests = succeeded + failed;
    const sorted = [...durations].sort((a, b) => a - b);
    const percentile = (p: number) => {
      if (sorted.length === 0) return 0;
      const idx = Math.min(sorted.length - 1, Math.ceil((sorted.length * p) / 100) - 1);
      return Number(sorted[idx].toFixed(2));
    };

    const p50Ms = percentile(50);
    const p95Ms = percentile(95);
    const p99Ms = percentile(99);
    const errorRatePercent = totalRequests > 0 ? Number(((failed / totalRequests) * 100).toFixed(2)) : 0;
    const rps = Number(((totalRequests / totalDurationMs) * 1000).toFixed(1));
    const sloPassed = errorRatePercent <= maxErrorRatePercent && p95Ms <= maxP95Ms;

    return {
      totalRequests,
      concurrency,
      succeeded,
      failed,
      errorRatePercent,
      durationMs: Number(totalDurationMs.toFixed(1)),
      rps,
      p50Ms,
      p95Ms,
      p99Ms,
      sloPassed,
    };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    process.env.NODE_ENV = prevNodeEnv;
  }
}

const isEntry =
  process.argv[1] && process.argv[1].endsWith('load-benchmark.ts');
if (isEntry) {
  runLoadBenchmark()
    .then((res) => {
      console.log(JSON.stringify({ task: 'r3-load-benchmark', ...res }, null, 2));
      process.exit(res.sloPassed ? 0 : 1);
    })
    .catch((err) => {
      console.error('Load benchmark failed:', err);
      process.exit(1);
    });
}
