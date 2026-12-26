// Conversation reader, message frames and links, pictures, replies and invites.
import { parseAddrs, replyTargets } from './addr.js';
import { sameMessages } from './phone.js';
import * as Cal from './calendar.js';
import { renderPerson } from './person.js';
import { CID_MAX, PicCache, THUMB_MAX, b64Bytes, cidKey, cidParts, hideCidSrc, thumbs } from './images.js';
import {
  $, P, S, accountColor, esc, fmtDate, fullDate, has, imgAllow, invoke, isNight, key, listen, phone,
  senderEmail, store, toast,
} from './state.js';
import { initToolbar, messageActions, renderToolbar } from './toolbar.js';
import { icon, returnFocus, trapSheet } from './widgets.js';
import { avatar, mailScope, renderList, rowsReady, select, whenRowsReady } from './list.js';
import { setMode } from './shell.js';
import { preview, previewable, saveAll, saveAtt } from './preview.js';
import { deleteDrafts, labelName, labelsOf, markRead, plainError, renderScheduled } from './actions.js';
import { CF, compose, focusBody, getSendAs, markDirty, openComposer, sendNow, setBody } from './composer.js';
import { mailWidthAtNormal } from './zoom.js';

// ---------- viewer ----------
export function setReading(on) {
  S.reading = on; document.body.classList.toggle('reading', on);
  if (phone()) {
    if (on) { show(); $('#thread').focus({ preventScroll: true }); }
    else {
      clearTimeout(S.readTimer); S.readTimer = 0; S.shown = null; S.mi = null; $('#thread').replaceChildren();
      const kept = S.kept; S.kept = '';
      if (kept) { S.rows = S.rows.filter(r => key(r) !== kept); S.sel = Math.max(0, Math.min(S.sel, S.rows.length - 1)); renderList(); }
      returnFocus();
    }
  } else if (on) {
    markRead(S.rows[S.sel]);
    if (document.activeElement === document.body) $('#thread').focus({ preventScroll: true });
  }
  renderToolbar(S.rows[S.sel]);
}
function threadSnap() {
  const box = $('#thread'), msgs = S.shown.messages;
  const states = new Map();
  for (const el of box.querySelectorAll('.msg')) {
    states.set(msgs[+el.dataset.i].id, {
      open: !el.classList.contains('collapsed'), details: el.classList.contains('details'),
      quotes: !!el.querySelector('.mv-qbtn[aria-expanded="true"]'),
      height: el.querySelector('iframe')?.style.height, revealed: el.hasAttribute('data-revealed'),
    });
  }
  return { scroll: box.scrollTop, focus: msgs[S.mi]?.id, states, expanded: !!box.querySelector('h1.expanded') };
}
// Warming and opening share a request. Invalidating a stamp detaches an
// older request so it can't repopulate the cache or redraw the reader.
const fetching = new Map();
export function invalidate(k) { S.cache.delete(k); fetching.delete(k); }
export function fetchThread(r) {
  const k = key(r), cached = S.cache.get(k);
  if (cached) { S.cache.delete(k); S.cache.set(k, cached); return cached; }
  if (fetching.has(k)) return fetching.get(k);
  const request = invoke('thread', { account: r.account, id: r.id }).then(t => {
    if (fetching.get(k) !== request) return;
    if (S.cache.size >= 60) S.cache.delete(S.cache.keys().next().value);
    S.cache.set(k, t);
    return t;
  }, e => { if (fetching.get(k) === request) throw e; }).finally(() => {
    if (fetching.get(k) === request) fetching.delete(k);
  });
  fetching.set(k, request);
  return request;
}
let warming = false;
export async function warmUnread() {
  if (warming || !phone() || S.reading || S.mode !== 'mail' || document.hidden || window.MAILVIEW_NET?.online === false) return;
  warming = true;
  const rows = S.rows;
  let n = 0;
  for (const r of rows) {
    if (S.rows !== rows || S.reading || n === 3) break;
    if (r.sid || !has(r, 'UNREAD')) continue;
    n++;
    if (!S.cache.has(key(r))) await fetchThread(r).catch(() => {});
  }
  warming = false;
}

