// Small shared controls: icons, tips, menus, a yes/no question and sheets you can drag away.
// Every screen uses these, so they look and act the same. Rules for use: DESIGN.md.
import { $, S, esc, phone } from './state.js';

/** A drawn symbol from the sprite in index.html: icon('clock'). */
export const icon = (name, cls = '') => `<svg${cls ? ` class="${cls}"` : ''} aria-hidden="true"><use href="#i-${name}"/></svg>`;

// ---------- tips: <button data-tip="Snooze" data-key="h" aria-label="Snooze"> ----------
let tipTimer = 0, tipFor = null, tipGone = 0;
function hideTip() {
  clearTimeout(tipTimer);
  if (tipFor) { tipFor = null; tipGone = Date.now(); $('#tip').hidden = true; }
}
function showTip(el) {
  const tip = $('#tip'), a = el.getBoundingClientRect();
  if (!el.isConnected || !a.width) return;
  tipFor = el;
  tip.innerHTML = `${esc(el.dataset.tip)}${el.dataset.key ? el.dataset.key.split(' ').map(k => `<kbd class="kbd">${esc(k)}</kbd>`).join('') : ''}`;
  tip.hidden = false;
  const side = el.dataset.tipSide === 'right';
  const left = side ? a.right + 8 : a.left + a.width / 2 - tip.offsetWidth / 2;
  const below = a.bottom + 6 + tip.offsetHeight < innerHeight;
  const top = side ? a.top + a.height / 2 - tip.offsetHeight / 2 : below ? a.bottom + 6 : a.top - tip.offsetHeight - 6;
  tip.style.left = `${Math.max(6, Math.min(left, innerWidth - tip.offsetWidth - 6))}px`;
  tip.style.top = `${Math.max(6, top)}px`;
}
function wantTip(target, now) {
  const el = target.closest?.('[data-tip]');
  if (el === tipFor && el) return;
  hideTip();
  if (!el || el === menu?.anchor) return; // Its menu is open and says more than the tip.
  tipTimer = setTimeout(showTip, now || Date.now() - tipGone < 300 ? 0 : 400, el);
}

// ---------- menus: a popover at the button on desktop, a bottom sheet on a phone ----------
let menu = null;
export const menuOpen = () => !!menu;
export function closeMenu(refocus = false) {
  if (!menu) return;
  const { box, anchor, keys, onClose } = menu;
  menu = null;
  document.removeEventListener('keydown', keys, true);
  box.remove();
  anchor?.setAttribute('aria-expanded', 'false');
  if (refocus && anchor?.isConnected) anchor.focus();
  onClose?.();
}
/**
 * items: { label, run, icon?, color?, key?, hint?, checked?, multi?, danger?, disabled? }, or null for a line.
 * `checked` (true or false) makes the item a choice of one. With `multi` it is a switch of its own,
 * and the menu stays open. `title` names the menu and heads the sheet.
 */
