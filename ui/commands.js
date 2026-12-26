// Command palette, React bridge, shortcuts and search.
import { G_WINDOW, gAction, ignoreKeyRepeat, stepG } from './keys.js';
import * as Cal from './calendar.js';
import * as Chats from './chats.js';
import * as Sorter from './sorter.js';
import { $, ACCENTS, S, esc, has, isNight, key, setPref, store, themeListeners, toast, toastError } from './state.js';
import { ask, closeMenu, dragSheet, icon, menuOpen, returnFocus, sheetOpen } from './widgets.js';
import { addAccount, cycleFilter, filters, focusSearch, refreshMail, renderTabs, setFilter, setMode, setView, sideOpen } from './shell.js';
import { beginListScope, cursorFocused, load, mailScope, renderList, rowsReady, select, togglePick } from './list.js';
import { conversationChanged, replyTarget, setReading, show, stepMsg, toggleDarkMail } from './thread.js';
import { togglePerson } from './person.js';
import { closePreview, firstAttachment } from './preview.js';
import {
  act, blockSender, editScheduled, muteTargets, openOverlay, overlayKey,
  openLabels, sendLater, setThreadNotify, snoozeTargets, targets, undo, unsubscribe,
} from './actions.js';
import {
  GRAM, addGrammar, closeComposer, compose, discardComposer, ignoreGrammar, markDirty,
  onComposerLinkKey, onComposerRemove, onComposerSuggestWire, onComposerToolbar, openDraftRow,
  openGrammarAtSelection, pickGrammar, replaceGrammar, saveNow, screens, sendNow, startLink, updateSig,
} from './composer.js';
import { openSettings, sections } from './settings.js';

// Label, keys (double space separates alternatives), icon, palette action and optional group.
// Help also lists shortcuts that make sense only within a particular control.
const destinations = [
  ['Inbox', 'g i', 'inbox', 'inbox'], ['Starred', 'g s', 'star', 'starred'], ['Sent', 'g t', 'send', 'sent'],
  ['Drafts', 'g d', 'draft', 'drafts'], ['Snoozed', 'g h', 'clock', 'snoozed'], ['Send later', 'g l', 'later', 'scheduled'],
  ['Waiting for reply', 'g w', 'wait', 'waiting'], ['Done', 'g e', 'done', 'done'], ['All mail', 'g a', 'all', 'all'],
  ['Mail', '⌘1  g m', 'mail'], ['Calendar', '⌘2  g y', 'cal'], ['Chats', '⌘3  g c', 'chat'],
];
function inMail(run) {
  if (S.mode !== 'mail') setMode('mail');
  return run();
}
const agenda = () => inMail(Cal.toggleAgenda);
const sorter = () => inMail(Sorter.toggle);
const canSend = draft => draft && draft === S.compose && S.mode === 'mail' && !$('#composer').hidden &&
  !S.pendingSend && !S.taking && !sheetOpen() && !menuOpen();
