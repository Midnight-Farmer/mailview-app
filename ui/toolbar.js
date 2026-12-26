// One set of actions for the reader, selection bar and message menus.
import { $, P, S, has, isNight, key, phone, senderEmail } from './state.js';
import { replyTargets } from './addr.js';
import { act, blockSender, muteTargets, notifyItems, openLabels, snoozeTargets, targets, TN, tnOf, unsubscribe } from './actions.js';
import { compose, closeComposer } from './composer.js';
import { togglePerson } from './person.js';
import { mailScope, rowsReady, select } from './list.js';
import { viewName } from './shell.js';
import { conversationChanged, promoteReply, replyTarget, setReading, stepMsg, toggleDarkMail } from './thread.js';
import { icon, openMenu, returnFocus } from './widgets.js';

function change(kind, rows) {
  act(kind, rows);
  if (phone() && S.reading && kind !== 'star') setReading(false);
}

// A mixed selection acts on the inbox/unread subset. act() uses the same
// subset for Undo. In particular the cursor may be outside the selection.
function triage(rows, batch) {
  const trash = rows.every(r => has(r, 'TRASH')) || (!S.q && S.view === 'trash');
  const snoozed = !S.q && S.view === 'snoozed';
  const drafts = !S.q && S.view === 'drafts';
  const back = trash || snoozed || !rows.some(r => has(r, 'INBOX'));
  const unread = rows.some(r => has(r, 'UNREAD'));
  const move = trash ? 'Restore' : snoozed ? 'Unsnooze' : 'Move to inbox';
  const action = back ? 'undone' : 'done';
  const read = unread ? 'Read' : 'Unread';
  return [
    { id: action, label: back ? move : 'Done', icon: back ? 'inbox' : 'done', key: back ? '⇧E' : 'e', when: !drafts, run: () => change(action, rows) },
    { id: 'snooze', label: 'Snooze', icon: 'clock', key: 'h', when: !trash && !drafts, run: () => snoozeTargets('snooze', rows) },
    { id: 'read', label: batch ? read : `Mark ${read.toLowerCase()}`, icon: unread ? 'mail-open' : 'mail', key: 'u', when: !drafts, run: () => change('read', rows) },
    { id: 'labels', label: batch ? 'Label' : 'Labels', icon: 'tag', key: 'l', run: () => openLabels() },
    { id: 'trash', label: drafts ? (rows.length > 1 ? 'Delete drafts' : 'Delete draft') : 'Trash', icon: 'trash', key: '#', when: !trash, run: () => change('trash', rows) },
    { id: 'mute', label: 'Mute', icon: 'volume-x', key: 'm', when: !batch && !trash && !drafts, run: () => muteTargets() },
  ];
}

export function rowActions(row) {
  return !rowsReady() || row.sid ? [] : triage([row], false).filter(a => a.when !== false);
}

export function selectionActions() {
  if (!rowsReady() || !S.picked.size) return [];
  const rows = targets();
  return rows.length ? triage(rows, true).filter(a => a.when !== false) : [];
}

const repliesBusy = () => !!(S.pendingSend || S.taking);

export function refreshReplies() {
  renderToolbar(S.rows[S.sel]);
  for (const b of document.querySelectorAll('.menu-layer [data-reply-action]')) b.disabled = repliesBusy();
}

function actions(r, index, more = false) {
  const t = S.shown, msgs = t?.messages || [];
  const continuing = !!t && index == null && !!$('#qrBody')?.value.trim();
  const disabled = repliesBusy();
  const idx = index ?? S.mi ?? (msgs.length - 1);
  const target = replyTarget('reply', index), forward = replyTarget('forward', index);
  const msg = msgs[idx]?.id === target?.messageId ? msgs[idx] : target && msgs.find(m => m.id === target.messageId);
  const opts = S.sendAs[r.account] || [{ email: r.account }];
  const all = !!msg && !continuing && replyTargets(msg, opts, 'replyAll').cc.length > 0;
  const starred = has(r, 'STARRED'), bell = TN[tnOf(r)];
  const light = t && S.mailLight.has(key(t));
  return [
    ...triage([r], false),
    { id: 'star', label: starred ? 'Unstar' : 'Star', icon: 'star', key: 's', pressed: starred, run: () => change('star') },
    { id: 'reply', label: continuing ? 'Continue reply' : 'Reply', icon: 'reply', key: continuing ? '' : 'r', disabled, when: !!msg || continuing || !t, run: () => continuing ? promoteReply() : compose('reply', undefined, target) },
    { id: 'replyAll', label: 'Reply all', icon: 'reply-all', key: 'a', disabled, when: all, run: () => compose('replyAll', undefined, target) },
    { id: 'forward', label: 'Forward', icon: 'forward', key: 'f', disabled, when: !!forward || !t, run: () => compose('forward', undefined, forward) },
    { id: 'bell', label: `Notifications: ${bell.name}`, icon: bell.icon.replace(/^i-/, ''), key: 'w', menu: true,
      run: anchor => openMenu(anchor, notifyItems(r), { title: 'Conversation notifications' }) },
    { id: 'more', label: 'More', icon: 'more', menu: true, run: moreActions },
    { id: 'block', label: 'Block sender…', icon: 'ban', key: 'b b', danger: true,
      when: more && msgs.some(m => { const email = senderEmail(m); return email && !opts.some(o => o.email.toLowerCase() === email); }), run: () => blockSender(true) },
    { id: 'unsubscribe', label: 'Unsubscribe', icon: 'mail-minus', key: '⌘U', when: more && msgs.some(m => m.listUnsubscribe), run: unsubscribe },
    { id: 'dark', label: light ? 'Dark mail' : 'Light mail', icon: light ? 'moon' : 'sun', key: 'D',
      when: more && isNight() && P.mailDark === 'auto' && !!$('#thread iframe.plain'), run: toggleDarkMail },
    { id: 'images', label: 'Load images', icon: 'image', key: 'i', when: more && !!$('#thread [data-img="once"]'), run: () => $('#thread [data-img="once"]')?.click() },
    { id: 'person', label: P.person ? 'Close person panel' : 'Person', icon: 'user', key: 'p', run: togglePerson },
    { id: 'previous', label: 'Previous message', icon: 'chevron-up', key: 'N', when: idx > 0, run: () => stepMsg(-1) },
    { id: 'next', label: 'Next message', icon: 'chevron-down', key: 'n', when: idx < msgs.length - 1, run: () => stepMsg(1) },
  ];
}

