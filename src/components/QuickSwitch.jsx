import React, { useEffect, useMemo, useRef, useState } from 'react';
import Avatar from './Avatar';
import { HashIcon, LockIcon, SearchIcon } from './Icons';
import { rankTargets, targetsOf } from '../lib/quickswitch';

// ⌘K: jump to any person, group DM or channel, whether or not it has a row
// in the inbox. "#" limits it to channels and "@" to people.
export default function QuickSwitch({ dir, items, onPick, onClose }) {
  const [query, setQuery] = useState('');
  const [at, setAt] = useState(0);
  const listRef = useRef(null);
  const targets = useMemo(() => targetsOf(dir, items), [dir, items]);
  const results = useMemo(() => rankTargets(targets, query), [targets, query]);
  const active = Math.min(at, results.length - 1);

  useEffect(() => {
    const el = listRef.current && listRef.current.children[active];
    if (el) el.scrollIntoView({ block: 'nearest' });
  }, [active, results]);

  const onKeyDown = (e) => {
    if (e.nativeEvent.isComposing) return;
    const d = e.key === 'ArrowDown' || (e.ctrlKey && e.key === 'n') ? 1 : e.key === 'ArrowUp' || (e.ctrlKey && e.key === 'p') ? -1 : 0;
    if (d && results.length) { e.preventDefault(); setAt((active + d + results.length) % results.length); }
    else if (e.key === 'Enter') { e.preventDefault(); if (results[active]) onPick(results[active]); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose(); }
    else if (e.key === 'Tab') e.preventDefault();
  };

  return (
    <div className="qs-scrim" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="qs" role="dialog" aria-modal="true" aria-label="Jump to a person or channel">
        <label className="qs-input">
          <SearchIcon size={16} />
          <input autoFocus value={query} placeholder="Jump to a person or channel" spellCheck={false}
            role="combobox" aria-expanded="true" aria-controls="qs-list" aria-activedescendant={results[active] ? `qs-${results[active].id}` : undefined}
            onChange={(e) => { setQuery(e.target.value); setAt(0); }} onKeyDown={onKeyDown} />
        </label>
        {results.length > 0 ? (
          <div className="qs-list" id="qs-list" role="listbox" ref={listRef}>
            {results.map((t, i) => (
              <div key={t.id} id={`qs-${t.id}`} role="option" aria-selected={i === active} className={`qs-row${i === active ? ' on' : ''}`}
                onMouseMove={() => { if (i !== active) setAt(i); }} onClick={() => onPick(t)}>
                <span className="qs-icon">
                  {t.kind === 'channel' ? (t.private ? <LockIcon size={15} /> : <HashIcon size={15} />) : <Avatar user={t.user} dir={dir} size={22} />}
                </span>
                <span className="qs-name">{t.title}</span>
                {t.sub && <span className="qs-sub">{t.sub}</span>}
                {t.unread && <span className="qs-dot" aria-label="Unread" />}
              </div>
            ))}
          </div>
        ) : <div className="qs-empty">No people or channels match “{query.trim()}”</div>}
      </div>
    </div>
  );
}
