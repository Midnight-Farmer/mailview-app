// Inboxes and navigation, phone controls, history layers and sync status.
import { createLayers, dragAxis } from './phone.js';
import * as Cal from './calendar.js';
import * as Chats from './chats.js';
import * as Sorter from './sorter.js';
import { $, P, S, accountColor, esc, has, invoke, key, narrow, phone, shortAcct, store, toast } from './state.js';
import { load, renderList, rowsReady } from './list.js';
import { readSoon, setReading } from './thread.js';
import { closePreview } from './preview.js';
import { closeLabels, closeWhen, labelsOf, plainError, undo } from './actions.js';
import { closeComposer, compose } from './composer.js';
import { CONF, openSettings, settingsBack, toggleHidden } from './settings.js';
import { renderQChips, searchT, toggleCommands } from './commands.js';
import { ask, closeMenu, icon, menuOpen, openMenu, returnFocus, sheetOpen, trapSheet } from './widgets.js';
import { renderToolbar, selectionActions } from './toolbar.js';

// One set of controls across all widths; the modes move to the bottom on a phone.
export const filters = () => ['all', ...S.accounts.map(a => a.email)];
const views = {
  inbox: ['Inbox', 'inbox', 'i'], starred: ['Starred', 'star', 's'],
  snoozed: ['Snoozed', 'clock', 'h'], scheduled: ['Send later', 'later', 'l'],
  waiting: ['Waiting', 'wait', 'w', true], drafts: ['Drafts', 'draft', 'd'],
  sent: ['Sent', 'send', 't'], done: ['Done', 'done', 'e', true], all: ['All mail', 'all', 'a', true],
};
const needs = 'Mailview/Needs you';
export const viewName = v => v === 'label:' + needs ? 'Needs you' : views[v]?.[0] || v.replace(/^label:/, '');

function initViews() {
  const buttons = Object.entries(views).map(([v, [name, glyph, shortcut, more]]) =>
    `<button class="side-item rail-btn${more ? ' extra-view' : ''}" data-view="${v}" data-tip="${name}" data-tip-side="right" data-key="g ${shortcut}" aria-label="${name}">
      ${icon(glyph)}<span class="nm">${name}</span><span${v === 'inbox' ? ' id="railBadge"' : ''} class="badge" hidden></span></button>`);
  $('#phoneViews').innerHTML = buttons.join('') + `<button id="moreViews" class="side-item desktop-only" data-tip-side="right">${icon('chevron-down')}<span class="nm"></span></button>`;
  const more = $('#moreViews');
  function expand() {
    const name = P.moreViews ? 'Less' : 'More';
    more.dataset.tip = name + ' views';
    more.setAttribute('aria-label', more.dataset.tip);
    more.setAttribute('aria-expanded', String(!!P.moreViews));
    more.querySelector('.nm').textContent = name;
    $('#phoneViews').classList.toggle('expanded', !!P.moreViews);
  }
  more.onclick = () => { P.moreViews = !P.moreViews; store.set('prefs', P); expand(); };
  expand();
}

// Accounts left out of "All inboxes" still have their own inbox and search results.
export const hiddenAll = () => (CONF.hideFromAll || []).map(e => e.toLowerCase());
export const isHidden = e => hiddenAll().includes(String(e || '').toLowerCase());

function accountItem(f, i) {
  const all = f === 'all', hidden = !all && isHidden(f);
  const name = all ? 'All inboxes' : shortAcct(f);
  const tip = esc(all ? name : f + (hidden ? ' (hidden from All inboxes)' : ''));
  const current = S.filter === f || (S.accounts.length === 1 && !all);
  return `<li class="account-row${hidden ? ' hid' : ''}">
    <button class="side-item" data-f="${esc(f)}" aria-current="${current}" data-tip="${tip}" data-tip-side="right" aria-label="${tip}"${i < 10 ? ` data-key="${i}"` : ''}>
      ${all ? icon('inbox') : `<span class="dot" style="background:${esc(accountColor(f))}"></span>`}
      <span class="nm">${esc(name)}</span>${hidden ? icon('eye-off') : ''}<span class="ct" hidden></span>
    </button>${all ? '' : `<button class="icon-btn account-menu" aria-haspopup="menu" aria-expanded="false" data-tip="Account options" data-tip-side="right" aria-label="Options for ${esc(f)}">${icon('more')}</button>`}</li>`;
}

