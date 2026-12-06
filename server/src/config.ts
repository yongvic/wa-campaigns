import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getCountries, type CountryCode } from 'libphonenumber-js';

/** Hard floor between two recipients. Below this, WhatsApp bans quickly; no setting can go lower. */
export const MIN_DELAY_FLOOR_MS = 2000;
export const MAX_DELAY_MS = 10 * 60 * 1000;
export const MAX_RECIPIENTS_PER_CAMPAIGN = 10_000;

const PLACEHOLDER_PASSWORDS = new Set(['changeme', 'change-me', 'change-me-strong-password', 'admin', 'password']);
const PLACEHOLDER_SECRETS = new Set(['dev-only-change-me', 'replace-with-long-random-string']);
const PLACEHOLDER_GOWA_AUTH = new Set(['gowa:change-me-gowa-password', 'gowa:secret']);

export interface AppConfig {
  port: number;
  nodeEnv: string;
  isProd: boolean;
  sessionSecret: string;
  dashboardUser: string;
  dashboardPassword: string;
  dataDir: string;
  staticDir: string | undefined;
  mediaMaxUploadBytes: number;
  gowaBaseUrl: string;
  gowaBasicAuth: string;
  gowaDeviceId: string;
  campaignDelayMinMs: number;
  campaignDelayMaxMs: number;
  dailyLimit: number;
  defaultCountry: CountryCode | undefined;
  trustProxy: number | false;
  cookieSecure: boolean;
  version: string;
}

export interface ConfigResult {
  config: AppConfig;
  errors: string[];
  warnings: string[];
}

