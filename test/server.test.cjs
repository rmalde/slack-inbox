'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createAuth } = require('../server/lib/auth');
const { Store } = require('../server/lib/store');
const { decide, compare, normalize, digestOf } = require('../server/lib/archive-device');

const ORIGIN = 'https://inbox.example.run.app';
const req = (method, headers = {}) => ({ method, headers: { host: 'inbox.example.run.app', ...headers } });

test('auth: cross-site origins are rejected', async () => {
  const auth = createAuth({ audience: 'aud', allowedEmails: ['me@x.com'], origins: [ORIGIN], devBypass: true });
  assert.equal((await auth(req('GET', { origin: 'https://evil.example' }))).error, 'ORIGIN_REJECTED');
  assert.equal((await auth(req('GET', { origin: ORIGIN }))).ok, true);
  assert.equal((await auth(req('GET', { origin: 'https://inbox.example.run.app' }))).ok, true, 'same host');
  assert.equal((await auth(req('GET'))).ok, true, 'no Origin header (agents)');
});

test('auth: writes need the x-inbox header', async () => {
  const auth = createAuth({ audience: 'aud', allowedEmails: ['me@x.com'], origins: [ORIGIN], devBypass: true });
  assert.equal((await auth(req('POST', { origin: ORIGIN }))).error, 'WRITE_HEADER_REQUIRED');
  assert.equal((await auth(req('POST', { origin: ORIGIN, 'x-inbox': '1' }))).ok, true);
});

test('auth: without bypass an IAP assertion is required and malformed ones fail', async () => {
  const auth = createAuth({ audience: 'aud', allowedEmails: ['me@x.com'], origins: [ORIGIN] });
  assert.equal((await auth(req('GET'))).error, 'IAP_REQUIRED');
  assert.equal((await auth(req('GET', { 'x-goog-iap-jwt-assertion': 'not-a-jwt' }))).error, 'IAP_REQUIRED');
  assert.equal((await auth(req('GET', { 'x-goog-iap-jwt-assertion': 'x'.repeat(20000) }))).error, 'IAP_REQUIRED');
});

function sample() {
  return new Store({
    items: {
      'C1:1.000001': { key: 'C1:1.000001', channel: 'C1', kind: 'thread', lastTs: '5.000000', lastIncomingTs: '5.000000', openedTs: null, newCount: 2, mention: true },
      'D1:dm': { key: 'D1:dm', channel: 'D1', kind: 'dm', lastTs: '7.000000', lastIncomingTs: '6.000000', openedTs: null, newCount: 1 },
    },
  });
}

test('store: archive hides a row until a newer incoming message', () => {
  const s = sample();
  assert.deepEqual(s.archive(['C1:1.000001', 'missing']), ['C1:1.000001']);
  const it = s.items['C1:1.000001'];
  assert.equal(Store.isArchived(it), true);
  assert.equal(it.mention, false);
  assert.equal(Store.isUnread(it), false);
  assert.deepEqual(s.archive(['C1:1.000001']), [], 'archiving again changes nothing');
  s.mutate((d) => { d.items['C1:1.000001'].lastIncomingTs = '9.000000'; d.items['C1:1.000001'].lastTs = '9.000000'; });
  assert.equal(Store.isArchived(s.items['C1:1.000001']), false);
});

test('store: own messages after archive keep the row archived', () => {
  const s = sample();
  s.archive(['D1:dm']);
  s.mutate((d) => { d.items['D1:dm'].lastTs = '8.000000'; }); // my own reply
  assert.equal(Store.isArchived(s.items['D1:dm']), true);
});

test('store: unarchive and mark unread', () => {
  const s = sample();
  s.archive(['D1:dm']);
  assert.deepEqual(s.unarchive(['D1:dm']), ['D1:dm']);
  assert.equal(Store.isArchived(s.items['D1:dm']), false);
  s.markOpened('D1:dm');
  assert.equal(Store.isUnread(s.items['D1:dm']), false);
  s.markUnread('D1:dm');
  assert.equal(Store.isUnread(s.items['D1:dm']), true);
});

test('archive reconcile: values and ordering', () => {
  assert.equal(normalize('archivedTs', '1.000001'), '1.000001');
  assert.equal(normalize('archivedTs', 'bogus'), undefined);
  assert.equal(normalize('archivedTs', undefined), null);
  assert.equal(normalize('localMute', 1), false);
  assert.ok(compare('archivedTs', '10.000000', '9.999999') > 0, 'numeric, not lexical');
  assert.ok(compare('archivedTs', null, '1.000000') < 0, 'archived beats unarchived');
  assert.ok(compare('localMute', true, false) > 0);
});

test('archive reconcile: decisions', () => {
  const local = (normal, field = 'archivedTs') => ({ field, normal, digest: digestOf(normal) });
  const server = (value, revision) => ({ value, revision });
  assert.equal(decide({ local: null, server: server('1.000000', 1) }), 'remote-only');
  assert.equal(decide({ local: local('1.000000'), server: null }), 'upload');
  assert.equal(decide({ local: local(false, 'localMute'), server: null }), 'none', 'defaults are not uploaded');
  assert.equal(decide({ local: local('1.000000'), server: server('1.000000', 3), known: { revision: 3, digest: digestOf('1.000000') } }), 'none');
  assert.equal(decide({ local: local('1.000000'), server: server('1.000000', 4), known: { revision: 3, digest: digestOf('1.000000') } }), 'adopt');
  assert.equal(decide({ local: local('2.000000'), server: server('1.000000', 3), known: { revision: 3, digest: digestOf('1.000000') } }), 'upload', 'local change on an unchanged server');
  assert.equal(decide({ local: local('1.000000'), server: server(null, 4), known: { revision: 3, digest: digestOf('1.000000') } }), 'apply', 'peer change to an untouched local value');
  assert.equal(decide({ local: local('2.000000'), server: server('1.000000', 4), known: { revision: 3, digest: digestOf('3.000000') } }), 'upload', 'both changed: later archive wins');
  assert.equal(decide({ local: local(null), server: server('1.000000', 4) }), 'apply', 'both changed: archive beats unarchive');
});