const writes = id => id === 'reply' || id === 'replyAll' || id === 'forward';
function items(table, ids, anchor) {
  const selected = key(S.rows[S.sel]), scope = mailScope(), previous = S.shown;
  return ids.map(id => table.find(a => a.id === id)).filter(a => a && a.when !== false)
    .map(a => ({ ...a, run: () => {
      if (!rowsReady() || mailScope() !== scope || S.picked.size || selected !== key(S.rows[S.sel] || {})) return conversationChanged();
      // Replies resolve a stable message ID. Sender and navigation actions
      // depend on the order and composition of the conversation as a whole.
      if (!writes(a.id) && (!anchor.isConnected || !S.shown || !previous ||
          previous.messages.length !== S.shown.messages.length ||
          previous.messages.some((m, i) => m.id !== S.shown.messages[i].id))) return conversationChanged();
      a.run(anchor);
    } }));
}

function actionMenu(anchor, list, title) {
  openMenu(anchor, list, { title });
  list.forEach((a, i) => {
    if (writes(a.id)) {
      $(`.menu-layer [data-menu="${i}"]`)?.setAttribute('data-reply-action', a.id);
    }
  });
}

export function moreActions(anchor) {
  const r = S.rows[S.sel]; if (!rowsReady() || !r || r.sid || S.picked.size || !S.shown || key(r) !== key(S.shown)) return;
  const table = actions(r, undefined, true);
  const compact = !phone() && $('#readerBar [data-action="labels"]')?.offsetWidth === 0;
  const ids = [
    ...(phone() ? ['forward'] : []),
    ...(phone() || compact ? ['read', 'labels', 'star', 'bell'] : []),
    'mute', 'block', 'unsubscribe', 'dark', 'images', 'person', 'previous', 'next', 'undone',
  ];
  const list = items(table, ids, anchor);
  actionMenu(anchor, list, 'Conversation actions');
  for (const [id, hook] of [['dark', 'tDark'], ['unsubscribe', 'tUnsub']]) {
    const button = $(`.menu-layer [data-menu="${list.findIndex(a => a.id === id)}"]`);
    if (button) button.id = hook;
  }
}

export function messageActions(anchor, i, permission) {
  if (!rowsReady() || !S.shown || key(S.rows[S.sel] || {}) !== key(S.shown)) return;
  const table = actions(S.rows[S.sel], i);
  const details = anchor.closest('.msg-head').querySelector('[data-details]');
  table.push({ id: 'details', label: details.getAttribute('aria-expanded') === 'true' ? 'Hide details' : 'Show details', icon: 'mail-open', run: () => details.click() });
  if (permission) table.push({ id: 'permission', ...permission });
  const list = items(table, ['reply', 'replyAll', 'forward', 'details', 'permission'], anchor);
  actionMenu(anchor, list, 'Message actions');
  list.forEach((a, n) => {
    if (!writes(a.id)) return;
    const button = $(`.menu-layer [data-menu="${n}"]`);
    if (button) button.dataset.mreply = `${a.id}:${i}`;
  });
}

function runAction(e) {
  const b = e.target.closest('button'); if (!rowsReady() || !b || b.disabled) return;
  const id = b.dataset.pact || b.dataset.action;
  if (S.picked.size) return selectionActions().find(a => a.id === id)?.run();
  const r = S.rows[S.sel]; if (!r || !S.shown || key(r) !== key(S.shown)) return;
  const table = actions(r);
  if (b.dataset.pact === 'reply' && table.find(a => a.id === 'replyAll').when) {
    return actionMenu(b, items(table, ['replyAll', 'reply', 'forward'], b), 'Reply');
  }
  const a = table.find(a => a.id === id);
  if (a && a.when !== false) a.run(b);
}

