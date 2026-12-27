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
  ], 'write');

  const saved = await db.execute({ sql: 'SELECT json FROM state WHERE mode = ?', args: [mode] });
  const rows = await db.execute({ sql: 'SELECT code, email, seconds FROM vouchers WHERE mode = ?', args: [mode] });
  const vouchers = new Map(rows.rows.map((r) => [r.code, { email: r.email, seconds: Number(r.seconds) }]));

  let stateJson = null;
  const dirty = new Set();
  let running = null;

  async function write() {
    while (stateJson !== null || dirty.size) {
      const json = stateJson;
      const codes = [...dirty];
      stateJson = null;
      dirty.clear();
      const statements = codes.map((code) => ({
        sql: `INSERT INTO vouchers (mode, code, email, seconds, updated_at) VALUES (?, ?, ?, ?, ?)
              ON CONFLICT (mode, code) DO UPDATE SET
                email = excluded.email, seconds = excluded.seconds, updated_at = excluded.updated_at`,
        args: [mode, code, vouchers.get(code).email, vouchers.get(code).seconds, new Date().toISOString()],
      }));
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
    save(json, codes = []) {
      stateJson = json;
      codes.forEach((c) => dirty.add(c));
      flush();
    },
    flush,
  };
}

module.exports = { createStore };
