'use strict';

// Slack Socket Mode: Slack pushes Events API payloads over a WebSocket the
// server opens, so nothing polls and no public endpoint is needed. The "Ronak
// CLI" app subscribes to message events on Ronak's behalf (message.im/.mpim/
// .channels/.groups) with the same user scopes the xoxp token already has.
//
// Every envelope is acknowledged right away (Slack redelivers unacknowledged
// ones). On every (re)connect `onConnect` runs, which the server uses to catch
// up through search.messages for anything sent while the socket was down.

const OPEN_URL = 'https://slack.com/api/apps.connections.open';
const QUIET_RECONNECT_MS = 15 * 60e3; // reopen a socket that has gone silent

class SocketMode {
  constructor({ appToken, onEvent, onConnect, log }) {
    this.appToken = appToken;
    this.onEvent = onEvent;
    this.onConnect = onConnect || (() => {});
    this.log = log || (() => {});
    this.ws = null;
    this.stopped = false;
    this.attempt = 0;
    this.status = { connected: false, connectedAt: 0, lastMessageAt: 0, reconnects: 0, error: null };
  }

  start() { this._open(); }

  stop() {
    this.stopped = true;
    clearTimeout(this._retryT);
    clearInterval(this._watchT);
    if (this.ws) try { this.ws.close(); } catch { /* closing */ }
  }

  async _url() {
    const res = await fetch(OPEN_URL, { method: 'POST', headers: { Authorization: `Bearer ${this.appToken}`, 'Content-Type': 'application/x-www-form-urlencoded' } });
    const json = await res.json();
    if (!json.ok) throw new Error(`apps.connections.open: ${json.error}`);
    return json.url;
  }

  _retry() {
    if (this.stopped) return;
    clearTimeout(this._retryT);
    const wait = Math.min(60e3, 1000 * 2 ** Math.min(this.attempt++, 6));
    this._retryT = setTimeout(() => this._open(), wait);
  }

  async _open() {
    if (this.stopped) return;
    let url;
    try { url = await this._url(); } catch (e) {
      this.status.error = e.message;
      this.log('socket open', e.message);
      return this._retry();
    }
    const ws = new WebSocket(url);
    const previous = this.ws;
    this.ws = ws;
    ws.addEventListener('open', () => {
      this.attempt = 0;
      Object.assign(this.status, { connected: true, connectedAt: Date.now(), lastMessageAt: Date.now(), error: null });
      // A refresh hands over to the new socket before closing the old one.
      if (previous && previous !== ws) try { previous.close(); } catch { /* closing */ }
      clearInterval(this._watchT);
      this._watchT = setInterval(() => {
        if (this.ws === ws && Date.now() - this.status.lastMessageAt > QUIET_RECONNECT_MS) {
          this.log('socket quiet, reopening');
          this.status.reconnects++;
          this._open();
        }
      }, 60e3);
      Promise.resolve(this.onConnect()).catch((e) => this.log('socket onConnect', e.message));
    });
    ws.addEventListener('message', (m) => this._message(ws, m.data));
    ws.addEventListener('close', () => {
      if (this.ws !== ws) return; // an older socket we replaced
      this.status.connected = false;
      if (!this.stopped) { this.status.reconnects++; this._retry(); }
    });
    ws.addEventListener('error', (e) => { this.status.error = (e && e.message) || 'socket error'; });
  }

  _message(ws, raw) {
    this.status.lastMessageAt = Date.now();
    let msg;
    try { msg = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8')); } catch { return; }
    if (msg.envelope_id) {
      try { ws.send(JSON.stringify({ envelope_id: msg.envelope_id })); } catch { /* socket closing; Slack redelivers */ }
    }
    if (msg.type === 'disconnect') {
      // refresh_requested / warning: open the replacement now; link_disabled: stop.
      if (msg.reason === 'link_disabled') { this.status.error = 'Socket Mode disabled for the Slack app'; this.stopped = true; return; }
      if (this.ws === ws) this._open();
      return;
    }
    if (msg.type === 'events_api' && msg.payload && msg.payload.event) {
      Promise.resolve(this.onEvent(msg.payload.event)).catch((e) => this.log('event', e.message));
    }
  }
}

module.exports = { SocketMode };
