import { isProductionEnvironment } from '../config/envValidation.ts';
import type { GraphConnectionHealth, GraphTelemetryMetrics } from '../types.ts';

/**
 * Resilient Microsoft Graph API Client (R4.3 Hardened)
 * Implements:
 * - Single-flight Server-side Token Cache with expiry skew protection & 401 refresh retry
 * - Explicit v1.0 vs Beta API plane routing (Intune/Entra v1.0; WUfB DS isolated to Beta)
 * - @odata.nextLink pagination with explicit truncation reporting
 * - HTTP 429 Retry-After (seconds + RFC 7231 HTTP-date) & 5xx exponential backoff with jitter
 * - Request timeouts (AbortController)
 * - Circuit Breaker (CLOSED / OPEN / HALF_OPEN with single-flight probe guard)
 * - Operational Graph telemetry counters
 */

const TENANT_GUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface CachedToken {
  accessToken: string;
  expiresAtMs: number;
}

export interface GraphRequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  body?: unknown;
  timeoutMs?: number;
  maxRetries?: number;
  maxPages?: number;
  apiVersion?: 'v1.0' | 'beta';
}

export class GraphApiError extends Error {
  status: number;
  graphCode?: string;
  graphMessage?: string;

  constructor(message: string, status: number, graphCode?: string, graphMessage?: string) {
    super(message);
    this.status = status;
    this.graphCode = graphCode;
    this.graphMessage = graphMessage;
  }
}

export function isAllowedMicrosoftGraphUrl(urlString: string): boolean {
  try {
    const parsed = new URL(urlString);
    if (parsed.protocol !== 'https:') return false;
    const allowedHosts = new Set([
      'graph.microsoft.com',
      'graph.microsoft.us',
      'dod-graph.microsoft.us',
      'microsoftgraph.chinacloudapi.cn',
    ]);
    return allowedHosts.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function parseRetryAfterMs(headerValue: string | null, maxWaitMs = 15_000): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;

  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds)) {
      return Math.min(maxWaitMs, Math.max(0, Math.round(seconds * 1000)));
    }
  }

  const parsedDateMs = Date.parse(trimmed);
  if (Number.isFinite(parsedDateMs)) {
    const deltaMs = parsedDateMs - Date.now();
    return Math.min(maxWaitMs, Math.max(0, deltaMs));
  }

  return null;
}

function computeJitteredBackoffMs(attempt: number, baseMs: number, maxMs = 10_000): number {
  const exp = Math.min(maxMs, baseMs * 2 ** attempt);
  const jitter = Math.round(exp * (0.15 * Math.random()));
  return Math.min(maxMs, exp + jitter);
}

class MicrosoftGraphClient {
  private tokenCache: CachedToken | null = null;
  private inFlightTokenPromise: Promise<string> | null = null;

  private circuitState: 'CLOSED' | 'OPEN' | 'HALF_OPEN' = 'CLOSED';
  private halfOpenProbeInFlight = false;
  private consecutiveFailures = 0;
  private circuitOpenedAtMs = 0;
  private readonly failureThreshold = 3;
  private readonly resetTimeoutMs = 30_000;

  private lastProbeAt: string | null = null;
  private lastProbeSucceeded = false;
  private lastError: string | null = null;
  private lastSyncedAt: string | null = null;
  private syncing = false;

  private metrics: GraphTelemetryMetrics = {
    requestsTotal: 0,
    retriesTotal: 0,
    throttles429Total: 0,
    tokenRefreshesTotal: 0,
    unauthorizedRetriesTotal: 0,
    circuitOpensTotal: 0,
    errorsTotal: 0,
    truncatedPaginationTotal: 0,
    lastSyncDurationMs: null,
    lastSyncWarningsCount: 0,
  };

  getBaseUrl(): string {
    const configured = process.env.MICROSOFT_GRAPH_BASE_URL?.trim() || 'https://graph.microsoft.com/v1.0';
    if (!isAllowedMicrosoftGraphUrl(configured)) {
      return 'https://graph.microsoft.com/v1.0';
    }
    return configured.replace(/\/$/, '');
  }

