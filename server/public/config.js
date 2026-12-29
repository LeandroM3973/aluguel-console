const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const root = path.join(__dirname, '..');
const envFile = path.join(root, '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

const env = process.env;
const mode = env.PAYMENT_MODE === 'production' ? 'production' : 'test';

const config = {
  port: Number(env.PORT ?? 3000),
  mode,
  agentSecret: env.AGENT_SECRET || 'troque-por-uma-senha-longa-e-aleatoria',
  mpToken: env.MP_ACCESS_TOKEN || '',
  mpWebhookSecret: env.MP_WEBHOOK_SECRET || '',
  publicUrl: (env.PUBLIC_URL || '').replace(/\/$/, ''),
  trustProxy: env.TRUST_PROXY === '1',
  payWindowMs: Number(env.PAY_WINDOW_SECONDS || 120) * 1000,
  prepareTimeoutMs: Number(env.PREPARE_TIMEOUT_SECONDS || 90) * 1000,
  agentOfflineMs: 10_000,
  agentLostMs: Number(env.AGENT_LOST_SECONDS || 60) * 1000,
  firstGraceMs: Number(env.FIRST_CONNECT_GRACE_SECONDS || 120) * 1000,
  graceMs: Number(env.DISCONNECT_GRACE_SECONDS || 60) * 1000,
  dbUrl: env.TURSO_DATABASE_URL
    || pathToFileURL(env.DB_FILE || path.join(root, 'data', 'local.db')).href,
  dbToken: env.TURSO_AUTH_TOKEN || undefined,
  trial: {
    enabled: env.TRIAL_ENABLED !== '0',
    seconds: Number(env.TRIAL_SECONDS || 60),
    limitByIp: env.TRIAL_LIMIT_BY_IP !== '0',
    connectMs: Number(env.TRIAL_CONNECT_SECONDS || 90) * 1000,
  },
  referralBonusSeconds: Number(env.REFERRAL_BONUS_MINUTES || 10) * 60,
  onRender: Boolean(env.RENDER),
  custom: {
    pricePerMinute: Number(env.CUSTOM_PRICE_PER_MIN || 0.7),
    min: Number(env.CUSTOM_MIN_MINUTES || 10),
    max: Number(env.CUSTOM_MAX_MINUTES || 180),
  },
  packages: JSON.parse(fs.readFileSync(env.PACKAGES_FILE || path.join(root, 'packages.json'), 'utf8'))
    .filter((p) => mode === 'test' || !p.testOnly),
};

if (!(config.custom.pricePerMinute > 0 && config.custom.min >= 1 && config.custom.max >= config.custom.min)) {
  throw new Error('Confira CUSTOM_PRICE_PER_MIN, CUSTOM_MIN_MINUTES e CUSTOM_MAX_MINUTES');
}
if (env.RENDER && mode === 'production' && !env.TURSO_DATABASE_URL) {
  throw new Error('No Render, defina TURSO_DATABASE_URL: o disco é apagado e os saldos seriam perdidos');
}

if (mode === 'production') {
  if (!config.mpToken) throw new Error('PAYMENT_MODE=production exige MP_ACCESS_TOKEN no server/.env');
  if (config.agentSecret.length < 24 || config.agentSecret.startsWith('troque')) {
    throw new Error('Em produção, defina um AGENT_SECRET próprio com pelo menos 24 caracteres');
  }
}

module.exports = config;
