// Agente local: pergunta ao site a cada 2 s como o PC deve estar e ajusta o MoonlightWeb.
// Só faz conexões de saída: não precisa abrir porta nem se preocupar com CGNAT.
const fs = require('node:fs');
const path = require('node:path');
const { createMoonlightWeb } = require('./moonlightweb');

const envFile = path.join(__dirname, '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
const env = process.env;

const SIMULAR = process.argv.includes('--simular');
const SERVER = (env.SERVER_URL || 'http://localhost:3000').replace(/\/$/, '');
const SECRET = env.AGENT_SECRET || 'troque-por-uma-senha-longa-e-aleatoria';
const INTERVAL = Number(env.POLL_MS || 2000);
const log = (...a) => console.log(new Date().toLocaleTimeString('pt-BR'), ...a);

const slot = Number(env.MW_SLOT || 2);
const mw = SIMULAR
  ? {
    invite: async () => ({ url: 'https://example.com/', pin: String(Math.floor(Math.random() * 1e6)).padStart(6, '0') }),
    revoke: async () => {},
    check: async () => {},
    streaming: async () => null,
  }
  : createMoonlightWeb({
    url: env.MW_URL || 'https://127.0.0.1',
    slot,
    hostUuid: env.MW_HOST_UUID || '',
    appName: env.MW_APP || '',
    controle: env.MW_CONTROLE || 'gamepad',
  });

async function listar() {
  for (const host of await mw.hosts()) {
    console.log(`\nHost: ${host.name}\n  MW_HOST_UUID=${host.uuid}`);
    try {
      for (const app of await mw.apps(host.uuid)) console.log(`  MW_APP=${app.name}`);
    } catch (e) { console.log('  (sem lista de apps)', e.message); }
  }
}

// Na partida não sabemos o que ficou aberto: tratamos como ocupado até revogar.
let holding = { sessionId: 'desconhecida' };
let deadline = 0;
let expired = null; // sessão já encerrada pelo relógio local: não recriar
let error = null;
let lastLog = '';
let ready = false;
let nextCheck = 0;
let lastContact = Date.now();
// Sem falar com o site por esse tempo, encerra: o site guarda o saldo do cliente.
const LOST_MS = Number(env.LOST_CONTACT_SECONDS || 45) * 1000;

async function stop(reason) {
  await mw.revoke();
  log(`Sessão encerrada (${reason}).`);
  holding = null;
}

async function step() {
  // 1) Relógio local: derruba no fim do tempo mesmo se a internet cair.
  if (holding?.pin && Date.now() >= deadline) {
    expired = holding.sessionId;
    await stop('tempo esgotado');
  }

  if (holding?.pin && Date.now() - lastContact > LOST_MS) await stop('sem contato com o site');

  // 2) Confere a cada 15 s se dá para vender (MoonlightWeb no ar e jogo existente).
  if (Date.now() >= nextCheck) {
    try {
      await mw.check();
      ready = true;
      error = null;
      nextCheck = Date.now() + 15_000;
    } catch (e) {
      ready = false;
      error = e.message;
      if (error !== lastLog) log('MoonlightWeb indisponível:', error);
      lastLog = error;
    }
  }

  // 3) Pergunta ao site.
  const res = await fetch(`${SERVER}/api/agent/poll`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${SECRET}` },
    body: JSON.stringify({ holding, ready, error, streaming: holding?.pin ? await mw.streaming() : null }),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`Site respondeu ${res.status}${res.status === 401 ? ' (AGENT_SECRET diferente?)' : ''}`);
  const { desired } = await res.json();
  lastContact = Date.now();

  // 4) Ajusta o PC.
  if (holding && holding.sessionId !== desired?.sessionId) await stop('pedido do site');
  if (!desired || desired.sessionId === expired) return false;
  deadline = Date.now() + desired.remainingSeconds * 1000;
  if (!holding && desired.remainingSeconds > 1) {
    holding = { sessionId: 'desconhecida' }; // se falhar no meio, revoga na volta seguinte
    holding = { sessionId: desired.sessionId, ...(await mw.invite(desired.remainingSeconds)) };
    log(`Convite criado, PIN ${holding.pin}.`);
    return true; // avisa o site sem esperar
  }
  return false;
}

async function main() {
  if (process.argv.includes('--listar')) return listar();
  if (!SIMULAR && !env.MW_APP) throw new Error('Preencha MW_APP em agent/.env (veja: npm run agente:listar)');
  log(`Agente ligado${SIMULAR ? ' em modo SIMULADO' : ''}. Site: ${SERVER}`);
  let stopping = false;
  const shutdown = async () => {
    stopping = true;
    try { await mw.revoke(); log('Convite revogado. Até mais.'); } catch (e) { log('Falha ao revogar:', e.message); }
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  while (!stopping) {
    let again = false;
    try {
      again = await step();
      if (ready) { error = null; lastLog = ''; }
    } catch (e) {
      error = e.cause?.code ? `${e.message} (${e.cause.code})` : e.message;
      if (error !== lastLog) log('Erro:', error);
      lastLog = error;
    }
    if (!again) await new Promise((r) => setTimeout(r, INTERVAL));
  }
}

main().catch((e) => { console.error(e.message); process.exitCode = 1; });
