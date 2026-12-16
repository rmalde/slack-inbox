import React, { useEffect, useRef, useState } from 'react';
import { CheckIcon, SortIcon } from './Icons';

const OPTIONS = [
  { id: 'relevance', label: 'Relevance', sub: 'Most important first' },
  { id: 'recency', label: 'Recency', sub: 'Newest first' },
];

export default function SortMenu({ sort, setSort }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const away = (e) => { if (!ref.current || !ref.current.contains(e.target)) setOpen(false); };
    const esc = (e) => { if (e.key === 'Escape') setOpen(false); };
    window.addEventListener('mousedown', away);
    window.addEventListener('keydown', esc);
    return () => { window.removeEventListener('mousedown', away); window.removeEventListener('keydown', esc); };
  }, [open]);
  const label = `Sort by: ${OPTIONS.find((o) => o.id === sort).label.toLowerCase()}`;
  return (
    <div className="sort" ref={ref}>
      <button type="button" className="icon-btn" onClick={() => setOpen((o) => !o)} title={label} aria-label={label} aria-haspopup="menu" aria-expanded={open}>
        <SortIcon size={15} />
      </button>
      {open && (
        <div className="sort-menu" role="menu" aria-label="Sort by">
          <div className="sort-head">Sort by</div>
          {OPTIONS.map((o) => (
            <button type="button" key={o.id} role="menuitemradio" aria-checked={sort === o.id} className="pop-item" onClick={() => { setSort(o.id); setOpen(false); }}>
              <span className="toggle-text"><span>{o.label}</span><small>{o.sub}</small></span>
              {sort === o.id && <CheckIcon size={14} />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
