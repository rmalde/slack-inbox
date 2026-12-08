'use strict';

// Forwards every Slack message slack-inbox sees to the personal task system
// (POST /v1/bridge/observations on its api service). While these arrive the
// task system stops polling Slack itself. Off unless TASKS_FORWARD_URL and
// TASKS_FORWARD_TOKEN are set.
//
// Auth: the bridge token as a Bearer credential, plus this service account's
// Google ID token in X-Serverless-Authorization for Cloud Run IAM.

const crypto = require('node:crypto');

const BATCH = 100;
const COVERAGE = 'Forwarded by slack-inbox from Socket Mode events and search catch-up. Plain message text and thread position; edits, deletions, reactions, reply counts and file contents are not included.';

function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v === undefined ? null : v);
}
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const key = (o) => `${o.id}@${o.revision}`;

class Forwarder {
  constructor({ url, token, idToken = async () => null, meta, names = {}, log = () => {}, fetchImpl = fetch, flushMs = 2000, maxQueue = 5000, setTimer = setTimeout, clearTimer = clearTimeout, now = Date.now }) {
    if (!url || !token) throw new Error('TASKS_FORWARD_URL and TASKS_FORWARD_TOKEN are required');
    const base = new URL(url);
    this.endpoint = new URL('/v1/bridge/observations', base).toString();
    this.audience = base.origin;
    Object.assign(this, { token, idToken, meta, names, log, fetchImpl, flushMs, maxQueue, setTimer, clearTimer, now });
    this.queue = [];
    this.pending = new Set(); // "id@revision" already queued
    this.timer = null;
    this.busy = false;
    this.inFlight = 0; // head of the queue being sent; overflow never drops these
    this.failures = 0;
    this.notBefore = 0; // no send before this time while backing off
    this.single = 0; // after a 400, send this many head items one by one
    this.stats = { forwarded: 0, dropped: 0, queued: 0, lastOkAt: 0, error: null };
  }

  // A normalized message (Sync.fromEvent / fromSearch shape) → one observation
  // in the same shape the task system's own Slack poller writes.
  observation(n) {
    const m = this.meta() || {};
    if (!m.teamId || !n || !n.channel || !n.ts) return null;
    const threadTs = n.threadTs || n.ts;
    const domain = m.teamDomain || 'app';
    const link = `https://${domain}.slack.com/archives/${n.channel}/p${n.ts.replace('.', '')}`;
    const content = {
      teamId: m.teamId,
      channelId: n.channel,
      messageTs: n.ts,
      threadTs,
      threadContextKnown: true,
      text: n.text || '',
      userId: n.user || null,
      userName: n.user && this.names.user ? this.names.user(n.user) : undefined,
      botName: n.botName || undefined,
      channelName: this.names.channel ? this.names.channel(n.channel) : undefined,
      botId: null,
      subtype: null,
      editedAt: null,
      replyCount: 0,
      latestReply: null,
      sourceKind: 'slack_inbox',
      sourceUrl: n.isReply ? `${link}?thread_ts=${threadTs}&cid=${n.channel}` : link,
      authority: 'source_data',
      coverage: COVERAGE,
    };
    for (const k of Object.keys(content)) if (content[k] === undefined) delete content[k];
    // The revision covers only what Slack sent: display names come from the
    // directory and change as it fills in, which must not look like an edit.
    const { userName, channelName, ...sourced } = content;
    return { id: `${n.channel}:${n.ts}`, revision: sha(canonical(sourced)), content };
  }

  push(n) {
    let o;
    try { o = this.observation(n); } catch (e) { this.log('forward', e.message); return; }
    if (!o || this.pending.has(key(o))) return;
    this.pending.add(key(o));
    this.queue.push(o);
    if (this.queue.length > this.maxQueue) {
      const [old] = this.queue.splice(this.inFlight, 1);
      this.pending.delete(key(old));
      this.stats.dropped++;
    }
    this.stats.queued = this.queue.length;
    this.schedule(Math.max(this.flushMs, this.notBefore - this.now()));
  }

  schedule(ms) {
    if (this.timer) return;
    this.timer = this.setTimer(() => { this.timer = null; this.flush().catch((e) => this.log('forward', e.message)); }, ms);
    if (this.timer && this.timer.unref) this.timer.unref();
  }

  async flush() {
    if (this.busy) return;
    this.busy = true;
    try {
      while (this.queue.length) {
        const batch = this.queue.slice(0, this.single > 0 ? 1 : BATCH);
        this.inFlight = batch.length;
        const outcome = await this.send(batch).finally(() => { this.inFlight = 0; });
        if (outcome === 'retry') {
          this.failures++;
          const delay = Math.min(300e3, this.flushMs * 2 ** Math.min(this.failures, 8));
          this.notBefore = this.now() + delay;
          if (this.timer) { this.clearTimer(this.timer); this.timer = null; }
          this.schedule(delay);
          return;
        }
        this.failures = 0;
        this.notBefore = 0;
        if (outcome === 'drop' && batch.length > 1) { this.single = batch.length; continue; } // find the bad one
        if (this.single > 0) this.single--;
        for (const o of this.queue.splice(0, batch.length)) this.pending.delete(key(o));
        if (outcome === 'drop') this.stats.dropped += batch.length;
        else this.stats.forwarded += batch.length;
        this.stats.queued = this.queue.length;
      }
    } finally {
      this.busy = false;
    }
  }

  // 'ok' | 'drop' (the task system refused this batch as malformed) | 'retry'
  async send(batch) {
    const batchId = `slack-inbox:${sha(batch.map(key).join('\n'))}`;
    const headers = { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' };
    const id = await this.idToken(this.audience).catch(() => null);
    if (id) headers['X-Serverless-Authorization'] = `Bearer ${id}`;
    try {
      const res = await this.fetchImpl(this.endpoint, { method: 'POST', headers, body: JSON.stringify({ batchId, observations: batch }), signal: AbortSignal.timeout(20e3) });
      if (res.ok) { this.stats.lastOkAt = Date.now(); this.stats.error = null; return 'ok'; }
      const body = await res.text().catch(() => '');
      this.stats.error = `HTTP ${res.status}`;
      this.log('forward', `HTTP ${res.status} ${body.slice(0, 200)}`);
      return res.status === 400 ? 'drop' : 'retry';
    } catch (e) {
      this.stats.error = e.message;
      this.log('forward', e.message);
      return 'retry';
    }
  }
}

module.exports = { Forwarder, canonical };
