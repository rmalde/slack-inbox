'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createListDiff } = require('../server/lib/listdiff');

test('list diff: full, then only changes, removals and returns', () => {
  const diff = createListDiff();
  const a = { key: 'a', t: 1 }, b = { key: 'b', t: 1 };
  const full = diff([a, b], null);
  assert.deepEqual(full.items.map((i) => i.key), ['a', 'b']);
  const same = diff([a, b], full.rev);
  assert.deepEqual([same.changed, same.removed], [[], []]);
  const ch = diff([{ key: 'a', t: 2 }, b], same.rev);
  assert.deepEqual(ch.changed, [{ key: 'a', t: 2 }]);
  const gone = diff([{ key: 'a', t: 2 }], ch.rev);
  assert.deepEqual([gone.changed, gone.removed], [[], ['b']]);
  const back = diff([{ key: 'a', t: 2 }, b], gone.rev);
  assert.deepEqual([back.changed, back.removed], [[b], []]);
  assert.ok(diff([a], 'ffffffff:3').items, 'another epoch gets the full list');
});
