// Persistência em libSQL: Turso na nuvem ou um arquivo SQLite local.
// A memória é a fonte da verdade enquanto o servidor roda; cada mudança é gravada
// no banco em uma única transação (fila + saldos), com nova tentativa se falhar.
const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { createClient } = require('@libsql/client');

async function createStore({ dbUrl, dbToken, mode }) {
  if (dbUrl.startsWith('file:')) fs.mkdirSync(path.dirname(fileURLToPath(dbUrl)), { recursive: true });
  const db = createClient({ url: dbUrl, authToken: dbToken });

  await db.batch([
    'CREATE TABLE IF NOT EXISTS state (mode TEXT PRIMARY KEY, json TEXT NOT NULL)',
    `CREATE TABLE IF NOT EXISTS vouchers (
       mode TEXT NOT NULL, code TEXT NOT NULL, email TEXT NOT NULL DEFAULT '',
       seconds INTEGER NOT NULL CHECK (seconds >= 0), updated_at TEXT NOT NULL,
       PRIMARY KEY (mode, code))`,
    'CREATE TABLE IF NOT EXISTS claims (mode TEXT NOT NULL, kind TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (mode, kind, value))',
  ], 'write');

  // Bancos criados na versão 1.1 ganham as colunas novas sem perder os saldos.
  const columns = (await db.execute('PRAGMA table_info(vouchers)')).rows.map((r) => r.name);
  if (!columns.includes('ref_code')) await db.execute('ALTER TABLE vouchers ADD COLUMN ref_code TEXT');
  if (!columns.includes('referrals')) await db.execute('ALTER TABLE vouchers ADD COLUMN referrals INTEGER NOT NULL DEFAULT 0');

  const saved = await db.execute({ sql: 'SELECT json FROM state WHERE mode = ?', args: [mode] });
  const rows = await db.execute({ sql: 'SELECT code, email, seconds, ref_code, referrals FROM vouchers WHERE mode = ?', args: [mode] });
  const vouchers = new Map(rows.rows.map((r) => [r.code, {
    email: r.email, seconds: Number(r.seconds), ref: r.ref_code, referrals: Number(r.referrals),
  }]));
  const claimRows = await db.execute({ sql: 'SELECT kind, value FROM claims WHERE mode = ?', args: [mode] });
  const claims = new Set(claimRows.rows.map((r) => `${r.kind}|${r.value}`));
  let claimOps = [];

  let stateJson = null;
  const dirty = new Set();
  let running = null;

  async function write() {
    while (stateJson !== null || dirty.size || claimOps.length) {
      const json = stateJson;
      const codes = [...dirty];
      stateJson = null;
      dirty.clear();
      const ops = claimOps;
      claimOps = [];
      const statements = codes.map((code) => {
        const v = vouchers.get(code);
        return {
          sql: `INSERT INTO vouchers (mode, code, email, seconds, ref_code, referrals, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT (mode, code) DO UPDATE SET email = excluded.email, seconds = excluded.seconds,
                  ref_code = excluded.ref_code, referrals = excluded.referrals, updated_at = excluded.updated_at`,
          args: [mode, code, v.email, v.seconds, v.ref, v.referrals, new Date().toISOString()],
        };
      });
      for (const { add, kind, value } of ops) {
        statements.push({
          sql: add
            ? 'INSERT OR IGNORE INTO claims (mode, kind, value) VALUES (?, ?, ?)'
            : 'DELETE FROM claims WHERE mode = ? AND kind = ? AND value = ?',
          args: [mode, kind, value],
        });
      }
      if (json !== null) {
        statements.push({
          sql: 'INSERT INTO state (mode, json) VALUES (?, ?) ON CONFLICT (mode) DO UPDATE SET json = excluded.json',
          args: [mode, json],
        });
      }
      try {
        await db.batch(statements, 'write');
      } catch (e) {
        console.error('ATENÇÃO: falha ao gravar no banco, tentando de novo:', e.message);
        stateJson ??= json;
        codes.forEach((c) => dirty.add(c));
        claimOps = [...ops, ...claimOps];
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
  }

  const flush = () => {
    running ||= write().finally(() => { running = null; });
    return running;
  };

  return {
    state: saved.rows[0] ? JSON.parse(saved.rows[0].json) : null,
    vouchers,
    // Marcas anti-abuso. São gravadas junto com o próximo save().
    has: (kind, value) => claims.has(`${kind}|${value}`),
    claim(kind, value) {
      if (claims.has(`${kind}|${value}`)) return;
      claims.add(`${kind}|${value}`);
      claimOps.push({ add: true, kind, value });
    },
    unclaim(kind, value) {
      if (claims.delete(`${kind}|${value}`)) claimOps.push({ add: false, kind, value });
    },
    save(json, codes = []) {
      stateJson = json;
      codes.forEach((c) => dirty.add(c));
      flush();
    },
    flush,
  };
}

module.exports = { createStore };
