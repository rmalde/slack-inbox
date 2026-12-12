'use strict';

// The native bits the web app uses when it runs inside the Mac app
// (src/lib/api.js reads window.shell). The main process also checks that
// each call comes from the inbox page itself.

const { contextBridge, ipcRenderer, webFrame } = require('electron');

// Electron can't use macOS passkeys (Touch ID / iCloud Keychain): Google's
// "Use your passkey" step spins forever. On Google's sign-in pages, report no
// WebAuthn support so Google offers the phone prompt / code instead.
if (/(^|\.)google\.com$/.test(location.hostname)) {
  webFrame.executeJavaScript(`(() => {
    try { Object.defineProperty(window, 'PublicKeyCredential', { value: undefined, configurable: true }); } catch (e) {}
    try {
      const c = navigator.credentials, get = c && c.get && c.get.bind(c), create = c && c.create && c.create.bind(c);
      const no = () => Promise.reject(new DOMException('Passkeys are not available in this app', 'NotAllowedError'));
      if (get) c.get = (o) => (o && o.publicKey ? no() : get(o));
      if (create) c.create = (o) => (o && o.publicKey ? no() : create(o));
    } catch (e) {}
  })()`);
}

contextBridge.exposeInMainWorld('shell', {
  setBadge: (n) => ipcRenderer.send('shell:badge', n),
  notify: (payload) => ipcRenderer.send('shell:notify', payload),
  openExternal: (url) => ipcRenderer.invoke('shell:open', url),
  slackSignIn: (team) => ipcRenderer.invoke('shell:slack-sign-in', team),
  slackForget: () => ipcRenderer.invoke('shell:slack-forget'),
  on: (channel, cb) => {
    if (!['cmd', 'select', 'focus'].includes(channel)) return () => {};
    const h = (_e, ...args) => cb(...args);
    ipcRenderer.on(channel, h);
    return () => ipcRenderer.removeListener(channel, h);
  },
});
