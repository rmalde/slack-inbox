// Service worker: keeps a copy of the app's files on the device so it opens
// without waiting for the server, shows Web Push notifications, and keeps the
// app's badge in step while no window is open. The inbox's data is saved by
// the page (src/lib/local.js), not here.

const APP = 'inbox-app-v1';

self.addEventListener('install', (e) => {
  self.skipWaiting();
  e.waitUntil(refreshApp().catch(() => {}));
});
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

// Saves the current version. The page is stored last, after all of its files,
// so a half-finished download is never opened. Resolves to true when it's new.
let refreshing = null;
function refreshApp() {
  if (!refreshing) refreshing = doRefresh().finally(() => { refreshing = null; });
  return refreshing;
}
async function doRefresh() {
  const res = await fetch('/', { redirect: 'manual', cache: 'no-cache', credentials: 'same-origin' });
  if (!res.ok || res.type !== 'basic') return false; // signed out, or the server is away
  const html = await res.text();
  if (!html.includes('id="root"')) return false;
  const cache = await caches.open(APP);
  const old = await cache.match('/');
  if (old && await old.text() === html) return false;
  const files = [...new Set([...html.matchAll(/(?:src|href)="(\/[^"/][^"]*)"/g)].map((m) => m[1]))];
  await Promise.all(files.map(async (f) => {
    if (f.startsWith('/assets/') && await cache.match(f)) return;
    const r = await fetch(f, { redirect: 'manual', credentials: 'same-origin' });
    if (!r.ok || (r.headers.get('content-type') || '').includes('text/html')) throw new Error(`missing ${f}`);
    await cache.put(f, r);
  }));
  await cache.put('/', new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'X-Frame-Options': 'DENY' } }));
  for (const k of await cache.keys()) {
    const p = new URL(k.url).pathname;
    if (p !== '/' && !files.includes(p)) await cache.delete(k);
  }
  return !!old;
}
async function checkForUpdate() {
  if (!await refreshApp().catch(() => false)) return;
  for (const c of await self.clients.matchAll({ type: 'window' })) c.postMessage({ type: 'updated' });
}

const saved = async (path) => (await caches.open(APP)).match(path);

self.addEventListener('message', (e) => { if (e.data && e.data.type === 'check') e.waitUntil(checkForUpdate()); });

self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== self.location.origin) return;
  if (e.request.mode === 'navigate') {
    if (u.pathname !== '/') return;
    const params = [...u.searchParams.keys()];
    if (params.every((k) => k === 'select')) {
      e.respondWith(saved('/').then((r) => r || fetch(e.request)));
      e.waitUntil(checkForUpdate());
    } else if (params.includes('signin')) {
      // Must reach the server: its redirect is what starts Google sign-in.
      e.respondWith(fetch(e.request)
        .then(async (r) => (r.status >= 429 && await saved('/')) || r)
        .catch(async (err) => { const r = await saved('/'); if (r) return r; throw err; }));
    }
    return;
  }
  if (u.pathname.startsWith('/assets/')) e.respondWith(saved(u.pathname).then((r) => r || fetch(e.request)));
});

self.addEventListener('push', (e) => {
  let p = {};
  try { p = e.data ? e.data.json() : {}; } catch { p = { title: 'Slack Inbox', body: e.data && e.data.text() }; }
  e.waitUntil((async () => {
    if (typeof p.badge === 'number' && self.navigator.setAppBadge) {
      try { await (p.badge ? self.navigator.setAppBadge(p.badge) : self.navigator.clearAppBadge()); } catch { /* unsupported */ }
    }
    await self.registration.showNotification(p.title || 'Slack Inbox', {
      body: p.body || '',
      tag: p.key || undefined,
      renotify: !!p.key,
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      data: { key: p.key || null },
    });
  })());
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const key = e.notification.data && e.notification.data.key;
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const win = wins[0];
    if (win) {
      await win.focus();
      if (key) win.postMessage({ type: 'select', key });
      return;
    }
    await self.clients.openWindow(key ? `/?select=${encodeURIComponent(key)}` : '/');
  })());
});
