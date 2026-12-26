// Mail actions, undo, reminders, scheduled mail, labels and notifications.
import { createUndoStack } from './undo-stack.js';
import { $, S, accountColor, cursorRow, esc, fmtWhen, fullDate, has, invoke, key, once, phone, senderEmail, toast } from './state.js';
import { ask, closeMenu, dragSheet, icon, openMenu, returnFocus, trapSheet } from './widgets.js';
import { refreshReplies, renderToolbar } from './toolbar.js';
import { renderTabs, setMode, setView } from './shell.js';
import { dropRows, load, renderList, rowsReady, started, updateRow } from './list.js';
import { askUnsubscribePage, conversationChanged, invalidate, labelChips, setReading } from './thread.js';
import {
  CF, buildReq, canCompose, closeComposer, fileRefs, getSendAs, handleQueueAnswer, markDirty,
  confirmRetry, draftGone, draftTaken, openComposer, queueReviewedSend, saveEnded, unconfirmed, undoSend, useDraft,
} from './composer.js';
import { noteSortArchive } from './settings.js';

// The shell can also close an overlay by setting hidden on Back.
const overlays = new Map();
export function openOverlay(box) {
  closeMenu(true);
  if (!box.hidden) return;
  releaseOverlay(box);
  box.hidden = false;
  overlays.set(box, trapSheet(box));
}
function releaseOverlay(box) {
  overlays.get(box)?.();
  overlays.delete(box);
}
function hideOverlay(box) {
  box.hidden = true;
  releaseOverlay(box);
}
function bindOverlay(box, close) {
  new MutationObserver(() => { if (box.hidden) releaseOverlay(box); }).observe(box, { attributes: true, attributeFilter: ['hidden'] });
  box.addEventListener('click', e => {
    if (e.target === box || e.target.closest('[data-close]')) close();
  });
  if (box.classList.contains('sheet')) dragSheet(box.firstElementChild, close);
}
export function overlayKey(e) {
  let box;
  for (const el of overlays.keys()) if (!el.hidden) box = el;
  if (!box) return false;
  if (e.key === 'Escape') {
    e.preventDefault(); box.querySelector('[data-close]').click();
  }
  return true;
}

const reasonOf = error => error?.message || String(error ?? '');
const lostReply = text => /cannot reach|did not (confirm|answer)|invalid reply|no confirmation|network|timed? ?out|failed to fetch|load failed|error sending request|connection|\b5\d\d\b/i.test(text);
// The same press can work later: no answer came, the answer says so, or you must sign in first.
const canTryAgain = text => lostReply(text) || /try again|slow down|waiting for Gmail quota|sign in again/i.test(text);
function checkScheduled(error) {
  const reason = reasonOf(error);
  const message = /check Send later before/i.test(reason) ? reason
    : 'Mailview didn’t get confirmation. Check Send later before scheduling again.';
  toast(esc(message), 0, {
    error: message === reason ? null : error,
    action: { label: 'Open Send later', run: async () => {
      if (S.compose && !await closeComposer()) return;
      S.filter = 'all';
      setView('scheduled');
    } },
  });
}
// Only a known safe operation supplies a retry. Never repeat a send implicitly.
export function plainError(error, what, retry) {
  const reason = reasonOf(error);
  if (/Sign-in cancelled/.test(reason)) return;
  if (/check Send later before/i.test(reason)) return checkScheduled(error);
  const action = typeof retry === 'function' ? { label: 'Retry', run: retry } : retry;
  if (lostReply(reason) && !/^(load|check|refresh|search|preview|open|copy) /.test(what)) {
    const next = action?.next || 'Check the result before trying again.';
    return toast(`Mailview didn’t get confirmation. ${esc(next)}`, 0, { error, action: typeof retry === 'function' ? null : action });
  }
  toast(`Could not ${esc(what)}. ${esc(action?.next || 'Try again.')}`, 0, { error, action });
}
function offerUndo(message, ms = 5000) {
  toast(`${message} <button type="button" data-undo>Undo</button>`, ms);
}
// ---------- actions ----------
export function targets() {
  if (S.mode !== 'mail' || !rowsReady()) return [];
  if (S.picked.size) return S.rows.filter(r => !r.sid && S.picked.has(key(r)));
  if (!S.reading && !cursorRow(S.sel)) return [];
  const r = S.rows[S.sel];
  return r ? [r] : [];
}
async function apply(r, { add = [], remove = [], trash = false, untrash = false }) {
  r.labels = r.labels.filter(l => !remove.includes(l) && !(trash && l === 'INBOX') && !(untrash && l === 'TRASH'));
  for (const l of add) if (!r.labels.includes(l)) r.labels.push(l);
  if (trash) r.labels.push('TRASH');
  await invoke('modify', { account: r.account, id: r.id, add, remove, trash, untrash });
}
function failedChange(e, what) {
  plainError(e, what);
  load(true);
}
export function markRead(r) {
  if (!r || r.sid || !has(r, 'UNREAD')) return;
  apply(r, { remove: ['UNREAD'] }).catch(e => failedChange(e, 'mark this conversation read'));
  const i = S.rows.indexOf(r); if (i >= 0) updateRow(i);
  renderTabs();
}
const leavesView = kind => kind === 'trash' || (!S.q && (
  (kind === 'done' && (S.view === 'inbox' || S.view.startsWith('label:'))) ||
  (kind === 'undone' && ['done', 'trash'].includes(S.view))
));
// Gmail deletes drafts for good, so Mailview keeps the raw messages for undo.
// Gives back a text that could not be saved. It waits here, not in the list, where it could run out.
export async function returnDraft(req) {
  if (S.compose || undoing) toast(`A draft is not saved. It opens when ${S.compose ? 'you close this message' : 'Undo is done'}.`, 0);
  while (S.compose || S.pendingSend || S.taking || undoing) await new Promise(resolve => setTimeout(resolve, 1500));
  pushUndo({ kind: 'discard', req });
  return startUndo(undoNewest);
}
export async function discardDraft(account, draftId, unsaved) {
  if (!draftId) {
    if (unsaved) {
      pushUndo({ kind: 'discard', req: unsaved });
      offerUndo('Draft discarded');
    }
    return;
  }
  try {
    const items = await invoke('delete_draft', { account, draftId });
    if (!items.length) {
      load(true);
      return toast('This draft is no longer in Drafts.');
    }
    for (const item of items) invalidate(key({ account, id: item.threadId }));
    if (phone() && S.reading && S.shown?.account === account && items.some(item => item.threadId === S.shown.id)) setReading(false);
    pushUndo({ kind: 'drafts', saved: [{ account, items }] });
    offerUndo('Draft discarded');
    load(true);
  } catch (e) { plainError(e, 'discard your draft', { next: 'Check Drafts before trying again.' }); }
}
export const deleteDrafts = (list, messageId = null) => once(`delete drafts ${list.map(key)} ${messageId}`, async () => {
  const saved = [], changed = [];
  let error;
  for (const r of list) {
    try {
      const items = await invoke('delete_drafts', { account: r.account, threadId: r.id, messageId });
      if (!items.length) continue;
      saved.push({ account: r.account, items });
      changed.push(r);
      invalidate(key(r));
    } catch (e) { error = e; }
  }
  if (saved.length) {
    pushUndo({ kind: 'drafts', saved }); S.picked.clear();
    const n = saved.reduce((a, x) => a + x.items.length, 0);
    offerUndo(`Deleted ${n} draft${n > 1 ? 's' : ''}`);
    if (S.view === 'drafts' && !S.q) dropRows(changed); else load(true);
  }
  if (error) plainError(error, list.length > 1 ? 'delete all selected drafts' : 'delete the draft');
});

