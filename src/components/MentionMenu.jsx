import React, { useEffect, useRef } from 'react';
import Avatar from './Avatar';
import { HashIcon, LockIcon, PeopleIcon } from './Icons';

// The list above the message box while typing "@" or "#".
export default function MentionMenu({ results, active, dir, onHover, onPick }) {
  const listRef = useRef(null);
  useEffect(() => {
    const el = listRef.current && listRef.current.children[active];
    if (el) el.scrollIntoView({ block: 'nearest' });
  }, [active, results]);
  return (
    <div className="mention-menu" id="mention-list" role="listbox" aria-label="Tag a person or channel" ref={listRef}>
      {results.map((t, i) => (
        <div key={t.id} id={`mention-${t.id}`} role="option" aria-selected={i === active} className={`qs-row${i === active ? ' on' : ''}`}
          onMouseMove={() => { if (i !== active) onHover(i); }}
          onMouseDown={(e) => { e.preventDefault(); onPick(t); }}>
          <span className="qs-icon">
            {t.kind === 'im' ? <Avatar user={t.user} dir={dir} size={22} />
              : t.kind === 'channel' ? (t.private ? <LockIcon size={15} /> : <HashIcon size={15} />) : <PeopleIcon size={15} />}
          </span>
          <span className="qs-name">{t.kind === 'special' || t.kind === 'group' ? `@${t.title}` : t.title}</span>
          {t.sub && <span className="qs-sub">{t.sub}</span>}
        </div>
      ))}
    </div>
  );
}
