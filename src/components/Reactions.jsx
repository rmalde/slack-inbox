import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Emoji } from '../lib/mrkdwn';

// "You, Arjun and 2 others". Slack may list fewer people than it counts.
function reactors(r, dir) {
  const users = r.users || [];
  const mine = r.me || users.includes(dir.me);
  const names = [];
  for (const id of users) {
    if (id === dir.me) continue;
    const u = dir.users[id];
    if (u && u.name && u.name !== id) names.push(u.name);
  }
  if (mine) names.unshift('You');
  const others = Math.max(0, r.count - names.length);
  if (!names.length) return others === 1 ? 'Someone' : `${others} people`;
  if (others) names.push(`${others} other${others === 1 ? '' : 's'}`);
  return names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

const OPEN_MS = 250;
let closedAt = 0; // moving between pills shows the next card without the delay

function Card({ r, dir, anchor }) {
  const ref = useRef(null);
  const [pos, setPos] = useState(null);
  useLayoutEffect(() => {
    const a = anchor.getBoundingClientRect();
    const c = ref.current;
    const left = Math.min(Math.max(8, a.left + a.width / 2 - c.offsetWidth / 2), window.innerWidth - c.offsetWidth - 8);
    const above = a.top - c.offsetHeight - 8;
    setPos({ left, top: above >= 8 ? above : a.bottom + 8 });
  }, [anchor, r, dir]);
  return createPortal(
    <div ref={ref} className="react-card" role="tooltip" style={pos || { left: 0, top: 0, visibility: 'hidden' }}>
      <Emoji name={r.name} custom={dir.customEmoji} size={40} bare />
      <div><strong>{reactors(r, dir)}</strong> reacted with :{r.name}:</div>
    </div>,
    document.body,
  );
}

function Reaction({ r, dir, onToggle }) {
  const [anchor, setAnchor] = useState(null);
  const timer = useRef(null);
  const open = (el) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setAnchor(el), Date.now() - closedAt < 300 ? 0 : OPEN_MS);
  };
  const close = () => {
    clearTimeout(timer.current);
    if (anchor) closedAt = Date.now();
    setAnchor(null);
  };
  useEffect(() => () => clearTimeout(timer.current), []);
  // The card is fixed to the window, so scrolling the messages closes it.
  useEffect(() => {
    if (!anchor) return undefined;
    const hide = () => setAnchor(null);
    window.addEventListener('scroll', hide, true);
    return () => window.removeEventListener('scroll', hide, true);
  }, [anchor]);
  return (
    <>
      <button type="button" className={`reaction${r.me ? ' mine' : ''}`} onClick={onToggle}
        aria-label={`${reactors(r, dir)} reacted with :${r.name}:`}
        onPointerEnter={(e) => { if (e.pointerType === 'mouse') open(e.currentTarget); }} onPointerLeave={close}
        onFocus={(e) => { if (e.currentTarget.matches(':focus-visible')) open(e.currentTarget); }} onBlur={close}>
        <Emoji name={r.name} custom={dir.customEmoji} size={16} bare />
        <span>{r.count}</span>
      </button>
      {anchor && <Card r={r} dir={dir} anchor={anchor} />}
    </>
  );
}

export default function Reactions({ m, dir, onReact }) {
  return (
    <div className="reactions">
      {m.reactions.map((r) => <Reaction key={r.name} r={r} dir={dir} onToggle={() => onReact(m, r.name, r.me)} />)}
    </div>
  );
}
