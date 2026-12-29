const $ = (id) => document.getElementById(id);
const store = {
  get: () => { try { return localStorage.getItem('token') || ''; } catch { return ''; } },
  set: (v) => { try { localStorage.setItem('token', v); } catch { /* aba anônima */ } },
};

const remember = {
  get: (k) => { try { return localStorage.getItem(k) || ''; } catch { return ''; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* aba anônima */ } },
};

// Identificador aleatório deste navegador (trava do teste grátis).
const device = remember.get('device')
  || Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
remember.set('device', device);

// Link de indicação: vale o primeiro que a pessoa abriu.
const params = new URLSearchParams(location.search);
let referral = remember.get('ref') || params.get('ref') || '';
if (referral) remember.set('ref', referral);
if (params.has('ref')) history.replaceState(null, '', location.pathname);

let token = store.get();
const socket = io({ auth: (cb) => cb({ token }) });
let me = { phase: 'none' };
let endsAt = 0;
let lastPhase = null;
let audio;

const brl = (v) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const clock = (ms) => {
  const s = Math.max(0, Math.ceil(ms / 1000));
  const two = (n) => String(n).padStart(2, '0');
  const h = Math.floor(s / 3600);
  return `${h ? `${h}:` : ''}${two(Math.floor((s % 3600) / 60))}:${two(s % 60)}`;
};

function note(text) {
  $('notice').textContent = text || '';
  $('notice').hidden = !text;
}

function send(event, data = {}) {
  note('');
  socket.timeout(20000).emit(event, data, (err, res) => {
    if (err) return note('Sem resposta do servidor. Tente de novo.');
    if (!res.ok) {
      if (res.code === 'trial_used') { remember.set('trialUsed', '1'); showTrial(); }
      return note(res.error);
    }
    if (res.token) { token = res.token; store.set(token); }
  });
}

function beep() {
  if (!audio) return;
  [0, 0.3, 0.6].forEach((delay) => {
    const osc = audio.createOscillator();
    osc.connect(audio.destination);
    osc.frequency.value = 880;
    osc.start(audio.currentTime + delay);
    osc.stop(audio.currentTime + delay + 0.15);
  });
}

let pub = null;
let tab = 'buy';

const saved = {
  get: () => { try { return localStorage.getItem('voucher') || ''; } catch { return ''; } },
  set: (v) => { try { localStorage.setItem('voucher', v); } catch { /* aba anônima */ } },
};

const spoken = (seconds) => {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  return [h && `${h} h`, m && `${m} min`, (s || !seconds) && `${s} s`].filter(Boolean).join(' ');
};

function packOption(value, title, price) {
  const label = document.createElement('label');
  label.className = 'pack';
  const input = Object.assign(document.createElement('input'), { type: 'radio', name: 'pack', value });
  const text = document.createElement('span');
  text.textContent = title;
  const cost = document.createElement('strong');
  cost.textContent = price;
  label.append(input, text, cost);
  return label;
}

const chosen = () => document.querySelector('input[name=pack]:checked')?.value;
const choose = (value) => { document.querySelector(`input[name=pack][value="${value}"]`).checked = true; refreshForm(); };

function renderPackages() {
  const box = $('packages');
  if (box.childElementCount) return;
  const none = packOption('none', 'Usar só meu saldo', 'sem Pix');
  none.id = 'none';
  box.append(none, ...pub.packages.map((p) => packOption(p.id, p.label, brl(p.price))));
  const { min, max } = pub.custom;
  for (const el of [$('range'), $('minutes')]) Object.assign(el, { min, max, value: Math.max(min, Math.min(60, max)) });
  choose(pub.packages[0].id);
}

// O valor mostrado é só uma prévia: o servidor recalcula.
function refreshForm() {
  if (!pub) return;
  const custom = chosen() === 'custom';
  const n = Number($('minutes').value);
  const valid = Number.isInteger(n) && n >= pub.custom.min && n <= pub.custom.max;
  const price = valid ? brl(Math.round(n * pub.custom.pricePerMinute * 100) / 100) : '—';
  $('custombox').hidden = !custom;
  $('minutes').required = custom;
  $('minutes').disabled = !custom;
  $('customprice').textContent = custom ? price : `${brl(pub.custom.pricePerMinute)}/min`;
  $('customlabel').textContent = valid ? `${spoken(n * 60)} por ${price}` : `De ${pub.custom.min} a ${pub.custom.max} minutos`;
  const free = chosen() === 'none';
  $('emailbox').hidden = free;
  $('email').required = !free && pub.mode === 'production';
}

