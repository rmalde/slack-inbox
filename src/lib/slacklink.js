// slack:// links, built on the device so Open in Slack doesn't wait for the
// server. Matches deepLink() in server/lib/sync.js.

const ts = (s) => parseFloat(s || 0) > 0;

export function deepLink(team, it, msgTs) {
  const q = new URLSearchParams({ team: team || '', id: it.channel });
  if (it.kind === 'thread') {
    q.set('message', msgTs || it.lastTs || it.threadTs);
    q.set('thread_ts', it.threadTs);
  } else {
    const t = msgTs || it.lastTs;
    if (ts(t)) q.set('message', t);
  }
  return `slack://channel?${q}`;
}

// The https link to share: a thread's first message, or the whole channel/DM.
export function webLink(domain, channel, threadTs) {
  const base = `https://${domain}.slack.com/archives/${channel}`;
  return ts(threadTs) ? `${base}/p${String(threadTs).replace('.', '')}` : base;
}
