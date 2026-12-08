'use strict';

// The cloud inbox as an enrolled archive-sync device of the personal task
// system (rmalde/personal-task-system, docs/archive-inbound.md). The task system
// keeps every device's archive state in `archive_fields`; its task links close a
// task when Ronak archives every conversation it follows, and the Macs' archive
// services converge their local stores on the same fields.
//
//   gesture()   — an archive/unarchive/mute made here (UI or agent API) is
//                 signed and applied at once, compare-and-swap on the revision
//                 this device last saw. Explicit gestures are the newest intent,
//                 so a stale base is refreshed and retried once.
//   reconcile() — full-state anti-entropy, the same decision rule as the Macs'
//                 src/archive-reconcile.mjs: adopt equal values, upload local
//                 changes, apply peer changes, and otherwise the later archive
//                 wins. It only runs on a timer while another device is still
//                 enrolled for this workspace; once the Macs' Slack devices are
//                 revoked, the cloud inbox is the only writer and nothing polls.
//
// The per-field journal (cloud revision + digest of the value this device held
// at that revision) lives in Postgres (archive_journal).

const { createHash, createPrivateKey, randomUUID, sign, verify, createPublicKey } = require('crypto');
const { Store } = require('./store');

const PREFIX = 'archive-reconcile-v1:';
const FIELDS = ['archivedTs', 'localMute'];
const SLACK_TS = /^\d{1,20}\.\d{6}$/;
const OP_FIELDS = ['schema', 'operationId', 'deviceId', 'accountId', 'provider', 'nativeId', 'field', 'value', 'baseRevision', 'intent'];
const KEY_RE = /^[CDG][A-Z0-9]+:(?:dm|ch|channel|[0-9]{1,20}\.[0-9]{6})$/;
const CHANNEL_RE = /^[CDG][A-Z0-9]+$/;

const k = (nativeId, field) => JSON.stringify([nativeId, field]);
const digestOf = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const micros = (v) => { const [s, u] = v.split('.'); return BigInt(s) * 1000000n + BigInt(u); };

function normalize(field, value) {
  if (field === 'localMute') return value === true;
  if (value === null || value === undefined) return null;
  return typeof value === 'string' && SLACK_TS.test(value) ? value : undefined;
}

// >0 when a is the later archive state.
function compare(field, a, b) {
  if (a === b) return 0;
  if (field === 'localMute') return a ? 1 : -1;
  if (a === null) return -1;
  if (b === null) return 1;
  const x = micros(a); const y = micros(b);
  return x > y ? 1 : x < y ? -1 : 0;
}

const isDefault = (field, value) => field === 'localMute' && value === false;

// Same rule as personal-task-system src/archive-reconcile.mjs reconcileDecision.
function decide({ local, server, known }) {
  if (!local) return 'remote-only';
  const revision = (known && known.revision) || 0;
  const baseline = (known && known.digest) || null;
  if (!server) return isDefault(local.field, local.normal) ? 'none' : 'upload';
  if (local.normal === server.value) return server.revision !== revision || baseline !== local.digest ? 'adopt' : 'none';
  if (server.revision === revision) return 'upload';
  if (server.revision > revision && revision > 0 && baseline !== null && baseline === local.digest) return 'apply';
  return compare(local.field, local.normal, server.value) > 0 ? 'upload' : 'apply';
}

function opBytes(o) {
  return Buffer.from(JSON.stringify(Object.fromEntries(OP_FIELDS.map((f) => [f, o[f]]))));
}

class ArchiveDevice {
  constructor({ store, pool, origin, deviceId, privateKeyPem, idToken, log, onApplied, intervalMs = 120000, forceMs = 6 * 3600e3 }) {
    Object.assign(this, { store, pool, origin: origin.replace(/\/$/, ''), deviceId, idToken, log: log || (() => {}), onApplied: onApplied || (() => {}), intervalMs, forceMs });
    this.privateKey = createPrivateKey(privateKeyPem);
    this.status = { lastPassAt: 0, lastForcedAt: 0, lastSummary: null, error: null, peers: null };
    this._busy = null;
  }

  get accountId() { return this.store.meta.teamId; }

  // ---- transport ---------------------------------------------------------------