export async function act(kind, list = targets()) {
  if (!rowsReady() || !list.length) return;
  if (list[0].sid) { if (kind === 'trash') return cancelScheduled(list[0]); return; }
  if (!S.q && S.view === 'drafts' && kind === 'trash') return deleteDrafts(list);
  if (!S.q && S.view === 'snoozed' && kind === 'undone') return unsnoozeTargets(list);
  if (kind === 'read') { clearTimeout(S.readTimer); S.readTimer = 0; S.readHeld = ''; }
  // Toggle the entire selection in one direction and never undo someone else's earlier change.
  const label = { done: 'INBOX', undone: 'INBOX', trash: 'TRASH', star: 'STARRED', read: 'UNREAD' }[kind];
  const add = kind === 'undone' || kind === 'trash' || (kind === 'star' && !list.every(r => has(r, label))) ||
    (kind === 'read' && !list.some(r => has(r, label)));
  const changed = list.filter(r => !r.sid && has(r, label) !== add && (kind !== 'done' || !has(r, 'TRASH')));
  if (!changed.length) return;
  if (kind === 'done') noteSortArchive(changed);
  const op = add ? { add: [label] } : { remove: [label] };
  const inverse = add ? { remove: [label] } : { add: [label] };
  const done = [], pending = [];
  for (const r of changed) {
    const restore = kind === 'undone' && has(r, 'TRASH');
    const undo = kind === 'trash' ? { untrash: true, add: has(r, 'INBOX') ? ['INBOX'] : [] } : restore ? { trash: true } : inverse;
    done.push({ r, undo });
    pending.push(apply(r, kind === 'trash' ? { trash: true } : restore ? { untrash: true, ...op } : op));
  }
  pushUndo({ kind, done, view: S.view });
  const names = { done: 'Marked done', undone: 'Moved to inbox', trash: 'Trashed', star: add ? 'Starred' : 'Unstarred', read: add ? 'Marked unread' : 'Marked read' };
  offerUndo(`${names[kind]}${list.length > 1 ? ` (${changed.length})` : ''}`);
  S.picked.clear();
  if (leavesView(kind)) dropRows(changed); else { renderList(); renderTabs(); }
  try { await Promise.all(pending); }
  catch (e) {
    const which = changed.length > 1 ? 'these conversations' : 'this conversation';
    const what = { done: `mark ${which} done`, undone: `move ${which} to the inbox`, trash: `trash ${which}`,
      star: `${add ? 'star' : 'unstar'} ${which}`, read: `mark ${which} ${add ? 'unread' : 'read'}` };
    failedChange(e, what[kind]);
  }
}
// Undo history (ui/undo-stack.js): z, the toast's Undo and the Undo button in the list header
// undo the newest action; again undoes the one before. A pending send is stopped first.
const U = createUndoStack();
function pushUndo(entry) { U.push(entry); renderUndo(); }
function renderUndo() {
  const b = $('#undoCtl'); if (!b) return;
  const top = U.peek(), focused = b === document.activeElement;
  b.hidden = !top;
  if (focused && !top) returnFocus();
  const more = U.size() - 1;
  const title = top ? `Undo: ${top.label}${more > 0 ? ` (${more} more before it)` : ''}  z` : 'Undo  z';
  b.dataset.tip = title.replace(/\s+z$/, ''); b.dataset.key = 'z'; b.setAttribute('aria-label', b.dataset.tip);
  // Hide the button when the oldest entry runs out.
  clearTimeout(renderUndo.t);
  const at = U.nextExpiry(); if (at) renderUndo.t = setTimeout(renderUndo, Math.max(1000, at - Date.now() + 50));
}
function putBack(u) { const kept = U.putBack(u); renderUndo(); return kept; }
// Undo each one, also when one fails. Only those that can work later stay in the list.
async function undoEach(list, step) {
  const answers = await Promise.allSettled(list.map(step));
  const again = answers.map(a => a.status === 'rejected' && canTryAgain(reasonOf(a.reason)));
  const error = (answers[again.indexOf(true)] || answers.find(a => a.status === 'rejected'))?.reason;
  const left = list.filter((_, i) => again[i]);
  list.length = 0; list.push(...left);
  if (error !== undefined) throw error;
}
// One at a time: two at once could end in the wrong order.
let undoing = false;
async function startUndo(step) {
  undoing = true;
  try { await step(); } finally { undoing = false; }
}
export async function undo() {
  if (S.pendingSend) return undoSend();
  if (undoing) return toast('Still working…');
  return startUndo(async () => {
    // A notification change is in the list only when it is done.
    if (notifying.size) toast('Still working…');
    while (notifying.size) await Promise.all(notifying.values());
    await undoNewest();
  });
}
async function undoNewest() {
  const u = U.pop(); renderUndo();
  if (!u) return toast('Nothing to undo', 1500);
  if (u.kind === 'discard') {
    if (S.compose || S.taking) {
      putBack(u);
      return offerUndo('Close the open message before restoring this draft.');
    }
    if (S.mode !== 'mail') setMode('mail');
    const req = u.req;
    if (!await openComposer({ ...req, ...req.meta, atts: req.forwardAttachments, fullHtml: req.html, title: 'Draft' })) {
      putBack(u);
      return;
    }
    markDirty();
    return toast('Draft restored');
  }
  // Restoring an overdue queue entry would immediately send it.
  if (u.kind === 'unschedule' && !(u.sendAt > Date.now())) {
    if (u.retry) {
      // The first try may have reached the host, and then the host sent it. Only the host knows.
      let status;
      try { status = await invoke('send_status', { sendId: u.req.sendId, hostOnly: true }); }
      catch (e) { putBack(u); return checkScheduled(e); }
      if (status?.state === 'sent') return toast('Already sent.');
      if (!['unknown', 'taken'].includes(status?.state)) return toast('Already in Send later.', 5000);
    }
    return reopenExpired(u);
  }
  // Gmail makes a new draft each time, so only you can say if the first try worked.
  if (u.kind === 'drafts' && u.unsure && !await ask({
    title: 'Restore the draft again?', text: 'Mailview didn’t get confirmation the last time. Look in Drafts first: a second restore can make a copy.',
    yes: 'Restore again', no: 'Not now',
  })) { u.n = 0; putBack(u); return; } // The only copy: keep it, but older actions come first now.
  try {
    if (u.kind === 'snooze') {
      // Mail that is back already must not become unread again.
      const waiting = u.unsure && await invoke('snooze_times');
      await undoEach(u.list, r => (!waiting || waiting[key(r)]) && invoke('unsnooze', { account: r.account, id: r.id }));
    }
    else if (u.kind === 'unsnooze') await undoEach(u.list, r => invoke('snooze', { account: r.account, id: r.id, until: r.until, kind: 'snooze' }));
    else if (u.kind === 'unschedule') {
      const held = await invoke('schedule_send', { req: u.req, at: u.sendAt, hostOnly: !!u.retry });
      if (held?.cancelled) return toast('This send was cancelled on another device.', 5000);
      if (held?.alreadySent) return toast(held.same ? 'Already sent.' : 'The first version was sent. Check Sent before scheduling again.', 6000);
      if (held?.attempted) return toast('Already in Send later.', 5000);
      if (held && held.local && held.notice) { toast(esc(held.notice), 8000); load(true); return; }
    }
    else if (u.kind === 'drafts') {
      // One at a time: a second try never makes a draft again that is already back.
      for (const x of u.saved) while (x.items.length) {
        const item = x.items[0];
        await invoke('restore_drafts', { account: x.account, saved: [item] });
        invalidate(key({ account: x.account, id: item.threadId }));
        x.items.shift();
      }
    }
    else if (u.kind === 'mute') await undoEach(u.list, r => invoke('mute', { account: r.account, id: r.id, on: false }));
    else if (u.kind === 'notify') {
      await undoEach(u.prev, async ({ r, mode }) => {
        await invoke('set_thread_notify', { account: r.account, id: r.id, mode });
        if (mode === 'default') delete S.tn[key(r)]; else S.tn[key(r)] = mode;
      });
      renderBell();
    }
    else if (u.kind === 'block') { await invoke('unblock', { email: u.email }); await undoEach(u.list, r => apply(r, { untrash: true, add: ['INBOX'] })); }
    else if (u.kind === 'sort') await invoke('sort_undo', { runId: u.id || null });
    else await undoEach(u.done, ({ r, undo }) => apply(r, undo));
    const next = U.peek();
    if (next) offerUndo(`Undone: ${esc(u.label)}. Next: ${esc(next.label)}`);
    else toast(`Undone: ${esc(u.label)}`, 1500);
  } catch (e) {
    const reason = reasonOf(e);
    // A final no would come again, and it would stand before every older undo.
    if (!canTryAgain(reason)) {
      if (u.kind === 'unschedule') return reopenExpired(u, e);
      if (u.kind === 'drafts') { u.n = 0; putBack(u); } // The only copy: keep it, but after the older ones.
      plainError(e, u.kind === 'drafts' ? 'restore the drafts' : 'undo this change', { next: u.kind === 'drafts' ? 'Undo keeps the text for 10 minutes, after your older actions.' : 'Mailview will not try again.' });
    } else {
      // `retry`: the first try may have reached the host, so the next one may go only there.
      u.retry = true;
      u.unsure ||= lostReply(reason);
      const again = putBack(u) && { label: 'Undo', run: undo };
      if (u.kind === 'unschedule') return plainError(e, 'restore this scheduled send', { next: 'Look in Send later first, then use Undo again.', ...again });
      else if (u.kind === 'drafts') plainError(e, 'restore the drafts', { next: 'Look in Drafts first, then use Undo again.', ...again });
      else plainError(e, 'undo this change', again || undefined);
    }
  }
  load(true);
}

