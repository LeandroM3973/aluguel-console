// Máquina de estados da fila. Só existe UMA vez ativa (current):
//   payment   -> chegou a vez: 2 min para pagar o Pix (ou confirmar, se usar só saldo)
//   preparing -> esperando o agente do PC criar o convite (link + PIN)
//   playing   -> cronômetro correndo
//   ending    -> esperando o agente confirmar que derrubou a sessão
const crypto = require('node:crypto');

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // sem 0/O e 1/I
const MIN_SAVE = 10; // segundos

function newCode() {
  const chars = Array.from({ length: 12 }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join('');
  return chars.match(/.{4}/g).join('-');
}

// Aceita o código com ou sem traços, em qualquer caixa.
function normalizeCode(text) {
  const clean = String(text || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return clean.length === 12 ? clean.match(/.{4}/g).join('-') : '';
}

const duration = (seconds) => {
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return [h && `${h} h`, m && `${m} min`, (s % 60 || !s) && `${s % 60} s`].filter(Boolean).join(' ');
};

function createQueue({ config, gateway, store, isConnected, onChange }) {
  const state = { queue: [], current: null, notices: {}, releases: [], ...store.state };
  const { vouchers } = store;
  const bootedAt = Date.now();
  let lastAgentPoll = 0;
  let agentReady = false;
  let agentError = null;
  let streaming = null; // true/false = o MoonlightWeb diz se o cliente está conectado; null = não sei
  let busy = false;

  // O servidor acabou de voltar: ninguém deve ser dado como desconectado por isso.
  if (state.current?.phase === 'playing') state.current.lastSeen = bootedAt;

  function changed(codes) {
    store.save(JSON.stringify(state), codes);
    onChange();
  }

  const agentOnline = () => agentReady && Date.now() - lastAgentPoll < config.agentOfflineMs;
  const active = () => [...(state.current && state.current.phase !== 'ending' ? [state.current] : []), ...state.queue];
  const find = (token) => active().find((e) => e.token === token);

  function notice(token, text) {
    state.notices[token] = text;
    const keys = Object.keys(state.notices);
    if (keys.length > 200) delete state.notices[keys[0]];
  }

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

  // Começa a preparar o acesso. É aqui que o saldo guardado é debitado.
  function activate(c) {
    const voucher = c.code ? vouchers.get(c.code) : null;
    c.code ||= newCode();
    c.balanceUsed = voucher?.seconds || 0;
    c.totalSeconds = c.balanceUsed + c.minutes * 60;
    vouchers.set(c.code, { email: voucher?.email || c.email, seconds: 0 });
    c.phase = 'preparing';
    c.deadline = Date.now() + config.prepareTimeoutMs;
    changed([c.code]);
  }

  function credit(code, seconds) {
    const voucher = vouchers.get(code);
    voucher.seconds += seconds;
    return voucher.seconds;
  }

  async function checkPayment(paymentId) {
    const c = state.current;
    if (config.mode !== 'production' || c?.phase !== 'payment' || c.payment?.id !== paymentId) return false;
    const p = await gateway.get(paymentId);
    if (state.current !== c || c.phase !== 'payment') return false;
    if (p.status === 'approved' && p.reference === c.id && p.amount >= c.price) {
      activate(c);
      return true;
    }
    return false;
  }

  async function expirePayment(c) {
    if (c.payment) {
      try {
        if (await checkPayment(c.payment.id)) return;
      } catch (e) {
        console.error('Erro na última consulta do Pix:', e.message);
      }
    }
    if (state.current !== c || c.phase !== 'payment') return;
    release(c.payment?.id);
    notice(c.token, c.price
      ? 'O tempo para pagar acabou e a vez passou. Entre na fila de novo quando quiser.'
      : 'Você não confirmou a tempo e a vez passou. Seu saldo continua guardado.');
    state.current = null;
    changed();
    promote();
  }

  // Encerra a sessão em andamento. "at" = até quando o tempo conta como usado.
  function endPlaying(c, why, at = Date.now()) {
    const left = Math.min(c.totalSeconds, Math.floor((c.endsAt - at) / 1000));
    const codes = [];
    let text = 'Seu tempo acabou. Obrigado por jogar!';
    if (why !== 'timeup' && left >= MIN_SAVE) {
      const balance = credit(c.code, left);
      codes.push(c.code);
      const reason = why === 'pause' ? 'Sessão pausada.' : 'Sessão encerrada por falta de conexão.';
      text = `${reason} Saldo guardado: ${duration(balance)}. Seu código: ${c.code}`;
    }
    c.phase = 'ending';
    c.access = null;
    notice(c.token, text);
    changed(codes);
  }

  // Pagou (ou usou saldo) e o acesso não saiu: devolve tudo.
  function failPreparing(c) {
    release(c.payment?.id);
    credit(c.code, c.balanceUsed);
    console.error('Sessão não foi preparada a tempo.', agentError || '');
    const parts = ['Não foi possível abrir o console.'];
    if (c.price) parts.push(config.mode === 'production' ? 'Seu Pix será estornado.' : '(Teste: nada foi cobrado.)');
    if (c.balanceUsed) parts.push(`Seu saldo voltou para o código ${c.code}.`);
    c.phase = 'ending';
    notice(c.token, parts.join(' '));
    changed([c.code]);
  }

  function watchPlaying(c, now) {
    if (now >= c.endsAt) return endPlaying(c, 'timeup');
    // O PC parou de dar notícias: guarda o tempo a partir do último contato.
    const agentSeen = Math.max(lastAgentPoll, bootedAt);
    if (now - agentSeen > config.agentLostMs) return endPlaying(c, 'disconnect', agentSeen);

    // Depois que o cliente entrou no stream, o que vale é o stream; antes disso, a aba do site.
    const live = agentOnline() ? streaming : null;
    if (live === true) {
      c.hadStream = true;
      c.lastSeen = now;
    } else if (isConnected(c.token) && (!c.hadStream || live === null)) {
      c.lastSeen = now;
    }
    const grace = c.hadStream ? config.graceMs : config.firstGraceMs;
    if (now - c.lastSeen > grace) endPlaying(c, 'disconnect', c.lastSeen);
  }

  async function tick() {
    const c = state.current;
    const now = Date.now();
    if (!c) return promote();
    if (c.phase === 'payment' && now >= c.deadline && !busy) {
      busy = true;
      try { await expirePayment(c); } finally { busy = false; }
    } else if (c.phase === 'preparing' && now >= c.deadline) {
      failPreparing(c);
    } else if (c.phase === 'playing') {
      watchPlaying(c, now);
    }
  }

  // Preço e minutos são sempre calculados aqui, nunca pelo navegador.
  function purchase(packageId, minutes) {
    if (packageId === 'none') return { minutes: 0, price: 0, label: 'Saldo guardado' };
    if (packageId === 'custom') {
      const n = Number(minutes);
      const { min, max, pricePerMinute } = config.custom;
      if (!Number.isInteger(n) || n < min || n > max) throw new Error(`Escolha de ${min} a ${max} minutos.`);
      return { minutes: n, price: Math.round(n * pricePerMinute * 100) / 100, label: duration(n * 60) };
    }
    const pack = config.packages.find((p) => p.id === packageId);
    if (!pack) throw new Error('Escolha um tempo.');
    return { minutes: pack.minutes, price: pack.price, label: pack.label };
  }

  return {
    tick,
    processReleases,
    checkPayment,
    pollPayment: () => (state.current?.payment && !busy ? checkPayment(state.current.payment.id) : null),

    balance(text) {
      const code = normalizeCode(text);
      if (!vouchers.has(code)) throw new Error('Código não encontrado.');
      return { code, seconds: vouchers.get(code).seconds, inUse: active().some((e) => e.code === code) };
    },

    join({ token, name, email, packageId, minutes, code: typed, ip }) {
      if (token && find(token)) return { token };
      let code = null;
      if (typed) {
        code = normalizeCode(typed);
        if (!vouchers.has(code)) throw new Error('Código não encontrado.');
        if (active().some((e) => e.code === code)) throw new Error('Este código já está na fila ou jogando.');
      }
      const bought = purchase(packageId, minutes);
      if (!bought.price && !(code && vouchers.get(code).seconds >= MIN_SAVE)) {
        throw new Error('Você não tem saldo. Escolha um tempo para comprar.');
      }
      name = String(name || '').trim().slice(0, 30);
      email = String(email || '').trim().toLowerCase().slice(0, 120) || (code && vouchers.get(code).email) || '';
      if (!name) throw new Error('Digite seu nome ou apelido.');
      if (config.mode === 'production' && bought.price && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        throw new Error('Digite um e-mail válido (o Mercado Pago exige).');
      }
      if (state.queue.length >= 50) throw new Error('A fila está cheia. Tente mais tarde.');
      if (config.mode === 'production' && state.queue.filter((e) => e.ip === ip).length >= 3) {
        throw new Error('Muitas entradas na fila a partir da sua rede.');
      }
      const entry = {
        id: crypto.randomUUID(), token: crypto.randomBytes(24).toString('hex'), name, email, code, ip, ...bought,
      };
      state.queue.push(entry);
      changed();
      promote();
      return { token: entry.token };
    },

    leave(token) {
      const c = state.current;
      if (c?.token === token && c.phase !== 'ending') {
        if (c.phase !== 'payment') throw new Error('Sua sessão já começou.');
        release(c.payment?.id);
        state.current = null;
      } else {
        state.queue = state.queue.filter((e) => e.token !== token);
      }
      changed();
      promote();
    },

    pause(token) {
      const c = state.current;
      if (c?.token !== token || c.phase !== 'playing') throw new Error('Não há sessão para pausar.');
      endPlaying(c, c.endsAt > Date.now() ? 'pause' : 'timeup');
    },

    // Sessão paga só com saldo: o cliente confirma que está presente.
    start(token) {
      const c = state.current;
      if (c?.token !== token || c.phase !== 'payment' || c.price) throw new Error('Ainda não é a sua vez.');
      if (!agentOnline()) throw new Error('O console está offline agora.');
      activate(c);
    },

    async createPix(token) {
      const c = state.current;
      if (c?.token !== token || c.phase !== 'payment' || !c.price) throw new Error('Ainda não é a sua vez.');
      if (c.payment || busy) return;
      if (!agentOnline()) throw new Error('O console está offline agora. Não pague ainda.');
      busy = true;
      try {
        const payment = config.mode === 'production'
          ? await gateway.create({
            amount: c.price,
            email: c.email,
            reference: c.id,
            description: `Sessão de jogo - ${c.label}`,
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
      if (c?.token !== token || c.phase !== 'payment' || !c.price) throw new Error('Ainda não é a sua vez.');
      if (!agentOnline()) throw new Error('O agente do PC está offline.');
      activate(c);
    },

    agentPoll({ holding, ready, error, streaming: live }) {
      const wasOnline = agentOnline();
      lastAgentPoll = Date.now();
      agentReady = ready === true;
      const message = error ? String(error).slice(0, 300) : null;
      if (message && message !== agentError) console.error('Erro no PC:', message);
      agentError = message;
      const c = state.current;
      streaming = null;

      if (c && holding && holding.sessionId === c.id && holding.pin && /^https?:\/\//.test(holding.url)) {
        const access = { url: String(holding.url), pin: String(holding.pin) };
        if (typeof live === 'boolean') streaming = live;
        if (c.phase === 'preparing') {
          c.phase = 'playing';
          c.endsAt = Date.now() + c.totalSeconds * 1000;
          c.lastSeen = Date.now();
          c.access = access;
          changed();
        } else if (c.phase === 'playing' && c.access?.pin !== access.pin) {
          c.access = access;
          changed();
        }
      } else if (c?.phase === 'ending' && holding === null) {
        state.current = null;
        changed();
      }
      promote();
      if (wasOnline !== agentOnline()) onChange();

      const now = state.current;
      if (now?.phase === 'preparing') return { desired: { sessionId: now.id, remainingSeconds: now.totalSeconds } };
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
        custom: config.custom,
      };
    },

    privateState(token) {
      if (!token) return { phase: 'none' };
      const now = Date.now();
      const c = state.current;
      const summary = (e) => ({
        label: e.label, price: e.price, code: e.code,
        saved: e.code ? vouchers.get(e.code)?.seconds || 0 : 0,
      });
      if (c?.token === token && c.phase !== 'ending') {
        return {
          phase: c.phase,
          ...summary(c),
          msLeft: c.phase === 'playing' ? c.endsAt - now : c.deadline - now,
          payment: c.phase === 'payment' && c.payment
            ? { qrCode: c.payment.qrCode, qrBase64: c.payment.qrBase64 }
            : null,
          access: c.access || null,
        };
      }
      const position = state.queue.findIndex((e) => e.token === token);
      if (position >= 0) return { phase: 'waiting', position: position + 1, ...summary(state.queue[position]) };
      return { phase: 'none', notice: state.notices[token] || null };
    },

    agentOnline,
  };
}

module.exports = { createQueue };
