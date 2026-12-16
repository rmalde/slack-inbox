// Moves an open window to a newly deployed version. The service worker saves
// the new files; the page reloads into them while you're not looking, and
// comes back to the same conversation (drafts are kept, see Reader.jsx).

import { busy } from './api';

const AWAY = 30e3;
let ready = false;
let awaySince = document.hasFocus() ? 0 : Date.now();
let place = () => null;

export function rememberPlace(fn) { place = fn; }

// Where the reload left off, read once at startup.
export function resumePlace() {
  try {
    const v = JSON.parse(sessionStorage.getItem('resume') || 'null');
    sessionStorage.removeItem('resume');
    return v || {};
  } catch { return {}; }
}

function apply() {
  if (!ready || busy() || document.hasFocus() || Date.now() - awaySince < AWAY) return;
  ready = false;
  try { sessionStorage.setItem('resume', JSON.stringify(place())); } catch { /* ignore */ }
  window.location.replace('/');
}

export function startUpdates() {
  if (!('serviceWorker' in navigator)) return;
  const sw = navigator.serviceWorker;
  sw.register('/sw.js').catch((e) => console.warn('service worker', e));
  sw.addEventListener('message', (e) => { if (e.data && e.data.type === 'updated') { ready = true; apply(); } });
  window.addEventListener('focus', () => { awaySince = 0; });
  window.addEventListener('blur', () => { awaySince = Date.now(); });
  setInterval(apply, 10e3);
  // A deploy drops the live connection, so every reconnect is a good time to look.
  window.api.on('connected', () => { if (sw.controller) sw.controller.postMessage({ type: 'check' }); });
}
