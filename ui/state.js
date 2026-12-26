// Shared mail state, core handles, preferences, theme, formatters and toasts.
import { parseAddrs } from './addr.js';
import { show } from './thread.js';
import { applyGrammar } from './composer.js';
import { icon } from './widgets.js';

export const { invoke } = window.__TAURI__.core;
export const { listen } = window.__TAURI__.event;
export const $ = s => document.querySelector(s);
export const narrow = matchMedia('(max-width: 760px)');
export const phone = () => narrow.matches;
// A finger needs no cursor row. A narrow window on a Mac still moves with j and k.
const coarse = matchMedia('(pointer: coarse)');
export const cursorRow = i => i === S.sel && !(phone() && coarse.matches);
export const idle = fn => requestAnimationFrame(() => window.requestIdleCallback ? requestIdleCallback(fn, { timeout: 1500 }) : setTimeout(fn, 30));

export const S = {
  accounts: [], filter: 'all', view: 'inbox', q: '', qMode: 'local',
  rows: [], sel: 0, picked: new Set(), reading: false,
  shown: null,            // thread JSON in the viewer
  cache: new Map(),       // key -> thread JSON (this session)
  sendAs: {}, compose: null, pendingSend: null, gAt: 0, gLast: 0, readTimer: 0,
  imgOnce: new Set(), mailLight: new Set(), splits: [],
  mi: null,               // focused message in the open thread (n / N); null = newest
  mode: 'mail',           // 'mail', 'chats' or 'calendar' (the far-left strip)
};
export const key = r => `${r.account}|${r.id}`;
export const has = (r, l) => (r.labels || []).includes(l);

// ---------- preferences (theme, density, mail look) ----------
export const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};
export const P = Object.assign({ theme: 'night', density: 'comfortable', mailDark: 'auto', images: 'block', pvDark: false, accent: 'sage', bgNight: 'slate', bgLight: 'paper', person: false, grammar: 'on' }, store.get('prefs', {}));
const sysDark = matchMedia('(prefers-color-scheme: dark)');

