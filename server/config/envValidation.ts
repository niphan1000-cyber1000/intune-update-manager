export interface RuntimeConfigValidationResult {
  valid: boolean;
  environment: string;
  dataSourceMode: string;
  errors: string[];
  warnings: string[];
}

const WEAK_SECRET_PATTERNS = [
  /changeme/i,
  /change[-_]?me/i,
  /placeholder/i,
  /replace[-_]?with/i,
  /^dev-?secret/i,
  /^test-?secret/i,
  /^default/i,
  /your[-_]?secret/i,
];

const GUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isProductionEnvironment(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.NODE_ENV || '').toLowerCase() === 'production';
}

export function isLiveGraphModeRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.INTUNE_DATA_SOURCE || 'mock').toLowerCase() === 'graph';
}

export function isStrictNoMockFallback(env: NodeJS.ProcessEnv = process.env): boolean {
  return isProductionEnvironment(env) || isLiveGraphModeRequested(env);
}

export function validateSessionSecret(secret: string | undefined): { valid: boolean; reason?: string } {
  const trimmed = secret?.trim() || '';
  if (trimmed.length < 32) {
    return { valid: false, reason: 'SESSION_SECRET must be at least 32 characters long.' };
  }
  if (WEAK_SECRET_PATTERNS.some((rx) => rx.test(trimmed))) {
    return { valid: false, reason: 'SESSION_SECRET contains a placeholder or weak default pattern.' };
  }
  if (new Set(trimmed).size < 8) {
    return { valid: false, reason: 'SESSION_SECRET lacks sufficient character entropy.' };
  }
  return { valid: true };
}

