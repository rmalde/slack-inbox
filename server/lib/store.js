'use strict';

// The inbox's state and its archive/unread semantics. This class keeps state in
// memory only; server/lib/pgstore.js persists it to Postgres. The server is the
// only writer, so a mutation is just a function applied to `data`.
//
// Shape:
//   meta      { me, teamId, teamDomain, highWater, seededAt, channelRows }
//   settings  { markReadInSlack, notifications, smartOrder }
//   mutes     { slack: [channelId], slackFetchedAt, local: { channelId: true } }
//   myThreads { "C:threadTs": lastTsIPosted }      — threads I participate in
//   items     { key: Item }
//   ai        { urgent, priority } — time-sensitive verdicts + ranked queue (lib/brain.js)
//
// Item (one inbox row = one thread, a DM's top-level stream, or a channel's new posts):
//   key "C:threadTs" | "D:dm" | "C:ch", channel, threadTs|null, kind 'thread'|'dm'|'channel'
//   lastTs, lastIncomingTs, lastFromMe, lastUser, lastText
//   rootUser, rootText, participants[], newCount, mention
//   openedTs   — newest ts seen when last opened (unread = lastIncomingTs > openedTs)
//   archivedTs — archived while lastIncomingTs <= archivedTs; a newer incoming
//                message returns the item to the inbox (email semantics).

const DEFAULTS = () => ({
  meta: {},
  settings: { markReadInSlack: true, notifications: true, smartOrder: true },
  mutes: { slack: [], slackFetchedAt: 0, local: {} },
  myThreads: {},
  items: {},
  ai: { urgent: {}, priority: { order: [], byKey: {}, backfilled: false } },
});

const ts = (s) => (s ? parseFloat(s) : 0);

class Store {
  constructor(data) {
    this.data = Store.normalize(data);
  }

  static normalize(parsed) {
    const d = DEFAULTS();
    const p = parsed && typeof parsed === 'object' ? parsed : {};
    return {
      ...d, ...p,
      meta: { ...(p.meta || {}) },
      settings: { ...d.settings, ...(p.settings || {}) },
      mutes: { ...d.mutes, ...(p.mutes || {}) },
      myThreads: { ...(p.myThreads || {}) },
      items: { ...(p.items || {}) },
      ai: { ...d.ai, ...(p.ai || {}) },
    };
  }

  // Subclasses persist after each mutation.
  mutate(fn) {
    const out = fn(this.data);
    this._afterMutate();
    return out;
  }

  _afterMutate() {}

  get items() { return this.data.items; }
  get meta() { return this.data.meta; }
  get settings() { return this.data.settings; }

  isMuted(channel) {
    const m = this.data.mutes;
    return !!(m.local[channel] || m.slack.includes(channel));
  }

  static isArchived(it) {
    return it.archivedTs != null && ts(it.lastIncomingTs) <= ts(it.archivedTs);
  }

  static isUnread(it) {
    return ts(it.lastIncomingTs) > ts(it.openedTs);
  }

  // Returns the keys whose archivedTs changed.
  archive(keys) {
    return this.mutate((d) => {
      const changed = [];
      for (const k of keys) {
        const it = d.items[k];
        if (!it) continue;
        if (it.archivedTs !== it.lastTs) changed.push(k);
        it.archivedTs = it.lastTs;
        it.openedTs = it.lastTs;
        it.newCount = 0;
        it.mention = false;
      }
      return changed;
    });
  }

  unarchive(keys) {
    return this.mutate((d) => {
      const changed = [];
      for (const k of keys) {
        const it = d.items[k];
        if (!it) continue;
        if (it.archivedTs != null) changed.push(k);
        it.archivedTs = null;
      }
      return changed;
    });
  }

  markOpened(key) {
    this.mutate((d) => {
      const it = d.items[key];
      if (!it) return;
      it.openedTs = it.lastTs;
      it.newCount = 0;
      // `mention` stays until archive so the row doesn't jump sections mid-read.
    });
  }

  markUnread(key) {
    this.mutate((d) => {
      const it = d.items[key];
      if (!it) return;
      it.openedTs = String(ts(it.lastIncomingTs) - 0.000001);
      it.newCount = Math.max(1, it.newCount || 0);
    });
  }

  // Keep the store small: drop archived items untouched for 30 days.
  prune() {
    const cutoff = Date.now() / 1000 - 30 * 86400;
    this.mutate((d) => {
      for (const [k, it] of Object.entries(d.items)) {
        if (Store.isArchived(it) && ts(it.lastTs) < cutoff) delete d.items[k];
      }
      for (const [k, v] of Object.entries(d.myThreads)) if (ts(v) < cutoff) delete d.myThreads[k];
    });
  }
}

module.exports = { Store, ts, DEFAULTS };
