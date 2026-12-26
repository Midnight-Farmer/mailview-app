// Mailview UI. Plain ES module, no build step. Talks to the Rust core through Tauri.
// Startup, core events and wake/sync wiring.
import { onZoomError } from './zoom.js';
import { shouldWake } from './sync.js';
import * as Cal from './calendar.js';
import * as Chats from './chats.js';
import * as Sorter from './sorter.js';
import { $, accountColor, esc, fmtDate, fullDate, initPrefs, invoke, listen, narrow, P, phone, S, toast, toastError, toastOffer } from './state.js';
import {
  finishSync, initNavigation, initShell, phoneHistory, refreshMail, renderSplits, setMode, setView,
  sideOpen, splitsHere, syncLine, syncTimer,
} from './shell.js';
import { CACHED_VIEWS, avatar, initList, listBox, load, renderList, started, touchList } from './list.js';
import { initThread, lazyPic, openThread, pic, setReading, show } from './thread.js';
import { initPerson, togglePerson } from './person.js';
import { initPreview } from './preview.js';
import { initActions, loadThreadNotify, undo } from './actions.js';
import { initComposer, openComposer, screens, wireSuggest } from './composer.js';
import { initSettings, initSettingsLoad } from './settings.js';
import { initCommands } from './commands.js';
import { icon, initWidgets, menuOpen, sheetOpen } from './widgets.js';
import { hideWelcome, showWelcome } from './welcome.js';

initWidgets();
initPrefs();
initShell();
initList(start);
initThread();
initPreview();
initActions();
initComposer();
initSettings();
initCommands();
initNavigation();

// ---------- events from the core (sync, snooze wake-ups, Claude via MCP) ----------
const status = S.accountStatus = {};
listen('changed', () => {
  if (syncTimer) finishSync();
  if (!started) return;
  const notifications = loadThreadNotify();
  if (!S.q && !CACHED_VIEWS.includes(S.view) && S.view !== 'drafts') return notifications;
  if (S.q && S.qMode === 'gmail') return notifications;
  return Promise.all([notifications, load(true)]);
});
listen('status', ({ payload }) => {
  status[payload.account] = payload.ok ? '' : payload.message || 'Could not check mail.';
  const errs = Object.values(status).filter(Boolean);
  $('#status').textContent = errs.join(' · ');
  finishSync($('#status').textContent);
});
listen('notice', ({ payload }) => toast(esc(payload.message), 6000));
listen('sorted', ({ payload }) => {
  if (!payload || !payload.n) return;
  // A background run stays off the z history (it would land on top of your own archives).
  // Its toast has its own Undo; the Sorter panel has Undo run.
  toastOffer(`${esc(payload.summary)} <button type="button" data-sort-undo="${esc(payload.runId || '')}">Undo sort</button>`, 8000);
});
// A proposal can arrive during a send, a modal or even another proposal's async load.
// Its notice must survive ordinary toasts without replacing Send's Undo.
const proposals = [];
let opening = false;
function busy() {
  let el = document.activeElement;
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
  return S.compose || !$('#composer').hidden || S.pendingSend || S.taking || $('#qrBody')?.value ||
    el?.matches('input, textarea, select, [role=textbox]') || el?.isContentEditable ||
    el?.closest('dialog, [role=dialog], [role=alertdialog]') || window.mailview?.paletteOpen?.() ||
    sheetOpen() || menuOpen() || Cal.eventOpen();
}
function showOffer(hint = '') {
  let box = $('#agentOffer');
  if (!box) {
    $('#toast').insertAdjacentHTML('afterend', `<div class="toast" id="agentOffer" role="status" aria-live="polite" aria-atomic="true" hidden>
      <div class="toast-line"><span class="toast-message"></span><button class="btn quiet">Open</button>
      <button class="icon-btn" aria-label="Dismiss proposal">${icon('x')}</button></div></div>`);
    box = $('#agentOffer');
    box.querySelector('.btn').onclick = () => openProposal();
    box.querySelector('.icon-btn').onclick = () => { if (!opening) { proposals.shift(); showOffer(); } };
  }
  box.hidden = !proposals.length;
  if (box.hidden) return;
  const { event, payload: p } = proposals[0];
  const title = event ? `Event from ${p.agent}: ${p.summary}` : `Draft from ${p.agent?.name || 'agent'}: ${p.subject || '(no subject)'}`;
  const count = proposals.length > 1 ? `${proposals.length} ${proposals.some(q => q.event) ? 'proposals' : 'drafts'} · ` : '';
  box.querySelector('.toast-message').textContent = count + title + (hint ? ` · ${hint}` : '');
}
async function openProposal(immediate) {
  if (opening) return;
  const { event, payload } = proposals[0];
  const clicked = !immediate;
  const blocked = () => busy() || (!event && S.mode !== 'mail');
  if (clicked && !event && !busy() && S.mode !== 'mail') setMode('mail');
  if (blocked()) return showOffer(clicked ? 'Finish what you’re working on, then choose Open.' : '');
  opening = true;
  try {
    // Re-read deferred drafts: they may have been edited or removed on another device.
    const p = immediate || (event ? payload : await invoke('open_draft', { account: payload.account, threadId: payload.threadId }));
    if (clicked && !event && p.draftId !== payload.draftId) throw Error('This draft changed. Check Drafts.');
    if (blocked()) return;
    const opened = event ? await Cal.openEvent(p, blocked) : await openComposer(p, null, blocked);
    if (opened) {
      proposals.shift();
      if (!clicked && window.__TAURI_INTERNALS__) invoke('show_proposal').catch(e => toast(esc(String(e))));
    }
  } catch (e) {
    toast(esc(String(e)), 5000);
  } finally {
    opening = false;
    if (proposals.length || $('#agentOffer')) showOffer();
  }
}
for (const name of ['open-draft', 'open-event']) listen(name, ({ payload }) => {
  const event = name === 'open-event';
  // Keep no attachment bytes in a waiting notice.
  const first = !proposals.length;
  const { account, draftId, threadId, subject, agent } = payload;
  proposals.push({ event, payload: event ? payload : { account, draftId, threadId, subject, agent } });
  if (first) return openProposal(payload);
  showOffer();
});
listen('open-thread', ({ payload: p }) => {
  if (!$('#composer').hidden) return toast('Claude asked to open a conversation. Close the composer first.');
  openThread(p);
});
listen('offline', ({ payload }) => { $('#offline').hidden = !payload.pending; syncLine(); });

