'use strict';

// Slack Inbox for Mac: a thin native window around the web app, which runs on
// Cloud Run behind IAP (server/index.js). Everything the inbox knows lives on
// the server; this shell only adds what a browser tab can't do well:
//   • the translucent window and menu-bar shortcuts (⌘⇧E, ⌘⇧A, ⌘⇧C, …),
//   • the dock badge and native notifications (Electron has no Web Push),
//   • opening slack:// and claude:// links,
//   • the one-time Slack web sign-in whose session the server keeps.

const path = require('path');
const fs = require('fs');
const os = require('os');
const { app, BrowserWindow, Menu, Notification, ipcMain, shell, nativeTheme } = require('electron');
const { SlackSignIn } = require('./lib/slack-signin');

const DEFAULT_URL = 'https://slack-inbox-816940909309.us-west1.run.app';
function inboxUrl() {
  if (process.env.INBOX_URL) return process.env.INBOX_URL;
  try { return fs.readFileSync(path.join(os.homedir(), '.config', 'slack-inbox', 'url'), 'utf8').trim(); } catch { return DEFAULT_URL; }
}
const URL_ = new URL(inboxUrl());
const ORIGIN = URL_.origin;
// Google's sign-in refuses browsers that announce themselves as Electron.
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
// IAP's sign-in happens in this window: Google accounts pages may load here too.
// Google sign-in plus IAP's OAuth callback (iap.googleapis.com).
const signInHost = (h) => h === 'iap.googleapis.com' || h === 'accounts.youtube.com' || h === 'google.com' || h.endsWith('.google.com');

let win = null;
let slackSignIn = null;

app.userAgentFallback = UA;

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 760,
    minHeight: 520,
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 18, y: 18 },
    vibrancy: 'sidebar',
    visualEffectState: 'followWindow',
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      partition: 'persist:inbox',
    },
  });
  const wc = win.webContents;
  wc.setWindowOpenHandler(({ url }) => { openExternal(url); return { action: 'deny' }; });
  wc.on('will-navigate', (e, url) => {
    let u;
    try { u = new URL(url); } catch { e.preventDefault(); return; }
    if (u.origin === ORIGIN || (u.protocol === 'https:' && signInHost(u.hostname))) return;
    e.preventDefault();
    openExternal(url);
  });
  // A sign-in hop that errors (e.g. Google's "400. That's an error" after an
  // interrupted IAP login) would otherwise strand the window: start over from
  // the inbox, which restarts sign-in cleanly. At most 3 tries a minute.
  let recoveries = [];
  const retryInbox = (ms) => setTimeout(() => { if (win && !win.isDestroyed()) win.loadURL(URL_.href); }, ms);
  wc.on('did-navigate', (_e, url, code) => {
    let u;
    try { u = new URL(url); } catch { return; }
    // The server itself can answer with a bare error page too (Cloud Run's "Rate
    // exceeded." when it has no instance ready). Nothing on that page retries.
    if (code >= 400 && u.origin === ORIGIN) { retryInbox(5000); return; }
    if (!(code >= 400 && signInHost(u.hostname))) return;
    recoveries = recoveries.filter((t) => Date.now() - t < 60_000);
    if (recoveries.length >= 3) return;
    recoveries.push(Date.now());
    retryInbox(1500);
  });
  wc.on('did-fail-load', (_e, code, _desc, _url, isMain) => {
    if (isMain && code !== -3) retryInbox(5000);
  });
  win.on('focus', () => send('focus'));
  win.on('closed', () => { win = null; });
  // Debug aid: SI_CAPTURE=/path/prefix writes a window screenshot every few seconds.
  if (process.env.SI_CAPTURE) {
    let n = 0;
    setInterval(async () => {
      try { fs.writeFileSync(`${process.env.SI_CAPTURE}-${n++ % 3}.png`, (await win.webContents.capturePage()).toPNG()); } catch { /* window gone */ }
    }, 3000);
  }
  win.loadURL(URL_.href);
}

function send(channel, ...args) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, ...args);
}

function openExternal(url) {
  if (typeof url === 'string' && /^(https?|slack|claude):/i.test(url)) shell.openExternal(url);
}

