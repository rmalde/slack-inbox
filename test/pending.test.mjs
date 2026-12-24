import test from 'node:test';
import assert from 'node:assert/strict';
import { createPending } from '../src/lib/pending.js';

const live = [{ key: 'a', archived: false, unread: true }, { key: 'b', archived: false, unread: false }];
const done = [{ key: 'a', archived: true, unread: false }, live[1]];

test('an answer already on its way does not bring an archived row back', () => {
  const p = createPending();
  const before = p.startRefresh();
  const op = p.begin(['a'], true);
  assert.equal(p.accept(before), true);
  assert.equal(p.apply(live)[0].archived, true);
  assert.equal(p.apply(live)[0].unread, false);
  assert.equal(p.apply(live)[1], live[1], 'other rows keep their object');
  const during = p.startRefresh();
  p.saved(op);
  p.accept(during);
  assert.equal(p.apply(live)[0].archived, true, 'started before the save, so still held');
  p.accept(p.startRefresh());
  assert.equal(p.apply(done), done, 'the server has caught up');
  assert.equal(p.apply(live)[0].archived, false, 'a new message can bring it back');
});

test('answers that land out of order: the older one is dropped', () => {
  const p = createPending();
  const one = p.startRefresh();
  const two = p.startRefresh();
  assert.equal(p.accept(two), true);
  assert.equal(p.isStale(one), true);
  assert.equal(p.accept(one), false);
});

test('undo replaces the archive, whatever order the server answers in', () => {
  const p = createPending();
  const arch = p.begin(['a'], true);
  const undo = p.begin(['a'], false);
  p.saved(arch);
  p.accept(p.startRefresh());
  assert.equal(p.apply(done)[0].archived, false);
  assert.equal(p.failed(arch), false, 'a late failure of the archive changes nothing');
  assert.equal(p.failed(undo), true);
  assert.equal(p.apply(done)[0].archived, true);
});