  async request(path, body) {
    const request = { schema: 1, deviceId: this.deviceId, timestamp: Date.now(), path, body };
    const signature = sign(null, Buffer.from(JSON.stringify(request)), this.privateKey).toString('base64');
    const headers = { 'Content-Type': 'application/json' };
    const tok = await this.idToken(this.origin);
    if (tok) headers.Authorization = `Bearer ${tok}`;
    const res = await fetch(this.origin + path, { method: 'POST', headers, body: JSON.stringify({ request, signature }) });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`archive ${path}: ${res.status} ${json.error || ''}`);
    return json;
  }

  reconcileCall(body) { return this.request('/v1/archive/reconcile', body); }

  signOp(nativeId, field, value, baseRevision) {
    const operation = { schema: 1, operationId: PREFIX + randomUUID(), deviceId: this.deviceId, accountId: this.accountId, provider: 'slack', nativeId, field, value, baseRevision, intent: 'explicit-user-action' };
    return { operation, signature: sign(null, opBytes(operation), this.privateKey).toString('base64') };
  }

  // ---- journal -----------------------------------------------------------------

  async known() {
    const rows = (await this.pool.query('SELECT native_id, field, revision, digest FROM archive_journal')).rows;
    return new Map(rows.map((r) => [k(r.native_id, r.field), { revision: Number(r.revision), digest: r.digest }]));
  }

  async record(entries) {
    if (!entries.length) return;
    await this.pool.query(
      `INSERT INTO archive_journal (native_id, field, revision, digest)
       SELECT * FROM unnest($1::text[], $2::text[], $3::bigint[], $4::text[])
       ON CONFLICT (native_id, field) DO UPDATE SET revision = EXCLUDED.revision, digest = EXCLUDED.digest`,
      [entries.map((e) => e.nativeId), entries.map((e) => e.field), entries.map((e) => e.revision), entries.map((e) => e.digest)],
    );
  }

  // ---- local state ---------------------------------------------------------------

  localValue(nativeId, field) {
    const d = this.store.data;
    if (field === 'localMute') return !!d.mutes.local[nativeId];
    const it = d.items[nativeId];
    return it ? normalize('archivedTs', it.archivedTs ?? null) ?? null : undefined;
  }

  snapshot() {
    const d = this.store.data;
    const entries = new Map();
    for (const [key, it] of Object.entries(d.items)) {
      if (!KEY_RE.test(key)) continue;
      const normal = normalize('archivedTs', it.archivedTs ?? null);
      if (normal === undefined) continue;
      entries.set(k(key, 'archivedTs'), { nativeId: key, field: 'archivedTs', normal, digest: digestOf(normal) });
    }
    const channels = new Set([...Object.values(d.items).map((i) => i.channel), ...Object.keys(d.mutes.local)]);
    for (const ch of channels) {
      if (!CHANNEL_RE.test(ch || '')) continue;
      const normal = !!d.mutes.local[ch];
      entries.set(k(ch, 'localMute'), { nativeId: ch, field: 'localMute', normal, digest: digestOf(normal) });
    }
    return entries;
  }

  static stateDigest(entries) {
    const rows = [...entries.values()].map((e) => [e.nativeId, e.field, e.normal])
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
    return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
  }

  // Writes a peer's value into the store. An archive also clears unread, the
  // way archiving does here.
  applyLocal(nativeId, field, value) {
    this.store.mutate((d) => {
      if (field === 'localMute') {
        if (value) d.mutes.local[nativeId] = true; else delete d.mutes.local[nativeId];
        return;
      }
      const it = d.items[nativeId];
      if (!it) return;
      it.archivedTs = value;
      if (value !== null && parseFloat(value) >= parseFloat(it.lastIncomingTs || 0)) {
        if (parseFloat(it.openedTs || 0) < parseFloat(value)) it.openedTs = value;
        it.newCount = 0;
        it.mention = false;
      }
    });
  }

  // ---- gestures ------------------------------------------------------------------

  // fields: [{ nativeId, field }] whose local value just changed by an explicit
  // action. Resolves once the cloud holds them (or logs why not).
  async gesture(fields) {
    if (!this.accountId) return;
    const valid = fields.filter((f) => (f.field === 'archivedTs' ? KEY_RE.test(f.nativeId) : CHANNEL_RE.test(f.nativeId)));
    if (!valid.length) return;
    return this._serial(() => this._gesture(valid));
  }

  async _gesture(fields) {
    try {
      const known = await this.known();
      let todo = fields.map((f) => ({ ...f, base: (known.get(k(f.nativeId, f.field)) || {}).revision || 0 }));
      for (let round = 0; round < 2 && todo.length; round++) {
        const stale = [];
        for (let i = 0; i < todo.length; i += 50) {
          const batch = todo.slice(i, i + 50).map((f) => {
            const value = this.localValue(f.nativeId, f.field);
            return value === undefined ? null : { ...f, value, envelope: this.signOp(f.nativeId, f.field, value, f.base) };
          }).filter(Boolean);
          if (!batch.length) continue;
          const reply = await this.reconcileCall({ mode: 'apply', envelopes: batch.map((b) => b.envelope) });
          const done = [];
          batch.forEach((b, j) => {
            const r = reply.results && reply.results[j];
            if (r && r.status === 'applied') done.push({ nativeId: b.nativeId, field: b.field, revision: r.revision, digest: digestOf(b.value) });
            else if (r && r.status === 'stale') stale.push(b);
          });
          await this.record(done);
        }
        if (!stale.length) break;
        // Learn the current revisions, then retry on top of them.
        const reply = await this.reconcileCall({ mode: 'envelopes', fields: stale.map((s) => [s.nativeId, s.field]) });
        const cur = new Map((reply.changes || []).map((c) => [k(c.nativeId, c.field), c.revision]));
        todo = stale.map((s) => ({ nativeId: s.nativeId, field: s.field, base: cur.get(k(s.nativeId, s.field)) || 0 }));
      }
      this.status.error = null;
    } catch (e) {
      this.status.error = e.message;
      this.log('archive gesture', e.message);
      this.kick(); // the next full pass uploads what this gesture could not
    }
  }

  _serial(fn) {
    const run = (this._chain || Promise.resolve()).then(fn, fn);
    this._chain = run.catch(() => {});
    return run;
  }

  // ---- reconcile -------------------------------------------------------------------

  async devices() {
    const r = await this.request('/v1/archive/pull', { after: 2 ** 52, limit: 1 });
    return new Map((r.devices || []).filter((d) => !d.revoked).map((d) => [d.deviceId, d]));
  }

  verifyEnvelope(envelope, devices) {
    const o = envelope && envelope.operation;
    const dev = o && devices.get(o.deviceId);
    if (!dev || dev.accountId !== this.accountId || dev.provider !== 'slack' || o.accountId !== this.accountId || o.provider !== 'slack') return false;
    try { return verify(null, opBytes(o), createPublicKey(dev.publicKey), Buffer.from(envelope.signature, 'base64')); } catch { return false; }
  }

  reconcile(opts) { return this._serial(() => this._reconcile(opts)); }

  async _reconcile({ force = false } = {}) {
    if (!this.accountId) return null;
    const forced = force || Date.now() - this.status.lastForcedAt >= this.forceMs;
    const entries = this.snapshot();
    const summary = { local: entries.size, server: 0, uploaded: 0, applied: 0, drift: 0, pending: 0, adopted: 0, remoteOnly: 0, matched: false };
    try {
      const begin = await this.reconcileCall({ mode: 'begin', digest: ArchiveDevice.stateDigest(entries), count: entries.size });
      this.status.peers = (begin.peers || []).length;
      const finish = async () => {
        summary.server = summary.server || begin.fields;
        await this.reconcileCall({ mode: 'finish', digest: ArchiveDevice.stateDigest(this.snapshot()), seq: begin.serverSeq, local: entries.size, server: summary.server, uploaded: summary.uploaded, applied: summary.applied, drift: summary.drift, pending: summary.pending });
        this.status.lastPassAt = Date.now();
        if (forced) this.status.lastForcedAt = Date.now();
        this.status.lastSummary = summary;
        this.status.error = null;
        this.log('archive reconcile', JSON.stringify(summary));
        return summary;
      };
      if (begin.match && !forced) { summary.matched = true; return await finish(); }

      const server = new Map();
      let after = null;
      for (let page = 0; page < 1000; page++) {
        const r = await this.reconcileCall({ mode: 'state', ...(after ? { after } : {}), limit: 1000 });
        for (const [nativeId, field, revision, value] of r.fields || []) {
          if (!FIELDS.includes(field)) continue;
          const v = normalize(field, value);
          if (v === undefined) continue;
          server.set(k(nativeId, field), { nativeId, field, revision, value: v });
        }
        if (!r.next) break;
        after = r.next;
      }
      summary.server = server.size;

      const known = await this.known();
      const uploads = [];
      const applies = [];
      const adopted = [];
      for (const key of new Set([...entries.keys(), ...server.keys()])) {
        const remote = server.get(key);
        let local = entries.get(key);
        if (!local && remote && remote.field === 'localMute') local = { nativeId: remote.nativeId, field: 'localMute', normal: false, digest: digestOf(false), synthetic: true };
        const decision = decide({ local, server: remote, known: known.get(key) });
        if (decision === 'none') continue;
        if (decision === 'remote-only') { summary.remoteOnly++; continue; }
        if (decision === 'adopt') { adopted.push({ nativeId: local.nativeId, field: local.field, revision: remote.revision, digest: local.digest }); continue; }
        summary.drift++;
        if (decision === 'upload') uploads.push({ local, base: remote ? remote.revision : 0 });
        else applies.push({ local, remote });
      }
      await this.record(adopted);
      summary.adopted = adopted.length;

      for (let i = 0; i < uploads.length; i += 50) {
        const batch = uploads.slice(i, i + 50).map((u) => ({ ...u, envelope: this.signOp(u.local.nativeId, u.local.field, u.local.normal, u.base) }));
        const reply = await this.reconcileCall({ mode: 'apply', envelopes: batch.map((b) => b.envelope) });
        const done = [];
        batch.forEach((b, j) => {
          const r = reply.results && reply.results[j];
          if (r && r.status === 'applied') { done.push({ nativeId: b.local.nativeId, field: b.local.field, revision: r.revision, digest: b.local.digest }); summary.uploaded++; } else summary.pending++;
        });
        await this.record(done);
      }

      if (applies.length) {
        const devices = await this.devices();
        for (let i = 0; i < applies.length; i += 100) {
          const batch = applies.slice(i, i + 100);
          const reply = await this.reconcileCall({ mode: 'envelopes', fields: batch.map((a) => [a.local.nativeId, a.local.field]) });
          const changes = new Map((reply.changes || []).map((c) => [k(c.nativeId, c.field), c]));
          const done = [];
          for (const a of batch) {
            const c = changes.get(k(a.local.nativeId, a.local.field));
            const o = c && c.envelope && c.envelope.operation;
            // Only a value a currently enrolled device signed, and exactly the one decided on.
            if (!c || c.revision !== a.remote.revision || !this.verifyEnvelope(c.envelope, devices)
              || o.nativeId !== a.local.nativeId || o.field !== a.local.field || normalize(o.field, o.value) !== a.remote.value) { summary.pending++; continue; }
            // Kept if it changed here meanwhile; the next pass decides again.
            const now = this.localValue(a.local.nativeId, a.local.field);
            if (!a.local.synthetic && now !== a.local.normal) { summary.pending++; continue; }
            if (now === undefined && a.local.field === 'archivedTs') { summary.pending++; continue; }
            this.applyLocal(a.local.nativeId, a.local.field, a.remote.value);
            done.push({ nativeId: a.local.nativeId, field: a.local.field, revision: a.remote.revision, digest: digestOf(a.remote.value) });
            summary.applied++;
          }
          await this.record(done);
          if (done.length) this.onApplied(done);
        }
      }
      return await finish();
    } catch (e) {
      this.status.error = e.message;
      this.log('archive reconcile', e.message);
      return null;
    }
  }

  // Passes on a timer while another Slack device for this workspace is still
  // enrolled (begin's `peers`) or the last pass failed. One pass at start-up
  // always runs.
  start() {
    if (this._running) return;
    this._running = true;
    const loop = async () => {
      await this.reconcile();
      if (this.status.peers === 0 && !this.status.error) { this.log('archive sync: no other devices, timer stopped'); this._running = false; return; }
      setTimeout(loop, this.intervalMs);
    };
    loop();
  }

  // A gesture that failed to reach the task system (or a new enrollment)
  // needs passes again until one succeeds.
  kick() { this.start(); }
}

module.exports = { ArchiveDevice, decide, compare, normalize, digestOf, KEY_RE };
