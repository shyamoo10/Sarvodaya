import { isIP } from 'node:net';

/**
 * Guards against a non-production start on a server.
 *
 * A deploy that forgets NODE_ENV must not fall back to development mode: there
 * the fixed OTP works and anyone can log in as the seeded admin. NODE_ENV is
 * therefore required, and a value other than "production" is only allowed on
 * a local machine.
 */

/** Host names that mean "this machine". */
const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1', '0.0.0.0', '::']);

/** Services on the same Docker Compose network count as local too. */
const LOCAL_SERVICE_HOSTNAMES = new Set(['postgres', 'redis', 'api']);

/**
 * A service URL is local when its host is loopback, "localhost" or one of the
 * Compose service names (the API reaches Postgres and Redis by service name).
 */
export function isLocalServiceUrl(value: string): boolean {
  let hostname: string;
  try {
    hostname = new URL(value).hostname.replace(/^\[|\]$/g, '').toLowerCase();
  } catch {
    return false;
  }
  if (LOCAL_HOSTNAMES.has(hostname) || LOCAL_SERVICE_HOSTNAMES.has(hostname)) return true;
  if (isIP(hostname) === 4 && hostname.startsWith('127.')) return true;
  return false;
}

/**
 * A wildcard origin in production opens the API to every website. Refuse to
 * start until the allowed origins are listed explicitly.
 */
export function assertSafeCorsOrigins(nodeEnv: string, corsOrigins: string[]): void {
  if (nodeEnv === 'production' && corsOrigins.includes('*')) {
    throw new Error(
      'Refusing to start: CORS_ORIGINS must not contain "*" in production. List the allowed origins explicitly.',
    );
  }
}

/**
 * Production needs a real OTP SMS provider, because the fixed development OTP
 * is disabled there and the logging stub would send nothing.
 */
export function assertOtpSmsConfigured(nodeEnv: string, isConfigured: boolean): void {
  if (nodeEnv === 'production' && !isConfigured) {
    throw new Error(
      'Refusing to start: no OTP SMS provider is configured. Set OTP_SMS_PROVIDER to MSG91 or TWILIO and add its settings (see .env.example).',
    );
  }
}

export type RuntimeInput = {
  nodeEnv: string;
  databaseUrl: string;
  redisUrl: string;
  /** Set by hosting platforms; a present value means "not running locally". */
  hostingEnv?: Record<string, string | undefined>;
};

/**
 * True when the process looks like it runs on a developer machine: both the
 * database and Redis are local, and no hosting platform marker is set.
 */
export function isLocalRuntime(input: RuntimeInput): boolean {
  const hosting = input.hostingEnv ?? {};
  const hostMarkers = [
    'RENDER',
    'RAILWAY_ENVIRONMENT',
    'FLY_APP_NAME',
    'DYNO',
    'K_SERVICE',
    'AWS_EXECUTION_ENV',
    'ECS_CONTAINER_METADATA_URI',
    'VERCEL',
    'AZURE_FUNCTIONS_ENVIRONMENT',
    'WEBSITE_SITE_NAME',
    'GOOGLE_CLOUD_PROJECT',
    'APP_ENGINE_SERVICE',
  ];
  if (hostMarkers.some((name) => Boolean(hosting[name]))) return false;
  return isLocalServiceUrl(input.databaseUrl) && isLocalServiceUrl(input.redisUrl);
}

/**
 * Throws when a non-production process is not on a local machine.
 * Returns a short explanation instead when starting is allowed.
 */
export function assertSafeNodeEnv(input: RuntimeInput): string {
  if (input.nodeEnv === 'production') return 'production mode';
  if (isLocalRuntime(input)) return `non-production mode (${input.nodeEnv}) on a local machine`;
  throw new Error(
    `Refusing to start with NODE_ENV="${input.nodeEnv}". Non-production mode is only allowed ` +
      'on a local machine. Set NODE_ENV=production before deploying.',
  );
}