export async function removeAccount(email) {
  if (window.MAILVIEW_REMOTE || !await ask({
    title: `Remove ${email} from Mailview?`, text: 'This deletes the saved sign-in and cached mail on this computer. Your Gmail account stays intact.',
    yes: 'Remove account', danger: true,
  })) return false;
  try {
    await invoke('remove_account', { account: email });
    S.accounts = await invoke('get_accounts');
    S.rowsAll = S.rowsAll?.filter(r => r.account !== email);
    setFilter('all');
    return true;
  } catch (e) { plainError(e, 'remove this account', () => removeAccount(email)); return false; }
}

function accountMenu(button) {
  const email = button.closest('.account-row').querySelector('[data-f]').dataset.f, hidden = isHidden(email);
  const items = [{
    label: hidden ? 'Show in All inboxes' : 'Hide from All inboxes', icon: hidden ? 'eye' : 'eye-off', run: () => toggleHidden(email),
  }];
  if (!window.MAILVIEW_REMOTE) items.push(null, { label: 'Remove account…', danger: true, icon: 'trash', run: () => removeAccount(email) });
  openMenu(button, items, { title: shortAcct(email) });
}

// The buttons are made again when one of them is chosen: keep the focus on the same one.
function redraw(box, html) {
  const at = [...box.querySelectorAll('button')].indexOf(document.activeElement);
  box.innerHTML = html;
  if (at >= 0) box.querySelectorAll('button')[at]?.focus({ preventScroll: true });
}

const inboxCounts = new Map();
function chooseInbox(e) {
  const searching = e.currentTarget.id === 'searchScope';
  const items = filters().map(f => ({
    label: f === 'all' ? 'All inboxes' : f,
    color: f === 'all' ? '' : accountColor(f),
    icon: f === 'all' ? 'inbox' : '',
    hint: `${inboxCounts.get(f) || 0} unread`,
    checked: S.filter === f,
    run: () => {
      if (f !== S.filter) setFilter(f);
      if (searching && !S.q) focusSearch();
    },
  }));
  openMenu(e.currentTarget, items, { title: 'Inboxes' });
}

function count(el, n) {
  const text = n ? n > 99 ? '99+' : String(n) : '';
  if (el.textContent === text) return;
  el.textContent = text;
  el.hidden = !n;
}

