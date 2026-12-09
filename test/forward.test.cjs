'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Forwarder } = require('../server/lib/forward');
const { Sync } = require('../server/lib/sync');
const { Store } = require('../server/lib/store');
const { Directory } = require('../server/lib/directory');

const meta = () => ({ teamId: 'T0FIXTURE', me: 'U0ME', teamDomain: 'fixture' });
const msg = (ts, extra = {}) => ({ channel: 'C0FIXTURE', ts, user: 'U0OTHER', botName: null, text: `hello ${ts}`, threadTs: null, isReply: false, ...extra });

function fake(responses) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    const r = responses.length > 1 ? responses.shift() : responses[0];
    return { ok: r >= 200 && r < 300, status: r, text: async () => '' };
  };
  return { calls, fetchImpl };
}

const make = (fetchImpl, extra = {}) => new Forwarder({
  url: 'https://tasks.example.run.app', token: 'synthetic-bridge-token', idToken: async (aud) => `id-for-${aud}`,
  meta, names: { user: (id) => `name-${id}`, channel: (id) => `#${id}` }, fetchImpl, setTimer: () => null, ...extra,
});

test('forward: observations match the task system Slack shape', () => {
  const f = make(async () => ({ ok: true }));
  const root = f.observation(msg('1700000000.000100'));
  assert.equal(root.id, 'C0FIXTURE:1700000000.000100');
  assert.match(root.revision, /^[0-9a-f]{64}$/);
  assert.equal(root.content.threadTs, '1700000000.000100');
  assert.equal(root.content.sourceUrl, 'https://fixture.slack.com/archives/C0FIXTURE/p1700000000000100');
  assert.equal(root.content.userName, 'name-U0OTHER');
  assert.equal(root.content.channelName, '#C0FIXTURE');
  assert.equal(root.content.authority, 'source_data');
  const reply = f.observation(msg('1700000001.000200', { threadTs: '1700000000.000100', isReply: true }));
  assert.equal(reply.content.threadTs, '1700000000.000100');
  assert.match(reply.content.sourceUrl, /\?thread_ts=1700000000\.000100&cid=C0FIXTURE$/);
  assert.equal(f.observation(msg('1700000000.000100')).revision, root.revision, 'stable revision');
  assert.equal(new Forwarder({ url: 'https://x.example', token: 't', meta: () => ({}) }).observation(msg('1.000001')), null, 'no team yet');
});

test('forward: batches of 100 with bearer and Cloud Run ID token; duplicates collapse', async () => {
  const { calls, fetchImpl } = fake([200]);
  const f = make(fetchImpl);
  for (let i = 0; i < 150; i++) f.push(msg(`1700000000.${String(i).padStart(6, '0')}`));
  f.push(msg('1700000000.000000'));
  await f.flush();
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'https://tasks.example.run.app/v1/bridge/observations');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer synthetic-bridge-token');
  assert.equal(calls[0].init.headers['X-Serverless-Authorization'], 'Bearer id-for-https://tasks.example.run.app');
  assert.equal(calls[0].body.observations.length, 100);
  assert.equal(calls[1].body.observations.length, 50, 'the repeated message is sent once');
  assert.match(calls[0].body.batchId, /^slack-inbox:[0-9a-f]{64}$/);
  assert.deepEqual(Object.keys(calls[0].body).sort(), ['batchId', 'observations']);
  assert.equal(f.stats.forwarded, 150);
  assert.equal(f.queue.length, 0);
});

test('forward: server errors keep the batch for retry; a 400 drops it', async () => {
  const scheduled = [];
  const { calls, fetchImpl } = fake([503, 200]);
  const f = make(fetchImpl, { setTimer: (fn, ms) => { scheduled.push(ms); return null; } });
  f.push(msg('1700000000.000001'));
  await f.flush();
  assert.equal(f.queue.length, 1);
  assert.equal(f.stats.error, 'HTTP 503');
  await f.flush();
  assert.equal(f.queue.length, 0);
  assert.equal(calls[0].body.batchId, calls[1].body.batchId, 'retry reuses the batch id');
  assert.ok(scheduled.some((ms) => ms > 2000), 'backs off');

  const bad = fake([400]);
  const g = make(bad.fetchImpl);
  g.push(msg('1700000000.000002'));
  await g.flush();
  assert.equal(g.queue.length, 0);
  assert.equal(g.stats.dropped, 1);
});

