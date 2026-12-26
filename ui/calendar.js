// Calendar UI: agenda panel, New event form, invite card context, calendar access.
// app.js calls init() once with its helpers; everything else stays in this file.
import { addDays, clockMinutes, guestTokens, localMs, groupAgenda, fmtRange, responseLabel, answerOf, eventReq, checkEvent, defaultStart, offAccount, dateKey, clashesWith,
  viewRange, stepAnchor, rangeLabel, onDay, layoutDay, dayStart, span, VIEWS, viewName, initialView, dragRange, clickRange, rangeText,
  swipeStep, canEdit, canDelete, guestList, needsNotifyChoice, fixedOthers, guestsKnown, otherPeople, sendUpdatesFor, editFields, updateReq, emptyUpdate, allDayLanes, acctLabel } from './cal.js';
import { ask, icon, openMenu, dragSheet, trapSheet } from './widgets.js';
import { S, toastError } from './state.js';
import { setMode } from './shell.js';
import { plainError } from './actions.js';
import { gAction, ignoreKeyRepeat } from './keys.js';
const { invoke } = window.__TAURI__.core;
const $ = s => document.querySelector(s);
const pad = n => String(n).padStart(2, '0');

let X = null; // { esc, toast, accounts(), color(email), wireSuggest(el), closePerson() }
const C = { status: null, open: false, seq: 0, days: 3, formSeq: 0 };
const esc = s => X.esc(s);
const label = e => acctLabel(e, X.accounts().map(a => a.email));

export function init(ctx) {
  X = ctx;
  document.body.insertAdjacentHTML('beforeend', `<div class="panel-scrim" id="agScrim" hidden></div>
    <aside id="agenda" class="agenda" hidden aria-label="Agenda" tabindex="-1">
      <header class="panel-head sheet-head ag-head"><span class="panel-title">Agenda</span>
        <button class="btn quiet" id="agDays" aria-haspopup="menu" aria-expanded="false" data-tip="Days to show"></button>
        <button class="btn" id="agNew" data-tip="New event" data-key="Shift C">New event</button>
        <button class="icon-btn" id="agClose" aria-label="Close" data-tip="Close" data-key="Esc">${icon('x')}</button>
      </header>
      <div class="panel-scroll" id="agBody"></div>
    </aside>${FORM}`);
  wireAgenda();
  wireForm();
  initView();
}

// ---------- calendar access per account ----------
export async function calStatus(fresh = false) {
  if (!C.status || fresh) C.status = await invoke('calendar_status').catch(() => []);
  return C.status;
}
const isOn = email => (C.status || []).some(s => s.email === email && s.calendar);
export async function turnOn(email) {
  X.toast(`Google opens in your browser. Pick ${esc(email)} and allow calendar access…`, 0);
  try {
    await invoke('add_account', { expect: email });
    await calStatus(true);
    if (isOn(email)) X.toast(`Calendar is on for ${esc(email)}`, 6000);
    else toastError(`Google did not give calendar access for ${email}.`, 'Try again and check the calendar box.');
  } catch (e) { plainError(e, 'turn on calendar access'); }
  if (C.open) renderAgenda();
  if (V.on) loadView();
  if (eventOpen() && val('evAcct') === email) offHint();
}

const turnOnButton = email => `<button type="button" class="btn" data-cal-on="${esc(email)}">Turn on</button>`;
function wireOn(box) {
  box.querySelectorAll('[data-cal-on]').forEach(b => b.onclick = () => turnOn(b.dataset.calOn));
  const add = box.querySelector('[data-add-account]');
  if (add) add.onclick = () => $('#addAccount').click();
}
function accessMessage(off) {
  const accounts = X.accounts();
  if (!accounts.length) return `<div class="empty-state"><strong>No calendars yet</strong>Add a Google account to see your events.<br><button class="btn" data-add-account>Add account</button></div>`;
  if (!accounts.every(a => off.includes(a.email))) return '';
  return `<div class="empty-state"><strong>Calendar access is off</strong>Allow access in Google to see and create events.<br>
    ${accounts.length === 1 ? turnOnButton(accounts[0].email) : '<button class="btn" data-enable aria-haspopup="menu" aria-expanded="false">Choose account</button>'}</div>`;
}
function statusLines(off, errors) {
  return off.map(a => `<div class="cal-off"><span>Calendar is off for ${esc(a)}.</span>${turnOnButton(a)}</div>`).join('') +
    errors.map(x => `<p class="hint warn cv-err">${esc(x.account)}: Could not load events.</p>`).join('');
}
function enableMenu(anchor) {
  openMenu(anchor, X.accounts().map(a => ({ label: a.email, color: X.color(a.email), run: () => turnOn(a.email) })), { title: 'Turn on calendar access' });
}

const openLink = url => invoke('open_link', { url }).catch(err => plainError(err, 'open the link'));
const accountMark = account => `<span class="cv-mark" style="--c:${esc(X.color(account))}" title="${esc(account)}"></span>`;
const dayText = ms => new Date(ms).toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' });
const daysText = n => n === 1 ? 'Today' : `${n} days`;
const emptyDay = day => `<div class="cv-empty"><span>${day === dayStart(Date.now()) ? 'No events today.' : 'Nothing scheduled.'}</span><button class="btn" data-create="${day}">${icon('plus')}New event</button></div>`;
function dayList(events, day, agenda = false) {
  if (!events.length) return emptyDay(day);
  const now = Date.now();
  let mark = day === dayStart(now) ? `<li class="ag-now"><span>Now ${esc(hm(now))}</span></li>` : '';
  return `<ul class="ag-list">${events.map(e => {
    const past = !e.allDay && (e.end ?? e.start) <= now;
    const state = responseLabel(e.myResponse);
    const before = mark && !e.allDay && e.start > now ? mark : '';
    if (before) mark = '';
    return `${before}<li class="${past ? 'past' : ''}${e.myResponse === 'declined' ? ' declined' : ''}">
      <button class="ag-event" ${agenda ? `data-link="${esc(e.htmlLink || '')}"${e.htmlLink ? '' : ' disabled'}` : `data-k="${esc(evKey(e))}"`}
        title="${esc(e.summary)} · ${esc(e.account)}${e.location ? ' · ' + esc(e.location) : ''}">
        ${accountMark(e.account)}<span class="ag-time">${esc(fmtRange(e))}</span>
        <span class="ag-title">${esc(e.summary || '(No title)')}</span>
        ${state && !['accepted', 'organizer'].includes(e.myResponse) ? `<span class="ag-resp hint">${esc(state)}</span>` : ''}
      </button>${e.meet && !past ? `<button class="btn ag-join" data-meet="${esc(e.meet)}" aria-label="Join ${esc(e.summary)}">Join</button>` : ''}</li>`;
  }).join('')}${mark}</ul>`;
}
function dayAction(target) {
  const b = target.closest('button');
  if (!b) return;
  const { link, meet, create, enable } = b.dataset;
  if (link || meet) openLink(link || meet);
  else if (create) openEvent(newFor(+create));
  else if (enable != null) enableMenu(b);
}

// ---------- agenda panel ----------
function wireAgenda() {
  const close = () => toggleAgenda(false);
  $('#agClose').onclick = $('#agScrim').onclick = close;
  dragSheet($('#agenda'), close);
  $('#agNew').onclick = () => openEvent();
  $('#agBody').onclick = e => dayAction(e.target);
  $('#agenda').addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === ' ') e.stopPropagation();
  });
  $('#agDays').onclick = () => openMenu($('#agDays'), [1, 3, 7].map(n => ({
    label: daysText(n), checked: n === C.days, run() { C.days = n; renderAgenda(); },
  })), { title: 'Days to show' });
}
export const agendaOpen = () => C.open;
// The form is a sibling of Agenda, so pass focus ownership to it while editing.
function syncAgendaTrap(resized = false) {
  const panel = $('#agenda');
  if (C.open && S.mode === 'mail' && phone() && !eventOpen()) {
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
    C.release ??= trapSheet(panel, { resized });
  } else if (C.release) {
    panel.removeAttribute('role');
    panel.removeAttribute('aria-modal');
    C.release();
    C.release = null;
  }
}
export function toggleAgenda(on = !C.open) {
  if (on && S.mode !== 'mail') setMode('mail');
  if (on === C.open) return;
  C.open = on;
  $('#agenda').hidden = $('#agScrim').hidden = !on;
  $('#viewer').classList.toggle('with-agenda', on);
  $('[data-cal-rail]')?.setAttribute('aria-pressed', String(on));
  if (on) {
    C.back = phone() ? null : document.activeElement;
    X.closePerson();
    syncAgendaTrap();
    renderAgenda();
    $('#agClose').focus({ preventScroll: true });
  } else {
    C.seq++;
    syncAgendaTrap();
    if (C.back?.isConnected) C.back.focus({ preventScroll: true });
  }
}
export async function renderAgenda() {
  if (!C.open) return;
  const box = $('#agBody'), my = ++C.seq, from = dayStart(Date.now());
  $('#agDays').innerHTML = `${daysText(C.days)}${icon('chevron-down')}`;
  if (!box.innerHTML) box.innerHTML = '<div class="ag-loading"><span class="skel"></span><span class="skel"></span><span class="skel"></span></div>';
  let j;
  try {
    [j] = await Promise.all([invoke('list_events', { account: 'all', from, to: addDays(from, C.days) }), calStatus()]);
  } catch (e) {
    if (my === C.seq) {
      plainError(e, 'load the agenda');
      box.innerHTML = '<div class="empty-state"><strong>Couldn’t load events</strong><button class="btn" data-retry>Try again</button></div>';
      box.querySelector('[data-retry]').onclick = renderAgenda;
    }
    return;
  }
  if (my !== C.seq) return;
  if (j.errors.length) plainError(j.errors[0].error, 'load all events', renderAgenda);
  const access = accessMessage(j.off);
  $('#agNew').hidden = !!access;
  box.innerHTML = access || statusLines(j.off, j.errors) + groupAgenda(j.events, Date.now(), C.days).map(d =>
    `<section class="ag-day"><h3 class="sec">${esc(d.label)}</h3>${dayList(d.events, d.from, true)}</section>`).join('');
  wireOn(box);
}
setInterval(() => { if (C.open && !document.hidden) renderAgenda(); }, 5 * 60e3);