const desktop = ['done', 'undone', 'snooze', 'trash', 'read', 'labels', 'star', 'reply', 'replyAll', 'forward', 'bell', 'more'];
const bottom = ['done', 'undone', 'snooze', 'reply', 'read', 'labels', 'trash', 'more'];
function updateBar(bar, table, mobile, disabled = false) {
  const batch = !!S.picked.size, replyMenu = mobile && !batch && table.find(a => a.id === 'replyAll').when;
  for (const id of mobile ? bottom : desktop) {
    const a = table.find(item => item.id === id);
    const hidden = !a || a.when === false || (mobile && !batch && (id === 'read' || id === 'labels'));
    const attr = mobile ? 'pact' : 'action';
    let b = bar.querySelector(`[data-${attr}="${id}"]`);
    if (!b) {
      b = document.createElement('button'); b.type = 'button'; b.dataset[attr] = id;
      b.className = mobile ? 'btn quiet' : 'icon-btn';
      if (id === 'bell') b.id = 'tBell';
      if (mobile && id === 'more') b.id = 'phoneMore';
      bar.append(b);
    }
    if (b.hidden !== hidden) b.hidden = hidden;
    if (hidden) continue;
    const inactive = disabled || !!a.disabled;
    if (b.disabled !== inactive) b.disabled = inactive;
    if (b.dataset.tip !== a.label) {
      b.dataset.tip = a.label; b.setAttribute('aria-label', a.label);
      if (a.key) b.dataset.key = a.key;
      else delete b.dataset.key;
      b.innerHTML = icon(a.icon);
      if (mobile || ['done', 'undone', 'snooze', 'reply', 'replyAll'].includes(id)) {
        const name = document.createElement('span'); name.textContent = a.label; b.append(name);
        if (mobile) b.classList.toggle('long-label', a.label.includes(' '));
      }
    }
    if (a.pressed != null && b.getAttribute('aria-pressed') !== String(a.pressed)) b.setAttribute('aria-pressed', a.pressed);
    const menu = !!a.menu || (id === 'reply' && replyMenu);
    if (menu !== b.hasAttribute('aria-haspopup')) {
      if (menu) { b.setAttribute('aria-haspopup', 'menu'); b.setAttribute('aria-expanded', 'false'); }
      else { b.removeAttribute('aria-haspopup'); b.removeAttribute('aria-expanded'); }
    }
  }
}

export function renderToolbar(r) {
  const field = $('#qrBody');
  if (field) {
    const busy = repliesBusy();
    for (const b of [$('#qrAttach'), $('#qrFull'), $('#qrSend')]) {
      const disabled = busy || (b.id === 'qrSend' && !field.value.trim());
      if (b.disabled !== disabled) b.disabled = disabled;
    }
  }
  const top = $('#readerBar'), bar = $('#phoneActions'), summary = $('#readerSelection');
  const ready = rowsReady() && !!r && !r.sid && !!S.shown && key(r) === key(S.shown);
  const batch = !!S.picked.size, mobile = phone();
  const hideTop = mobile || (!batch && (!r || !!r.sid));
  const hideBar = !mobile || (!batch && (!S.reading || !ready));
  if (top.hidden !== hideTop) top.hidden = hideTop;
  if (bar.hidden !== hideBar) {
    const inside = bar.contains(document.activeElement);
    bar.hidden = hideBar;
    if (inside && hideBar) returnFocus();
  }
  if (summary.hidden !== !batch) summary.hidden = !batch;
  const name = batch ? 'Selection actions' : 'Conversation actions';
  if (mobile && bar.getAttribute('aria-label') !== name) bar.setAttribute('aria-label', name);
  if (batch && !mobile) {
    const text = `${S.picked.size} selected`;
    if (summary.textContent !== text) summary.textContent = text;
    return;
  }
  if (mobile && S.reading) {
    const back = $('#backBtn'), label = S.q ? 'Search' : viewName(S.view);
    if (back.lastElementChild.textContent !== label) {
      back.lastElementChild.textContent = label; back.setAttribute('aria-label', `Back to ${label}`);
    }
    const prev = $('#prevThread'), next = $('#nextThread');
    if (prev.disabled !== (S.sel <= 0)) prev.disabled = S.sel <= 0;
    if (next.disabled !== (S.sel >= S.rows.length - 1)) next.disabled = S.sel >= S.rows.length - 1;
  }
  if (!hideTop) updateBar(top, actions(r), false, !ready);
  if (!hideBar) updateBar(bar, batch ? selectionActions() : actions(r), true);
}

export function initToolbar() {
  $('#readerBar').onclick = $('#phoneActions').onclick = runAction;
  $('#backBtn').onclick = () => $('#composer').hidden ? setReading(false) : closeComposer();
  $('#prevThread').onclick = () => select(S.sel - 1);
  $('#nextThread').onclick = () => select(S.sel + 1);
}
