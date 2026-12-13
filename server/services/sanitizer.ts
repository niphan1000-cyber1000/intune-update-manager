/**
 * Sensitive Data Redaction & Telemetry Sanitizer (R4.4)
 * Prevents accidental disclosure of credentials, Bearer tokens, private keys,
 * client secrets, and hashed passcodes in system events, audit records, or logs.
 */

const SENSITIVE_KEY_PATTERN = /(pass(word|code)|secret|token|auth(orization)?|credential|private_?key|encryption_?key|api_?key)/i;

const SENSITIVE_VALUE_PATTERNS: Array<{ regex: RegExp; replacement: string }> = [
  { regex: /Bearer\s+[a-zA-Z0-9._~+/=-]+/gi, replacement: 'Bearer [REDACTED]' },
  { regex: /eyJ[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}/g, replacement: '[REDACTED_JWT]' },
  { regex: /-----BEGIN[ A-Z0-9_-]*PRIVATE KEY-----[\s\S]*?-----END[ A-Z0-9_-]*PRIVATE KEY-----/g, replacement: '[REDACTED_PRIVATE_KEY]' },
];

export function sanitizeLogString(str: string): string {
  let result = str;
  for (const { regex, replacement } of SENSITIVE_VALUE_PATTERNS) {
    result = result.replace(regex, replacement);
  }
  return result;
}

export function redactSensitiveData<T>(input: T, depth = 0, seen = new WeakSet()): T {
  if (depth > 8 || input === null || typeof input !== 'object') {
    if (typeof input === 'string') {
      return sanitizeLogString(input) as unknown as T;
    }
    return input;
  }

  if (seen.has(input as object)) {
    return '[Circular]' as unknown as T;
  }
  seen.add(input as object);

  if (Array.isArray(input)) {
    return input.map((item) => redactSensitiveData(item, depth + 1, seen)) as unknown as T;
  }

  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      output[key] = '[REDACTED]';
    } else {
      output[key] = redactSensitiveData(value, depth + 1, seen);
    }
  }

  return output as T;
}
