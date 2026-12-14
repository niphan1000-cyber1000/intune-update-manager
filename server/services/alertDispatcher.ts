import dns from 'node:dns';
import https from 'node:https';
import net from 'node:net';
import { getPool } from '../db/pool.ts';
import { repository } from '../db/repository.ts';
import { incrementAlertsDispatched } from './telemetry.ts';

/**
 * Operational Alerting & SIEM/Webhook Dispatcher
 * Enforces strict network validation:
 * - HTTPS on port 443 only with domain/hostname checks
 * - DNS lookup validation blocking loopback/RFC1918/link-local/CGNAT/ULA IPs
 * - DNS-pinned HTTPS socket lookup preventing DNS rebinding between check and connect
 * - Redirect blocking (all 3xx responses rejected without following)
 */

export interface OperationalAlertPayload {
  alertId: string;
  severity: 'Critical' | 'Warning' | 'Info';
  category: string;
  title: string;
  message: string;
  actorEmail?: string;
}

export type WebhookDnsLookup = (
  hostname: string
) => Promise<Array<{ address: string; family: 4 | 6 }>>;

export interface WebhookPinnedRequestOptions {
  url: URL;
  body: string;
  pinnedAddresses: Array<{ address: string; family: 4 | 6 }>;
  timeoutMs: number;
}

export type WebhookTransportFn = (
  opts: WebhookPinnedRequestOptions
) => Promise<{ statusCode: number }>;

let customDnsLookupForTest: WebhookDnsLookup | null = null;
let customTransportForTest: WebhookTransportFn | null = null;

export function _setWebhookTestHooks(hooks: {
  lookup?: WebhookDnsLookup | null;
  transport?: WebhookTransportFn | null;
} | null): void {
  customDnsLookupForTest = hooks?.lookup ?? null;
  customTransportForTest = hooks?.transport ?? null;
}

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b, c] = parts;

  // 0.0.0.0/8 (unspecified), 10.0.0.0/8 (RFC1918), 127.0.0.0/8 (loopback)
  if (a === 0 || a === 10 || a === 127) return true;
  // 100.64.0.0/10 (Carrier-grade NAT / Shared Address Space)
  if (a === 100 && b >= 64 && b <= 127) return true;
  // 169.254.0.0/16 (Link-local & cloud metadata)
  if (a === 169 && b === 254) return true;
  // 172.16.0.0/12 (RFC1918)
  if (a === 172 && b >= 16 && b <= 31) return true;
  // 192.0.0.0/24 (IETF protocol assignments) & 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  // 192.168.0.0/16 (RFC1918)
  if (a === 192 && b === 168) return true;
  // 198.18.0.0/15 (Benchmarking)
  if (a === 198 && (b === 18 || b === 19)) return true;
  // 198.51.100.0/24 (TEST-NET-2) & 203.0.113.0/24 (TEST-NET-3)
  if ((a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113)) return true;
  // 224.0.0.0/4 (Multicast) and 240.0.0.0/4 (Reserved / Broadcast)
  if (a >= 224) return true;

  return false;
}

function expandIpv6ToHextets(ip: string): number[] | null {
  const withoutZone = ip.split('%')[0].toLowerCase();
  const halves = withoutZone.split('::');
  if (halves.length > 2) return null;

  const parseGroup = (part: string): number[] | null => {
    if (!part) return [];
    const tokens = part.split(':');
    const out: number[] = [];
    for (const token of tokens) {
      if (token.includes('.')) {
        if (!net.isIPv4(token)) return null;
        const octets = token.split('.').map((n) => Number(n));
        out.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(token)) return null;
        out.push(parseInt(token, 16));
      }
    }
    return out;
  };

  if (halves.length === 1) {
    const groups = parseGroup(halves[0]);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseGroup(halves[0]);
  const right = parseGroup(halves[1]);
  if (!left || !right || left.length + right.length >= 8) return null;
  const zeroFill = Array(8 - left.length - right.length).fill(0) as number[];
  return [...left, ...zeroFill, ...right];
}