function setTab(name) {
  tab = name;
  $('tab-buy').classList.toggle('active', tab === 'buy');
  $('tab-saved').classList.toggle('active', tab === 'saved');
  $('savedbox').hidden = tab !== 'saved';
  $('none').hidden = tab !== 'saved';
  $('legend').textContent = tab === 'saved' ? 'Usar o saldo ou completar com mais tempo?' : 'Escolha seu tempo';
  if (tab === 'saved') {
    $('code-input').value ||= saved.get();
    choose('none');
    if ($('code-input').value) checkBalance();
  } else if (chosen() === 'none') choose(pub.packages[0].id);
}

function checkBalance() {
  $('balance').textContent = 'Consultando…';
  socket.timeout(10000).emit('balance', { code: $('code-input').value }, (err, res) => {
    if (err || !res.ok) { $('balance').textContent = res?.error || 'Sem resposta. Tente de novo.'; return; }
    saved.set(res.code);
    $('code-input').value = res.code;
    $('balance').textContent = res.inUse ? 'Este código já está em uso agora.' : `Saldo: ${spoken(res.seconds)}`;
  });
}

function showTrial() {
  const home = me.phase === 'none' && Boolean(pub?.trial);
  const used = remember.get('trialUsed') === '1';
  $('trialbox').hidden = !home || used;
  $('trialused').hidden = !home || !used;
}

// Mostra o link de quem já tem conta (código salvo neste navegador).
function showReferral() {
  $('refbox').hidden = true;
  const code = me.code || saved.get();
  if (!code || !['none', 'playing'].includes(me.phase)) return;
  socket.timeout(10000).emit('balance', { code }, (err, res) => {
    if (err || !res.ok || !['none', 'playing'].includes(me.phase)) return;
    $('refminutes').textContent = pub.referralMinutes;
    $('reflink').value = `${location.origin}/?ref=${res.ref}`;
    $('refcount').textContent = res.referrals
      ? `${res.referrals} indicação(ões) confirmada(s). Seu saldo: ${spoken(res.seconds)}.`
      : '';
    $('refbox').hidden = false;
  });
}

socket.on('state', ({ public: info, me: mine }) => {
  pub = info;
  me = mine;
  const names = { free: 'Livre', busy: 'Em Uso', offline: 'Console offline' };
  $('status').textContent = names[pub.status];
  $('status').className = `status ${pub.status}`;
  $('waiting').textContent = `${pub.waiting} ${pub.waiting === 1 ? 'pessoa' : 'pessoas'} na fila`;
  $('testbadge').hidden = pub.mode !== 'test';
  renderPackages();
  if ($('none').hidden === false && tab === 'buy') setTab('buy');
  refreshForm();

  $('join').hidden = me.phase !== 'none';
  $('waitingbox').hidden = me.phase !== 'waiting';
  $('paybox').hidden = me.phase !== 'payment';
  $('preparing').hidden = me.phase !== 'preparing';
  $('playing').hidden = me.phase !== 'playing';
  $('timer').hidden = me.phase !== 'playing';

  endsAt = Date.now() + (me.msLeft || 0);
  if (me.notice) note(me.notice);
  if (me.phase === 'waiting') $('position').textContent = `${me.position}º na fila`;
  if (me.phase === 'payment') {
    const extra = me.saved ? ` + ${spoken(me.saved)} de saldo` : '';
    $('paypack').textContent = me.price ? `${me.label} por ${brl(me.price)}${extra}`
      : me.trial ? me.label : `Saldo disponível: ${spoken(me.saved)}`;
    $('payverb').textContent = me.price ? 'Pague' : 'Confirme';
    $('pay').hidden = !me.price || Boolean(me.payment);
    $('start').hidden = Boolean(me.price);
    $('pix').hidden = !me.payment;
    $('simulate').hidden = !me.price || pub.mode !== 'test';
    if (me.payment) {
      $('code').value = me.payment.qrCode;
      $('qr').hidden = !me.payment.qrBase64;
      if (me.payment.qrBase64) $('qr').src = `data:image/png;base64,${me.payment.qrBase64}`;
    }
  }
  if (me.phase === 'playing') {
    $('pin').textContent = me.access.pin;
    $('open').href = me.access.url;
    $('mycode').textContent = me.code;
    $('pause').hidden = me.trial;
    $('savearea').hidden = me.trial;
    $('waitingstream').hidden = !me.waiting;
    if (me.trial) remember.set('trialUsed', '1');
  }

  if (me.code) saved.set(me.code);

  // Se o teste falhou por culpa do console, o botão volta.
  if (me.notice?.includes('tentar o teste grátis de novo')) {
    remember.set('trialUsed', '');
  }
  showTrial();

  if (me.phase !== lastPhase) {
    if (me.phase === 'payment' && lastPhase !== null) beep();
    lastPhase = me.phase;
    showReferral();
  }
  draw();
});