function readVersion(): string {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pkg = JSON.parse(fs.readFileSync(path.resolve(here, '../package.json'), 'utf8')) as {
      version?: string;
    };
    return pkg.version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/**
 * Reads and validates the environment. Never throws: every problem is reported in `errors`
 * (fatal) or `warnings`, so the caller decides how to fail and tests can inspect the result.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): ConfigResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const nodeEnv = env.NODE_ENV || 'development';
  const isProd = nodeEnv === 'production';

  const int = (name: string, fallback: number, min: number, max: number): number => {
    const raw = env[name];
    if (raw === undefined || raw.trim() === '') return fallback;
    if (!/^\d+$/.test(raw.trim())) {
      errors.push(`${name} must be a whole number (got "${raw}")`);
      return fallback;
    }
    const n = Number(raw);
    if (n < min || n > max) {
      errors.push(`${name} must be between ${min} and ${max} (got ${n})`);
      return fallback;
    }
    return n;
  };

  const str = (name: string): string => (env[name] ?? '').trim();

  // Secrets: development may run with obvious defaults (and says so); production refuses to start.
  let dashboardUser = str('DASHBOARD_USER');
  let dashboardPassword = env.DASHBOARD_PASSWORD ?? '';
  let sessionSecret = env.SESSION_SECRET ?? '';
  const gowaBasicAuth = str('GOWA_BASIC_AUTH');

  if (isProd) {
    if (!dashboardUser) errors.push('DASHBOARD_USER is required in production');
    if (dashboardPassword.length < 12) {
      errors.push('DASHBOARD_PASSWORD must be at least 12 characters in production');
    } else if (PLACEHOLDER_PASSWORDS.has(dashboardPassword.toLowerCase())) {
      errors.push('DASHBOARD_PASSWORD still has the example value; choose your own');
    }
    if (sessionSecret.length < 32) {
      errors.push('SESSION_SECRET must be at least 32 characters in production (openssl rand -hex 32)');
    } else if (PLACEHOLDER_SECRETS.has(sessionSecret)) {
      errors.push('SESSION_SECRET still has the example value; generate one with: openssl rand -hex 32');
    }
    if (!gowaBasicAuth || !gowaBasicAuth.includes(':')) {
      errors.push('GOWA_BASIC_AUTH is required in production, as user:password');
    } else if (PLACEHOLDER_GOWA_AUTH.has(gowaBasicAuth)) {
      errors.push('GOWA_BASIC_AUTH still has the example value; choose your own');
    }
  } else {
    if (!dashboardUser) dashboardUser = 'admin';
    if (!dashboardPassword) {
      dashboardPassword = 'changeme';
      warnings.push('DASHBOARD_PASSWORD is not set: using "changeme" (development only)');
    }
    if (!sessionSecret) {
      sessionSecret = 'dev-only-session-secret-not-for-production';
      warnings.push('SESSION_SECRET is not set: using a development value');
    }
  }

  const delayMin = int('CAMPAIGN_DELAY_MIN_MS', 3000, MIN_DELAY_FLOOR_MS, MAX_DELAY_MS);
  const delayMax = int('CAMPAIGN_DELAY_MAX_MS', 10000, MIN_DELAY_FLOOR_MS, MAX_DELAY_MS);
  if (delayMax < delayMin) {
    errors.push(`CAMPAIGN_DELAY_MAX_MS (${delayMax}) must be greater than or equal to CAMPAIGN_DELAY_MIN_MS (${delayMin})`);
  }

  let defaultCountry: CountryCode | undefined;
  const countryRaw = str('DEFAULT_COUNTRY').toUpperCase();
  if (countryRaw) {
    if ((getCountries() as string[]).includes(countryRaw)) {
      defaultCountry = countryRaw as CountryCode;
    } else {
      errors.push(`DEFAULT_COUNTRY must be a two-letter country code such as TG or FR (got "${countryRaw}")`);
    }
  }

  let trustProxy: number | false = false;
  const trustRaw = str('TRUST_PROXY').toLowerCase();
  if (trustRaw && trustRaw !== 'false' && trustRaw !== '0') {
    if (trustRaw === 'true') trustProxy = 1;
    else if (/^\d+$/.test(trustRaw)) trustProxy = Number(trustRaw);
    else errors.push(`TRUST_PROXY must be false or a number of proxy hops (got "${trustRaw}")`);
  }

  const cookieSecure = str('COOKIE_SECURE').toLowerCase() === 'true';
  if (isProd && !cookieSecure) {
    warnings.push('COOKIE_SECURE is not true: the session cookie travels over plain HTTP. Enable HTTPS.');
  }

  const deviceId = str('GOWA_DEVICE_ID') || 'main';
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(deviceId)) {
    errors.push('GOWA_DEVICE_ID may only contain letters, digits, - and _');
  }

  const config: AppConfig = {
    port: int('PORT', 8080, 1, 65535),
    nodeEnv,
    isProd,
    sessionSecret,
    dashboardUser,
    dashboardPassword,
    dataDir: str('DATA_DIR') || path.resolve(process.cwd(), 'data'),
    staticDir: str('STATIC_DIR') || undefined,
    mediaMaxUploadBytes: int('MEDIA_MAX_UPLOAD_BYTES', 100 * 1024 * 1024, 1024 * 1024, 100 * 1024 * 1024),
    gowaBaseUrl: (str('GOWA_BASE_URL') || 'http://127.0.0.1:3000').replace(/\/+$/, ''),
    gowaBasicAuth,
    gowaDeviceId: deviceId,
    campaignDelayMinMs: delayMin,
    campaignDelayMaxMs: delayMax,
    dailyLimit: int('CAMPAIGN_DAILY_LIMIT', 0, 0, 1_000_000),
    defaultCountry,
    trustProxy,
    cookieSecure,
    version: str('APP_VERSION') || readVersion(),
  };

  return { config, errors, warnings };
}

const loaded = loadConfig();

/** Validated configuration of this process. `index.ts` refuses to start if `configErrors` is not empty. */
export const config: AppConfig = loaded.config;
export const configErrors: readonly string[] = loaded.errors;
export const configWarnings: readonly string[] = loaded.warnings;
