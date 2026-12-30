'use strict';

// Slack Inbox server: one always-on Cloud Run instance that
//   • receives Slack messages pushed over Socket Mode and turns them into rows,
//   • keeps the inbox in Postgres (server/lib/pgstore.js),
//   • serves the React UI and its JSON API behind IAP, with live updates over
//     server-sent events (/api/events),
//   • is the API triage agents use to read and archive rows,
//   • syncs archive state with the personal task system as an enrolled device.
// It is the only writer of the inbox, so no locking is needed.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { Pool } = require('pg');

const slack = require('./lib/slack');
const { Store, ts } = require('./lib/store');
const { PgStore } = require('./lib/pgstore');
const { Directory } = require('./lib/directory');
const { Sync } = require('./lib/sync');
const { Brain } = require('./lib/brain');
const { createListDiff } = require('./lib/listdiff');
const { WebSession } = require('./lib/websession');
const { SocketMode } = require('./lib/socket-mode');
const { Notifier } = require('./lib/push');
const { ArchiveDevice } = require('./lib/archive-device');
const { Forwarder } = require('./lib/forward');
const { createAuth } = require('./lib/auth');
const agent = require('./lib/agent');

const env = process.env;
const PORT = Number(env.PORT || 8080);
const DIST = path.join(__dirname, '..', 'dist');
const MUTES_EVERY_MS = 15 * 60e3;
const SWEEP_EVERY_MS = 30 * 60e3;
const log = (...a) => console.log('[slack-inbox]', ...a);

let store; let dir; let sync; let brain; let web; let socket; let notifier; let archive; let forwarder;
let customEmoji = {};

// ---- view model ----------------------------------------------------------------

const visible = (it) => it.mention || !store.isMuted(it.channel);

function section(it) {
  const k = dir.convKind(it.channel);
  if (k !== 'channel') return 'you';
  if (it.mention || it.rootUser === store.meta.me || store.data.myThreads[it.key]) return 'you';
  return 'channels';
}

function conversationKey(it, threadTs) {
  const t = threadTs || (it.kind === 'thread' ? it.threadTs : null);
  if (!t || it.channel.startsWith('D')) return `slack:stream:${it.channel}`;
  return `slack:channel:${it.channel}:${t}`;
}

function viewItem(it) {
  const me = store.meta.me;
  const ck = dir.convKind(it.channel);
  const conv = dir.convs[it.channel] || {};
  const avatarUser = ck === 'im' ? conv.user : (it.kind === 'thread' ? (it.rootUser || it.lastUser) : it.lastUser);
  return {
    key: it.key,
    channel: it.channel,
    kind: it.kind,
    convKind: ck,
    title: dir.convTitle(it.channel, me),
    isPrivate: !!conv.private,
    ext: !!conv.ext,
    avatarUser,
    participants: it.participants || [],
    rootUser: it.rootUser,
    rootBotName: it.rootBotName || null,
    rootText: it.rootText,
    lastUser: it.lastUser,
    lastBotName: it.lastBotName || null,
    lastText: it.lastText,
    lastFromMe: !!it.lastFromMe,
    lastTs: it.lastTs,
    lastIncomingTs: it.lastIncomingTs,
    newCount: it.newCount || 0,
    mention: !!it.mention,
    unread: Store.isUnread(it),
    archived: Store.isArchived(it),
    muted: store.isMuted(it.channel),
    section: section(it),
    threadTs: it.threadTs,
    openedTs: it.openedTs,
    firstUnreadTs: it.firstUnreadTs || null,
    ...(brain ? brain.decorate(it) : { urgentUntil: null, rank: null }),
  };
}

// A whole conversation by key ("C…:ch", "D…:dm") even when it has no row in
// the inbox: what ⌘K opens.
function itemFor(key) {
  const it = store.items[key];
  if (it) return it;
  const m = /^([CDG][A-Z0-9]+):(dm|ch)$/.exec(key || '');
  if (!m || !dir.convs[m[1]] || (dir.convKind(m[1]) === 'channel') !== (m[2] === 'ch')) return null;
  return { key, channel: m[1], kind: m[2] === 'ch' ? 'channel' : 'dm', lastTs: '0', lastIncomingTs: '0', openedTs: '0', archivedTs: '0', lastText: '' };
}

