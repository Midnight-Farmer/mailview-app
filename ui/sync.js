// Which cached thread bodies a list reload has made stale.
// Pure: the app keeps the stamp map and the cache, this only decides.

export const rowKey = r => `${r.account}|${r.id}`;

/** A stamp that changes when the thread changes. history_id is enough when the row has one. */
export function rowStamp(r) {
  const hist = r && (r.history_id || r.historyId);
  if (hist) return `h:${hist}`;
  const labels = [...(r?.labels || [])].map(String).sort().join(' ');
  return `d:${r?.date ?? ''}|${r?.count ?? ''}|${labels}|${r?.snippet || ''}`;
}

/**
 * Compare the new rows to the stamps from the last time each thread was listed.
 * Returns the cache keys to drop, and the stamp map to keep for the next reload.
 * A thread that left the list stays in the map, so a later return still looks stale.
 */
export function staleAfterReload(seen, rows) {
  const prev = seen || {};
  const next = { ...prev };
  const stale = [];
  for (const r of rows || []) {
    if (!r || r.sid || !r.account || !r.id) continue;
    const k = rowKey(r);
    const stamp = rowStamp(r);
    if (Object.prototype.hasOwnProperty.call(prev, k) && prev[k] !== stamp) stale.push(k);
    next[k] = stamp;
  }
  return { stale, seen: next };
}

/**
 * What to do with the open thread after a quiet reload (load(true)).
 * skip: nothing changed — do not redraw (keeps scroll, composer, selection).
 * refresh: this thread changed — fetch and redraw in place.
 * show: selection moved, or this was not a quiet reload.
 */
export function viewerAction(keep, selKey, nowKey, stale, openKey) {
  const same = !!(keep && selKey && nowKey && selKey === nowKey && openKey === nowKey);
  if (!same) return 'show';
  return (stale || []).includes(nowKey) ? 'refresh' : 'skip';
}

/** Put the previous stamp back so a failed refresh is tried again on the next reload. */
export function rollbackStamp(seen, key, previous) {
  const next = { ...(seen || {}) };
  if (previous == null) delete next[key];
  else next[key] = previous;
  return next;
}

/** Focus and visibility often fire together. One wake inside `gap` ms. */
export function shouldWake(lastMs, nowMs, gap = 1000) {
  return nowMs - lastMs >= gap;
}
