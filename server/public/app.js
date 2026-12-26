const $ = (id) => document.getElementById(id);
const store = {
  get: () => { try { return localStorage.getItem('token') || ''; } catch { return ''; } },
  set: (v) => { try { localStorage.setItem('token', v); } catch { /* aba anônima */ } },
};

let token = store.get();
const socket = io({ auth: (cb) => cb({ token }) });
let me = { phase: 'none' };
let endsAt = 0;
let lastPhase = null;
let audio;

const brl = (v) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const clock = (ms) => {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};

function note(text) {
  $('notice').textContent = text || '';
  $('notice').hidden = !text;
}

function send(event, data = {}) {
  note('');
  socket.timeout(20000).emit(event, data, (err, res) => {
    if (err) return note('Sem resposta do servidor. Tente de novo.');
    if (!res.ok) return note(res.error);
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

function renderPackages(packages) {
  const box = $('packages');
  if (box.querySelector('input')) return;
  packages.forEach((p, i) => {
    const label = document.createElement('label');
    label.className = 'pack';
    const input = Object.assign(document.createElement('input'), { type: 'radio', name: 'pack', value: p.id });
    input.checked = i === 0;
    const text = document.createElement('span');
    text.textContent = p.label;
    const price = document.createElement('strong');
    price.textContent = brl(p.price);
    label.append(input, text, price);
    box.append(label);
  });
}

socket.on('state', ({ public: pub, me: mine }) => {
  me = mine;
  const names = { free: 'Livre', busy: 'Em Uso', offline: 'Console offline' };
  $('status').textContent = names[pub.status];
  $('status').className = `status ${pub.status}`;
  $('waiting').textContent = `${pub.waiting} ${pub.waiting === 1 ? 'pessoa' : 'pessoas'} na fila`;
  $('testbadge').hidden = pub.mode !== 'test';
  $('email').required = pub.mode === 'production';
  renderPackages(pub.packages);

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
    $('paypack').textContent = `${me.pack.label} por ${brl(me.pack.price)}`;
    $('pay').hidden = Boolean(me.payment);
    $('pix').hidden = !me.payment;
    $('simulate').hidden = pub.mode !== 'test';
    if (me.payment) {
      $('code').value = me.payment.qrCode;
      $('qr').hidden = !me.payment.qrBase64;
      if (me.payment.qrBase64) $('qr').src = `data:image/png;base64,${me.payment.qrBase64}`;
    }
  }
  if (me.phase === 'playing') {
    $('pin').textContent = me.access.pin;
    $('open').href = me.access.url;
  }

  if (me.phase !== lastPhase) {
    if (me.phase === 'payment' && lastPhase !== null) beep();
    lastPhase = me.phase;
  }
  draw();
});

function draw() {
  const left = clock(endsAt - Date.now());
  if (me.phase === 'payment') { $('paytime').textContent = left; document.title = `(${left}) É a sua vez!`; }
  else if (me.phase === 'playing') {
    $('timer').textContent = left;
    $('timer').classList.toggle('ending', endsAt - Date.now() < 60000);
    document.title = `⏱ ${left}`;
  } else document.title = 'Alugue o Console';
}
setInterval(draw, 250);

$('joinform').addEventListener('submit', (e) => {
  e.preventDefault();
  audio ||= new AudioContext(); // precisa de um clique para liberar o som
  send('join', {
    name: $('name').value,
    email: $('email').value,
    packageId: document.querySelector('input[name=pack]:checked')?.value,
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