function plain(text) {
  return String(text || '')
    .replace(/<@(\w+)(?:\|([^>]+))?>/g, (_m, id, l) => `@${l || dir.userName(id)}`)
    .replace(/<#(\w+)(?:\|([^>]*))?>/g, (_m, id, l) => `#${l || dir.channelName(id) || 'channel'}`)
    .replace(/<!subteam\^(\w+)(?:\|([^>]+))?>/g, (_m, id, l) => l || `@${((store.meta.groups || []).find((g) => g.id === id) || { handle: 'team' }).handle}`)
    .replace(/<!(here|channel|everyone)[^>]*>/g, '@$1')
    .replace(/<([^|>]+)\|([^>]+)>/g, '$2')
    .replace(/<([^>]+)>/g, '$1')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

// The agent-facing row: everything needed to decide, in plain text.
function agentItem(it) {
  const v = viewItem(it);
  const name = (id, bot) => (id === store.meta.me ? 'Ronak' : id ? dir.userName(id) : bot || 'bot');
  return {
    key: v.key, conversation: conversationKey(it), where: v.title, kind: v.kind, convKind: v.convKind, section: v.section,
    archived: v.archived, unread: v.unread, mention: v.mention, muted: v.muted, urgentUntil: v.urgentUntil,
    root: v.rootText != null ? { from: name(v.rootUser, v.rootBotName), text: plain(v.rootText) } : null,
    last: { from: name(v.lastUser, v.lastBotName), text: plain(v.lastText), ts: v.lastTs, fromMe: v.lastFromMe },
    lastIncomingTs: v.lastIncomingTs, archivedTs: it.archivedTs ?? null, newCount: v.newCount,
    permalink: sync.permalink(it, it.kind === 'thread' ? it.threadTs : it.lastTs),
  };
}

// ---- live updates (server-sent events) -------------------------------------------

const clients = new Map(); // id -> { res, focusedAt, viewing }

function broadcast(event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data === undefined ? null : data)}\n\n`;
  for (const c of clients.values()) { try { c.res.write(msg); } catch { /* closed */ } }
}

let changeT = null;
function changed() {
  clearTimeout(changeT);
  changeT = setTimeout(() => broadcast('inbox-changed'), 60);
}

const anyFocused = () => [...clients.values()].some((c) => c.focused && Date.now() - c.focusedAt < 10 * 60e3);

function notify({ key, n, mention }) {
  if (!store.settings.notifications) return;
  const who = dir.userName(n.user) || n.botName || 'Slack';
  const where = dir.convKind(n.channel) === 'im' ? '' : ` in ${dir.convTitle(n.channel, store.meta.me)}`;
  const badge = Object.values(store.items).filter((i) => visible(i) && !Store.isArchived(i) && Store.isUnread(i) && section(i) === 'you').length;
  const payload = { key, title: `${mention ? '@ ' : ''}${who}${where}`, body: plain(n.text).slice(0, 180), badge };
  broadcast('notify', payload);
  if (!anyFocused()) notifier.send(payload).catch((e) => log('push', e.message));
}

// ---- Slack loops -------------------------------------------------------------------

async function refreshMutes() {
  if (!web.connected) return;
  try {
    const muted = await web.mutedChannels();
    store.mutate((d) => { d.mutes.slack = muted; d.mutes.slackFetchedAt = Date.now(); });
    changed();
  } catch (e) { log('mutes', e.message); broadcast('session-changed'); }
  if (!Object.keys(customEmoji).length && web.connected) {
    try { customEmoji = await web.customEmoji(); broadcast('directory-changed'); } catch { /* optional */ }
  }
}

async function refreshGroups() {
  if (!web.connected) return;
  try {
    const all = await web.groups();
    const groups = all.map(({ id, handle, name }) => ({ id, handle, name }));
    if (JSON.stringify(groups) !== JSON.stringify(store.meta.groups)) { store.mutate((d) => { d.meta.groups = groups; }); broadcast('directory-changed'); }
    await sync.setMyGroups(all.filter((g) => g.users.includes(store.meta.me)).map((g) => g.id).sort());
  } catch (e) { log('groups', e.message); }
}

async function onSlackEvent(ev) {
  if (ev.type === 'message') {
    const inner = ev.subtype === 'message_changed' ? ev.message : ev.subtype === 'message_deleted' ? ev.previous_message : ev;
    const threadTs = (inner && inner.thread_ts) || null;
    await sync.ingestEvent(ev);
    // Open readers refresh the conversation they show; no client polling.
    broadcast('conversation', { channel: ev.channel, threadTs, ts: (inner && inner.ts) || ev.ts });
    return;
  }
  if (ev.type === 'user_change' || ev.type === 'team_join') { dir.applyUser(ev.user); broadcast('directory-changed'); return; }
  if (ev.type === 'member_joined_channel' && ev.user === store.meta.me) { await dir.ensureConv(ev.channel); broadcast('directory-changed'); return; }
  if ((ev.type === 'channel_left' || ev.type === 'group_left') && ev.channel) { dir.forgetConv(ev.channel); changed(); }
}

// ---- metadata-server identity tokens (archive transport is Cloud Run IAM) ----------

const tokenCache = new Map();
async function idToken(audience) {
  const hit = tokenCache.get(audience);
  if (hit && hit.exp > Date.now() + 60e3) return hit.token;
  try {
    const res = await fetch(`http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity?audience=${encodeURIComponent(audience)}&format=full`, { headers: { 'Metadata-Flavor': 'Google' }, signal: AbortSignal.timeout(3000) });
    if (!res.ok) return null;
    const token = await res.text();
    const exp = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')).exp * 1000;
    tokenCache.set(audience, { token, exp });
    return token;
  } catch { return null; }
}

function archiveGesture(fields) {
  if (archive && fields.length) archive.gesture(fields).then(() => changed(), (e) => log('archive gesture', e.message));
}

// ---- HTTP ----------------------------------------------------------------------------

// Large answers (the list is megabytes) go out gzipped when the client takes it.
const json = (res, status, body, req) => {
  const text = JSON.stringify(body);
  const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', Vary: 'Accept-Encoding' };
  if (req && text.length > 4096 && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
    res.writeHead(status, { ...headers, 'Content-Encoding': 'gzip' });
    res.end(zlib.gzipSync(text, { level: 5 }));
    return;
  }
  res.writeHead(status, headers);
  res.end(text);
};

async function readBody(req, limit = 1 << 20) {
  if ((req.headers['content-type'] || '').split(';')[0].trim() !== 'application/json') { const e = new Error('JSON_REQUIRED'); e.status = 415; throw e; }
  const chunks = []; let size = 0;
  for await (const c of req) { size += c.length; if (size > limit) { const e = new Error('BODY_TOO_LARGE'); e.status = 413; throw e; } chunks.push(c); }
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { const e = new Error('INVALID_JSON'); e.status = 400; throw e; }
  if (!body || typeof body !== 'object' || Array.isArray(body)) { const e = new Error('JSON_OBJECT_REQUIRED'); e.status = 400; throw e; }
  return body;
}

const keyList = (keys) => {
  if (!Array.isArray(keys) || !keys.length || keys.length > 500 || keys.some((k) => typeof k !== 'string' || k.length > 64)) { const e = new Error('KEYS_REQUIRED'); e.status = 400; throw e; }
  return [...new Set(keys)];
};

function statusPayload() {
  return {
    ...sync.status,
    error: sync.status.error || store.lastError || null,
    hasToken: !!slack.getToken(),
    webConnected: web.connected,
    mutesFetchedAt: store.data.mutes.slackFetchedAt,
    me: store.meta.me,
    ranking: !!(brain && brain.status.ranking),
    smartOrder: !!(brain && brain.enabled()),
    aiError: brain && brain.status.lastError,
    push: { connected: socket ? socket.status.connected : false, lastEventAt: sync.status.lastEventAt || 0, error: socket ? socket.status.error : 'Socket Mode not configured' },
    archiveSync: archive ? { lastPassAt: archive.status.lastPassAt, peers: archive.status.peers, error: archive.status.error } : null,
    vapidKey: notifier.publicKey,
    taskOwnerUrl: env.TASK_OWNER_URL || null,
    taskForward: forwarder ? forwarder.stats : null,
  };
}

const routes = [];
const route = (method, pattern, handler) => routes.push({ method, pattern, handler });

// UI
// The list, or with ?since=<rev> only the rows that changed since then (and the
// keys that left): a new message costs one row, not megabytes.
const listDiff = createListDiff();
route('GET', /^\/api\/list$/, (req) => {
  if (brain) brain.beginDecorate();
  const since = new URL(req.url, 'http://x').searchParams.get('since');
  return { ...listDiff(Object.values(store.items).filter(visible).map(viewItem), since), status: statusPayload() };
});
route('GET', /^\/api\/directory$/, () => {
  const channels = { ...dir.publics }; // every public channel, plus the private ones I'm in
  for (const [id, c] of Object.entries(dir.convs)) if (c.name && !c.im && !c.mpim) channels[id] = c.name;
  const me = store.meta.me;
  const convs = {}; // what ⌘K can open
  for (const id of Object.keys(dir.convs)) {
    const c = dir.convs[id];
    convs[id] = { kind: dir.convKind(id), title: dir.convTitle(id, me), private: !!c.private, user: c.user || (c.members || []).find((u) => u !== me) || null };
  }
  return { users: dir.users, channels, convs, me, customEmoji, groups: store.meta.groups || [], teamId: store.meta.teamId || null, teamDomain: store.meta.teamDomain || null };
});
route('POST', /^\/api\/jump$/, async (req) => {
  const body = await readBody(req);
  let channel = typeof body.channel === 'string' ? body.channel : null;
  if (!channel) {
    if (typeof body.user !== 'string' || !/^[UW][A-Z0-9]+$/.test(body.user)) return { ok: false, error: 'bad_target' };
    const known = Object.entries(dir.convs).find(([, c]) => c.im && c.user === body.user);
    channel = known ? known[0] : (await slack.call('conversations.open', { users: body.user }, { post: true })).channel.id;
  }
  await dir.ensureConv(channel);
  const it = itemFor(`${channel}:${dir.convKind(channel) === 'channel' ? 'ch' : 'dm'}`);
  if (!it) return { ok: false, error: 'channel_not_found' };
  return { ok: true, item: store.items[it.key] ? viewItem(it) : { ...viewItem(it), unread: false, archived: false, virtual: true } };
});
route('GET', /^\/api\/settings$/, () => store.settings);
route('POST', /^\/api\/settings$/, async (req) => {
  const patch = await readBody(req);
  const allowed = ['markReadInSlack', 'notifications', 'smartOrder'];
  store.mutate((d) => { for (const k of allowed) if (typeof patch[k] === 'boolean') d.settings[k] = patch[k]; });
  changed();
  return store.settings;
});
route('POST', /^\/api\/sync$/, () => { sync.tick(); return { ok: true }; });

// Messages
route('GET', /^\/api\/items\/([^/]+)\/messages$/, async (_req, m) => {
  const it = itemFor(decodeURIComponent(m[1]));
  if (!it) return { ok: false, error: 'gone' };
  return { ok: true, messages: await sync.messagesFor(it) };
});
route('POST', /^\/api\/thread\/messages$/, async (req) => {
  const { channel, threadTs } = await readBody(req);
  return { ok: true, messages: await sync.messagesFor({ kind: 'thread', channel, threadTs }) };
});
route('POST', /^\/api\/channel\/messages$/, async (req) => {
  const { channel } = await readBody(req);
  return { ok: true, messages: await sync.messagesFor({ kind: 'dm', channel }, { limit: 200 }) };
});

// Sending as Ronak
async function post(channel, text, threadTs) {
  const r = await slack.call('chat.postMessage', { channel, text, thread_ts: threadTs || undefined }, { post: true });
  return r.ts;
}
route('POST', /^\/api\/thread\/send$/, async (req) => {
  const { channel, threadTs, text } = await readBody(req);
  if (!text || !text.trim()) return { ok: false };
  const t = await post(channel, text, threadTs);
  sync.ingest([{ channel, ts: t, user: store.meta.me, text, threadTs, isReply: true }]);
  return { ok: true, ts: t };
});
route('POST', /^\/api\/channel\/send$/, async (req) => {
  const { channel, text } = await readBody(req);
  if (!text || !text.trim()) return { ok: false };
  const t = await post(channel, text, null);
  sync.ingest([{ channel, ts: t, user: store.meta.me, text, threadTs: null, isReply: false }]);
  return { ok: true, ts: t };
});
route('POST', /^\/api\/items\/send$/, async (req) => {
  const { key, text } = await readBody(req);
  const it = itemFor(key);
  if (!it || !text || !text.trim()) return { ok: false };
  const thread = it.kind === 'thread' ? it.threadTs : null;
  const t = await post(it.channel, text, thread);
  sync.ingest([{ channel: it.channel, ts: t, user: store.meta.me, text, threadTs: thread, isReply: !!thread && t !== thread }]);
  store.mutate((d) => { const x = d.items[key]; if (x && ts(t) > ts(x.openedTs)) x.openedTs = t; });
  changed();
  return { ok: true, ts: t };
});
route('POST', /^\/api\/react$/, async (req) => {
  const { channel, ts: msgTs, name, remove } = await readBody(req);
  await slack.call(remove ? 'reactions.remove' : 'reactions.add', { channel, timestamp: msgTs, name }, { post: true });
  return { ok: true };
});

// Row state
route('POST', /^\/api\/items\/open$/, async (req) => { store.markOpened((await readBody(req)).key); changed(); return { ok: true }; });
route('POST', /^\/api\/items\/unread$/, async (req) => { store.markUnread((await readBody(req)).key); changed(); return { ok: true }; });

async function doArchive(keys, unarchive) {
  const known = keys.filter((k) => store.items[k]);
  const moved = unarchive ? store.unarchive(known) : store.archive(known);
  changed();
  await store.flushed();
  archiveGesture(moved.map((k) => ({ nativeId: k, field: 'archivedTs' })));
  if (!unarchive && store.settings.markReadInSlack) {
    const chans = new Set(known.map((k) => store.items[k] && store.items[k].channel).filter(Boolean));
    (async () => { for (const c of chans) { try { await sync.syncSlackRead(c); } catch (e) { log('mark', e.message); } } })();
  }
  return { ok: true, archived: unarchive ? [] : known, unarchived: unarchive ? known : [], missing: keys.filter((k) => !store.items[k]) };
}
route('POST', /^\/api\/items\/archive$/, async (req) => doArchive(keyList((await readBody(req)).keys), false));
route('POST', /^\/api\/items\/unarchive$/, async (req) => doArchive(keyList((await readBody(req)).keys), true));

// Links: Slack deep link (opens the app on Mac and iPhone), https permalink, Slack's canonical link.
route('POST', /^\/api\/items\/link$/, async (req) => {
  const { key, ts: msgTs, threadTs, canonical } = await readBody(req);
  const it = itemFor(key);
  if (!it) return { ok: false };
  const target = threadTs ? { kind: 'thread', channel: it.channel, threadTs } : it;
  const t = target.kind === 'thread' ? target.threadTs : target.lastTs;
  let url = sync.permalink(target, msgTs || undefined);
  if (canonical) { try { url = (await slack.call('chat.getPermalink', { channel: it.channel, message_ts: t })).permalink; } catch { /* keep built link */ } }
  return { ok: true, url, deepLink: sync.deepLink(target, msgTs), permalink: sync.permalink(target, msgTs) };
});

// Fix with agent: a link that opens a new Claude Code session with the thread in the prompt.
route('POST', /^\/api\/agent\/fix$/, async (req) => {
  const { key, threadTs } = await readBody(req);
  const it = itemFor(key);
  if (!it) return { ok: false, error: 'gone' };
  const target = threadTs ? { kind: 'thread', channel: it.channel, threadTs } : it;
  const raw = await sync.messagesFor(target, { limit: 40 });
  const me = store.meta.me;
  const messages = raw.slice(-40).map((m) => ({
    who: m.user === me ? 'Ronak (me)' : (m.user ? dir.userName(m.user) : m.botName || 'bot'),
    when: new Date(parseFloat(m.ts) * 1000).toLocaleString('en-US', { timeZone: 'America/Los_Angeles', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }),
    text: plain([m.text, ...m.attachments.map((a) => [a.title, a.text].filter(Boolean).join(' — ')), ...m.files.map((f) => `[file: ${f.name}]`)].filter(Boolean).join('\n')),
  }));
  const v = viewItem(it);
  const where = v.convKind === 'im' ? `DM with ${v.title}` : v.convKind === 'mpim' ? `group DM (${v.title})` : `${target.kind === 'thread' ? 'thread in ' : ''}${v.title}`;
  const permalink = sync.permalink(target, target.threadTs);
  const folder = env.AGENT_FOLDER || agent.DEFAULT_FOLDER;
  const claudeUrl = agent.deepLink(agent.promptFor({ where, permalink, channel: it.channel, threadTs: target.kind === 'thread' ? target.threadTs : null, messages, folder }), folder);
  return { ok: true, claudeUrl };
});

// Mute & hide, here and in Slack (needs the web session; local-only otherwise).
route('POST', /^\/api\/mute\/toggle$/, async (req) => {
  const { channel } = await readBody(req);
  if (typeof channel !== 'string' || !/^[CDG][A-Z0-9]+$/.test(channel)) return { ok: false };
  const mute = !store.isMuted(channel);
  store.mutate((d) => {
    if (mute) d.mutes.local[channel] = true;
    else { delete d.mutes.local[channel]; d.mutes.slack = d.mutes.slack.filter((c) => c !== channel); }
  });
  changed();
  if (web.connected) {
    try {
      await web.setMuted(channel, mute);
      store.mutate((d) => {
        delete d.mutes.local[channel];
        if (mute && !d.mutes.slack.includes(channel)) d.mutes.slack.push(channel);
      });
      const ck = dir.convKind(channel);
      if (mute && (ck === 'im' || ck === 'mpim')) {
        await slack.call('conversations.close', { channel }, { post: true })
          .catch(() => web.call('conversations.close', { channel }))
          .catch((e) => log('close', e.message));
      }
    } catch (e) { log('slack mute', e.message); }
    changed();
  }
  archiveGesture([{ nativeId: channel, field: 'localMute' }]);
  return { ok: true, muted: store.isMuted(channel) };
});

// Slack web session, captured by the Mac app's sign-in window.
route('GET', /^\/api\/session$/, () => ({ connected: web.connected, teamId: store.meta.teamId || null, teamDomain: store.meta.teamDomain || null }));
route('POST', /^\/api\/session$/, async (req) => {
  const { token, cookie } = await readBody(req, 8192);
  await web.adopt({ token, cookie });
  broadcast('session-changed');
  refreshMutes(); // in the background: it tells clients itself when it's done
  return { ok: true };
});
route('DELETE', /^\/api\/session$/, async () => {
  await web.signOut();
  store.mutate((d) => { d.mutes.slack = []; d.mutes.slackFetchedAt = 0; });
  changed();
  broadcast('session-changed');
  return { ok: true };
});

// Push + presence
route('GET', /^\/api\/push\/key$/, () => ({ key: notifier.publicKey }));
route('POST', /^\/api\/push\/subscribe$/, async (req) => { await notifier.subscribe(await readBody(req, 8192)); return { ok: true }; });
route('POST', /^\/api\/push\/unsubscribe$/, async (req) => { await notifier.unsubscribe((await readBody(req, 8192)).endpoint); return { ok: true }; });
route('POST', /^\/api\/presence$/, async (req) => {
  const { id, focused } = await readBody(req, 1024);
  const c = clients.get(id);
  if (c) { c.focused = !!focused; c.focusedAt = Date.now(); }
  if (focused) refreshMutesSoon();
  return { ok: true };
});

// Agents: read and archive rows (README, "Data and API").
route('GET', /^\/api\/items$/, (req) => {
  const q = new URL(req.url, 'http://x').searchParams;
  const state = q.get('state') || 'inbox';
  const sec = q.get('section');
  const limit = Math.min(Number(q.get('limit')) || 500, 2000);
  if (brain) brain.beginDecorate();
  let rows = Object.values(store.items).filter(visible);
  if (state === 'inbox') rows = rows.filter((i) => !Store.isArchived(i));
  else if (state === 'archived') rows = rows.filter((i) => Store.isArchived(i));
  if (sec) rows = rows.filter((i) => section(i) === sec);
  rows.sort((a, b) => ts(b.lastIncomingTs || b.lastTs) - ts(a.lastIncomingTs || a.lastTs));
  return { count: rows.length, items: rows.slice(0, limit).map(agentItem) };
});
route('GET', /^\/api\/items\/([^/]+)$/, (_req, m) => {
  const it = store.items[decodeURIComponent(m[1])];
  return it ? { ok: true, item: agentItem(it) } : { ok: false, error: 'not_found' };
});

// One-time import of the Mac app's inbox-store.json + directory.json.
route('POST', /^\/api\/admin\/import$/, async (req) => {
  const { store: incoming, directory, force } = await readBody(req, 32 << 20);
  if (!incoming || typeof incoming.items !== 'object') return { ok: false, error: 'store required' };
  if (Object.keys(store.items).length && !force) return { ok: false, error: 'inbox not empty' };
  const next = Store.normalize(incoming);
  store.mutate((d) => { for (const k of Object.keys(d)) delete d[k]; Object.assign(d, next); });
  await store.flushed();
  if (directory && directory.users) {
    Object.assign(dir, { users: directory.users, convs: directory.convs || {}, fetchedAt: directory.fetchedAt || 0 });
    dir.member = new Set(Object.keys(dir.convs));
    dir._save();
  }
  changed();
  broadcast('directory-changed');
  startSlack();
  const items = Object.values(store.items);
  return { ok: true, items: items.length, archived: items.filter((i) => Store.isArchived(i)).length, myThreads: Object.keys(store.data.myThreads).length };
});

// Private Slack images through the web session.
async function fileProxy(req, res) {
  const url = new URL(req.url, 'http://x').searchParams.get('url') || '';
  if (!/^https:\/\/([a-z0-9-]+\.)*slack(-edge)?\.com\//.test(url)) return json(res, 400, { error: 'bad url' });
  try {
    const r = await web.fetchFile(url);
    res.writeHead(r.status, { 'Content-Type': r.headers.get('content-type') || 'application/octet-stream', 'Cache-Control': 'private, max-age=86400' });
    res.end(Buffer.from(await r.arrayBuffer()));
  } catch { json(res, 502, { error: 'fetch failed' }); }
}

function events(req, res) {
  const id = crypto.randomUUID();
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write(`event: hello\ndata: ${JSON.stringify({ id })}\n\n`);
  clients.set(id, { res, focused: false, focusedAt: 0 });
  const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* closed */ } }, 25e3);
  req.on('close', () => { clearInterval(ping); clients.delete(id); });
  refreshMutesSoon();
}

let mutesSoonAt = 0;
function refreshMutesSoon() {
  if (Date.now() - mutesSoonAt < 60e3) return;
  mutesSoonAt = Date.now();
  refreshMutes();
}

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2' };
function serveStatic(req, res) {
  let u;
  try { u = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { u = '/'; }
  let file = path.normalize(path.join(DIST, u));
  const missing = !file.startsWith(DIST) || !fs.existsSync(file) || fs.statSync(file).isDirectory();
  // A file from another version: never answer it with the page.
  if (missing && u.startsWith('/assets/')) return json(res, 404, { error: 'not found' });
  if (missing) file = path.join(DIST, 'index.html');
  const ext = path.extname(file);
  const immutable = file.includes(`${path.sep}assets${path.sep}`);
  res.writeHead(200, {
    'Content-Type': TYPES[ext] || 'application/octet-stream',
    'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...(ext === '.html' ? { 'X-Frame-Options': 'DENY' } : {}),
  });
  fs.createReadStream(file).pipe(res);
}

function createServer(authenticate) {
  return http.createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://x').pathname;
    if (pathname === '/api/health') return json(res, 200, { ok: true, ready: !!store });
    try {
      const who = await authenticate(req);
      if (!who.ok) return json(res, who.status, { error: who.error });
      if (!store) return json(res, 503, { error: 'starting' });
      if (pathname === '/api/events' && req.method === 'GET') return events(req, res);
      if (pathname === '/api/file' && req.method === 'GET') return fileProxy(req, res);
      if (pathname.startsWith('/api/')) {
        for (const r of routes) {
          if (r.method !== req.method) continue;
          const m = r.pattern.exec(pathname);
          if (m) return json(res, 200, await r.handler(req, m, who), req);
        }
        return json(res, 404, { error: 'not found' });
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'method' });
      return serveStatic(req, res);
    } catch (e) {
      const status = e.status || (e.slack ? 502 : 500);
      if (!res.headersSent) json(res, status, { ok: false, error: e.slack || e.message });
      if (status >= 500) log('request', pathname, e.message);
    }
  });
}

// ---- start-up ----------------------------------------------------------------------------

let slackStarted = false;
function startSlack() {
  if (slackStarted) return;
  // An empty database waits for the one-time import instead of re-seeding from Slack.
  if (!store.meta.seededAt && env.SEED_ON_EMPTY !== '1') { sync.status.phase = 'waiting for import'; return; }
  slackStarted = true;
  (async () => {
    try { await sync.init(); broadcast('directory-changed'); } catch (e) { sync.status.error = e.message; changed(); }
    await refreshMutes();
    refreshGroups();
    await sync.tick(); // catch up since the last message we saw (seeds only with SEED_ON_EMPTY=1)
    if (env.SLACK_APP_TOKEN) {
      socket = new SocketMode({ appToken: env.SLACK_APP_TOKEN.trim(), onEvent: onSlackEvent, onConnect: () => sync.tick(), log });
      socket.start();
    } else {
      log('SLACK_APP_TOKEN missing: falling back to search polling every 30 s');
      setInterval(() => sync.tick(), 30e3);
    }
    setInterval(() => sync.tick(), SWEEP_EVERY_MS); // @mentions in channels I'm not in never arrive over the socket
    setInterval(refreshMutes, MUTES_EVERY_MS);
    setInterval(refreshGroups, 3600e3);
    setInterval(() => dir.refresh().then(() => broadcast('directory-changed')).catch(() => {}), 24 * 3600e3);
    brain.start();
    store.prune();
    setInterval(() => store.prune(), 24 * 3600e3);
    if (archive) archive.start();
  })();
}

async function main() {
  const origins = (env.INBOX_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const authenticate = createAuth({
    audience: env.IAP_AUDIENCE,
    allowedEmails: (env.INBOX_ALLOWED_EMAILS || 'ronak@trajectory.ai').split(','),
    origins,
    devBypass: env.INBOX_DEV_NO_AUTH === '1',
  });
  if (!env.IAP_AUDIENCE && env.INBOX_DEV_NO_AUTH !== '1') throw new Error('IAP_AUDIENCE required');
  // Listen first so Cloud Run's startup probe passes while state loads.
  createServer(authenticate).listen(PORT, () => log(`listening on ${PORT}`));

  const pool = new Pool({ connectionString: env.DATABASE_URL, max: 8 });
  // `store` is published last: requests answer 503 until everything exists.
  const loaded = await PgStore.load(pool, log);
  dir = new Directory(await loaded.getKv('directory'), (snap) => loaded.setKv('directory', snap));
  let addT = null;
  dir.onAdd = () => { clearTimeout(addT); addT = setTimeout(() => broadcast('directory-changed'), 300); };
  web = new WebSession({ load: () => loaded.getKv('websession'), save: (v) => loaded.setKv('websession', v) });
  await web.init();
  notifier = new Notifier({ pool, vapid: env.VAPID_KEYS ? JSON.parse(env.VAPID_KEYS) : null, log });
  if (env.TASKS_FORWARD_URL && env.TASKS_FORWARD_TOKEN) {
    forwarder = new Forwarder({
      url: env.TASKS_FORWARD_URL, token: env.TASKS_FORWARD_TOKEN, idToken, log,
      meta: () => loaded.meta,
      names: { user: (id) => dir.userName(id), channel: (id) => dir.convTitle(id, loaded.meta.me) },
    });
  }
  sync = new Sync({ store: loaded, dir, onChange: changed, onNotify: notify, onMessage: forwarder ? (n) => forwarder.push(n) : null, log });
  brain = new Brain({ store: loaded, dir, sync, view: viewItem, visible, onChange: changed, log });
  if (env.ARCHIVE_ORIGIN && env.ARCHIVE_DEVICE_ID && env.ARCHIVE_DEVICE_KEY) {
    archive = new ArchiveDevice({
      store: loaded, pool, origin: env.ARCHIVE_ORIGIN, deviceId: env.ARCHIVE_DEVICE_ID, privateKeyPem: env.ARCHIVE_DEVICE_KEY,
      idToken, log, onApplied: () => changed(),
    });
  }
  store = loaded;
  startSlack();
}

main().catch((e) => { console.error(e); process.exit(1); });