// ---------- invite card: in the calendar? my answer? clashes? ----------
/** Fills the context line of invite card i. Returns my answer from the calendar (yes/maybe/no) or null. */
export async function inviteContext(account, inv, i) {
  const el = document.querySelector(`[data-inv="${i}"] .inv-ctx`);
  if (!el || !inv?.uid) return null;
  let c;
  try { c = await invoke('invite_context', { account, uid: inv.uid, organizer: inv.organizer?.email ?? null, start: inv.start?.ms ?? null, end: inv.end?.ms ?? null }); }
  catch { el.innerHTML = '<span class="hint">Couldn’t check your calendar.</span>'; return null; }
  if (!el.isConnected) return null;
  const parts = [];
  if (!c.calendar) parts.push(`<span class="hint">Calendar is off for this account: answers go by email.</span> ${turnOnButton(account)}`);
  else if (c.event?.id) parts.push(`<span class="hint">In your calendar${c.event.myResponse ? ` · ${esc(responseLabel(c.event.myResponse))}` : ''}</span>`);
  else parts.push('<span class="hint">Not in your calendar: answers go by email.</span>');
  if (c.clashes.length) parts.push(clashText(c.clashes));
  else if (c.calendar && (c.event?.start || inv.start?.ms)) parts.push('<span class="hint ok">No clash</span>');
  el.innerHTML = parts.join('<br>');
  wireOn(el);
  return answerOf(c.event?.myResponse);
}

// ---------- New event form ----------
const check = (id, text, row = '') => `<label class="ev-check"${row ? ` id="${row}"` : ''}><input type="checkbox" id="${id}"><span>${icon('done')}</span>${text}</label>`;
const FORM = `<div id="event" class="overlay modal-bg" hidden>
  <form class="dialog ev-box" id="evForm" role="dialog" aria-modal="true" aria-labelledby="evTitle" autocomplete="off">
    <header class="ev-actions">
      <button type="button" class="icon-btn" id="evCancel" aria-label="Close" data-tip="Close" data-key="Esc">${icon('x')}</button>
      <h2 id="evTitle">New event</h2>
      <button type="submit" class="btn" id="evSend" data-tip="Save event" data-key="⌘ Enter">Save</button>
    </header>
    <div class="ev-grid">
      <div><label class="label" for="evSummary">Title</label><input id="evSummary" class="field" placeholder="Event title" spellcheck="true"></div>
      <div><label class="label" for="evAcct">Calendar</label><select id="evAcct" class="field"></select></div>
      <div>
        <div class="ev-when">
          <div><label class="label" for="evDate">Date</label><input id="evDate" type="date" class="field" required></div>
          <div><label class="label" for="evTime">Start</label><input id="evTime" type="time" class="field" step="60"></div>
          <div><label class="label" for="evLen">Length</label><select id="evLen" class="field">${[15, 30, 45, 60, 90, 120, 180].map(m => `<option value="${m}">${m < 60 || m % 60 ? `${m} min` : `${m / 60} h`}</option>`).join('')}</select></div>
          <div hidden><label class="label" for="evDays">Length</label><select id="evDays" class="field">${[1, 2, 3, 4, 5, 7].map(n => `<option value="${n}">${n} day${n > 1 ? 's' : ''}</option>`).join('')}</select></div>
        </div>
        <div class="ev-options">${check('evAllDay', 'All day')}<output class="hint" id="evEnd" for="evDate evTime evLen evDays"></output></div>
        <div id="evClash" aria-live="polite"></div>
      </div>
      <div><label class="label" for="evGuests">Guests</label>
        <div class="field ev-people"><div id="evChips" class="chips"></div>
          <input id="evGuests" placeholder="Add a name or email" spellcheck="false" autocapitalize="none" inputmode="email">
        </div>
      </div>
      <div><label class="label" for="evLoc">Location</label><input id="evLoc" class="field" placeholder="Place or link"></div>
      <div><label class="label" for="evDesc">Notes</label><textarea id="evDesc" class="field ev-desc" rows="3"></textarea></div>
      ${check('evMeet', 'Add Google Meet', 'evMeetRow')}
      <div id="evEditNote" class="hint"></div>
      <div id="evNote" class="hint"></div>
    </div>
    <div id="evErr" class="hint warn" role="alert"></div>
    <footer class="ev-foot" hidden>
      <button type="button" class="btn quiet" id="evFootCancel">Cancel</button>
    </footer>
    <div class="ev-choice" id="evChoice" role="group" aria-labelledby="evQuestion" hidden>
      <strong id="evQuestion" tabindex="-1">Notify guests about this change?</strong>
      <div class="ev-choice-btns">
        <button type="button" class="btn quiet ev-choice-cancel" data-choice-cancel>Cancel</button>
        <button type="button" class="btn" data-choice="notify">Save and notify guests</button>
        <button type="button" class="btn" data-choice="quiet">Save without notifying</button>
      </div>
    </div>
  </form></div>`;
const F = { busy: false, mode: 'new', ev: null, was: null, guests: [] };

const val = id => $('#' + id).value;
const guestText = () => [...F.guests, val('evGuests').trim()].filter(Boolean).join(', ');
const formFields = () => ({ account: val('evAcct'), summary: val('evSummary'), date: val('evDate'), time: val('evTime'), minutes: val('evLen'),
  allDay: $('#evAllDay').checked, days: val('evDays'), guests: guestText(), description: val('evDesc'), location: val('evLoc') });
const formReq = () => eventReq({ ...formFields(), meet: $('#evMeet').checked }, Intl.DateTimeFormat().resolvedOptions().timeZone || '');