// Drafts and Send later come from their own lists. Never fetch either to count it.
let tabsStamp = '', countScope = '';
const viewCounts = new Map();
export function renderTabs(viewLoaded = false) {
  const counts = inboxCounts, hidden = new Set(hiddenAll());
  counts.clear();
  let total = 0;
  for (const r of S.rowsAll || []) {
    if (!has(r, 'UNREAD') || !has(r, 'INBOX')) continue;
    counts.set(r.account, (counts.get(r.account) || 0) + 1);
    if (!hidden.has(r.account.toLowerCase())) total++;
  }
  counts.set('all', total);
  const scope = JSON.stringify([S.accounts, S.filter, CONF.hideFromAll]);
  if (countScope !== scope) {
    countScope = scope;
    viewCounts.clear();
    redraw($('#tabs'), filters().map((f, i) => !i && S.accounts.length < 2 ? '' : accountItem(f, i)).join(''));
  }
  if (viewLoaded && !S.q && (S.view === 'drafts' || S.view === 'scheduled')) viewCounts.set(S.view, S.rows.length);
  const stamp = JSON.stringify([scope, S.view, S.q, S.qMode, S.splits]);
  if (tabsStamp !== stamp) {
    tabsStamp = stamp;
    document.querySelectorAll('#phoneViews [data-view]').forEach(b => b.setAttribute('aria-current', String(!S.q && b.dataset.view === S.view)));
    if (!S.q) {
      $('#view').textContent = viewName(S.view);
      $('#scopeResults').textContent = '';
    } else if (!viewLoaded) {
      $('#view').textContent = 'Search';
      $('#scopeResults').textContent = '';
      $('#viewCount').hidden = true;
    }
    $('#searchScope span').textContent = S.filter === 'all' ? 'All inboxes' : S.filter;
    $('#crumbAcct').hidden = S.filter === 'all';
    $('#crumbAcct').textContent = S.filter === 'all' ? '' : shortAcct(S.filter);
    renderQChips();
    $('#searchHint').hidden = !S.q;
    $('#searchHint > span').innerHTML = S.qMode === 'gmail' ? 'Gmail and local results.'
      : 'Local results.<span class="desktop-only"> Press Enter to search Gmail too.</span>';
    renderSplits();
    searchOpen(!!S.q || document.activeElement === $('#search'));
  }
  for (const b of $('#tabs').querySelectorAll('[data-f]')) count(b.querySelector('.ct'), counts.get(b.dataset.f));
  count($('#railBadge'), counts.get(S.filter));
  count($('#modeMailBadge'), total);
  for (const v of ['drafts', 'scheduled']) count($(`[data-view="${v}"] .badge`), viewCounts.get(v));
}
const LABELS_ASKED = new Set();
// A split shows only when the inbox in view has that label (mail triage may be off for some inboxes).
export function splitsHere() {
  const configured = S.splits || [];
  const accts = S.filter === 'all' ? S.accounts.map(a => a.email) : [S.filter];
  const known = accts.filter(a => S.labels?.[a]);
  if (known.length < accts.length) {
    for (const a of accts) {
      if (S.labels?.[a] || LABELS_ASKED.has(a)) continue;
      LABELS_ASKED.add(a);
      labelsOf(a).then(renderSplits, () => LABELS_ASKED.delete(a));
    }
    if (!known.length) return configured;
  }
  const splits = configured.includes(needs) ? configured : [...configured, needs];
  return splits.filter(n => known.some(a => S.labels[a].some(l => l.name === n)));
}
export function renderSplits() {
  const list = splitsHere();
  $('#splits').previousElementSibling.hidden = !list.length;
  redraw($('#splits'), list.map(n => {
    const label = esc(viewName('label:' + n));
    return `<li><button class="side-item" data-split="${esc(n)}" aria-current="${!S.q && S.view === 'label:' + n}" data-tip="${label}" data-tip-side="right" aria-label="${label}">
      ${icon('tag')}<span class="nm">${label}</span></button></li>`;
  }).join(''));
}

const wide = matchMedia('(min-width: 1100px)');
let releaseDrawer;
export function sideOpen(on) {
  const drawer = !wide.matches && on;
  const collapsed = !phone() && (wide.matches ? !!P.sidebarCollapsed : !drawer);
  if (!drawer && releaseDrawer) {
    releaseDrawer();
    releaseDrawer = null;
    $('#sidebar').removeAttribute('role');
    $('#sidebar').removeAttribute('aria-modal');
  }
  document.body.classList.toggle('side-open', drawer);
  document.body.classList.toggle('side-compact', collapsed);
  const button = $('#sideToggle');
  button.dataset.tip = collapsed ? 'Expand sidebar' : 'Collapse sidebar';
  button.setAttribute('aria-label', button.dataset.tip);
  button.setAttribute('aria-expanded', String(!collapsed));
  $('#sideBtn').setAttribute('aria-expanded', String(drawer));
  if (drawer && !releaseDrawer) {
    const side = $('#sidebar');
    side.setAttribute('role', 'dialog');
    side.setAttribute('aria-modal', 'true');
    releaseDrawer = trapSheet(side);
    $('#sideScrim').inert = false;
    $(phone() ? '#sideClose' : '#sideToggle').focus({ preventScroll: true });
  }
  syncLine();
}

function toggleSidebar() {
  if (wide.matches) {
    P.sidebarCollapsed = !P.sidebarCollapsed;
    store.set('prefs', P);
    sideOpen(false);
  } else sideOpen(!document.body.classList.contains('side-open'));
}

function searchOpen(on) {
  document.body.classList.toggle('searching', on);
  $('#searchBtn').setAttribute('aria-expanded', String(on));
  $('#search').tabIndex = phone() && !on ? -1 : 0;
}

