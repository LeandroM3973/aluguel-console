const fs = require('node:fs');
const path = require('node:path');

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
  stateFile: env.STATE_FILE || path.join(root, 'data', 'state.json'),
  packages: JSON.parse(fs.readFileSync(env.PACKAGES_FILE || path.join(root, 'packages.json'), 'utf8'))
    .filter((p) => mode === 'test' || !p.testOnly),
};

if (mode === 'production') {
  if (!config.mpToken) throw new Error('PAYMENT_MODE=production exige MP_ACCESS_TOKEN no server/.env');
  if (config.agentSecret.length < 24 || config.agentSecret.startsWith('troque')) {
    throw new Error('Em produção, defina um AGENT_SECRET próprio com pelo menos 24 caracteres');
  }
}

module.exports = config;