export function openMenu(anchor, items, { title = 'Menu', foot = '', onClose } = {}) {
  const again = menu?.anchor === anchor && !!anchor;
  closeMenu();
  if (again) return;
  hideTip();
  const sheet = phone(), box = document.createElement('div');
  box.className = `menu-layer${sheet ? ' as-sheet' : ''}`;
  box.innerHTML = `<div class="menu" role="menu" aria-label="${esc(title)}">
    ${sheet ? `<div class="sheet-head"><strong>${esc(title)}</strong><button type="button" class="btn quiet" data-menu-close>Close</button></div>` : ''}
    ${items.map((it, i) => !it ? '<div class="menu-line" role="separator"></div>'
      : `<button type="button" class="menu-item${it.danger ? ' danger' : ''}" data-menu="${i}" role="${it.checked == null ? 'menuitem' : it.multi ? 'menuitemcheckbox' : 'menuitemradio'}"${it.checked == null ? '' : ` aria-checked="${!!it.checked}"`}${it.disabled ? ' disabled' : ''} tabindex="-1">
        ${it.color ? `<i class="sq" style="background:${esc(it.color)}"></i>` : ''}${it.icon ? icon(it.icon) : ''}<span class="menu-text">${esc(it.label)}${it.hint ? `<small>${esc(it.hint)}</small>` : ''}</span>${it.checked == null ? '' : icon('done', 'menu-check')}${it.key ? `<kbd class="kbd">${esc(it.key)}</kbd>` : ''}</button>`).join('')}
    ${foot ? `<p class="menu-foot">${esc(foot)}</p>` : ''}</div>`;
  document.body.append(box);
  const el = box.firstElementChild, list = () => [...el.querySelectorAll('.menu-item:not(:disabled)')];
  if (!sheet && anchor) {
    const a = anchor.getBoundingClientRect();
    el.style.left = `${Math.max(8, Math.min(a.left, innerWidth - el.offsetWidth - 8))}px`;
    const below = a.bottom + 4 + el.offsetHeight <= innerHeight - 8;
    el.style.top = `${below ? a.bottom + 4 : Math.max(8, a.top - el.offsetHeight - 4)}px`;
  }
  const keys = e => {
    const all = list(), at = all.indexOf(document.activeElement);
    const go = i => all[(i + all.length) % all.length]?.focus();
    if (e.key === 'Escape') closeMenu(true);
    else if (e.key === 'ArrowDown') go(at + 1);
    else if (e.key === 'ArrowUp') go(at < 0 ? -1 : at - 1);
    else if (e.key === 'Home') go(0);
    else if (e.key === 'End') go(-1);
    else if (e.key === 'Tab') { closeMenu(true); return; }
    else if (e.key === 'Enter' || e.key === ' ') document.activeElement?.closest?.('.menu-layer') && document.activeElement.click();
    else if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const k = e.key.toLowerCase(), next = [...all.slice(at + 1), ...all].find(b => b.querySelector('.menu-text').textContent.trim().toLowerCase().startsWith(k));
      next?.focus();
    } else if (e.key === 'Shift' || (e.metaKey && 'cqr'.includes(e.key.toLowerCase()))) return; // Copy, quit and reload stay the system's.
    // Every other key stops here too: ⌘A or ⌘K must not act on the mail behind the menu.
    // A key for the menu must not reach the mail shortcuts (Enter is reply all).
    e.preventDefault(); e.stopPropagation();
  };
  box.addEventListener('click', e => {
    if (e.target === box || e.target.closest('[data-menu-close]')) return closeMenu(true);
    const b = e.target.closest('[data-menu]'); if (!b) return;
    const it = items[+b.dataset.menu];
    if (it.multi) { b.setAttribute('aria-checked', String(b.getAttribute('aria-checked') !== 'true')); it.run(); return; }
    closeMenu(true); it.run();
  });
  document.addEventListener('keydown', keys, true);
  menu = { box, anchor, keys, onClose };
  anchor?.setAttribute('aria-expanded', 'true');
  if (sheet) dragSheet(el, () => closeMenu());
  const first = el.querySelector('[aria-checked="true"]') || list()[0];
  first?.focus({ preventScroll: true }); first?.scrollIntoView({ block: 'nearest' });
}

