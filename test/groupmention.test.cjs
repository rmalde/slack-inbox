'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Sync } = require('../server/lib/sync');
const { Store } = require('../server/lib/store');

function setup() {
  const store = new Store({ items: {} });
  store.mutate((d) => { d.meta.me = 'UME'; d.meta.myGroups = ['SMINE']; d.mutes.local.CMUTED = true; });
  const dir = { convKind: () => 'channel', member: new Set(['C1', 'CMUTED']), fetchedAt: 1, isBotDm: () => false, convs: {} };
  const notified = [];
  const sync = new Sync({ store, dir, onNotify: (x) => notified.push(x.key) });
  sync._drainRoots = () => {};
  return { store, sync, notified };
}
const reply = (over) => ({ channel: 'C1', ts: '20.000000', user: 'UX', text: 'hi', threadTs: '10.000000', isReply: true, ...over });

test('a tag of my group is a mention, in text or blocks', () => {
  for (const tagBlob of ['<!subteam^SMINE> look', '<!subteam^SMINE|@team> look', ' [{"type":"usergroup","usergroup_id":"SMINE"}]']) {
    const { store, sync, notified } = setup();
    sync.ingest([reply({ tagBlob })]);
    assert.equal(store.items['C1:10.000000'].mention, true, tagBlob);
    assert.deepEqual(notified, ['C1:10.000000']);
  }
});

test('other groups, muted channels and channels I am not in are left alone', () => {
  const { store, sync } = setup();
  sync.ingest([
    reply({ tagBlob: '<!subteam^SOTHER>' }),
    reply({ channel: 'CMUTED', tagBlob: '<!subteam^SMINE>' }),
    reply({ channel: 'CNOT', tagBlob: '<!subteam^SMINE>' }),
  ]);
  assert.deepEqual(Object.keys(store.items), []);
  sync.ingest([reply({ channel: 'CNOT', ts: '21.000000', tagBlob: '<@UME>' })]);
  assert.equal(store.items['CNOT:10.000000'].mention, true, 'a direct mention still counts anywhere');
});

test('a newly known group marks recent rows still in the inbox, once', async () => {
  const { store, sync } = setup();
  store.mutate((d) => { d.meta.myGroups = []; });
  sync.ingest([
    { channel: 'C1', ts: '20.000000', user: 'UX', text: 'post', tagBlob: '<!subteam^SMINE>', threadTs: null, isReply: false },
  ]);
  const key = 'C1:ch';
  const post = reply({ tagBlob: '<!subteam^SMINE>', threadTs: null, isReply: false });
  assert.equal(store.items[key].mention, false);
  let searches = 0;
  sync.searchSince = async () => { searches += 1; return [post]; };
  await sync.setMyGroups(['SMINE']);
  assert.equal(store.items[key].mention, true);
  store.archive([key]);
  await sync.setMyGroups(['SMINE']);
  assert.equal(searches, 1);
  assert.equal(sync.markGroupMentions([post]), 0, 'archived rows stay as they are');
});

test('threads I am not in stay inside the channel row', () => {
  const { store, sync } = setup();
  const root = { channel: 'C1', ts: '10.000000', user: 'UX', text: 'root', threadTs: null, isReply: false };
  sync.ingest([root, reply({})]);
  assert.deepEqual(Object.keys(store.items), ['C1:ch']);
  assert.equal(store.items['C1:ch'].newCount, 1);
  sync.ingest([reply({ ts: '21.000000', broadcast: true, text: 'to channel' })]);
  assert.deepEqual(Object.keys(store.items), ['C1:ch']);
  assert.equal(store.items['C1:ch'].lastText, 'to channel', 'also sent to the channel');
  sync.ingest([reply({ ts: '22.000000', tagBlob: '<@UME>' })]);
  sync.ingest([reply({ ts: '23.000000' })]);
  assert.equal(store.items['C1:10.000000'].newCount, 2, 'its own row once I am tagged');
});

test('a thread I replied in or started keeps its own row', () => {
  const { store, sync } = setup();
  sync.ingest([reply({ user: 'UME' }), reply({ ts: '21.000000' })]);
  assert.ok(store.items['C1:10.000000']);
  sync.ingest([{ channel: 'C1', ts: '30.000000', user: 'UME', text: 'mine', threadTs: null, isReply: false }, reply({ ts: '31.000000', threadTs: '30.000000' })]);
  assert.ok(store.items['C1:30.000000']);
});
