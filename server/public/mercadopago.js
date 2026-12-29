// Pix via API de Pagamentos do Mercado Pago (POST /v1/payments).
const crypto = require('node:crypto');

const API = 'https://api.mercadopago.com';

function createMercadoPago({ token, publicUrl }) {
  async function call(method, url, body, idempotencyKey) {
    const res = await fetch(API + url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        ...(idempotencyKey ? { 'X-Idempotency-Key': idempotencyKey } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Mercado Pago ${res.status}: ${data.message || 'erro'}`);
    return data;
  }

  return {
    async create({ amount, email, reference, description }) {
      const data = await call('POST', '/v1/payments', {
        transaction_amount: amount,
        description,
        payment_method_id: 'pix',
        external_reference: reference,
        payer: { email },
        ...(publicUrl.startsWith('https://')
          ? { notification_url: `${publicUrl}/api/webhooks/mercadopago` }
          : {}),
      }, `pix-${reference}`);
      const tx = data.point_of_interaction?.transaction_data || {};
      if (!tx.qr_code) throw new Error('Mercado Pago não devolveu o código Pix (a conta tem chave Pix cadastrada?)');
      return { id: String(data.id), qrCode: tx.qr_code, qrBase64: tx.qr_code_base64 || null };
    },
    async get(id) {
      const d = await call('GET', `/v1/payments/${encodeURIComponent(id)}`);
      return { status: d.status, amount: d.transaction_amount, reference: d.external_reference };
    },
    cancel: (id) => call('PUT', `/v1/payments/${encodeURIComponent(id)}`, { status: 'cancelled' }),
    refund: (id) => call('POST', `/v1/payments/${encodeURIComponent(id)}/refunds`, {}, `refund-${id}`),
  };
}

// Confere o cabeçalho x-signature do webhook.
function validSignature(req, secret) {
  const parts = Object.fromEntries(
    String(req.get('x-signature') || '').split(',').map((p) => p.trim().split('=')),
  );
  if (!parts.ts || !parts.v1) return false;
  const dataId = String(req.query['data.id'] || '').toLowerCase();
  const requestId = req.get('x-request-id') || '';
  let manifest = '';
  if (dataId) manifest += `id:${dataId};`;
  if (requestId) manifest += `request-id:${requestId};`;
  manifest += `ts:${parts.ts};`;
  const expected = crypto.createHmac('sha256', secret).update(manifest).digest('hex');
  return expected.length === parts.v1.length
    && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(parts.v1));
}

module.exports = { createMercadoPago, validSignature };
