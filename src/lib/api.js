// window.api for the web app: the same calls the Electron IPC bridge used to
// offer, now over the server's JSON API, with live updates over server-sent
// events. Inside the Mac shell, `window.shell` (electron/preload.js) adds the
// native bits: dock badge, notifications, menu shortcuts, Slack sign-in, and
// opening slack:// links.

const shell = typeof window !== 'undefined' ? window.shell || null : null;
import { deepLink } from './slacklink';

const listeners = new Map(); // channel -> Set(cb)
let clientId = null;
let team = null; // Slack workspace id, for slack:// links

function emit(channel, ...args) {
  for (const cb of listeners.get(channel) || []) { try { cb(...args); } catch (e) { console.error(e); } }
}

// IAP's session expires, and only a page load can sign in again. `signin`
// makes the service worker go to the server instead of its saved copy.
let reloadedAt = Number(sessionStorage.getItem('reloadedAt') || 0);
function reauth() {
  if (!navigator.onLine || Date.now() - reloadedAt < 60e3) return;
  reloadedAt = Date.now();
  sessionStorage.setItem('reloadedAt', String(reloadedAt));
  window.location.replace('/?signin=1');
}

// Requests that change something and haven't finished.
let writing = 0;
export const busy = () => writing > 0;

async function call(method, path, body) {
  let res;
  const write = method !== 'GET' && path !== '/api/presence';
  if (write) writing += 1;
  try {
    res = await fetch(path, {
      method,
      credentials: 'same-origin',
      // So a redirect to Google sign-in can be told apart from a dropped connection.
      redirect: 'manual',
      signal: method === 'GET' ? AbortSignal.timeout(30e3) : undefined,
      headers: body !== undefined || method !== 'GET' ? { 'content-type': 'application/json', 'x-inbox': '1' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch { throw new Error('can’t reach the server'); } finally { if (write) writing -= 1; }
  if (res.status === 401 || res.type === 'opaqueredirect') { reauth(); throw new Error('signed out'); }
  const ct = res.headers.get('content-type') || '';
  // Cloud Run answers 429 or 5xx in plain text when it has no instance ready:
  // retry later, keep the page. Other non-JSON answers mean IAP wants a sign-in.
  if (!ct.includes('application/json')) { if (res.status < 429) reauth(); throw new Error(`server unavailable (${res.status})`); }
  const data = await res.json();
  if (!res.ok) return { ok: false, error: data.error || `HTTP ${res.status}` };
  return data;
}

const get = (p) => call('GET', p);
const post = (p, b = {}) => call('POST', p, b);

function openUrl(url) {
  if (!url) return;
  if (shell) { shell.openExternal(url); return; }
  if (/^https?:/i.test(url)) { window.open(url, '_blank', 'noopener'); return; }
  // slack://, claude:// — hand to the OS without leaving the page.
  const a = document.createElement('a');
  a.href = url;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

// ---- live updates -------------------------------------------------------------

let es = null;
let connectedOnce = false;
function connect() {
  if (es) es.close();
  es = new EventSource('/api/events');
  es.addEventListener('hello', (e) => {
    clientId = JSON.parse(e.data).id;
    sendPresence();
    if (connectedOnce) { emit('inbox-changed'); emit('conversation', { channel: '*' }); }
    connectedOnce = true;
    emit('connected');
  });
  for (const ch of ['inbox-changed', 'directory-changed', 'session-changed', 'conversation']) {
    es.addEventListener(ch, (e) => emit(ch, JSON.parse(e.data)));
  }
  es.addEventListener('notify', (e) => {
    // Browsers get Web Push from the server while no window is focused; the
    // Mac shell (no Push API) shows its own notification.
    if (shell) shell.notify(JSON.parse(e.data));
  });
  es.onerror = () => {
    // EventSource retries by itself; if IAP signed us out it never recovers.
    if (es.readyState === EventSource.CLOSED) reconnect();
  };
}
function reconnect() {
  setTimeout(() => get('/api/settings').then(connect, reconnect), 5000);
}

const focused = () => document.visibilityState === 'visible' && document.hasFocus();
function sendPresence() {
  if (!clientId) return;
  post('/api/presence', { id: clientId, focused: focused() }).catch(() => {});
}

if (typeof window !== 'undefined') {
  connect();
  window.addEventListener('focus', sendPresence);
  window.addEventListener('blur', sendPresence);
  document.addEventListener('visibilitychange', () => {
    sendPresence();
    // A phone suspends the event stream in the background: catch up on return.
    if (document.visibilityState === 'visible') { emit('inbox-changed'); emit('conversation', { channel: '*' }); }
  });
  setInterval(sendPresence, 5 * 60e3);
  if (shell) {
    for (const ch of ['cmd', 'select', 'focus']) shell.on(ch, (...a) => emit(ch, ...a));
  }
  // A notification click (service worker) asks to select a row.
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', (e) => {
      if (e.data && e.data.type === 'select') emit('select', e.data.key);
    });
  }
  const sel = new URLSearchParams(window.location.search).get('select');
  if (sel) setTimeout(() => emit('select', sel), 500);
}

// ---- device notifications (Web Push) -----------------------------------------------

function b64ToBytes(s) {
  const pad = '='.repeat((4 - (s.length % 4)) % 4);
  const raw = atob((s + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

export const push = {
  supported: () => !shell && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window,
  async state() {
    if (!push.supported()) return 'unsupported';
    if (Notification.permission === 'denied') return 'denied';
    const reg = await navigator.serviceWorker.getRegistration();
    const sub = reg && await reg.pushManager.getSubscription();
    return sub ? 'on' : 'off';
  },
  async enable() {
    const { key } = await get('/api/push/key');
    if (!key) throw new Error('Push is not configured on the server');
    if (await Notification.requestPermission() !== 'granted') throw new Error('Notifications are blocked');
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(key) });
    await post('/api/push/subscribe', sub.toJSON());
  },
  async disable() {
    const reg = await navigator.serviceWorker.getRegistration();
    const sub = reg && await reg.pushManager.getSubscription();
    if (!sub) return;
    await post('/api/push/unsubscribe', { endpoint: sub.endpoint });
    await sub.unsubscribe();
  },
};

export function setBadge(n) {
  document.title = n ? `(${n}) Slack Inbox` : 'Slack Inbox';
  if (shell) { shell.setBadge(n); return; }
  try {
    if (n && navigator.setAppBadge) navigator.setAppBadge(n);
    else if (navigator.clearAppBadge) navigator.clearAppBadge();
  } catch { /* unsupported */ }
}

export const isShell = !!shell;

// ---- the API the components call ---------------------------------------------------------

const api = {
  list: (since) => get(since ? `/api/list?since=${encodeURIComponent(since)}` : '/api/list'),
  directory: () => get('/api/directory').then((d) => { if (d && d.teamId) team = d.teamId; return d; }),
  messages: (key) => get(`/api/items/${encodeURIComponent(key)}/messages`),
  threadMessages: (a) => post('/api/thread/messages', a),
  threadSend: (a) => post('/api/thread/send', a),
  channelMessages: (a) => post('/api/channel/messages', a),
  channelSend: (a) => post('/api/channel/send', a),
  jump: (a) => post('/api/jump', a),
  open: (key) => post('/api/items/open', { key }),
  markUnread: (key) => post('/api/items/unread', { key }),
  archive: (keys) => post('/api/items/archive', { keys }),
  unarchive: (keys) => post('/api/items/unarchive', { keys }),
  send: (a) => post('/api/items/send', a),
  react: (a) => post('/api/react', a),
  // Opens at once from the row the app already has; only asks the server when
  // the workspace isn't known yet.
  useTeam: (t) => { if (t) team = t; },
  async openInSlack({ item, ts }) {
    if (team && item) { openUrl(deepLink(team, item, ts)); return true; }
    const r = await post('/api/items/link', { key: item.key, ts });
    if (r.ok) openUrl(r.deepLink);
    return r.ok;
  },
  async copyLink({ key, threadTs }) {
    const r = await post('/api/items/link', { key, threadTs, canonical: true });
    if (!r.ok) return r;
    try { await navigator.clipboard.writeText(r.url); return { ok: true }; } catch { return { ok: false }; }
  },
  // ⌘⇧C: a prefilled task in the task system (its agent picks it up);
  // ⌥⌘⇧C in the Mac shell: a Claude Code session, as before.
  async fixWithAgent({ key, threadTs, claude = false }) {
    // Open the window first, inside the click, so it is not blocked as a popup.
    const win = !shell && !claude ? window.open('about:blank', '_blank') : null;
    const r = await post('/api/agent/fix', { key, threadTs });
    if (!r.ok) { if (win) win.close(); return r; }
    const url = claude ? r.claudeUrl : r.taskUrl;
    if (!url) { if (win) win.close(); return { ok: false, error: 'TASK_OWNER_URL is not set' }; }
    if (win) win.location.href = url; else openUrl(url);
    return { ok: true, target: claude ? 'claude' : 'task' };
  },
  async toggleMute(channel) { return (await post('/api/mute/toggle', { channel })).muted; },
  async signIn() {
    if (!shell) return { ok: false, error: 'Sign in to Slack from the Mac app once; the session is kept on the server.' };
    const team = await get('/api/session');
    let creds = await shell.slackSignIn(team);
    if (!creds) return { ok: false, error: 'cancelled' };
    let r = await post('/api/session', creds);
    if (!r.ok) {
      // A session left over from the old desktop app may have expired: sign in fresh.
      await shell.slackForget();
      creds = await shell.slackSignIn(team);
      if (!creds) return { ok: false, error: 'cancelled' };
      r = await post('/api/session', creds);
    }
    return r;
  },
  signOut: () => call('DELETE', '/api/session'),
  getSettings: () => get('/api/settings'),
  setSettings: (patch) => post('/api/settings', patch),
  syncNow: () => post('/api/sync'),
  openExternal: (url) => { if (/^https?:\/\//i.test(url)) openUrl(url); return true; },
  on(channel, cb) {
    if (!listeners.has(channel)) listeners.set(channel, new Set());
    listeners.get(channel).add(cb);
    return () => listeners.get(channel).delete(cb);
  },
};

export default api;