Cal.init({ esc, toast, accounts: () => S.accounts, color: accountColor, wireSuggest, closePerson: () => { if (P.person) togglePerson(); if (Sorter.isOpen()) Sorter.toggle(false); } });
// One right-side panel at a time: the sorter closes the person panel and the agenda.
Sorter.init({ esc, toast, openThread: p => { setMode('mail'); openThread(p); }, reload: () => load(true), setView,
  onOpen: () => { if (P.person) togglePerson(); if (Cal.agendaOpen()) Cal.toggleAgenda(false); sideOpen(false); } });
$('#sorterBtn').addEventListener('click', () => Sorter.toggle());
$('#undoCtl').addEventListener('click', () => undo());
Chats.init({ esc, toast, avatar, fmtDate, fullDate, color: accountColor, accounts: () => S.accounts, wireSuggest, pic, lazyPic });
$('#agendaBtn').addEventListener('click', () => {
  if (S.mode !== 'mail') { setMode('mail'); Cal.toggleAgenda(true); }
  else Cal.toggleAgenda();
});
// Focus and visibility fire together when the window comes back. One wake, one sync.
let wokeAt = 0;
function wakeSync() {
  const now = Date.now();
  if (!shouldWake(wokeAt, now)) return;
  wokeAt = now;
  refreshMail(true);
}
window.addEventListener('focus', wakeSync);
// The phone app does not get window focus when it is shown again.
document.addEventListener('visibilitychange', () => { if (!document.hidden) wakeSync(); });
phoneHistory();
touchList(listBox, refreshMail);
touchList($('#empty'), refreshMail);
touchList($('#chatList'), () => $('#chatRefresh').click());
window.MAILVIEW_NET?.onChange?.(syncLine); syncLine();
// In the Mac app ⌘+ comes here too, in the middle of anything: the open mail stays open, and a text
// field keeps the focus. Else the next letters are shortcuts. A phone that turns goes back to its list.
narrow.addEventListener('change', () => {
  const field = $('#qrBody'), caret = field && document.activeElement === field && [field.selectionStart, field.selectionEnd];
  renderList();
  if (!phone()) show();
  else if (document.activeElement === $('#search') || !S.reading && (window.MAILVIEW_REMOTE || S.mode !== 'mail' || !S.shown)) setReading(false);
  else if (S.mode !== 'mail' || !S.shown || !$('#composer').hidden) { S.reading = true; document.body.classList.add('reading'); show(); }
  else setReading(true);
  if (caret) { $('#qrBody')?.focus({ preventScroll: true }); $('#qrBody')?.setSelectionRange(...caret); }
});
onZoomError(error => toastError('This size is used until you quit, but it is not saved.', String(error)));
if (!phone() && $('#mv-react')) screens();
initPerson();

function start() {
  const accounts = invoke('get_accounts').then(list => {
    S.accounts = list;
    if (!list.length) showWelcome();
    else { hideWelcome(); splitsHere(); }
  });
  initSettingsLoad();

  invoke('splits').then(list => { S.splits = list; if (started) renderSplits(); }, () => {});
  invoke('pending_ops').then(n => { $('#offline').hidden = !n; syncLine(); }).catch(() => {});
  loadThreadNotify();
  // Give already-resolved accounts a chance to start their label lookups too.
  queueMicrotask(() => load(false, accounts));
}
start();
