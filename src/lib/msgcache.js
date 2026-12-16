// Messages per conversation, kept in memory so switching rows is instant:
// a row shows its cached messages at once while a fresh copy loads behind
// it, and the top of the inbox is prefetched so most rows are already warm.

import { save, load } from './local';

const cache = new Map(); // key -> messages
const inflight = new Map(); // key -> Promise<result>
const MAX = 300;
const KEEP = 80; // conversations also kept on the device

const tsn = (s) => parseFloat(s || 0);

export const itemKey = (key) => `item:${key}`;
export const threadKey = (channel, threadTs) => `thread:${channel}:${threadTs}`;
export const convKey = (channel) => `conv:${channel}`;

export function cached(k) { return cache.get(k) || null; }

// Cached messages that already include the row's newest message.
export function freshFor(k, lastTs) {
  const ms = cache.get(k);
  if (!ms || !ms.length) return null;
  return tsn(ms[ms.length - 1].ts) >= tsn(lastTs) ? ms : null;
}

// Last session's messages, behind anything already loaded.
export async function restore() {
  for (const [k, ms] of (await load('messages')) || []) if (!cache.has(k)) cache.set(k, ms);
}

// One request per key at a time; the result lands in the cache.
export function fetchInto(k, fn) {
  if (inflight.has(k)) return inflight.get(k);
  const p = Promise.resolve().then(fn).then((r) => {
    if (r && r.ok) {
      cache.delete(k);
      cache.set(k, r.messages);
      if (cache.size > MAX) cache.delete(cache.keys().next().value);
      save('messages', () => [...cache].slice(-KEEP));
    }
    return r;
  }).catch((e) => ({ ok: false, error: e.message })).finally(() => inflight.delete(k));
  inflight.set(k, p);
  return p;
}

// Warm rows whose cache is missing or older than their newest message,
// a few requests at a time so Slack's rate limits are never in play.
let queue = [];
let running = 0;
export function prefetch(items) {
  queue = items.filter((it) => !freshFor(itemKey(it.key), it.lastTs)).map((it) => it.key);
  pump();
}
function pump() {
  while (running < 3 && queue.length) {
    const key = queue.shift();
    running += 1;
    fetchInto(itemKey(key), () => window.api.messages(key)).finally(() => { running -= 1; pump(); });
  }
}
