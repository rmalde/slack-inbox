import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import Avatar from './Avatar';
import SortMenu from './SortMenu';
import { plain } from '../lib/mrkdwn';
import { listTime } from '../lib/format';
import { ArchiveIcon, HashIcon, LockIcon, MuteIcon, SearchIcon, ChevronIcon, CloseIcon, ClockIcon } from './Icons';

// "45m left" / "until 7:00 PM" for a time-sensitive row.
function untilLabel(at) {
  const mins = Math.round((at - Date.now()) / 60000);
  if (mins < 60) return `${Math.max(1, mins)}m left`;
  return `until ${new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
}

function who(dir, id, botName, me) {
  if (id && id === me) return 'You';
  const u = id && dir.users[id];
  return (u && u.name) || botName || 'Someone';
}

// Memoized: a click changes two rows, not the thousands in the list.
const Row = React.memo(function Row({ it, dir, selected, onSelect, measure }) {
  const ref = useCallback((el) => measure(it.key, el), [it.key, measure]);

  const isChannel = it.convKind === 'channel';
  const threadInDm = !isChannel && it.kind === 'thread';
  const subject = it.kind === 'thread' && it.rootText != null ? plain(it.rootText, dir) : null;
  const latest = plain(it.lastText, dir);
  const showLatest = it.kind !== 'thread' || (it.lastTs !== it.threadTs);
  const latestWho = who(dir, it.lastUser, it.lastBotName, dir.me);

  return (
    <button
      ref={ref}
      type="button"
      className={`row${selected ? ' selected' : ''}${it.unread ? ' unread' : ''}`}
      onMouseDown={(e) => { if (e.button === 0) onSelect(it.key); }}
      onClick={() => onSelect(it.key)}
      data-key={it.key}
    >
      <span className="row-dot" aria-hidden="true" />
      <div className="row-avatar">
        <Avatar user={it.avatarUser} botName={it.rootBotName || it.lastBotName} dir={dir} size={34} />
        {isChannel && (
          <span className="row-badge">{it.isPrivate ? <LockIcon size={9} /> : <HashIcon size={9} />}</span>
        )}
      </div>
      <div className="row-body">
        <div className="row-top">
          <span className="row-title">
            {isChannel ? (
              <>
                <span className="row-who">{who(dir, it.rootUser || it.lastUser, it.rootBotName || it.lastBotName, dir.me)}</span>
                <span className="row-in">in</span>
                <span className="row-chan">{it.title.replace(/^#/, '')}</span>
              </>
            ) : (
              <span className="row-who">{it.title}{threadInDm && <span className="row-in"> · thread</span>}</span>
            )}
            {it.muted && <MuteIcon size={11} className="row-muted" />}
          </span>
          <span className="row-time">{listTime(it.lastIncomingTs !== '0' ? it.lastIncomingTs : it.lastTs)}</span>
        </div>
        {subject != null && <div className="row-subject">{subject || 'Attachment'}</div>}
        {subject == null && it.kind === 'thread' && <div className="row-subject skeleton-line" />}
        {showLatest && (
          <div className="row-preview">
            {(it.kind === 'thread' || it.convKind === 'mpim' || it.lastFromMe) && <span className="row-preview-who">{latestWho}: </span>}
            {latest || 'Attachment'}
          </div>
        )}
        {(it.urgentUntil || ((it.mention || it.newCount > 1) && it.unread)) && (
          <div className="row-chips">
            {it.urgentUntil && <span className="chip urgent" title="Time sensitive"><ClockIcon size={11} />{untilLabel(it.urgentUntil)}</span>}
            {it.mention && it.unread && <span className="chip at">@ mention</span>}
            {it.newCount > 1 && it.unread && <span className="chip">{it.newCount} new</span>}
          </div>
        )}
      </div>
    </button>
  );
});

export default function InboxList({ sections, dir, selectedKey, onSelect, view, setView, query, setQuery, counts, onArchiveAll, collapsed, toggleCollapsed, status, searchRef, sort, setSort }) {
  // The filter lives in the toolbar: a magnifier that turns the tabs into an
  // input. Stays open while it has text; Esc clears and closes.
  const [searchOpen, setSearchOpen] = useState(false);
  const inputRef = useRef(null);
  const scrollRef = useRef(null);
  useEffect(() => { if (scrollRef.current) scrollRef.current.scrollTop = 0; }, [sort]);
  const searching = searchOpen || !!query;
  useEffect(() => {
    searchRef.current = { focus: () => { setSearchOpen(true); if (inputRef.current) inputRef.current.focus(); } };
  }, [searchRef]);
  useEffect(() => { if (searchOpen && inputRef.current) inputRef.current.focus(); }, [searchOpen]);
  const closeSearch = () => { setQuery(''); setSearchOpen(false); };

  // Only the rows near the screen are drawn (the list can hold thousands).
  // Heights are measured once drawn; until then they're estimated.
  const heights = useRef(new Map());
  const [view_, setView_] = useState({ top: 0, height: 900 });
  const [measured, setMeasured] = useState(0);
  const remeasure = useRef(0);
  const ro = useMemo(() => new ResizeObserver((entries) => {
    let changed = false;
    for (const e of entries) {
      const k = e.target.dataset.key;
      const h = e.target.offsetHeight;
      if (k && h && heights.current.get(k) !== h) { heights.current.set(k, h); changed = true; }
    }
    if (changed && !remeasure.current) remeasure.current = requestAnimationFrame(() => { remeasure.current = 0; setMeasured((n) => n + 1); });
  }), []);
  useEffect(() => () => ro.disconnect(), [ro]);
  const nodes = useRef(new Map());
  const measure = useCallback((key, el) => {
    const old = nodes.current.get(key);
    if (old && old !== el) ro.unobserve(old);
    if (el) { nodes.current.set(key, el); ro.observe(el); } else nodes.current.delete(key);
  }, [ro]);
  const scrollT = useRef(0);
  const onScroll = () => {
    if (scrollT.current) return;
    scrollT.current = requestAnimationFrame(() => {
      scrollT.current = 0;
      const el = scrollRef.current;
      if (el) setView_({ top: el.scrollTop, height: el.clientHeight });
    });
  };
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return undefined;
    const r = new ResizeObserver(() => setView_({ top: el.scrollTop, height: el.clientHeight }));
    r.observe(el);
    return () => r.disconnect();
  }, []);

  const heightOf = (it) => heights.current.get(it.key)
    || 56 + (it.kind === 'thread' ? 19 : 0) + (it.urgentUntil || ((it.mention || it.newCount > 1) && it.unread) ? 24 : 0);
  // Where each section's rows sit, and which of them to draw.
  const layout = useMemo(() => {
    const out = {};
    let y = 4;
    for (const s of sections) {
      if (sections.length > 1) y += 30;
      const tops = new Array(s.items.length + 1);
      tops[0] = y;
      if (!collapsed[s.id]) for (let i = 0; i < s.items.length; i++) tops[i + 1] = tops[i] + heightOf(s.items[i]);
      else tops.fill(y);
      out[s.id] = tops;
      y = tops[s.items.length] + (!collapsed[s.id] && !s.items.length && sections.length > 1 ? 40 : 0);
    }
    return out;
  }, [sections, collapsed, measured]); // eslint-disable-line react-hooks/exhaustive-deps
  const AHEAD = 800;
  const win = useMemo(() => {
    const lo = view_.top - AHEAD;
    const hi = view_.top + view_.height + AHEAD;
    const res = { sections: {} };
    for (const s of sections) {
      const t = layout[s.id];
      const n = s.items.length;
      let from = 0;
      while (from < n && t[from + 1] < lo) from++;
      let to = from;
      while (to < n && t[to] < hi) to++;
      res.sections[s.id] = { from, to, before: t[from] - t[0], after: t[n] - t[to] };
    }
    return res;
  }, [sections, layout, view_]);

  // Keep the selection on screen (j/k, ⌘↓), even when its row isn't drawn yet.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !selectedKey) return;
    for (const s of sections) {
      const i = s.items.findIndex((x) => x.key === selectedKey);
      if (i < 0 || collapsed[s.id]) continue;
      const t = layout[s.id];
      const head = sections.length > 1 ? 30 : 0;
      if (t[i] - head < el.scrollTop) el.scrollTop = t[i] - head;
      else if (t[i + 1] > el.scrollTop + el.clientHeight) el.scrollTop = t[i + 1] - el.clientHeight;
      else return;
      // Draw the rows there now, not on the next scroll event.
      setView_({ top: el.scrollTop, height: el.clientHeight });
      return;
    }
  }, [selectedKey]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <aside className="list-pane">
      <header className="list-header">
        <div className="drag" />
        {searching ? (
          <label className="filter">
            <SearchIcon size={14} />
            <input ref={inputRef} placeholder={`Filter ${view === 'inbox' ? 'inbox' : 'archived'}`} value={query}
              onChange={(e) => setQuery(e.target.value)}
              onBlur={() => { if (!query) setSearchOpen(false); }}
              onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); closeSearch(); e.currentTarget.blur(); } }} />
            {query && <button type="button" className="filter-clear" onMouseDown={(e) => e.preventDefault()} onClick={closeSearch} aria-label="Clear filter"><CloseIcon size={12} /></button>}
          </label>
        ) : (
          <nav className="tabs" role="tablist">
            <button type="button" role="tab" aria-selected={view === 'inbox'} className={`tab${view === 'inbox' ? ' on' : ''}`} onClick={() => setView('inbox')} title="Inbox (⌘1)">
              Inbox{counts.unread ? <span className="tab-n">{counts.unread}</span> : null}
            </button>
            <button type="button" role="tab" aria-selected={view === 'archived'} className={`tab${view === 'archived' ? ' on' : ''}`} onClick={() => setView('archived')} title="Archived (⌘2)">
              Archived
            </button>
          </nav>
        )}
        <div className="toolbar-end">
          <SyncDot status={status} />
          {!searching && view === 'inbox' && <SortMenu sort={sort} setSort={setSort} />}
          {!searching && (
            <button type="button" className="icon-btn" onClick={() => setSearchOpen(true)} title="Filter (/)" aria-label="Filter">
              <SearchIcon size={15} />
            </button>
          )}
        </div>
      </header>
      <div className="list-scroll" ref={scrollRef} onScroll={onScroll}>
        {sections.map((s) => (
          <section key={s.id} className="list-section">
            {sections.length > 1 && (
              <div className="section-head">
                <button type="button" className={`section-toggle${collapsed[s.id] ? ' closed' : ''}`} onClick={() => toggleCollapsed(s.id)}>
                  <ChevronIcon size={12} />
                  <span>{s.label}</span>
                  <span className="section-n">{s.items.length}</span>
                </button>
                {view === 'inbox' && s.items.length > 0 && (
                  <button type="button" className="section-action" onClick={() => onArchiveAll(s.items.map((i) => i.key))} title={`Archive all in ${s.label}`}>
                    <ArchiveIcon size={13} /> Archive all
                  </button>
                )}
              </div>
            )}
            {!collapsed[s.id] && (() => {
              const w = win.sections[s.id];
              return (
                <>
                  <div style={{ height: w.before }} />
                  {s.items.slice(w.from, w.to).map((it) => (
                    <Row key={it.key} it={it} dir={dir} selected={it.key === selectedKey} onSelect={onSelect} measure={measure} />
                  ))}
                  <div style={{ height: w.after }} />
                </>
              );
            })()}
            {!collapsed[s.id] && !s.items.length && sections.length > 1 && <div className="section-empty">{s.empty}</div>}
          </section>
        ))}
      </div>
    </aside>
  );
}

function SyncDot({ status }) {
  if (!status) return null;
  if (!status.error && status.phase !== 'seeding' && status.phase !== 'directory' && !status.ranking) return null;
  let cls = 'live';
  let label = 'Live';
  if (status.error) { cls = 'err'; label = status.error; }
  else if (status.phase === 'seeding' || status.phase === 'directory') {
    cls = 'busy';
    label = status.seedProgress ? `Catching up · ${status.seedProgress.page}/${status.seedProgress.pages || '…'}` : 'Catching up';
  } else if (status.ranking) { cls = 'busy'; label = 'Prioritizing'; }
  return (
    <span className={`sync ${cls}`} title={label}>
      <span className="sync-dot" />
      {cls !== 'live' && <span className="sync-label">{label}</span>}
    </span>
  );
}