function paintGuests() {
  $('#evChips').innerHTML = F.guests.map((g, i) => `<span class="chip"><span>${esc(g)}</span>
    <button type="button" class="icon-btn" data-remove="${i}" aria-label="Remove ${esc(g)}" data-tip="Remove guest">${icon('x')}</button></span>`).join('');
}
function takeGuests(complete) {
  const input = $('#evGuests'), tokens = guestTokens(input.value);
  if (!complete && tokens.length === 1) return;
  const tail = complete ? '' : tokens.pop();
  F.guests.push(...tokens.filter(Boolean));
  input.value = tail;
  paintGuests();
}
function placeSubmit() {
  const footer = $('.ev-foot');
  const mobile = phone();
  (mobile ? footer : $('.ev-actions')).append($('#evSend'));
  updateButtons();
}
function updateButtons(showChoice = false) {
  if (F.busy) return; // The button says "Sending…".
  const guests = guestText(), edit = F.mode === 'edit';
  const needsChoice = edit && needsNotifyChoice(F.was.guests, guests, fixedOthers(F.ev));
  const choosing = needsChoice && (!phone() || showChoice);
  $('#evChoice').hidden = !choosing;
  $('.ev-foot').hidden = choosing || !phone();
  const send = $('#evSend');
  send.hidden = choosing;
  send.textContent = !edit && guests ? 'Send invites' : 'Save';
  send.dataset.tip = send.textContent;
  $('#evNote').textContent = choosing ? '' : needsChoice ? 'After Save, choose whether to notify guests.'
    : guests ? `Google sends the invites from ${val('evAcct')}.` : 'Only your calendar changes.';
}
function updateTime() {
  const all = $('#evAllDay').checked;
  $('#evTime').parentElement.hidden = $('#evLen').parentElement.hidden = all;
  $('#evTime').required = !all;
  $('#evDays').parentElement.hidden = !all;
  const start = localMs(val('evDate'), val('evTime'));
  let text = '';
  if (Number.isFinite(start)) {
    if (all) text = `Through ${dayText(addDays(start, +val('evDays') - 1))}`;
    else if (val('evTime')) {
      const end = start + +val('evLen') * 60e3;
      text = `Ends ${dayStart(start) === dayStart(end) ? '' : dayText(end) + ' at '}${hm(end)}`;
    }
  }
  $('#evEnd').textContent = text;
  checkClash();
}
function clashText(events) {
  const conflicts = events.slice(0, 3).map(e => `${esc(e.summary)} (${esc(fmtRange(e))}, ${esc(label(e.account))})`).join(', ');
  return `<span class="clash">${icon('triangle-alert')}Overlaps ${conflicts}${events.length > 3 ? ` and ${events.length - 3} more` : ''}</span>`;
}
let clashT = 0;
function checkClash() {
  clearTimeout(clashT);
  const my = ++C.formSeq, box = $('#evClash');
  box.textContent = '';
  if ($('#evAllDay').checked || !val('evDate') || !val('evTime')) return;
  clashT = setTimeout(async () => {
    const r = formReq();
    const end = r.startMs + r.minutes * 60e3;
    try {
      const j = await invoke('list_events', { account: 'all', from: r.startMs, to: end });
      if (my !== C.formSeq) return;
      const c = clashesWith(j.events, r.startMs, end).filter(e => !(F.mode === 'edit' && F.ev && e.id === F.ev.id && e.account === F.ev.account));
      box.innerHTML = c.length ? clashText(c) : '';
    } catch { if (my === C.formSeq) box.innerHTML = '<span class="hint">Couldn’t check for conflicts.</span>'; }
  }, 300);
}
export const eventOpen = () => !$('#event').hidden;
const formSnapshot = () => JSON.stringify({ ...formFields(), meet: $('#evMeet').checked });
async function leaveEvent() {
  if (F.busy || F.asking || !eventOpen()) return;
  if (F.initial !== formSnapshot()) {
    F.asking = true;
    const discard = await ask({ title: 'Discard your changes?', no: 'Keep editing', yes: 'Discard', danger: true });
    F.asking = false;
    if (!discard) return;
  }
  closeEvent();
}
function closeEvent() {
  clearTimeout(clashT);
  C.formSeq++;
  $('#event').hidden = true;
  F.release();
  syncAgendaTrap();
  if (C.release && F.back?.isConnected) F.back.focus({ preventScroll: true });
}
function showForm(guests) {
  F.back = document.activeElement;
  F.guests = guestTokens(guests).filter(Boolean);
  paintGuests();
  $('#evGuests').value = '';
  $('#evErr').textContent = '';
  $('#event').hidden = false;
  syncAgendaTrap();
  F.release = trapSheet($('#evForm'));
  $('.ev-grid').scrollTop = 0;
  placeSubmit();
  updateTime();
  F.initial = formSnapshot();
}
function selectLength(id, value, unit) {
  const el = $('#' + id);
  el.value = String(value);
  if (el.value) return;
  el.add(new Option(`${value} ${unit}`, String(value), false, true));
}

/** Open the form. Agent proposals recheck the screen after the account lookup. */
export async function openEvent(p = {}, blocked) {
  if (F.busy || eventOpen()) return;
  await calStatus();
  if (eventOpen() || blocked?.()) return;
  closePop();
  setFormMode('new');
  const accts = X.accounts();
  $('#evAcct').innerHTML = accts.map(a => `<option value="${esc(a.email)}">${esc(a.email)}${isOn(a.email) ? '' : ' (calendar off)'}</option>`).join('');
  const first = p.account || accts.find(a => isOn(a.email))?.email || accts[0]?.email || '';
  $('#evAcct').value = first;
  const start = p.startMs || defaultStart();
  const d = new Date(start);
  $('#evDate').value = p.startDate || dateKey(d);
  $('#evTime').value = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  selectLength('evLen', p.minutes || 30, 'min');
  $('#evAllDay').checked = !!p.allDay;
  selectLength('evDays', p.days || 1, 'days');
  $('#evSummary').value = p.summary || '';
  $('#evLoc').value = p.location || ''; $('#evDesc').value = p.description || '';
  $('#evMeet').checked = p.meet !== false;
  $('#evTitle').textContent = p.agent ? `Event from ${p.agent} · Review before sending` : 'New event';
  F.review = !!blocked;
  showForm(p.guests);
  offHint();
  (p.summary ? $('#evGuests') : $('#evSummary')).focus();
  return true;
}
/** Switch the form between New event and Edit event. */
function setFormMode(mode, ev = null) {
  Object.assign(F, { mode, ev, was: null, review: false });
  const edit = mode === 'edit';
  $('#evAcct').disabled = edit;
  $('#evMeetRow').hidden = edit;
  $('#evDesc').disabled = false; $('#evDesc').placeholder = 'Optional. Guests see this.';
  $('#evEditNote').textContent = '';
}

/** Edit an event I may change: the New event form, filled in. */
export async function openEdit(e) {
  if (!canEdit(e)) { toastError('Only the organizer can change this event.', 'Ask them to edit it.'); return; }
  // Without the guest list we cannot know if guests must be asked. Never guess "do not notify".
  if (!guestsKnown(e)) { toastError('The guest list is not loaded yet.', 'Open the event from the calendar view and try again.'); return; }
  await calStatus();
  if (eventOpen()) return;
  closePop();
  setFormMode('edit', e);
  $('#evAcct').innerHTML = `<option value="${esc(e.account)}">${esc(e.account)}</option>`;
  const f = editFields(e, plain(e.description));
  F.was = f;
  $('#evDate').value = f.date; $('#evTime').value = f.time;
  selectLength('evLen', f.minutes, 'min');
  $('#evAllDay').checked = f.allDay;
  selectLength('evDays', f.days, 'days');
  $('#evSummary').value = f.summary; $('#evLoc').value = f.location; $('#evDesc').value = f.description;
  if (e.descriptionCut) { $('#evDesc').disabled = true; $('#evDesc').placeholder = ''; }
  const notes = [];
  if (e.recurring) notes.push('This is one time of a repeating event. Saving changes only this time.');
  if (e.descriptionCut) notes.push('The notes are long, so they are read-only here. Change them in Google Calendar.');
  const org = (e.guests || []).find(g => g.organizer && !g.self);
  if (org) notes.push(`The organizer (${org.email}) stays on the guest list.`);
  $('#evEditNote').textContent = notes.join(' ');
  $('#evTitle').textContent = 'Edit event';
  showForm(f.guests);
  $('#evSummary').focus();
}

async function saveEdit(choice) {
  if (F.busy) return; // a second Cmd-Enter or click while saving must not send a second update
  const now = formFields(), e = F.ev;
  if (!guestsKnown(e)) { $('#evErr').textContent = 'The guest list is not loaded. Close and open the event again.'; return; }
  if (!now.summary.trim()) { $('#evErr').textContent = 'Give the event a title.'; return; }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(now.date)) { $('#evErr').textContent = 'Pick a date.'; return; }
  if (!now.allDay && !/^\d{1,2}:\d{2}$/.test(now.time)) { $('#evErr').textContent = 'Pick a time.'; return; }
  const ask = needsNotifyChoice(F.was.guests, now.guests, fixedOthers(e));
  if (ask && !choice) {
    if (phone()) {
      $('#evErr').textContent = '';
      updateButtons(true);
      $('#evQuestion').focus();
    } else $('#evErr').textContent = 'Pick one: Save and notify guests, or Save without notifying.';
    return;
  }
  const sendUpdates = ask ? sendUpdatesFor(choice) : 'none';
  const req = updateReq(e, F.was, now, sendUpdates, Intl.DateTimeFormat().resolvedOptions().timeZone || '');
  if (emptyUpdate(req)) { closeEvent(); X.toast('Nothing changed.', 3000); return; }
  const btns = [...document.querySelectorAll('#evChoice button, #evSend')];
  btns.forEach(b => b.disabled = true);
  F.busy = true;
  $('#evErr').textContent = '';
  try {
    const ev = await invoke('update_event', { req });
    closeEvent();
    X.toast(`Saved: ${esc(ev?.summary || now.summary)}${ask ? (sendUpdates === 'all' ? ' · guests notified' : ' · guests not notified') : ''}`, 5000);
    const i = V.events.findIndex(x => evKey(x) === evKey(e));
    if (i >= 0 && ev) V.events[i] = { ...V.events[i], ...ev };
    if (V.on) { paint(); loadView(); }
    if (C.open) renderAgenda();
  } catch (err) {
    saveError(err);
  } finally { F.busy = false; btns.forEach(b => b.disabled = false); }
}

function saveError(err) {
  const off = offAccount(err);
  if (!off) { plainError(err, 'save your event'); return; }
  $('#evErr').innerHTML = `Calendar is off for ${esc(off)}. ${turnOnButton(off)}`;
  wireOn($('#evErr'));
}

function offHint() {
  const a = val('evAcct');
  $('#evErr').innerHTML = a && !isOn(a) ? `Calendar is off for ${esc(a)}. ${turnOnButton(a)}` : '';
  wireOn($('#evErr'));
}