// ---------- snooze and reminders ----------
export function snoozeTargets(kind = 'snooze', list = targets()) {
  if (!list.length || list[0].sid) return;
  const remind = kind === 'remind';
  openWhen(remind ? 'Remind me' : list.length > 1 ? `Snooze ${list.length} conversations until` : 'Snooze until', async at => {
    const done = []; let error;
    try { for (const r of list) { await invoke('snooze', { account: r.account, id: r.id, until: at, kind: remind ? 'remind' : 'snooze' }); done.push(r); } }
    catch (e) { error = e; }
    if (done.length) {
      pushUndo({ kind: 'snooze', list: done }); for (const r of done) S.picked.delete(key(r));
      if (S.view !== 'snoozed') dropRows(done); else load(true);
    }
    if (error) plainError(error, remind ? 'set a reminder' : 'snooze mail');
    else offerUndo(`${remind ? 'Reminder if no reply by' : 'Snoozed until'} ${esc(fmtWhen(at))}`);
  });
}
const unsnoozeTargets = list => once(`unsnooze ${list.map(key)}`, async () => {
  const done = []; let error;
  try { for (const r of list) { r.until = r.date; await invoke('unsnooze', { account: r.account, id: r.id }); done.push(r); } }
  catch (e) { error = e; }
  if (done.length) { pushUndo({ kind: 'unsnooze', list: done }); for (const r of done) S.picked.delete(key(r)); dropRows(done); }
  if (error) plainError(error, 'unsnooze mail'); else offerUndo('Back in the inbox');
});