function quickReply(target) {
  if (target && replyTarget()?.messageId !== target.messageId) return conversationChanged();
  if (!$('#qrBody')) return;
  setReading(true); $('#qrBody').focus(); $('#qr').scrollIntoView({ block: 'nearest' });
}
let shortcutTable;
function shortcuts() {
  return shortcutTable ||= {
    Move: [
      ['Next / previous conversation', 'j  k'], ['Open conversation', 'Enter  o'], ['Back', 'Esc'],
      ['Scroll down / up', 'Space  ⇧Space'], ['Select conversation', 'x'], ['Extend selection', '⇧↓  ⇧↑  J  K'],
      ['Select all', '⌘A'], ['Next inbox', 'Tab', 'inbox', () => cycleFilter(1)],
      ['Previous inbox', '⇧Tab', 'inbox', () => cycleFilter(-1)], ['Choose inbox', '1–9'],
      ['Search mail', '/  ⌘F', 'search', focusSearch],
      ['Commands', '⌘K  ⌘⇧P'], ['Toggle sidebar', '⌘\\'], ['Zoom in / out / actual size', '⌘+  ⌘-  ⌘0'], ['Settings', '⌘,', 'gear', () => openSettings(), 'Settings'],
      ['Keyboard shortcuts', '?  ⌘/  ⌘?', 'help', openHelp, 'Settings'],
      ['First / last conversation', 'Home  End  ⌘↑  ⌘↓'],
      ['Undo', 'z  ⌘Z', 'undo', undo, 'Suggested'], ['Sorter panel', '⇧S', 'sorter', sorter],
    ],
    Conversation: [
      ['Done (archive)', 'e  ⌃⌘A', 'done', () => act('done')], ['Snooze', 'h', 'clock', snoozeTargets],
      ['Remind me if no reply', '', 'bell', () => snoozeTargets('remind'), 'Write'],
      ['Move to inbox / unsnooze', '⇧E', 'inbox', () => act('undone')],
      ['Trash or delete draft', '#  ⌫', 'trash', () => act('trash')], ['Star / unstar', 's  ⇧⌘L', 'star', () => act('star')],
      ['Mark read / unread', 'u  ⇧⌘U', 'mail-open', () => act('read')], ['Labels', 'l', 'tag', openLabels],
      ['Mute conversation', 'm', 'volume-x', muteTargets, 'Settings'],
      ['Cycle notifications', 'w', 'bell', () => setThreadNotify(), 'Settings'],
      ['Watch conversation', '', 'bell-ring', () => setThreadNotify('watch'), 'Settings'],
      ['Silence notifications', '', 'bell-off', () => setThreadNotify('silence'), 'Settings'],
      ['Use default notifications', '', 'bell', () => setThreadNotify('default'), 'Settings'],
      ['Block sender', 'b b  ⌘B ⌘B', 'ban', () => blockSender(true), 'Settings'],
      ['Unsubscribe', '⌘U', 'mail-minus', unsubscribe, 'Settings'],
      ['Next message', 'n  ]', 'chevron-down', () => stepMsg(1), 'Go to'],
      ['Previous message', 'N  [', 'chevron-up', () => stepMsg(-1), 'Go to'],
      ['Person panel', 'p', 'user', togglePerson, 'Go to'],
      ['Dark / light mail', 'D', 'moon', toggleDarkMail, 'Settings'],
      ['View attachment', 'v', 'clip', firstAttachment, 'Go to'],
      ['Load images', 'i', 'image', () => { if (S.shown) { S.imgOnce.add(key(S.shown)); show(); } }, 'Settings'],
    ],
    Write: [
      ['Compose', 'c  ⌘N', 'pen', () => inMail(() => compose('new'))], ['Reply', 'r  ⌘R', 'reply', target => compose('reply', undefined, target), 'Suggested'],
      ['Reply all', 'a  Enter  ⇧⌘R', 'reply-all', target => compose('replyAll', undefined, target)], ['Forward', 'f  ⇧⌘F', 'forward', target => compose('forward', undefined, target)],
      ['Quick reply', 'q', 'reply', quickReply], ['Send', '⌘↵', 'send', sendNow], ['Send later…', '⌘⇧↵', 'later', sendLater],
      ['Insert link', '⌘K'], ['Save draft', '⌘S'], ['Attach files', '⇧⌘A'], ['Numbered list / bullets / quote', '⇧⌘7  ⇧⌘8  ⇧⌘9'], ['Spelling and grammar', '⌘.'], ['Pick correction', '1–5'],
    ],
    'Go to': destinations.map(([label, keys, symbol, view]) => [label, keys, symbol, () => view ? setView(view) : setMode(label.toLowerCase())]),
    Calendar: [
      ['New event from mail', '⇧C', 'cal', () => Cal.openEvent({})], ['Agenda', 'y', 'cal', agenda],
      ['New event', 'c'], ['Next / previous', 'j  k'], ['Today', 't'], ['Day / three days / week / month', 'd  3  w  m'],
      ['Refresh calendar', 'r'], ['Edit open event', 'e'],
    ],
    Chats: [
      ['Next / previous chat', 'j  k'], ['Search chats', '/'], ['New chat', 'c'], ['Reply in chat', 'r'],
      ['Star chat', 's'], ['Mute chat', 'm'], ['Mark read / unread', 'u'], ['Choose group', 'l'],
    ],
  };
}
function paletteCommands() {
  const groups = { Suggested: [], 'Go to': [], Write: [], Settings: [] };
  const add = (fallback, [label, shortcut, symbol, run, group = fallback]) => {
    if (run) groups[group].push({ group, label, shortcut, icon: symbol, run });
  };
  const table = shortcuts();
  const checked = !!S.picked.size, outsideMail = S.mode !== 'mail';
  // Only the Person panel can use an open conversation in a different mode.
  const rows = outsideMail && !checked && S.shown ? [S.shown] : targets();
  const selected = rows[0], single = !checked && selected && S.shown && key(S.shown) === key(selected);
  const ids = new Set(rows.map(key)), scope = mailScope(), view = S.view, query = S.q;
  // A sync between opening the palette and pressing Enter must never retarget an action.
  const bound = run => () => {
    if (run === togglePerson && S.mode !== 'mail') setMode('mail');
    const now = targets();
    if (scope !== mailScope() || checked !== !!S.picked.size ||
        now.length !== ids.size || now.some(r => !ids.has(key(r))) ||
        (single && (!S.shown || !ids.has(key(S.shown))))) {
      return toast('Your selection changed. Open Commands again.');
    }
    run();
  };
  const draft = S.compose;
  const canAnswer = !outsideMail && !draft && single && !S.pendingSend && !S.taking;
  const message = canAnswer && replyTarget(), forward = canAnswer && replyTarget('forward');
  if (draft && outsideMail && !S.pendingSend) {
    add('Write', ['Return to draft', '', 'draft', () => { if (draft === S.compose) setMode('mail'); }]);
  } else add('Write', table.Write[0]);
  for (const [label, keys, symbol, run, group] of table.Write.slice(1)) {
    if (!run) continue;
    if (run === sendNow || run === sendLater) {
      if (canSend(draft)) add('Write', [label, keys, symbol, () => { if (canSend(draft)) run(); }]);
    } else {
      const target = symbol === 'forward' ? forward : message;
      if (target && (run !== quickReply || $('#qrBody'))) add('Write', [label, keys, symbol, bound(() => run(target)), group]);
    }
  }
  if (selected?.sid) add('Suggested', ['Edit scheduled message', 'Enter', 'pen', bound(() => editScheduled())]);
  else if (selected) {
    const drafts = !query && view === 'drafts', snoozed = !query && view === 'snoozed';
    const trash = rows.every(r => has(r, 'TRASH'));
    const inbox = rows.some(r => has(r, 'INBOX') && !has(r, 'TRASH'));
    for (let [label, keys, symbol, run, group] of table.Conversation) {
      if (outsideMail && run !== togglePerson) continue;
      if (!single && (group === 'Go to' || ['ban', 'mail-minus', 'moon', 'image'].includes(symbol))) continue;
      if (drafts && !['trash', 'tag', 'star', 'user'].includes(symbol)) continue;
      if (trash && ['trash', 'done', 'clock', 'volume-x'].includes(symbol)) continue;
      if (symbol === 'done' && (!inbox || snoozed)) continue;
      if (symbol === 'inbox') {
        if (inbox && !snoozed) continue;
        label = snoozed ? 'Unsnooze' : trash ? 'Restore' : 'Move to inbox';
      }
      if (symbol === 'trash') label = drafts ? rows.length > 1 ? 'Delete selected drafts' : 'Delete draft' : 'Trash';
      add('Suggested', [label, keys, symbol, bound(run), group]);
    }
  }
  for (const entry of table['Go to']) {
    const [name, keys, symbol, run] = entry;
    add('Go to', [name === 'Send later' ? 'Scheduled mail' : name, keys, symbol, run]);
  }
  for (const entry of table.Move) add('Go to', entry);
  filters().forEach((f, i) => add('Go to', [i ? f : 'All inboxes', i < 10 ? String(i) : '', 'inbox', () => setFilter(f)]));
  for (const split of S.splits) add('Go to', [split.replace(/^Mailview\//, ''), '', 'tag', () => setView('label:' + split)]);
  const people = new Set(), me = new Set([...S.accounts, ...Object.values(S.sendAs).flat()].map(a => a.email.toLowerCase()));
  for (let i = 0; i < Math.min(S.rows.length, 32); i++) {
    const r = S.rows[i];
    if (r.sid) continue;
    // The row names its senders; the address of the newest one is in a label.
    const email = r.labels.find(l => l.startsWith('_FROM:'))?.slice(6);
    if (!email || people.has(email) || me.has(email.toLowerCase())) continue;
    people.add(email);
    add('Go to', [r.from.split(', ').at(-1), '', 'user', () => {
      if (!focusSearch()) return;
      $('#search').value = `from:${email}`; $('#searchForm').requestSubmit();
    }]);
    if (people.size === 6) break;
  }
  add('Write', table.Calendar[0]); add('Go to', table.Calendar[1]);
  for (const [id, name, symbol] of sections) add('Settings', [id === 'agents' ? 'Agents: connect Claude (MCP)' : `Settings: ${name}`, '', symbol, () => openSettings(id)]);
  add('Settings', ['Calendar access', '', 'cal', () => openSettings('accounts')]);
  add('Settings', ['Sort inbox now', '', 'sorter', () => inMail(Sorter.sortNow)]);
  add('Settings', ['Tell the sorter…', '', 'sorter', () => inMail(Sorter.tell)]);
  if (!window.MAILVIEW_REMOTE) add('Settings', ['Add account', '', 'plus', addAccount]);
  add('Settings', ['Sync now', '⇧⌘N', 'chat-refresh', refreshMail]);
  for (const [k, v] of Object.entries(ACCENTS)) add('Settings', [`Accent: ${v[2]}`, '', 'user', () => setPref('accent', k)]);
  for (const name of ['Night', 'Light', 'System']) add('Settings', [`Theme: ${name}`, '', 'moon', () => setPref('theme', name.toLowerCase())]);
  return Object.values(groups).flat().map((command, i) => ({ ...command, id: String(i) }));
}
function renderHelp() {
  const query = $('#helpInput').value.trim().toLowerCase();
  const keycaps = s => s.split('  ').map(keys => keys.split(' ').map(k => `<kbd class="kbd">${esc(k)}</kbd>`).join(' ')).join(' / ');
  $('#helpResults').innerHTML = Object.entries(shortcuts()).map(([group, entries]) => {
    const rows = entries.filter(([name, keys]) => keys && `${group} ${name} ${keys}`.toLowerCase().includes(query));
    if (!rows.length) return '';
    return `<section><h3 class="sec">${group}</h3><dl>${rows.map(([name, keys]) => `<dt>${esc(name)}</dt><dd>${keycaps(keys)}</dd>`).join('')}</dl></section>`;
  }).join('') || '<p>No shortcuts found. Try a key or action.</p>';
}
function openHelp() {
  openOverlay($('#help')); $('#helpInput').value = ''; renderHelp(); $('#helpInput').focus();
  $('#helpResults').scrollTop = 0;
}
// The keys of Apple Mail. Only in the app: in a browser ⌘N, ⌘R and ⌘F belong to the browser.
const newItem = () => {
  if (S.mode === 'calendar') Cal.openEvent({});
  else if (S.mode === 'chats') Chats.newChat();
  else compose('new');
};
const draftKeys = { '⌘s': saveNow, '⇧⌘a': () => onComposerToolbar('attach') };
const format = cmd => () => onComposerToolbar(cmd);
const bodyKeys = {
  '⌘b': format('bold'), '⌘i': format('italic'), '⌘u': format('underline'),
  '⇧⌘7': format('insertOrderedList'), '⇧⌘8': format('insertUnorderedList'), '⇧⌘9': format('quote'),
};
/** Done and Trash by key. After ⌘A one more key would take the whole list, so it asks. New mail can
 * come in after ⌘A: a long selection asks too. */
async function clear(kind) {
  const list = targets(), n = list.length;
  if (n > 20 || n > 1 && n === S.rows.filter(r => !r.sid).length) {
    const drafts = kind === 'trash' && !S.q && S.view === 'drafts';
    const title = kind === 'done' ? `Mark ${n} conversations done?` : drafts ? `Delete ${n} drafts?` : `Move ${n} conversations to Trash?`;
    if (!await ask({ title, yes: kind === 'done' ? 'Mark done' : drafts ? 'Delete' : 'Move to Trash', danger: kind === 'trash' })) return;
  }
  return act(kind, list);
}
// ⌫ in a preview or a side panel is not meant for the mail behind it.
const remove = () => {
  if ($('#preview').hidden && !document.activeElement.closest('#agenda, #person, #sorter, #sidebar')) clear('trash');
};
const toEnd = i => S.reading ? $('#thread').scrollTo({ top: i ? $('#thread').scrollHeight : 0 }) : select(i);
let undoneAt = 0;
const mailKeys = {
  '⌘r': () => compose('reply'), '⇧⌘r': () => compose('replyAll'), '⇧⌘f': () => compose('forward'),
  '⌃⌘a': () => clear('done'), '⌘Backspace': remove, '⇧⌘u': () => act('read'), '⇧⌘l': () => act('star'),
  '⌘ArrowUp': () => toEnd(0), '⌘ArrowDown': () => toEnd(S.rows.length - 1),
};
/** Undo, Redo and Select All of the app's menu (main.rs): the key for the page, else for the text. */
window.editMenu = command => {
  let at = document.activeElement || document.body;
  while (at.shadowRoot?.activeElement) at = at.shadowRoot.activeElement;
  if (at.tagName === 'IFRAME' && (command === 'selectAll' || at.contentDocument.activeElement?.matches('input, textarea'))) return at.contentDocument.execCommand(command);
  const [key, code] = command === 'selectAll' ? ['a', 'KeyA'] : ['z', 'KeyZ'];
  const press = new KeyboardEvent('keydown', { key, code, metaKey: true, shiftKey: command === 'redo', bubbles: true, cancelable: true, composed: true });
  if (!at.dispatchEvent(press)) return;
  // execCommand does not select a field inside a shadow root.
  if (command === 'selectAll' && at.select) at.select(); else document.execCommand(command);
};
function macKey(e, inField, composing) {
  if (window.MAILVIEW_REMOTE || !e.metaKey) return;
  // ⌥ and ⇧ change the character of a key.
  const plain = /^(Key[A-Z]|Digit\d)$/.test(e.code) && (e.altKey || e.shiftKey) ? e.code.at(-1).toLowerCase() : e.key.length === 1 ? e.key.toLowerCase() : e.key;
  const keys = `${e.ctrlKey ? '⌃' : ''}${e.altKey ? '⌥' : ''}${e.shiftKey ? '⇧' : ''}⌘${plain}`;
  if (composing && document.activeElement === $('#cBody') && bodyKeys[keys]) return bodyKeys[keys];
  if (composing && draftKeys[keys]) return draftKeys[keys];
  if (keys === '⇧⌘n') return () => refreshMail(true);
  if (composing || Cal.eventOpen()) return;
  if (keys === '⌘n') return newItem;
  if (keys === '⌘f' || keys === '⌥⌘f') return S.mode === 'chats' ? Chats.search : () => inMail(focusSearch);
  if (inField) return;
  // A held ⌘Z of the menu has no `repeat`.
  if (keys === '⌘z') return () => { if (Date.now() - undoneAt > 400) undo(); undoneAt = Date.now(); };
  if (S.mode === 'mail') return mailKeys[keys];
}

export async function toggleCommands() {
  clearG(); closeMenu(true);
  if (sheetOpen()) return;
  if (await screens() && window.mailview?.togglePalette) window.mailview.togglePalette();
  else toastError('Commands didn’t load.', 'Check your connection and try again.');
}

// ---------- keyboard (Superhuman layout) ----------
// g… while a go-to letter is expected. Clears on the next key or when the window ends.
let gTimer = 0, hintTimer = 0;
function armG() {
  S.gAt = S.gLast = Date.now();
  clearTimeout(gTimer); clearTimeout(hintTimer);
  hintTimer = setTimeout(() => {
    const card = $('#gHint');
    card.innerHTML = `<strong class="sec">Go to</strong>${destinations.map(([name, keys]) => `<span><kbd class="kbd">${keys.at(-1)}</kbd>${name}</span>`).join('')}`;
    card.hidden = false;
  }, 500);
  gTimer = setTimeout(clearG, G_WINDOW);
}
function clearG() {
  clearTimeout(hintTimer); clearTimeout(gTimer); gTimer = 0; S.gAt = 0;
  const el = $('#gHint'); if (el) el.hidden = true;
}
// True when this key is still part of g, including the late window after the chord ends.
function gBlocks(k) { return gAction(S.gAt, Date.now(), k, S.mode, S.gLast) !== 'none'; }
function takeG(e, k) {
  if (!S.gAt && !S.gLast) return false;
  const next = stepG({ gAt: S.gAt, gLast: S.gLast }, Date.now(), k, S.mode);
  S.gAt = next.gAt; S.gLast = next.gLast;
  if (next.act === 'none') return false;
  clearG();
  e.preventDefault();
  if (next.act.startsWith('mode:')) setMode(next.act.slice(5));
  else if (next.act.startsWith('view:')) { setMode('mail'); setView(next.act.slice(5)); }
  return true;
}
function selectedText() {
  const own = String(getSelection() || '');
  if (own.trim()) return own;
  const f = document.activeElement;
  if (f?.tagName === 'IFRAME') { try { return String(f.contentWindow.getSelection() || ''); } catch {} }
  for (const fr of document.querySelectorAll('.thread iframe, #preview iframe')) {
    try { const t = String(fr.contentWindow.getSelection() || ''); if (t.trim()) return t; } catch {}
  }
  return '';
}
export async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return; } catch {}
  const ta = document.createElement('textarea'); ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
  document.body.append(ta); ta.select(); try { document.execCommand('copy'); } catch {} ta.remove();
}
function realTarget(e) {
  const path = typeof e.composedPath === 'function' ? e.composedPath() : null;
  return path && path.length ? path[0] : e.target;
}
function isField(node) {
  return !!node && (node.matches?.('input, textarea, select') || node.isContentEditable);
}
function inComposerEvent(e) {
  if (e.target?.closest?.('#composer') || e.target?.id === 'composer') return true;
  return realTarget(e).getRootNode?.()?.host?.id === 'composer';
}

// ---------- search: local as you type, Gmail on Enter ----------
export let searchT = 0;

// Search chips: each operator (from:, has:, before: …) shows as a chip with a remove button.
const Q_OP = /(-?[a-z]+):("[^"]*"|\([^)]*\)|\S+)/gi;
export function renderQChips() {
  const box = $('#qChips'), ops = [...String(S.q || '').matchAll(Q_OP)];
  box.hidden = !ops.length;
  box.innerHTML = ops.map((m, i) => `<span class="chip q"><b>${esc(m[1])}:</b>${esc(m[2])}<button class="icon-btn" type="button" data-qrm="${i}" aria-label="Remove ${esc(m[0])}" data-tip="Remove">${icon('x')}</button></span>`).join('');
}

function renderRecent() {
  const l = store.get('recentQ', []), box = $('#recent');
  box.hidden = !l.length || !!$('#search').value || document.activeElement !== $('#search');
  box.innerHTML = l.length ? `<li class="hint">Recent searches</li>${l.map((q, i) => `<li><button class="menu-item" type="button" data-rq="${i}">${esc(q)}</button></li>`).join('')}` : '';
}

export function initCommands() {
  $('#helpBtn').onclick = openHelp;
  $('#helpInput').oninput = renderHelp;
  window.addEventListener('blur', clearG);
  window.mailview = {
    commands: paletteCommands,
    dragSheet,
    isNight,
    onTheme(fn) {
      themeListeners.add(fn);
      try { fn(isNight()); } catch (err) { console.error(err); }
      return () => themeListeners.delete(fn);
    },
    composerHooks: {
      onInput() { markDirty(); },
      onFromChange() { updateSig(); markDirty(); },
      onRemindChange() { markDirty(); },
      onSend() { sendNow(); },
      onSendLater() { sendLater(); },
      onClose() { closeComposer(); },
      onDiscard() { discardComposer(); },
      onAttach() { $('#cFile').click(); },
      onRemoveAtt: onComposerRemove,
      onLinkKey: onComposerLinkKey,
      onToolbar: onComposerToolbar,
      onSuggestWire: onComposerSuggestWire,
    },
    grammarHooks: {
      replace: replaceGrammar,
      ignore: ignoreGrammar,
      add: addGrammar,
    },
  };

  document.addEventListener('keydown', e => {
    const t = e.target;
    const real = realTarget(e);
    // Shadow inputs retarget to #composer. composedPath[0] is the real field.
    const inField = isField(real) || isField(t);
    const composing = S.mode === 'mail' && !$('#composer').hidden;
    const k = e.key, mod = e.metaKey || e.ctrlKey;
    if (e.defaultPrevented || window.mailview?.paletteOpen?.() || menuOpen() || overlayKey(e)) return;
    if (sheetOpen() && k !== 'Escape') { clearG(); return; }
    if (!mod && (k === 'Enter' || k === ' ') && real.closest?.('button, a[href], [role="button"]')) {
      if (!real.matches('.row-open') || !$('#pickHeader').hidden || +real.closest('[data-i]')?.dataset.i !== S.sel) return;
    }
    // Mode switches work while typing. Cmd-1 mail, Cmd-2 calendar, Cmd-3 chats.
    if (mod && !e.altKey && !e.shiftKey && (k === '1' || k === '2' || k === '3')) {
      e.preventDefault(); clearG();
      setMode({ '1': 'mail', '2': 'calendar', '3': 'chats' }[k]);
      return;
    }
    if (mod && k === 'Enter') {
      if (canSend(S.compose)) { e.preventDefault(); e.shiftKey ? sendLater() : sendNow(); }
      return;
    }
    // ⌘⇧P opens the command palette everywhere, including the composer.
    if (mod && e.shiftKey && !e.altKey && k.toLowerCase() === 'p' && !e.repeat) { e.preventDefault(); toggleCommands(); return; }
    // ⌘K in the composer body inserts a link. It must not open the palette.
    if (mod && !e.shiftKey && k.toLowerCase() === 'k' && (real.id === 'cBody' || t.id === 'cBody')) { e.preventDefault(); startLink(); return; }
    // ⌘K opens the palette only when focus is not in the composer.
    // Events from shadow fields retarget to the host, so closest('#composer') still matches.
    if (mod && !e.shiftKey && k.toLowerCase() === 'k') {
      if (inComposerEvent(e)) return;
      e.preventDefault(); toggleCommands(); return;
    }
    if (mod && (k === '/' || k === '?')) { e.preventDefault(); openHelp(); return; }
    if (mod && k === ',') { e.preventDefault(); openSettings(); return; }
    const run = macKey(e, inField, composing);
    if (run) { e.preventDefault(); clearG(); if (!e.repeat) run(); return; }
    if (mod && k.toLowerCase() === 'u' && !inField) { e.preventDefault(); unsubscribe(); return; }
    // Cmd-C copies the selected text, also when it is in a mail frame. The Edit menu
    // copy does not always reach a sandboxed frame, so copy it here.
    if (mod && !e.shiftKey && !e.altKey && k.toLowerCase() === 'c' && !inField) {
      const text = selectedText();
      if (text) { e.preventDefault(); copyText(text); return; }
    }
    if (mod && !e.shiftKey && !e.altKey && k === '.' && composing && (real.id === 'cBody' || t.id === 'cBody')) {
      e.preventDefault();
      openGrammarAtSelection(true);
      return;
    }
    if (GRAM.keys && (real.id === 'cBody' || t.id === 'cBody') && window.mailview?.grammar?.isOpen?.() && !mod && !e.altKey && /^[1-5]$/.test(k)) {
      e.preventDefault();
      pickGrammar(+k - 1);
      return;
    }
    if (k === 'Escape') {
      clearG();
      e.preventDefault();
      if (window.mailview?.grammar?.isOpen?.()) {
        window.mailview.grammar.close();
        GRAM.current = null;
        if (composing) $('#cBody').focus();
        return;
      }
      if (document.body.classList.contains('side-open')) { sideOpen(false); $('#sideBtn').focus(); return; }
      if (Cal.closePop()) return;
      if (S.mode === 'chats') { Chats.escapeChat(); return; }
      if (!$('#preview').hidden) { closePreview(); return; }
      if (composing) { closeComposer(); return; }
      if (Sorter.isOpen()) { Sorter.toggle(false); return; }
      if (!$('#person').hidden) { togglePerson(); return; }
      if (Cal.agendaOpen()) { Cal.toggleAgenda(false); return; }
      if (t.id === 'search') { t.blur(); returnFocus(); return; }
      if (document.body.classList.contains('picking')) { $('#cancelPick').click(); return; }
      if (S.reading) { setReading(false); return; }
      if (S.q) { S.q = ''; S.qMode = 'local'; $('#search').value = ''; renderTabs(); load(); }
      return;
    }
    if (inField) { clearG(); return; }
    if (Cal.eventOpen()) return;
    if (mod && k.toLowerCase() === 'a' && S.mode === 'mail' && !composing) { e.preventDefault(); S.rows.forEach(r => { if (!r.sid) S.picked.add(key(r)); }); renderList(); return; }
    // Cmd-B twice blocks, same confirm as b b. An open composer keeps bold.
    if (mod && k.toLowerCase() === 'b' && !e.altKey && !e.shiftKey && !e.repeat && !composing && S.mode === 'mail') {
      e.preventDefault(); clearG(); blockSender(); return;
    }
    if (mod || e.altKey) return;
    // A held g repeats. The repeat is not a second g and must not end the chord.
    if (e.repeat && (k === 'g' || k === 'G')) { e.preventDefault(); return; }
    if (takeG(e, k)) return;
    if (k === '?') { e.preventDefault(); openHelp(); return; }
    if (!$('#preview').hidden && (k === 'D' || k === 'd')) { e.preventDefault(); $('#pvDark').click(); return; }
    if (k === 'Tab') {
      if (S.mode === 'mail' && !composing && cursorFocused()) { e.preventDefault(); cycleFilter(e.shiftKey ? -1 : 1); }
      return;
    }
    if (S.mode === 'calendar') {
      if (k === 'g') armG();
      else Cal.calKey(e, S.gAt, S.gLast);
      return;
    }
    if (k === 'z' || k === 'Z') { e.preventDefault(); if (e.repeat) return; undo(); return; }
    if (S.mode === 'chats') {
      if (k === 'g') armG();
      else if (k === 'j' || k === 'ArrowDown') { e.preventDefault(); Chats.step(1); }
      else if (k === 'k' || k === 'ArrowUp') { e.preventDefault(); Chats.step(-1); }
      else if (k === '/') { e.preventDefault(); Chats.search(); }
      else if (k === 's') { e.preventDefault(); if (e.repeat || gBlocks(k)) return; Chats.toggle(null, 'starred'); }
      else if (k === 'm') { e.preventDefault(); if (e.repeat || gBlocks(k)) return; Chats.toggle(null, 'muted'); }
      else if (k === 'r') { if (e.repeat || gBlocks(k)) return; if (Chats.reply()) e.preventDefault(); }
      else if (k === 'u') { e.preventDefault(); if (e.repeat || gBlocks(k)) return; Chats.markRead(null); }
      else if (k === 'l') { e.preventDefault(); if (e.repeat || gBlocks(k)) return; Chats.pickGroup(null, document.querySelector('#chatConv [data-cgroup]')); }
      else if (k === 'c') { e.preventDefault(); if (e.repeat || gBlocks(k)) return; Chats.newChat(); }
      return;
    }
    if (composing) return;
    if (/^[0-9]$/.test(k)) { const f = filters()[+k]; if (f) { e.preventDefault(); setFilter(f); } return; }
    const scroll = d => $('#thread').scrollBy({ top: d * $('#thread').clientHeight * 0.85 });
    // The next Tab goes on in the mail, not to the next inbox.
    const read = () => { setReading(true); $('#thread').focus({ preventScroll: true }); };
    const enter = () => {
      if (!rowsReady() || !S.rows[S.sel]) return;
      if (!S.q && S.view === 'scheduled') return editScheduled();
      if (!S.q && S.view === 'drafts') return openDraftRow();
      if (S.reading) return compose('replyAll');
      read();
    };
    const map = {
      j: () => select(S.sel + 1), ArrowDown: () => select(S.sel + 1, e.shiftKey),
      k: () => select(S.sel - 1), ArrowUp: () => select(S.sel - 1, e.shiftKey),
      J: () => select(S.sel + 1, true), K: () => select(S.sel - 1, true),
      Enter: enter, o: () => { if (S.rows[S.sel]) read(); },
      ' ': () => scroll(e.shiftKey ? -1 : 1),
      r: () => compose('reply'), R: () => compose('reply'), a: () => compose('replyAll'), A: () => compose('replyAll'),
      f: () => compose('forward'), F: () => compose('forward'), c: () => e.shiftKey ? Cal.openEvent({}) : compose('new'), C: () => Cal.openEvent({}), y: agenda,
      e: () => clear('done'), E: () => act('undone'), '#': () => clear('trash'),
      s: () => act('star'), u: () => act('read'), U: () => act('read'), h: snoozeTargets, H: snoozeTargets,
      l: openLabels, L: openLabels, m: muteTargets, w: () => setThreadNotify(), b: blockSender, p: () => inMail(togglePerson), S: sorter,
      D: toggleDarkMail, i: () => { if (S.shown) { S.imgOnce.add(key(S.shown)); show(); } }, v: firstAttachment,
      x: () => { if (S.rows[S.sel]) togglePick(S.sel); },
      n: () => stepMsg(1), N: () => stepMsg(-1), ']': () => stepMsg(1), '[': () => stepMsg(-1),
      q: quickReply, '/': focusSearch, g: armG,
      Backspace: remove, Delete: remove,
      Home: () => toEnd(0), End: () => toEnd(S.rows.length - 1),
      PageDown: () => scroll(1), PageUp: () => scroll(-1),
    };
    if (map[k]) { e.preventDefault(); if (e.repeat && ignoreKeyRepeat(k)) return; map[k](); }
  });

  $('#search').addEventListener('input', () => {
    const v = $('#search').value.trim();
    if (v === S.q && S.qMode === 'local') return;
    clearTimeout(searchT);
    S.q = v; S.qMode = 'local'; beginListScope(); renderTabs();
    searchT = setTimeout(() => load(), 30);
  });
  $('#search').addEventListener('keydown', e => { if (e.key === 'ArrowDown' && S.rows.length) { e.preventDefault(); $('#search').blur(); select(0); } });
  $('#searchForm').addEventListener('submit', e => {
    e.preventDefault(); clearTimeout(searchT);
    S.q = $('#search').value.trim(); S.qMode = S.q ? 'gmail' : 'local';
    beginListScope();
    $('#search').blur();
    if (S.q) store.set('recentQ', [S.q, ...store.get('recentQ', []).filter(x => x !== S.q)].slice(0, 8));
    $('#recent').hidden = true; renderTabs(); load();
  });

  $('#qChips').addEventListener('click', e => {
    const b = e.target.closest('[data-qrm]'); if (!b) return;
    const ops = [...S.q.matchAll(Q_OP)], m = ops[+b.dataset.qrm];
    const v = (S.q.slice(0, m.index) + S.q.slice(m.index + m[0].length)).replace(/\s+/g, ' ').trim();
    $('#search').value = v; S.q = v; S.sel = 0; if (!v) S.qMode = 'local'; renderTabs(); load();
  });

  $('#search').addEventListener('focus', renderRecent);
  $('#search').addEventListener('input', renderRecent);
  const hideRecent = e => {
    if (e.relatedTarget !== $('#search') && !$('#recent').contains(e.relatedTarget)) $('#recent').hidden = true;
  };
  $('#search').addEventListener('blur', hideRecent);
  $('#recent').addEventListener('focusout', hideRecent);
  $('#recent').addEventListener('mousedown', e => e.preventDefault());
  $('#recent').addEventListener('click', e => {
    const b = e.target.closest('[data-rq]'); if (!b) return;
    $('#search').value = store.get('recentQ', [])[+b.dataset.rq] || ''; $('#searchForm').requestSubmit();
  });
}
