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
const until = async (fn, what, ms = 10000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(50); }
  throw new Error(`Tempo esgotado esperando: ${what}`);
};

test('pacotes, tempo personalizado, pausa, saldo, desconexão e reinício', async (t) => {
  let streaming = false;
  const calls = [];
  const mock = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      calls.push({ url: req.url, body });
      const out = req.url === '/api/hosts' ? { hosts: [{ uuid: 'h1', backendType: 'native' }] }
        : req.url.endsWith('/apps') ? { apps: [{ id: 7, name: 'Desktop' }] }
          : req.url === '/api/share/status' ? { slots: [{ slot: 2, streaming }] }
            : req.url.endsWith('/activate') ? { url: 'https://exemplo/p/abc', pin: '123456' } : {};
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(out));
    });
  }).listen(0);

  // Pasta com espaço, como acontece no Windows.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aluguel teste-'));
  const port = 4000 + Math.floor(Math.random() * 2000);
  const env = {
    ...process.env, PORT: String(port), PAYMENT_MODE: 'test', AGENT_SECRET: 'segredo-de-teste',
    TURSO_DATABASE_URL: '', TURSO_AUTH_TOKEN: '', DB_FILE: path.join(dir, 'banco.db'),
    CUSTOM_PRICE_PER_MIN: '0.70', CUSTOM_MIN_MINUTES: '10', CUSTOM_MAX_MINUTES: '180',
    FIRST_CONNECT_GRACE_SECONDS: '2', DISCONNECT_GRACE_SECONDS: '2',
    SERVER_URL: `http://127.0.0.1:${port}`, MW_URL: `http://127.0.0.1:${mock.address().port}`,
    MW_APP: 'Desktop', MW_HOST_UUID: '', MW_SLOT: '2', MW_CONTROLE: 'gamepad', POLL_MS: '200',
  };
  const run = (file) => spawn('node', [file], { cwd: root, env, stdio: 'inherit' });
  let site = run('server/src/index.js');
  const agent = run('agent/agent.js');
  const clients = [];
  t.after(() => { clients.forEach((c) => c.close()); site.kill(); agent.kill(); mock.close(); });

  const client = () => {
    const c = { token: '' };
    const socket = io(`http://127.0.0.1:${port}`, { transports: ['websocket'], auth: (cb) => cb({ token: c.token }) });
    c.close = () => socket.close();
    socket.on('state', (s) => { c.state = s; });
    c.send = (ev, data = {}) => new Promise((r) => socket.emit(ev, data, (res) => {
      if (res.token) c.token = res.token;
      r(res);
    }));
    clients.push(c);
    return c;
  };
  await sleep(1200);
  const a = client();
  await until(() => a.state?.public.status === 'free', 'console livre');
  assert.deepEqual(a.state.public.packages.map((p) => p.price), [1, 4.99, 9.99, 19.9]);

  // Tempo personalizado: limites e preço calculado no servidor.
  for (const minutes of [9, 181, 10.5]) {
    assert.equal((await a.send('join', { name: 'Ana', packageId: 'custom', minutes })).ok, false);
  }
  assert.ok((await a.send('join', { name: 'Ana', packageId: 'custom', minutes: 90, price: 0.01 })).ok);
  await until(() => a.state.me.phase === 'payment', 'vez da Ana');
  assert.equal(a.state.me.price, 63);
  assert.ok((await a.send('pay')).ok);
  assert.ok((await a.send('simulate')).ok);
  await until(() => a.state.me.phase === 'playing', 'Ana jogando');
  const code = a.state.me.code;
  assert.match(code, /^\w{4}-\w{4}-\w{4}$/);
  const activation = JSON.parse(calls.find((c) => c.url.endsWith('/activate')).body);
  assert.equal(activation.ttl_secs, 4 * 3600, 'convite dura mais que a sessão');

  // Pausar guarda o que sobrou e libera o console.
  await sleep(1100);
  assert.ok((await a.send('pause')).ok);
  await until(() => a.state.public.status === 'free', 'console liberado');
  const first = (await a.send('balance', { code: code.toLowerCase().replaceAll('-', '') })).seconds;
  assert.ok(first > 5390 && first < 5400, `saldo ${first}`);

  // O saldo sobrevive a um reinício do site.
  const exited = new Promise((r) => site.once('exit', r));
  site.kill('SIGTERM');
  await exited;
  site = run('server/src/index.js');
  await sleep(1500);
  const b = client();
  await until(() => b.state?.public.status === 'free', 'site de volta');
  assert.equal((await b.send('balance', { code })).seconds, first);

  // Usar só o saldo: sem Pix, com confirmação; o mesmo código não entra duas vezes.
  assert.ok((await b.send('join', { name: 'Ana', packageId: 'none', code })).ok);
  assert.equal((await client().send('join', { name: 'Outro', packageId: 'none', code })).ok, false);
  await until(() => b.state.me.phase === 'payment', 'vez com saldo');
  assert.equal((await b.send('pay')).ok, false);
  assert.ok((await b.send('start')).ok);
  await until(() => b.state.me.phase === 'playing', 'jogando com saldo');

  // Stream caiu (mesmo com a aba do site aberta): guarda o saldo sozinho.
  streaming = true;
  await sleep(1000);
  streaming = false;
  await until(() => b.state.me.phase === 'none', 'desconexão detectada');
  assert.match(b.state.me.notice, /falta de conexão/);
  const second = (await b.send('balance', { code })).seconds;
  assert.ok(second < first && second > first - 10, `saldo ${second}`);

  // Saldo + complemento pago somam na mesma sessão.
  streaming = true;
  assert.ok((await b.send('join', { name: 'Ana', packageId: 'p5', code })).ok);
  await until(() => b.state.me.phase === 'payment', 'complemento');
  assert.equal(b.state.me.price, 4.99);
  assert.ok((await b.send('simulate')).ok);
  await until(() => b.state.me.phase === 'playing', 'jogando com complemento');
  assert.ok(Math.abs(b.state.me.msLeft / 1000 - (second + 300)) < 3);
});
