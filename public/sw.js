// Service worker: shows Web Push notifications and keeps the app's badge in
// step while no window is open. No offline caching: the inbox is live data.

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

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