async function submitEvent(choice = '') {
  if (F.busy) return;
  if (F.review) { $('#evErr').textContent = 'Review the event and guests first. Click or type in the form to continue.'; return; }
  if (guestTokens(guestText()).some(g => g && !guestList(g).length)) {
    $('#evErr').textContent = 'Enter an email address for each guest.';
    $('#evGuests').focus();
    return;
  }
  if (F.mode === 'edit') return saveEdit(choice);
  const r = formReq(), err = checkEvent(r);
  if (err || (!r.allDay && !val('evTime'))) { $('#evErr').textContent = err || 'Pick a start time.'; return; }
  F.busy = true;
  const btn = $('#evSend'); btn.disabled = true; btn.textContent = r.guests.trim() ? 'Sending…' : 'Saving…';
  try {
    const ev = await invoke('create_event', { req: r });
    closeEvent();
    X.toast(`${r.guests.trim() ? 'Invites sent' : 'Event saved'}: ${esc(ev.summary)}${ev.meet ? ' · Meet link added' : ''}`, 5000);
    if (C.open) renderAgenda();
    if (V.on) loadView();
  } catch (e) {
    saveError(e);
  } finally { F.busy = false; btn.disabled = false; updateButtons(); }
}

function wireForm() {
  const input = $('#evGuests');
  X.wireSuggest(input);
  input.addEventListener('input', () => { takeGuests(false); updateButtons(); });
  // A new chip makes the form higher, so it waits for the end of a press: what is pressed must not move.
  const chip = () => { if (input.isConnected && input.value.trim() && document.activeElement !== input) { takeGuests(true); updateButtons(); } };
  input.addEventListener('blur', () => {
    if ($('#event :active')) document.addEventListener('mouseup', () => setTimeout(chip), { once: true }); else chip();
  });
  input.addEventListener('keydown', e => {
    if (e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey) return;
    if (e.key === 'Enter' && input.value.trim()) { e.preventDefault(); takeGuests(true); updateButtons(); }
    if (e.key === 'Backspace' && !input.value && F.guests.length) {
      e.preventDefault();
      input.value = F.guests.pop();
      paintGuests(); updateButtons();
    }
  });
  $('#evChips').onclick = e => {
    const b = e.target.closest('[data-remove]');
    if (!b) return;
    F.guests.splice(+b.dataset.remove, 1);
    paintGuests(); updateButtons(); input.focus();
  };
  $('#evForm').addEventListener('submit', e => { e.preventDefault(); submitEvent(); });
  $('#evCancel').onclick = $('#evFootCancel').onclick = leaveEvent;
  $('#event').addEventListener('mousedown', e => {
    if (e.target.id === 'event') { e.preventDefault(); leaveEvent(); }
  });
  $('#evChoice').addEventListener('click', e => {
    if (e.target.closest('[data-choice-cancel]')) { leaveEvent(); return; }
    const b = e.target.closest('[data-choice]'); if (b) submitEvent(b.dataset.choice);
  });
  $('#evAcct').addEventListener('change', () => { updateButtons(); offHint(); });
  for (const id of ['evDate', 'evTime', 'evLen', 'evDays', 'evAllDay']) $('#' + id).addEventListener('change', updateTime);
  // The form owns the keyboard: Esc closes, ⌘↵ sends, nothing reaches the mail shortcuts.
  $('#evForm').addEventListener('click', () => { F.review = false; });
  $('#evForm').addEventListener('keydown', e => {
    if (!e.metaKey && !e.ctrlKey && !e.altKey && !e.repeat && (e.key === 'Tab' || e.key.length === 1)) F.review = false;
  });
  $('#event').addEventListener('keydown', e => {
    if (e.key === 'Escape' && $('#suggest').hidden) { e.preventDefault(); leaveEvent(); }
    else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submitEvent(); }
    else if (e.key === 'Enter' && e.target.tagName === 'INPUT' && e.target.type !== 'checkbox' && $('#suggest').hidden) e.preventDefault();
    e.stopPropagation();
  });
}

