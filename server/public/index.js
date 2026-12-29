const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const express = require('express');
const { Server } = require('socket.io');
const config = require('./config');
const { createQueue } = require('./queue');
const { createMercadoPago, validSignature } = require('./mercadopago');
const { createStore } = require('./store');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 4096 });
const gateway = createMercadoPago({ token: config.mpToken, publicUrl: config.publicUrl });

let queue;

function broadcast() {
  const pub = queue.publicState();
  for (const socket of io.sockets.sockets.values()) {
    socket.emit('state', { public: pub, me: queue.privateState(socket.data.token) });
  }
}

if (config.trustProxy) app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' });
  next();
});
app.use(express.json({ limit: '10kb' }));
app.use(express.static(path.join(__dirname, '..', 'public')));

const hash = (s) => crypto.createHash('sha256').update(s).digest();
app.post('/api/agent/poll', (req, res) => {
  const given = (req.get('authorization') || '').replace(/^Bearer /, '');
  if (!crypto.timingSafeEqual(hash(given), hash(config.agentSecret))) {
    return res.status(401).json({ error: 'AGENT_SECRET incorreto' });
  }
  res.json(queue.agentPoll(req.body || {}));
});

app.post('/api/webhooks/mercadopago', (req, res) => {
  if (config.mpWebhookSecret && !validSignature(req, config.mpWebhookSecret)) return res.sendStatus(401);
  const paymentId = String(req.query['data.id'] || req.body?.data?.id || '');
  res.sendStatus(200);
  // Nunca confiamos no corpo do webhook: o status é consultado na API.
  if (paymentId) queue.checkPayment(paymentId).catch((e) => console.error('Webhook:', e.message));
});

io.on('connection', (socket) => {
  socket.data.token = String(socket.handshake.auth?.token || '');
  socket.emit('state', { public: queue.publicState(), me: queue.privateState(socket.data.token) });

  let calls = 0;
  const reset = setInterval(() => { calls = 0; }, 10_000);
  socket.on('disconnect', () => clearInterval(reset));

  const on = (event, fn) => socket.on(event, async (data, ack) => {
    if (typeof ack !== 'function') return;
    try {
      if (++calls > 20) throw new Error('Calma! Muitas ações seguidas.');
      ack({ ok: true, ...(await fn(data || {})) });
      broadcast();
    } catch (e) {
      ack({ ok: false, error: e.message, code: e.code });
    }
  });

  const ip = () => {
    // No Render, o X-Forwarded-For termina em IPs do próprio Render; o do visitante vem aqui.
    const edge = config.onRender && socket.handshake.headers['true-client-ip'];
    if (edge) return String(edge);
    const fwd = config.trustProxy && socket.handshake.headers['x-forwarded-for'];
    return fwd ? String(fwd).split(',').pop().trim() : socket.handshake.address;
  };

  on('join', (d) => {
    const address = ip();
    const { token } = queue.join({ ...d, token: socket.data.token, ip: address });
    // Para conferir no log do Render se o IP detectado é o do visitante.
    console.log(`Entrada na fila, IP ${address.replace(/[.:][^.:]*$/, '.*')}`);
    socket.data.token = token;
    return { token };
  });
  on('leave', () => queue.leave(socket.data.token));
  on('pay', () => queue.createPix(socket.data.token));
  on('simulate', () => queue.simulateApproval(socket.data.token));
  on('start', () => queue.start(socket.data.token));
  on('pause', () => queue.pause(socket.data.token));
  on('balance', (d) => queue.balance(d.code));
});

const safe = (fn) => () => Promise.resolve().then(fn).catch((e) => console.error(e.message));

async function main() {
  const store = await createStore(config);
  const isConnected = (token) => [...io.sockets.sockets.values()].some((s) => s.data.token === token);
  queue = createQueue({ config, gateway, store, isConnected, onChange: () => broadcast() });

  setInterval(safe(() => queue.tick()), 500);
  setInterval(safe(() => queue.pollPayment()), 4000);
  setInterval(safe(() => queue.processReleases()), 10_000);
  let wasOnline = false;
  setInterval(() => {
    if (wasOnline !== queue.agentOnline()) { wasOnline = queue.agentOnline(); broadcast(); }
  }, 2000);

  // O Render avisa com SIGTERM antes de desligar: grava o que falta.
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.once(signal, async () => {
      await Promise.race([store.flush(), new Promise((r) => setTimeout(r, 8000))]);
      process.exit(0);
    });
  }

  server.listen(config.port, () => {
    console.log(`Site no ar: http://localhost:${server.address().port}  (modo: ${config.mode})`);
    console.log(config.dbUrl.startsWith('file:') ? 'Banco: arquivo local' : 'Banco: Turso (nuvem)');
    if (config.mode === 'test') console.log('MODO TESTE: qualquer visitante pode simular pagamento. Não divulgue o link.');
  });
}

main().catch((e) => { console.error('Não consegui iniciar:', e.message); process.exit(1); });