  getBetaBaseUrl(): string {
    const explicitBeta = process.env.MICROSOFT_GRAPH_BETA_BASE_URL?.trim();
    if (explicitBeta && isAllowedMicrosoftGraphUrl(explicitBeta)) {
      return explicitBeta.replace(/\/$/, '');
    }
    return this.getBaseUrl().replace(/\/(v1\.0|beta)$/i, '') + '/beta';
  }

  isWufbBetaEnabled(): boolean {
    const raw = process.env.ENABLE_WUFB_DS_BETA?.trim().toLowerCase();
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    return !isProductionEnvironment();
  }

  isEntraConfigured(): boolean {
    const tenantId = process.env.AZURE_TENANT_ID?.trim();
    const clientId = process.env.AZURE_CLIENT_ID?.trim();
    const clientSecret = process.env.AZURE_CLIENT_SECRET?.trim();
    return Boolean(tenantId && clientId && clientSecret);
  }

  private async fetchNewAccessToken(): Promise<string> {
    const tenantId = process.env.AZURE_TENANT_ID?.trim();
    const clientId = process.env.AZURE_CLIENT_ID?.trim();
    const clientSecret = process.env.AZURE_CLIENT_SECRET?.trim();

    if (!tenantId || !clientId || !clientSecret) {
      throw new GraphApiError('Microsoft Entra ID credentials are not configured on the server.', 503);
    }
    if (!TENANT_GUID_REGEX.test(tenantId)) {
      throw new GraphApiError('AZURE_TENANT_ID must be a valid Entra ID Tenant GUID.', 400);
    }

    const tokenUrl = new URL(`https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`);
    const body = new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      scope: 'https://graph.microsoft.com/.default',
      grant_type: 'client_credentials',
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    try {
      this.metrics.tokenRefreshesTotal += 1;
      const response = await fetch(tokenUrl.toString(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
        signal: controller.signal,
      });

      if (!response.ok) {
        this.lastError = `Entra ID token request failed (HTTP ${response.status}).`;
        throw new GraphApiError(this.lastError, response.status);
      }

      const payload = (await response.json()) as { access_token?: string; expires_in?: number };
      if (!payload.access_token) {
        throw new GraphApiError('Entra ID response did not contain an access token.', 502);
      }

      const expiresInSec = typeof payload.expires_in === 'number' ? payload.expires_in : 3600;
      this.tokenCache = {
        accessToken: payload.access_token,
        expiresAtMs: Date.now() + expiresInSec * 1000,
      };
      return payload.access_token;
    } finally {
      clearTimeout(timer);
    }
  }

  async getAccessToken(forceRefresh = false): Promise<string> {
    const now = Date.now();
    if (!forceRefresh && this.tokenCache && this.tokenCache.expiresAtMs - 120_000 > now) {
      return this.tokenCache.accessToken;
    }

    if (forceRefresh) {
      this.tokenCache = null;
    }

    if (this.inFlightTokenPromise) {
      return this.inFlightTokenPromise;
    }

    this.inFlightTokenPromise = this.fetchNewAccessToken().finally(() => {
      this.inFlightTokenPromise = null;
    });

    return this.inFlightTokenPromise;
  }

  private assertCircuitAllowsCall(): boolean {
    if (this.circuitState === 'OPEN') {
      if (Date.now() - this.circuitOpenedAtMs >= this.resetTimeoutMs) {
        this.circuitState = 'HALF_OPEN';
        this.halfOpenProbeInFlight = true;
        return true;
      }
      throw new GraphApiError(
        'Microsoft Graph circuit breaker is OPEN due to repeated upstream failures.',
        503,
        'CIRCUIT_OPEN'
      );
    }

    if (this.circuitState === 'HALF_OPEN') {
      if (this.halfOpenProbeInFlight) {
        throw new GraphApiError(
          'Microsoft Graph circuit breaker HALF_OPEN probe is already in flight.',
          503,
          'CIRCUIT_OPEN'
        );
      }
      this.halfOpenProbeInFlight = true;
      return true;
    }

    return false;
  }

