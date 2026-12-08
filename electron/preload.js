'use strict';

// The native bits the web app uses when it runs inside the Mac app
// (src/lib/api.js reads window.shell). The main process also checks that
// each call comes from the inbox page itself.

const { contextBridge, ipcRenderer } = require('electron');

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
