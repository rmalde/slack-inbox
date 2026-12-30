import test from 'node:test';
import assert from 'node:assert/strict';
import { deepLink, webLink } from '../src/lib/slacklink.js';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

test('matches the server', async () => {
  const { Sync } = await import('../server/lib/sync.js').catch(() => require('../server/lib/sync.js'));
  const s = Object.create(Sync.prototype);
  s.store = { meta: { teamId: 'T1' } };
  const cases = [
    [{ kind: 'thread', channel: 'C1', threadTs: '1.1', lastTs: '2.2' }, undefined],
    [{ kind: 'thread', channel: 'C1', threadTs: '1.1', lastTs: '2.2' }, '1.5'],
    [{ kind: 'channel', channel: 'C1', lastTs: '3.3' }, undefined],
    [{ kind: 'dm', channel: 'D1', lastTs: '0' }, undefined],
  ];
  for (const [it, m] of cases) assert.equal(deepLink('T1', it, m), s.deepLink(it, m));
});

test('copy link: the thread, or the whole channel', () => {
  assert.equal(webLink('acme', 'C1', '1798609030.110209'), 'https://acme.slack.com/archives/C1/p1798609030110209');
  assert.equal(webLink('acme', 'C1', null), 'https://acme.slack.com/archives/C1');
});
