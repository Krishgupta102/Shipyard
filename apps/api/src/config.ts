
/**
 * =============================================================================
 * Shipyard API Configuration
 *
 * Validates and exposes typed environment variables for the API service.
 * =============================================================================
 */

const nodeEnv = process.env.NODE_ENV || 'development';

const githubWebhookSecret =
  process.env.GITHUB_WEBHOOK_SECRET ||
  (nodeEnv === 'production' ? '' : 'dev_webhook_secret');

if (nodeEnv === 'production' && !githubWebhookSecret) {
  throw new Error('GITHUB_WEBHOOK_SECRET must be set in production');
}

const corsOrigin = process.env.CORS_ORIGIN || (nodeEnv === 'production' ? '' : 'http://localhost:3000');

if (nodeEnv === 'production' && !corsOrigin) {
  throw new Error('CORS_ORIGIN must be set in production');
}
if (nodeEnv === 'production' && corsOrigin === '*') {
  throw new Error('CORS_ORIGIN must be an explicit dashboard origin when credentials are enabled');
}

const configuredClientId = process.env.GITHUB_CLIENT_ID || '';
const configuredClientSecret = process.env.GITHUB_CLIENT_SECRET || '';
const githubClientId = /^your_/i.test(configuredClientId) ? '' : configuredClientId;
const githubClientSecret = /^your_/i.test(configuredClientSecret) ? '' : configuredClientSecret;
const sessionSecret = process.env.SESSION_SECRET || (nodeEnv === 'production' ? '' : 'dev_session_secret_change_me');
const githubCallbackUrl = process.env.GITHUB_CALLBACK_URL || 'http://localhost:3001/api/auth/github/callback';
const dashboardUrl = process.env.DASHBOARD_URL || 'http://localhost:3000';

if (nodeEnv === 'production' && (!process.env.GITHUB_CALLBACK_URL || !process.env.DASHBOARD_URL)) {
  throw new Error('GITHUB_CALLBACK_URL and DASHBOARD_URL must be explicitly set in production');
}

if (
  nodeEnv === 'production' &&
  (!githubClientId || !githubClientSecret || sessionSecret.length < 32)
) {
  throw new Error(
    'GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET must be set and SESSION_SECRET must contain at least 32 characters in production'
  );
}

export const config = {
  port: parseInt(process.env.API_PORT || '3001', 10),
  nodeEnv,
  databaseUrl:
    process.env.DATABASE_URL ||
    'postgresql://shipyard:shipyard_local_dev@localhost:5432/shipyard',
  redisUrl: process.env.REDIS_URL || 'redis://localhost:6379',
  githubWebhookSecret,
  githubClientId,
  githubClientSecret,
  sessionSecret,
  corsOrigin,
  sessionCookieName: 'shipyard_session',
  sessionTtlSeconds: 60 * 60 * 24 * 7,
  secureCookies: nodeEnv === 'production',
  githubCallbackUrl,
  dashboardUrl,
} as const;