export function validateRuntimeConfiguration(
  env: NodeJS.ProcessEnv = process.env
): RuntimeConfigValidationResult {
  const isProd = isProductionEnvironment(env);
  const requestedSource = (env.INTUNE_DATA_SOURCE || 'mock').toLowerCase();
  const errors: string[] = [];
  const warnings: string[] = [];

  if (requestedSource !== 'mock' && requestedSource !== 'graph') {
    errors.push(`INTUNE_DATA_SOURCE must be "mock" or "graph" (received "${env.INTUNE_DATA_SOURCE}").`);
  }

  if (isProd) {
    // 1. Session signing secret
    const secretCheck = validateSessionSecret(env.SESSION_SECRET);
    if (!secretCheck.valid) {
      errors.push(secretCheck.reason || 'Invalid SESSION_SECRET.');
    }

    // 2. Demo auth must be disabled in production
    if ((env.ENABLE_DEMO_AUTH || '').toLowerCase() === 'true') {
      errors.push('ENABLE_DEMO_AUTH cannot be "true" when NODE_ENV=production.');
    }

    // 3. Live Graph mode is mandatory in production
    if (requestedSource !== 'graph') {
      errors.push('INTUNE_DATA_SOURCE must be "graph" when NODE_ENV=production (mock mode is forbidden).');
    }

    // 4. PostgreSQL System-of-Record required in production
    const dbUrlRaw = env.DATABASE_URL?.trim();
    if (!dbUrlRaw) {
      errors.push('DATABASE_URL is required when NODE_ENV=production.');
    } else {
      try {
        const dbUri = new URL(dbUrlRaw);
        if (dbUri.protocol !== 'postgres:' && dbUri.protocol !== 'postgresql:') {
          errors.push('DATABASE_URL must use the postgres:// or postgresql:// scheme.');
        }
        const sslMode = (dbUri.searchParams.get('sslmode') || '').toLowerCase();
        const sslFlag = (env.DATABASE_SSL || '').toLowerCase() === 'true';
        const allowInsecure = (env.DATABASE_SSL_ALLOW_INSECURE_LOCAL || '').toLowerCase() === 'true';
        const rejectUnauthorizedEnv = (env.DATABASE_SSL_REJECT_UNAUTHORIZED || '').toLowerCase();

        if (allowInsecure) {
          errors.push('DATABASE_SSL_ALLOW_INSECURE_LOCAL cannot be "true" when NODE_ENV=production.');
        }
        if (rejectUnauthorizedEnv === 'false') {
          errors.push('DATABASE_SSL_REJECT_UNAUTHORIZED cannot be "false" when NODE_ENV=production.');
        }
        if (['disable', 'allow', 'prefer'].includes(sslMode)) {
          errors.push(`DATABASE_URL sslmode=${sslMode} is forbidden in production (require TLS).`);
        }
        if (!sslFlag && !['require', 'verify-ca', 'verify-full'].includes(sslMode)) {
          errors.push(
            'DATABASE_URL must enforce TLS in production (set ?sslmode=verify-full or ?sslmode=require, or DATABASE_SSL=true).'
          );
        }
      } catch {
        errors.push('DATABASE_URL is not a valid PostgreSQL connection URI.');
      }
    }

    // 5. Public HTTPS APP_URL required in production
    const appUrlRaw = env.APP_URL?.trim();
    let appUrlParsed: URL | null = null;
    if (!appUrlRaw) {
      errors.push('APP_URL is required when NODE_ENV=production.');
    } else {
      try {
        appUrlParsed = new URL(appUrlRaw);
        if (appUrlParsed.protocol !== 'https:') {
          errors.push('APP_URL must use https:// in production.');
        }
        if (['localhost', '127.0.0.1', '0.0.0.0'].includes(appUrlParsed.hostname.toLowerCase())) {
          errors.push('APP_URL cannot point to localhost or loopback in production.');
        }
      } catch {
        errors.push('APP_URL must be a valid URL.');
      }
    }

    // 6. Entra ID OIDC + Graph credentials required in production
    const tenantId = env.AZURE_TENANT_ID?.trim() || '';
    const clientId = env.AZURE_CLIENT_ID?.trim() || '';
    const clientSecret = env.AZURE_CLIENT_SECRET?.trim() || '';
    const redirectUri = env.AZURE_REDIRECT_URI?.trim() || '';

    if (!tenantId || !GUID_REGEX.test(tenantId)) {
      errors.push('AZURE_TENANT_ID must be a valid Entra ID Tenant GUID in production.');
    }
    if (!clientId || !GUID_REGEX.test(clientId)) {
      errors.push('AZURE_CLIENT_ID must be a valid Microsoft Entra App Registration GUID in production.');
    }
    if (!clientSecret || clientSecret.length < 12 || WEAK_SECRET_PATTERNS.some((rx) => rx.test(clientSecret))) {
      errors.push('AZURE_CLIENT_SECRET must be set to a real client secret (>= 12 chars) in production.');
    }
    if (!env.BREAK_GLASS_PASSPHRASE?.trim() || env.BREAK_GLASS_PASSPHRASE.trim().length < 12 || WEAK_SECRET_PATTERNS.some((rx) => rx.test(env.BREAK_GLASS_PASSPHRASE!))) {
      errors.push('BREAK_GLASS_PASSPHRASE is required and must be strong (>= 12 chars without weak patterns) when NODE_ENV=production.');
    }
    if (!redirectUri) {
      errors.push('AZURE_REDIRECT_URI is required when NODE_ENV=production.');
    } else {
      try {
        const parsedRedirect = new URL(redirectUri);
        if (parsedRedirect.protocol !== 'https:') {
          errors.push('AZURE_REDIRECT_URI must use https:// in production.');
        }
        if (!parsedRedirect.pathname.endsWith('/api/auth/entra/callback')) {
          errors.push('AZURE_REDIRECT_URI must end with /api/auth/entra/callback.');
        }
        if (appUrlParsed && parsedRedirect.origin !== appUrlParsed.origin) {
          errors.push('AZURE_REDIRECT_URI origin must match APP_URL origin.');
        }
      } catch {
        errors.push('AZURE_REDIRECT_URI is not a valid URL.');
      }
    }
  } else if (requestedSource === 'graph') {
    if (!env.AZURE_TENANT_ID?.trim() || !env.AZURE_CLIENT_ID?.trim() || !env.AZURE_CLIENT_SECRET?.trim()) {
      warnings.push(
        'INTUNE_DATA_SOURCE=graph is set in non-production without complete AZURE_* credentials.'
      );
    }
  }

  return {
    valid: errors.length === 0,
    environment: isProd ? 'production' : env.NODE_ENV || 'development',
    dataSourceMode: requestedSource,
    errors,
    warnings,
  };
}
