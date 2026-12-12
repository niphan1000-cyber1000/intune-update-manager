import type { GraphConnectionHealth } from '../types.ts';

/**
 * Resilient Microsoft Graph API Client (Phase 2/3)
 * Implements:
 * - Server-side Token Cache with expiry skew protection
 * - @odata.nextLink pagination
 * - HTTP 429 Retry-After + 5xx exponential backoff
 * - Request timeouts (AbortController)
 * - Circuit Breaker (CLOSED / OPEN / HALF_OPEN)
 */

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
}

export class GraphApiError extends Error {
  status: number;
  graphCode?: string;

  constructor(message: string, status: number, graphCode?: string) {
    super(message);
    this.status = status;
    this.graphCode = graphCode;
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

class MicrosoftGraphClient {
  private tokenCache: CachedToken | null = null;
  private circuitState: 'CLOSED' | 'OPEN' | 'HALF_OPEN' = 'CLOSED';
  private consecutiveFailures = 0;
  private circuitOpenedAtMs = 0;
  private readonly failureThreshold = 3;
  private readonly resetTimeoutMs = 30_000;

  private lastProbeAt: string | null = null;
  private lastProbeSucceeded = false;
  private lastError: string | null = null;
  private lastSyncedAt: string | null = null;
  private syncing = false;

  getBaseUrl(): string {
    const configured = process.env.MICROSOFT_GRAPH_BASE_URL?.trim() || 'https://graph.microsoft.com/v1.0';
    if (!isAllowedMicrosoftGraphUrl(configured)) {
      return 'https://graph.microsoft.com/v1.0';
    }
    return configured.replace(/\/$/, '');
  }

  isEntraConfigured(): boolean {
    const tenantId = process.env.AZURE_TENANT_ID?.trim();
    const clientId = process.env.AZURE_CLIENT_ID?.trim();
    const clientSecret = process.env.AZURE_CLIENT_SECRET?.trim();
    return Boolean(tenantId && clientId && clientSecret);
  }

  async getAccessToken(forceRefresh = false): Promise<string> {
    const now = Date.now();
    if (!forceRefresh && this.tokenCache && this.tokenCache.expiresAtMs - 120_000 > now) {
      return this.tokenCache.accessToken;
    }

    const tenantId = process.env.AZURE_TENANT_ID?.trim();
    const clientId = process.env.AZURE_CLIENT_ID?.trim();
    const clientSecret = process.env.AZURE_CLIENT_SECRET?.trim();

    if (!tenantId || !clientId || !clientSecret) {
      throw new GraphApiError('Microsoft Entra ID credentials are not configured on the server.', 503);
    }
    if (!/^[a-zA-Z0-9.-]{6,128}$/.test(tenantId)) {
      throw new GraphApiError('Invalid AZURE_TENANT_ID format.', 400);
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

  private assertCircuitAllowsCall(): void {
    if (this.circuitState === 'OPEN') {
      if (Date.now() - this.circuitOpenedAtMs >= this.resetTimeoutMs) {
        this.circuitState = 'HALF_OPEN';
      } else {
        throw new GraphApiError(
          'Microsoft Graph circuit breaker is OPEN due to repeated upstream failures.',
          503,
          'CIRCUIT_OPEN'
        );
      }
    }
  }

  private recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.circuitState = 'CLOSED';
    this.lastError = null;
  }

  private recordFailure(message: string): void {
    this.consecutiveFailures += 1;
    this.lastError = message;
    if (this.consecutiveFailures >= this.failureThreshold) {
      this.circuitState = 'OPEN';
      this.circuitOpenedAtMs = Date.now();
    }
  }

  async request<T = unknown>(pathOrUrl: string, options: GraphRequestOptions = {}): Promise<T> {
    this.assertCircuitAllowsCall();

    const targetUrl = pathOrUrl.startsWith('https://')
      ? pathOrUrl
      : `${this.getBaseUrl()}${pathOrUrl.startsWith('/') ? '' : '/'}${pathOrUrl}`;

    if (!isAllowedMicrosoftGraphUrl(targetUrl)) {
      throw new GraphApiError('Blocked outbound Graph URL outside Microsoft Graph allowlist.', 400);
    }

    const maxRetries = options.maxRetries ?? 3;
    const timeoutMs = options.timeoutMs ?? 12_000;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const token = await this.getAccessToken(attempt > 0);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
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

        if (res.status === 429 || res.status >= 500) {
          if (attempt < maxRetries) {
            const retryAfterHeader = res.headers.get('Retry-After');
            const retryAfterSec = retryAfterHeader ? Number(retryAfterHeader) : NaN;
            const waitMs = Number.isFinite(retryAfterSec)
              ? Math.min(15_000, retryAfterSec * 1000)
              : Math.min(10_000, 400 * 2 ** attempt);
            await new Promise((r) => setTimeout(r, waitMs));
            continue;
          }
          const errMsg = `Microsoft Graph upstream error (HTTP ${res.status}).`;
          this.recordFailure(errMsg);
          throw new GraphApiError(errMsg, res.status);
        }

        if (!res.ok) {
          const text = await res.text();
          let code: string | undefined;
          try {
            const parsed = JSON.parse(text) as { error?: { code?: string } };
            code = parsed.error?.code;
          } catch {
            // ignore non-json error
          }
          const msg = `Microsoft Graph request failed (HTTP ${res.status}${code ? `: ${code}` : ''}).`;
          if (res.status >= 500) this.recordFailure(msg);
          throw new GraphApiError(msg, res.status, code);
        }

        this.recordSuccess();
        if (res.status === 204) return {} as T;
        return (await res.json()) as T;
      } catch (err) {
        if (err instanceof GraphApiError) throw err;
        const msg = err instanceof Error ? err.message : 'Graph network error.';
        if (attempt >= maxRetries) {
          this.recordFailure(msg);
          throw new GraphApiError(`Microsoft Graph request error: ${msg}`, 502);
        }
        await new Promise((r) => setTimeout(r, 300 * 2 ** attempt));
      } finally {
        clearTimeout(timer);
      }
    }

    throw new GraphApiError('Microsoft Graph retry budget exhausted.', 502);
  }

  async fetchAllPages<T>(path: string, maxPages = 25): Promise<{ items: T[]; pagesFetched: number }> {
    const items: T[] = [];
    let nextUrl: string | undefined = path;
    let pagesFetched = 0;

    while (nextUrl && pagesFetched < maxPages) {
      const page: { value?: T[]; '@odata.nextLink'?: string } = await this.request(nextUrl);
      if (Array.isArray(page.value)) {
        items.push(...page.value);
      }
      pagesFetched += 1;
      const next = page['@odata.nextLink'];
      nextUrl = next && isAllowedMicrosoftGraphUrl(next) ? next : undefined;
    }

    return { items, pagesFetched };
  }

  async fetchDeltaPages<T extends { id?: string; '@removed'?: unknown }>(
    initialOrDeltaPath: string,
    maxPages = 25
  ): Promise<{ items: T[]; removedIds: string[]; deltaLink: string | null; pagesFetched: number }> {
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
      } = await this.request(nextUrl);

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
      if (delta && isAllowedMicrosoftGraphUrl(delta)) {
        deltaLink = delta;
      }
      nextUrl = next && isAllowedMicrosoftGraphUrl(next) ? next : undefined;
    }

    return { items, removedIds, deltaLink, pagesFetched };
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
    this.circuitState = 'CLOSED';
    this.consecutiveFailures = 0;
    this.circuitOpenedAtMs = 0;
    this.lastProbeAt = null;
    this.lastProbeSucceeded = false;
    this.lastError = null;
  }
}

export const graphClient = new MicrosoftGraphClient();
