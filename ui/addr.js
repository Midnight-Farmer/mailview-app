// Address helpers. Pure functions with no DOM, so tests can run them under Node.

export function parseAddrs(str) {
  const out = []; let cur = '', q = false, angle = false;
  for (const ch of String(str || '')) {
    if (ch === '"') q = !q;
    if (ch === '<') angle = true; if (ch === '>') angle = false;
    if (ch === ',' && !q && !angle) { if (cur.trim()) out.push(cur.trim()); cur = ''; } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out.map(raw => ({ raw, email: ((raw.match(/<([^>]+)>/) || [])[1] || raw).trim().toLowerCase() }));
}
export const joinAddrs = l => l.map(a => a.raw).join(', ');

// Who a reply to one message goes to, and from which of my addresses.
// msg: { from, to, cc, replyTo, deliveredTo[] }. opts: my send-as list [{ email, isDefault }].
// mode: 'reply' | 'replyAll' | 'forward'.
export function replyTargets(msg, opts, mode) {
  const mine = new Set(opts.map(s => s.email.toLowerCase()));
  // Only real addresses: a group like "undisclosed-recipients:;" is not one.
  const addrs = s => parseAddrs(s).filter(x => /^[^\s@<>]+@[^\s@<>]+$/.test(x.email));
  const seen = [...parseAddrs(msg.to), ...parseAddrs(msg.cc), ...(msg.deliveredTo || []).flatMap(x => parseAddrs(x))].map(x => x.email);
  const from = opts.find(o => seen.includes(o.email.toLowerCase())) || opts.find(o => o.isDefault) || opts[0];
  let to = [], cc = [];
  if (mode !== 'forward') {
    if (mine.has(parseAddrs(msg.from)[0]?.email)) {
      // My own message: write again to the same people.
      to = addrs(msg.to);
      if (mode === 'replyAll') {
        const skip = new Set([...mine, ...to.map(x => x.email)]);
        cc = addrs(msg.cc).filter(x => !skip.has(x.email) && (skip.add(x.email), true));
      }
    } else {
      to = addrs(msg.replyTo || msg.from);
      if (mode === 'replyAll') {
        const skip = new Set([...mine, ...to.map(x => x.email)]);
        cc = [...addrs(msg.to), ...addrs(msg.cc)].filter(x => !skip.has(x.email) && (skip.add(x.email), true));
      }
    }
  }
  return { from, to, cc };
}
