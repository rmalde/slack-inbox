// What ⌘K can jump to, and in what order.

const tsn = (s) => parseFloat(s || 0) || 0;
const norm = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const words = (s) => norm(s).split(/[^\p{L}\p{N}]+/u).filter(Boolean);

// Every conversation I'm in, plus people I have no DM with yet.
export function targetsOf(dir, items) {
  const last = new Map();
  const unread = new Set();
  for (const it of items) {
    last.set(it.channel, Math.max(last.get(it.channel) || 0, tsn(it.lastTs)));
    if (it.unread && !it.archived && it.kind !== 'thread') unread.add(it.channel);
  }
  const out = [];
  const withDm = new Set();
  const person = (id, u, channel) => {
    const real = u.real && norm(u.real) !== norm(u.name) ? u.real : '';
    return { id: channel || id, kind: 'im', channel, user: id, title: u.name + (id === dir.me ? ' (you)' : ''), sub: real, names: [u.name, real].filter(Boolean), last: last.get(channel) || 0, unread: unread.has(channel) };
  };
  for (const [id, c] of Object.entries(dir.convs || {})) {
    if (c.kind === 'im') {
      const u = dir.users[c.user];
      withDm.add(c.user);
      if (u && !u.deleted) out.push(person(c.user, u, id));
    } else {
      const title = c.kind === 'channel' ? c.title.replace(/^#/, '') : c.title;
      out.push({ id, kind: c.kind, channel: id, user: c.user || null, title, sub: c.kind === 'mpim' ? 'Group' : '', private: c.private, names: [title], last: last.get(id) || 0, unread: unread.has(id) });
    }
  }
  for (const [id, u] of Object.entries(dir.users)) {
    if (!withDm.has(id) && !u.deleted && !u.bot && u.name && u.name !== id) out.push(person(id, u, null));
  }
  return out;
}

function matchScore(q, qWords, name) {
  const n = norm(name);
  if (n === q) return 100;
  if (n.startsWith(q)) return 80;
  const ws = words(name);
  if (qWords.length && qWords.every((w) => ws.some((x) => x.startsWith(w)))) return 60;
  return n.includes(q) ? 30 : 0;
}

// Best match first; recent conversations win ties. No query: most recent.
export function rankTargets(targets, query, max = 30) {
  let q = norm(query).trim();
  let pool = targets;
  if (q[0] === '#') { q = q.slice(1).trim(); pool = pool.filter((t) => t.kind === 'channel'); }
  else if (q[0] === '@') { q = q.slice(1).trim(); pool = pool.filter((t) => t.kind !== 'channel'); }
  const qWords = words(q);
  const now = Date.now() / 1000;
  const scored = [];
  for (const t of pool) {
    const m = q ? Math.max(...t.names.map((n) => matchScore(q, qWords, n))) : 1;
    if (!m) continue;
    // Active this week counts for up to 15: enough to order similar matches, not to beat a better one.
    const recent = t.last ? 15 / (1 + (now - t.last) / (3 * 86400)) : 0;
    scored.push({ t, s: q ? m + recent - (t.kind === 'mpim' ? 8 : 0) : t.last });
  }
  return scored.sort((a, b) => b.s - a.s || a.t.title.length - b.t.title.length || a.t.title.localeCompare(b.t.title)).slice(0, max).map((x) => x.t);
}
