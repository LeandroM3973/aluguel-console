// Máquina de estados da fila. Só existe UMA vez ativa (current):
//   payment   -> chegou a vez, tem 2 min para pagar o Pix
//   preparing -> pago, esperando o agente do PC criar o convite (link + PIN)
//   playing   -> cronômetro correndo
//   ending    -> esperando o agente confirmar que derrubou a sessão
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const id = () => crypto.randomUUID();

function createQueue({ config, gateway, onChange }) {
  let state = { queue: [], current: null, notices: {}, releases: [] };
  let lastAgentPoll = 0;
  let agentReady = false; // o agente confirmou que o MoonlightWeb responde
  let agentError = null;
  let busy = false; // consulta/criação de Pix em andamento

  try {
    const saved = JSON.parse(fs.readFileSync(config.stateFile, 'utf8'));
    // Fila de teste nunca passa para produção (e vice-versa).
    if (saved.mode === config.mode) state = { ...state, ...saved };
  } catch (e) {
    if (e.code !== 'ENOENT') console.error('Não consegui ler o estado salvo:', e.message);
  }

  function changed() {
    fs.mkdirSync(path.dirname(config.stateFile), { recursive: true });
    fs.writeFileSync(`${config.stateFile}.tmp`, JSON.stringify({ ...state, mode: config.mode }));
    fs.renameSync(`${config.stateFile}.tmp`, config.stateFile);
    onChange();
  }

  const agentOnline = () => agentReady && Date.now() - lastAgentPoll < config.agentOfflineMs;
  const find = (token) => (state.current?.token === token && state.current.phase !== 'ending'
    ? state.current
    : state.queue.find((e) => e.token === token));

  function notice(token, text) {
    state.notices[token] = text;
    const keys = Object.keys(state.notices);
    if (keys.length > 200) delete state.notices[keys[0]];
  }

  // Pagamento que não vai mais virar sessão: cancelar, ou estornar se já foi pago.
  function release(paymentId) {
    if (paymentId && config.mode === 'production') state.releases.push(paymentId);
  }

  async function processReleases() {
    for (const paymentId of [...state.releases]) {
      try {
        const { status } = await gateway.get(paymentId);
        if (status === 'approved') {
          await gateway.refund(paymentId);
          console.log(`Pagamento ${paymentId} estornado.`);
        } else if (status === 'pending' || status === 'in_process') {
          await gateway.cancel(paymentId);
        }
        state.releases = state.releases.filter((x) => x !== paymentId);
        changed();
      } catch (e) {
        console.error(`ATENÇÃO: não consegui cancelar/estornar ${paymentId} (vou tentar de novo): ${e.message}`);
      }
    }
  }

  function promote() {
    if (state.current || !state.queue.length || !agentOnline()) return;
    const entry = state.queue.shift();
    state.current = { ...entry, phase: 'payment', deadline: Date.now() + config.payWindowMs, payment: null };
    delete state.notices[entry.token];
    changed();
  }

  function markPaid(c) {
    c.phase = 'preparing';
    c.deadline = Date.now() + config.prepareTimeoutMs;
    changed();
  }

  // Consulta o Mercado Pago; só libera se status, valor e referência baterem.
  async function checkPayment(paymentId) {
    const c = state.current;
    if (config.mode !== 'production' || c?.phase !== 'payment' || c.payment?.id !== paymentId) return false;
    const p = await gateway.get(paymentId);
    if (state.current !== c || c.phase !== 'payment') return false;
    if (p.status === 'approved' && p.reference === c.id && p.amount >= c.pack.price) {
      markPaid(c);
      return true;
    }
    return false;
  }

  async function expirePayment(c) {
    if (c.payment) {
      try {
        if (await checkPayment(c.payment.id)) return; // pagou no último segundo
      } catch (e) {
        console.error('Erro na última consulta do Pix:', e.message);
      }
    }
    if (state.current !== c || c.phase !== 'payment') return;
    release(c.payment?.id);
    notice(c.token, 'O tempo para pagar acabou e a vez passou. Entre na fila de novo quando quiser.');
    state.current = null;
    changed();
    promote();
  }

  function endSession(c, message) {
    c.phase = 'ending';
    c.access = null;
    notice(c.token, message);
    changed();
  }

  async function tick() {
    const c = state.current;
    const now = Date.now();
    if (!c) return promote();
    if (c.phase === 'payment' && now >= c.deadline && !busy) {
      busy = true;
      try { await expirePayment(c); } finally { busy = false; }
    } else if (c.phase === 'preparing' && now >= c.deadline) {
      release(c.payment?.id);
      console.error('Sessão paga não foi preparada a tempo.', agentError || '');
      endSession(c, config.mode === 'production'
        ? 'Não foi possível abrir o console. Seu pagamento será estornado.'
        : 'Não foi possível abrir o console (veja a janela do agente).');
    } else if (c.phase === 'playing' && now >= c.endsAt) {
      endSession(c, 'Seu tempo acabou. Obrigado por jogar!');
    }
  }

  return {
    tick,
    processReleases,
    checkPayment,
    pollPayment: () => (state.current?.payment && !busy ? checkPayment(state.current.payment.id) : null),

    join({ token, name, email, packageId, ip }) {
      if (token && find(token)) return { token };
      const pack = config.packages.find((p) => p.id === packageId);
      name = String(name || '').trim().slice(0, 30);
      email = String(email || '').trim().slice(0, 120);
      if (!pack) throw new Error('Escolha um pacote.');
      if (!name) throw new Error('Digite seu nome ou apelido.');
      if (config.mode === 'production' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        throw new Error('Digite um e-mail válido (o Mercado Pago exige).');
      }
      if (state.queue.length >= 50) throw new Error('A fila está cheia. Tente mais tarde.');
      if (config.mode === 'production' && state.queue.filter((e) => e.ip === ip).length >= 3) {
        throw new Error('Muitas entradas na fila a partir da sua rede.');
      }
      const entry = { id: id(), token: crypto.randomBytes(24).toString('hex'), name, email, pack, ip };
      state.queue.push(entry);
      changed();
      promote();
      return { token: entry.token };
    },

    leave(token) {
      const c = state.current;
      if (c?.token === token && c.phase !== 'ending') {
        if (c.phase !== 'payment') throw new Error('Sua sessão já está paga.');
        release(c.payment?.id);
        state.current = null;
      } else {
        state.queue = state.queue.filter((e) => e.token !== token);
      }
      changed();
      promote();
    },

    async createPix(token) {
      const c = state.current;
      if (c?.token !== token || c.phase !== 'payment') throw new Error('Ainda não é a sua vez.');
      if (c.payment || busy) return;
      if (!agentOnline()) throw new Error('O console está offline agora. Não pague ainda.');
      busy = true;
      try {
        const payment = config.mode === 'production'
          ? await gateway.create({
            amount: c.pack.price,
            email: c.email,
            reference: c.id,
            description: `Sessão de jogo - ${c.pack.label}`,
          })
          : { id: `teste-${c.id}`, qrCode: 'PIX-DE-TESTE-NAO-PAGUE', qrBase64: null };
        if (state.current !== c || c.phase !== 'payment') {
          release(payment.id);
          return changed();
        }
        c.payment = payment;
        changed();
      } finally {
        busy = false;
      }
    },

    simulateApproval(token) {
      if (config.mode !== 'test') throw new Error('Simulação desativada em produção.');
      const c = state.current;
      if (c?.token !== token || c.phase !== 'payment') throw new Error('Ainda não é a sua vez.');
      if (!agentOnline()) throw new Error('O agente do PC está offline.');
      markPaid(c);
    },

    // Chamado pelo agente a cada ~2 s. A resposta diz como o PC DEVE estar.
    agentPoll({ holding, ready, error }) {
      const wasOnline = agentOnline();
      lastAgentPoll = Date.now();
      agentReady = ready === true;
      const message = error ? String(error).slice(0, 300) : null;
      if (message && message !== agentError) console.error('Erro no PC:', message);
      agentError = message;
      const c = state.current;

      if (c && holding && holding.sessionId === c.id && holding.pin && /^https?:\/\//.test(holding.url)) {
        const access = { url: String(holding.url), pin: String(holding.pin) };
        if (c.phase === 'preparing') {
          c.phase = 'playing';
          c.endsAt = Date.now() + c.pack.minutes * 60_000;
          c.access = access;
          changed();
        } else if (c.phase === 'playing' && c.access?.pin !== access.pin) {
          c.access = access; // agente reiniciou e gerou um convite novo
          changed();
        }
      } else if (c?.phase === 'ending' && holding === null) {
        state.current = null;
        changed();
      }
      promote();
      if (wasOnline !== agentOnline()) onChange();

      const now = state.current;
      if (now?.phase === 'preparing') return { desired: { sessionId: now.id, remainingSeconds: now.pack.minutes * 60 } };
      if (now?.phase === 'playing') {
        return { desired: { sessionId: now.id, remainingSeconds: Math.max(0, (now.endsAt - Date.now()) / 1000) } };
      }
      return { desired: null };
    },

    publicState() {
      return {
        status: !agentOnline() ? 'offline' : state.current ? 'busy' : 'free',
        waiting: state.queue.length,
        mode: config.mode,
        packages: config.packages,
      };
    },

    // Dados privados (PIN, Pix) vão somente para o dono do token.
    privateState(token) {
      if (!token) return { phase: 'none' };
      const now = Date.now();
      const c = state.current;
      if (c?.token === token && c.phase !== 'ending') {
        return {
          phase: c.phase,
          pack: c.pack,
          msLeft: c.phase === 'playing' ? c.endsAt - now : c.deadline - now,
          payment: c.phase === 'payment' && c.payment
            ? { qrCode: c.payment.qrCode, qrBase64: c.payment.qrBase64 }
            : null,
          access: c.access || null,
        };
      }
      const position = state.queue.findIndex((e) => e.token === token);
      if (position >= 0) return { phase: 'waiting', position: position + 1, pack: state.queue[position].pack };
      return { phase: 'none', notice: state.notices[token] || null };
    },

    agentOnline,
  };
}

module.exports = { createQueue };
