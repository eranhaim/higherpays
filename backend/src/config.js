'use strict';
require('dotenv').config();

// Central config. Real secrets come from the environment (.env locally,
// the host's secret manager in production) — never hard-coded here.
function required(name, fallback) {
  const v = process.env[name] ?? fallback;
  if (v === undefined) {
    // In production we refuse to boot without critical secrets.
    if (process.env.NODE_ENV === 'production') {
      throw new Error(`Missing required env var: ${name}`);
    }
    return undefined;
  }
  return v;
}

function oneOf(name, fallback, choices) {
  const value = String(process.env[name] || fallback).trim().toLowerCase();
  if (!choices.includes(value)) {
    throw new Error(`${name} must be one of: ${choices.join(', ')}`);
  }
  return value;
}

const config = {
  env: process.env.NODE_ENV || 'development',
  port: parseInt(process.env.PORT || '3000', 10),

  databaseUrl: required('DATABASE_URL', 'postgres://postgres@localhost:5432/higherpays'),

  // JWT signing. MUST be set to a long random value in production.
  jwtSecret: required('JWT_SECRET', 'dev-only-insecure-secret-change-me'),
  accessTokenTtl: process.env.ACCESS_TOKEN_TTL || '15m',
  sessionAbsoluteDays: parseInt(process.env.SESSION_ABSOLUTE_DAYS || process.env.REFRESH_TOKEN_DAYS || '30', 10),
  sessionInactivityHours: parseFloat(process.env.SESSION_INACTIVITY_HOURS || '6'),

  // Supported agency and link currencies. FX is deliberately out of scope:
  // every workspace keeps its own currency and all amounts stay in it.
  supportedCurrencies: (process.env.SUPPORTED_CURRENCIES || 'EUR,USD,GBP').split(',').map((c) => c.trim().toUpperCase()),

  // ── MantaPay (payment provider) ─────────────────────────────────────────
  // Hosted-page base URL. The per-merchant hash key is resolved per workspace
  // via workspaces.provider_config_ref (which names an env var), never stored
  // in the database.
  mantapayHostedBase: process.env.MANTAPAY_HOSTED_BASE || 'https://uiservices.mantapay.biz',
  // Status check / server-to-server; different host from the hosted page.
  mantapaySearchBase: process.env.MANTAPAY_SEARCH_BASE || 'https://webservices.mantapay.biz',
  mantapayProcessBase: process.env.MANTAPAY_PROCESS_BASE || 'https://process.mantapay.biz',
  mantapayHttpTimeoutMs: parseInt(process.env.MANTAPAY_HTTP_TIMEOUT_MS || '10000', 10),
  mantapayCpm: process.env.MANTAPAY_CPM || '743',
  // `additive` is the proven live contract. `included` must remain opt-in until
  // MantaPay confirms its bank-side fix and exact fee-field contract are live.
  mantapayFeeMode: oneOf('MANTAPAY_FEE_MODE', 'additive', ['additive', 'included']),
  // Webservices login credentials (Search API + payouts). Use their API-user
  // role so a human rotating their portal password doesn't break the link.
  mantapayApiEmail: process.env.MANTAPAY_API_EMAIL || null,
  mantapayApiUsername: process.env.MANTAPAY_API_USERNAME || null,
  mantapayApiPassword: process.env.MANTAPAY_API_PASSWORD || null,
  mantapayAppToken: process.env.MANTAPAY_APP_TOKEN || null,
  mantapaySearchSalt: process.env.MANTAPAY_SEARCH_SALT || null,
  // Refund flow is a two-step request approved by their admins and isn't
  // implemented yet; until then the console records refunds issued in their
  // dashboard. Flip on once the refund API is built.
  mantapayRefundEnabled: String(process.env.MANTAPAY_REFUND_ENABLED || '') === 'true',
  // Fallback merchant id / hash key when a workspace hasn't been configured
  // individually. Production workspaces should override via provider_config_ref.
  mantapayMerchantId: process.env.MANTAPAY_MERCHANT_ID || null,
  mantapayHashKey: process.env.MANTAPAY_HASH_KEY || null,

  // Telegram fan-out. One HigherPays-owned bot delivers to every workspace's
  // chat; workspaces store only a chat id, never a secret.
  telegramBotToken: process.env.TELEGRAM_BOT_TOKEN || null,
  telegramApiBase: process.env.TELEGRAM_API_BASE || 'https://api.telegram.org',

  // Public base URL of THIS backend, used to build each workspace's notifyUrl
  // (e.g. https://api.higherpays.com). If unset, MantaPay falls back to the
  // URL configured on the merchant profile.
  webhookPublicBase: process.env.WEBHOOK_PUBLIC_BASE || null,
  // Where the console is served, for the links we put in emails.
  appPublicBase: (process.env.APP_PUBLIC_BASE || 'https://higherpays.com').replace(/\/$/, ''),
  // A single-use payment link dies this long after creation if nobody pays,
  // unless it was created with no expiry (expires_at NULL).
  // MantaPay honours ExpiredOn on the hosted page; the reconciler mirrors it.
  linkTtlMinutes: parseInt(process.env.LINK_TTL_MINUTES || String(48 * 60), 10),
  // Marketplace integration secrets are dedicated service credentials. The
  // raw API key and event signing secret never enter the database.
  marketplaceIntegrationApiKeyHash: process.env.MARKETPLACE_INTEGRATION_API_KEY_HASH || null,
  marketplaceWorkspaceId: process.env.MARKETPLACE_WORKSPACE_ID || null,
  marketplaceAccountId: process.env.MARKETPLACE_ACCOUNT_ID || null,
  marketplaceAgentId: process.env.MARKETPLACE_AGENT_ID || null,
  marketplaceWebhookUrl: process.env.MARKETPLACE_WEBHOOK_URL || null,
  marketplaceWebhookSigningSecret: process.env.MARKETPLACE_WEBHOOK_SIGNING_SECRET || null,

  // The S3-compatible bucket that deploy/backup-postgres.sh uploads database
  // dumps to. The platform console lists them and hands out download links.
  backupS3Bucket: process.env.BACKUP_S3_BUCKET || null,
  backupS3Endpoint: process.env.BACKUP_S3_ENDPOINT || null,
  backupS3Region: process.env.BACKUP_S3_REGION || 'us-east-1',
  backupS3AccessKeyId: process.env.BACKUP_S3_ACCESS_KEY_ID || null,
  backupS3SecretAccessKey: process.env.BACKUP_S3_SECRET_ACCESS_KEY || null,

  // Browser origins allowed to call the API directly. In production the
  // frontend is served from the same origin (nginx proxies /api), so this
  // only matters for local development and any future separate host.
  corsOrigins: (process.env.CORS_ORIGINS || 'https://higherpays.com,https://www.higherpays.com,http://localhost:5173')
    .split(',').map((o) => o.trim()).filter(Boolean),
};

