import { getPool } from '../db/pool.ts';
import { repository } from '../db/repository.ts';
import { incrementAlertsDispatched } from './telemetry.ts';

/**
 * Operational Alerting & SIEM/Webhook Dispatcher
 * Enforces strict SSRF validation (HTTPS-only, blocks loopback/private/link-local targets)
 * and persists delivery logs to PostgreSQL notification_delivery.
 */

export interface OperationalAlertPayload {
  alertId: string;
  severity: 'Critical' | 'Warning' | 'Info';
  category: string;
  title: string;
  message: string;
  actorEmail?: string;
}

export function isAllowedWebhookUrl(urlString: string): boolean {
  try {
    const parsed = new URL(urlString);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    if (!host) return false;

    // Block localhost, IPv6 loopback/ULA, and link-local / cloud metadata addresses
    if (
      host === 'localhost' ||
      host.endsWith('.local') ||
      host === '::1' ||
      host === '[::1]' ||
      host === '0.0.0.0' ||
      host.startsWith('127.') ||
      host.startsWith('169.254.') ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      host.startsWith('fe80:') ||
      host.startsWith('fc') ||
      host.startsWith('fd')
    ) {
      return false;
    }

    // Block 172.16.0.0/12 private range
    const match172 = /^172\.(\d+)\./.exec(host);
    if (match172) {
      const octet = Number(match172[1]);
      if (octet >= 16 && octet <= 31) return false;
    }

    return true;
  } catch {
    return false;
  }
}

async function recordDelivery(
  alertId: string,
  channel: string,
  recipient: string,
  deliveryStatus: 'Sent' | 'Failed' | 'Blocked (Invalid URL)' | 'Skipped (Unconfigured)'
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

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5_000);
  try {
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source: 'intune-update-manager',
        timestamp: new Date().toISOString(),
        ...payload,
      }),
      signal: controller.signal,
    });

    if (!res.ok) {
      await recordDelivery(payload.alertId, 'webhook', maskedRecipient, 'Failed');
      return { delivered: false, status: `Failed (HTTP ${res.status})` };
    }

    incrementAlertsDispatched();
    await recordDelivery(payload.alertId, 'webhook', maskedRecipient, 'Sent');
    return { delivered: true, status: 'Sent' };
  } catch {
    await recordDelivery(payload.alertId, 'webhook', maskedRecipient, 'Failed');
    return { delivered: false, status: 'Failed' };
  } finally {
    clearTimeout(timer);
  }
}