export function isPrivateOrReservedIpAddress(ip: string): boolean {
  const cleaned = ip.trim().replace(/^\[|\]$/g, '').split('%')[0];
  if (!cleaned) return true;

  const ipType = net.isIP(cleaned);
  if (ipType === 4) {
    return isPrivateOrReservedIpv4(cleaned);
  }
  if (ipType === 6) {
    const hextets = expandIpv6ToHextets(cleaned);
    if (!hextets) return true;

    const allZero = hextets.every((h) => h === 0);
    if (allZero) return true; // ::/128 unspecified

    const isLoopback = hextets.slice(0, 7).every((h) => h === 0) && hextets[7] === 1;
    if (isLoopback) return true; // ::1/128 loopback

    // ::ffff:0:0/96 IPv4-mapped IPv6
    const isIpv4Mapped =
      hextets.slice(0, 5).every((h) => h === 0) && hextets[5] === 0xffff;
    if (isIpv4Mapped) {
      const ipv4 = `${(hextets[6] >> 8) & 0xff}.${hextets[6] & 0xff}.${(hextets[7] >> 8) & 0xff}.${hextets[7] & 0xff}`;
      return isPrivateOrReservedIpv4(ipv4);
    }

    // 64:ff9b::/96 NAT64 well-known prefix (check embedded IPv4)
    if (
      hextets[0] === 0x0064 &&
      hextets[1] === 0xff9b &&
      hextets.slice(2, 6).every((h) => h === 0)
    ) {
      return true;
    }

    const first = hextets[0];
    // fc00::/7 Unique Local Addresses (ULA)
    if ((first & 0xfe00) === 0xfc00) return true;
    // fe80::/10 Link-local & fec0::/10 Deprecated site-local
    if ((first & 0xffc0) === 0xfe80 || (first & 0xffc0) === 0xfec0) return true;
    // ff00::/8 Multicast
    if ((first & 0xff00) === 0xff00) return true;
    // 2001:db8::/32 Documentation
    if (first === 0x2001 && hextets[1] === 0x0db8) return true;

    return false;
  }

  return true;
}

export async function resolveAndValidatePublicWebhookAddresses(
  hostname: string,
  lookupFn?: WebhookDnsLookup
): Promise<Array<{ address: string; family: 4 | 6 }>> {
  const resolver =
    lookupFn ??
    customDnsLookupForTest ??
    (async (host: string) => {
      const records = await dns.promises.lookup(host, { all: true, verbatim: true });
      return records.map((r) => ({ address: r.address, family: (r.family === 6 ? 6 : 4) as 4 | 6 }));
    });

  const records = await resolver(hostname);
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error(`DNS resolution returned no addresses for webhook host ${hostname}.`);
  }

  for (const rec of records) {
    if (!rec?.address || isPrivateOrReservedIpAddress(rec.address)) {
      throw new Error(
        `Webhook host ${hostname} resolved to a blocked non-public address (${rec?.address || 'unknown'}).`
      );
    }
  }

  return records;
}

async function defaultPinnedHttpsPost(opts: WebhookPinnedRequestOptions): Promise<{ statusCode: number }> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        protocol: 'https:',
        hostname: opts.url.hostname,
        port: opts.url.port ? Number(opts.url.port) : 443,
        path: `${opts.url.pathname}${opts.url.search}`,
        method: 'POST',
        servername: opts.url.hostname,
        headers: {
          Host: opts.url.host,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(opts.body, 'utf8'),
        },
        lookup: (lookupHost, options, cb) => {
          if (lookupHost.toLowerCase() !== opts.url.hostname.toLowerCase()) {
            cb(new Error('Blocked mismatched hostname lookup during pinned webhook dispatch.'), '');
            return;
          }
          if (typeof options === 'object' && options !== null && 'all' in options && options.all) {
            cb(null, opts.pinnedAddresses);
            return;
          }
          const primary = opts.pinnedAddresses[0];
          cb(null, primary.address, primary.family);
        },
      },
      (res) => {
        const statusCode = res.statusCode ?? 0;
        if (statusCode >= 300 && statusCode < 400) {
          res.destroy();
          resolve({ statusCode });
          return;
        }
        res.resume();
        res.on('end', () => resolve({ statusCode }));
      }
    );

    req.setTimeout(opts.timeoutMs, () => {
      req.destroy(new Error(`Webhook request timed out after ${opts.timeoutMs}ms.`));
    });
    req.on('error', reject);
    req.write(opts.body);
    req.end();
  });
}