// The time picker: presets plus a typed time ("3h", "fri 9am", "nov 20", "2026-12-01 14:00").
function whenOptions() {
  const now = new Date();
  const at = (d, h) => { const x = new Date(now); x.setDate(x.getDate() + d); x.setHours(h, 0, 0, 0); return x.getTime(); };
  const opts = [];
  const later = new Date(now.getTime() + 3 * 36e5); later.setMinutes(0, 0, 0);
  if (later.getDate() === now.getDate() && later.getHours() < 21 && later.getHours() !== 18) opts.push(['Later today', later.getTime()]);
  if (now.getHours() < 17) opts.push(['This evening', at(0, 18)]);
  opts.push(['Tomorrow morning', at(1, 8)]);
  const dow = now.getDay();
  if (dow >= 1 && dow <= 4) opts.push(['This weekend', at(6 - dow, 9)]);
  opts.push(['Next week', at(((8 - dow) % 7) || 7, 8)]);
  for (const [name, days] of [['In a week', 7], ['In two weeks', 14], ['In three weeks', 21], ['In four weeks', 28], ['In six weeks', 42]]) {
    if (!opts.some(([, t]) => t === at(days, 8))) opts.push([name, at(days, 8)]);
    if (opts.length === 6) break;
  }
  return opts.sort((a, b) => a[1] - b[1]);
}
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
function parseWhen(input) {
  let s = input.trim().toLowerCase().replace(/(\d)t(\d)/, '$1 $2').replace(/\s+/g, ' ');
  if (!s) return null;
  const now = new Date();
  let m = s.match(/^(?:in )?(\d+(?:\.\d+)?) ?(m|mins?|minutes?|h|hrs?|hours?|d|days?|w|wks?|weeks?)$/);
  if (m) return now.getTime() + +m[1] * { m: 6e4, h: 36e5, d: 864e5, w: 6048e5 }[m[2][0]];
  // Time of day: needs ":mm", am/pm, "noon" or "midnight".
  let hh = null, mm = 0;
  const tre = /\b(\d{1,2}):(\d{2}) ?(am|pm)?\b|\b(\d{1,2}) ?(am|pm)\b|\b(noon|midnight)\b/;
  const tm = s.match(tre);
  if (tm) {
    if (tm[6]) hh = tm[6] === 'noon' ? 12 : 0;
    else {
      hh = +(tm[1] || tm[4]); mm = +(tm[2] || 0);
      const ap = tm[3] || tm[5];
      if (ap && (hh === 0 || hh > 12)) return null;
      if (ap === 'pm' && hh < 12) hh += 12;
      if (ap === 'am' && hh === 12) hh = 0;
    }
    if (hh > 23 || mm > 59) return null;
    s = s.replace(tre, '').replace(/\bat\b/, '').trim();
  }
  let d = null;
  if (!s || s === 'today') d = new Date(now);
  else if (s === 'tonight') { d = new Date(now); if (hh == null) hh = 20; }
  else if (/^(tomorrow|tmrw|tmr)$/.test(s)) { d = new Date(now); d.setDate(d.getDate() + 1); }
  else if (s === 'next week') { d = new Date(now); d.setDate(d.getDate() + (((8 - now.getDay()) % 7) || 7)); }
  else if (s === 'weekend' || s === 'this weekend') { d = new Date(now); d.setDate(d.getDate() + (((6 - now.getDay()) + 7) % 7 || 7)); if (hh == null) hh = 9; }
  else if ((m = s.match(/^(?:next )?([a-z]{3})[a-z]*$/)) && DAYS.includes(m[1])) { d = new Date(now); d.setDate(d.getDate() + (((DAYS.indexOf(m[1]) - now.getDay()) + 7) % 7 || 7)); }
  else if ((m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/))) d = new Date(+m[1], +m[2] - 1, +m[3]);
  else if ((m = s.match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?$/))) d = new Date(m[3] ? (+m[3] < 100 ? 2000 + +m[3] : +m[3]) : now.getFullYear(), +m[1] - 1, +m[2]);
  else if ((m = s.match(/^([a-z]{3})[a-z]* (\d{1,2})(?:,? (\d{4}))?$/)) && MONTHS.includes(m[1])) d = new Date(m[3] ? +m[3] : now.getFullYear(), MONTHS.indexOf(m[1]), +m[2]);
  else if ((m = s.match(/^(\d{1,2}) ([a-z]{3})[a-z]*(?: (\d{4}))?$/)) && MONTHS.includes(m[2])) d = new Date(m[3] ? +m[3] : now.getFullYear(), MONTHS.indexOf(m[2]), +m[1]);
  else return null;
  // Reject rolled-over dates like February 30 instead of silently scheduling in March.
  if (m && /\d/.test(s)) {
    const day = s.includes('-') ? m[3] : /^\d+ [a-z]/.test(s) ? m[1] : m[2];
    if (d.getDate() !== Number(day)) return null;
    if (s.includes('-') && d.getMonth() !== +m[2] - 1) return null;
    if (s.includes('/') && d.getMonth() !== +m[1] - 1) return null;
  }
  const dateGiven = !!s;
  d.setHours(hh ?? 8, hh == null ? 0 : mm, 0, 0);
  if (d <= now) {
    if (!dateGiven) d.setDate(d.getDate() + 1);                   // "9am" after 9am means tomorrow
    else if (/^[a-z]{3}[a-z]* \d|^\d{1,2} [a-z]|^\d{1,2}\/\d/.test(s) && !/\d{4}/.test(s)) d.setFullYear(d.getFullYear() + 1);
  }
  return d > now ? d.getTime() : null;
}
const W = { items: [], cb: null, at: null };
export function openWhen(title, cb) {
  W.cb = cb; W.items = whenOptions();
  $('#wTitle').textContent = title;
  $('#wInput').value = $('#wDate').value = '';
  $('#wApply').textContent = title === 'Send later' ? 'Schedule' : title === 'Remind me' ? 'Set reminder' : 'Snooze';
  $('#wList').innerHTML = W.items.map(([n, at], i) => `<li data-i="${i}"><button class="menu-item"><span>${n}</span><time>${esc(new Date(at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }))}</time><kbd class="kbd">${i + 1}</kbd></button></li>`).join('');
  setDateMode(false);
  openOverlay($('#when'));
  // Keep numbers available for both the preset shortcuts and typed dates.
  $(phone() ? '#when [data-close]' : '#wList button').focus({ preventScroll: true });
  $('#when .dialog').scrollTop = 0;
}
function setDateMode(native) {
  $('#wInput').disabled = $('#wInput').hidden = native;
  $('#wDate').disabled = $('#wDate').hidden = !native;
  $('#wForm label').htmlFor = native ? 'wDate' : 'wInput';
  $('#wPick span').textContent = native ? 'Type a time' : 'Pick a date…';
  previewWhen();
}
function previewWhen() {
  const input = $('#wDate').hidden ? $('#wInput') : $('#wDate');
  const value = input.value.trim(), at = parseWhen(value);
  W.at = at > Date.now() && Number.isFinite(new Date(at).getTime()) ? at : null;
  $('#wPreview').textContent = !value ? '' : W.at ? fullDate(at) : 'Choose a future time.';
  $('#wApply').disabled = !W.at;
}
export function closeWhen() { hideOverlay($('#when')); W.cb = null; }
function pickWhen(at) {
  if (!at || at <= Date.now()) { $('#wPreview').textContent = 'Choose a future time.'; return; }
  const cb = W.cb; closeWhen(); cb?.(at);
}
function whenKey(e) {
  if (e.isComposing || e.metaKey || e.ctrlKey || e.altKey || e.target === $('#wDate')) return;
  const input = $('#wInput'), preset = e.target.closest('#wList li');
  if (!e.target.matches('input') && /^[1-6]$/.test(e.key)) {
    e.preventDefault(); if (!e.repeat) pickWhen(W.items[+e.key - 1][1]);
  } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    const i = preset ? +preset.dataset.i : -1, n = W.items.length;
    $('#wList').children[(i + (e.key === 'ArrowDown' ? 1 : i < 0 ? 0 : -1) + n) % n].firstElementChild.focus();
  } else if (preset && e.key.length === 1 && e.key !== ' ') {
    e.preventDefault(); input.value = e.key; setDateMode(false); input.focus();
  }
}

