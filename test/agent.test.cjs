'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { promptFor, deepLink, DEFAULT_FOLDER } = require('../server/lib/agent');

test('fix with agent: the link opens Claude Code with the thread, link and folder', () => {
  const messages = [{ who: 'A', when: 'now', text: 'old '.repeat(6000) }, { who: 'B', when: 'now', text: 'newest & <last>?' }];
  const prompt = promptFor({ where: 'thread in x', permalink: 'https://s/p1', channel: 'C1', threadTs: '1.2', messages, folder: DEFAULT_FOLDER });
  const u = new URL(deepLink(prompt, DEFAULT_FOLDER));
  assert.equal(`${u.protocol}//${u.host}${u.pathname}`, 'claude://code/new');
  assert.equal(u.searchParams.get('folder'), DEFAULT_FOLDER);
  const q = u.searchParams.get('q');
  assert.ok(q.length <= 14336, 'fits the app limit');
  for (const s of ['https://s/p1', 'newest & <last>?', '--thread 1.2']) assert.ok(q.includes(s), s);
});