export function focusSearch() {
  if (S.mode !== 'mail') setMode('mail');
  if (!$('#pickHeader').hidden) return false;
  if (phone() && S.reading) setReading(false);
  searchOpen(true);
  $('#search').focus();
  return true;
}

function cancelSearch() {
  $('#search').blur();
  if (S.q) { setView(S.view); return $('#searchBtn').focus({ preventScroll: true }); }
  // Clearing the final character already queued the unfiltered list.
  // Let that request (or the in-flight load) finish when only closing the field.
  $('#search').value = '';
  searchOpen(false);
  returnFocus();
}

let choosing = false, toolsStamp = '';
const pickId = id => id === 'labels' ? 'label' : id;
function renderPickTools() {
  const actions = selectionActions();
  const stamp = actions.map(a => a.id + a.label).join('|');
  if (toolsStamp === stamp) return;
  toolsStamp = stamp;
  const tools = $('.pick-tools'), focus = document.activeElement?.dataset.pick;
  tools.innerHTML = actions.map(a => `<button class="btn quiet" data-pick="${pickId(a.id)}" data-tip="${esc(a.label)}" data-key="${esc(a.key)}">${icon(a.icon)}${esc(a.label)}</button>`).join('');
  if (focus) (tools.querySelector(`[data-pick="${focus}"]`) || $('#cancelPick')).focus({ preventScroll: true });
}

export function phoneActions() {
  const mobile = phone(), selectable = rowsReady() && !!S.rows.length && !S.rows[0].sid;
  if (!mobile || S.picked.size || !selectable) choosing = false;
  const picking = choosing || !!S.picked.size;
  document.body.classList.toggle('picking', picking);
  const header = $('#pickHeader');
  if (header.hidden === picking) {
    const inside = header.contains(document.activeElement);
    header.hidden = !picking;
    $('#searchForm').inert = picking;
    if (inside) returnFocus();
  }
  const select = $('#selectMode'), all = $('#selectAll'), guide = $('#swipeGuide');
  if (select.hidden === selectable) select.hidden = !selectable;
  if (select.disabled === selectable) select.disabled = !selectable;
  if (all.disabled === selectable) all.disabled = !selectable;
  const gmail = $('#searchGmail'), local = !!S.q && S.qMode === 'local' && !!S.rows.length;
  if (gmail.hidden === local) gmail.hidden = !local;
  const teach = mobile && selectable && !P.swipeLearned && S.view === 'inbox' && !S.q;
  if (guide.hidden === teach) guide.hidden = !teach;
  if (picking) {
    const label = `${S.picked.size} selected`;
    if ($('#pickedCount').textContent !== label) $('#pickedCount').textContent = label;
    if (!mobile) renderPickTools();
  }
  // The phone's bottom bar uses the same selectionActions as the desktop header.
  renderToolbar(S.rows[S.sel]);
}

export function dismissGuide() {
  if (P.swipeLearned) return;
  P.swipeLearned = true;
  store.set('prefs', P);
  $('#swipeGuide').hidden = true;
}

function enterMail() {
  if (S.mode !== 'mail') setMode('mail');
  if (S.reading) setReading(false);
  if (document.body.classList.contains('side-open')) sideOpen(false);
}
export function setFilter(f) {
  enterMail();
  clearTimeout(searchT);
  S.filter = f;
  renderTabs(); load();
}
export function cycleFilter(d) { const f = filters(); setFilter(f[(f.indexOf(S.filter) + d + f.length) % f.length]); }
export function setView(v) {
  enterMail();
  clearTimeout(searchT);
  S.view = v; S.q = ''; S.qMode = 'local'; $('#search').value = '';
  searchOpen(false);
  renderTabs(); load();
}

export function setMode(m) {
  if (document.body.classList.contains('side-open')) sideOpen(false);
  if (S.mode === 'mail' && m !== 'mail') {
    if (!$('#person').hidden) $('#psClose').click();
    if (Sorter.isOpen()) Sorter.toggle(false);
    if (Cal.agendaOpen()) Cal.toggleAgenda(false);
  }
  S.mode = m; document.body.classList.toggle('chat-mode', m === 'chats');
  document.body.classList.toggle('cal-mode', m === 'calendar');
  $('#chats').hidden = m !== 'chats';
  Cal.showCalendar(m === 'calendar');
  document.querySelectorAll('.mode-btn').forEach(b => b.setAttribute('aria-current', String(b.dataset.mode === m)));
  if (m !== 'mail' && !document.activeElement?.matches('.mode-btn')) document.activeElement?.blur();
  else if (S.readHeld) { const k = S.readHeld; S.readHeld = ''; readSoon(k); }
  if (m === 'chats') Chats.shown();
}

