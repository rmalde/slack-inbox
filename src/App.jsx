import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { prefetch, restore } from './lib/msgcache';
import { save, load } from './lib/local';
import { createPending } from './lib/pending';
import { rememberPlace, resumePlace } from './lib/update';
import { msgTime } from './lib/format';
import InboxList from './components/InboxList';
import Reader from './components/Reader';
import QuickSwitch from './components/QuickSwitch';
import { plain } from './lib/mrkdwn';
import { noteItems } from './lib/mentions';
import { SettingsIcon, CheckIcon } from './components/Icons';
import { setBadge, push, isShell } from './lib/api';

const RESUME = resumePlace();
const EMPTY_DIR = { users: {}, channels: {}, convs: {}, me: null, customEmoji: {}, groups: [] };
const IS_MAC = /Mac/.test(navigator.platform);
const tsNum = (s) => parseFloat(s || 0);
const sortKey = (i) => tsNum(i.lastIncomingTs !== '0' ? i.lastIncomingTs : i.lastTs);

// Rows that didn't change keep their old object, so the list redraws only the
// rows that did (Row is memoized).
function keepSame(prev, next) {
  const old = new Map(prev.map((i) => [i.key, i]));
  return next.map((i) => {
    const o = old.get(i.key);
    return o && JSON.stringify(o) === JSON.stringify(i) ? o : i;
  });
}

function applyChanges(prev, changed, removed) {
  if (!changed.length && !removed.length) return prev;
  const byKey = new Map(changed.map((i) => [i.key, i]));
  const gone = new Set(removed);
  const out = [];
  for (const i of prev) {
    if (gone.has(i.key)) continue;
    const c = byKey.get(i.key);
    if (c) byKey.delete(i.key);
    out.push(c || i);
  }
  for (const c of byKey.values()) out.push(c);
  return out;
}

function loadPref(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } }
function savePref(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* ignore */ } }

