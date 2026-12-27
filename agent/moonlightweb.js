// Cliente da API local do MoonlightWeb (github.com/linckosz/moonlight-web).
// Chamadas vindas do próprio PC (127.0.0.1) não precisam de login.
const http = require('node:http');
const https = require('node:https');

function createMoonlightWeb({ url, slot, hostUuid, appName, controle }) {
  const base = new URL(url);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname);
  // Esta API só vale a partir do próprio PC; por isso o certificado autoassinado é aceito.
  if (!local) throw new Error('MW_URL precisa ser localhost ou 127.0.0.1');
  const lib = base.protocol === 'http:' ? http : https;

  function call(method, path, body) {
    return new Promise((resolve, reject) => {
      const data = body ? JSON.stringify(body) : null;
      const req = lib.request(new URL(path, base), {
        method,
        rejectUnauthorized: false,
        timeout: 10_000,
        headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {},
      }, (res) => {
        let text = '';
        res.on('data', (chunk) => { text += chunk; });
        res.on('end', () => {
          let json = {};
          try { json = JSON.parse(text); } catch { /* resposta sem JSON */ }
          if (res.statusCode >= 200 && res.statusCode < 300) return resolve(json);
          reject(new Error(`MoonlightWeb ${method} ${path} -> ${res.statusCode} ${json.error || json.message || ''}`));
        });
      });
      req.on('timeout', () => req.destroy(new Error('MoonlightWeb não respondeu')));
      req.on('error', reject);
      req.end(data || undefined);
    });
  }

  const hosts = async () => (await call('GET', '/api/hosts')).hosts || [];
  const apps = async (uuid) => (await call('GET', `/api/hosts/${encodeURIComponent(uuid)}/apps`)).apps || [];

  async function target() {
    const list = await hosts();
    const host = hostUuid
      ? list.find((h) => h.uuid === hostUuid)
      : list.find((h) => h.backendType === 'native') || list.find((h) => h.isLocalHost) || (list.length === 1 && list[0]);
    if (!host) throw new Error('Não achei o host. Rode "npm run agente:listar" e preencha MW_HOST_UUID.');
    const all = await apps(host.uuid);
    const app = all.find((a) => a.name.toLowerCase() === appName.toLowerCase());
    if (!app) throw new Error(`MW_APP="${appName}" não existe. Opções: ${all.map((a) => a.name).join(', ')}`);
    return { hostUuid: host.uuid, appId: app.id };
  }

  // Revoga o link/PIN e encerra o stream do convidado.
  const revoke = () => call('POST', `/api/share/slots/${slot}/deactivate`, {});

  // O cliente está conectado ao stream agora? null = não foi possível saber.
  async function streaming() {
    try {
      const status = await call('GET', '/api/share/status');
      return Boolean(status.slots?.find((s) => s.slot === slot)?.streaming);
    } catch {
      return null;
    }
  }

  async function invite(seconds) {
    const t = await target();
    // O convite precisa durar mais que a sessão (que pode passar de 1 h).
    const ttl = [3600, 4 * 3600, 8 * 3600, 24 * 3600, 48 * 3600].find((s) => s >= seconds + 600) || 48 * 3600;
    const made = await call('POST', `/api/share/slots/${slot}/activate`, {
      host_uuid: t.hostUuid, app_id: t.appId, ttl_secs: ttl,
    });
    try {
      // O convite nasce como "só assistir"; aqui liberamos o controle.
      await call('POST', `/api/share/slots/${slot}/permissions`, {
        gamepad: true, keyboardMouse: controle === 'full', hid: false,
      });
    } catch (e) {
      await revoke().catch(() => {});
      throw e;
    }
    if (!made.url || !made.pin) throw new Error('MoonlightWeb não devolveu link e PIN');
    if (made.local_only) console.warn('AVISO: o link só funciona na sua rede. Ative "Internet Access" no admin do MoonlightWeb.');
    return { url: made.url, pin: made.pin };
  }

  return { hosts, apps, invite, revoke, streaming, check: target };
}

module.exports = { createMoonlightWeb };
