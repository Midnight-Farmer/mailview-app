// Mail list loading, rows, selection, swipes and pull gestures.
import { rollbackStamp, staleAfterReload, viewerAction } from './sync.js';
import { dragAxis, swipeAction } from './phone.js';
import { $, S, accountColor, announce, cursorRow, esc, fmtDate, fmtWhen, has, idle, invoke, key, phone, shortAcct } from './state.js';
import { dismissGuide, hiddenAll, phoneActions, renderTabs, syncTimer } from './shell.js';
import { fetchThread, invalidate, setReading, show, warmUnread } from './thread.js';
import { act, closeLabels, closeWhen, plainError, scheduledRows, snoozeTargets, tnMark, tnOf } from './actions.js';
import { screens } from './composer.js';
import { settingsReady } from './settings.js';
import { icon, returnFocus } from './widgets.js';
import { rowActions } from './toolbar.js';

export function togglePick(i) {
  if (!rowsReady() || !S.rows[i] || S.rows[i].sid) return;
  const k = key(S.rows[i]);
  if (S.picked.has(k)) S.picked.delete(k); else S.picked.add(k);
  updateRow(i); phoneActions();
}

// ---------- list ----------
let seq = 0;
export const CACHED_VIEWS = ['inbox', 'starred', 'sent', 'snoozed', 'scheduled', 'waiting'];
function merge(a, b) {
  const m = new Map(); for (const r of [...a, ...b]) if (!m.has(key(r))) m.set(key(r), r);
  return [...m.values()].sort((x, y) => y.date - x.date);
}

let stamps = {};

export let started = false;

function showSkeletons() {
  const box = $('#listLoading');
  if (!box.childElementCount) {
    box.innerHTML = `<div class="skeleton-row"><span class="skel"></span><span class="skel"></span>
      <span class="skel"></span><span class="skel"></span><span class="skel"></span></div>`.repeat(8);
  }
  $('#empty').hidden = true;
  box.hidden = false;
}

let waiting;
function ready() {
  if (!waiting) return;
  clearTimeout(waiting);
  waiting = 0;
  if (!$('#listLoading').hidden) $('#listLoading').hidden = true;
  listBox.removeAttribute('aria-busy');
}

// Each visit gets a distinct identity, even for Inbox → Sent → Inbox.
let scope, cancelListTouch;
export const mailScope = () => scope;
const sameScope = () => scope && scope.filter === S.filter && scope.view === S.view && scope.q === S.q && scope.qMode === S.qMode;
export const rowsReady = () => !!scope?.loaded && sameScope();

// A notification may arrive before startup or a search has returned any
// rows. Keep the latest request through Retry, but not through a new visit.
export function whenRowsReady(open) {
  if (rowsReady()) return open();
  beginListScope();
  scope.pendingOpen = open;
}

export function beginListScope() {
  if (sameScope()) return;
  const { filter, view, q, qMode } = S;
  const first = !scope;
  scope = { filter, view, q, qMode, loaded: false };
  if (first) return;

  // Revoke the old targets synchronously, before even the search debounce.
  cancelListTouch();
  ready();
  const hadRows = !!S.rows.length;
  S.rows = [];
  S.sel = 0;
  S.kept = '';
  S.picked.clear();
  if (!$('#labels').hidden) closeLabels();
  if (!$('#when').hidden && $('#composer').hidden) closeWhen();
  if (S.reading) setReading(false);
  if (!phone() && hadRows) show();
  listBox.replaceChildren();
  nodes.clear();
  leaving.clear();
  $('#empty').hidden = true;
  $('#viewCount').hidden = true;
  phoneActions();
}