function draw() {
  const left = clock(me.waiting ? me.msLeft : endsAt - Date.now());
  if (me.phase === 'payment') { $('paytime').textContent = left; document.title = `(${left}) É a sua vez!`; }
  else if (me.phase === 'playing') {
    $('timer').textContent = left;
    $('timer').classList.toggle('long', left.length > 5);
    $('timer').classList.toggle('ending', endsAt - Date.now() < 60000);
    document.title = `⏱ ${left}`;
  } else document.title = 'Alugue o Console';
}
setInterval(draw, 250);

$('tab-buy').onclick = () => setTab('buy');
$('tab-saved').onclick = () => setTab('saved');
$('check').onclick = checkBalance;
$('packages').closest('fieldset').addEventListener('change', (e) => {
  if (e.target === $('range')) $('minutes').value = $('range').value;
  refreshForm();
});
$('range').oninput = () => { $('minutes').value = $('range').value; refreshForm(); };
$('minutes').oninput = () => { $('range').value = $('minutes').value; refreshForm(); };
$('start').onclick = () => send('start');
$('pause').onclick = () => {
  if (confirm('Encerrar agora e guardar o tempo restante? O console será desconectado.')) send('pause');
};
$('copymycode').onclick = (e) => copy($('mycode').textContent, e.target);

$('trialform').addEventListener('submit', (e) => {
  e.preventDefault();
  audio ||= new AudioContext();
  send('join', {
    packageId: 'trial',
    name: $('trialname').value,
    email: $('trialemail').value,
    account: saved.get(),
    ref: referral,
    device,
  });
});
$('copyref').onclick = (e) => copy($('reflink').value, e.target);

$('joinform').addEventListener('submit', (e) => {
  e.preventDefault();
  if (tab === 'saved' && !$('code-input').value.trim()) return note('Digite seu código.');
  audio ||= new AudioContext(); // precisa de um clique para liberar o som
  send('join', {
    name: $('name').value,
    email: $('email').value,
    packageId: chosen(),
    minutes: Number($('minutes').value),
    code: tab === 'saved' ? $('code-input').value : '',
    account: saved.get(),
    ref: referral,
    device,
  });
});
$('pay').onclick = () => send('pay');
$('simulate').onclick = () => send('simulate');
document.querySelectorAll('.leave').forEach((b) => { b.onclick = () => send('leave'); });

async function copy(text, button) {
  try {
    await navigator.clipboard.writeText(text);
    const old = button.textContent;
    button.textContent = 'Copiado!';
    setTimeout(() => { button.textContent = old; }, 1500);
  } catch { note('Não consegui copiar. Selecione o texto e copie manualmente.'); }
}
$('copycode').onclick = (e) => copy($('code').value, e.target);
$('copypin').onclick = (e) => copy($('pin').textContent, e.target);
socket.on('disconnect', () => { $('status').textContent = 'Reconectando…'; $('status').className = 'status'; });
