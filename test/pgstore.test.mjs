import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';

const require = createRequire(import.meta.url);
const { Pool } = require('pg');
const { PgStore } = require('../server/lib/pgstore');

test('pgstore: diffs persist and reload intact', async (t) => {
  const db = await PGlite.create();
  const server = new PGLiteSocketServer({ db, port: 0, host: '127.0.0.1' });
  await server.start();
  const port = Number(server.getServerConn().split(':').pop());
  const pool = new Pool({ host: '127.0.0.1', port, user: 'postgres', database: 'postgres', max: 1 });
  t.after(async () => { await pool.end(); await server.stop(); await db.close(); });

  const store = await PgStore.load(pool);
  store.mutate((d) => {
    d.meta.teamId = 'T1';
    d.items['C1:ch'] = { key: 'C1:ch', channel: 'C1', kind: 'channel', lastTs: '2.000000', lastIncomingTs: '2.000000' };
    d.items['D1:dm'] = { key: 'D1:dm', channel: 'D1', kind: 'dm', lastTs: '3.000000', lastIncomingTs: '3.000000' };
  });
  store.archive(['C1:ch']);
  store.mutate((d) => { delete d.items['D1:dm']; });
  await store.flushed();
  assert.equal(store.lastError, null);

  const again = await PgStore.load(pool);
  assert.deepEqual(Object.keys(again.items), ['C1:ch']);
  assert.equal(again.items['C1:ch'].archivedTs, '2.000000');
  assert.equal(again.meta.teamId, 'T1');
  const row = (await pool.query("SELECT archived_ts FROM items WHERE key = 'C1:ch'")).rows[0];
  assert.equal(row.archived_ts, '2.000000');

  await again.setKv('vapid', { a: 1 });
  assert.deepEqual(await again.getKv('vapid'), { a: 1 });
  await again.setKv('vapid', null);
  assert.equal(await again.getKv('vapid'), null);
});