  private recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.circuitState = 'CLOSED';
    this.halfOpenProbeInFlight = false;
    this.lastError = null;
  }

  private recordFailure(message: string): void {
    const wasOpen = this.circuitState === 'OPEN';
    const wasHalfOpen = this.circuitState === 'HALF_OPEN';
    this.halfOpenProbeInFlight = false;
    this.consecutiveFailures += 1;
    this.lastError = message;
    this.metrics.errorsTotal += 1;
    if (wasHalfOpen || this.consecutiveFailures >= this.failureThreshold) {
      this.circuitState = 'OPEN';
      this.circuitOpenedAtMs = Date.now();
      if (!wasOpen) {
        this.metrics.circuitOpensTotal += 1;
      }
    }
  }

  async request<T = unknown>(pathOrUrl: string, options: GraphRequestOptions = {}): Promise<T> {
    const claimedHalfOpenProbe = this.assertCircuitAllowsCall();

    const baseUrl = options.apiVersion === 'beta' ? this.getBetaBaseUrl() : this.getBaseUrl();
    const targetUrl = pathOrUrl.startsWith('https://')
      ? pathOrUrl
      : `${baseUrl}${pathOrUrl.startsWith('/') ? '' : '/'}${pathOrUrl}`;

    if (!isAllowedMicrosoftGraphUrl(targetUrl)) {
      if (claimedHalfOpenProbe) this.halfOpenProbeInFlight = false;
      throw new GraphApiError('Blocked outbound Graph URL outside Microsoft Graph allowlist.', 400);
    }

    const maxRetries = options.maxRetries ?? 3;
    const timeoutMs = options.timeoutMs ?? 12_000;
    const isTestEnv = process.env.NODE_ENV === 'test';
    const baseBackoffMs = isTestEnv ? 5 : 400;
    let unauthorizedRetried = false;
    let settled = false;

    try {
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        const token = await this.getAccessToken(false);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);

        try {
          this.metrics.requestsTotal += 1;
          const res = await fetch(targetUrl, {
            method: options.method ?? 'GET',
            headers: {
              Authorization: `Bearer ${token}`,
              Accept: 'application/json',
              ...(options.body ? { 'Content-Type': 'application/json' } : {}),
            },
            body: options.body ? JSON.stringify(options.body) : undefined,
            signal: controller.signal,
          });

          // Handle expired/revoked cached access token once without tripping circuit breaker
          if (res.status === 401 && !unauthorizedRetried) {
            unauthorizedRetried = true;
            this.tokenCache = null;
            this.metrics.unauthorizedRetriesTotal += 1;
            this.metrics.retriesTotal += 1;
            await this.getAccessToken(true);
            attempt -= 1;
            continue;
          }

          if (res.status === 429 || res.status >= 500) {
            if (res.status === 429) {
              this.metrics.throttles429Total += 1;
            }
            if (attempt < maxRetries) {
              this.metrics.retriesTotal += 1;
              const retryAfterMs = parseRetryAfterMs(res.headers.get('Retry-After'));
              const rawWaitMs =
                retryAfterMs !== null ? retryAfterMs : computeJitteredBackoffMs(attempt, baseBackoffMs);
              const effectiveWaitMs = isTestEnv ? Math.min(25, rawWaitMs) : rawWaitMs;
              if (effectiveWaitMs > 0) {
                await new Promise((r) => setTimeout(r, effectiveWaitMs));
              }
              continue;
            }
            const errMsg = `Microsoft Graph upstream error (HTTP ${res.status}).`;
            this.recordFailure(errMsg);
            settled = true;
            throw new GraphApiError(errMsg, res.status);
          }

          if (!res.ok) {
            const text = await res.text();
            let code: string | undefined;
            let detailMessage: string | undefined;
            try {
              const parsed = JSON.parse(text) as { error?: { code?: string; message?: string } };
              code = parsed.error?.code;
              detailMessage = typeof parsed.error?.message === 'string' ? parsed.error.message.slice(0, 300) : undefined;
            } catch {
              // ignore non-json error
            }
            const msg = `Microsoft Graph request failed (HTTP ${res.status}${code ? `: ${code}` : ''}).`;
            this.metrics.errorsTotal += 1;
            if (claimedHalfOpenProbe) {
              this.halfOpenProbeInFlight = false;
            }
            settled = true;
            throw new GraphApiError(msg, res.status, code, detailMessage);
          }

          this.recordSuccess();
          settled = true;
          if (res.status === 204) return {} as T;
          return (await res.json()) as T;
        } catch (err) {
          if (err instanceof GraphApiError) throw err;
          const msg = err instanceof Error ? err.message : 'Graph network error.';
          if (attempt >= maxRetries) {
            this.recordFailure(msg);
            settled = true;
            throw new GraphApiError(`Microsoft Graph request error: ${msg}`, 502);
          }
          this.metrics.retriesTotal += 1;
          const netWaitMs = computeJitteredBackoffMs(attempt, isTestEnv ? 5 : 300);
          await new Promise((r) => setTimeout(r, netWaitMs));
        } finally {
          clearTimeout(timer);
        }
      }

      throw new GraphApiError('Microsoft Graph retry budget exhausted.', 502);
    } finally {
      if (claimedHalfOpenProbe && !settled) {
        this.halfOpenProbeInFlight = false;
      }
    }
  }

  async fetchAllPages<T>(
    path: string,
    maxPages = 25,
    options: GraphRequestOptions = {}
  ): Promise<{ items: T[]; pagesFetched: number; truncated: boolean; nextLink: string | null }> {
    const items: T[] = [];
    let nextUrl: string | undefined = path;
    let pagesFetched = 0;

    while (nextUrl && pagesFetched < maxPages) {
      const page: { value?: T[]; '@odata.nextLink'?: string } = await this.request(nextUrl, options);
      if (Array.isArray(page.value)) {
        items.push(...page.value);
      }
      pagesFetched += 1;
      const next = page['@odata.nextLink'];
      if (next) {
        if (!isAllowedMicrosoftGraphUrl(next)) {
          throw new GraphApiError(
            'Blocked untrusted @odata.nextLink URL outside Microsoft Graph allowlist.',
            502,
            'INVALID_NEXT_LINK'
          );
        }
        nextUrl = next;
      } else {
        nextUrl = undefined;
      }
    }

    const truncated = Boolean(nextUrl);
    if (truncated) {
      this.metrics.truncatedPaginationTotal += 1;
    }

    return { items, pagesFetched, truncated, nextLink: nextUrl ?? null };
  }

  async fetchDeltaPages<T extends { id?: string; '@removed'?: unknown }>(
    initialOrDeltaPath: string,
    maxPages = 25,
    options: GraphRequestOptions = {}
  ): Promise<{
    items: T[];
    removedIds: string[];
    deltaLink: string | null;
    pagesFetched: number;
    truncated: boolean;
    nextLink: string | null;
  }> {
    const items: T[] = [];
    const removedIds: string[] = [];
    let nextUrl: string | undefined = initialOrDeltaPath;
    let deltaLink: string | null = null;
    let pagesFetched = 0;

    while (nextUrl && pagesFetched < maxPages) {
      const page: {
        value?: T[];
        '@odata.nextLink'?: string;
        '@odata.deltaLink'?: string;
      } = await this.request(nextUrl, options);

      if (Array.isArray(page.value)) {
        for (const entry of page.value) {
          if (entry && entry['@removed'] && entry.id) {
            removedIds.push(entry.id);
          } else if (entry) {
            items.push(entry);
          }
        }
      }

      pagesFetched += 1;
      const next = page['@odata.nextLink'];
      const delta = page['@odata.deltaLink'];
      if (delta) {
        if (!isAllowedMicrosoftGraphUrl(delta)) {
          throw new GraphApiError(
            'Blocked untrusted @odata.deltaLink URL outside Microsoft Graph allowlist.',
            502,
            'INVALID_DELTA_LINK'
          );
        }
        deltaLink = delta;
      }
      if (next) {
        if (!isAllowedMicrosoftGraphUrl(next)) {
          throw new GraphApiError(
            'Blocked untrusted @odata.nextLink URL outside Microsoft Graph allowlist.',
            502,
            'INVALID_NEXT_LINK'
          );
        }
        nextUrl = next;
      } else {
        nextUrl = undefined;
      }
    }

    const truncated = Boolean(nextUrl);
    if (truncated) {
      this.metrics.truncatedPaginationTotal += 1;
    }

    return { items, removedIds, deltaLink, pagesFetched, truncated, nextLink: nextUrl ?? null };
  }

  async probeConnectivity(): Promise<boolean> {
    this.lastProbeAt = new Date().toISOString();
    if (!this.isEntraConfigured()) {
      this.lastProbeSucceeded = false;
      this.lastError = 'Entra ID credentials not configured.';
      return false;
    }
    try {
      await this.request('/organization?$select=id,displayName');
      this.lastProbeSucceeded = true;
      this.lastError = null;
      return true;
    } catch (err) {
      this.lastProbeSucceeded = false;
      this.lastError = err instanceof Error ? err.message : 'Graph connectivity probe failed.';
      return false;
    }
  }

  setSyncingState(syncing: boolean, syncedAt?: string): void {
    this.syncing = syncing;
    if (syncedAt) this.lastSyncedAt = syncedAt;
  }

  recordSyncTelemetry(durationMs: number, warningsCount: number): void {
    this.metrics.lastSyncDurationMs = Math.max(0, Math.round(durationMs));
    this.metrics.lastSyncWarningsCount = Math.max(0, warningsCount);
  }

  getTelemetryMetrics(): GraphTelemetryMetrics {
    return { ...this.metrics };
  }

  getHealthSnapshot(): GraphConnectionHealth {
    const configured = this.isEntraConfigured();
    const authenticated = Boolean(this.tokenCache && this.tokenCache.expiresAtMs > Date.now());
    const connected = configured && this.lastProbeSucceeded;
    const healthy = connected && this.circuitState === 'CLOSED' && !this.lastError;
    return {
      configured,
      authenticated,
      connected,
      syncing: this.syncing,
      healthy,
      circuitBreakerState: this.circuitState,
      lastProbeAt: this.lastProbeAt,
      lastSyncedAt: this.lastSyncedAt,
      lastError: this.lastError,
    };
  }

  // Test hook for unit testing state reset
  _resetForTest(): void {
    this.tokenCache = null;
    this.inFlightTokenPromise = null;
    this.circuitState = 'CLOSED';
    this.halfOpenProbeInFlight = false;
    this.consecutiveFailures = 0;
    this.circuitOpenedAtMs = 0;
    this.lastProbeAt = null;
    this.lastProbeSucceeded = false;
    this.lastError = null;
    this.syncing = false;
    this.metrics = {
      requestsTotal: 0,
      retriesTotal: 0,
      throttles429Total: 0,
      tokenRefreshesTotal: 0,
      unauthorizedRetriesTotal: 0,
      circuitOpensTotal: 0,
      errorsTotal: 0,
      truncatedPaginationTotal: 0,
      lastSyncDurationMs: null,
      lastSyncWarningsCount: 0,
    };
  }

  // Test hook for simulating elapsed circuit open cooldown without mutating system timers
  _setCircuitOpenedAtForTest(timestampMs: number): void {
    this.circuitOpenedAtMs = timestampMs;
  }
}

export const graphClient = new MicrosoftGraphClient();