export function isAllowedWebhookUrl(urlString: string): boolean {
  try {
    const parsed = new URL(urlString);
    if (parsed.protocol !== 'https:') return false;

    // Enforce standard HTTPS port (443 or default empty)
    if (parsed.port && parsed.port !== '443') return false;

    // Disallow embedded credentials in URLs
    if (parsed.username || parsed.password) return false;

    const host = parsed.hostname.toLowerCase();
    if (!host) return false;

    // Block non-FQDN, cloud metadata, and internal organizational TLDs
    if (
      host === 'localhost' ||
      host === 'metadata.google.internal' ||
      host === 'instance-data' ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      host.endsWith('.intranet') ||
      host.endsWith('.corp') ||
      host.endsWith('.lan') ||
      host.endsWith('.home.arpa')
    ) {
      return false;
    }

    // Block raw IPv4 or IPv6 literals and integer/hex/octal obfuscations
    if (
      /^(0x[0-9a-f]+|\d+)$/i.test(host) ||
      /(^|\.)0[0-7]+(\.|$)/.test(host) ||
      /(^|\.)0x[0-9a-f]+(\.|$)/i.test(host)
    ) {
      return false;
    }

    const bareHost = host.replace(/^\[|\]$/g, '');
    if (net.isIP(bareHost) !== 0 || isPrivateOrReservedIpAddress(bareHost) === false && bareHost.includes(':')) {
      return false;
    }

    // Require at least one dot for a public FQDN
    if (!host.includes('.')) return false;

    return true;
  } catch {
    return false;
  }
}

async function recordDelivery(
  alertId: string,
  channel: string,
  recipient: string,
  deliveryStatus:
    | 'Sent'
    | 'Failed'
    | 'Blocked (Invalid URL)'
    | 'Blocked (DNS)'
    | 'Blocked (Redirect)'
    | 'Skipped (Unconfigured)'
): Promise<void> {
  const pool = getPool();
  if (!pool) return;
  try {
    await pool.query(
      `INSERT INTO notification_delivery (alert_id, channel, recipient, delivery_status)
       VALUES ($1,$2,$3,$4)`,
      [alertId, channel, recipient, deliveryStatus]
    );
  } catch {
    // non-fatal delivery audit error
  }
}

export async function dispatchOperationalAlert(payload: OperationalAlertPayload): Promise<{
  delivered: boolean;
  status: string;
}> {
  const webhookUrl = process.env.ALERT_WEBHOOK_URL?.trim();
  await repository.recordSystemEvent(
    payload.severity === 'Critical' ? 'error' : payload.severity === 'Warning' ? 'warning' : 'info',
    payload.category,
    `${payload.title}: ${payload.message}`,
    { alertId: payload.alertId, actorEmail: payload.actorEmail }
  );

  if (!webhookUrl) {
    await recordDelivery(payload.alertId, 'webhook', 'unconfigured', 'Skipped (Unconfigured)');
    return { delivered: false, status: 'Skipped (Unconfigured)' };
  }

  if (!isAllowedWebhookUrl(webhookUrl)) {
    await recordDelivery(payload.alertId, 'webhook', 'blocked-unsafe-url', 'Blocked (Invalid URL)');
    return { delivered: false, status: 'Blocked (Invalid URL)' };
  }

  const parsed = new URL(webhookUrl);
  const maskedRecipient = `https://${parsed.hostname}/***`;

  let pinnedAddresses: Array<{ address: string; family: 4 | 6 }>;
  try {
    pinnedAddresses = await resolveAndValidatePublicWebhookAddresses(parsed.hostname);
  } catch {
    await recordDelivery(payload.alertId, 'webhook', maskedRecipient, 'Blocked (DNS)');
    return { delivered: false, status: 'Blocked (DNS)' };
  }

  const serializedBody = JSON.stringify({
    source: 'intune-update-manager',
    timestamp: new Date().toISOString(),
    ...payload,
  });

  const transport = customTransportForTest ?? defaultPinnedHttpsPost;
  try {
    const res = await transport({
      url: parsed,
      body: serializedBody,
      pinnedAddresses,
      timeoutMs: 5_000,
    });

    if (res.statusCode >= 300 && res.statusCode < 400) {
      await recordDelivery(payload.alertId, 'webhook', maskedRecipient, 'Blocked (Redirect)');
      return { delivered: false, status: 'Blocked (Redirect)' };
    }

    if (res.statusCode < 200 || res.statusCode >= 300) {
      await recordDelivery(payload.alertId, 'webhook', maskedRecipient, 'Failed');
      return { delivered: false, status: `Failed (HTTP ${res.statusCode})` };
    }

    incrementAlertsDispatched();
    await recordDelivery(payload.alertId, 'webhook', maskedRecipient, 'Sent');
    return { delivered: true, status: 'Sent' };
  } catch {
    await recordDelivery(payload.alertId, 'webhook', maskedRecipient, 'Failed');
    return { delivered: false, status: 'Failed' };
  }
}
