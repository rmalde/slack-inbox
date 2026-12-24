// Archive changes made here that the server's list may not show yet. They are
// laid over every list the server sends, so an answer that was already on its
// way when you archived can't bring the row back.

export function createPending() {
  const ops = new Map(); // key -> { archived, id, savedAt }
  let id = 0;
  let clock = 0; // ticks when a refresh starts
  let applied = 0; // start tick of the newest answer on screen

  return {
    // An archive or unarchive of these rows. A newer one replaces an older one.
    begin(keys, archived) {
      id += 1;
      for (const k of keys) ops.set(k, { archived, id, savedAt: null });
      return id;
    },
    // The server has it: hold the row until a refresh that starts after this.
    saved(opId) { for (const o of ops.values()) if (o.id === opId) o.savedAt = clock; },
    // The server refused it. False if a newer change to the rows took over.
    failed(opId) {
      let any = false;
      for (const [k, o] of ops) if (o.id === opId) { ops.delete(k); any = true; }
      return any;
    },
    startRefresh() { clock += 1; return clock; },
    // True if this answer is newer than the one on screen; older ones are dropped.
    accept(started) {
      if (started < applied) return false;
      applied = started;
      for (const [k, o] of ops) if (o.savedAt != null && started > o.savedAt) ops.delete(k);
      return true;
    },
    isStale: (started) => started < applied,
    // Rows with nothing to change keep their object, so they aren't redrawn.
    apply(rows) {
      if (!ops.size) return rows;
      return rows.map((r) => {
        const o = ops.get(r.key);
        if (!o || (r.archived === o.archived && !(o.archived && r.unread))) return r;
        return { ...r, archived: o.archived, unread: o.archived ? false : r.unread };
      });
    },
  };
}