// ---------- a yes/no question before something you cannot easily take back ----------
/** ask({ title, text, yes: 'Remove account', danger: true }) → true or false. Esc and a click outside mean no. */
export function ask({ title, text = '', yes, no = 'Cancel', danger = false, message }) {
  hideTip(); closeMenu();
  return new Promise(resolve => {
    const box = document.createElement('div');
    box.className = 'modal-bg'; box.id = 'askBox';
    box.innerHTML = `<div class="dialog" role="alertdialog" aria-modal="true" aria-labelledby="askTitle" aria-describedby="askText">
      <h2 id="askTitle">${esc(title)}</h2><div id="askText"><p>${esc(text)}</p>
      ${message ? `<div class="scheduled-mail ask-mail"><dl>
        <dt>From</dt><dd>${esc(message.from)}</dd><dt>To</dt><dd>${esc(message.to)}</dd>
        <dt>Subject</dt><dd dir="auto">${esc(message.subject) || '<i>No subject</i>'}</dd>
      </dl><div class="sch-preview" dir="auto">${esc(message.body) || '<i>Empty message</i>'}</div></div>` : ''}</div>
      <div class="dialog-acts"><button type="button" class="btn" data-ask="no">${esc(no)}</button><button type="button" class="btn ${danger ? 'danger' : 'primary'}" data-ask="yes">${esc(yes)}</button></div></div>`;
    const done = answer => {
      document.removeEventListener('keydown', keys, true); box.remove();
      release();
      resolve(answer);
    };
    const keys = e => {
      const both = [...box.querySelectorAll('[data-ask]')];
      if (e.key === 'Escape') done(false);
      else if (message && ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End'].includes(e.key)) {
        const dialog = box.firstElementChild;
        const step = e.key.startsWith('Arrow') ? 40 : dialog.clientHeight * .8;
        if (e.key === 'Home' || e.key === 'End') dialog.scrollTop = e.key === 'Home' ? 0 : dialog.scrollHeight;
        else dialog.scrollTop += e.key.endsWith('Up') ? -step : step;
      }
      else if (e.key === 'Tab' || e.key === 'ArrowLeft' || e.key === 'ArrowRight') both[document.activeElement === both[0] ? 1 : 0].focus();
      else if (e.key === 'Enter' || e.key === ' ') { if (box.contains(document.activeElement)) document.activeElement.click(); }
      e.preventDefault(); e.stopPropagation();
    };
    box.addEventListener('click', e => {
      if (e.target === box) return done(false);
      const b = e.target.closest('[data-ask]'); if (b) done(b.dataset.ask === 'yes');
    });
    document.addEventListener('keydown', keys, true);
    document.body.append(box);
    const release = trapSheet(box);
    box.querySelector('[data-ask="no"]').focus({ preventScroll: true });
  });
}

// ---------- phone sheets: drag the head down to close ----------
/** Call once per sheet element. Only a drag that starts on `.sheet-head` or `.panel-head` moves it. */
export function dragSheet(el, close) {
  let y0 = null, t0 = 0;
  el.addEventListener('touchstart', e => {
    if (!phone() || !e.target.closest('.sheet-head, .panel-head') || e.target.closest('button, input, select')) return;
    y0 = e.touches[0].clientY; t0 = Date.now(); el.style.transition = 'none';
  }, { passive: true });
  el.addEventListener('touchmove', e => {
    if (y0 != null) el.style.transform = `translateY(${Math.max(0, e.touches[0].clientY - y0)}px)`;
  }, { passive: true });
  const end = e => {
    if (y0 == null) return;
    const dy = (e.changedTouches?.[0]?.clientY ?? y0) - y0;
    y0 = null; el.style.transition = ''; el.style.transform = '';
    if (e.type === 'touchend' && (dy > 120 || (dy > 40 && dy / (Date.now() - t0) > .5))) close();
  };
  el.addEventListener('touchend', end);
  el.addEventListener('touchcancel', end);
}

// ---------- focus stays in an open sheet or dialog ----------
const sheets = [];        // { el, back }, the top one last
const held = new Map();   // element → its own `inert` before a sheet covered it
/** The mail shortcuts must do nothing while this is true (see commands.js). */
export const sheetOpen = () => sheets.length > 0;
const visible = el => el.isConnected && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
const covered = el => { for (let n = el; n; n = n.getRootNode().host) if (n.closest('[inert]')) return true; return false; };
function deepFocus() {
  let el = document.activeElement;
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
  return el;
}
// A command can remove its own button, or hide it by changing panes. Without a place to
// go back to, the focus goes to the open conversation or to the current row.
export function returnFocus(back) {
  if (back && back !== document.body && visible(back) && !covered(back)) back.focus({ preventScroll: true });
  const at = document.activeElement;
  if (at !== document.body && visible(at)) return;
  const next = sheets.at(-1)?.el || (phone() && S.reading ? $('#thread') : $('#list .row-open[tabindex="0"]'))
    || $(phone() ? '#searchBtn' : '#search');
  next?.focus({ preventScroll: true });
}
// Everything beside the path from the top sheet to the page is inert: also the sheets under it.
function isolate() {
  for (const [el, was] of held) el.inert = was;
  held.clear();
  for (let node = sheets.at(-1)?.el; node && node !== document.body; node = node.parentElement) {
    for (const other of node.parentElement?.children || []) {
      if (other === node || other.matches('#toast, #announcements, #tip, #suggest, #askBox, .panel-scrim, .menu-layer, script, link')) continue;
      held.set(other, other.inert); other.inert = true;
    }
  }
}
/**
 * Call when a sheet or a dialog opens. Tab, a screen reader and a tap then stay inside it.
 * Returns a function to call on close, in any order. It gives the focus back if this was the top one.
 */