// ---------- send later ----------

export async function scheduledRows() {
  const l = await invoke('list_scheduled');
  return l.filter(x => S.filter === 'all' || x.account === S.filter).sort((a, b) => a.at - b.at).map(x => ({
    account: x.account, id: `s${x.local ? 'l' : ''}${x.sid}`, sid: x.sid, local: !!x.local, subject: x.summary?.subject || '(no subject)',
    summary: x.summary || {},
    from: `To ${x.summary?.to || ''}`, snippet: `${x.local ? 'Held on this Mac. ' : ''}${scheduleSnippet(x.summary || {})}`, date: x.at, labels: [], count: 1,
  }));
}

function scheduleSnippet({ uncertain, held, error, from }) {
  if (uncertain) return held ? unconfirmed : 'Checking with Gmail…';
  if (draftTaken(error)) return error;
  if (held) return `Not sent: ${error || 'error'}. Open it to fix and send again.`;
  return `From ${from || ''}${error ? ` · last try failed: ${error}` : ''}`;
}

export function renderScheduled(r) {
  const { held, uncertain, error, preview, to, from } = r.summary;
  const checking = uncertain && !held;
  $('#thread').innerHTML = `<div class="scheduled-mail">
    ${held || error ? `<p class="sch-error" role="alert"><strong>${uncertain ? 'Delivery uncertain.' : draftTaken(error) ? 'Open as a new message to send another copy.' : held ? 'Not sent. Edit the message to try again.' : 'The last attempt failed.'}</strong> ${esc(error)}</p>` : ''}
    <h1 dir="auto">${esc(r.subject)}</h1>
    <dl><dt>To</dt><dd dir="auto">${esc(to)}</dd><dt>From</dt><dd><i style="background:${esc(accountColor(r.account))}"></i>${esc(from || r.account)}</dd>
    <dt>${held || checking ? 'Scheduled for' : 'Sends'}</dt><dd><time>${esc(fullDate(r.date))}</time></dd></dl>
    ${preview ? `<p class="sch-preview" dir="auto">${esc(preview)}</p>` : ''}
    <div class="sch-actions" ${checking ? 'hidden' : ''}><button class="btn" id="schEdit">Edit <kbd class="kbd">Enter</kbd></button><button class="btn" id="schChange" ${uncertain ? 'hidden' : ''}>Change time</button><button class="btn" id="schCancel">${uncertain ? 'Remove from list' : 'Cancel send'} <kbd class="kbd">#</kbd></button></div>
    <p class="hint">${checking ? 'Checking with Gmail…' : uncertain ? 'Mailview will not send another copy on its own.' : held ? 'This message will stay here until you edit or cancel it.' : r.local ? 'Keep this Mac awake with Mailview running until the message sends.' : 'Mailview can send with the window closed. Keep Mailview running.'}</p></div>`;
  if (checking) return;
  $('#schEdit').onclick = () => editScheduled(r);
  $('#schChange').onclick = () => openWhen('Send later', at => reschedule(r, at));
  $('#schCancel').onclick = () => cancelScheduled(r);
}
function schedArgs(r) { return { sid: r.sid, local: !!r.local }; }
function scheduleError(error, what) {
  const reason = reasonOf(error);
  if (lostReply(reason) || /check Send later before/i.test(reason)) return checkScheduled(error);
  if (reason === 'Choose a time in the future.' || reason === 'This scheduled message changed or is no longer available. Refresh Send later.') {
    return toast(esc(reason), 0, true);
  }
  plainError(error, what);
}
async function reschedule(r, at) {
  if (r.date === at) return;
  try {
    const result = await invoke('reschedule_send', { ...schedArgs(r), at });
    toast(`Sends ${esc(fmtWhen(result.at))}.`);
  } catch (error) { return scheduleError(error, 'change the send time'); }
  if (S.view === 'scheduled' && !S.q) load(true);
}
const cancelScheduled = r => once(`cancel ${r.sid} ${!!r.local}`, async () => {
  if (r.summary?.uncertain && !r.summary.held) return toast('Checking with Gmail…');
  try {
    // Another device may have changed the time since the list was loaded.
    const { sendAt = r.date, ...req } = await invoke('cancel_scheduled', schedArgs(r));
    pushUndo({ kind: 'unschedule', req, sendAt });
    dropRows([r]); offerUndo(r.summary?.uncertain ? 'Removed from Send later' : 'Send cancelled');
  }
  catch (e) { scheduleError(e, 'cancel the scheduled send'); }
});
function openScheduledDraft(req, opts) {
  const m = req.meta || {};
  return openComposer({
    account: req.account, mode: m.mode, threadId: req.threadId, from: req.from, to: req.to, cc: req.cc, bcc: req.bcc,
    subject: req.subject, text: m.text ?? '', html: m.html ?? req.html, draftId: req.draftId, draftMessageId: req.draftMessageId, atts: req.forwardAttachments,
    uploads: req.uploads, sendId: req.sendId, prior: req.prior, replaces: req.replaces, remind: m.remind,
    agent: m.agent, quoteId: m.quoteId, tail: m.tail, fullHtml: req.html, title: 'Edit scheduled message',
  }, opts);
}
async function reopenExpired(u, refused) {
  if (!await canCompose()) { putBack(u); return; }
  if (S.compose || S.taking || S.pendingSend) {
    putBack(u);
    return offerUndo('Close the open message before restoring this draft.');
  }
  S.taking = true; refreshReplies();
  try {
    const opts = await getSendAs(u.req.account);
    if (S.mode !== 'mail') setMode('mail');
    // A new draft: the old one may have been edited in Gmail since, and saving must not overwrite that.
    if (!await openScheduledDraft({ ...u.req, draftId: null }, opts)) { putBack(u); return; }
    if (u.req.remindAt > u.sendAt) CF.set({ remind: String((u.req.remindAt - u.sendAt) / 864e5) });
    markDirty();
    if (refused) plainError(refused, 'restore this scheduled send', { next: 'It is open as a draft.' });
    else toast('The send time passed. Review the draft and choose a new time.', 5000);
  } catch (error) {
    putBack(u);
    plainError(error, 'open this message', { next: 'Use Undo to reopen it.', label: 'Undo', run: undo });
  } finally { S.taking = false; refreshReplies(); }
}
export async function editScheduled(r = S.rows[S.sel]) {
  if (!r?.sid || !await canCompose()) return;
  if (r.summary?.uncertain && !r.summary.held) return toast('Checking with Gmail…');
  const missing = draftTaken(r.summary?.error);
  if (missing && !await ask({ title: 'Open as a new message?', text: r.summary.error, yes: 'Open as new' })) return;
  if (S.compose) return toast('Close the message you are writing first.');
  // Reserve the composer before taking the only queued copy.
  S.taking = true; refreshReplies();
  try {
    const opts = await getSendAs(r.account);
    const { sendAt = r.date, ...req } = await invoke('cancel_scheduled', schedArgs(r));
    if (missing) Object.assign(req, { draftId: null, sendId: crypto.randomUUID(), replaces: undefined, prior: undefined });
    if (r.id && S.view === 'scheduled') dropRows([r]);
    if (!await openScheduledDraft(req, opts)) {
      if (!(sendAt > Date.now())) {
        pushUndo({ kind: 'unschedule', req, sendAt });
        return offerUndo('Not opened. Undo to recover the draft.');
      }
      const result = await invoke('schedule_send', { req, at: sendAt }).catch(error => {
        pushUndo({ kind: 'unschedule', req, sendAt, retry: true }); // The only copy that you can reach.
        throw error;
      });
      if (result?.alreadySent) throw 'Already sent.';
      if (result?.cancelled) throw 'Send cancelled on another device.';
      throw 'Not opened. It is back in Send later.';
    }
    markDirty();
    toast(req.prior ? unconfirmed : 'Taken off the schedule. Send now or pick a new time.', req.prior ? 0 : 4000);
  } catch (e) { scheduleError(e, 'edit this scheduled message'); }
  finally { S.taking = false; refreshReplies(); }
}
export async function sendLater() {
  const c = S.compose;
  if (!c || c.closing || c.scheduling || S.pendingSend) return;
  if (c.readingFiles) return toast('Wait for the files to finish loading.');
  const req = buildReq(); if (!req) return;
  if ((req.prior || c.goneDrafts?.has(req.account)) && !await confirmRetry(req)) return;
  const days = +CF.get().remind;
  openWhen('Send later', async at => {
    if (S.compose !== c || c.closing || c.scheduling || S.pendingSend) return;
    if (days) req.remindAt = at + days * 864e5;
    // Do not close over new edits or send a second time while waiting for the host.
    c.scheduling = $('#composer').inert = true;
    clearTimeout(c.saveT);
    let held;
    try {
      await saveEnded(c);
      if (c.goneDrafts?.has(req.account)) return toast(draftGone, 0, true);
      useDraft(c, req);
      req.forwardAttachments = fileRefs(c);
      held = await invoke('schedule_send', { req, at });
    } catch (e) {
      if (c.dirty) markDirty();
      scheduleError(e, 'schedule this message');
      return;
    } finally { c.scheduling = $('#composer').inert = false; }
    if (handleQueueAnswer(held, req, c)) return;
    if (held?.attempted) { closeComposer(true); return toast('Already in Send later. Check it there.', 5000); }
    closeComposer(true);
    if (held && held.local && held.notice) toast(esc(held.notice), 8000);
    else toast(`Sends ${esc(fmtWhen(at))} from ${esc(req.from)} · see Send later${phone() ? '' : ' (<b>g l</b>)'}`, 4000);
    if (S.view === 'scheduled') load(true);
  });
}