export default function App() {
  // The server's rows, and on screen: those with your latest archives applied.
  const [rows, setRows] = useState([]);
  const [pending] = useState(createPending);
  const [pendingN, setPendingN] = useState(0); // bumped when `pending` changes
  const items = useMemo(() => pending.apply(rows), [rows, pending, pendingN]);
  noteItems(items); // tag suggestions: the active ones first
  const [status, setStatus] = useState(null);
  const [dir, setDir] = useState(EMPTY_DIR);
  const [view, setViewRaw] = useState(RESUME.view || 'inbox');
  const setView = useCallback((v) => { setViewRaw((cur) => { if (cur !== v) setSelectedKey(null); return v; }); }, []);
  const [selectedKey, setSelectedKey] = useState(RESUME.key || null);
  const [query, setQuery] = useState('');
  const [toast, setToast] = useState(null);
  const [collapsed, setCollapsed] = useState(() => loadPref('collapsed', {}));
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settings, setSettings] = useState(null);
  const [pushState, setPushState] = useState('unsupported');
  // Phone layout: one pane at a time, list first.
  const [narrow, setNarrow] = useState(() => window.matchMedia('(max-width: 700px)').matches);
  const [readerOpen, setReaderOpen] = useState(false);
  const composerRef = useRef(null);
  const agentRef = useRef(null);
  const copyLinkRef = useRef(null);
  const searchRef = useRef(null);
  const undoRef = useRef(null);
  const toastT = useRef(null);
  const [signingIn, setSigningIn] = useState(false);
  const [switching, setSwitching] = useState(false);
  // A conversation opened with ⌘K that has no row in the inbox.
  const [jumped, setJumped] = useState(null);
  const selectRow = useCallback((k) => { setSelectedKey(k); setReaderOpen(true); }, []);
  const [sortPref, setSortPref] = useState(() => loadPref('sort', 'relevance'));

  // Set while the server can't be reached: when the list on screen is from.
  const [offline, setOffline] = useState(null);
  const loaded = useRef({ list: 0, dir: false, retry: null });

  const refresh = useCallback(async () => {
    clearTimeout(loaded.current.retry);
    const started = pending.startRefresh();
    try {
      // After the first answer, ask only for what changed.
      const r = await window.api.list(loaded.current.rev);
      if (!r.items && !r.changed) throw new Error(r.error);
      if (!pending.accept(started)) return;
      loaded.current.list = Date.now();
      loaded.current.rev = r.rev;
      let next;
      setPendingN((n) => n + 1);
      setRows((prev) => (next = r.items ? keepSame(prev, r.items) : applyChanges(prev, r.changed, r.removed)));
      setStatus(r.status);
      setOffline(null);
      save('list', () => ({ items: next, status: r.status, at: Date.now() }));
    } catch {
      if (pending.isStale(started)) return;
      setOffline({ at: loaded.current.list });
      clearTimeout(loaded.current.retry);
      loaded.current.retry = setTimeout(refresh, 5000);
    }
  }, []);

  const refreshDir = useCallback(async () => {
    try {
      const d = await window.api.directory();
      if (!d.users) throw new Error(d.error);
      loaded.current.dir = true;
      setDir({ ...EMPTY_DIR, ...d });
      save('directory', d);
    } catch { if (!loaded.current.dir) setTimeout(refreshDir, 5000); }
  }, []);

  // Show what this device saved last time until the server answers.
  useEffect(() => {
    (async () => {
      const [list, d] = await Promise.all([load('list'), load('directory'), restore()]);
      if (d) window.api.useTeam(d);
      if (d && !loaded.current.dir) setDir({ ...EMPTY_DIR, ...d });
      if (!list || loaded.current.list) return;
      loaded.current.list = list.at;
      setRows(list.items);
      setStatus(list.status);
      setOffline((o) => o && { at: list.at });
    })();
  }, []);

  useEffect(() => {
    refresh();
    refreshDir();
    window.api.getSettings().then(setSettings, () => {});
    const offs = [
      window.api.on('inbox-changed', refresh),
      window.api.on('directory-changed', refreshDir),
      window.api.on('session-changed', refresh),
      window.api.on('connected', () => window.api.getSettings().then(setSettings, () => {})),
      window.api.on('select', (key) => { setViewRaw('inbox'); setSelectedKey(key); setReaderOpen(true); }),
    ];
    push.state().then(setPushState, () => {});
    const mq = window.matchMedia('(max-width: 700px)');
    const onMq = () => setNarrow(mq.matches);
    mq.addEventListener('change', onMq);
    offs.push(() => mq.removeEventListener('change', onMq));
    return () => offs.forEach((f) => f());
  }, [refresh, refreshDir]);

  // ---- derived lists --------------------------------------------------------

  const matches = useCallback((it) => {
    if (!query) return true;
    const q = query.toLowerCase();
    const u = (id) => (id && dir.users[id] && dir.users[id].name) || '';
    return [it.title, plain(it.rootText, dir), plain(it.lastText, dir), u(it.rootUser), u(it.lastUser)]
      .some((s) => s && s.toLowerCase().includes(q));
  }, [query, dir]);

  // Relevance needs the server's ranking, which Settings can turn off.
  const sort = status && !status.smartOrder ? 'recency' : sortPref;
  const setSort = (s) => {
    setSortPref(s);
    savePref('sort', s);
    if (s === 'relevance' && status && !status.smartOrder) setSetting({ smartOrder: true });
  };

  const sections = useMemo(() => {
    if (view === 'archived') {
      const arch = items.filter((i) => i.archived && matches(i)).sort((a, b) => tsNum(b.lastTs) - tsNum(a.lastTs)).slice(0, 400);
      return [{ id: 'archived', label: 'Archived', items: arch, empty: 'Nothing archived yet' }];
    }
    const live = items.filter((i) => !i.archived && matches(i));
    // Relevance: rows still waiting for their ranked slot sit on top (newest
    // first), then the jev-ranked queue. Recency: newest first, nothing pinned.
    const smart = sort === 'relevance';
    const order = (a, b) => {
      if (smart) {
        if ((a.rank == null) !== (b.rank == null)) return a.rank == null ? -1 : 1;
        if (a.rank != null) return a.rank - b.rank;
      }
      return sortKey(b) - sortKey(a);
    };
    const urgent = live.filter((i) => smart && i.urgentUntil).sort((a, b) => a.urgentUntil - b.urgentUntil);
    const rest = live.filter((i) => !smart || !i.urgentUntil).sort(order);
    return [
      ...(urgent.length ? [{ id: 'urgent', label: 'Time sensitive', items: urgent, empty: '' }] : []),
      { id: 'you', label: 'For you', items: rest.filter((i) => i.section === 'you'), empty: 'No DMs, mentions, or replies waiting' },
      { id: 'channels', label: 'Channels', items: rest.filter((i) => i.section === 'channels'), empty: 'Channels are quiet' },
    ];
  }, [items, view, matches, sort]);

  const flat = useMemo(() => sections.flatMap((s) => (collapsed[s.id] ? [] : s.items)), [sections, collapsed]);
  const counts = useMemo(() => {
    const inbox = items.filter((i) => !i.archived);
    return {
      inbox: inbox.length,
      unread: inbox.filter((i) => i.unread).length,
      archived: items.length - inbox.length,
      badge: inbox.filter((i) => i.unread && i.section === 'you').length,
    };
  }, [items]);
  useEffect(() => { setBadge(counts.badge); }, [counts.badge]);
  // Keep the rows you're likely to open next warm: the ones around the
  // selection first, then the top of the list.
  useEffect(() => {
    const idx = flat.findIndex((i) => i.key === selectedKey);
    const near = idx < 0 ? [] : flat.slice(Math.max(0, idx - 2), idx + 4);
    prefetch([...near, ...flat.slice(0, 40).filter((i) => !near.includes(i))]);
  }, [flat, selectedKey]);
  const selected = useMemo(() => items.find((i) => i.key === selectedKey) || (jumped && jumped.key === selectedKey ? jumped : null), [items, selectedKey, jumped]);

  // Mark opened when an item becomes the selection.
  // On a phone the selection is only "opened" once the reader is showing.
  useEffect(() => {
    if (selected && selected.unread && (!narrow || readerOpen)) window.api.open(selected.key).catch(() => {});
  }, [selectedKey, readerOpen]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    rememberPlace(() => ({ view, key: items.some((i) => i.key === selectedKey) ? selectedKey : null }));
  }, [view, items, selectedKey]);

  // ---- actions --------------------------------------------------------------

  const showToast = (text, undo) => {
    clearTimeout(toastT.current);
    undoRef.current = undo || null;
    setToast({ text, id: Date.now(), undo: !!undo });
    toastT.current = setTimeout(() => setToast(null), 4500);
  };

  const neighborAfter = (keys) => {
    const gone = new Set(keys);
    const idx = flat.findIndex((i) => i.key === selectedKey);
    if (idx < 0) return selectedKey && gone.has(selectedKey) ? null : selectedKey;
    for (let j = idx + 1; j < flat.length; j++) if (!gone.has(flat[j].key)) return flat[j].key;
    for (let j = idx - 1; j >= 0; j--) if (!gone.has(flat[j].key)) return flat[j].key;
    return null;
  };

  const archive = (keys, label) => {
    if (!keys.length) return;
    const prevSel = selectedKey;
    // By the row, not the view: ⌘K can open an archived row from the inbox.
    const first = items.find((x) => x.key === keys[0]);
    if (!first) return;
    const unarchiving = first.archived;
    if (keys.includes(selectedKey)) { setSelectedKey(neighborAfter(keys)); if (narrow) setReaderOpen(false); }
    // Show it now, then save it. Changes to the same rows go out in order, so
    // a quick undo can't reach the server before its archive.
    let last = Promise.resolve();
    const change = (archived) => {
      const op = pending.begin(keys, archived);
      setPendingN((n) => n + 1);
      const send = () => (archived ? window.api.archive(keys) : window.api.unarchive(keys));
      last = last.then(send).catch((e) => ({ ok: false, error: e.message })).then((r) => {
        if (r && r.ok === false) {
          if (!pending.failed(op)) return;
          setPendingN((n) => n + 1);
          showToast(`Couldn’t ${archived ? 'archive' : 'move to Inbox'} · ${r.error}`);
        } else {
          pending.saved(op);
          refresh();
        }
      });
    };
    change(!unarchiving);
    if (unarchiving) showToast(label || 'Moved to Inbox');
    else showToast(label || 'Archived', () => { change(false); setSelectedKey(prevSel); });
  };

  const undo = () => {
    const u = undoRef.current;
    if (!u) return;
    undoRef.current = null;
    u();
    setToast({ text: 'Restored', id: Date.now(), undo: false });
    clearTimeout(toastT.current);
    toastT.current = setTimeout(() => setToast(null), 1800);
  };

  const move = (d) => {
    if (!flat.length) return;
    const idx = flat.findIndex((i) => i.key === selectedKey);
    const next = idx < 0 ? (d > 0 ? 0 : flat.length - 1) : Math.min(flat.length - 1, Math.max(0, idx + d));
    setSelectedKey(flat[next].key);
  };

  const jumpTo = async (t) => {
    setSwitching(false);
    const r = await window.api.jump(t.channel ? { channel: t.channel } : { user: t.user }).catch((e) => ({ ok: false, error: e.message }));
    if (!r.ok) { showToast(`Couldn’t open ${t.title} · ${r.error}`); return; }
    setJumped(r.item);
    setSelectedKey(r.item.key);
    setReaderOpen(true);
    setTimeout(() => { if (composerRef.current) composerRef.current.focus(); }, 0);
  };

  const markUnread = () => {
    if (!selected || selected.virtual) return;
    window.api.markUnread(selected.key);
    showToast('Marked unread');
    move(1);
  };

  // ⌘⇧C: a new Claude Code session, prefilled with the thread.
  const fixWithAgent = async (threadTs) => {
    if (!selected) return;
    showToast('Opening in Claude Code…');
    const r = await window.api.fixWithAgent({ key: selected.key, threadTs });
    showToast(r.ok ? 'Opened a new Claude Code session' : `Couldn’t open Claude Code · ${r.error}`);
  };

  const signIn = async () => {
    if (signingIn) return;
    setSigningIn(true);
    try {
      const r = await window.api.signIn();
      if (r && r.ok) {
        // Don't wait for the list to reload before showing that it worked.
        setStatus((s) => (s ? { ...s, webConnected: true } : s));
        showToast('Signed in to Slack');
        refresh().catch(() => {});
      } else if (!r || r.error !== 'cancelled') showToast(`Couldn’t sign in to Slack · ${(r && r.error) || 'no response'}`);
    } catch (e) { showToast(`Couldn’t sign in to Slack · ${e.message}`); }
    setSigningIn(false);
  };

  const togglePush = async () => {
    try {
      if (pushState === 'on') { await push.disable(); showToast('Notifications off on this device'); }
      else { await push.enable(); showToast('Notifications on for this device'); }
    } catch (e) { showToast(e.message); }
    setPushState(await push.state());
  };

  const copyLink = async (threadTs) => {
    if (!selected) return;
    const r = await window.api.copyLink({ channel: selected.channel, threadTs });
    showToast(r.ok ? 'Link copied' : 'Couldn’t copy link');
  };

  const toggleMute = async () => {
    if (!selected) return;
    const on = await window.api.toggleMute(selected.channel);
    showToast(on ? `Muted & hid ${selected.title}${status && status.webConnected ? " in Slack too" : " here"}` : `Unmuted ${selected.title}`);
  };

  const toggleCollapsed = (id) => setCollapsed((c) => { const n = { ...c, [id]: !c[id] }; savePref('collapsed', n); return n; });

  // ---- keyboard ---------------------------------------------------------------

  const handlers = useRef({});
  handlers.current = { move, archive, markUnread, toggleMute, undo, selected, view, setView };

  useEffect(() => {
    const onCmd = (c) => {
      const h = handlers.current;
      if (c === 'archive' && h.selected) h.archive([h.selected.key]);
      else if (c === 'unread') h.markUnread();
      else if (c === 'open-slack' && h.selected) window.api.openInSlack({ item: h.selected });
      // 'agent-claude' is a menu item in older Mac shells.
      else if ((c === 'agent' || c === 'agent-claude') && agentRef.current) agentRef.current();
      else if (c === 'refresh') window.api.syncNow();
      else if (c === 'copy-link' && copyLinkRef.current) copyLinkRef.current();
      else if (c === 'mute') h.toggleMute();
      else if (c === 'next') h.move(1);
      else if (c === 'prev') h.move(-1);
      else if (c === 'view-inbox') h.setView('inbox');
      else if (c === 'view-archived') h.setView('archived');
    };
    const off = window.api.on('cmd', onCmd);
    // The Mac app's menu sends these as 'cmd'; a browser gets them here.
    const META = { e: 'archive', u: 'unread', a: 'open-slack', c: 'agent', l: 'copy-link', m: 'mute' };
    const onKey = (e) => {
      const t = e.target;
      if (!isShell && (e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && META[e.key.toLowerCase()]) {
        e.preventDefault();
        onCmd(META[e.key.toLowerCase()]);
        return;
      }
      if (!isShell && (e.metaKey || e.ctrlKey) && !e.shiftKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
        e.preventDefault();
        onCmd(e.key === 'ArrowDown' ? 'next' : 'prev');
        return;
      }
      if ((e.metaKey || (e.ctrlKey && !IS_MAC)) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'l') {
        e.preventDefault(); // works while typing too
        if (!e.repeat) onCmd('copy-link');
        return;
      }
      if ((e.metaKey || (e.ctrlKey && !IS_MAC)) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSwitching((o) => !o);
        return;
      }
      const typing = t && (t.tagName === 'TEXTAREA' || t.tagName === 'INPUT' || t.isContentEditable);
      if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
      const h = handlers.current;
      const k = e.key;
      if (k === 'j' || k === 'ArrowDown') { e.preventDefault(); h.move(1); }
      else if (k === 'k' || k === 'ArrowUp') { e.preventDefault(); h.move(-1); }
      else if (k === 'u') { e.preventDefault(); h.markUnread(); }
      else if (k === 'z') { e.preventDefault(); h.undo(); }
      else if (k === 'o' && h.selected) { e.preventDefault(); window.api.openInSlack({ item: h.selected }); }
      else if (k === 'm') { e.preventDefault(); h.toggleMute(); }
      else if ((k === 'r' || k === 'Enter') && composerRef.current) { e.preventDefault(); composerRef.current.focus(); }
      else if (k === '/') { e.preventDefault(); searchRef.current && searchRef.current.focus(); }
      else if (k === 'Escape') setSettingsOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => { off(); window.removeEventListener('keydown', onKey); };
  }, []);

  // Pick something sensible on first load / view switch.
  useEffect(() => {
    if (selectedKey && flat.some((i) => i.key === selectedKey)) return;
    if (!selectedKey && flat.length) setSelectedKey(flat[0].key);
  }, [flat, selectedKey]);

  const setSetting = async (patch) => setSettings(await window.api.setSettings(patch));

  const inboxZero = view === 'inbox' && counts.inbox === 0 && status && status.phase === 'live' && !query;

  // Over the foot of the list, clear of the message being read. On a phone the
  // list can be hidden, so it goes over the page.
  const toastView = toast && (
    <div className={`toast${narrow ? ' over' : ''}`} key={toast.id} role="status">
      <span>{toast.text}</span>
      {toast.undo && <button type="button" onClick={undo}>Undo <kbd>Z</kbd></button>}
    </div>
  );

  return (
    <div className={`app${narrow ? (readerOpen && selected ? ' m-reader' : ' m-list') : ''}${isShell ? ' shell' : ''}`}>
      <InboxList
        sections={sections}
        dir={dir}
        selectedKey={selectedKey}
        onSelect={selectRow}
        view={view}
        setView={setView}
        query={query}
        setQuery={setQuery}
        counts={counts}
        collapsed={collapsed}
        toggleCollapsed={toggleCollapsed}
        onArchiveAll={(keys) => archive(keys, `Archived ${keys.length} ${keys.length === 1 ? 'thread' : 'threads'}`)}
        status={status}
        searchRef={searchRef}
        sort={sort}
        setSort={setSort}
      />
      <div className="list-footer">
        {!narrow && toastView}
        {status && !status.webConnected && (
          <div className="connect-card">
            <div className="connect-text">
              <strong>Hide muted channels</strong>
              <span>{isShell ? 'Sign in to Slack once so the inbox can read your mute settings and show images.' : 'Sign in to Slack once from the Mac app so the inbox can read your mute settings and show images.'}</span>
            </div>
            {isShell && <button type="button" className="btn primary sm" onClick={signIn} disabled={signingIn}>{signingIn ? 'Signing in…' : 'Sign in'}</button>}
          </div>
        )}
        <div className="footer-row">
          <span />
          <span className="footer-meta" title={offline ? 'Trying again every few seconds' : status && status.webConnected ? 'Mutes synced from Slack' : 'Mutes: Slack Inbox only'}>
            {offline
              ? `Can’t connect · ${offline.at ? `updated ${new Date(offline.at).toDateString() === new Date().toDateString() ? '' : `${new Date(offline.at).toLocaleDateString([], { month: 'short', day: 'numeric' })}, `}${msgTime(offline.at / 1000)}` : 'retrying'}`
              : view === 'inbox'
              ? `${counts.inbox} ${counts.inbox === 1 ? 'conversation' : 'conversations'} · ${counts.unread} unread`
              : `${counts.archived} archived`}
          </span>
          <button type="button" className="icon-btn" onClick={() => setSettingsOpen((o) => !o)} aria-label="Settings"><SettingsIcon size={15} /></button>
        </div>
        {settingsOpen && settings && (
          <div className="popover" role="dialog">
            <Toggle label="Desktop notifications" sub="DMs, mentions, and threads you're in" on={settings.notifications} onChange={(v) => setSetting({ notifications: v })} />
            <Toggle label="Smart ordering" sub="Time-sensitive section + priority-ranked inbox" on={settings.smartOrder !== false} onChange={(v) => setSetting({ smartOrder: v })} />
            <Toggle label="Mark read in Slack on archive" sub="Clears Slack's unread badge too" on={settings.markReadInSlack} onChange={(v) => setSetting({ markReadInSlack: v })} />
            <div className="pop-sep" />
            {status && status.webConnected
              ? <button type="button" className="pop-item" onClick={async () => { await window.api.signOut(); refresh(); }}>Disconnect Slack web session</button>
              : isShell && <button type="button" className="pop-item" onClick={signIn} disabled={signingIn}>{signingIn ? 'Signing in to Slack…' : 'Sign in to Slack…'}</button>}
            {pushState !== 'unsupported' && (
              <button type="button" className="pop-item" onClick={togglePush} disabled={pushState === 'denied'}>
                {pushState === 'on' ? 'Turn off notifications on this device' : pushState === 'denied' ? 'Notifications blocked in this browser' : 'Turn on notifications on this device…'}
              </button>
            )}
            <button type="button" className="pop-item" onClick={() => window.api.syncNow()}>Refresh now {isShell && <kbd>⌘R</kbd>}</button>
            <div className="pop-keys">
              <span><kbd>J</kbd><kbd>K</kbd> move</span><span><kbd>⌘⇧E</kbd> archive</span><span><kbd>Z</kbd> undo</span>
              <span><kbd>R</kbd> reply</span><span><kbd>U</kbd> unread</span><span><kbd>⌘⇧A</kbd> open in Slack</span>
              <span><kbd>M</kbd> mute &amp; hide</span><span><kbd>⌘⇧C</kbd> fix with agent</span><span><kbd>⌘L</kbd> copy link</span><span><kbd>/</kbd> filter</span><span><kbd>⌘K</kbd> jump to</span>
            </div>
          </div>
        )}
      </div>

      {selected ? (
        <Reader
          key={selected.key}
          item={selected}
          dir={dir}
          webConnected={status && status.webConnected}
          onArchive={() => archive([selected.key])}
          onUnread={markUnread}
          onToggleMute={toggleMute}
          composerRef={composerRef}
          agentRef={agentRef}
          onFixWithAgent={fixWithAgent}
          copyLinkRef={copyLinkRef}
          onCopyLink={copyLink}
          onBack={narrow ? () => setReaderOpen(false) : null}
        />
      ) : (
        <main className="reader empty">
          <div className="drag" />
          {inboxZero ? (
            <div className="zero">
              <div className="zero-orb"><CheckIcon size={28} /></div>
              <h2>You’re all caught up</h2>
              <p>New DMs, mentions, and thread replies will land here.</p>
            </div>
          ) : (
            <div className="zero dim">
              {status && status.phase !== 'live' ? <p>Catching up on Slack…</p> : <p>Select a thread</p>}
              {status && status.error && <p className="err">{status.error}</p>}
            </div>
          )}
        </main>
      )}

      {switching && <QuickSwitch dir={dir} items={items} onPick={jumpTo} onClose={() => setSwitching(false)} />}

      {narrow && toastView}
    </div>
  );
}

function Toggle({ label, sub, on, onChange }) {
  return (
    <button type="button" className="toggle-row" onClick={() => onChange(!on)} role="switch" aria-checked={on}>
      <span className="toggle-text"><span>{label}</span><small>{sub}</small></span>
      <span className={`switch${on ? ' on' : ''}`}><span /></span>
    </button>
  );
}