export const isNight = () => P.theme === 'night' || (P.theme === 'system' && sysDark.matches);
export const themeListeners = new Set();
// Preserve saved keys. Accents distinguish account markers and calendar series only.
export const ACCENTS = {
  sage: ['#8FA88F', '#637863', 'Sage'], clay: ['#C27A55', '#833F27', 'Clay'], amber: ['#C9963F', '#85601C', 'Amber'],
  plum: ['#6FA27A', '#3D6B47', 'Leaf'], graphite: ['#A5A096', '#6B675F', 'Graphite'], ink: ['#EDE9E0', '#232220', 'Ink'],
};
const accountSlots = Object.keys(ACCENTS).length;
const SURFACES = {
  night: { slate: ['#1E1D1B', 'Slate'], charcoal: ['#2A2824', 'Charcoal'], warm: ['#25211E', 'Warm'], forest: ['#1F2420', 'Forest'], black: ['#191816', 'Black'] },
  light: { paper: ['#F6F4EE', 'Paper'], white: ['#FFFFFF', 'White'], stone: ['#ECEAE5', 'Stone'], sand: ['#F1EADB', 'Sand'] },
};
const isHex = v => /^#[0-9a-f]{6}$/i.test(v || '');
function accentColor() {
  return isHex(P.accent) ? P.accent : (ACCENTS[P.accent] || ACCENTS.sage)[isNight() ? 0 : 1];
}
export function applyPrefs() {
  const root = document.documentElement;
  const night = isNight();
  root.dataset.theme = night ? 'night' : 'light';
  root.dataset.density = P.density;
  const colors = Object.values(ACCENTS).map(v => v[night ? 0 : 1]);
  const first = accentColor();
  [first, ...colors.filter(c => c !== first)].forEach((c, i) => root.style.setProperty('--account-' + i, c));
  const bg = night ? P.bgNight : P.bgLight;
  const surface = SURFACES[root.dataset.theme][bg];
  // Limit arbitrary background colors to a tint so the theme's text stays legible.
  if (isHex(bg)) root.style.setProperty('--bg', `color-mix(in srgb, ${bg} 5%, var(--paper))`);
  else if (surface && bg !== (night ? 'slate' : 'paper')) root.style.setProperty('--bg', surface[0]);
  else root.style.removeProperty('--bg');
  document.querySelectorAll('.seg[data-pref]').forEach(s => s.querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', String(P[s.dataset.pref] === b.dataset.v))));
  renderSwatches();
  for (const fn of themeListeners) { try { fn(isNight()); } catch (err) { console.error(err); } }
  applyGrammar();
}
let renderSwatches = function () {
  const as = $('#accentSw'); if (!as || $('#settings').hidden) return;
  const n = isNight(), bgKey = n ? 'bgNight' : 'bgLight';
  const focus = document.activeElement;
  const target = focus.closest('.swatches');
  const index = target && [...target.querySelectorAll('button, input')].indexOf(focus);
  const paper = (palette, value, fallback) => isHex(value) ? value : (palette[value] || palette[fallback])[0];
  const night = paper(SURFACES.night, P.bgNight, 'slate'), day = paper(SURFACES.light, P.bgLight, 'paper');
  const choices = $('.theme-choices');
  choices.style.setProperty('--night-paper', n ? 'var(--bg)' : night);
  choices.style.setProperty('--day-paper', n ? day : 'var(--bg)');
  const sw = (attr, v, color, name, on) => `<button class="btn sw" data-${attr}="${v}" aria-pressed="${on}"><i style="background:${color}"></i>${name}</button>`;
  const custom = (id, color, active, name) => `<label class="btn sw${active ? ' custom-on' : ''}"><input type="color" id="${id}" aria-label="Custom ${name}" value="${color}"><i style="background:${color}"></i>Custom</label>`;
  as.innerHTML = Object.entries(ACCENTS).map(([k, v]) => sw('accent', k, v[n ? 0 : 1], v[2], P.accent === k)).join('')
    + custom('accentCustom', accentColor(), isHex(P.accent), 'account color');
  $('#bgSw').innerHTML = Object.entries(SURFACES[n ? 'night' : 'light']).map(([k, v]) => sw('bg', k, v[0], v[1], P[bgKey] === k)).join('')
    + custom('bgCustom', n ? night : day, isHex(P[bgKey]), 'background');
  if (target) target.querySelectorAll('button, input')[index]?.focus({ preventScroll: true });
};
export function setPref(k, v, reshow = true) { P[k] = v; store.set('prefs', P); applyPrefs(); if (reshow && S.shown) show(); }

export const imgAllow = () => store.get('imgAllow', []);

// ---------- helpers ----------
export const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
export const accountColor = email => {
  const index = S.accounts.findIndex(a => a.email === email);
  if (index < 0) return 'var(--muted-fg)';
  if (index === 0) return 'var(--account-0)';
  return S.accounts[index].color || `var(--account-${index % accountSlots})`;
};
export function shortAcct(email) {
  const dot = email.indexOf('.', email.lastIndexOf('@') + 1);
  if (dot < 0) return email;
  const short = email.slice(0, dot);
  for (const { email: other } of S.accounts) {
    if (other !== email && other.startsWith(short) && (other.length === dot || other[dot] === '.')) return email;
  }
  return short;
}
function toastLine(html, cls = '') {
  const line = document.createElement('div');
  line.className = `toast-line ${cls}`;
  const text = document.createElement('span');
  text.className = 'toast-message';
  text.innerHTML = html;
  line.append(text);
  for (const btn of text.querySelectorAll('button')) {
    btn.classList.add('btn', 'quiet');
    if (btn.hasAttribute('data-undo') || btn.id === 'undoBtn') {
      btn.innerHTML = `${btn.hasAttribute('data-undo') ? esc(btn.textContent) : 'Undo'} <kbd class="kbd">z</kbd>`;
      btn.dataset.key = 'z';
    }
    line.append(btn);
  }
  return line;
}
// A live region must already exist before a change. Announce only the final
// result of a burst, not a fleeting progress message or every details toggle.
let announcement;
export function announce(text) {
  clearTimeout(announcement);
  announcement = setTimeout(() => $('#announcements').replaceChildren(text), 100);
}
function announceToast(line) {
  const message = line.querySelector('.toast-message').textContent.trim();
  const undo = line.querySelector('[data-undo], #undoBtn');
  announce(undo ? `${message}. Undo available${phone() ? '' : ', press Z'}.` : message);
}
function toastTimeout(t, ms) {
  clearTimeout(toast.t);
  if (ms > 0) toast.t = setTimeout(() => { t.hidden = true; }, ms);
}
// A second press while the same write still runs would write twice.
const running = new Set();
export async function once(name, write) {
  if (running.has(name)) return toast('Still working…');
  running.add(name);
  try { await write(); } finally { running.delete(name); }
}
export function toast(html, ms = 2500, error = false) {
  if (S.pendingSend?.timer) return;
  const t = $('#toast');
  if (!html) { t.hidden = true; return; }
  const line = toastLine(String(html).replace(/ · (?=<button\b)/g, ''));
  const send = line.querySelector('#undoBtn');
  if (line.querySelector('[data-undo]')) ms = Math.max(ms, 5000);
  if (error) {
    const action = error.action;
    if (action?.run) {
      const button = document.createElement('button');
      button.className = 'btn quiet'; button.textContent = action.label;
      if (action.id) button.id = action.id;
      button.onclick = () => { t.hidden = true; action.run(); };
      line.append(button);
    }
    if (error.error) {
      line.insertAdjacentHTML('beforeend', '<button class="btn quiet" aria-controls="toastDetails" aria-expanded="false">Details</button>');
      const button = line.lastElementChild;
      const details = document.createElement('div');
      details.id = 'toastDetails'; details.hidden = true;
      details.textContent = String(error.error);
      button.onclick = () => {
        details.hidden = !details.hidden;
        button.setAttribute('aria-expanded', String(!details.hidden));
      };
      line.append(details);
    }
    line.insertAdjacentHTML('afterbegin', icon('toast-error'));
    line.insertAdjacentHTML('beforeend', `<button class="icon-btn" aria-label="Close" data-tip="Close">${icon('x')}</button>`);
    line.lastElementChild.onclick = () => { t.hidden = true; };
  }
  t.toggleAttribute('data-error', !!error);
  announceToast(line);
  t.replaceChildren(line);
  t.scrollTop = 0;
  if (send) {
    const bar = document.createElement('span');
    bar.className = 'toast-time'; bar.style.animationDuration = `${ms}ms`;
    t.append(bar);
  }
  t.hidden = false;
  toastTimeout(t, error ? 0 : ms);
}
export function toastError(error, next = 'Check your connection and try again.') {
  if (/Sign-in cancelled/.test(error)) return; // You stopped it, or started a new one.
  toast(`<span class="toast-reason">${esc(error)}</span>${esc(next)}`, 0, true);
}
// A suggestion may share an Undo but never replace it or a pending send.
export function toastOffer(html, ms = 8000) {
  const t = $('#toast');
  if (S.pendingSend) { setTimeout(() => toastOffer(html, ms), 5500); return; }
  if (!t.hidden && t.hasAttribute('data-error')) return;
  if (t.hidden || !t.querySelector('[data-undo]')) return toast(html, ms);
  t.querySelector('.toast-offer')?.remove();
  const line = toastLine(html, 'toast-offer');
  t.append(line);
  announceToast(line);
  toastTimeout(t, ms);
}
// A row list formats many dates. toLocaleDateString builds a new formatter each time.
// Format the local calendar day as UTC: a kept formatter does not see a time zone change.
const shortDay = new Intl.DateTimeFormat([], { month: 'short', day: 'numeric', timeZone: 'UTC' });
const numericDay = new Intl.DateTimeFormat([], { year: '2-digit', month: 'numeric', day: 'numeric', timeZone: 'UTC' });
export function fmtDate(ms) {
  const d = new Date(ms), now = new Date();
  if (Number.isNaN(+d)) return String(d);
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const day = Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  return (d.getFullYear() === now.getFullYear() ? shortDay : numericDay).format(day);
}
export const fullDate = ms => new Date(ms).toLocaleString([], { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
export function fmtWhen(ms) {
  const d = new Date(ms), now = new Date(), tm = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const days = Math.round((new Date(d).setHours(0, 0, 0, 0) - new Date(now).setHours(0, 0, 0, 0)) / 864e5);
  if (days === 0) return `today ${tm}`;
  if (days === 1) return `tomorrow ${tm}`;
  if (days > 1 && days < 7) return `${d.toLocaleDateString([], { weekday: 'short' })} ${tm}`;
  return `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${tm}`;
}
export const senderEmail = m => parseAddrs(m.from)[0]?.email || '';

export function applyPrefsLight() { const sw = renderSwatches; renderSwatches = () => {}; applyPrefs(); renderSwatches = sw; }

export function initPrefs() {
  sysDark.addEventListener('change', () => { applyPrefs(); if (S.shown) show(); });
  applyPrefs();
}