// ---------- Calendar mode: the day / 3-day / week / month view ----------
const store = {
  get(k, d) { try { const v = localStorage.getItem('mv.cal.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('mv.cal.' + k, JSON.stringify(v)); } catch {} },
};
const phone = () => matchMedia('(max-width: 760px)').matches;
const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const hourPx = () => phone() ? 52 : 48; // px per hour in the time grid
const V = { on: false, view: 'week', anchor: Date.now(), events: [], off: [], errors: [], hidden: new Set(), seq: 0, loaded: null, scrolled: false, hour: 48, drag: null, skipClick: false };
const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const hourLabel = h => h === 0 ? '' : new Date(2026, 0, 1, h).toLocaleTimeString([], { hour: 'numeric' });
const hm = ms => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

function initView() {
  V.view = initialView(phone(), store.get('view'), store.get('viewPhone'));
  // A narrow desktop window: seven columns do not fit, three do.
  if (!phone() && V.view === 'week' && matchMedia('(max-width: 1000px)').matches) V.view = '3day';
  V.hidden = new Set(store.get('hidden', []));
  $('.app').insertAdjacentHTML('beforeend', `<section id="calview" class="calview" hidden aria-label="Calendar">
    <header class="cv-head">
      <h2 class="cv-range" id="cvRange" aria-live="polite"></h2>
      <div class="cv-step">
        <button class="btn icon" id="cvPrev" data-tip="Back" data-key="k" aria-label="Back">${icon('chevron-left')}</button>
        <button class="btn" id="cvToday" data-tip="Today" data-key="t">Today</button>
        <button class="btn icon" id="cvNext" data-tip="Forward" data-key="j" aria-label="Forward">${icon('chevron-left', 'cv-next')}</button>
      </div>
      <div class="seg cv-views" id="cvViews" role="group" aria-label="View">${VIEWS.map(v => `<button data-v="${v}" data-tip="${viewName(v)}" data-key="${{ day: 'd', '3day': '3', week: 'w', month: 'm' }[v]}">${viewName(v)}</button>`).join('')}</div>
      <div class="cv-accts chips" id="cvAccts"></div>
      <button class="btn cv-new" id="cvNew" data-tip="New event" data-key="c" aria-label="New event">${icon('plus')}<span>New event</span></button>
    </header>
    <div id="cvNote"></div>
    <div class="cv-body" id="cvBody"></div>
    <span class="skel cv-loading" aria-hidden="true"></span>
  </section>`);
  document.body.insertAdjacentHTML('beforeend', `<div id="cvScrim" class="panel-scrim" hidden></div><div id="cvPop" class="cv-pop" role="dialog" aria-labelledby="cvPopTitle" hidden></div>`);
  const pop = $('#cvPop');
  dragSheet(pop, closePop);
  $('#cvToday').onclick = () => { V.scrolled = false; go(Date.now()); };
  $('#cvPrev').onclick = () => go(stepAnchor(V.anchor, V.view, -1));
  $('#cvNext').onclick = () => go(stepAnchor(V.anchor, V.view, 1));
  $('#cvNew').onclick = () => openEvent(newAt());
  $('#cvViews').onclick = e => { const b = e.target.closest('[data-v]'); if (b) setView(b.dataset.v); };
  $('#cvRange').onclick = e => { if (e.target.closest('button')) monthPicker(V.anchor); };
  $('#cvAccts').onclick = accountClick;
  $('#cvBody').onclick = bodyClick;
  $('#cvBody').ondblclick = e => {
    const cell = e.target.closest('.cv-cell');
    if (cell && !e.target.closest('button')) openEvent(newFor(+cell.dataset.day));
  };
  $('#cvScrim').onclick = closePop;
  document.addEventListener('mousedown', e => { if (!pop.hidden && !e.target.closest('#cvPop, #cvScrim, #cvPicker, .cv-ev, .ag-event')) closePop(); });
  setInterval(() => { if (V.on && !document.hidden) loadView(); }, 5 * 60e3);
  setInterval(() => { if (V.on && !document.hidden) placeNow(); }, 60e3);
  matchMedia('(max-width: 760px)').addEventListener('change', () => {
    syncAgendaTrap(true);
    if (eventOpen()) placeSubmit();
    V.view = initialView(phone(), store.get('view'), store.get('viewPhone'));
    V.scrolled = false;
    if (V.on) go(V.anchor);
  });
  let t = 0;
  addEventListener('resize', () => {
    clearTimeout(t);
    t = setTimeout(() => {
      if (!V.on || V.drag) return;
      paint();
      if (!phone() && !pop.hidden) positionPop();
    }, 100);
  });
  // Mouse: release anywhere ends a drag; the selection stays inside its day.
  addEventListener('pointermove', dragMove);
  addEventListener('pointerup', dragEnd);
  addEventListener('pointercancel', () => { if (V.drag?.kind === 'mouse') endDrag(false); });
}

function newFor(day) {
  return dayStart(day) === dayStart(Date.now()) ? {} : { startMs: localMs(dateKey(new Date(day)), '09:00'), minutes: 60 };
}
function newAt() {
  const r = viewRange(V.anchor, V.view), now = Date.now();
  if (V.view !== 'month' && now >= r.from && now < r.to) return {};
  return newFor(V.anchor);
}

export const calOn = () => V.on;
export function showCalendar(on) {
  V.on = on;
  $('#calview').hidden = !on;
  closePop();
  if (C.open && (on || document.body.classList.contains('chat-mode'))) toggleAgenda(false);
  if (on) { paint(); loadView(); }
  else endDrag(false);
}
function go(anchor) { V.anchor = anchor; closePop(); paint(); loadView(); }
function setView(v) {
  if (!VIEWS.includes(v)) return;
  V.view = v; store.set(phone() ? 'viewPhone' : 'view', v); V.scrolled = false; go(V.anchor);
}

/** Day and 3-day views also load the days beside them, so a swipe shows events at once. */
function loadRange() {
  const r = viewRange(V.anchor, V.view);
  if (V.view === 'day' || V.view === '3day') return { from: addDays(r.from, -r.days.length), to: addDays(r.to, r.days.length) };
  return { from: r.from, to: r.to };
}
async function loadView() {
  const lr = loadRange(), my = ++V.seq;
  const retry = () => { if (V.on) loadView(); };
  try {
    const [j] = await Promise.all([invoke('list_events', { account: 'all', from: lr.from, to: lr.to, details: true }), calStatus()]);
    if (my !== V.seq) return;
    Object.assign(V, { events: j.events || [], off: j.off || [], errors: j.errors || [], loaded: lr });
    if (V.errors.length) plainError(V.errors[0].error, 'load all events', retry);
  } catch (e) {
    if (my !== V.seq) return;
    plainError(e, 'load events', retry);
    Object.assign(V, { events: [], off: [], errors: [{ account: 'Calendar' }], loaded: lr });
  }
  paint();
}

const shown = () => V.events.filter(e => !V.hidden.has(e.account) && e.status !== 'cancelled');

function accountClick(e) {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.a) {
    toggleCalendar(b.dataset.a);
    b.setAttribute('aria-pressed', String(!V.hidden.has(b.dataset.a)));
    V.filters = null;
    return;
  }
  openMenu(b, X.accounts().map(a => ({
    label: a.email, color: X.color(a.email), checked: !V.hidden.has(a.email), multi: true, run: () => toggleCalendar(a.email),
  })), { title: 'Calendars' });
}
function toggleCalendar(email) {
  if (V.hidden.has(email)) V.hidden.delete(email); else V.hidden.add(email);
  store.set('hidden', [...V.hidden]);
  updateFilter(X.accounts());
  paintBody();
}
function updateFilter(accounts) {
  const filter = $('#cvFilter span');
  if (!filter) return;
  const n = accounts.reduce((sum, a) => sum + !V.hidden.has(a.email), 0);
  filter.textContent = n === accounts.length ? 'Calendars' : `Calendars · ${n} of ${accounts.length}`;
}
function paint() {
  if (!V.on) return;
  const range = rangeLabel(V.anchor, V.view);
  const title = $('#cvRange');
  if (phone()) {
    if (!$('#cvPicker')) title.innerHTML = `<button class="btn quiet" id="cvPicker" aria-haspopup="dialog" aria-expanded="false"><span></span>${icon('chevron-down')}</button><span class="vh"></span>`;
    $('#cvPicker span').textContent = rangeLabel(V.anchor, 'month');
    title.lastElementChild.textContent = V.view === 'month' ? '' : range;
  } else title.textContent = range;
  $('#cvViews').querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.v === V.view)));
  const accounts = X.accounts();
  const filters = accounts.length > 2
    ? `<button class="btn quiet" id="cvFilter" aria-haspopup="menu" aria-expanded="false"><span></span>${icon('chevron-down')}</button>`
    : accounts.map(a => `<button class="cv-acct chip" data-a="${esc(a.email)}" data-tip="Show or hide ${esc(a.email)}" aria-label="${esc(a.email)}" aria-pressed="${!V.hidden.has(a.email)}">
      ${accountMark(a.email)}<span class="cv-al">${esc(label(a.email))}</span></button>`).join('');
  if (V.filters !== filters) {
    $('#cvAccts').innerHTML = filters;
    V.filters = filters;
  }
  updateFilter(accounts);
  paintBody();
}
function paintBody() {
  const r = viewRange(V.anchor, V.view), body = $('#cvBody');
  const stale = !V.loaded || r.from < V.loaded.from || r.to > V.loaded.to;
  const access = stale ? '' : accessMessage(V.off);
  $('#cvNew').disabled = !!access;
  const note = $('#cvNote');
  note.innerHTML = access ? '' : statusLines(V.off, V.errors);
  wireOn(note);
  body.setAttribute('aria-busy', String(stale));
  if (access) {
    body.innerHTML = access;
    wireOn(body);
  } else if (!stale && X.accounts().every(a => V.hidden.has(a.email))) {
    body.innerHTML = '<div class="empty-state"><strong>All calendars are hidden</strong><button class="btn" data-show-all>Show all calendars</button></div>';
  } else if (V.view === 'month') paintMonth(r);
  else paintGrid(r);
}
function bodyClick(e) {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.showAll != null) {
    V.hidden.clear(); store.set('hidden', []); V.filters = null; paint();
  } else if (b.dataset.k) {
    const ev = V.events.find(x => evKey(x) === b.dataset.k);
    if (ev) openPop(ev, b);
  } else if (b.dataset.day) {
    const day = +b.dataset.day;
    if (V.view === 'month' && phone()) {
      if (new Date(day).getMonth() !== new Date(V.anchor).getMonth()) go(day);
      else { V.anchor = day; paintBody(); }
    } else {
      V.anchor = day;
      setView('day');
    }
  } else dayAction(b);
}
function evClass(e) {
  const now = Date.now(), past = (span(e)[1]) <= now;
  return `cv-ev${past ? ' past' : ''}${e.myResponse === 'declined' ? ' declined' : ''}${['needsAction', 'tentative'].includes(e.myResponse) ? ' ' + e.myResponse : ''}`;
}
const evKey = e => `${e.account}|${e.id}`;

function eventAttrs(e) {
  const text = `${e.summary || '(No title)'} · ${fmtRange(e)} · ${e.account}`;
  return `data-k="${esc(evKey(e))}" title="${esc(text)}" aria-label="${esc(text)}" aria-haspopup="dialog"`;
}
function dayHead(d, selected) {
  const dt = new Date(d), today = d === dayStart(Date.now());
  return `<button class="cv-dh${today ? ' today' : ''}" data-day="${d}" aria-label="${esc(dayText(d))}"
    ${today ? 'aria-current="date"' : ''}${selected != null ? ` aria-pressed="${d === selected}"` : ''}>
    <span>${WD[dt.getDay()]}</span><b>${dt.getDate()}</b></button>`;
}
function timedEvents(list, day, width, H) {
  const mobile = phone();
  const target = mobile || matchMedia('(pointer: coarse)').matches ? 44 : 18, min = target * 60 / H;
  const items = layoutDay(list, day, min);
  let html = '';
  for (let i = 0; i < items.length; i++) {
    const it = items[i], e = it.e, lane = 100 / it.lanes;
    const top = it.top * H / 60, height = Math.max(16, it.height * H / 60 - 2);
    // Use the same overlap bounds as layoutDay, including the minimum tap area.
    if (V.view !== 'day' && it.lanes > 1 && width / it.lanes < (mobile ? 88 : target)) {
      const first = i;
      let end = it.top + Math.max(min, it.height);
      let names = `${e.summary || '(No title)'}, ${fmtRange(e)}`;
      while (items[i + 1]?.top < end) {
        const next = items[++i];
        end = Math.max(end, next.top + Math.max(min, next.height));
        names += `; ${next.e.summary || '(No title)'}, ${fmtRange(next.e)}`;
      }
      const count = `${i - first + 1} events`;
      html += `<button class="cv-ev cv-cluster" data-day="${day}" aria-label="${count}. Open ${esc(dayText(day))}: ${esc(names)}"
        style="top:${top}px;height:${(end - it.top) * H / 60}px">${count}</button>`;
      continue;
    }
    const pixels = width * it.cols / it.lanes, short = height < 32, narrow = pixels < 120;
    const start = Math.max(e.start, day);
    const titleOnly = narrow && (mobile || pixels < 90 || height < 46);
    const showEnd = !short && !narrow && e.end && e.end > start;
    const time = titleOnly ? '' : showEnd ? rangeText(start, (e.end - start) / 60e3) : hm(start).replace(':00', '');
    const place = !narrow && height >= 52 && e.location;
    // Leave a full 14px line for each secondary label beneath the title.
    const lines = Math.min(3, Math.floor((height - 4) / 14) - Number(!!time) - Number(!!place));
    html += `<button class="${evClass(e)}${short ? ' short' : ''}${lines > 1 ? ' wrap' : ''}${lines === 3 ? ' tall' : ''}" ${eventAttrs(e)}
      style="--c:${esc(X.color(e.account))};top:${top}px;height:${Math.max(target, height + 2)}px;left:${it.lane * lane}%;width:${it.cols * lane}%">
      <span class="cv-face" style="height:${height}px"><span class="cv-t">${esc(e.summary || '(No title)')}</span>
        ${time ? `<span class="cv-s">${esc(time)}</span>` : ''}${place ? `<span class="cv-s">${esc(place)}</span>` : ''}</span>
    </button>`;
  }
  return html;
}
function paintGrid(r) {
  const days = r.days, today = dayStart(Date.now()), list = shown(), H = V.hour = hourPx();
  const gut = phone() ? 44 : 56;
  const cols = `${gut}px repeat(${days.length}, minmax(0, 1fr))`;
  const bars = allDayLanes(list, days), adRows = bars.reduce((m, b) => Math.max(m, b.row + 1), 0);
  const strip = phone() && V.view === 'day';
  const body = $('#cvBody'), colPx = (body.clientWidth - gut) / days.length;
  const keepScroll = body.querySelector('.cv-scroll')?.scrollTop;
  const empty = days.length === 1 && !onDay(list, days[0]).length && !V.errors.length && body.getAttribute('aria-busy') === 'false';
  body.innerHTML = `<div class="cv-week cv-n${days.length}" style="--hour:${H}px; --gut:${gut}px">
    ${strip ? `<div class="cv-dayhead cv-strip">${viewRange(V.anchor, 'week').days.map(d => dayHead(d, days[0])).join('')}</div>`
      : `<div class="cv-dayhead" style="grid-template-columns:${cols}"><div class="cv-corner"></div>${days.map(d => dayHead(d)).join('')}</div>`}
    ${empty ? emptyDay(days[0]) : ''}
    ${adRows ? `<div class="cv-allday" style="grid-template-columns:${cols}"><div class="cv-gut" style="grid-row:1 / span ${adRows}">All day</div>
      ${days.map((d, i) => `<div class="cv-adcol" style="grid-column:${i + 2}; grid-row:1 / span ${adRows}"></div>`).join('')}
      ${bars.map(b => `<button class="cv-chip cv-bar ${evClass(b.e)}" ${eventAttrs(b.e)}
        style="--c:${esc(X.color(b.e.account))};grid-column:${b.col + 2} / span ${b.cols};grid-row:${b.row + 1}"><span class="cv-t">${esc(b.e.summary || '(No title)')}</span></button>`).join('')}</div>` : ''}
    <div class="cv-scroll"><div class="cv-grid" style="grid-template-columns:${cols};height:${24 * H}px">
      <div class="cv-hours">${Array.from({ length: 24 }, (_, h) => `<div style="top:${h * H}px">${hourLabel(h)}</div>`).join('')}<span class="cv-nowt" hidden></span></div>
      ${days.map(d => `<div class="cv-col${d === today ? ' today' : ''}${[0, 6].includes(new Date(d).getDay()) ? ' weekend' : ''}" data-day="${d}">${timedEvents(list, d, colPx, H)}${d === today ? '<div class="cv-now" hidden></div>' : ''}</div>`).join('')}
    </div></div></div>`;
  const sc = body.querySelector('.cv-scroll');
  if (keepScroll != null && V.scrolled) sc.scrollTop = keepScroll;
  else {
    const hour = clockMinutes(Date.now()) / 60;
    sc.scrollTop = (days.includes(today) && hour >= 8 && hour < 18 ? hour - 1 : 7) * H - 12;
    V.scrolled = true;
  }
  body.querySelectorAll('.cv-col').forEach(col => {
    col.addEventListener('pointerdown', dragStart);
    col.addEventListener('click', e => {
      // The click that ends a drag is not a second "new event".
      if (V.skipClick) { V.skipClick = false; return; }
      if (e.target.closest('.cv-ev')) return;
      const y = e.clientY - col.getBoundingClientRect().top;
      openEvent(clickRange(+col.dataset.day, y, H));
    });
  });
  wireTouch(body.querySelector('.cv-week'));
  placeNow();
}

