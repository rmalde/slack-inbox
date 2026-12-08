'use strict';

// Postgres persistence for the in-memory Store. The server process is the only
// writer: every mutate() diffs what changed (per item, per top-level section)
// and a single serialized flush writes just those rows. `flushed()` resolves
// once everything mutated so far is durable, so API writes can wait for it.

const { Store } = require('./store');

const SECTIONS = ['meta', 'settings', 'mutes', 'myThreads', 'ai'];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS items (
  key text PRIMARY KEY,
  doc jsonb NOT NULL,
  archived_ts text,
  last_incoming_ts text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS kv (
  name text PRIMARY KEY,
  value jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS push_subscriptions (
  endpoint text PRIMARY KEY,
  sub jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS archive_journal (
  native_id text NOT NULL,
  field text NOT NULL,
  revision bigint NOT NULL,
  digest text NOT NULL,
  PRIMARY KEY (native_id, field)
);
`;

async function migrate(pool) {
  await pool.query(SCHEMA);
}

class PgStore extends Store {
  constructor(pool, data, log = () => {}) {
    super(data);
    this.pool = pool;
    this.log = log;
    this._itemJson = new Map(Object.entries(this.data.items).map(([k, v]) => [k, JSON.stringify(v)]));
    this._sectionJson = new Map(SECTIONS.map((s) => [s, JSON.stringify(this.data[s])]));
    this._chain = Promise.resolve();
    this._pending = null;
    this.lastError = null;
  }

  static async load(pool, log) {
    await migrate(pool);
    const data = {};
    for (const r of (await pool.query('SELECT name, value FROM kv WHERE name = ANY($1)', [SECTIONS])).rows) data[r.name] = r.value;
    data.items = {};
    for (const r of (await pool.query('SELECT key, doc FROM items')).rows) data.items[r.key] = r.doc;
    return new PgStore(pool, data, log);
  }

  _afterMutate() {
    const items = [];
    const deleted = [];
    const sections = [];
    for (const [k, v] of Object.entries(this.data.items)) {
      const json = JSON.stringify(v);
      if (this._itemJson.get(k) !== json) { this._itemJson.set(k, json); items.push([k, json, v.archivedTs ?? null, v.lastIncomingTs ?? null]); }
    }
    if (this._itemJson.size > Object.keys(this.data.items).length) {
      for (const k of this._itemJson.keys()) if (!(k in this.data.items)) { this._itemJson.delete(k); deleted.push(k); }
    }
    for (const s of SECTIONS) {
      const json = JSON.stringify(this.data[s]);
      if (this._sectionJson.get(s) !== json) { this._sectionJson.set(s, json); sections.push([s, json]); }
    }
    if (!items.length && !deleted.length && !sections.length) return;
    this._chain = this._chain.then(() => this._write(items, deleted, sections)).catch((e) => {
      this.lastError = e.message;
      this.log('store flush failed', e.message);
      // Forget what we thought was written so the next mutate retries it.
      for (const [k] of items) this._itemJson.delete(k);
      for (const [s] of sections) this._sectionJson.delete(s);
    });
  }

  async _write(items, deleted, sections) {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      for (let i = 0; i < items.length; i += 200) {
        const chunk = items.slice(i, i + 200);
        await c.query(
          `INSERT INTO items (key, doc, archived_ts, last_incoming_ts, updated_at)
           SELECT * , now() FROM unnest($1::text[], $2::jsonb[], $3::text[], $4::text[])
           ON CONFLICT (key) DO UPDATE SET doc = EXCLUDED.doc, archived_ts = EXCLUDED.archived_ts,
             last_incoming_ts = EXCLUDED.last_incoming_ts, updated_at = now()`,
          [chunk.map((x) => x[0]), chunk.map((x) => x[1]), chunk.map((x) => x[2]), chunk.map((x) => x[3])],
        );
      }
      if (deleted.length) await c.query('DELETE FROM items WHERE key = ANY($1)', [deleted]);
      for (const [name, json] of sections) {
        await c.query(`INSERT INTO kv (name, value, updated_at) VALUES ($1, $2::jsonb, now())
          ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [name, json]);
      }
      await c.query('COMMIT');
      this.lastError = null;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }

  // Resolves when every mutation so far has been written (or has failed).
  flushed() { return this._chain; }

  async getKv(name) {
    const r = await this.pool.query('SELECT value FROM kv WHERE name = $1', [name]);
    return r.rows[0] ? r.rows[0].value : null;
  }

  async setKv(name, value) {
    if (value === null) { await this.pool.query('DELETE FROM kv WHERE name = $1', [name]); return; }
    await this.pool.query(`INSERT INTO kv (name, value, updated_at) VALUES ($1, $2::jsonb, now())
      ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [name, JSON.stringify(value)]);
  }
}

module.exports = { PgStore, migrate, SECTIONS };