export async function addAccount() {
  toast('Finish the sign-in in your browser…', 0);
  try { const email = await invoke('add_account'); S.accounts = await invoke('get_accounts'); toast(`Signed in: ${esc(email)}`); renderTabs(); load(); }
  catch (e) { plainError(e, 'add this account', addAccount); }
}

// The list, sheets and chat already have close buttons. Keep one history
// entry for each visible layer, and use the same close paths on Back.
export function phoneHistory() {
  const stack = createLayers({ push: depth => history.pushState({ depth }, ''), go: delta => history.go(delta) });
  history.replaceState({ depth: 0 }, ''); // A page reload keeps the old entry's depth.
  const visible = id => { const el = $(id); return el && !el.hidden; };
  function sync() {
    if (!phone()) return stack.set([]);
    const search = $('#search');
    const layers = [];
    if (S.mode === 'mail') {
      if (document.body.classList.contains('searching') || S.q || search.value) layers.push(cancelSearch);
      if (visible('#pickHeader')) layers.push(() => $('#cancelPick').click());
      if (S.reading) layers.push(() => setReading(false));
    }
    if (S.mode === 'chats') {
      if ($('#chatSearch').value || document.activeElement === $('#chatSearch')) layers.push(() => {
        const el = $('#chatSearch'); el.blur(); el.value = ''; el.dispatchEvent(new Event('input'));
      });
      if ($('#chatBody').classList.contains('open')) layers.push(() => $('[data-cback]').click());
    }
    if (document.body.classList.contains('side-open')) layers.push(() => sideOpen(false));
    if (S.mode === 'mail') {
      if (Sorter.isOpen()) layers.push(() => Sorter.toggle(false));
      if (visible('#person')) layers.push(() => $('#psClose').click());
      if (Cal.agendaOpen()) layers.push(() => Cal.toggleAgenda(false));
    }
    if (visible('#preview')) layers.push(closePreview);
    if (visible('#composer')) layers.push(() => closeComposer());
    if (visible('#cvPop')) layers.push(Cal.closePop);
    if (visible('#event')) layers.push(() => $('#evCancel').click());
    if (visible('#settings')) {
      layers.push(() => $('#settings [data-close]').click());
      if ($('#settings[data-detail]')) layers.push(settingsBack);
    }
    if (visible('#help')) layers.push(() => $('#help [data-close]').click());
    if (visible('#labels')) layers.push(closeLabels);
    if (visible('#when')) layers.push(closeWhen);
    for (const id of ['#chatNewBox', '#chatGroupMenu', '#linkAsk', '#lightbox']) if ($(id)) layers.push(() => $(id)?.click());
    if (window.mailview?.paletteOpen?.()) layers.push(() => window.mailview.closePalette());
    if (menuOpen()) layers.push(() => closeMenu(true));
    if ($('#askBox')) layers.push(() => $('#askBox [data-ask=no]')?.click());
    stack.set(layers);
  }
  // Watch only layer state, not mail content or the list's child mutations.
  const watch = new MutationObserver(sync);
  watch.observe(document.body, { attributes: true, attributeFilter: ['class'], childList: true });
  for (const el of document.querySelectorAll('.overlay, #settings, #help, #agenda, #person, #event, #cvPop, #sorter, #composer, #preview, #chatBody, #mv-react, #view')) {
    watch.observe(el, { attributes: true, attributeFilter: ['hidden', 'class', 'style', 'data-detail'], childList: el.id === 'view' });
  }
  for (const el of [$('#search'), $('#chatSearch')]) {
    for (const event of ['focus', 'blur', 'input']) el.addEventListener(event, () => queueMicrotask(sync));
  }
  narrow.addEventListener('change', sync);
  window.addEventListener('popstate', e => stack.pop(e.state?.depth || 0));
  sync();
}