function placeNow() {
  const body = $('#cvBody'), line = body.querySelector('.cv-now'); if (!line) return;
  const now = Date.now(), t = body.querySelector('.cv-nowt');
  if (+line.parentElement.dataset.day !== dayStart(now)) { paint(); return; }
  const y = clockMinutes(now) / 60 * V.hour;
  line.hidden = t.hidden = false;
  line.style.top = t.style.top = `${y}px`;
  t.textContent = hm(now).replace(/\s?[AP]M$/i, '');
  body.querySelectorAll('.cv-hours div').forEach((d, h) => d.classList.toggle('near', Math.abs(h * V.hour - y) < 14));
}

// ---------- drag to make an event (mouse), long-press and drag (touch) ----------
function selBox(col) {
  let el = col.querySelector('.cv-sel');
  if (!el) { el = document.createElement('div'); el.className = 'cv-sel'; el.innerHTML = '<b>New event</b><span></span>'; col.appendChild(el); }
  return el;
}
function showSel(d) {
  const r = dragRange(d.day, d.y0, d.y1, V.hour);
  const el = selBox(d.col), top = clockMinutes(r.startMs) / 60 * V.hour;
  el.style.top = `${top}px`; el.style.height = `${Math.max(12, r.minutes / 60 * V.hour)}px`;
  el.classList.toggle('short', r.minutes < 45);
  el.querySelector('span').textContent = rangeText(r.startMs, r.minutes);
  d.range = r;
}
const colY = (col, clientY) => clientY - col.getBoundingClientRect().top;
function dragStart(e) {
  if (e.pointerType === 'touch' || e.button !== 0 || e.target.closest('.cv-ev')) return;
  const col = e.currentTarget;
  V.skipClick = false;
  V.drag = { col, day: +col.dataset.day, y0: colY(col, e.clientY), y1: colY(col, e.clientY), moved: false, sy: e.clientY, kind: 'mouse' };
}
function dragMove(e) {
  const d = V.drag; if (!d || d.kind !== 'mouse') return;
  if (!d.moved && Math.abs(e.clientY - d.sy) < 5) return;
  d.moved = true;
  e.preventDefault();
  d.y1 = Math.max(0, Math.min(colY(d.col, e.clientY), d.col.offsetHeight));
  showSel(d);
  autoScroll(d.col, e.clientY);
}
function dragEnd(e) {
  const d = V.drag; if (!d || d.kind !== 'mouse') return;
  if (d.moved) {
    d.y1 = Math.max(0, Math.min(colY(d.col, e.clientY), d.col.offsetHeight)); showSel(d);
    // A click follows only when the release is inside the same column.
    V.skipClick = d.col.contains(e.target);
  }
  endDrag(d.moved);
}
/** Ends a drag; `open` opens the form with the range. */
function endDrag(open) {
  const d = V.drag; V.drag = null;
  if (!d) return;
  clearTimeout(d.timer);
  const r = d.range;
  if (open && r) openEvent({ startMs: r.startMs, minutes: r.minutes });
  d.col.querySelector('.cv-sel')?.remove();
  d.col.closest('.cv-week')?.classList.remove('dragging');
}
/** Near the top or bottom edge, scroll the grid while dragging. */
function autoScroll(col, clientY) {
  const sc = col.closest('.cv-scroll'), r = sc.getBoundingClientRect();
  if (clientY < r.top + 24) sc.scrollTop -= 12; else if (clientY > r.bottom - 24) sc.scrollTop += 12;
}

/**
 * Touch on the grid: a long press (450 ms, still finger) starts a drag selection; a
 * horizontal swipe changes the date range. Vertical movement scrolls natively.
 */
function wireTouch(week) {
  if (!week) return;
  let t = null;
  const preventPan = e => { if (e.cancelable) e.preventDefault(); };
  week.addEventListener('touchstart', e => {
    if (e.touches.length !== 1 || e.touches[0].clientX < 24) { cancelTouch(); return; }
    const p = e.touches[0], col = e.target.closest('.cv-col');
    V.skipClick = false;
    const scroll = e.target.closest('.cv-scroll, .cv-month, .cv-allday');
    t = { x: p.clientX, y: p.clientY, axis: '', lx: p.clientX, lt: e.timeStamp, vx: 0, scroll, top: scroll?.scrollTop };
    if (col && !e.target.closest('.cv-ev')) {
      const d = { col, day: +col.dataset.day, y0: colY(col, p.clientY), y1: colY(col, p.clientY), kind: 'touch', armed: false };
      d.timer = setTimeout(() => {
        d.armed = true; d.y1 = d.y0 + V.hour; showSel(d); week.classList.add('dragging');
        week.addEventListener('touchmove', preventPan, { passive: false });
        navigator.vibrate?.(8);
      }, 450);
      V.drag = d;
    }
  }, { passive: true });
  week.addEventListener('touchmove', e => {
    // A coalesced move from the previous swipe can arrive after the next touchstart.
    if (!t || e.timeStamp < t.lt) return;
    const p = e.touches[0], dx = p.clientX - t.x, dy = p.clientY - t.y, d = V.drag;
    if (d && d.kind === 'touch' && d.armed) {
      d.y1 = Math.max(0, Math.min(colY(d.col, p.clientY), d.col.offsetHeight));
      d.moved = true; showSel(d); autoScroll(d.col, p.clientY);
      return;
    }
    if (d && d.kind === 'touch' && Math.hypot(dx, dy) > 8) { clearTimeout(d.timer); V.drag = null; }
    if (!t.axis && Math.hypot(dx, dy) > 10) {
      t.axis = Math.abs(dx) > Math.abs(dy) * 1.4 && V.view !== 'week' ? 'x' : 'y';
      if (t.axis === 'y' && t.scroll) {
        // Leave momentum to the browser. Some webviews claim the pan without
        // moving the nested scroller; only track the finger if it stayed put.
        const pan = t;
        requestAnimationFrame(() => requestAnimationFrame(() => {
          if (t === pan && pan.scroll.scrollTop === pan.top) pan.track = true;
        }));
      }
    }
    if (t.track) t.scroll.scrollTop = t.top - dy;
    if (t.axis === 'x') {
      t.vx = (p.clientX - t.lx) / Math.max(1, e.timeStamp - t.lt);
      t.lx = p.clientX; t.lt = e.timeStamp;
      slide(week, dx, false);
    }
  }, { passive: true });
  week.addEventListener('touchend', e => {
    week.removeEventListener('touchmove', preventPan);
    const d = V.drag;
    if (d && d.kind === 'touch') {
      if (d.armed) { V.skipClick = true; setTimeout(() => { V.skipClick = false; }, 600); endDrag(true); t = null; return; }
      clearTimeout(d.timer); V.drag = null;
    }
    if (t?.axis === 'x') {
      // The release point includes the final sample even if touchmove skipped it.
      const dx = e.changedTouches[0].clientX - t.x;
      finishSwipe(week, dx, e.timeStamp - t.lt > 100 ? 0 : t.vx);
    }
    t = null;
  });
  week.addEventListener('touchcancel', cancelTouch);
  function cancelTouch() {
    week.removeEventListener('touchmove', preventPan);
    const d = V.drag; if (d && d.kind === 'touch') { clearTimeout(d.timer); endDrag(false); }
    if (t?.axis === 'x') slide(week, 0, false);
    t = null;
  }
  // The long press must not open the system menu or select text.
  week.addEventListener('contextmenu', e => { if (V.drag?.armed) e.preventDefault(); });
}

