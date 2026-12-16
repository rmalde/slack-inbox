// The copy of the inbox kept on this device, so the app opens at once (and at
// all, when the server can't be reached) showing what you last saw while a
// fresh copy loads. public/sw.js does the same for the app's own files.

const NAME = 'inbox-data-v1';
const WAIT = 5000;
const pending = new Map(); // name -> { timer, value() }

async function write(name, value) {
  try {
    const c = await caches.open(NAME);
    await c.put(`/local/${name}`, new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } }));
  } catch { /* storage full or unavailable: the app works without it */ }
}

// Saved at most every few seconds: the list is large and changes often.
export function save(name, value) {
  const p = pending.get(name);
  if (p) { p.value = value; return; }
  const e = { value };
  pending.set(name, e);
  setTimeout(() => { pending.delete(name); write(name, typeof e.value === 'function' ? e.value() : e.value); }, WAIT);
}

export async function load(name) {
  try {
    const c = await caches.open(NAME);
    const r = await c.match(`/local/${name}`);
    return r ? await r.json() : null;
  } catch { return null; }
}
