// The correspondent is the last participant other than one of our own addresses.
import { parseAddrs } from './addr.js';
import { $, P, S, esc, fmtDate, fullDate, invoke, narrow, phone, senderEmail, setPref, toast } from './state.js';
import { dragSheet, icon, trapSheet } from './widgets.js';
import { plainError } from './actions.js';
import { avatar } from './list.js';
import { composeTo, openThread } from './thread.js';
import { copyText } from './commands.js';
import { setMode } from './shell.js';
import { CONF } from './settings.js';
import * as Cal from './calendar.js';
import * as Sorter from './sorter.js';

let personSeq = 0, previousFocus, releaseSheet;

function syncSheet(opening) {
  const panel = $('#person');
  if (S.mode === 'mail' && phone() && !panel.hidden) {
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
    releaseSheet ??= trapSheet(panel, { resized: !opening });
  } else if (releaseSheet) {
    panel.removeAttribute('role'); panel.removeAttribute('aria-modal');
    releaseSheet(); releaseSheet = null;
  }
}

function personEmail() {
  const t = S.shown; if (!t) return '';
  const me = new Set([t.account.toLowerCase()]);
  for (const aliases of Object.values(S.sendAs)) for (const x of aliases) me.add(x.email.toLowerCase());
  for (let i = t.messages.length - 1; i >= 0; i--) {
    const m = t.messages[i], from = senderEmail(m);
    if (from && !me.has(from)) return from;
    const to = parseAddrs(m.to).find(a => !me.has(a.email)); if (to) return to.email;
  }
  return '';
}

export function initPerson() {
  $('#psClose').onclick = $('#psScrim').onclick = togglePerson;
  dragSheet($('#person'), togglePerson);
  narrow.addEventListener('change', () => syncSheet());
  if (P.person) renderPerson();
}

export function togglePerson() {
  if (!P.person) {
    if (S.mode !== 'mail') setMode('mail');
    if (Cal.agendaOpen()) Cal.toggleAgenda(false);
    if (Sorter.isOpen()) Sorter.toggle(false);
    previousFocus = phone() ? null : document.activeElement;
  }
  setPref('person', !P.person, false);
  renderPerson(P.person);
  if (P.person) $('#psClose').focus({ preventScroll: true });
  else if (!phone() && previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
}

function notes(v, name) {
  if (!v && !CONF.vaultPeople) return '';
  return `<section class="ps-notes"><h3 class="panel-sec">People notes</h3>
    ${v ? `${v.title && v.title !== name ? `<strong>${esc(v.title)}</strong>` : ''}
      ${v.role || v.company ? `<div class="hint">${esc([v.role, v.company].filter(Boolean).join(' · '))}</div>` : ''}
      ${v.summary ? `<p dir="auto">${esc(v.summary)}</p>` : ''}
      <button class="btn quiet" id="psVault" type="button" data-tip="Open in Obsidian">${icon('ext')}Open note</button>`
      : '<p class="hint">No note mentions this address.</p>'}</section>`;
}

function recent(p) {
  return `<section><h3 class="panel-sec">Recent conversations<span class="grow"></span><span>${esc(p.count)} conversation${p.count === 1 ? '' : 's'}</span></h3>
    <ul class="ps-list">${p.recent.map((x, i) => `<li><button type="button" data-i="${i}">
      <span class="nm" dir="auto">${esc(x.subject || '(no subject)')}</span>
      <time title="${esc(fullDate(x.date))}">${esc(fmtDate(x.date))}</time></button></li>`).join('')}</ul></section>`;
}

export async function renderPerson(opening = false) {
  const seq = ++personSeq, body = $('#psBody');
  $('#viewer').classList.toggle('with-person', P.person);
  $('#person').hidden = $('#psScrim').hidden = !P.person;
  syncSheet(opening);
  document.querySelectorAll('[aria-controls="person"]').forEach(b => b.setAttribute('aria-expanded', String(P.person)));
  if (!P.person) return;
  const email = personEmail();
  $('#psName').textContent = 'Person';
  body.replaceChildren();
  if (!email) {
    body.innerHTML = `<p class="hint">${S.shown ? 'No other person in this conversation.' : 'Open a conversation to see who wrote to you.'}</p>`;
    return;
  }
  const loading = setTimeout(() => {
    if (seq === personSeq) body.innerHTML = '<span class="skel"></span><span class="skel"></span>';
  }, 150);
  let p;
  try { p = await invoke('person', { email }); }
  catch (e) {
    if (seq === personSeq) {
      plainError(e, 'load this person');
      body.innerHTML = '<p>Could not load this person.</p><button class="btn" type="button">Try again</button>';
      body.querySelector('button').onclick = renderPerson;
    }
    return;
  } finally { clearTimeout(loading); }
  if (seq !== personSeq) return;
  const name = p.name || email;
  $('#psName').textContent = name;
  body.innerHTML = `<div class="ps-address">${avatar(name)}<span dir="ltr">${esc(email)}</span>
      <button class="icon-btn" id="psCopy" type="button" aria-label="Copy address" data-tip="Copy address">${icon('ps-copy')}</button></div>
    <div class="ps-btns">
      <button class="btn" type="button" id="psVip" aria-pressed="${!!p.vip}" data-tip="Notify me when this person writes">${icon('star')}VIP</button>
      <button class="btn" type="button" id="psWrite">${icon('pen')}Write</button>
      ${p.blocked ? '<button class="btn" type="button" id="psUnblock">Unblock</button>' : ''}
    </div>${notes(p.vault, name)}${recent(p)}`;
  $('#psCopy').onclick = async () => { await copyText(email); toast('Address copied', 1500); };
  $('#psWrite').onclick = () => {
    if (phone()) togglePerson();
    composeTo(new URL(`mailto:${encodeURIComponent(email)}`));
  };
  const update = async (button, command) => {
    button.disabled = true;
    try {
      const active = await invoke(command, { email });
      if (seq === personSeq) {
        if (command === 'unblock') button.remove();
        else button.setAttribute('aria-pressed', String(active));
      }
    } catch (e) { plainError(e, command === 'unblock' ? 'unblock this person' : 'change VIP status'); }
    finally { button.disabled = false; }
  };
  $('#psVip').onclick = e => update(e.currentTarget, 'toggle_vip');
  $('#psUnblock')?.addEventListener('click', e => update(e.currentTarget, 'unblock'));
  $('#psVault')?.addEventListener('click', () => invoke('open_link', { url: p.vault.url }).catch(e => plainError(e, 'open this note')));
  body.querySelector('.ps-list').onclick = e => {
    const b = e.target.closest('[data-i]'); if (!b) return;
    if (phone()) togglePerson();
    openThread(p.recent[+b.dataset.i]);
  };
}
