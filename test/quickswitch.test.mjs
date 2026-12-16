import test from 'node:test';
import assert from 'node:assert/strict';
import { rankTargets, targetsOf } from '../src/lib/quickswitch.js';

const now = Date.now() / 1000;
const dir = {
  me: 'U1',
  users: {
    U1: { name: 'Me' }, U2: { name: 'Ana', real: 'Ana Souza' }, U3: { name: 'José', real: 'José Anders' },
    U4: { name: 'Gone', deleted: true }, U5: { name: 'Bot', bot: true }, U6: { name: 'Zed' },
  },
  convs: {
    D2: { kind: 'im', title: 'Ana', user: 'U2' }, D4: { kind: 'im', title: 'Gone', user: 'U4' },
    C1: { kind: 'channel', title: '#analytics' }, C2: { kind: 'channel', title: '#team-ana' }, C3: { kind: 'channel', title: '#banana', private: true },
    G1: { kind: 'mpim', title: 'Ana, José', user: 'U2' },
  },
};
const items = [
  { channel: 'C3', kind: 'channel', lastTs: String(now - 10), unread: true },
  { channel: 'D2', kind: 'dm', lastTs: String(now - 86400) },
];
const t = targetsOf(dir, items);
const titles = (q) => rankTargets(t, q).map((x) => x.title);

test('targets: conversations plus people without a DM, no deleted users or stray bots', () => {
  assert.deepEqual(t.map((x) => x.title).sort(), ['Ana', 'Ana, José', 'José', 'Me (you)', 'Zed', 'analytics', 'banana', 'team-ana'].sort());
  assert.equal(t.find((x) => x.title === 'José').channel, null);
  assert.equal(t.find((x) => x.title === 'banana').unread, true);
});

test('rank: exact, then prefix, then word, then inside', () => {
  const r = titles('ana');
  assert.equal(r[0], 'Ana');
  assert.ok(r.indexOf('analytics') < r.indexOf('team-ana'));
  assert.equal(r.at(-1), 'banana');
});

test('rank: accents, last names, and # / @ filters', () => {
  assert.equal(titles('jose')[0], 'José');
  assert.equal(titles('anders')[0], 'José');
  assert.deepEqual(titles('#ana').includes('Ana'), false);
  assert.deepEqual(titles('@ana').includes('analytics'), false);
  assert.deepEqual(titles('nope'), []);
});

test('rank: no query lists recent conversations first', () => {
  assert.deepEqual(titles('').slice(0, 2), ['banana', 'Ana']);
});
