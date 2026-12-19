'use strict';

// Tracks the list as last sent, so a client that has revision N gets only the
// rows that changed after N, plus the keys that left. Revisions are
// "<epoch>:<n>"; a new process has a new epoch, so old revisions get the full list.

const crypto = require('crypto');

function createListDiff() {
  const epoch = crypto.randomBytes(4).toString('hex');
  let n = 0;
  const rows = new Map(); // key -> { json, rev, item, goneAt }

  // views: every visible row, as sent. since: the client's revision, or null.
  function diff(views, sinceRev) {
    const m = /^([0-9a-f]+):(\d+)$/.exec(sinceRev || '');
    const since = m && m[1] === epoch ? Number(m[2]) : null;
    const seen = new Set();
    for (const v of views) {
      const text = JSON.stringify(v);
      seen.add(v.key);
      const row = rows.get(v.key);
      if (!row || row.goneAt || row.json !== text) rows.set(v.key, { json: text, rev: ++n, item: v, goneAt: 0 });
    }
    const removed = [];
    const changed = [];
    for (const [k, row] of rows) {
      if (!seen.has(k)) {
        if (!row.goneAt) { row.goneAt = ++n; row.item = null; }
        if (since != null && row.goneAt > since) removed.push(k);
      } else if (since == null || row.rev > since) changed.push(row.item);
    }
    const rev = `${epoch}:${n}`;
    return since == null ? { items: changed, rev } : { changed, removed, rev };
  }
  return diff;
}

module.exports = { createListDiff };