export function trapSheet(el, { resized = false } = {}) {
  const sheet = { el, back: deepFocus() };
  // `resized`: an open panel became a sheet because the window got narrow. It goes under a dialog that covers it.
  const under = resized && sheets.length && covered(el);
  sheets.splice(under ? sheets.length - 1 : sheets.length, 0, sheet);
  // The dialog with the focus is also the one on top to the eye: above older dialogs, below menus (85).
  const layer = under ? null : el.closest('.overlay, .modal-bg');
  if (layer) layer.style.zIndex = Math.min(80 + sheets.length, 84);
  isolate();
  if (!el.hasAttribute('tabindex')) el.tabIndex = -1; // It may have to take the focus later, too.
  if (!under && !el.contains(document.activeElement)) el.focus({ preventScroll: true });
  return () => {
    const at = sheets.indexOf(sheet);
    if (at < 0) return;
    const top = at === sheets.length - 1;
    if (layer) layer.style.zIndex = '';
    sheets.splice(at, 1);
    isolate();
    if (!top) return;
    returnFocus(sheet.back);
  };
}
const FIELDS = 'a[href], button, input, select, textarea, summary, [tabindex], [contenteditable="true"]';
const tabStops = box => [...box.querySelectorAll(FIELDS)].filter(el => el.tabIndex >= 0 && !el.disabled && visible(el) && !covered(el));
// Tab goes round in the top sheet. A message with buttons (Retry, Details, Close) is part of the round.
function tabInSheet(e) {
  const box = sheets.at(-1)?.el;
  if (e.key !== 'Tab' || !box || menu || $('#askBox') || !$('#suggest').hidden) return;
  const inside = tabStops(box), all = [...inside, ...($('#toast').hidden ? [] : tabStops($('#toast')))];
  const at = all.indexOf(deepFocus());
  // Between two controls of the sheet the browser knows best (dates, radio groups).
  if (at >= 0 && at < inside.length && (e.shiftKey ? at > 0 : at < inside.length - 1)) return;
  e.preventDefault(); e.stopPropagation();
  (all.at(at < 0 ? 0 : (at + (e.shiftKey ? -1 : 1)) % all.length) || box).focus();
}

export function initWidgets() {
  const tip = document.createElement('div');
  tip.id = 'tip'; tip.setAttribute('role', 'tooltip'); tip.hidden = true;
  document.body.append(tip);
  window.addEventListener('keydown', tabInSheet, true);
  // Return from Undo, Retry or a notification that expired while it had focus.
  const toast = $('#toast');
  let beforeToast;
  toast.addEventListener('focusin', e => {
    if (!toast.contains(e.relatedTarget)) beforeToast = e.relatedTarget || document.body;
  });
  new MutationObserver(() => {
    if (!beforeToast || (!toast.hidden && toast.contains(document.activeElement))) return;
    if (document.activeElement === document.body || toast.contains(document.activeElement)) returnFocus(beforeToast);
    beforeToast = null;
  }).observe(toast, { childList: true, attributes: true, attributeFilter: ['hidden'] });
  // composedPath: the composer's controls are in a shadow root, where e.target is only the host.
  document.addEventListener('pointerover', e => { if (e.pointerType === 'mouse') wantTip(e.composedPath()[0]); });
  // Only for someone who moves with Tab. Focus that a menu or a sheet sets by itself needs no tip.
  let tab = false;
  window.addEventListener('keydown', e => { tab = e.key === 'Tab'; }, true);
  window.addEventListener('pointerdown', () => { tab = false; }, true);
  document.addEventListener('focusin', e => { const el = e.composedPath()[0]; if (tab && el.closest) wantTip(el, true); else hideTip(); });
  for (const event of ['pointerdown', 'keydown', 'wheel', 'blur']) window.addEventListener(event, hideTip, { capture: true, passive: true });
}