test('forward: the queue is bounded', () => {
  const f = make(async () => ({ ok: true }), { maxQueue: 3 });
  for (let i = 1; i <= 5; i++) f.push(msg(`1700000000.00000${i}`));
  assert.equal(f.queue.length, 3);
  assert.equal(f.stats.dropped, 2);
  assert.equal(f.queue[0].id, 'C0FIXTURE:1700000000.000003');
});

test('forward: overflow during a send never drops the batch in flight', async () => {
  let release;
  const sent = [];
  let calls = 0;
  const f = make(async (url, init) => {
    sent.push(...JSON.parse(init.body).observations.map((o) => o.id));
    if (calls++ === 0) await new Promise((r) => { release = r; });
    return { ok: true, status: 200, text: async () => '' };
  }, { maxQueue: 3 });
  for (let i = 1; i <= 2; i++) f.push(msg(`1700000000.00000${i}`));
  const done = f.flush();
  await new Promise((r) => setImmediate(r));
  for (let i = 3; i <= 5; i++) f.push(msg(`1700000000.00000${i}`));
  release();
  await done;
  assert.deepEqual(f.queue.map((o) => o.id), [], 'the second round sent the rest');
  assert.equal(f.stats.dropped, 2);
  assert.deepEqual(sent.slice(0, 2), ['C0FIXTURE:1700000000.000001', 'C0FIXTURE:1700000000.000002']);
  assert.ok(sent.includes('C0FIXTURE:1700000000.000005'), 'newest kept');
});

test('forward: display names do not change the revision', () => {
  const a = make(async () => ({ ok: true }), { names: { user: (id) => id, channel: () => '#unknown' } }).observation(msg('1700000000.000009'));
  const b = make(async () => ({ ok: true })).observation(msg('1700000000.000009'));
  assert.equal(a.revision, b.revision);
  assert.notEqual(a.content.userName, b.content.userName);
});

test('forward: backoff holds while new messages arrive', async () => {
  const timers = [];
  const { fetchImpl } = fake([503]);
  let t = 1000;
  const f = make(fetchImpl, { now: () => t, setTimer: (fn, ms) => { timers.push(ms); return { ms }; }, clearTimer: () => {} });
  f.push(msg('1700000000.000001'));
  await f.flush();
  f.timer = null;
  f.push(msg('1700000000.000002'));
  assert.ok(timers.at(-1) >= 4000, `push waits out the backoff (${timers.at(-1)})`);
});

test('forward: a 400 drops only the bad observation', async () => {
  const sizes = [];
  const f = make(async (url, init) => {
    const obs = JSON.parse(init.body).observations;
    sizes.push(obs.length);
    const bad = obs.some((o) => o.id.endsWith('.000002'));
    return { ok: !bad, status: bad ? 400 : 200, text: async () => '' };
  });
  for (let i = 1; i <= 3; i++) f.push(msg(`1700000000.00000${i}`));
  await f.flush();
  assert.deepEqual(sizes, [3, 1, 1, 1]);
  assert.equal(f.stats.dropped, 1);
  assert.equal(f.stats.forwarded, 2);
});

test('sync: every new message reaches onMessage once, mine and muted included', () => {
  const store = new Store({ meta: { me: 'U0ME', teamId: 'T0FIXTURE' } });
  const dir = new Directory({ users: {}, convs: { C0FIXTURE: { name: 'general' } }, fetchedAt: Date.now() });
  const got = [];
  const sync = new Sync({ store, dir, onMessage: (n) => got.push(n.ts) });
  sync.ingest([msg('1700000000.000001'), msg('1700000000.000002', { user: 'U0ME' })]);
  sync.ingest([msg('1700000000.000001')]);
  assert.deepEqual(got, ['1700000000.000001', '1700000000.000002']);
});