/** Move the day columns (not the hour labels) by dx px. */
function slide(week, dx, animate) {
  week.classList.toggle('sliding', !!animate && !reduced());
  week.style.setProperty('--dx', `${dx}px`);
  week.classList.toggle('swiping', dx !== 0 || !!animate);
}
function finishSwipe(week, dx, vx) {
  const width = week.querySelector('.cv-grid')?.offsetWidth - (phone() ? 44 : 56) || week.offsetWidth;
  const step = swipeStep(dx, vx, width);
  if (!step) { slide(week, 0, true); setTimeout(() => week.classList.remove('swiping', 'sliding'), 200); return; }
  const next = () => {
    V.anchor = stepAnchor(V.anchor, V.view, step); closePop(); paint(); loadView();
    const w = $('#cvBody .cv-week, #cvBody .cv-month'); if (!w || reduced()) return;
    // The new days come in from the side the finger came from.
    slide(w, step * width * 0.35, false);
    w.style.setProperty('--fade', '0.3');
    requestAnimationFrame(() => requestAnimationFrame(() => { slide(w, 0, true); w.style.setProperty('--fade', '1'); setTimeout(() => w.classList.remove('swiping', 'sliding'), 220); }));
  };
  if (reduced()) { next(); return; }
  slide(week, -step * width, true);
  setTimeout(next, 170);
}

const monthHead = () => `<div class="cv-mhead">${WD.map(w => `<div>${w}</div>`).join('')}</div>`;
function monthButton(day, anchor, events) {
  const d = new Date(day), today = day === dayStart(Date.now());
  const marks = events ? events.slice(0, 4).map(e => accountMark(e.account)).join('') : '';
  const label = `${dayText(day)}${events ? `, ${events.length} event${events.length === 1 ? '' : 's'}` : ''}`;
  return `<button class="cv-date${d.getMonth() === new Date(anchor).getMonth() ? '' : ' other'}" data-day="${day}"
    aria-label="${esc(label)}" aria-pressed="${day === dayStart(V.anchor)}"${today ? ' aria-current="date"' : ''}>
    <span>${d.getDate()}</span>${events ? `<span class="cv-marks">${marks}</span>` : ''}</button>`;
}
function paintMonth(r) {
  const body = $('#cvBody'), list = shown(), mobile = phone(), selected = dayStart(V.anchor);
  const today = dayStart(Date.now()), month = new Date(V.anchor).getMonth();
  // Reserve two lines for each title. More shares the date row, not an event slot.
  const capacity = Math.max(1, Math.floor(((body.clientHeight - 36) / 6 - 30) / 29));
  let picked = [];
  const cells = r.days.map(day => {
    const dt = new Date(day);
    const events = onDay(list, day).sort((a, b) => b.allDay - a.allDay || span(a)[0] - span(b)[0]);
    if (day === selected) picked = events;
    if (mobile) return monthButton(day, V.anchor, events);
    return `<div class="cv-cell${dt.getMonth() !== month ? ' other' : ''}${day === today ? ' today' : ''}" data-day="${day}">
      <div class="cv-cell-head">
        <button class="cv-date" data-day="${day}" aria-label="Open ${esc(dayText(day))}"${day === today ? ' aria-current="date"' : ''}>${dt.getDate()}</button>
        ${events.length > capacity ? `<button class="cv-more" data-day="${day}">+${events.length - capacity} more</button>` : ''}
      </div>
      ${events.slice(0, capacity).map(e => `<button class="cv-chip ${evClass(e)}" ${eventAttrs(e)} style="--c:${esc(X.color(e.account))}">
        ${e.allDay ? '' : `<span class="cv-ct">${esc(hm(Math.max(e.start, day)).replace(':00', ''))}</span>`}<span class="cv-t">${esc(e.summary || '(No title)')}</span></button>`).join('')}
    </div>`;
  }).join('');
  body.innerHTML = `<div class="cv-month">${monthHead()}<div class="cv-mgrid">${cells}</div>
    ${mobile ? `<section class="cv-picked"><h3>${esc(dayText(selected))}</h3>${dayList(picked, selected)}</section>` : ''}</div>`;
  if (mobile) wireTouch(body.firstElementChild);
}
function monthPicker(anchor) {
  const pop = $('#cvPop');
  delete pop.dataset.k;
  pop.innerHTML = `<header class="sheet-head cv-pt">
    <button class="icon-btn" data-prev aria-label="Previous month" data-tip="Previous month">${icon('chevron-left')}</button>
    <h2 id="cvPopTitle">${esc(rangeLabel(anchor, 'month'))}</h2>
    <button class="icon-btn" data-next aria-label="Next month" data-tip="Next month">${icon('chevron-left', 'cv-next')}</button>
    ${closeButton()}</header>${monthHead()}
    <div class="cv-mgrid">${viewRange(anchor, 'month').days.map(d => monthButton(d, anchor)).join('')}</div>`;
  pop.onclick = e => {
    const b = e.target.closest('button');
    if (b?.dataset.day) go(+b.dataset.day);
    else if (b?.matches('[data-prev], [data-next]')) monthPicker(stepAnchor(anchor, 'month', b.hasAttribute('data-next') ? 1 : -1));
  };
  showPop($('#cvPicker'));
}

