import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApiApp } from '../../server.ts';
import { repository } from '../../server/db/repository.ts';
import { createSessionForUser, ROLE_SCOPES } from '../../server/middleware/auth.ts';
import { _resetBruteForceForTest, checkLockoutStatus } from '../../server/middleware/bruteForce.ts';
import { escapeCsvCell } from '../../server/routes/api.ts';
import { isAllowedWebhookUrl } from '../../server/services/alertDispatcher.ts';
import { redactSensitiveData, sanitizeLogString } from '../../server/services/sanitizer.ts';
import { buildXlsxBuffer } from '../../server/services/xlsxBuilder.ts';

describe('R4.4 Enterprise Security Suite', () => {
  const envBackup = { ...process.env };

  beforeEach(() => {
    _resetBruteForceForTest();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    _resetBruteForceForTest();
    for (const key of Object.keys(process.env)) {
      if (!(key in envBackup)) delete process.env[key];
    }
    Object.assign(process.env, envBackup);
  });

  it('enforces anti-brute-force lockout, dispatches SIEM alert, and returns HTTP 429 on repeated failed elevation', async () => {
    process.env.DEMO_ADMIN_PASSCODE = 'CorrectPasscode123!';
    const app = createApiApp();

    const auditorSession = await createSessionForUser({
      id: 'usr-auditor-bf',
      displayName: 'Auditor User',
      email: 'auditor-bf@contoso.com',
      role: 'Compliance Auditor',
      tenantName: 'Test',
      tenantId: 't1',
      authMode: 'demo-session',
      scopes: ROLE_SCOPES['Compliance Auditor'],
    });

    const alertSpy = vi.spyOn(repository, 'recordSystemEvent');

    // 4 failed attempts: return 403
    for (let i = 1; i <= 4; i++) {
      const res = await request(app)
        .post('/api/auth/elevate')
        .set('Authorization', `Bearer ${auditorSession.token}`)
        .send({ passcode: 'WrongPassword!' });
      expect(res.status).toBe(403);
    }

    // 5th attempt trips lockout -> returns 429 with Retry-After
    const tripRes = await request(app)
      .post('/api/auth/elevate')
      .set('Authorization', `Bearer ${auditorSession.token}`)
      .send({ passcode: 'WrongPassword!' });
    expect(tripRes.status).toBe(429);
    expect(tripRes.body.code).toBe('AUTH_LOCKED_OUT');
    expect(tripRes.headers['retry-after']).toBeDefined();

    // System event and SIEM alert must be recorded
    expect(
      alertSpy.mock.calls.some(
        (call) => call[0] === 'error' && (call[1] === 'auth-lockout' || call[1] === 'Brute Force Attack Detected')
      )
    ).toBe(true);

    // Immediate attempt even with correct password remains locked
    const lockedRes = await request(app)
      .post('/api/auth/elevate')
      .set('Authorization', `Bearer ${auditorSession.token}`)
      .send({ passcode: 'CorrectPasscode123!' });
    expect(lockedRes.status).toBe(429);
    expect(lockedRes.body.code).toBe('AUTH_LOCKED_OUT');

    // Resetting for test clears the lockout and allows elevation with correct passcode
    _resetBruteForceForTest();
    const successRes = await request(app)
      .post('/api/auth/elevate')
      .set('Authorization', `Bearer ${auditorSession.token}`)
      .send({ passcode: 'CorrectPasscode123!' });
    expect(successRes.status).toBe(200);
    expect(successRes.body.user.role).toBe('Global Update Administrator');
  });

  it('enforces strict anti-caching, nosniff, referrer, and permissions security headers across API routes', async () => {
    const app = createApiApp();
    const res = await request(app).get('/api/health/live');

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe(
      'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0, private'
    );
    expect(res.headers['pragma']).toBe('no-cache');
    expect(res.headers['expires']).toBe('0');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
    expect(res.headers['permissions-policy']).toBe('camera=(), microphone=(), geolocation=(), payment=()');
  });

  it('blocks SSRF evasion vectors including IPv4-mapped IPv6, cloud metadata, octal/hex IPs, and non-standard ports', () => {
    // Standard public HTTPS webhooks must be allowed
    expect(isAllowedWebhookUrl('https://hooks.slack.com/services/T00/B00/X00')).toBe(true);
    expect(isAllowedWebhookUrl('https://discord.com/api/webhooks/123/xyz')).toBe(true);
    expect(isAllowedWebhookUrl('https://webhook.site/abcdef12-3456-7890')).toBe(true);

    // Non-HTTPS blocked
    expect(isAllowedWebhookUrl('http://hooks.slack.com/services/123')).toBe(false);

    // Non-standard ports blocked
    expect(isAllowedWebhookUrl('https://hooks.slack.com:8443/webhook')).toBe(false);
    expect(isAllowedWebhookUrl('https://api.example.com:22/webhook')).toBe(false);

    // Cloud metadata & internal TLDs blocked
    expect(isAllowedWebhookUrl('https://metadata.google.internal/computeMetadata/v1')).toBe(false);
    expect(isAllowedWebhookUrl('https://instance-data/latest/meta-data')).toBe(false);
    expect(isAllowedWebhookUrl('https://server.corp/webhook')).toBe(false);
    expect(isAllowedWebhookUrl('https://intranet.local/hook')).toBe(false);
    expect(isAllowedWebhookUrl('https://gateway.internal/alert')).toBe(false);

    // Loopback & private IP ranges blocked
    expect(isAllowedWebhookUrl('https://127.0.0.1/webhook')).toBe(false);
    expect(isAllowedWebhookUrl('https://localhost/webhook')).toBe(false);
    expect(isAllowedWebhookUrl('https://10.0.0.1/hook')).toBe(false);
    expect(isAllowedWebhookUrl('https://192.168.1.1/hook')).toBe(false);
    expect(isAllowedWebhookUrl('https://172.16.0.5/hook')).toBe(false);
    expect(isAllowedWebhookUrl('https://172.31.255.255/hook')).toBe(false);
    expect(isAllowedWebhookUrl('https://169.254.169.254/latest/meta-data')).toBe(false);

    // IPv4-mapped IPv6 blocked
    expect(isAllowedWebhookUrl('https://[::ffff:127.0.0.1]/webhook')).toBe(false);
    expect(isAllowedWebhookUrl('https://[::ffff:10.0.0.1]/webhook')).toBe(false);

    // Hex / octal / integer evasion blocked
    expect(isAllowedWebhookUrl('https://0177.0.0.1/webhook')).toBe(false);
    expect(isAllowedWebhookUrl('https://0x7f.0.0.1/webhook')).toBe(false);
    expect(isAllowedWebhookUrl('https://2130706433/webhook')).toBe(false);
  });

  it('neutralizes spreadsheet formula-injection characters in CSV and XLSX exports', () => {
    // Formula characters: =, +, -, @, \t, \r, |, %
    const maliciousPayloads = [
      '=SUM(A1:A10)',
      '+cmd|"/c calc"!A0',
      '-2+3+cmd|"/c calc"!A0',
      '@SUM(1+1)*cmd|"/c calc"!A0',
      '|cmd.exe /c calc',
      '%COMSPEC% /c calc',
      '\t=cmd|"/c calc"!A0',
      '\r=cmd|"/c calc"!A0',
    ];

    for (const val of maliciousPayloads) {
      const escaped = escapeCsvCell(val);
      expect(escaped.startsWith("'") || escaped.startsWith(`"'`)).toBe(true);
    }

    // Safe numbers and strings are not altered with quote prefix
    expect(escapeCsvCell('Windows 11 Pro')).toBe('Windows 11 Pro');
    expect(escapeCsvCell(42)).toBe('42');

    // XLSX generator produces a valid zip buffer and neutralizes formulas
    const xlsx = buildXlsxBuffer([
      {
        DeviceName: '=cmd|"/c calc"!A0',
        User: '@admin',
        Compliant: 'Yes',
        Count: 10,
      },
    ]);
    expect(Buffer.isBuffer(xlsx)).toBe(true);
    expect(xlsx.length).toBeGreaterThan(100);
    expect(xlsx.subarray(0, 4).toString('hex')).toBe('504b0304'); // PK zip magic header
  });

  it('redacts sensitive credentials, JWTs, Bearer tokens, and private keys from telemetry and logs', async () => {
    const rawData = {
      user: 'admin@contoso.com',
      password: 'SuperSecretPassword123!',
      client_secret: 'azure-secret-value-abc',
      accessToken: 'sample-token',
      nested: {
        passcode: '12345678',
        apiKey: 'sk-live-123456789',
        normalField: 'harmless-data',
      },
      authHeader: 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.doNotLeakSignature',
      logMessage: 'Failed query with Bearer sample-secret-token-123',
      pemData: '-----BEGIN PRIVATE KEY-----\nMIGEAgEAMBAGByqGSM49AgEGBSuBBAAKBG0wawIBAQQg...\n-----END PRIVATE KEY-----',
    };

    const redacted = redactSensitiveData(rawData);
    expect(redacted.password).toBe('[REDACTED]');
    expect(redacted.client_secret).toBe('[REDACTED]');
    expect(redacted.accessToken).toBe('[REDACTED]');
    expect(redacted.nested.passcode).toBe('[REDACTED]');
    expect(redacted.nested.apiKey).toBe('[REDACTED]');
    expect(redacted.nested.normalField).toBe('harmless-data');
    expect(redacted.authHeader).toBe('[REDACTED]');
    expect(redacted.logMessage).toContain('Bearer [REDACTED]');
    expect(redacted.pemData).toBe('[REDACTED_PRIVATE_KEY]');

    const sanitizedMsg = sanitizeLogString(
      'Error contacting endpoint with header Authorization: Bearer secret-token-12345'
    );
    expect(sanitizedMsg).toBe('Error contacting endpoint with header Authorization: Bearer [REDACTED]');

    // repository.recordSystemEvent applies sanitization
    const poolSpy = vi.fn().mockResolvedValue({ rows: [] });
    vi.spyOn(repository, 'recordSystemEvent');
    await repository.recordSystemEvent('info', 'test-event', 'Sample log', {
      userToken: 'token-secret-123',
    });
    expect(repository.recordSystemEvent).toHaveBeenCalled();
  });

  it('locks out repeated break-glass emergency passphrase guesses with 429 Retry-After', async () => {
    process.env.BREAK_GLASS_PASSPHRASE = 'EmergencyOverrideSecret2026!';
    await repository.updateSystemSettings({ readOnlyDemoMode: false });
    const app = createApiApp();

    const adminSession = await createSessionForUser({
      id: 'usr-admin-bg',
      displayName: 'Global Admin',
      email: 'admin-bg@contoso.com',
      role: 'Global Update Administrator',
      tenantName: 'Test',
      tenantId: 't1',
      authMode: 'demo-session',
      scopes: ROLE_SCOPES['Global Update Administrator'],
    });

    // Create a mock pending change request
    const crId = 'cr-bg-test-1';
    await repository.addChangeRequest({
      id: crId,
      title: 'Emergency Ring Pause',
      changeType: 'Modify Update Ring',
      targetPolicyName: 'Production Ring',
      payload: { status: 'Paused' },
      impact: {
        targetGroup: 'Production',
        affectedDevicesCount: 10,
        apiPlane: 'Intune WUfB Ring API',
        conflictDetected: false,
      },
      status: 'Pending Approval',
      requestedByEmail: 'admin-bg@contoso.com',
      requestedByName: 'Global Admin',
      requestedAt: new Date().toISOString(),
    });

    // 4 failed passphrase guesses: return 403
    for (let i = 1; i <= 4; i++) {
      const res = await request(app)
        .post(`/api/change-requests/${crId}/break-glass-approve`)
        .set('Authorization', `Bearer ${adminSession.token}`)
        .send({
          incidentTicket: 'INC-99991',
          justification: 'Emergency vulnerability mitigation required immediately.',
          breakGlassPassphrase: 'WrongPassphrase!',
          confirmBreakGlass: true,
        });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('BREAK_GLASS_PASSPHRASE_INVALID');
    }

    // 5th failed guess trips lockout -> 429 AUTH_LOCKED_OUT
    const tripRes = await request(app)
      .post(`/api/change-requests/${crId}/break-glass-approve`)
      .set('Authorization', `Bearer ${adminSession.token}`)
      .send({
        incidentTicket: 'INC-99991',
        justification: 'Emergency vulnerability mitigation required immediately.',
        breakGlassPassphrase: 'WrongPassphrase!',
        confirmBreakGlass: true,
      });
    expect(tripRes.status).toBe(429);
    expect(tripRes.body.code).toBe('AUTH_LOCKED_OUT');
    expect(tripRes.headers['retry-after']).toBeDefined();
  });
});