// Only the inbox page itself may use the bridge (not Google's sign-in pages).
function fromInbox(event) {
  const f = event.senderFrame;
  return !!(win && !win.isDestroyed() && event.sender === win.webContents && f && f === win.webContents.mainFrame && f.origin === ORIGIN);
}

function buildMenu() {
  const to = (ch, ...a) => () => send(ch, ...a);
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { role: 'appMenu' },
    { role: 'editMenu' },
    {
      label: 'Thread',
      submenu: [
        { label: 'Archive', accelerator: 'CmdOrCtrl+Shift+E', click: to('cmd', 'archive') },
        { label: 'Mark Unread', accelerator: 'CmdOrCtrl+Shift+U', click: to('cmd', 'unread') },
        { label: 'Open Thread in Slack', accelerator: 'CmdOrCtrl+Shift+A', click: to('cmd', 'open-slack') },
        { label: 'Fix with Agent', accelerator: 'CmdOrCtrl+Shift+C', click: to('cmd', 'agent') },
        { label: 'Fix in Claude Code', accelerator: 'CmdOrCtrl+Alt+Shift+C', click: to('cmd', 'agent-claude') },
        { label: 'Copy Link to Thread', accelerator: 'CmdOrCtrl+Shift+L', click: to('cmd', 'copy-link') },
        { label: 'Mute Channel', accelerator: 'CmdOrCtrl+Shift+M', click: to('cmd', 'mute') },
        { type: 'separator' },
        { label: 'Next', accelerator: 'CmdOrCtrl+Down', click: to('cmd', 'next') },
        { label: 'Previous', accelerator: 'CmdOrCtrl+Up', click: to('cmd', 'prev') },
        { type: 'separator' },
        { label: 'Refresh Now', accelerator: 'CmdOrCtrl+R', click: to('cmd', 'refresh') },
      ],
    },
    {
      label: 'View',
      submenu: [
        { label: 'Inbox', accelerator: 'CmdOrCtrl+1', click: to('cmd', 'view-inbox') },
        { label: 'Archived', accelerator: 'CmdOrCtrl+2', click: to('cmd', 'view-archived') },
        { type: 'separator' },
        { label: 'Reload Page', accelerator: 'CmdOrCtrl+Shift+R', click: () => win && win.reload() },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    { role: 'windowMenu' },
  ]));
}

ipcMain.on('shell:badge', (event, n) => {
  if (!fromInbox(event) || !app.dock) return;
  const count = Number.isInteger(n) && n > 0 ? n : 0;
  app.dock.setBadge(count ? String(count) : '');
});

ipcMain.on('shell:notify', (event, p) => {
  if (!fromInbox(event) || !p || (win && win.isFocused()) || !Notification.isSupported()) return;
  const note = new Notification({ title: String(p.title || 'Slack Inbox').slice(0, 200), body: String(p.body || '').slice(0, 300), silent: false });
  note.on('click', () => { if (win) { win.show(); win.focus(); send('select', p.key); } });
  note.show();
});

ipcMain.handle('shell:open', (event, url) => { if (fromInbox(event)) openExternal(url); return true; });

ipcMain.handle('shell:slack-sign-in', async (event, team) => {
  if (!fromInbox(event)) return null;
  const t = team && typeof team === 'object' ? team : {};
  return slackSignIn.capture({ teamId: typeof t.teamId === 'string' ? t.teamId : null, domain: typeof t.teamDomain === 'string' ? t.teamDomain : null });
});

ipcMain.handle('shell:slack-forget', async (event) => { if (fromInbox(event)) await slackSignIn.forget(); return true; });

app.whenReady().then(() => {
  slackSignIn = new SlackSignIn(app.getPath('userData'));
  try {
    const icon = path.join(__dirname, '..', 'build', 'icon-1024.png');
    if (app.dock && fs.existsSync(icon)) app.dock.setIcon(icon);
  } catch { /* ignore */ }
  buildMenu();
  createWindow();
  nativeTheme.on('updated', () => send('theme-changed'));
});

app.on('activate', () => { if (!win) createWindow(); else win.show(); });
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