// Mail on the screen for a moment counts as read. While Chats or Calendar covers it, wait.
export function readSoon(k) {
  if (!has(S.rows[S.sel] || {}, 'UNREAD')) return;
  S.readTimer = setTimeout(() => {
    S.readTimer = 0;
    if (S.mode !== 'mail') { S.readHeld = k; return; }
    if (S.picked.size) return;
    const r = S.rows[S.sel];
    if (r && S.shown && key(r) === k && key(S.shown) === k) { markRead(r); renderToolbar(r); }
  }, S.reading ? 0 : 1500);
}
let showing = 0;
export async function show(opts = {}) {
  const r = S.rows[S.sel], unreadYet = !!(S.readTimer || S.readHeld);
  clearTimeout(S.readTimer); S.readTimer = 0; S.readHeld = '';
  if (phone() && (!S.reading || S.mode !== 'mail')) return;
  const ticket = ++showing, box = $('#thread');
  const preserve = !!(S.shown && r && !r.sid && key(S.shown) === key(r));
  if (!preserve) {
    S.shown = null; S.mi = null; renderToolbar(r);
    if (!r) {
      box.innerHTML = `<div class="placeholder empty-state">${S.rows.length ? '<strong>Choose a conversation</strong><div><kbd class="kbd">j</kbd> Next conversation</div>' : ''}
        <div><kbd class="kbd">/</kbd> Search mail</div><div><kbd class="kbd">c</kbd> Compose</div></div>`;
      return;
    }
    if (r.sid) return renderScheduled(r);
  }
  const k = key(r);
  const current = () => ticket === showing && key(S.rows[S.sel] || {}) === k && (!phone() || S.reading && S.mode === 'mail');
  let loading, t;
  if (!preserve && !S.cache.has(k)) {
    box.replaceChildren();
    loading = setTimeout(() => {
      if (!current()) return;
      box.innerHTML = `<div class="thread-loading" role="status"><span class="vh">Loading conversation</span>
        <i class="skel"></i><i class="skel"></i><i class="skel"></i><i class="skel"></i><i class="skel"></i></div>`;
    }, 150);
  }
  try { t = await fetchThread(r); }
  catch (e) {
    if (!current()) return;
    if (preserve) { opts.onFail?.(); return; }
    plainError(e, 'load this conversation');
    box.innerHTML = `<div class="empty empty-state"><strong>Couldn’t load this conversation</strong><div><button class="btn">Try again</button></div></div>`;
    box.querySelector('button').onclick = () => show();
    return;
  } finally { clearTimeout(loading); }
  if (!t || !current()) return;
  if (opts.preserve && preserve && sameMessages(S.shown, t) && S.shown.messages.every((m, i) =>
    m.bcc === t.messages[i].bcc && m.replyTo === t.messages[i].replyTo && m.fromOk === t.messages[i].fromOk)) {
    S.shown = t; labelChips(t, S.rows[S.sel]); renderToolbar(S.rows[S.sel]);
    // Finish a wait that this refresh cut short. A mail you marked unread stays unread.
    if (unreadYet) readSoon(k);
    return;
  }
  const snap = preserve ? threadSnap() : null;
  const focused = snap?.focus ? t.messages.findIndex(m => m.id === snap.focus) : -1;
  S.mi = focused < 0 ? null : focused;
  S.shown = t; renderThread(t, S.rows[S.sel], snap);
  if (phone()) markRead(S.rows[S.sel]);
  renderToolbar(S.rows[S.sel]);
  if (phone()) return;
  if (!preserve || unreadYet || opts.preserve) readSoon(k);
  // Warm the next few so j stays instant.
  const next = S.rows.slice(S.sel + 1, S.sel + 4).concat(S.rows.slice(Math.max(0, S.sel - 1), S.sel))
    .filter(x => !x.sid && !S.cache.has(key(x))).map(x => [x.account, x.id]);
  if (next.length) invoke('prefetch_threads', { items: next });
}
const REMOTE = /<img[^>]+src\s*=\s*["']?\s*(https?:)?\/\/|\sbackground\s*=\s*["']?\s*https?:|url\(\s*["']?\s*https?:/i;
const unverified = 'Gmail couldn’t verify this sender.';
// fromOk: true, false, or null (Gmail gave no result). Copies cached before this check have no
// value at all: rules saved for a sender do not apply to them.
const imagesOk = (t, m) => S.imgOnce.has(key(t)) || (m.fromOk !== false && (P.images === 'load' || (m.fromOk !== undefined && imgAllow().includes(senderEmail(m)))));
const darkMail = t => isNight() && P.mailDark === 'auto' && !S.mailLight.has(key(t));
const isDraft = m => m.labelIds?.includes('DRAFT');
const addressName = a => a.raw.replace(/<.*>/, '').replace(/"/g, '').trim().split('@')[0] || a.email.split('@')[0];
const senderName = m => parseAddrs(m.from).map(addressName).join(', ') || 'Unknown sender';
function recipients(m, mine) {
  const names = value => parseAddrs(value).map(a => mine.has(a.email) ? 'me' : addressName(a)).join(', ');
  const to = names(m.to), cc = names(m.cc);
  return [to && `to ${to}`, cc && `cc ${cc}`].filter(Boolean).join(' · ') || 'Show recipients';
}
function imagePermission(m) {
  const sender = senderEmail(m);
  if (m.fromOk === false || !sender || P.images === 'load' || imgAllow().includes(sender) || !REMOTE.test(m.html || '')) return;
  return { label: `Always show images from ${sender}`, icon: 'image', run() {
    const allow = imgAllow();
    if (!allow.includes(sender)) store.set('imgAllow', [...allow, sender]);
    show();
  } };
}
function detailsHtml(m) {
  const rows = [['From', m.from], ['Reply to', m.replyTo], ['To', m.to], ['Cc', m.cc], ['Bcc', m.bcc], ['Date', fullDate(m.date)]];
  return `<dl class="msg-addresses">${rows.filter(([, v]) => v).map(([label, v]) => `<dt>${label}</dt><dd dir="auto">${esc(v)}</dd>`).join('')}</dl>`;
}
function messageHtml(m, i, last, mine, state) {
  const draft = isDraft(m), name = senderName(m);
  const open = state?.open ?? (i === last || m.labelIds?.includes('UNREAD') || draft);
  const details = !!state?.details;
  return `<article class="msg${open ? '' : ' collapsed'}${details ? ' details' : ''}" data-i="${i}"${state?.revealed ? ' data-revealed' : ''}>
    <div class="msg-head">
      ${avatar(name)}<span class="who" role="heading" aria-level="2"><bdi>${esc(name)}</bdi> <bdi class="sender-address">${esc(senderEmail(m))}</bdi></span><span class="snipline" dir="auto">${esc(m.snippet)}</span>
      <button class="msg-toggle" aria-expanded="${!!open}" data-tip="${open ? 'Collapse' : 'Expand'} message" aria-label="${open ? 'Collapse' : 'Expand'} message from ${esc(name)}"></button>
      <span class="meta" dir="auto">${esc(recipients(m, mine))}</span>
      <button class="icon-btn" data-details aria-expanded="${details}" aria-label="Message details" data-tip="Message details">${icon('chevron-down')}</button>
      <time class="when" datetime="${new Date(m.date).toISOString()}" data-tip="${esc(fullDate(m.date))}">${esc(fmtDate(m.date))}</time>
      ${draft ? '' : `<button class="icon-btn msg-acts" data-msg-menu aria-haspopup="menu" aria-expanded="false" aria-label="Message actions" data-tip="Message actions">${icon('more')}</button>`}
    </div>
    ${detailsHtml(m)}
    ${draft ? `<div class="msg-draft"><span>${icon('draft')}Draft</span><button class="btn quiet" data-draft-edit="${i}">Edit</button><button class="btn quiet" data-draft-del="${i}">Delete</button></div>` : ''}
    ${m.invite ? inviteHtml(m, i) : ''}
    <div class="msg-body"></div>${attachmentHtml(m, i)}
  </article>`;
}
function renderThread(t, r, snap) {
  const box = $('#thread'), msgs = t.messages, last = msgs.length - 1;
  const blocked = msgs.find(m => m.fromOk === false && REMOTE.test(m.html || '') && !imagesOk(t, m))
    || msgs.find(m => REMOTE.test(m.html || '') && !imagesOk(t, m));
  const permission = blocked && imagePermission(blocked);
  const mine = new Set([...S.accounts, ...(S.sendAs[t.account] || [])].map(a => a.email.toLowerCase()));
  const hasReply = msgs.some(m => !isDraft(m));
  const style = plainStyle(darkMail(t));
  // Leave the textarea attached on refresh, including its selection, undo stack and phone keyboard.
  if (!snap) box.innerHTML = '<div class="conversation"></div>';
  const conversation = box.querySelector('.conversation');
  conversation.innerHTML = `<header class="subject">
    <h1 dir="auto"${snap?.expanded ? ' class="expanded"' : ''}>${esc(r.subject || msgs[0]?.subject || '(no subject)')}</h1>
    <button class="btn quiet subject-toggle" hidden aria-expanded="${!!snap?.expanded}">${snap?.expanded ? 'Show less' : 'Show full subject'}</button>
    <div id="tLabels" class="t-labels"></div>
    ${S.accounts.length > 1 ? `<div class="t-meta"><span class="dot" style="background:${esc(accountColor(t.account))}"></span><bdi>${esc(t.account)}</bdi></div>` : ''}</header>
    ${blocked ? `<div class="imgbar"><span>${icon('image')}Images blocked${blocked.fromOk === false ? `. ${unverified}` : ''}</span>
      <button class="btn quiet" data-img="once" data-tip="Show images once" data-key="i">Show once</button>
      ${permission ? `<button class="btn quiet" data-img="always">${esc(permission.label)}</button>` : ''}</div>` : ''}
    ${msgs.map((m, i) => messageHtml(m, i, last, mine, snap?.states.get(m.id))).join('')}`;
  const heading = conversation.querySelector('h1'), bar = conversation.querySelector('.imgbar');
  headerObserver.disconnect();
  headerObserver.observe(heading);
  if (bar) {
    bar.querySelector('[data-img="once"]').onclick = () => { S.imgOnce.add(key(t)); show(); };
    if (permission) {
      bar.querySelector('[data-img="always"]').onclick = permission.run;
      headerObserver.observe(bar);
    }
  }
  document.fonts.ready.then(() => fitHeader(heading, bar));
  groupCollapsed(box);
  for (const el of box.querySelectorAll('.msg:not(.collapsed)')) {
    const m = msgs[+el.dataset.i];
    mountMessage(el, t, m, snap?.states.get(m.id), style);
  }
  for (const b of box.querySelectorAll('[data-thumb]')) {
    const [i, j] = b.dataset.thumb.split(':').map(Number), m = msgs[i], x = m.attachments[j];
    lazyPic(b.querySelector('img'), () => mailPic(t.account, m.id, x), () => {
      if (!b.isConnected) return;
      const row = b.closest('.msg').querySelector('.atts');
      row.insertAdjacentHTML('afterbegin', fileChip(x, i, j));
      b.remove();
    });
  }
  labelChips(t, r);
  if (P.person) renderPerson();
  if (!hasReply && !$('#qrBody')?.value) $('#qr')?.remove();
  if (hasReply && !$('#qr')) setupQuickReply(t);
  else if ($('#qr') && S.mi == null) updateQrWho();
  if (S.mi != null) focusMsg(S.mi, false);
  box.scrollTop = snap?.scroll || 0;
  msgs.forEach((m, i) => {
    if (!m.invite?.uid) return;
    const el = box.querySelector(`[data-inv="${i}"]`);
    // A calendar answer takes precedence over a locally recorded reply.
    const local = invoke('rsvp_state', { account: t.account, uid: m.invite.uid }).catch(() => null);
    const calendar = Cal.inviteContext(t.account, m.invite, i);
    Promise.all([local, calendar]).then(([saved, live]) => {
      if (el.isConnected && !el.dataset.answered) markRsvp(i, live || saved);
    });
  });
}
function fitHeader(heading, bar) {
  if (!heading.isConnected || !heading.clientWidth) return;
  // scrollHeight can include descenders outside the line box. Only a fourth
  // line warrants an expansion control, including after a font swap.
  heading.nextElementSibling.hidden = heading.scrollHeight < 3.5 * parseFloat(getComputedStyle(heading).lineHeight);
  const always = bar?.querySelector('[data-img="always"]');
  if (always) always.style.visibility = bar.scrollWidth > bar.clientWidth ? 'hidden' : '';
}
const headerObserver = new ResizeObserver(() => {
  const heading = $('#thread .subject h1');
  if (heading) fitHeader(heading, $('#thread .imgbar'));
});
function mountMessage(el, t, m, state, style) {
  if (el.querySelector('iframe')) return;
  const f = frame(m.html, { style: style ?? plainStyle(darkMail(t)), images: imagesOk(t, m), quoted: state?.quotes,
    from: m.from, sent: m.labelIds?.includes('SENT'), subject: m.subject, cid: cidResolver(t.account, m) });
  if (m.fromOk === false || m.fromOk === undefined) f.dataset.unverified = 'true';
  if (state?.height) f.style.height = state.height;
  el.querySelector('.msg-body').append(f);
}
function groupCollapsed(box) {
  box.querySelectorAll('[data-earlier]').forEach(b => b.remove());
  let run = [];
  const flush = () => {
    if (run.length > 4) {
      run[0].insertAdjacentHTML('beforebegin', `<button class="btn quiet earlier" data-earlier>${icon('more')}${run.length} earlier messages</button>`);
      for (const el of run) el.hidden = true;
    }
    run = [];
  };
  for (const el of box.querySelectorAll('.msg')) {
    el.hidden = false;
    if (el.classList.contains('collapsed') && !el.hasAttribute('data-revealed')) run.push(el);
    else flush();
  }
  flush();
}
function revealEarlier(button) {
  const first = button.nextElementSibling;
  for (let el = first; el?.hidden; el = el.nextElementSibling) { el.hidden = false; el.dataset.revealed = ''; }
  button.remove();
  return first;
}
function toggleMessage(el) {
  const m = S.shown.messages[+el.dataset.i], open = !el.classList.toggle('collapsed');
  const b = el.querySelector('.msg-toggle');
  b.dataset.tip = `${open ? 'Collapse' : 'Expand'} message`;
  b.setAttribute('aria-expanded', open); b.setAttribute('aria-label', `${b.dataset.tip} from ${senderName(m)}`);
  if (open) mountMessage(el, S.shown, m);
  else { el.dataset.revealed = ''; groupCollapsed($('#thread')); }
}
async function threadClick(e) {
  const t = S.shown, b = e.target.closest('button');
  if (!t || !b) return;
  if (b.matches('.subject-toggle')) {
    const expanded = b.previousElementSibling.classList.toggle('expanded');
    b.setAttribute('aria-expanded', expanded); b.textContent = expanded ? 'Show less' : 'Show full subject';
    return;
  }
  if (b.hasAttribute('data-earlier')) return revealEarlier(b).querySelector('.msg-toggle').focus({ preventScroll: true });
  const el = b.closest('.msg'); if (!el) return;
  const i = +el.dataset.i, m = t.messages[i];
  if (b.matches('.msg-toggle')) return toggleMessage(el);
  if (b.hasAttribute('data-details')) {
    b.setAttribute('aria-expanded', el.classList.toggle('details'));
  } else if (b.hasAttribute('data-msg-menu')) messageActions(b, i, imagePermission(m));
  else if (b.hasAttribute('data-draft-edit')) {
    try { await openComposer(await invoke('open_draft', { account: t.account, threadId: t.id })); }
    catch (err) { plainError(err, 'open the draft'); }
  } else if (b.hasAttribute('data-draft-del')) deleteDrafts([S.rows[S.sel]], m.id);
  else if (b.dataset.rsvp) rsvp(t, i, b.dataset.rsvp.split(':')[1]);
  else if (b.hasAttribute('data-save-all')) {
    b.disabled = true;
    try { await saveAll(t.account, m); } finally { b.disabled = false; }
  } else if (b.dataset.att || b.dataset.thumb || b.dataset.save) {
    const x = m.attachments[+(b.dataset.att || b.dataset.thumb || b.dataset.save).split(':')[1]];
    if (!b.dataset.save && !e.altKey && previewable(x)) preview(t, m, x);
    else saveAtt(t.account, m.id, x);
  }
}
// n / N: move between messages. r, a and f then answer the message that has focus.
function focusMsg(i, scroll = true) {
  const msgs = S.shown?.messages; if (!msgs?.length) return;
  S.mi = Math.max(0, Math.min(i, msgs.length - 1));
  $('#thread .msg.focus')?.classList.remove('focus');
  const el = $(`#thread .msg[data-i="${S.mi}"]`); if (!el) return;
  if (el.hidden) {
    let first = el;
    while (first.previousElementSibling?.hidden) first = first.previousElementSibling;
    revealEarlier(first.previousElementSibling);
  }
  el.classList.add('focus');
  if (el.classList.contains('collapsed')) toggleMessage(el);
  if (scroll) el.scrollIntoView({ block: 'nearest' });
  updateQrWho();
  if (scroll) renderToolbar(S.rows[S.sel]);
}
export function stepMsg(d) { const n = S.shown?.messages.length || 0; if (!n) return; focusMsg((S.mi ?? n - 1) + d); }
export const replyIdx = () => S.mi;
// Only in memory. A new arrival (or Back) must not redirect a half-written reply.
const begunReplies = new Map();
function focusedMessage(t) {
  if (S.mi != null && !isDraft(t.messages[S.mi])) return S.mi;
  return t.messages.findLastIndex(m => !isDraft(m));
}
function qrTarget() {
  const t = S.shown, begun = begunReplies.get(key(t));
  if (begun) return t.messages.findIndex(m => m.id === begun.to && !isDraft(m));
  return focusedMessage(t);
}
// A menu can outlive a refresh. Never store a message's array position in it.
export function replyTarget(mode = 'reply', index) {
  const t = S.shown;
  if (!t || !rowsReady() || key(S.rows[S.sel] || {}) !== key(t)) return null;
  const msg = t.messages[index ?? (mode === 'forward' ? focusedMessage(t) : qrTarget())];
  if (!msg || isDraft(msg)) return null;
  return { threadKey: key(t), messageId: msg.id };
}
export const conversationChanged = () => toast('This conversation changed. Open the menu again.');

function updateQrWho() {
  const t = S.shown, w = $('#qrWho'), mode = $('#qrMode'), body = $('#qrBody');
  if (!t || !w) return;
  const i = qrTarget();
  if (i < 0) {
    mode.value = ''; mode.hidden = false;
    w.textContent = 'That message is gone. Choose who to reply to again.';
    return;
  }
  const opts = S.sendAs[t.account] || [{ email: t.account }];
  const all = replyTargets(t.messages[i], opts, 'replyAll');
  const choice = !!all.cc.length;
  if (!mode.dataset.chosen || !choice) mode.value = choice ? 'replyAll' : 'reply';
  mode.hidden = !choice;
  const cc = mode.value === 'replyAll' ? all.cc : [];
  const names = l => l.map(addressName).join(', ');
  const first = [...all.to, ...cc].map(a => addressName(a).split(/\s+/)[0]);
  const label = first.length > 2 ? `${first[0]} and ${first.length - 1} others` : first.join(' and ');
  body.placeholder = document.activeElement === body ? 'Write a reply…' : label ? `Reply to ${label}…` : 'Quick reply…';
  w.textContent = `${choice ? 'to' : 'Reply to'} ${names(all.to) || 'no recipient'}${cc.length ? ` · cc ${names(cc)}` : ''}${i !== t.messages.findLastIndex(m => !isDraft(m)) ? ' (earlier message)' : ''}`;
}
function setupQuickReply(t) {
  $('#thread').insertAdjacentHTML('beforeend', `<div class="qr field" id="qr">
    <div class="qr-to"><select id="qrMode" aria-label="Reply or reply all">
      <option value="replyAll">Reply all</option><option value="reply">Reply</option></select><span id="qrWho" class="hint" aria-live="polite"></span></div>
    <textarea id="qrBody" rows="1" dir="auto" aria-label="Quick reply" aria-describedby="qrWho" data-tip="Quick reply" data-key="q" placeholder="Quick reply…" spellcheck="true"></textarea>
    <button class="icon-btn" id="qrAttach" type="button" data-tip="Attach files" aria-label="Attach files">${icon('clip')}</button>
    <div class="qr-act"><button class="btn quiet" id="qrFull" type="button">${icon('ext')}Open in composer</button>
      <button class="btn" id="qrSend" type="button" data-tip="Send" data-key="⌘↵" aria-keyshortcuts="Meta+Enter Control+Enter" disabled>Send <kbd class="kbd">⌘↵</kbd></button></div></div>`);
  const box = $('#qr'), body = $('#qrBody'), mode = $('#qrMode'), k = key(t), begun = begunReplies.get(k);
  const keep = () => {
    if (body.value.trim()) {
      const to = begunReplies.get(k)?.to ?? S.shown.messages[qrTarget()]?.id;
      begunReplies.set(k, { text: body.value, mode: mode.value, to });
      mode.dataset.chosen = '1';
    } else { begunReplies.delete(k); updateQrWho(); }
  };
  function grow() {
    const text = !!body.value.trim(), send = $('#qrSend');
    box.classList.toggle('filled', !!body.value);
    if (send.classList.contains('primary') !== text) {
      send.classList.toggle('primary', text);
      renderToolbar(S.rows[S.sel]);
    }
    body.style.height = '';
    if (body.value) body.style.height = `${body.scrollHeight}px`;
    if (document.activeElement === body) box.scrollIntoView({ block: 'nearest' });
  }
  if (begun) {
    body.value = begun.text; mode.value = begun.mode; mode.dataset.chosen = '1';
    const i = qrTarget();
    if (i >= 0 && i !== t.messages.findLastIndex(m => !isDraft(m))) S.mi = i;
    grow();
  }
  body.addEventListener('input', () => { keep(); grow(); });
  body.addEventListener('focus', () => { body.placeholder = 'Write a reply…'; grow(); });
  body.addEventListener('blur', updateQrWho);
  body.addEventListener('keydown', e => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); quickSend(); }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); $('#thread').focus({ preventScroll: true }); }
  });
  mode.addEventListener('change', () => {
    if (qrTarget() < 0) begunReplies.delete(k);
    mode.dataset.chosen = '1'; updateQrWho(); keep();
  });
  $('#qrSend').addEventListener('click', () => quickSend());
  // Safari doesn't focus a tapped button. Keep the empty field expanded until click.
  for (const button of [$('#qrFull'), $('#qrAttach')]) {
    button.addEventListener('pointerdown', e => e.preventDefault());
    button.addEventListener('click', () => promoteReply({ pickFiles: button.id === 'qrAttach' }));
  }
  updateQrWho();
  if (!S.sendAs[t.account]) getSendAs(t.account).then(() => {
    if (!box.isConnected) return;
    updateQrWho(); renderToolbar(S.rows[S.sel]);
    const mine = new Set([...S.accounts, ...S.sendAs[t.account]].map(a => a.email.toLowerCase()));
    for (const el of $('#thread').querySelectorAll('.msg')) {
      const meta = el.querySelector('.meta'), text = recipients(S.shown.messages[+el.dataset.i], mine);
      if (meta.textContent !== text) meta.textContent = text;
    }
  }, err => { if (box.isConnected) plainError(err, 'load reply addresses'); });
}
export const promoteReply = options => quickSend(true, options);
async function quickSend(full = false, { pickFiles = false, mode: requested } = {}) {
  const field = $('#qrBody'), text = field?.value || '';
  if (S.pendingSend || S.taking || !rowsReady() || !S.shown || !field || (!full && !text.trim()) || field.readOnly) return;
  const i = qrTarget(), mode = $('#qrMode'), k = key(S.shown);
  const replyMode = requested || mode.value;
  if (i < 0 || !replyMode) return toast('Choose Reply or Reply all first.');
  field.readOnly = true; mode.disabled = true;
  try {
    if (!await compose(replyMode, i, { pickFiles })) return;
    if (text.trim()) setBody(text);
    begunReplies.delete(k);
    field.value = '';
    if (field.isConnected) field.dispatchEvent(new Event('input'));
    if (full) { focusBody(); if (text.trim()) markDirty(); return true; }
    sendNow();
  } finally { field.readOnly = false; mode.disabled = false; }
}
// Mail with its own design (colored backgrounds, images) stays on white. Plain mail follows the theme.
const WHITE = /^\s*(#fff(fff)?|white|transparent|none|inherit|initial|unset|rgba?\(\s*255\s*,\s*255\s*,\s*255\b|rgba?\([^)]*,\s*0\s*\))\s*(!important)?\s*$/i;
function designed(d) {
  if (d.querySelectorAll('img').length > 2 || d.querySelector('[background]')) return true;
  const vals = [...d.querySelectorAll('[bgcolor]')].map(el => el.getAttribute('bgcolor'));
  const css = [...d.querySelectorAll('[style]')].map(el => el.getAttribute('style')).join(';') + ';' + [...d.querySelectorAll('style')].map(s => s.textContent).join(';');
  for (const m of css.matchAll(/background(?:-color|-image)?\s*:\s*([^;}]+)/gi)) vals.push(m[1]);
  return vals.some(v => /url\(|gradient/i.test(v) || !WHITE.test(v));
}
// A srcdoc has its own font set. Register only a loaded face: registering a
// pending FontFace with the default display mode can blank the entire body.
const mailFont = new FontFace('Source Sans 3', 'url("fonts/SourceSans3-VariableFont_wght.ttf")', { weight: '200 900', display: 'swap' });
function plainStyle(dark) {
  const css = getComputedStyle(document.documentElement);
  const theme = dark || !isNight();
  const ink = theme ? css.getPropertyValue('--fg') : 'CanvasText';
  const paper = theme ? css.getPropertyValue('--bg') : 'Canvas';
  const muted = theme ? css.getPropertyValue('--muted-fg') : 'GrayText';
  return `
    :root{color-scheme:only ${dark ? 'dark' : 'light'}}
    html,body{background:${paper}!important;color:${ink}!important}
    body{font:normal ${phone() ? 16 : 15}px/1.6 ${css.getPropertyValue('--sans')}!important}
    body *{font-family:inherit!important;color:inherit!important;background-color:transparent!important;overflow-wrap:anywhere}
    body p,body div,body span,body pre,body a,body td,body font{font-size:inherit!important;line-height:inherit!important}
    body>p:first-child{margin-top:0}body>p:last-child{margin-bottom:0}
    body blockquote,body .gmail_quote{color:${muted}!important;margin-inline:1em 0}
    pre{white-space:pre-wrap!important}a,a *{text-decoration:underline}
    table{max-width:100%!important}td,th{white-space:normal!important}`;
}
// WebKit won't run handlers inside a script-free frame, so quoted text is toggled from outside it.
const QUOTE_SEL = '.gmail_quote, blockquote[type="cite"], .yahoo_quoted, #divRplyFwdMsg, #appendonsend';
const FWD = /Forwarded message|Begin forwarded/i;
const isFwdSubject = s => /^\s*(fwd?|fw)\s*:/i.test(s || '');
// The text just before a node (Apple Mail puts "Begin forwarded message:" above the quote).
function textBefore(n, max = 200) {
  let t = '';
  for (let p = n; p && t.length < max; p = p.parentElement) for (let s = p.previousSibling; s && t.length < max; s = s.previousSibling) t = (s.textContent || '') + t;
  return t.slice(-max);
}
function foldQuotes(doc, subject) {
  if (isFwdSubject(subject)) return false;
  const all = [...doc.querySelectorAll(QUOTE_SEL)];
  const fwd = all.filter(q => FWD.test(q.textContent.slice(0, 200)) || FWD.test(textBefore(q)));
  // Only the outermost quote, and nothing inside a forward.
  const found = all.filter(q => !fwd.includes(q) && !all.some(o => o !== q && o.contains(q)) && !fwd.some(f => f.contains(q)));
  if (!found.length) return false;
  const hide = [];
  for (const q of found) {
    if (q.id === 'divRplyFwdMsg' || q.id === 'appendonsend') { let n = q; while (n) { hide.push(n); n = n.nextElementSibling; } }
    else hide.push(q);
  }
  hide.forEach(n => n.classList.add('mv-q'));
  // Nothing is left to read: show it all.
  if (!(doc.body.innerText || '').trim()) { hide.forEach(n => n.classList.remove('mv-q')); return false; }
  return true;
}
function frame(html, { style, images, quoted, from, sent, subject, cid }) {
  const f = document.createElement('iframe');
  f.dataset.from = from || '';
  if (sent) f.dataset.sent = 'true';
  f.inert = true;
  // Scripts in mail never run. Same-origin only lets us size the frame.
  // In the browser a link opens from the app's own page, after the question. The Mac app needs the popup request.
  f.setAttribute('sandbox', window.MAILVIEW_REMOTE ? 'allow-same-origin' : 'allow-same-origin allow-popups allow-popups-to-escape-sandbox');
  f.title = `Message from ${from || 'unknown sender'}`;
  // A sender may style a newsletter, but cannot set document policies,
  // refresh the page or start speculative connections with resource hints.
  const parsed = new DOMParser().parseFromString(html || '', 'text/html');
  const hints = parsed.querySelectorAll('link, meta[http-equiv], iframe, frame, object, embed, template[shadowrootmode]');
  if (hints.length) {
    hints.forEach(el => el.remove());
    html = parsed.documentElement.outerHTML;
  }
  const plain = !designed(parsed);
  if (plain) f.classList.add('plain');
  const csp = images ? '' : `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: cid: blob:; style-src 'unsafe-inline'; font-src data:">`;
  f.srcdoc = `<!doctype html><meta charset="utf-8">${csp}<meta http-equiv="x-dns-prefetch-control" content="off"><base target="_blank"><style>
    html{-webkit-text-size-adjust:100%;color-scheme:only light;background:Canvas;overflow-x:hidden}
    body{margin:0;font:14px/1.45 "Source Sans 3",Helvetica,Arial,sans-serif;color:CanvasText;overflow-wrap:anywhere}
    img{max-width:100%;height:auto}
    html::-webkit-scrollbar{width:0;height:12px}html::-webkit-scrollbar-thumb{border:3px solid transparent;border-radius:6px;background:GrayText content-box}
    .mv-q{display:none!important}.mv-qopen .mv-q{display:revert!important}
    ${plain ? style : ''}
  </style>${cid ? hideCidSrc(html) : html || ''}`;
  // Fit fixed-width newsletters after their images resolve. Measure the root's
  // actual box, not scrollHeight (which can't shrink below the old viewport).
  function size() {
    const d = f.contentDocument;
    // WebKit can finish loading while the editor hides the reader. Keep the
    // previous measurement until the frame has a real viewport again.
    if (!f.isConnected || !d?.body || !f.clientWidth) return;
    const root = d.documentElement, width = root.clientWidth;
    if (!width) return;
    if (!plain) {
      d.body.style.zoom = root.style.overflowX = '';
      const natural = root.scrollWidth;
      if (natural > width) {
        const fit = Math.max(width, Math.min(natural, mailWidthAtNormal(width, P.sidebarCollapsed))) / natural;
        d.body.style.zoom = String(fit);
        // Zoomed in: the mail keeps its larger size and scrolls sideways in its frame. The bar always
        // shows (below), else the mail looks cut off.
        if (natural * fit > width + 1) root.style.overflowX = 'auto';
      }
    }
    const height = Math.ceil(Math.max(root.getBoundingClientRect().height, d.body.getBoundingClientRect().bottom)) + f.clientHeight - root.clientHeight;
    if (height > 0) f.style.height = `${height + 2}px`;
  }
  let lastW = 0;
  new ResizeObserver(([e]) => {
    const w = Math.round(e.contentRect.width);
    if (w !== lastW) { lastW = w; if (w) size(); }
  }).observe(f);
  function ready(doc) {
    if (!f.isConnected || !doc.body) return;
    if (plain && !doc.body.dir && !doc.documentElement.dir) doc.body.dir = 'auto';
    // Without this a screen reader spells out the file name. A tracking pixel or a spacer is nothing to read.
    for (const img of doc.querySelectorAll('img:not([alt], [aria-label])')) {
      if (['width', 'height'].some(size => img.hasAttribute(size) && parseFloat(img.getAttribute(size)) <= 2)) img.alt = '';
      else img.setAttribute('aria-label', 'Image without a description');
    }
    mailFont.load().then(face => {
      if (f.contentDocument === doc) { doc.fonts.add(face); size(); }
    }, size);
    if (!f.nextElementSibling?.classList.contains('mv-qbtn') && foldQuotes(doc, subject)) {
      const b = document.createElement('button'); b.type = 'button'; b.className = 'btn quiet mv-qbtn';
      const toggle = open => {
        doc.body.classList.toggle('mv-qopen', open);
        b.innerHTML = `${icon('more')}${open ? 'Hide' : 'Show'} earlier text`;
        b.title = open ? 'Hide quoted text' : 'Show quoted text';
        b.setAttribute('aria-expanded', open);
      };
      toggle(!!quoted); f.after(b);
      b.onclick = () => { toggle(!doc.body.classList.contains('mv-qopen')); size(); };
    }
    if (cid) fillCids(f, cid, size);
    size();
  }
  // A srcdoc replaces the initial about:blank asynchronously. Gate interaction
  // until the new document has handlers; load can wait forever on a picture.
  function attach() {
    if (!f.isConnected) return;
    const d = f.contentDocument;
    if (!d || d.URL === 'about:blank') return requestAnimationFrame(attach);
    d.addEventListener('click', e => openMailLink(e, f), true);
    d.addEventListener('auxclick', e => { if (e.button === 1) openMailLink(e, f); }, true);
    d.addEventListener('mousedown', e => armLink(e, f), true);
    // WebKit does not send a click event for Cmd-click; mouse release always comes.
    d.addEventListener('mouseup', e => modLink(e, f), true);
    d.addEventListener('keydown', e => {
      // The focus is on a link in the mail. Its own keys stay there, the page gets the others.
      if (!e.isTrusted || ['Tab', 'Enter'].includes(e.key) || e.metaKey !== e.ctrlKey && e.key === 'a') return;
      if (e.target.isContentEditable || e.target.matches?.('input, textarea, select')) return;
      const { key, code, metaKey, ctrlKey, altKey, shiftKey, repeat } = e;
      if (!f.dispatchEvent(new KeyboardEvent('keydown', { key, code, metaKey, ctrlKey, altKey, shiftKey, repeat, bubbles: true, cancelable: true }))) e.preventDefault();
    }, true);
    // WebKit doesn't always pass the wheel on to the thread, especially
    // when the composer makes it short. Sideways scroll stays in the frame.
    d.addEventListener('wheel', e => {
      const sc = f.closest('.thread'); if (!sc || e.ctrlKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      e.preventDefault();
      const k = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? sc.clientHeight : 1;
      sc.scrollBy({ top: e.deltaY * k, left: 0, behavior: 'instant' });
    }, { passive: false });
    f.inert = false;
    if (d.readyState === 'loading') d.addEventListener('DOMContentLoaded', () => ready(d), { once: true });
    else ready(d);
  }
  requestAnimationFrame(attach);
  f.addEventListener('load', size);
  return f;
}
// ---------- pictures: thumbnails under a message, cid: pictures in the text ----------
// The bytes come from attachment_data (the attachment cache on the host Mac, else Gmail), on the
// phone too. They are kept here as blob: URLs for this session only, a few at a time.
const PICS = new PicCache({ drop: e => URL.revokeObjectURL(e.url) });
const picWait = new Map();
export function pic(k, fetchB64, type) {
  const hit = PICS.get(k); if (hit) return Promise.resolve(hit);
  if (picWait.has(k)) return picWait.get(k);
  const p = fetchB64().then(b64 => {
    const blob = new Blob([b64Bytes(b64)], { type: type || '' });
    return PICS.set(k, { blob, url: URL.createObjectURL(blob), size: blob.size });
  }).finally(() => picWait.delete(k));
  picWait.set(k, p);
  return p;
}
export const mailPic = (account, messageId, x) => pic(`${account}|${messageId}|${x.id}`, () => invoke('attachment_data', { account, messageId, id: x.id }), x.mimeType);
// Fetch a picture only when it scrolls into view (and not while its message is folded).
const picObs = new IntersectionObserver(es => es.forEach(e => { if (e.isIntersecting) { picObs.unobserve(e.target); e.target._load?.(); } }), { rootMargin: '300px' });
// Callers replace an unreadable picture (e.g. HEIC outside Safari) with a file action.
export function lazyPic(img, load, gone) {
  if (!img) return;
  img.addEventListener('error', gone);
  img._load = () => load().then(p => { img.src = p.url; }).catch(gone);
  picObs.observe(img);
}
function fileSize(bytes) {
  if (!Number.isFinite(+bytes)) return '';
  if (bytes < 1024) return `${+bytes} B`;
  return bytes < 1048576 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1048576).toFixed(1)} MB`;
}
function fileChip(x, i, j) {
  const file = esc(x.filename || 'Attachment'), view = previewable(x), id = `${i}:${j}`;
  const kind = /^image\//i.test(x.mimeType) ? 'image' : /pdf|text|document/i.test(x.mimeType) ? 'file-text' : 'file';
  return `<div class="file-chip">
    <button class="btn quiet file-name" data-att="${id}" aria-label="${view ? 'View' : 'Save'} ${file}" data-tip="${view ? 'View' : 'Save'} ${file}">
      ${icon(kind)}<span><bdi>${file}</bdi></span><small>${fileSize(x.size)}</small></button>
    ${view ? `<button class="icon-btn" data-save="${id}" aria-label="Save ${file}" data-tip="Save attachment">${icon('dl')}</button>` : ''}</div>`;
}
function attachmentHtml(m, i) {
  if (!m.attachments.length) return '';
  const pics = thumbs(m), indices = new Set(pics.map(p => p.j));
  const photos = pics.map(({ x, j }) => {
    const name = esc(x.filename || 'Photo');
    return `<button class="thumb" type="button" data-thumb="${i}:${j}" aria-label="View ${name}" data-tip="${name} ${fileSize(x.size)}"><img alt="${name}"></button>`;
  }).join('');
  return `${photos ? `<div class="thumbs">${photos}</div>` : ''}
    <div class="atts">${m.attachments.map((x, j) => indices.has(j) ? '' : fileChip(x, i, j)).join('')}${m.attachments.length > 1 ? `<button class="btn quiet" data-save-all>${icon('dl')}Save all</button>` : ''}</div>`;
}
// Content-ID -> blob: URL, for the pictures of one message. Only parts of that same message.
function cidResolver(account, m) {
  const parts = cidParts(m); if (!parts.size) return null;
  return k => {
    const x = parts.get(k);
    if (!x?.id || !/^image\//i.test(x.mimeType || '') || Number(x.size) > THUMB_MAX) return null;
    return mailPic(account, m.id, x).then(p => p.url);
  };
}
function fillCids(f, cid, size) {
  let d; try { d = f.contentDocument; } catch { return; }
  if (!d) return;
  for (const img of [...d.querySelectorAll('img[data-mv-cid], img[src^="cid:" i]')].slice(0, CID_MAX)) {
    const k = cidKey(img.getAttribute('data-mv-cid') ?? img.getAttribute('src'));
    img.removeAttribute('data-mv-cid');
    const p = cid(k); if (!p) continue;
    p.then(url => { img.addEventListener('load', size, { once: true }); img.src = url; }).catch(() => {});
  }
}
// ---------- links in mail ----------
// A link opens in the default browser. The first time a sender's link is opened,
// Mailview asks first and shows where the link really goes.
const LINK = { down: null };
const LINKS = ':is(a, area):is([href], [xlink\\:href], [*|href])';
const hrefOf = a => (a.getAttribute('href') ?? a.getAttribute('xlink:href') ?? '').trim();
function linkOf(e) {
  const a = e.target.closest?.(LINKS); if (!a) return null;
  const href = hrefOf(a);
  return !href || href.startsWith('#') ? null : { a, href };
}
function armLink(e, frame) { const l = linkOf(e); LINK.down = l ? { ...l, frame, at: Date.now() } : null; }
const sameUrl = (a, b) => { try { return new URL(a, 'https://invalid.invalid/').href.replace(/\/$/, '') === new URL(b, 'https://invalid.invalid/').href.replace(/\/$/, ''); } catch { return false; } };
// True when this link was opened in the last 3 s (by mouse release); then a click,
// a blocked navigation or a new-window request for it is not opened again.
const justOpened = href => LINK.opened && Date.now() - LINK.opened.at < 3000 && sameUrl(LINK.opened.href, href);
function openMailLink(e, frame) {
  const l = linkOf(e); if (!l) return;
  e.preventDefault(); e.stopPropagation();
  LINK.down = null;
  if (justOpened(l.href)) return;
  openLink(l.href, frame, l.a);
}
function modLink(e, frame) {
  const mod = e.button === 1 || (e.button === 0 && (e.metaKey || e.ctrlKey || e.shiftKey));
  if (!mod) return;
  const l = linkOf(e); if (!l) return;
  e.preventDefault(); e.stopPropagation();
  LINK.down = null; LINK.opened = { href: l.href, at: Date.now() };
  openLink(l.href, frame, l.a);
}
const mineAddr = em => S.accounts.some(a => a.email.toLowerCase() === em);
function openLink(href, frame, link) {
  let url; try { url = new URL(href, 'https://invalid.invalid/'); } catch { return toast('This link is not valid.'); }
  if (url.protocol === 'mailto:') return composeTo(url);
  if (url.hostname === 'invalid.invalid' || !/^https?:$/.test(url.protocol)) return toast(`Blocked link: ${esc(href.slice(0, 80))}`);
  if (!frame) return go(url.href);
  const from = frame.dataset.from, sender = parseAddrs(from)[0]?.email || '';
  const mine = mineAddr(sender);
  if (frame.dataset.unverified) return askLink(url, '', from, link, unverified);
  if (mine ? frame.dataset.sent : sender && store.get('linkSenders', []).includes(sender)) return go(url.href);
  // A From header alone is not proof that I sent this. Don't remember an
  // exception for an unverified message from my address.
  askLink(url, mine ? '' : sender, from, link);
}
const go = href => invoke('open_link', { url: href }).catch(err => plainError(err, 'open that link'));
// Text that looks like a web address but points somewhere else.
function looksMisleading(text, url) {
  const m = String(text || '').trim().match(/^(?:https?:\/\/)?((?:[a-z0-9-]+\.)+[a-z]{2,})(?:[\/:?#]|$)/i);
  if (!m) return false;
  const shown = m[1].toLowerCase().replace(/^www\./, ''), real = url.hostname.toLowerCase().replace(/^www\./, '');
  return !(real === shown || real.endsWith('.' + shown) || shown.endsWith('.' + real));
}
// A page is opened on the next tap, not after a network round trip (iOS blocks delayed popups).
// Reviewing this single URL never grants permission for the sender's other links.
export function askUnsubscribePage(url, message, notice) {
  const hint = [notice, message.fromOk === false && unverified, 'Finish unsubscribing on the site.'].filter(Boolean).join(' ');
  return new Promise(resolve => askLink(new URL(url), '', message.from, null, hint, resolve));
}
function askLink(url, sender, from, link, explanation, decide) {
  $('#linkAsk [data-la="no"]')?.click();
  const text = link?.textContent || link?.getAttribute('alt') || '', warn = looksMisleading(text, url);
  const hint = explanation || (sender ? `First link from ${from}. After Open, links from ${sender} open without this question.`
    : `From ${from || 'an unknown sender'}. This link opens in your browser.`);
  document.body.insertAdjacentHTML('beforeend', `<div id="linkAsk" class="modal-bg"><div class="dialog link-ask" role="alertdialog" aria-modal="true" aria-labelledby="laTitle" aria-describedby="laHost laUrl ${warn ? 'laWarn ' : ''}laHint">
    <h2 id="laTitle" class="la-h">${decide ? 'Open the unsubscribe page?' : 'Open this link?'}</h2>
    <div id="laHost" class="la-host">${esc(url.hostname)}</div>
    <div id="laUrl" class="la-url">${esc(url.href)}</div>
    ${warn ? `<div id="laWarn" class="la-warn">The text of this link shows <b>${esc(String(text).trim().slice(0, 80))}</b>, but it goes to <b>${esc(url.hostname)}</b>.</div>` : ''}
    <div id="laHint" class="hint">${esc(hint)}</div>
    <div class="dialog-acts la-acts"><button class="btn" data-la="no">Cancel</button><button class="btn" data-la="yes">Open</button></div></div></div>`);
  const box = $('#linkAsk'), release = trapSheet(box);
  const close = (approved = false) => {
    box.remove(); release();
    if (decide) return decide(approved);
    const frame = link.ownerDocument.defaultView?.frameElement;
    if (frame?.isConnected && link.isConnected) link.focus({ preventScroll: true });
    else $('#thread').focus({ preventScroll: true });
  };
  const yes = () => {
    if (decide) return close(true);
    const ok = store.get('linkSenders', []);
    if (sender && !ok.includes(sender)) store.set('linkSenders', [...ok, sender].slice(-2000));
    close(); go(url.href);
  };
  const cancel = box.querySelector('[data-la=no]'), open = box.querySelector('[data-la=yes]');
  box.addEventListener('keydown', e => {
    e.stopPropagation();
    if (e.key === 'Escape') { e.preventDefault(); close(); }
    else if (['ArrowLeft', 'ArrowRight'].includes(e.key)) {
      e.preventDefault(); (document.activeElement === cancel ? open : cancel).focus();
    }
  });
  box.addEventListener('click', e => { const b = e.target.closest('[data-la]'); if (b) b.dataset.la === 'yes' ? yes() : close(); else if (e.target === box) close(); });
  cancel.focus();
}

// The core blocked a navigation (Cmd-click, middle-click). Open it if the user just pressed that link.
// The core reports a link the web view wanted to open (right-click Open Link,
// target=_blank) or a navigation it blocked (Cmd-click, middle-click). Mailview
// opens it only when it is a real link in a mail on screen (or a link the user
// just pressed elsewhere), so content in a mail cannot open pages by itself.
function mailLinkFor(u) {
  for (const f of document.querySelectorAll('iframe[data-from]')) {
    let doc; try { doc = f.contentDocument; } catch { continue; }
    if (!doc) continue;
    for (const a of doc.querySelectorAll(LINKS)) {
      if (sameUrl(hrefOf(a), u)) return { frame: f, a };
    }
  }
  return null;
}
function coreLink(u) {
  if (justOpened(u)) return;
  const d = LINK.down;
  // Only a matching press in the app itself can establish non-mail origin.
  const match = d && Date.now() - d.at < 4000 && sameUrl(d.href, u) ? d : mailLinkFor(u);
  if (!match) return;
  LINK.down = null; LINK.opened = { href: u, at: Date.now() };
  openLink(u, match.frame, match.a);
}

// mailto: links open the Mailview composer, from the account that is showing.
export async function composeTo(url) {
  // Refused (a send is waiting): S.compose is still that other message.
  if (!await compose('new')) return;
  const q = url.searchParams;
  const patch = { to: decodeURIComponent(url.pathname || '') };
  if (q.get('cc')) patch.cc = q.get('cc');
  if (q.get('subject')) patch.subject = q.get('subject');
  CF.set(patch);
  if (q.get('body')) setBody(q.get('body'));
  focusBody();
}
export function toggleDarkMail() {
  if (!S.shown) return;
  if (!isNight()) return toast('Dark mail works in the Night theme (⌘,).');
  const k = key(S.shown); S.mailLight.has(k) ? S.mailLight.delete(k) : S.mailLight.add(k); show();
}

// ---------- calendar invites ----------
function icsWhen(w) {
  if (!w) return '';
  if (w.ms) return fullDate(w.ms);
  const r = w.raw || '', d = new Date(+r.slice(0, 4), +r.slice(4, 6) - 1, +r.slice(6, 8), +r.slice(9, 11) || 0, +r.slice(11, 13) || 0);
  return w.dateOnly ? `${d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })} (all day)`
    : `${fullDate(d.getTime())}${w.tz ? ` (${w.tz})` : ''}`;
}
function inviteHtml(m, i) {
  const v = m.invite, raw = v.start?.raw;
  const d = v.start?.ms ? new Date(v.start.ms) : raw ? new Date(+raw.slice(0, 4), +raw.slice(4, 6) - 1, +raw.slice(6, 8)) : null;
  const end = v.end?.ms && v.start?.ms && !v.start.dateOnly ? ` – ${new Date(v.end.ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : '';
  const address = v.organizer?.email || '', name = v.organizer?.name;
  const valid = /^[^\s,;<>@?]+@[^\s,;<>@?]+\.[^\s,;<>@?]+$/.test(address);
  return `<div class="invite" data-inv="${i}">
    <div class="inv-date" aria-hidden="true">${d ? `${esc(d.toLocaleDateString([], { month: 'short' }))}<strong>${d.getDate()}</strong>` : icon('cal')}</div>
    <div class="inv-main"><div class="inv-title" dir="auto">${esc(v.summary || 'Invitation')}</div>
      <div>${esc(icsWhen(v.start))}${esc(end)}</div>${v.location ? `<div dir="auto">${esc(v.location)}</div>` : ''}
      <div class="hint">Organizer: ${name ? `<bdi>${esc(name)}</bdi> ` : ''}<bdi dir="ltr">${esc(address)}</bdi></div></div>
    <div class="inv-ctx"></div>
    ${valid ? `<div class="seg inv-btns" role="group" aria-label="Will you attend?">${['Yes', 'Maybe', 'No'].map(a => `<button aria-pressed="false" data-rsvp="${i}:${a.toLowerCase()}">${a}</button>`).join('')}</div>`
      : '<div class="inv-btns hint">Can’t reply without one organizer email address.</div>'}</div>`;
}
function markRsvp(i, st) {
  document.querySelectorAll(`[data-inv="${i}"] [data-rsvp]`).forEach(b => b.setAttribute('aria-pressed', b.dataset.rsvp.endsWith(':' + st)));
}
async function rsvp(t, i, answer) {
  const m = t.messages[i], el = $(`[data-inv="${i}"]`);
  const buttons = el.querySelectorAll('[data-rsvp]');
  buttons.forEach(b => { b.disabled = true; });
  toast('Sending your answer…', 0);
  try {
    const r = await invoke('rsvp', { account: t.account, threadId: t.id, messageId: m.id, response: answer });
    if (el.isConnected) { el.dataset.answered = answer; markRsvp(i, answer); Cal.inviteContext(t.account, m.invite, i); }
    toast(r.via === 'calendar' ? `Answered ${answer} in Google Calendar. ${esc(m.invite.organizer?.email || 'The organizer')} gets the update.`
      : `Answered ${answer} by email to ${esc(m.invite.organizer?.email || 'the organizer')}.${r.why ? ` (${esc(r.why)})` : ''}`, 5000);
  } catch (e) { plainError(e, 'send your answer'); }
  finally { buttons.forEach(b => { b.disabled = false; }); }
}

export async function labelChips(t, r) {
  if (!S.labels[t.account]) { try { await labelsOf(t.account); } catch { return; } }
  const box = $('#tLabels'), current = S.rows[S.sel];
  if (!box || !current || key(current) !== key(r)) return;
  const ids = new Set(current.labels || []);
  const html = S.labels[t.account].filter(l => ids.has(l.id)).map(l => `<span class="chip lab">${esc(labelName(l))}</span>`).join('');
  if (html !== box.innerHTML) box.innerHTML = html;
}

let requestedThread;
export function openThread(p) {
  if (S.mode !== 'mail') setMode('mail');
  requestedThread = p;
  return whenRowsReady(() => openLoadedThread(p));
}
async function openLoadedThread(p) {
  const scope = mailScope();
  const current = () => p === requestedThread && S.mode === 'mail' && rowsReady() && mailScope() === scope;
  if (!current()) return; // You went to Calendar or Chats while the list was loading.
  const i = S.rows.findIndex(r => r.account === p.account && r.id === p.id);
  if (i >= 0) { select(i); setReading(true); return; }
  try {
    // Not in this list, so no reload has told us if it changed: read it again.
    invalidate(key(p));
    const t = await fetchThread(p); if (!t || !current()) return;
    const lastM = t.messages[t.messages.length - 1] || {};
    // A new array: this one can be the full inbox that the unread counts use.
    S.rows = [{ account: p.account, id: p.id, subject: t.messages[0]?.subject || '', labels: [...new Set(t.messages.flatMap(m => m.labelIds || []))],
      from: lastM.from || '', snippet: lastM.snippet || '', date: lastM.date || Date.now(), count: t.messages.length }, ...S.rows];
    S.sel = 0; renderList(); show(); setReading(true);
  } catch (e) {
    if (current()) plainError(e, 'open this conversation', () => openThread(p));
  }
}

export function initThread() {
  initToolbar();
  $('#thread').addEventListener('click', threadClick);
  // Native button activation takes priority over Enter (reply all) and Space (scroll).
  for (const el of [$('#viewer'), $('#phoneActions')]) el.addEventListener('keydown', e => {
    if (e.target.closest('#composer')) return;
    if (e.key === 'Tab' || (e.target.closest('button') && ['Enter', ' '].includes(e.key))) e.stopPropagation();
  });
  // Links outside mail (chats, panels): remember the press too, for Cmd-click.
  document.addEventListener('mousedown', e => armLink(e), true);
  document.addEventListener('mouseup', e => modLink(e), true);
  // Enter activates an app link without a preceding press. Never infer
  // such an activation from a web-view navigation or a mail document.
  document.addEventListener('click', e => {
    if (!e.isTrusted || e.detail !== 0 || e.defaultPrevented) return;
    const l = linkOf(e);
    if (!l || !/^https?:\/\//i.test(l.href)) return;
    e.preventDefault();
    LINK.opened = { href: l.href, at: Date.now() };
    openLink(l.href, null, l.a);
  });

  listen('link-new-window', ({ payload }) => coreLink(payload));
  listen('link-blocked', ({ payload }) => coreLink(payload));

  // A click inside a mail frame takes focus; give it back so keys keep working.
  window.addEventListener('blur', () => setTimeout(() => {
    const frame = document.activeElement;
    if (frame?.tagName === 'IFRAME' && !frame.closest('#preview') && !frame.contentDocument?.activeElement?.matches(`${LINKS}, input, textarea, select`)) {
      frame.blur(); window.focus();
    }
  }, 0));
}