export let syncTimer, syncMessage = '';
let syncError = '', synced = '';
export function syncLine() {
  const el = $('#phoneSync'), sync = $('.side-foot .sync'), offline = $('#offline'), status = $('#status');
  const problem = !offline.hidden ? offline.textContent : status.textContent || syncError;
  const busy = !!syncTimer && !problem;
  const text = busy ? 'Checking mail…' : synced || 'Waiting for sync';
  const state = $('#syncState');
  state.textContent = syncError || text;
  state.hidden = !offline.hidden || !!status.textContent;
  status.hidden = !offline.hidden;
  sync.classList.toggle('trouble', !!problem);
  sync.classList.toggle('busy', busy);
  sync.querySelector('use').setAttribute('href', `#i-${problem ? 'toast-error' : busy ? 'chat-refresh' : synced ? 'done' : 'clock'}`);
  const compact = document.body.classList.contains('side-compact');
  if (compact) sync.dataset.tip = problem || text;
  else delete sync.dataset.tip;
  sync.tabIndex = compact ? 0 : -1;
  el.textContent = window.MAILVIEW_NET?.online === false ? 'Offline. Waiting for your Mac.' : problem || syncMessage;
  el.hidden = !el.textContent;
  el.classList.toggle('busy', busy);
}
export function finishSync(error = '') {
  syncError = error;
  if (!error) synced = `Synced ${new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
  clearTimeout(syncTimer); syncTimer = null;
  if (syncMessage) syncMessage = error || synced;
  syncLine();
}
export function refreshMail(quiet = false) {
  if (syncTimer) return;
  syncError = '';
  syncTimer = setTimeout(() => finishSync('Still waiting for a sync.'), 8000);
  syncMessage = quiet ? '' : 'Checking mail…'; syncLine();
  invoke('sync_now').catch(e => {
    finishSync('Could not check mail.');
    if (!quiet) plainError(e, 'check mail', refreshMail);
  });
}

let drawerStart;

export function initShell() {
  initViews();
  const modes = $('.modes'), search = $('#search');
  function layout() {
    sideOpen(false);
    (phone() ? $('.app') : $('#sideNav')).prepend(modes);
    searchOpen(!!search.value || document.activeElement === search);
  }
  layout();
  narrow.addEventListener('change', layout);
  wide.addEventListener('change', () => sideOpen(false));
  document.addEventListener('keydown', e => {
    if (!phone() && !e.altKey && !e.shiftKey && (e.metaKey || e.ctrlKey) && e.key === '\\' && !menuOpen() && !sheetOpen()) {
      e.preventDefault();
      if (!e.repeat) toggleSidebar();
    }
  });
  // Between phone and wide the sidebar is a drawer: close it before its button opens something.
  $('.side-foot').addEventListener('click', e => {
    if (e.target.closest('button') && document.body.classList.contains('side-open')) sideOpen(false);
  }, true);
  $('#sideToggle').onclick = toggleSidebar;
  $('#commandsBtn').onclick = () => toggleCommands();
  $('#sideClose').onclick = $('#sideScrim').onclick = () => sideOpen(false);
  $('#sideBtn').onclick = () => sideOpen(true);
  $('#titleMenu').onclick = $('#searchScope').onclick = chooseInbox;
  $('#phoneViews').onclick = e => {
    const button = e.target.closest('[data-view]');
    if (button) setView(button.dataset.view);
  };
  $('#splits').onclick = e => {
    const button = e.target.closest('[data-split]');
    if (button) setView('label:' + button.dataset.split);
  };
  $('#tabs').onclick = e => {
    const menu = e.target.closest('.account-menu');
    if (menu) return accountMenu(menu);
    const account = e.target.closest('[data-f]');
    if (account) setFilter(account.dataset.f);
  };
  $('#tabs').oncontextmenu = e => {
    const account = e.target.closest('[data-f]');
    if (phone() || !account || account.dataset.f === 'all') return;
    e.preventDefault();
    accountMenu(account);
  };
  $('#phoneSettings').onclick = () => { sideOpen(false); openSettings(); };
  $('#phoneSorter').onclick = () => { sideOpen(false); Sorter.toggle(); };
  $('#phoneCommands').onclick = () => { sideOpen(false); toggleCommands(); };
  $('#searchBtn').onclick = focusSearch;
  $('#cancelSearch').onclick = cancelSearch;
  $('#clearSearch').onclick = () => {
    search.value = '';
    search.dispatchEvent(new Event('input'));
    search.focus();
  };
  search.addEventListener('focus', () => searchOpen(true));
  search.addEventListener('keydown', e => {
    if (phone() && e.key === 'Escape' && !search.value) searchOpen(false);
  });
  $('#toast').addEventListener('click', e => {
    if (e.target.closest('[data-undo]')) { $('#toast').hidden = true; undo(); return; }
    const su = e.target.closest('[data-sort-undo]');
    if (su) {
      $('#toast').hidden = true;
      invoke('sort_undo', { runId: su.dataset.sortUndo || null }).then(r => {
        toast(`Sort undone (${esc(r?.undone || 0)})`, 2000); load(true);
      }).catch(err => plainError(err, 'undo this sort'));
      return;
    }
    const rule = e.target.closest('[data-sort-rule]');
    if (rule) {
      $('#toast').hidden = true;
      invoke('sort_add_rule', { email: rule.dataset.sortRule }).then(() => {
        toast('Rule saved. Mail from that sender will be archived.', 2500);
      }).catch(err => plainError(err, 'save this rule'));
    }
  });
  // Phone keyboard: size the app to the visible part, hide the tab bar while typing.
  if (window.visualViewport) {
    const vv = visualViewport, fit = () => {
      if (vv.scale > 1.01) return; // Pinched to read: the app keeps its size.
      const kb = innerHeight - vv.height > 120;
      document.documentElement.style.setProperty('--app-h', `${Math.round(vv.height)}px`);
      document.documentElement.style.setProperty('--app-y', `${Math.round(vv.offsetTop)}px`);
      document.body.classList.toggle('kb', kb);
      if (!kb) scrollTo(0, 0);
      else if (phone() && document.activeElement?.id === 'qrBody') $('#qr').scrollIntoView({ block: 'nearest' });
    };
    vv.addEventListener('resize', fit); vv.addEventListener('scroll', fit); fit();
  }
  $('#composeFab').onclick = $('#composeBtn').onclick = () => {
    if (S.mode !== 'mail') setMode('mail');
    else if (document.body.classList.contains('side-open')) sideOpen(false);
    compose('new');
  };
  const composeButton = $('#composeBtn');
  new MutationObserver(() => {
    composeButton.classList.toggle('primary', $('#composer').hidden);
  }).observe($('#composer'), { attributes: true, attributeFilter: ['hidden'] });
  $('#dismissGuide').onclick = dismissGuide;
  $('#selectMode').onclick = e => {
    if (!rowsReady()) return;
    choosing = true;
    phoneActions();
    if (!e.detail) $('#cancelPick').focus({ preventScroll: true });
  };
  $('#cancelPick').onclick = () => { choosing = false; S.picked.clear(); renderList(); };
  $('#selectAll').onclick = () => {
    if (!rowsReady()) return;
    for (const r of S.rows) if (!r.sid) S.picked.add(key(r));
    renderList();
  };
  $('#pickHeader').addEventListener('click', e => {
    if (!rowsReady()) return;
    const b = e.target.closest('[data-pick]');
    if (b) selectionActions().find(a => pickId(a.id) === b.dataset.pick)?.run(b);
  });
}

export function initNavigation() {
  document.querySelectorAll('.mode-btn').forEach(b => b.addEventListener('click', () => setMode(b.dataset.mode)));
  $('#addAccount').addEventListener('click', addAccount);
  $('.side').addEventListener('touchstart', e => { drawerStart = e.touches[0]; }, { passive: true });
  $('.side').addEventListener('touchend', e => {
    if (!phone() || !drawerStart) return;
    const end = e.changedTouches[0], dx = drawerStart.clientX - end.clientX;
    if (dx > 60 && dragAxis(dx, drawerStart.clientY - end.clientY) === 'x') sideOpen(false);
  });
}
