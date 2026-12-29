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

// Código público do link de indicação (diferente do código secreto do saldo).
const newRef = () => Array.from({ length: 8 }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join('');
const normalizeRef = (text) => String(text || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);

const digest = (text) => crypto.createHash('sha256').update(text).digest('hex');

// joao.silva+x@gmail.com e joaosilva@gmail.com contam como a mesma pessoa.
function normalizeEmail(email) {
  let [user, domain] = String(email || '').trim().toLowerCase().split('@');
  if (!domain) return '';
  user = user.split('+')[0];
  if (domain === 'googlemail.com') domain = 'gmail.com';
  if (domain === 'gmail.com') user = user.replaceAll('.', '');
  return `${user}@${domain}`;
}

// Em IPv6 o final do endereço muda sozinho: vale o prefixo /64.
function normalizeIp(ip) {
  const text = String(ip || '').replace(/^::ffff:/, '');
  if (!text.includes(':')) return text;
  const [head, tail = ''] = text.split('::');
  const left = head.split(':').filter(Boolean);
  const right = tail.split(':').filter(Boolean);
  const gap = text.includes('::') ? Array(Math.max(0, 8 - left.length - right.length)).fill('0') : [];
  return [...left, ...gap, ...right].slice(0, 4).map((h) => h.replace(/^0+(?=.)/, '')).join(':');
}

const validEmail = (email) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
const TRIAL_USED = 'Você já usou o teste grátis. Escolha um dos pacotes abaixo para continuar jogando.';

// Identificadores (em hash) de uma pessoa: e-mail, IP e navegador.
function identity(entry) {
  const email = normalizeEmail(entry.email);
  return Object.entries({ email, ip: normalizeIp(entry.ip), device: entry.device })
    .filter(([, v]) => v)
    .map(([type, v]) => [type, digest(v)]);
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

  function uniqueRef() {
    let ref;
    do { ref = newRef(); } while ([...vouchers.values()].some((v) => v.ref === ref));
    return ref;
  }

  // Saldos da versão 1.1: todos vieram de compras. Ganham link e contam como "já pagou".
  const legacy = [];
  for (const [code, v] of vouchers) {
    if (v.ref) continue;
    v.ref = uniqueRef();
    v.referrals ||= 0;
    if (normalizeEmail(v.email)) store.claim('paid-email', digest(normalizeEmail(v.email)));
    legacy.push(code);
  }
  if (legacy.length) store.save(JSON.stringify(state), legacy);

  const trialTaken = (who) => who.some(([type, value]) => (type !== 'ip' || config.trial.limitByIp)
    && (store.has(`trial-${type}`, value)));

  const trialQueued = (who) => active().filter((e) => e.trial).some((e) => identity(e)
    .some(([type, value]) => (type !== 'ip' || config.trial.limitByIp)
      && who.some(([t, v]) => t === type && v === value)));

  const releaseTrial = (c) => identity(c).forEach(([type, value]) => store.unclaim(`trial-${type}`, value));

  // Indique e Ganhe: chamado quando um Pix aprovado vira sessão entregue.
  function registerPurchase(c) {
    const who = identity(c);
    const firstPurchase = who.every(([type, value]) => !store.has(`paid-${type}`, value));
    who.forEach(([type, value]) => store.claim(`paid-${type}`, value));
    const email = normalizeEmail(c.email);
    if (!c.ref || !firstPurchase || !email) return [];
    const found = [...vouchers].find(([, v]) => v.ref === c.ref);
    if (!found) return [];
    const [code, referrer] = found;
    const self = code === c.code
      || normalizeEmail(referrer.email) === email
      || who.some(([type, value]) => store.has('own', `${code}|${type}|${value}`));
    if (self) return [];
    referrer.seconds += config.referralBonusSeconds;
    referrer.referrals += 1;
    console.log('Indicação confirmada: bônus creditado.');
    return [code];
  }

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
    const useBalance = Boolean(c.code);
    c.code ||= c.account || newCode();
    const voucher = vouchers.get(c.code)
      || { email: c.email, seconds: 0, ref: uniqueRef(), referrals: 0 };
    vouchers.set(c.code, voucher);
    c.balanceUsed = useBalance ? voucher.seconds : 0;
    voucher.seconds -= c.balanceUsed;
    voucher.email ||= c.email;
    c.totalSeconds = c.trial ? config.trial.seconds : c.balanceUsed + c.minutes * 60;
    // Guarda quem é o dono deste link, para barrar autoindicação.
    identity(c).forEach(([type, value]) => store.claim('own', `${c.code}|${type}|${value}`));
    if (c.trial) identity(c).forEach(([type, value]) => store.claim(`trial-${type}`, value));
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
    if (c.trial) {
      text = c.waiting && why === 'timeup'
        ? 'Você não conectou a tempo no teste grátis.'
        : 'Seu teste grátis terminou. Gostou? Escolha um dos pacotes abaixo!';
      if (why === 'agent') {
        releaseTrial(c); // falha do nosso PC: o teste não conta
        text = 'O console caiu durante o teste. Você pode tentar o teste grátis de novo.';
      }
    } else if (why !== 'timeup' && left >= MIN_SAVE) {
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
    if (c.trial) releaseTrial(c);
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
    if (now - agentSeen > config.agentLostMs) return endPlaying(c, 'agent', agentSeen);

    // Depois que o cliente entrou no stream, o que vale é o stream; antes disso, a aba do site.
    const live = agentOnline() ? streaming : null;
    if (c.waiting && live === true) {
      // No teste grátis o minuto só começa quando o cliente conecta no stream.
      c.waiting = false;
      c.endsAt = now + c.totalSeconds * 1000;
      changed();
    }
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
      const { seconds, ref, referrals } = vouchers.get(code);
      return { code, seconds, ref, referrals, inUse: active().some((e) => e.code === code) };
    },

    join({ token, name, email, packageId, minutes, code: typed, ip, device, ref, account }) {
      if (token && find(token)) return { token };
      const trial = packageId === 'trial';
      let code = null;
      if (typed && !trial) {
        code = normalizeCode(typed);
        if (!vouchers.has(code)) throw new Error('Código não encontrado.');
        if (active().some((e) => e.code === code)) throw new Error('Este código já está na fila ou jogando.');
      }
      if (trial && !config.trial.enabled) throw new Error('O teste grátis não está disponível.');
      const bought = trial
        ? { minutes: config.trial.seconds / 60, price: 0, label: 'Teste grátis de 1 minuto' }
        : purchase(packageId, minutes);
      if (!trial && !bought.price && !(code && vouchers.get(code).seconds >= MIN_SAVE)) {
        throw new Error('Você não tem saldo. Escolha um tempo para comprar.');
      }
      name = String(name || '').trim().slice(0, 30);
      email = String(email || '').trim().toLowerCase().slice(0, 120) || (code && vouchers.get(code).email) || '';
      device = /^[a-f0-9]{32}$/.test(device) ? device : '';
      if (!name) throw new Error('Digite seu nome ou apelido.');
      if ((trial || (config.mode === 'production' && bought.price)) && !validEmail(email)) {
        throw new Error('Digite um e-mail válido.');
      }
      if (trial) {
        if (!device) throw new Error('Atualize a página e tente de novo.');
        const who = identity({ email, ip, device });
        if (trialTaken(who) || trialQueued(who)) {
          throw Object.assign(new Error(TRIAL_USED), { code: 'trial_used' });
        }
      }
      if (state.queue.length >= 50) throw new Error('A fila está cheia. Tente mais tarde.');
      if (config.mode === 'production' && state.queue.filter((e) => e.ip === ip).length >= 3) {
        throw new Error('Muitas entradas na fila a partir da sua rede.');
      }
      // Reaproveita a conta deste navegador, para o link de indicação não mudar a cada compra.
      const mine = normalizeCode(account);
      const own = vouchers.get(mine) && normalizeEmail(vouchers.get(mine).email) === normalizeEmail(email);
      const entry = {
        id: crypto.randomUUID(), token: crypto.randomBytes(24).toString('hex'), name, email, code, ip, device,
        trial, account: own ? mine : null, ref: normalizeRef(ref) || null, ...bought,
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
      if (c.trial) throw new Error('O teste grátis não pode ser pausado nem guardado.');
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
          // Teste grátis: espera o cliente conectar (se o PC souber informar isso).
          c.waiting = c.trial && streaming === false;
          c.endsAt = Date.now() + c.totalSeconds * 1000 + (c.waiting ? config.trial.connectMs : 0);
          c.lastSeen = Date.now();
          c.access = access;
          // A sessão foi entregue: só agora o Pix conta para a indicação.
          changed(c.price ? registerPurchase(c) : []);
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
        trial: config.trial.enabled,
        referralMinutes: config.referralBonusSeconds / 60,
      };
    },

    privateState(token) {
      if (!token) return { phase: 'none' };
      const now = Date.now();
      const c = state.current;
      const summary = (e) => ({
        label: e.label, price: e.price, code: e.code, trial: e.trial,
        saved: e.code ? vouchers.get(e.code)?.seconds || 0 : 0,
      });
      if (c?.token === token && c.phase !== 'ending') {
        return {
          phase: c.phase,
          ...summary(c),
          waiting: c.phase === 'playing' && Boolean(c.waiting),
          msLeft: c.phase !== 'playing' ? c.deadline - now
            : c.waiting ? c.totalSeconds * 1000 : c.endsAt - now,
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
