// Chat list helpers. Pure functions with no DOM, so tests can run them under Node.

/** Muted chats remain in their groups. All puts stars first, preserving recency within each part. */
export function filterChats(list, chip, query = '') {
  const q = query.trim().toLowerCase(), group = chip.startsWith('group:') ? chip.slice(6) : null;
  const out = [];
  let stars;
  for (const c of list) {
    if (group !== null ? c.group !== group : !!c.muted !== (chip === 'muted')) continue;
    if (chip === 'unread' && !c.unread || chip === 'starred' && !c.starred) continue;
    if (group === null && chip !== 'all' && chip !== 'muted' && chip !== 'unread' && chip !== 'starred' && c.source !== chip) continue;
    if (q && !`${c.title} ${c.preview} ${c.from}`.toLowerCase().includes(q)) continue;
    if (chip === 'all' && c.starred) (stars ??= []).push(c);
    else out.push(c);
  }
  return stars ? stars.concat(out) : out;
}

export const SOURCES = { gchat: 'Google Chat', slack: 'Slack', teams: 'Teams' };

/** Group names in use, sorted. */
export const groupNames = list => [...new Set(list.map(c => c.group).filter(Boolean))].sort((a, b) => a.localeCompare(b));

/** Count of unread conversations, for the badge on the Chats button. */
export const unreadCount = list => list.reduce((n, c) => c.unread && !c.muted ? n + 1 : n, 0);

/** Editing and then restoring the same text still starts a new draft. */
export function replyUnchanged(sent, text, thread, revision) {
  return sent.text === text && sent.thread === thread && sent.revision === revision;
}

/** Keep the local day boundary even when a sender writes again just after midnight. */
export function runs(msgs) {
  const out = [];
  for (const m of msgs) {
    const last = out[out.length - 1];
    const day = new Date(m.time).setHours(0, 0, 0, 0);
    if (last && last.day === day && last.from === m.from && last.mine === m.mine && m.time - last.msgs.at(-1).time < 10 * 60e3) last.msgs.push(m);
    else out.push({ from: m.from, mine: m.mine, time: m.time, day, msgs: [m] });
  }
  return out;
}
