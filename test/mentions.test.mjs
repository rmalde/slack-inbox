import test from 'node:test';
import assert from 'node:assert';
import { channelNames, encode, labelFor, mentionTargets, suggest, tagRanges, triggerAt } from '../src/lib/mentions.js';

const dir = {
  me: 'U1',
  users: {
    U1: { name: 'Me' }, U2: { name: 'Sam Lee', real: 'Samuel Lee' }, U3: { name: 'Sam', real: 'Sam Ortiz' }, U4: { name: 'Sam', real: 'Sam Woo' },
    U5: { name: 'Gone', deleted: true }, B1: { name: 'Claude', bot: true }, U6: { name: 'Chandra' },
  },
  channels: { C1: 'general', C2: 'gtm-internal', C3: 'gtm' },
  convs: { C1: { kind: 'channel', title: '#general' } },
  groups: [{ id: 'S1', handle: 'bizops', name: 'Business operations' }],
};
const names = channelNames(dir);
const targets = mentionTargets(dir);
const at = (text) => triggerAt(text, text.length, {}, names);
const find = (text, o) => suggest(targets, at(text), o);

test('opens on @ and # only where a tag can start', () => {
  assert.deepEqual(at('hi @sam l'), { sign: '@', query: 'sam l', start: 3 });
  assert.equal(at('#').sign, '#');
  for (const t of ['me@sam', 'hi @sam ', '@ sam', '#gtm x', 'we are #1', '```\n@sam']) assert.equal(at(t), null, t);
  assert.equal(triggerAt('@sam', 2, {}, names), null);
  assert.equal(triggerAt('@Sam Lee', 8, { '@Sam Lee': '<@U2>' }, names), null);
});

test('finds people, apps, groups and channels, not deleted accounts', () => {
  assert.equal(find('@samuel')[0].id, 'U2');
  assert.equal(find('@cla')[0].id, 'B1');
  assert.equal(find('@biz')[0].token, '<!subteam^S1>');
  assert.equal(find('@gone').length, 0);
  assert.equal(find('#gtm')[0].id, 'C3');
  assert.equal(find('@', { near: ['U4'] })[0].id, 'U4');
});

test('@channel is offered only in channels, below people', () => {
  assert.equal(find('@ch').some((t) => t.kind === 'special'), false);
  assert.deepEqual(find('@ch', { notifyAll: true }).map((t) => t.id), ['U6', 'channel']);
});

test('sends picked names as tags and leaves the rest alone', () => {
  const tags = { '@Sam': '<@U3>', '@Sam Lee': '<@U2>', '@here': '<!here>' };
  const e = (t) => encode(t, tags, names);
  assert.equal(e('@Sam Lee and @Sam, @here'), '<@U2> and <@U3>, <!here>');
  assert.equal(e("@Sam's note"), "<@U3>'s note");
  assert.equal(e('@Sammy @Chandra a@Sam `@Sam`'), '@Sammy @Chandra a@Sam `@Sam`');
  assert.equal(e('see #gtm-internal, #GTM. #nope #1'), 'see <#C2>, <#C3>. #nope #1');
  assert.equal(encode('#gtm-internal', { '#gtm': '<#C3>' }, names), '<#C2>');
  assert.equal(e('https://x.co/#general'), 'https://x.co/#general');
  assert.equal(tagRanges('plain', tags, names).length, 0);
});

test('two people with the same name get different labels', () => {
  const [a, b] = ['U3', 'U4'].map((id) => targets.people.find((t) => t.id === id));
  const first = labelFor(a, {}, '@');
  assert.equal(first, '@Sam');
  const second = labelFor(b, { [first]: a.token }, '@Sam and @');
  assert.equal(second, '@Sam (Sam Woo)');
  assert.equal(encode(`@Sam and ${second}`, { [first]: a.token, [second]: b.token }, names), '<@U3> and <@U4>');
});