// ---------- labels (l), mute (m), block (b b) ----------

export async function labelsOf(account, fresh = false) {
  if (fresh || !S.labels[account]) S.labels[account] = await invoke('list_labels', { account });
  return S.labels[account];
}

const LB = { list: [], items: [], sel: 0, account: '', rows: [] };
export const labelName = l => l.name.replace(/^Mailview\//, 'Sorter / ');
export async function openLabels() {
  const rows = targets(); if (!rows.length || rows[0].sid) return;
  const accounts = [...new Set(rows.map(r => r.account))];
  LB.account = accounts.length === 1 ? accounts[0] : '';
  const current = LB.rows = rows;
  LB.list = null; LB.items = []; LB.sel = 0;
  $('#lTitle').textContent = rows.length === 1 ? 'Labels' : `Labels for ${rows.length} conversations`;
  $('#lInput').placeholder = LB.account ? 'Search or create a label' : 'Search shared label names';
  $('#lInput').value = ''; $('#lInput').removeAttribute('aria-activedescendant'); $('#lList').replaceChildren();
  openOverlay($('#labels'));
  $(phone() ? '#labels [data-close]' : '#lInput').focus();
  const loading = setTimeout(() => { if (current === LB.rows) $('#lList').innerHTML = '<li class="skel"></li>'; }, 150);
  try {
    const lists = await Promise.all(accounts.map(a => labelsOf(a, true)));
    if (current !== LB.rows || $('#labels').hidden) return;
    // IDs are account-local. Offer only exact names present in every mailbox;
    // never create a label in another account to complete a mixed selection.
    LB.list = lists[0];
    if (!LB.account) {
      const byName = lists.map(list => new Map(list.map(l => [l.name, l.id])));
      LB.list = LB.list.filter(l => byName.every(map => map.has(l.name))).map(l => ({
        name: l.name, ids: new Map(accounts.map((a, i) => [a, byName[i].get(l.name)])),
      }));
    }
    renderLabels();
  } catch (e) {
    if (current === LB.rows) { closeLabels(); plainError(e, 'load your labels'); }
  } finally { clearTimeout(loading); }
}
export function closeLabels() { hideOverlay($('#labels')); LB.rows = []; }
function selectLabel(i) {
  const list = $('#lList');
  list.children[LB.sel]?.classList.remove('sel');
  LB.sel = Math.max(0, Math.min(i, LB.items.length - 1));
  const item = list.children[LB.sel];
  if (LB.items.length) {
    item.classList.add('sel'); $('#lInput').setAttribute('aria-activedescendant', item.id);
    item.scrollIntoView({ block: 'nearest' });
  } else $('#lInput').removeAttribute('aria-activedescendant');
}
function renderLabels() {
  if (!LB.list) return;
  const q = $('#lInput').value.trim(), ql = q.toLowerCase();
  LB.items = [];
  let exact = false;
  for (const l of LB.list) {
    const name = labelName(l).toLowerCase();
    if (!name.includes(ql) && !l.name.toLowerCase().includes(ql)) continue;
    if (l.name.toLowerCase() === ql) exact = true;
    const count = LB.rows.reduce((n, r) => n + Number(has(r, l.ids?.get(r.account) ?? l.id)), 0);
    LB.items.push({ l, on: count === LB.rows.length, mixed: !!count && count < LB.rows.length });
  }
  if (q && !exact && LB.account) LB.items.push({ create: q });
  $('#lList').innerHTML = LB.items.map((x, i) => {
    const color = x.l?.color;
    const square = /^#[a-f0-9]{6}$/i.test(color) ? `<i style="background:${esc(color)}"></i>` : '';
    const state = x.create ? '' : ` aria-checked="${x.mixed ? 'mixed' : x.on}"`;
    return `<li id="label-${i}" data-i="${i}" class="menu-item" role="option"${state}>${x.create
      ? `${icon('plus')}Create ‘${esc(x.create)}’`
      : `<span class="label-check" aria-hidden="true">${x.on ? icon('done') : ''}</span>${square}${esc(labelName(x.l))}${x.mixed ? '<small class="hint">Some</small>' : ''}`}</li>`;
  }).join('') || `<li class="hint" role="presentation">${LB.account ? 'No labels yet. Type a name to create one.' : 'No matching labels in all accounts. Select one account to create a label.'}</li>`;
  selectLabel(0);
}
async function pickLabel(i) {
  const x = LB.items[i]; if (!x) return;
  const { account, rows } = LB;
  let id = x.l?.id;
  const add = !x.on;
  closeLabels();
  if (x.create) {
    try { id = await invoke('create_label', { account, name: x.create }); } catch (e) { return plainError(e, 'create this label'); }
    S.labels[account] = null;
  }
  // Don't remove a pre-existing label on Undo after filling a mixed selection.
  const changed = [], done = [], pending = [];
  for (const r of rows) {
    const label = x.l?.ids?.get(r.account) ?? id;
    if (has(r, label) === add) continue;
    changed.push(r);
    pending.push(apply(r, add ? { add: [label] } : { remove: [label] }));
    done.push({ r, undo: add ? { remove: [label] } : { add: [label] } });
  }
  if (!changed.length) return;
  Promise.all(pending).catch(e => failedChange(e, add ? 'add the label' : 'remove the label'));
  pushUndo({ kind: 'label', removed: !add, done });
  offerUndo(`${add ? 'Labeled' : 'Label removed'}${rows.length > 1 ? ` (${changed.length})` : ''}: ${esc(x.create || labelName(x.l))}`);
  if (!add && S.view === `label:${x.l.name}`) dropRows(changed);
  else { renderList(); if (S.shown) labelChips(S.shown, S.rows[S.sel]); }
}

export async function muteTargets() {
  const list = targets().filter(r => !r.sid); if (!list.length) return;
  await once(`mute ${list.map(key)}`, async () => {
    try { await Promise.all(list.map(r => invoke('mute', { account: r.account, id: r.id, on: true }))); }
    catch (e) { return plainError(e, 'mute mail'); }
    pushUndo({ kind: 'mute', list }); S.picked.clear();
    if (S.view === 'inbox' || S.view.startsWith('label:')) dropRows(list); else load(true);
    offerUndo(`Muted${list.length > 1 ? ` (${list.length})` : ''}. Later replies skip the inbox.`);
  });
}
let blockAt = 0;
export async function blockSender(clicked = false) {
  const t = S.shown, [r] = targets(); if (S.picked.size || !t || !r || r.sid || key(r) !== key(t)) return;
  const me = new Set(Object.values(S.sendAs).flat().map(x => x.email.toLowerCase()).concat(t.account.toLowerCase()));
  const m = [...t.messages].reverse().find(x => !me.has(senderEmail(x))); const email = m && senderEmail(m);
  if (!email) return toast('No other sender in this conversation.');
  if (clicked || phone()) { if (!await ask({ title: `Block ${email}?`, text: 'New messages from this sender will go to Trash.', yes: 'Block sender', danger: true })) return; }
  else if (Date.now() - blockAt > 3000) { blockAt = Date.now(); return toast(`Block ${esc(email)}? Their mail goes to the trash from now on. Press <b>b</b> again.`, 3000); }
  blockAt = 0;
  try { await invoke('block', { account: r.account, id: r.id, email }); } catch (e) { return plainError(e, 'block this sender'); }
  pushUndo({ kind: 'block', email, list: [r] }); dropRows([r]);
  offerUndo(`Blocked ${esc(email)}`);
}

// ---------- notifications for one conversation (w): watch, silence, default ----------
// Watch: a notice for every new message, also when the sender is not a VIP. Silence: never a
// notice, also from a VIP; the mail still lands in the inbox. Mute (m) is different: it archives.
// Kept in the local database (on a paired Mac also on the host Mac, where notices fire too).
export const TN = {
  default: { icon: 'i-bell', label: 'Notify', name: 'Default', what: 'Use your notification settings.', toast: 'Notifications follow Settings' },
  watch: { icon: 'i-bell-ring', label: 'Watching', name: 'Watch', what: 'Notify for every new message.', toast: 'Watching this conversation' },
  silence: { icon: 'i-bell-off', label: 'Silenced', name: 'Silence notifications', what: 'No alerts, even from VIPs.', toast: 'Notifications silenced' },
};
const TN_NEXT = { default: 'watch', watch: 'silence', silence: 'default' };

export const tnOf = r => (r && S.tn[key(r)]) || 'default';
export function tnMark(r) {
  const m = tnOf(r); if (m === 'default') return '';
  return `<svg class="tiny tn-mark ${m}" role="img" aria-label="${m === 'watch' ? 'Watching: notifies for every message' : 'Notifications silenced'}"><title>${m === 'watch' ? 'Watching' : 'Notifications silenced'}</title><use href="#${TN[m].icon}"/></svg>`;
}
function renderBell() {
  const r = S.rows[S.sel];
  if (r && !r.sid && S.shown && key(r) === key(S.shown)) renderToolbar(r);
}
export async function loadThreadNotify() {
  const before = JSON.stringify(S.tn);
  try { S.tn = (await invoke('thread_notify_list')) || {}; } catch { return; }
  if (started && JSON.stringify(S.tn) !== before) { renderList(); renderBell(); }
}
export function notifyItems(r) {
  return ['watch', 'default', 'silence'].map(mode => ({
    label: TN[mode].name, icon: TN[mode].icon.slice(2), hint: TN[mode].what,
    checked: mode === tnOf(r), run: () => setThreadNotify(mode, [r]),
  }));
}
// No mode: the next one after the first conversation's (default, watch, silence, default …).
// A fast second press means the mode after the first one, so it waits for the same conversation.
const notifying = new Map();
export function setThreadNotify(mode, list = targets().filter(r => !r.sid)) {
  const keys = list.map(key), before = keys.map(k => notifying.get(k)).filter(Boolean);
  if (before.length) toast('Still working…');
  const change = Promise.all(before).then(() => changeNotify(mode, list)).catch(e => plainError(e, 'change notifications'))
    .finally(() => { for (const k of keys) if (notifying.get(k) === change) notifying.delete(k); });
  for (const k of keys) notifying.set(k, change);
  return change;
}
async function changeNotify(mode, list) {
  if (!list.length) return;
  const m = mode || TN_NEXT[tnOf(list[0])];
  list = list.filter(r => tnOf(r) !== m);
  if (!list.length) return;
  const prev = list.map(r => ({ r, mode: tnOf(r) }));
  let res;
  try { res = await Promise.all(list.map(r => invoke('set_thread_notify', { account: r.account, id: r.id, mode: m }))); }
  catch (e) { return plainError(e, 'change notifications'); }
  for (const r of list) { if (m === 'default') delete S.tn[key(r)]; else S.tn[key(r)] = m; }
  pushUndo({ kind: 'notify', prev }); S.picked.clear();
  renderList(); renderBell();
  // A paired Mac sets it here and on the host Mac. If the host did not answer, this Mac still has it.
  const miss = (res || []).find(x => x && x.host && !x.host.ok);
  const host = miss ? ` Set on this Mac only: ${esc(miss.host.name)} did not get it.` : '';
  offerUndo(`${TN[m].toast}${list.length > 1 ? ` (${list.length})` : ''}.${host}`, miss ? 8000 : 5000);
}

// ---------- unsubscribe ----------
let unsubscribing = false;

// Delivery can finish after the reader has moved on. Archive only the original
// conversation, without changing the current selection or taking over its reader.
async function finishUnsubscribe(original, notice) {
  const r = S.rows.find(row => key(row) === key(original)) || original;
  if (!has(r, 'INBOX') || has(r, 'TRASH')) return toast(notice, 5000);
  try {
    await apply(r, { remove: ['INBOX'] });
    pushUndo({ kind: 'done', done: [{ r, undo: { add: ['INBOX'] } }] });
    toast(`${notice} <button type="button" data-undo>Return to inbox</button>`, 5000);
    if (rowsReady() && S.rows.includes(r) && leavesView('done')) dropRows([r]);
    else load(true);
  } catch (e) { failedChange(e, 'mark this conversation done'); }
}

export async function unsubscribe() {
  const t = S.shown, [r] = targets();
  if (unsubscribing || S.compose || S.taking || S.pendingSend || S.picked.size || !t || !r || key(t) !== key(r)) return;
  const source = t.messages.findLast(m => m.listUnsubscribe);
  if (!source) return toast('This sender gives no unsubscribe link.');
  const args = { account: t.account, id: t.id };
  const current = () => !S.compose && !S.taking && !S.pendingSend && !S.picked.size &&
    S.shown && key(S.shown) === key(t) && targets().some(row => key(row) === key(t)) &&
    S.shown.messages.length === t.messages.length && t.messages.every((m, i) => S.shown.messages[i].id === m.id);
  unsubscribing = true;
  try {
    let plan = await invoke('unsubscribe_plan', args);
    let review = plan.review, notice = '';
    while (plan) {
      if (!current()) return conversationChanged();
      const { method } = plan;
      const request = { ...args, method, review };
      let result;
      try {
        if (method === 'page') {
          // Fetch the checked URL first so Open runs in the tap that approved it.
          result = await invoke('unsubscribe', request);
          if (!result.changed) {
            if (!current()) return conversationChanged();
            if (!await askUnsubscribePage(result.url, source, notice)) return;
            if (!current()) return conversationChanged();
            await invoke('open_link', { url: result.url });
            return toast('Opened the unsubscribe page. Finish unsubscribing there.', 5000);
          }
        } else {
          const email = method === 'email';
          const question = email
            ? { title: 'Send this unsubscribe email?', text: notice, message: plan, yes: 'Send email' }
            : { title: `Unsubscribe at ${plan.host}?`, text: [notice, 'Mailview will send a one-click request to this site.'].filter(Boolean).join(' '), yes: 'Unsubscribe' };
          if (!await ask(question)) return;
          if (!current()) return conversationChanged();
          toast('Unsubscribing…', 0);
          if (email) {
            const sendId = crypto.randomUUID();
            result = await queueReviewedSend({ account: t.account, from: plan.from, sendId },
              () => invoke('unsubscribe', { ...request, sendId }),
              () => finishUnsubscribe(r, 'Unsubscribe email sent'));
            if (result.cancelled) return toast('Send cancelled');
            if (result.alreadySent) return toast('Already sent.');
          } else result = await invoke('unsubscribe', request);
        }
      } catch (e) {
        if (!plan.next || (method === 'email' && lostReply(reasonOf(e)))) throw e;
        notice = method === 'email' ? 'Couldn’t queue the email.' : 'One-click unsubscribe failed.';
        toast(''); plan = plan.next; continue;
      }
      if (result.changed) {
        plan = result.changed; review = plan.review;
        notice = 'The unsubscribe details changed. Check them again.';
        toast(''); continue;
      }
      if (method === 'one-click') await finishUnsubscribe(r, `${esc(plan.host)} accepted the unsubscribe request.`);
      return;
    }
  } catch (e) { plainError(e, 'unsubscribe'); }
  finally { unsubscribing = false; }
}

export function initActions() {
  bindOverlay($('#when'), closeWhen);
  bindOverlay($('#labels'), closeLabels);
  for (const box of [$('#settings'), $('#help')]) bindOverlay(box, () => hideOverlay(box));
  $('#wInput').oninput = $('#wDate').oninput = previewWhen;
  $('#wForm').onsubmit = e => { e.preventDefault(); pickWhen(W.at); };
  $('#wPick').onclick = () => {
    const field = $('#wDate'), native = field.hidden;
    setDateMode(native);
    if (!native) return $('#wInput').focus();
    const now = new Date();
    field.min = new Date(now - now.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    field.focus(); field.showPicker?.();
  };
  $('#when').addEventListener('keydown', whenKey);
  $('#wList').onclick = e => { const li = e.target.closest('li'); if (li) pickWhen(W.items[+li.dataset.i][1]); };

  S.labels = {};
  $('#lInput').oninput = renderLabels;
  $('#lInput').onkeydown = e => {
    if (e.isComposing) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); selectLabel(LB.sel + (e.key === 'ArrowDown' ? 1 : -1)); }
    if (e.key === 'Enter') { e.preventDefault(); pickLabel(LB.sel); }
  };
  $('#lList').onclick = e => {
    const li = e.target.closest('li[data-i]');
    if (li) { e.preventDefault(); pickLabel(+li.dataset.i); }
  };
  S.tn = {};
}
