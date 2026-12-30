// Tags in the message box. The box holds readable text ("@Sam Lee", "#general")
// and `tags` remembers which of those names were picked, and what Slack needs
// in their place ("<@U123>"). A name that wasn't picked stays plain text, so
// nobody is notified by accident; a full #channel name counts either way,
// since linking a channel notifies no one.

import { rankTargets, targetsOf } from './quickswitch.js';

const CODE = /```[\s\S]*?(?:```|$)|`[^`\n]+`/g;
const WORD = /[\p{L}\p{N}_]/u;

function codeRanges(text) {
  return [...text.matchAll(CODE)].map((m) => [m.index, m.index + m[0].length]);
}
const inside = (ranges, i) => ranges.some(([a, b]) => i >= a && i < b);

// Channel name -> what Slack needs, for #names typed in full. Built once per directory.
const NAMES = new WeakMap();
export function channelNames(dir) {
  const channels = dir.channels || {};
  let m = NAMES.get(channels);
  if (!m) { m = new Map(Object.entries(channels).map(([id, name]) => [name.toLowerCase(), `<#${id}>`])); NAMES.set(channels, m); }
  return m;
}

// The inbox's rows, so people and channels active lately come first.
let items = [];
export function noteItems(list) { items = list; }

// Everything that can be tagged, in the shape rankTargets sorts.
export function mentionTargets(dir) {
  const all = targetsOf(dir, items);
  const people = all.filter((t) => t.kind === 'im');
  const last = new Map(all.filter((t) => t.kind === 'channel').map((t) => [t.id, t.last || 1])); // 1: mine, but quiet
  const have = new Set(people.map((t) => t.user));
  for (const [id, u] of Object.entries(dir.users)) {
    if (u.bot && !u.deleted && !have.has(id) && id !== 'USLACKBOT' && u.name && u.name !== id) {
      people.push({ id, kind: 'im', user: id, title: u.name, sub: '', names: [u.name], last: 0 });
    }
  }
  for (const t of people) {
    const u = dir.users[t.user];
    Object.assign(t, { id: t.user, label: `@${u.name}`, token: `<@${t.user}>`, sub: u.bot ? 'App' : t.sub, bot: !!u.bot });
  }
  const groups = (dir.groups || []).map((g) => ({
    id: g.id, kind: 'group', title: g.handle, sub: g.name, names: [g.handle, g.name], label: `@${g.handle}`, token: `<!subteam^${g.id}>`, last: 0,
  }));
  const channels = Object.entries(dir.channels || {}).map(([id, name]) => ({
    id, kind: 'channel', title: name, sub: '', private: !!(dir.convs && dir.convs[id] && dir.convs[id].private), names: [name], label: `#${name}`, token: `<#${id}>`, last: last.get(id) || 0,
  }));
  return { people: [...people, ...groups], channels };
}

const SPECIAL = [
  { id: 'here', kind: 'special', title: 'here', sub: 'Notify everyone active in this channel', label: '@here', token: '<!here>' },
  { id: 'channel', kind: 'special', title: 'channel', sub: 'Notify everyone in this channel', label: '@channel', token: '<!channel>' },
];

// The "@sam" or "#gen" being typed at the cursor, or null.
export function triggerAt(text, caret, tags, byName) {
  const m = /(?:^|[\s([{"'“‘])([@#])([^@#\n]{0,40})$/u.exec(text.slice(0, caret));
  if (!m) return null;
  const [, sign, query] = m;
  // Names have spaces; channels don't. A trailing space ends the search, so
  // Enter sends the message.
  if (/^\s|\s$/.test(query) || (sign === '#' && /\s/.test(query))) return null;
  if (sign === '#' && /^\d+$/.test(query)) return null; // "#1", not a channel
  if (WORD.test(text[caret] || '')) return null; // in the middle of a word
  const start = caret - query.length - 1;
  if (inside(codeRanges(text), start)) return null;
  if (sign === '@' && tagRanges(text, tags, byName).some((r) => r.start === start)) return null; // already a tag
  return { sign, query, start };
}

// near: ids of people in the open conversation; they come first.
export function suggest(targets, trigger, { near = [], notifyAll = false } = {}, max = 8) {
  const pool = trigger.sign === '#' ? targets.channels : targets.people;
  const q = trigger.query;
  const rank = new Map(near.map((id, i) => [id, near.length - i]));
  if (!q) {
    const first = near.map((id) => pool.find((t) => t.id === id)).filter(Boolean);
    const rest = pool.filter((t) => !rank.has(t.id) && !t.bot).sort((a, b) => b.last - a.last || a.title.localeCompare(b.title));
    return [...first, ...rest].slice(0, max);
  }
  const now = Date.now() / 1000;
  const out = rankTargets(pool.map((t) => (rank.has(t.id) ? { ...t, last: now } : t)), q, max);
  if (trigger.sign === '@' && notifyAll) {
    const special = SPECIAL.filter((s) => s.title.startsWith(q.toLowerCase()));
    if (special.length) return [...out.slice(0, max - special.length), ...special];
  }
  return out;
}

// The text to insert for a pick. Two people can share a name.
export function labelFor(t, tags, text) {
  const taken = (l) => tags[l] && tags[l] !== t.token && text.includes(l);
  if (!taken(t.label)) return t.label;
  const full = `${t.label} (${t.sub || t.id})`;
  return taken(full) ? `${t.label} (${t.id})` : full;
}

// Where the tags are in the text: [{ start, end, token }].
export function tagRanges(text, tags, byName) {
  if (!/[@#]/.test(text)) return [];
  const labels = Object.keys(tags).filter((l) => text.includes(l)).sort((a, b) => b.length - a.length);
  const code = codeRanges(text);
  const out = [];
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if ((c !== '@' && c !== '#') || (i && WORD.test(text[i - 1])) || inside(code, i)) continue;
    const label = labels.find((l) => text.startsWith(l, i) && !WORD.test(text[i + l.length] || '') && !(c === '#' && /^-\w/.test(text.slice(i + l.length))));
    let end = label ? i + label.length : 0;
    let token = label && tags[label];
    if (!label && c === '#' && byName && (!i || /[\s([{"'“‘]/.test(text[i - 1]))) {
      const m = /^#([\p{L}\p{N}_-]+)/u.exec(text.slice(i));
      token = m && !/^\d+$/.test(m[1]) && byName.get(m[1].toLowerCase());
      if (token) end = i + m[0].length;
    }
    if (!token) continue;
    out.push({ start: i, end, token });
    i = end - 1;
  }
  return out;
}

// What Slack gets.
export function encode(text, tags, byName) {
  let out = '';
  let at = 0;
  for (const r of tagRanges(text, tags, byName)) { out += text.slice(at, r.start) + r.token; at = r.end; }
  return out + text.slice(at);
}