// Check the property, not a specific string: a guard that matches one exact
// dev value is routed around by any other weak default.
const MIN_JWT_SECRET_LENGTH = 32;
if (config.env === 'production' && String(config.jwtSecret || '').length < MIN_JWT_SECRET_LENGTH) {
  throw new Error(`JWT_SECRET must be at least ${MIN_JWT_SECRET_LENGTH} characters in production`);
}

// Optional integrations, with the env var that turns each one on. Logged at
// boot so a missing value is a visible line in the logs, not a silent gap.
config.integrations = [
  { name: 'MantaPay checkout', enabled: Boolean(config.mantapayMerchantId && config.mantapayHashKey), needs: 'MANTAPAY_MERCHANT_ID, MANTAPAY_HASH_KEY', feeMode: config.mantapayFeeMode },
  { name: 'MantaPay webhook URL', enabled: Boolean(config.webhookPublicBase), needs: 'WEBHOOK_PUBLIC_BASE' },
  { name: 'MantaPay Search API credentials', enabled: Boolean(config.mantapayApiEmail && config.mantapayApiUsername && config.mantapayApiPassword && config.mantapayAppToken && config.mantapaySearchSalt), needs: 'MANTAPAY_API_EMAIL, MANTAPAY_API_USERNAME, MANTAPAY_API_PASSWORD, MANTAPAY_APP_TOKEN, MANTAPAY_SEARCH_SALT' },
  { name: 'MantaPay refunds', enabled: config.mantapayRefundEnabled, needs: 'MANTAPAY_REFUND_ENABLED=true' },
  { name: 'Telegram notifications', enabled: Boolean(config.telegramBotToken), needs: 'TELEGRAM_BOT_TOKEN' },
  { name: 'Database backup downloads', enabled: Boolean(config.backupS3Bucket && config.backupS3Endpoint && config.backupS3AccessKeyId && config.backupS3SecretAccessKey), needs: 'BACKUP_S3_BUCKET, BACKUP_S3_ENDPOINT, BACKUP_S3_ACCESS_KEY_ID, BACKUP_S3_SECRET_ACCESS_KEY' },
  { name: 'Marketplace checkout', enabled: Boolean(
    config.marketplaceIntegrationApiKeyHash
    && config.marketplaceWorkspaceId
    && config.marketplaceAccountId
    && config.marketplaceWebhookUrl
    && config.marketplaceWebhookSigningSecret,
  ), needs: 'MARKETPLACE_INTEGRATION_API_KEY_HASH, MARKETPLACE_WORKSPACE_ID, MARKETPLACE_ACCOUNT_ID, MARKETPLACE_WEBHOOK_URL, MARKETPLACE_WEBHOOK_SIGNING_SECRET' },
];

module.exports = config;