export async function load(keep = true, accounts = null) {
  beginListScope();
  const current = scope, my = ++seq;
  if (!current.loaded) {
    keep = false;
    clearTimeout(waiting);
    $('#empty').hidden = true;
    listBox.setAttribute('aria-busy', 'true');
    waiting = setTimeout(showSkeletons, 150);
  }
  try {
    let rows;
    if (accounts) {
      [rows] = await Promise.all([invoke('list', { view: S.view, account: S.filter, q: '' }), accounts]);
    } else if (S.q && S.qMode === 'local') rows = await invoke('search_local', { q: S.q, account: S.filter });
    else if (S.q) {
      const [remote, local] = await Promise.all([
        invoke('list', { view: S.view, account: S.filter, q: S.q }),
        invoke('search_local', { q: S.q, account: S.filter }).catch(() => []),
      ]);
      rows = merge(remote, local);
    } else if (S.view === 'scheduled') rows = await scheduledRows();
    else rows = await invoke('list', { view: S.view, account: S.filter, q: '' });
    await settingsReady;
    if (accounts) started = true; // Also when a search has already replaced this first list.
    if (my !== seq || scope !== current) return;
    ready();
    const open = S.rows[S.sel], selKey = open && key(open);
    const newest = keep && S.view === 'inbox' && !S.q && S.rows[0] ? S.rows.reduce((n, r) => Math.max(n, r.date), 0) : Infinity;
    if (S.view === 'inbox' && !S.q) {
      S.rowsAll = S.filter === 'all' ? rows : (S.rowsAll || []).filter(r => r.account !== S.filter).concat(rows);
    }
    // "All inboxes" leaves out hidden accounts. A search covers every account.
    const hidden = new Set(hiddenAll());
    S.rows = S.filter === 'all' && !S.q && hidden.size ? rows.filter(r => !hidden.has(r.account.toLowerCase())) : rows;
    const fresh = S.rows.filter(r => r.date > newest && has(r, 'UNREAD'));
    if (fresh.length) announce(fresh.length > 1 ? `${fresh.length} new conversations` : `New mail from ${sender(fresh[0])}: ${fresh[0].subject}`);
    if (keep && selKey) {
      const i = S.rows.findIndex(r => key(r) === selKey);
      S.kept = '';
      if (i >= 0) S.sel = i;
      else if (phone() && S.reading) {
        // Opened from a chat or a notification, or archived elsewhere: do not close it on
        // the reader, and do not let the buttons act on another row. It leaves with Back.
        S.sel = Math.min(S.sel, S.rows.length); S.kept = selKey;
        S.rows = [...S.rows.slice(0, S.sel), open, ...S.rows.slice(S.sel)];
      }
    }
    if (S.picked.size) {
      const picked = new Set(S.rows.map(key).filter(k => S.picked.has(k)));
      // A picker holds its original targets. Never submit for a selection that changed.
      if (picked.size !== S.picked.size) {
        if (!$('#labels').hidden) closeLabels();
        if (!$('#when').hidden && $('#composer').hidden) closeWhen();
      }
      S.picked = picked;
    }
    S.sel = Math.max(0, Math.min(S.sel, S.rows.length - 1));
    // A thread opened once used to keep its old messages. Drop that body when the row changed.
    const now = S.rows[S.sel];
    const nowKey = now && !now.sid ? key(now) : '';
    const prevStamp = nowKey && Object.prototype.hasOwnProperty.call(stamps, nowKey) ? stamps[nowKey] : undefined;
    const noted = staleAfterReload(stamps, S.rows);
    stamps = noted.seen;
    noted.stale.forEach(invalidate);
    current.loaded = true;
    renderList(keep); renderTabs(true);
    if (!keep && S.qMode === 'gmail') returnFocus(); // Enter took the focus out of the search field.
    if (accounts && phone() && !S.reading) idle(screens);
    if (current.pendingOpen) {
      const open = current.pendingOpen;
      delete current.pendingOpen;
      return open();
    }
    if (phone() && !S.reading) {
      if (!keep || noted.stale.length || S.rows[0] && !S.cache.has(key(S.rows[0]))) idle(warmUnread);
      return;
    }
    if (keep && !now && $('#thread .placeholder')) return;
    const openKey = S.shown && S.shown.id ? `${S.shown.account}|${S.shown.id}` : '';
    const action = viewerAction(keep, selKey || '', nowKey, noted.stale, openKey);
    if (action === 'skip') return;
    return show({
      preserve: action === 'refresh',
      onFail: action === 'refresh' ? () => { stamps = rollbackStamp(stamps, nowKey, prevStamp); } : null,
    });
  } catch (e) {
    if (my !== seq || scope !== current) return;
    ready();
    if (accounts) renderTabs();
    const what = S.q ? 'search mail' : S.view === 'inbox' ? 'load your inbox' : 'load mail';
    if (current.loaded) return plainError(e, what, () => load(keep));
    const box = $('#empty');
    box.hidden = false;
    box.innerHTML = `<strong>Couldn’t ${what}.</strong>Check your connection and try again.<div><button class="btn">Retry</button></div>`;
    box.querySelector('button').onclick = accounts ? start : () => load(keep);
  }
}
// Initials from the newest sender's name.
function initials(name) {
  const n = String(name || '').replace(/<.*$/, '').replace(/["()]/g, '').trim();
  const w = n.split(/[\s.@_-]+/).filter(x => /^[\p{L}\p{N}]/u.test(x));
  return ((w[0]?.[0] || '?') + (w.length > 1 ? w[w.length - 1][0] : '')).toUpperCase();
}
export const avatar = name => `<span class="av">${esc(initials(name))}</span>`;

// Cached rows already contain display names. Scheduled messages can still contain raw addresses.
function sender(r) {
  const outgoing = !S.q && (S.view === 'sent' || S.view === 'drafts') || has(r, 'DRAFT') && !has(r, 'SENT') && r.count === 1;
  const encoded = outgoing && r.labels?.find(l => l.startsWith('_TO:'))?.slice(4);
  let to = '';
  if (encoded) {
    try { to = decodeURIComponent(encoded); }
    catch { /* Cached mail may have an invalid recipient label. Use the sender. */ }
  }
  const raw = to || r.from || '';
  const names = raw.replace(/(^|^To |,\s*)<([^>]+)>/g, '$1$2').replace(/<[^>]*>|"|@[^\s,<>]+/g, '').replace(/\s+,/g, ',').trim();
  return to ? `To ${names}` : names;
}
// Date groups for the list: Today, Yesterday, This week, This month, then month names.
const monthName = new Intl.DateTimeFormat([], { month: 'long', timeZone: 'UTC' });
const monthYear = new Intl.DateTimeFormat([], { month: 'long', year: 'numeric', timeZone: 'UTC' });
function dayGroup(ms) {
  const d = new Date(ms), now = new Date(), day = 864e5;
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (ms >= start) return 'Today';
  if (ms >= start - day) return 'Yesterday';
  if (ms >= start - 6 * day) return 'This week';
  if (d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth()) return 'This month';
  return (d.getFullYear() === now.getFullYear() ? monthName : monthYear).format(Date.UTC(d.getFullYear(), d.getMonth()));
}
const GROUPED = () => !S.q && !['snoozed', 'scheduled', 'waiting'].includes(S.view);
function rowHtml(r, i) {
  const cls = ['row', has(r, 'UNREAD') && 'unread', cursorRow(i) && 'sel', S.picked.has(key(r)) && 'picked'].filter(Boolean).join(' ');
  const date = S.q ? fmtDate(r.date)
    : S.view === 'snoozed' ? `<svg class="tiny"><use href="#i-clock"/></svg>${fmtWhen(r.date)}`
    : S.view === 'scheduled' ? `<svg class="tiny"><use href="#i-later"/></svg>${fmtWhen(r.date)}`
    : S.view === 'waiting' ? `<svg class="tiny"><use href="#i-wait"/></svg>${Math.max(1, Math.round((Date.now() - r.date) / 864e5))}d` : fmtDate(r.date);
  const star = has(r, 'STARRED'), name = sender(r), display = esc(name);
  const marks = (has(r, '_LAST_SENT') && !r.sid ? `<span role="img" aria-label="You wrote last" data-tip="You wrote last">${icon('reply')}</span>` : '')
    + (has(r, '_ATT') ? `<span role="img" aria-label="Has attachments" data-tip="Has attachments">${icon('clip')}</span>` : '')
    + (r.sid ? '' : tnMark(r))
    + (star ? `<span role="img" aria-label="Starred" data-tip="Starred">${icon('star', 'star')}</span>` : '');
  const writer = S.view === 'drafts' && r.labels?.find(l => l.startsWith('_DRAFT_BY:'))?.slice(10);
  const active = S.sel === i, tab = active ? '0' : '-1';
  const acts = r.sid || phone() ? '' : `<span class="row-acts">
    <button class="icon-btn" tabindex="${tab}" data-ract="done" data-tip="Done" data-key="e" aria-label="Done">${icon('done')}</button>
    <button class="icon-btn" tabindex="${tab}" data-ract="snooze" data-tip="Snooze" data-key="h" aria-label="Snooze">${icon('clock')}</button>
    <button class="icon-btn" tabindex="${tab}" data-ract="star" data-tip="${star ? 'Unstar' : 'Star'}" data-key="s" aria-label="Star" aria-pressed="${star}">${icon('star')}</button></span>`;
  const acct = esc(r.account);
  const badge = S.accounts.length > 1 ? `<span class="acct" role="img" aria-label="${acct}" data-tip="${acct}" style="background:${esc(accountColor(r.account))}"></span>` : '';
  const face = `<span class="initials">${esc(initials(name.slice(name.lastIndexOf(',') + 1).trim().replace(/^To /, '')))}</span>${badge}`;
  const av = r.sid ? `<span class="av">${face}</span>` : `<button class="av" tabindex="${tab}" aria-label="Select ${display}" data-tip="Select conversation" data-key="x" aria-pressed="${S.picked.has(key(r))}">${face}${icon('done')}</button>`;
  const short = phone() && badge && (S.q || S.filter === 'all') && shortAcct(r.account);
  // If the domain suffix distinguishes two inboxes, truncate on the left.
  const mailbox = short ? `<span class="row-mailbox" aria-label="${acct}"${short === r.account ? ' dir="rtl"' : ''}><bdi>${esc(short)}</bdi></span>` : '';
  return `<li class="${cls}" data-i="${i}"${cursorRow(i) ? ' aria-current="true"' : ''}>
    <button class="row-open" tabindex="${tab}">${has(r, 'UNREAD') ? '<span class="vh">Unread</span>' : ''}
      <span class="from" dir="auto">${writer ? `<span class="draft-writer">Drafted by <bdi>${esc(writer)}</bdi> · </span>` : ''}${display}${r.count > 1 ? `<span class="count">${r.count}</span>` : ''}</span>
      <span class="date">${marks}${date}</span>
      <span class="subj" dir="auto">${esc(r.subject)}</span>
      <span class="snip" dir="auto">${esc(r.snippet)}</span>${mailbox}
    </button>${av}${acts}</li>`;
}

export let listBox;
let start;
let nodes = new Map(), layout = '';
function setCursor(el, i) {
  const active = i === S.sel;
  if (el.active === active) return;
  el.active = active;
  for (const b of el.querySelectorAll('button')) b.tabIndex = active ? 0 : -1;
  const current = cursorRow(i);
  el.classList.toggle('sel', current);
  if (current) el.setAttribute('aria-current', 'true');
  else el.removeAttribute('aria-current');
}

// Include just the values that affect a row. Don't format dates, build markup or
// touch the DOM again for unchanged messages. Label arrays can change in place.
function rowNode(r, i, old) {
  const labels = (r.labels || []).join(' '), notify = tnOf(r), prev = old?.row;
  if (prev && prev.subject === r.subject && prev.from === r.from && prev.snippet === r.snippet &&
      prev.count === r.count && prev.date === r.date && old.labels === labels && old.notify === notify) {
    old.row = r;
    if (+old.dataset.i !== i) old.dataset.i = i;
    setCursor(old, i);
    const picked = S.picked.has(key(r));
    if (old.classList.contains('picked') !== picked) {
      old.classList.toggle('picked', picked);
      if (!r.sid) old.querySelector('.av').setAttribute('aria-pressed', String(picked));
    }
    return old;
  }
  const tpl = document.createElement('template');
  tpl.innerHTML = rowHtml(r, i);
  const el = tpl.content.firstElementChild;
  Object.assign(el, { row: r, labels, notify, active: i === S.sel });
  return el;
}

const emptyViews = {
  inbox: ['Inbox zero', 'You’re all caught up.'],
  snoozed: ['Nothing snoozed', 'Snooze a conversation to bring it back to your inbox later.'],
  scheduled: ['Nothing scheduled', 'Choose Send later while writing to schedule a message.'],
  waiting: ['No replies due', 'Conversations you started that still need a reply will appear here.'],
  drafts: ['No drafts', 'Messages you start and save will appear here.'],
  sent: ['No sent mail', 'Messages you send will appear here.'],
  done: ['Nothing marked done', 'Mark a conversation done to move it out of your inbox.'],
  all: ['No mail yet', 'Incoming and archived mail will appear here.'],
};
const windowDrawing = `<svg class="inbox-zero" viewBox="0 0 120 78" aria-hidden="true">
  <path d="M5 68h110M29 68V10h62v58M33 64V14h54v50H33Z"/>
  <path d="M29 10 12 4v57l17 7m62-58 17-6v57l-17 7M25 37v6m70-6v6"/>
  <circle cx="70" cy="29" r="6"/>
  <path d="M33 47c16-11 27-8 42 3l12 8M33 56c19-2 29-13 54-13M37 26q4-1 7 3 1-4 6-5m1 9q3-1 5 2 1-3 4-3"/>
</svg>`;

function emptyState() {
  if (!S.accounts.length) return '<strong>No accounts yet</strong>Add an account to see your mail.';
  if (S.q) return S.qMode === 'gmail'
    ? '<strong>No results</strong>Try fewer words or remove a search filter.'
    : '<strong>No local matches</strong><button type="submit" form="searchForm" class="btn">Search all of Gmail</button>';
  const [title, hint] = emptyViews[S.view] || ['No conversations', 'Mail with this label will appear here.'];
  return `${S.view === 'inbox' ? windowDrawing : ''}<strong>${title}</strong>${hint}`;
}

// Keep every sticky date header, the cursor (also the keyboard tab stop), the
// focused row and a screenful of overscan. Gaps occupy exactly the space of
// unmounted rows.
let groups = [], first = 0, end = 0, paintedAt = 0, paintedCount = 0, paintedDay = '';
function visibleRows() {
  const style = getComputedStyle(listBox);
  const height = parseFloat(style.getPropertyValue('--row-height'));
  const header = parseFloat(style.getPropertyValue('--group-height'));
  // The first row below the sticky header, not one that the header covers.
  let y = listBox.scrollTop + (groups[0]?.name ? header : 0), index = 0;
  for (const g of groups) {
    if (!g.name || g.start * height > y) break;
    y -= header;
    index = g.start;
  }
  index = Math.max(index, Math.floor(y / height));
  return { index: Math.max(0, Math.min(index, S.rows.length - 1)), count: Math.ceil(listBox.clientHeight / height) };
}

function scrollWindow() {
  if (!rowsReady() || S.rows.length <= 60) return;
  // After midnight every date header changes.
  if (new Date().toDateString() !== paintedDay) return renderList();
  const { index, count } = visibleRows();
  // Follow row by row: several new rows in one task make a slow phone skip frames.
  if (index === paintedAt && count === paintedCount) return;
  paintRows(index, count, true, true);
}

const leaving = new Map();
function removeLeaving(id) {
  leaving.get(id)?.remove();
  leaving.delete(id);
}

let unread = 0;
function showUnread() {
  const badge = $('#viewCount');
  const text = unread ? `${S.q ? '· ' : ''}${unread} unread` : '';
  if (S.q) {
    const view = $('#view'), scope = $('#scopeResults');
    const n = S.rows.length, title = `${n} result${n === 1 ? '' : 's'}`;
    const summary = text ? `${title} ${text}` : title;
    if (view.textContent !== title) view.textContent = title;
    if (scope.textContent !== summary) { scope.textContent = summary; announce(summary.replace(' · ', ', ')); }
  }
  if (badge.hidden === !!unread) badge.hidden = !unread;
  if (badge.textContent !== text) badge.textContent = text;
}

export function renderList(keep = true) {
  if (!rowsReady()) return;
  const empty = $('#empty');
  if (!S.accounts.length || !S.rows.length) {
    empty.innerHTML = emptyState();
    empty.hidden = false;
  } else if (!empty.hidden) empty.hidden = true;
  const grouped = GROUPED();
  paintedDay = new Date().toDateString();
  const stamp = `${phone()}|${paintedDay}|${S.q ? 'search' : S.view}|${S.filter}|${S.accounts.map(a => a.email + a.color)}`;
  const reuse = layout === stamp;
  layout = stamp;
  const anchor = keep && listBox.scrollTop > 0 && nodes.size ? listBox.querySelector(`.row[data-i="${visibleRows().index}"]`) : null;
  const top = anchor?.getBoundingClientRect().top;
  groups = [];
  unread = 0;
  for (const [i, r] of S.rows.entries()) {
    if (has(r, 'UNREAD')) unread++;
    const name = grouped ? dayGroup(r.date) : '';
    if (name !== groups.at(-1)?.name) groups.push({ start: i, name });
  }
  showUnread();
  if (!keep) listBox.scrollTop = 0;
  const { index, count } = visibleRows();
  const moved = anchor ? S.rows.findIndex(r => key(r) === key(anchor.row)) : -1;
  paintRows(moved < 0 ? index : moved, count, reuse, keep);
  if (moved >= 0) {
    const delta = nodes.get(key(anchor.row)).getBoundingClientRect().top - top;
    if (delta) listBox.scrollTop += delta;
  }
  phoneActions();
}

function paintRows(index, count, reuse, keep) {
  const next = new Map(), n = S.rows.length;
  paintedAt = index; paintedCount = count;
  first = n <= 60 ? 0 : Math.max(0, index - count);
  end = n <= 60 ? n : Math.min(n, index + count * 2 + 1);
  const focused = document.activeElement;
  const restore = listBox.contains(focused) && focused !== listBox;
  const held = restore ? key(focused.closest('.row').row) : '';
  const keepers = [S.sel, held ? S.rows.findIndex(r => key(r) === held) : -1];
  for (const [j, { name, start }] of groups.entries()) {
    const stop = groups[j + 1]?.start ?? n;
    if (name) {
      const k = 'group:' + name;
      let head = nodes.get(k);
      if (!head) { head = document.createElement('li'); head.className = 'grp'; head.textContent = name; }
      next.set(k, head);
    }
    let i = start;
    while (i < stop) {
      if (!keepers.includes(i) && (i < first || i >= end)) {
        const later = keepers.filter(k => k > i);
        const to = Math.min(stop, i < first ? first : n, ...later);
        const k = `gap:${j}:${later.length}:${i < first}`;
        const gap = nodes.get(k) || document.createElement('li');
        if (gap.count !== to - i) {
          gap.setAttribute('aria-hidden', 'true');
          gap.count = to - i;
          gap.style.height = `calc(${gap.count} * var(--row-height))`;
        }
        next.set(k, gap);
        i = to;
      } else {
        const r = S.rows[i], id = key(r);
        const el = rowNode(r, i, reuse && nodes.get(id));
        if (el.ariaPosInSet !== String(i + 1)) el.ariaPosInSet = i + 1;
        if (el.ariaSetSize !== String(n)) el.ariaSetSize = n;
        next.set(id, el);
        i++;
      }
    }
  }
  for (const id of leaving.keys()) if (!keep || next.has(id)) removeLeaving(id);
  for (const [k, el] of nodes) if (next.get(k) !== el) el.remove();
  let cursor = listBox.firstElementChild;
  for (const el of next.values()) {
    if (leaving.size) while (cursor?.inert) cursor = cursor.nextElementSibling;
    if (cursor === el) cursor = cursor.nextElementSibling;
    else listBox.insertBefore(el, cursor);
  }
  nodes = next;
  if (restore && document.activeElement !== focused) focusCurrent();
}
export function updateRow(i) {
  const r = S.rows[i]; if (!r) return;
  const id = key(r), old = nodes.get(id); if (!old) return;
  const el = rowNode(r, i, old);
  if (el !== old) {
    if (has(r, 'UNREAD') !== old.classList.contains('unread')) {
      unread += has(r, 'UNREAD') ? 1 : -1;
      showUnread();
      if (S.picked.has(id)) phoneActions();
    }
    const restore = old.contains(document.activeElement);
    el.ariaPosInSet = i + 1;
    el.ariaSetSize = S.rows.length;
    old.replaceWith(el); nodes.set(id, el);
    if (restore) focusCurrent();
  }
}
// Tab cycles inboxes after cursor navigation, but remains native for someone
// who reached the same control by tabbing through the interface.
let keyboardCursor = false;
export const cursorFocused = () => keyboardCursor && document.activeElement?.matches('.row-open');
function focusCurrent() {
  const r = S.rows[S.sel];
  const el = r && nodes.get(key(r));
  if (el && !(phone() && S.reading)) {
    const keyboard = keyboardCursor;
    el.firstElementChild.focus({ preventScroll: true });
    keyboardCursor = keyboard;
  }
  return el;
}
function moveCursor(i, extend) {
  const prev = S.sel;
  S.sel = Math.max(0, Math.min(i, S.rows.length - 1));
  const previous = S.rows[prev];
  const picking = extend && !S.rows[S.sel].sid;
  if (picking) { S.picked.add(key(previous)); S.picked.add(key(S.rows[S.sel])); }
  if (prev !== S.sel) {
    const old = previous && nodes.get(key(previous));
    if (picking) updateRow(prev);
    else if (old) setCursor(old, prev);
  }
  if (!nodes.has(key(S.rows[S.sel]))) renderList();
  else updateRow(S.sel);
  if (picking) phoneActions();
}
export function select(i, extend = false) {
  if (!rowsReady() || !S.rows.length) return;
  moveCursor(i, extend);
  keyboardCursor = true;
  focusCurrent()?.scrollIntoView({ block: 'nearest' });
  show();
}

export function dropRows(list) {
  const gone = new Map();
  for (const row of list) {
    const id = key(row);
    gone.set(id, nodes.get(id));
  }
  const selected = S.rows[S.sel];
  const restore = !!document.activeElement.closest('#list, #thread, #readerBar, #phoneActions, #pickHeader');
  if (phone() && S.reading && selected && gone.has(key(selected))) setReading(false);
  if (!phone() && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    // Retire these nodes immediately from selection and reconciliation. Only their
    // visual slots survive until the exit finishes, even during another sync.
    for (const [id, el] of gone) {
      if (!el) continue;
      nodes.delete(id);
      leaving.set(id, el);
      el.inert = true;
      el.removeAttribute('data-i');
      el.removeAttribute('aria-current');
      el.classList.remove('sel', 'picked');
      el.classList.add('departing');
    }
    setTimeout(() => {
      // Undo and a second Done can happen during the same exit.
      for (const [id, el] of gone) if (leaving.get(id) === el) removeLeaving(id);
    }, 160);
  }
  const previous = S.rows;
  S.rows = previous.filter(r => !gone.has(key(r)));
  if (S.rowsAll && (S.view !== 'drafts' || S.q)) {
    S.rowsAll = S.rowsAll === previous ? S.rows : S.rowsAll.filter(r => !gone.has(key(r)));
  }
  S.sel = S.rows.includes(selected) ? S.rows.indexOf(selected) : Math.max(0, Math.min(S.sel, S.rows.length - 1));
  renderList();
  if (restore) { focusCurrent(); returnFocus(); }
  show(); renderTabs(true);
}

// Wait for the axis before taking over a touch. Native vertical scrolling
// wins everywhere except a downward pull that started at the very top.
let heldRow = null;
// Both the feedback and the final touch use the same sample. A flick expires
// when the finger stops, and moving back towards the origin disarms the swipe.
function sampleSwipe(d, point, time) {
  const dx = point.clientX - d.x;
  if (dx !== d.dx) {
    const delta = dx - d.dx;
    d.reversing = delta * dx < 0;
    d.velocity = delta / Math.max(1, time - d.time);
    d.time = time;
    d.dx = dx;
  }
  if (d.reversing || Math.abs(point.clientY - d.y) > Math.abs(dx)) return null;
  const id = swipeAction(dx, time - d.time > 100 ? 0 : d.velocity, d.width, d.primary.id === 'undone');
  if (!id) return null;
  return id === 'snooze' ? d.snooze : d.primary;
}

export function touchList(box, refresh) {
  const mail = box === listBox, hint = $('#swipeHint');
  let drag;
  if (mail) cancelListTouch = () => finish(false);
  box.addEventListener('touchstart', e => {
    if (drag) finish(false);
    heldRow = null;
    if (!phone() || e.touches.length !== 1 || e.touches[0].clientX < 24) return;
    const { clientX: x, clientY: y } = e.touches[0];
    const row = mail && rowsReady() && e.target.closest('.row');
    drag = { x, y, row, top: box.scrollTop <= 0, dx: 0, dy: 0, velocity: 0, time: e.timeStamp };
    if (row && !row.row.sid) drag.timer = setTimeout(() => {
      if (!row.isConnected) return;
      heldRow = row; drag.axis = 'hold'; togglePick(+row.dataset.i);
    }, 480);
  }, { passive: true });
  box.addEventListener('touchmove', e => {
    const d = drag; if (!d || d.axis === 'hold') return;
    const dx = e.touches[0].clientX - d.x, dy = e.touches[0].clientY - d.y;
    if (!d.axis) {
      const axis = dragAxis(dx, dy); if (!axis) return;
      clearTimeout(d.timer);
      if (mail && !$('#pickHeader').hidden) { drag = null; return; }
      if (axis === 'y' && d.top && dy > 0 && !syncTimer) d.axis = 'pull';
      else if (axis === 'x' && d.row && !d.row.row.sid && d.row.isConnected) {
        d.target = d.row.row;
        const actions = rowActions(d.target);
        d.primary = actions.find(a => a.id === 'done' || a.id === 'undone');
        d.snooze = actions.find(a => a.id === 'snooze');
        if (!d.primary || (dx < 0 && !d.snooze)) { drag = null; return; }
        d.axis = 'swipe';
        const rect = d.row.getBoundingClientRect();
        d.width = rect.width;
        hint.style.top = rect.top - box.parentElement.getBoundingClientRect().top + 'px';
        hint.style.height = rect.height + 'px'; hint.hidden = false;
        d.row.classList.add('swiping');
      } else { drag = null; return; }
    }
    if (d.axis === 'swipe' && (Math.abs(dy) > Math.abs(dx) || (dx < 0 && !d.snooze))) return finish(false);
    if (e.cancelable) e.preventDefault();
    if (d.axis === 'pull') {
      d.dy = dy;
      box.style.transform = `translateY(${Math.min(56, Math.max(0, dy / 2))}px)`;
      box.parentElement.dataset.pull = dy > 78 ? 'Release to refresh' : 'Pull to refresh';
    } else {
      const point = e.touches[0], action = sampleSwipe(d, point, e.timeStamp);
      paintSwipe(d, action);
      d.row.style.transform = `translateX(${dx}px)`;
      clearTimeout(d.flick);
      if (action && !swipeAction(dx, 0, d.width, d.primary.id === 'undone')) {
        d.flick = setTimeout(() => paintSwipe(d, sampleSwipe(d, point, d.time + 101)), 101);
      }
    }
  }, { passive: false });
  function paintSwipe(d, action) {
    const right = d.dx >= 0;
    if (right === d.right && action === d.action) return;
    d.right = right; d.action = action;
    const offered = right ? d.primary : d.snooze;
    const label = !action ? offered.label : action.id === 'done' ? 'Release for Done' : `Release to ${action.label.toLowerCase()}`;
    hint.classList.toggle('left', !right);
    hint.classList.toggle('commit', !!action);
    hint.innerHTML = `${icon(offered.icon)}<span>${esc(label)}</span>`;
  }
  function finish(commit, event) {
    const d = drag; if (!d) return;
    clearTimeout(d.timer); drag = null;
    if (!d.axis) return;
    if (event?.cancelable) event.preventDefault();
    if (d.axis === 'pull') {
      delete box.parentElement.dataset.pull; box.style.transform = '';
      if (commit && d.dy > 78) refresh();
    } else if (d.axis === 'swipe') {
      clearTimeout(d.flick);
      const action = commit && rowsReady() && d.row.isConnected && sampleSwipe(d, event.changedTouches[0], event.timeStamp);
      hint.hidden = true; d.row.classList.remove('swiping'); d.row.style.transform = '';
      if (!action) return;
      // A quiet sync may replace the row object without changing its markup.
      const current = d.target === d.row.row ? action : rowActions(d.row.row).find(a => a.id === action.id && a.label === action.label);
      if (!current) return;
      dismissGuide();
      current.run();
    }
  }
  box.addEventListener('touchend', e => finish(true, e), { passive: false });
  box.addEventListener('touchcancel', () => finish(false));
  box.addEventListener('contextmenu', e => { if (drag?.row) e.preventDefault(); });
}

export function initList(retry) {
  start = retry;
  listBox = $('#list');
  listBox.addEventListener('scroll', scrollWindow, { passive: true });
  new ResizeObserver(scrollWindow).observe(listBox);
  new MutationObserver(scrollWindow).observe(document.documentElement, { attributes: true, attributeFilter: ['data-density'] });

  listBox.addEventListener('focusin', () => { keyboardCursor = false; });
  listBox.addEventListener('click', e => {
    if (!rowsReady()) return;
    const r = e.target.closest('.row'); if (!r || r === heldRow) return;
    const ra = e.target.closest('[data-ract]');
    if (ra) {
      e.stopPropagation();
      if (ra.dataset.ract === 'snooze') snoozeTargets('snooze', [r.row]);
      else act(ra.dataset.ract, [r.row]);
      return;
    }
    if (!r.row.sid && e.shiftKey) { const a = Math.min(S.sel, +r.dataset.i), b = Math.max(S.sel, +r.dataset.i); for (let i = a; i <= b; i++) S.picked.add(key(S.rows[i])); renderList(); return; }
    if (!r.row.sid && (e.metaKey || e.ctrlKey || !$('#pickHeader').hidden || e.target.closest('.av'))) return togglePick(+r.dataset.i);
    if (phone()) {
      // A tap opens the reader without scrolling the list underneath it.
      $('#search').blur();
      moveCursor(+r.dataset.i, false);
    } else {
      select(+r.dataset.i);
      keyboardCursor = false;
    }
    setReading(true);
    if (!e.detail) $('#thread').focus({ preventScroll: true }); // By keyboard or screen reader: go on in the mail.
  });

  listBox.addEventListener('pointerdown', e => {
    keyboardCursor = false;
    const el = e.target.closest('.row');
    if (!phone() || !rowsReady() || !el || !$('#pickHeader').hidden || e.target.closest('.av')) return;
    const r = S.rows[+el.dataset.i];
    if (!r.sid && !S.cache.has(key(r))) fetchThread(r).catch(() => {});
  });
}
