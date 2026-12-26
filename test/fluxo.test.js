// Fluxo completo: site + agente de verdade + um MoonlightWeb de mentira.
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { io } = require('socket.io-client');

const root = path.join(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, what, ms = 8000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(50); }
  throw new Error(`Tempo esgotado esperando: ${what}`);
};

test('fila, pagamento simulado, PIN, fim do tempo e próximo da fila', async (t) => {
  const calls = [];
  const mock = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      calls.push({ url: req.url, body });
      const out = req.url === '/api/hosts' ? { hosts: [{ uuid: 'h1', backendType: 'native' }] }
        : req.url.endsWith('/apps') ? { apps: [{ id: 7, name: 'Desktop' }] }
          : req.url.endsWith('/activate') ? { url: 'https://exemplo/p/abc', pin: '123456' } : {};
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(out));
    });
  }).listen(0);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aluguel-'));
  fs.writeFileSync(path.join(dir, 'packs.json'), JSON.stringify([{ id: 'curto', label: '3 s', minutes: 0.05, price: 1 }]));
  const port = 3000 + Math.floor(Math.random() * 2000) + 1000;
  const env = {
    ...process.env, PORT: String(port), PAYMENT_MODE: 'test', AGENT_SECRET: 'segredo-de-teste',
    PAY_WINDOW_SECONDS: '2', STATE_FILE: path.join(dir, 'state.json'), PACKAGES_FILE: path.join(dir, 'packs.json'),
    SERVER_URL: `http://127.0.0.1:${port}`, MW_URL: `http://127.0.0.1:${mock.address().port}`,
    MW_APP: 'Desktop', MW_HOST_UUID: '', MW_SLOT: '2', MW_CONTROLE: 'gamepad', POLL_MS: '200',
  };
  const procs = ['server/src/index.js', 'agent/agent.js'].map((f) => spawn('node', [f], { cwd: root, env, stdio: 'inherit' }));
  const clients = [];
  t.after(() => { clients.forEach((c) => c.close()); procs.forEach((p) => p.kill()); mock.close(); });

  await sleep(1000);
  const client = () => {
    const socket = io(`http://127.0.0.1:${port}`, { transports: ['websocket'] });
    const c = { socket, close: () => socket.close() };
    socket.on('state', (s) => { c.state = s; });
    c.send = (ev, data = {}) => new Promise((r) => socket.emit(ev, data, r));
    clients.push(c);
    return c;
  };
  const a = client();
  const b = client();
  await until(() => a.state?.public.status === 'free' && b.state, 'console livre');

  assert.ok((await a.send('join', { name: 'Ana', packageId: 'curto' })).ok);
  assert.ok((await b.send('join', { name: 'Bia', packageId: 'curto' })).ok);
  assert.equal((await b.send('simulate')).ok, false, 'quem não está na vez não paga');
  await until(() => b.state.me.phase === 'waiting', 'Bia na fila');
  assert.ok((await a.send('pay')).ok);
  assert.ok((await a.send('simulate')).ok);

  await until(() => a.state.me.phase === 'playing', 'Ana jogando');
  assert.equal(a.state.me.access.pin, '123456');
  assert.equal(b.state.me.access, undefined, 'PIN não vaza para outros');
  const perms = calls.find((c) => c.url.endsWith('/permissions'));
  assert.deepEqual(JSON.parse(perms.body), { gamepad: true, keyboardMouse: false, hid: false });

  const before = calls.filter((c) => c.url.endsWith('/deactivate')).length;
  await until(() => b.state.me.phase === 'payment', 'vez da Bia');
  assert.ok(calls.filter((c) => c.url.endsWith('/deactivate')).length > before, 'sessão derrubada');
  assert.match(a.state.me.notice, /tempo acabou/);

  await until(() => b.state.me.phase === 'none', 'Bia perde a vez sem pagar');
  assert.match(b.state.me.notice, /pagar/);
});
