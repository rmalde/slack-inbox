'use strict';

// Slack's web-client session (xoxc token + `d` cookie). The public user token
// can't read mute settings (users.prefs.get needs the legacy `read` scope) or
// private files (no files:read), but the web session can. Everything else uses
// the xoxp token.
//
// The session is captured by signing in to Slack in the Mac app's window
// (electron/websession.js) and uploaded to the server, which keeps it in the
// database (kv "websession"). It lasts about a year.

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const COOKIE = /^d=[A-Za-z0-9%._+/=-]+(; d-s=[0-9]+)?$/;

class WebSession {
  constructor({ load, save }) {
    this.load = load;
    this.save = save;
    this.token = null;
    this.cookie = null;
  }

  async init() {
    const s = await this.load();
    if (s && s.token && s.cookie) { this.token = s.token; this.cookie = s.cookie; }
  }

  get connected() { return !!(this.token && this.cookie); }

  static valid({ token, cookie } = {}) {
    return typeof token === 'string' && /^xoxc-[A-Za-z0-9-]{20,300}$/.test(token)
      && typeof cookie === 'string' && cookie.length < 2000 && COOKIE.test(cookie);
  }

  // Checks the session against Slack before keeping it.
  async adopt({ token, cookie }) {
    if (!WebSession.valid({ token, cookie })) throw new Error('invalid web session');
    const prev = { token: this.token, cookie: this.cookie };
    Object.assign(this, { token, cookie });
    try { await this.call('auth.test'); } catch (e) { Object.assign(this, prev); throw e; }
    await this.save({ token, cookie, savedAt: Date.now() });
  }

  async signOut() {
    this.token = null;
    this.cookie = null;
    await this.save(null);
  }

  async call(method, params = {}) {
    if (!this.connected) throw new Error('web session not connected');
    const body = new URLSearchParams({ token: this.token, ...params });
    const res = await fetch(`https://slack.com/api/${method}`, {
      method: 'POST',
      headers: { Cookie: this.cookie, 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    const json = await res.json();
    if (!json.ok) {
      if (json.error === 'invalid_auth' || json.error === 'not_authed') {
        this.token = null; this.cookie = null;
        await this.save(null).catch(() => {});
      }
      const err = new Error(`${method}: ${json.error}`);
      err.slack = json.error;
      throw err;
    }
    return json;
  }

  // Channel ids muted in Slack. Newer workspaces keep this inside
  // all_notifications_prefs; older ones in a comma-separated muted_channels.
  async mutedChannels() {
    const r = await this.call('users.prefs.get');
    const prefs = r.prefs || {};
    const muted = new Set();
    if (prefs.muted_channels) for (const id of String(prefs.muted_channels).split(',')) if (id) muted.add(id);
    try {
      const all = typeof prefs.all_notifications_prefs === 'string'
        ? JSON.parse(prefs.all_notifications_prefs) : (prefs.all_notifications_prefs || {});
      for (const [id, p] of Object.entries(all.channels || {})) {
        if (p && p.muted) muted.add(id);
        else if (p && p.muted === false) muted.delete(id);
      }
    } catch { /* malformed pref — keep what we have */ }
    return [...muted];
  }

  // Same switch as Slack's "Mute conversation" (per-channel notification pref).
  setMuted(channel, muted) {
    return this.call('users.prefs.setNotifications', { name: 'muted', value: muted ? 'true' : 'false', global: 'false', channel_id: channel });
  }

  // User groups (@team, @gtm…) that include this person. The public token has
  // no usergroups:read.
  async groups() {
    const r = await this.call('usergroups.list', { include_users: 'true' });
    return (r.usergroups || []).filter((g) => !g.date_delete).map((g) => ({ id: g.id, handle: g.handle, name: g.name, users: g.users || [] }));
  }

  async customEmoji() {
    const r = await this.call('emoji.list');
    return r.emoji || {};
  }

  // Authenticated fetch of a private Slack file (images in messages).
  async fetchFile(url) {
    if (!this.connected) throw new Error('web session not connected');
    return fetch(url, { headers: { Cookie: this.cookie, 'User-Agent': UA, Authorization: `Bearer ${this.token}` }, redirect: 'follow' });
  }
}

module.exports = { WebSession };