// ---------- event details popover ----------
/** Google descriptions are HTML: show them as plain text. */
function plain(html) {
  if (!html) return '';
  const doc = new DOMParser().parseFromString(String(html).replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n'), 'text/html');
  return (doc.body.textContent || '').replace(/\n{3,}/g, '\n\n').trim();
}
const RESP_ICON = { accepted: 'done', declined: 'x', tentative: 'help', needsAction: 'clock' };
const closeButton = () => `<button class="icon-btn" data-close data-tip="Close" data-key="Esc" aria-label="Close">${icon('x')}</button>`;
function whenText(e) {
  const [start, end] = span(e);
  if (e.allDay) return `${dayText(start)}${addDays(start, 1) < end ? ` – ${dayText(end - 1)}` : ''} · All day`;
  if (dayStart(start) !== dayStart(end)) return `${dayText(start)} at ${hm(start)} – ${dayText(end)} at ${hm(end)}`;
  return `${dayText(start)} · ${fmtRange(e)}`;
}
function guestRow(g) {
  const state = responseLabel(g.response) || 'Not answered';
  return `<li class="cv-g"><span class="cv-gr ${esc(g.response || '')}" data-tip="${esc(state)}">${icon(RESP_ICON[g.response] || 'clock')}<span class="vh">${esc(state)}</span></span>
    <span title="${esc(g.email)}">${esc(g.name || g.email)}${g.organizer ? ' <span class="hint">Organizer</span>' : ''}</span></li>`;
}
function placeText(location) {
  if (!location) return '';
  const url = /^https?:\/\/\S+$/i.test(location.trim());
  return `<div class="cv-pl">${url ? `<a href="${esc(location.trim())}" data-open="${esc(location.trim())}">${esc(location)}</a>` : esc(location)}</div>`;
}
function openPop(e, anchorEl) {
  const pop = $('#cvPop');
  const canAnswer = !e.organizerSelf && e.attendees > 0 && e.myResponse && e.myResponse !== 'organizer';
  const ans = answerOf(e.myResponse), desc = plain(e.description), guests = e.guests || [];
  const edit = canEdit(e), del = canDelete(e);
  pop.dataset.k = evKey(e);
  pop.innerHTML = `<header class="cv-pt sheet-head">
      <h2 id="cvPopTitle">${esc(e.summary || '(No title)')}</h2>
      ${edit ? `<button class="icon-btn" data-edit data-tip="Edit" data-key="e" aria-label="Edit">${icon('pen')}</button>` : ''}
      ${del ? `<button class="icon-btn" data-del data-tip="Delete" aria-label="Delete">${icon('trash')}</button>` : ''}
      ${closeButton()}</header>
    <div class="cv-details">
      <div class="cv-pl">${esc(whenText(e))}${e.recurring ? ' · Repeats' : ''}</div>
      <div class="cv-pl hint">${accountMark(e.account)}${esc(e.account)}${e.organizer && !e.organizerSelf ? ` · From ${esc(e.organizer)}` : ''}</div>
      ${placeText(e.location)}
      ${e.meet || e.htmlLink ? `<div class="cv-pa">
        ${e.meet ? `<button class="btn" data-open="${esc(e.meet)}">Join Meet</button>` : ''}
        ${e.htmlLink ? `<button class="btn quiet" data-open="${esc(e.htmlLink)}">Google Calendar${icon('ext')}</button>` : ''}
      </div>` : ''}
      <div class="cv-confirm" hidden></div>
      ${canAnswer ? `<div class="cv-rsvp"><span class="label">Going?</span><div class="seg" role="group" aria-label="Going?">${[['yes', 'Yes'], ['maybe', 'Maybe'], ['no', 'No']].map(([a, l]) =>
        `<button aria-pressed="${ans === a}" data-ans="${a}">${l}</button>`).join('')}</div></div>` : ''}
      ${!edit ? '<div class="hint">Only the organizer can change this event.</div>' : ''}
      ${guests.length ? `<section><h3 class="panel-sec">${guests.length} guest${guests.length > 1 ? 's' : ''}</h3>
        <ul class="cv-guests">${guests.map(guestRow).join('')}</ul></section>` : ''}
      ${desc ? `<section><h3 class="panel-sec">Notes</h3><div class="cv-desc">${esc(desc)}</div></section>` : ''}
    </div>`;
  pop.onclick = event => {
    const b = event.target.closest('button, [data-open]');
    if (!b) return;
    if (b.hasAttribute('data-edit')) openEdit(e);
    else if (b.hasAttribute('data-del')) askDelete(e);
    else if (b.dataset.open) { event.preventDefault(); openLink(b.dataset.open); }
    else if (b.dataset.ans) answer(e, b.dataset.ans, b);
  };
  showPop(anchorEl);
}
function showPop(anchor) {
  const pop = $('#cvPop');
  V.popAnchor?.setAttribute('aria-expanded', 'false');
  V.popAnchor = anchor;
  anchor.setAttribute('aria-expanded', 'true');
  $('#cvScrim').hidden = !phone();
  pop.hidden = false;
  pop.scrollTop = 0;
  pop.setAttribute('aria-modal', String(phone()));
  if (phone()) V.release ??= trapSheet(pop);
  positionPop();
  const close = pop.querySelector('[data-close]');
  close.onclick = closePop;
  close.focus({ preventScroll: true });
}
function positionPop() {
  if (phone()) return;
  const pop = $('#cvPop');
  const anchor = V.popAnchor?.isConnected ? V.popAnchor : document.querySelector(`#cvBody [data-k="${CSS.escape(pop.dataset.k)}"]`);
  if (!anchor) { closePop(); return; }
  V.popAnchor = anchor;
  const a = anchor.getBoundingClientRect(), w = pop.offsetWidth, h = pop.offsetHeight;
  const left = a.right + w + 16 <= innerWidth ? a.right + 8 : a.left - w - 8;
  pop.style.left = `${Math.max(8, left)}px`;
  pop.style.top = `${Math.max(8, Math.min(a.top, innerHeight - h - 8))}px`;
}

/** Delete asks inside the popover. With guests the user picks: tell them or not. No default. */
function askDelete(e) {
  const box = $('#cvPop .cv-confirm'); if (!box) return;
  const n = otherPeople(e);
  // Unknown guest list: refuse rather than delete without asking about the guests.
  if (n === null) { toastError('The guest list is not loaded yet.', 'Open the event from the calendar view and try again.'); return; }
  const g = n > 0;
  box.innerHTML = `<div class="cv-cq"><b>Delete this event?</b> ${e.recurring ? 'Only this time is deleted, not the whole series. ' : ''}${g ? 'It is cancelled for the guests too. Tell them?' : 'It is removed from your calendar.'}</div>
    <div class="cv-cb">${g
      ? '<button class="btn danger" data-delc="notify">Delete and notify guests</button><button class="btn danger" data-delc="quiet">Delete without notifying</button>'
      : '<button class="btn danger" data-delc="quiet">Delete</button>'}<button class="btn" data-keep>Keep</button></div>`;
  box.hidden = false;
  positionPop();
  box.querySelector('[data-keep]').onclick = () => {
    box.hidden = true; box.innerHTML = ''; positionPop();
    $('#cvPop [data-del]').focus();
  };
  box.querySelectorAll('[data-delc]').forEach(b => b.onclick = () => doDelete(e, g, b.dataset.delc, box));
  box.querySelector('[data-keep]').focus();
}
async function doDelete(e, hasGuests, choice, box) {
  if (box.dataset.busy) return;
  const sendUpdates = hasGuests ? sendUpdatesFor(choice) : 'none';
  box.dataset.busy = '1';
  box.querySelectorAll('button').forEach(b => b.disabled = true);
  try {
    await invoke('delete_event', { account: e.account, id: e.id, sendUpdates });
    V.events = V.events.filter(x => evKey(x) !== evKey(e));
    closePop(); paint();
    X.toast(`Deleted: ${esc(e.summary)}${hasGuests ? (sendUpdates === 'all' ? ' · guests notified' : ' · guests not notified') : ''}`, 5000);
    loadView();
    if (C.open) renderAgenda();
  } catch (err) {
    delete box.dataset.busy;
    box.querySelectorAll('button').forEach(b => b.disabled = false);
    plainError(err, 'delete the event');
  }
}

async function answer(e, ans, btn) {
  const box = btn.parentElement; box.querySelectorAll('button').forEach(b => b.disabled = true);
  try {
    const r = await invoke('rsvp_event', { account: e.account, id: e.id, answer: ans });
    const i = V.events.findIndex(x => evKey(x) === evKey(e));
    if (i >= 0) V.events[i] = { ...V.events[i], ...r };
    X.toast(`Answered ${ans} · ${esc(e.summary)}`, 4000);
    paint();
    const el = document.querySelector(`#cvBody [data-k="${CSS.escape(evKey(e))}"]`);
    if (btn.isConnected && !$('#cvPop').hidden) {
      if (el && i >= 0) openPop(V.events[i], el); else closePop();
    }
    if (C.open) renderAgenda();
  } catch (err) {
    plainError(err, 'send your answer');
    box.querySelectorAll('button').forEach(b => b.disabled = false);
  }
}

/** Closes the popover. True when one was open. */
export function closePop() {
  const p = $('#cvPop'); if (!p || p.hidden) return false;
  p.hidden = $('#cvScrim').hidden = true;
  V.release?.(); V.release = null;
  const anchor = V.popAnchor?.isConnected ? V.popAnchor : document.querySelector(`#cvBody [data-k="${CSS.escape(p.dataset.k)}"]`);
  V.popAnchor = null;
  if (anchor?.isConnected) {
    anchor.setAttribute('aria-expanded', 'false');
    anchor.focus({ preventScroll: true });
  }
  return true;
}

/** Keys in Calendar mode. True when the key was used.
 *  gAt / gLast: a go-to still waiting, or the late window after g. m and c must not
 *  become month view or a new event while that is open. */
export function calKey(e, gAt = 0, gLast = 0) {
  if (e.metaKey || e.ctrlKey || e.altKey) return false;
  const k = e.key;
  if (gAction(gAt, Date.now(), k, 'calendar', gLast) !== 'none') { e.preventDefault(); return true; }
  if (e.repeat && ignoreKeyRepeat(k)) return false;
  const popEv = () => { const p = $('#cvPop'); return !p.hidden && V.events.find(x => evKey(x) === p.dataset.k); };
  const act = {
    j: () => go(stepAnchor(V.anchor, V.view, 1)), ArrowRight: () => go(stepAnchor(V.anchor, V.view, 1)), n: () => go(stepAnchor(V.anchor, V.view, 1)),
    k: () => go(stepAnchor(V.anchor, V.view, -1)), ArrowLeft: () => go(stepAnchor(V.anchor, V.view, -1)), p: () => go(stepAnchor(V.anchor, V.view, -1)),
    t: () => $('#cvToday').click(), d: () => setView('day'), 3: () => setView('3day'), w: () => setView('week'), m: () => setView('month'),
    c: () => openEvent(newAt()), C: () => openEvent(newAt()), r: () => loadView(),
    e: () => { const ev = popEv(); if (ev && canEdit(ev)) openEdit(ev); },
  }[k];
  if (!act) return false;
  e.preventDefault(); act(); return true;
}
