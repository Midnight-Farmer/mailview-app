// Composer fields, drafts, send queue, attachments, paste, grammar and address suggestions.
import { joinAddrs, parseAddrs, replyTargets } from './addr.js';
import { rangeFromOffsets } from './grammar-map.js';
import { splitHtml, splitText } from './draft-split.js';
import { $, P, S, accountColor, esc, fmtWhen, fullDate, invoke, key, phone, toast } from './state.js';
import { ask, closeMenu, menuOpen, openMenu, returnFocus, sheetOpen } from './widgets.js';
import { conversationChanged, promoteReply, replyIdx, replyTarget } from './thread.js';
import { refreshReplies } from './toolbar.js';
import { discardDraft, editScheduled, plainError, returnDraft } from './actions.js';

// Spelling and grammar state. Declared before applyPrefs() runs at start (it calls applyGrammar).
export const GRAM = { seq: 0, timer: 0, segs: [], lints: [], text: '', current: null, keys: false };

// ---------- compose ----------
export async function getSendAs(a) { return S.sendAs[a] ||= await invoke('send_as', { account: a }); }
// The body is rich text. Only simple formatting survives: the sanitizer keeps a short list of tags.
const KEEP = new Set(['B', 'STRONG', 'I', 'EM', 'U', 'S', 'DEL', 'A', 'UL', 'OL', 'LI', 'BLOCKQUOTE', 'BR', 'DIV', 'P', 'SPAN', 'H1', 'H2', 'H3', 'H4', 'CODE', 'PRE', 'HR']);
// Inline styles so mail apps show these the same way.
const STYLE = {
  BLOCKQUOTE: 'margin:0 0 0 0.8ex;border-left:2px solid #ccc;padding-left:1ex',
  CODE: 'font-family:Menlo,Consolas,monospace;font-size:90%;background:#f3f3f3;padding:1px 3px;border-radius:3px',
  PRE: 'font-family:Menlo,Consolas,monospace;font-size:90%;background:#f3f3f3;padding:8px 10px;border-radius:3px;white-space:pre-wrap',
  H1: 'font-size:1.4em;margin:12px 0 6px', H2: 'font-size:1.2em;margin:10px 0 6px', H3: 'font-size:1.05em;margin:8px 0 4px', H4: 'font-size:1em;margin:8px 0 4px',
};
function cleanHtml(html) {
  const doc = new DOMParser().parseFromString(`<div>${html}</div>`, 'text/html');
  const walk = el => {
    for (const n of [...el.childNodes]) {
      if (n.nodeType === 8) { n.remove(); continue; }
      if (n.nodeType !== 1) continue;
      walk(n);
      if (!KEEP.has(n.tagName)) { n.replaceWith(...n.childNodes); continue; }
      const href = n.tagName === 'A' ? n.getAttribute('href') || '' : '';
      [...n.attributes].forEach(a => n.removeAttribute(a.name));
      if (n.tagName === 'A') { if (/^(https?:|mailto:)/i.test(href.trim())) n.setAttribute('href', href.trim()); else n.replaceWith(...n.childNodes); }
      if (STYLE[n.tagName] && !(n.tagName === 'CODE' && n.parentNode?.tagName === 'PRE')) n.setAttribute('style', STYLE[n.tagName]);
    }
  };
  walk(doc.body.firstChild);
  return doc.body.firstChild.innerHTML;
}
const textToHtml = t => esc(t || '').replace(/\n/g, '<br>');
export function setBody(text, html) {
  if (typeof clearGrammarPaint === 'function') clearGrammarPaint();
  const body = $('#cBody');
  body.innerHTML = html ? cleanHtml(html) : textToHtml(text);
  body.classList.remove('empty-line');
}
const bodyText = () => $('#cBody').innerText.replace(/\u00a0/g, ' ');
export function focusBody() {
  const b = $('#cBody'); b.focus();
  const r = document.createRange(); r.setStart(b, 0); r.collapse(true);
  const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r); b.scrollTop = 0;
}
// Screen fields live in the composer shadow. app.js never reads those inputs itself.
export const CF = {
  ready: () => !!window.mailview?.composer,
  get: () => window.mailview.composer.get(),
  set: partial => window.mailview.composer.set(partial),
  setTitle: (t, reply) => window.mailview.composer.setTitle(t, reply),
  setSaved: t => window.mailview.composer.setSaved(t),
  setAtts: (list, total, nearLimit) => window.mailview.composer.setAtts(list, total, nearLimit),
  setSig: sig => window.mailview.composer.setSig(sig),
  setQuoteNote: t => window.mailview.composer.setQuoteNote(t),
  setFromOptions: opts => window.mailview.composer.setFromOptions(opts, S.accounts.length > 1),
  showLinkBox: () => window.mailview.composer.showLinkBox(),
  hideLinkBox: () => window.mailview.composer.hideLinkBox(),
  focus: field => window.mailview.composer.focus(field),
};
function recipientCount() {
  if (S.compose?.mode !== 'reply' && S.compose?.mode !== 'replyAll') return 0;
  const { to, cc, bcc } = CF.get();
  const unique = new Set();
  for (const { email } of parseAddrs(`${to},${cc},${bcc}`)) {
    if (/^[^\s@<>]+@[^\s@<>]+$/.test(email)) unique.add(email);
  }
  return unique.size;
}
// The dynamic import completes before React commits the fields. Wait for
// the composer's layout effect as well, including on a cold phone launch.
let screenLoad, screenTries = 0;
export function screens() {
  if (!screenLoad) Object.assign(window.mailview.composerHooks, { openMenu, closeMenu, recipientCount, onRetrySave: retrySave });
  // Some browsers remember a failed import for the life of the page: each new try needs a new address.
  return screenLoad ||= import('./react/mailview-ui.js' + (screenTries ? `?try=${screenTries}` : '')).then(() => {
    if (CF.ready()) return true;
    return new Promise(resolve => window.addEventListener('composer-ready', () => resolve(true), { once: true }));
  }, () => { screenLoad = null; screenTries++; return false; }); // A dropped connection: the next tap tries again.
}
export async function canCompose() {
  if (S.pendingSend || S.taking) return false;
  if (await screens()) return true;
  plainError('The message window did not load.', 'open the composer'); return false;
}
function fillComposer({ title, reply, opts, from, to, cc, bcc, subject, text, html, remind = '' }) {
  // The previous phone confirmation must not offer to discard a reopened draft.
  if ($('#discardSavedDraft')) $('#toast').hidden = true;
  CF.setTitle(title, reply);
  CF.setFromOptions(opts.map((o, i) => ({ value: String(i), name: o.name || '', email: o.email, color: accountColor(o.account) })));
  CF.set({ fromIdx: Math.max(0, opts.indexOf(from)), to, cc, bcc, subject, remind });
  setBody(text, html);
  const c = S.compose; c.uploads ||= [];
  renderAtts(); CF.hideLinkBox();
  CF.setQuoteNote(c.tail || (c.mode !== 'raw' && c.msg) ? 'Earlier message will be included' : c.mode === 'raw' ? 'Draft text is sent as you see it.' : '');
  updateSig();
  CF.setSaved(c.draftId ? 'Saved' : '');
  showAgent(c);
  c.ready = true; c.dirty = false;
  c.spellIgnore = new Set();
  // Never back into a text field: the next key (z for Undo) would be typed there.
  c.back = document.activeElement.matches('button') ? document.activeElement : null;
  $('#composer').hidden = false;
  scheduleGrammar(30);
}
let heldPicker;
// idx: reply to that message of the thread. Without it, reply to the newest message that is not a draft.
export async function compose(mode, idx, { pickFiles = false, messageId, threadKey } = {}) {
  if (S.pendingSend || S.taking) return false;
  const implicit = idx == null;
  if (implicit && mode === 'forward' && messageId == null) {
    const target = replyTarget('forward');
    if (!target) return;
    ({ messageId, threadKey } = target);
  }
  if (messageId != null) {
    if (!S.shown || key(S.shown) !== threadKey || key(S.rows[S.sel] || {}) !== threadKey) return conversationChanged();
    idx = S.shown.messages.findIndex(m => m.id === messageId && !m.labelIds?.includes('DRAFT'));
    if (idx < 0) return conversationChanged();
  }
  // A message menu can deliberately address somebody else. Never move the
  // writer's text to that message, even within the same conversation.
  if (implicit && ['reply', 'replyAll', 'auto'].includes(mode) && $('#qrBody')?.value.trim() &&
      (messageId == null || replyTarget()?.messageId === messageId)) return promoteReply({ mode, pickFiles });
  if (pickFiles) {
    // iOS only allows the picker during the tap. The reply may still be loading when it returns.
    const opening = compose(mode, idx).then(ok => ok ? S.compose : null);
    // Not in the page, so held here: else it can be cleaned up before the files come back.
    const picker = heldPicker = $('#cFile').cloneNode();
    picker.onchange = async () => {
      const target = await opening;
      if (target && S.compose === target) addFiles([...picker.files]);
    };
    picker.click();
    return !!await opening;
  }
  if (!S.accounts.length) return toast('Add an account first.');
  // Pick the message before any wait: you can open another one while the composer loads.
  let account, msg = null, thread = null;
  if (mode === 'new') account = S.filter !== 'all' ? S.filter : (S.shown?.account || S.accounts[0].email);
  else {
    if (!S.shown) return;
    thread = S.shown; account = thread.account;
    const real = thread.messages.filter(m => !(m.labelIds || []).includes('DRAFT'));
    if (idx == null && replyIdx() != null && !(thread.messages[replyIdx()].labelIds || []).includes('DRAFT')) idx = replyIdx();
    msg = (idx != null && thread.messages[idx]) || real[real.length - 1] || thread.messages[thread.messages.length - 1];
  }
  if (!await canCompose()) return;
  const opts = [];
  for (const a of (mode === 'new' ? S.accounts.map(x => x.email) : [account])) {
    try { opts.push(...await getSendAs(a)); } catch (e) { if (a === account) return plainError(e, 'load sending addresses'); }
  }
  let from, to = [], cc = [];
  if (msg) {
    if (mode === 'auto') {
      const all = replyTargets(msg, opts, 'replyAll');
      mode = all.to.length + all.cc.length > 1 ? 'replyAll' : 'reply';
    }
    ({ from, to, cc } = replyTargets(msg, opts, mode));
  } else from = opts.find(o => o.account === account && o.isDefault) || opts.find(o => o.account === account) || opts[0];
  if (!from) return plainError('', 'load sending addresses');
  if (!$('#composer').hidden && (phone() || !await closeComposer())) return;
  if (S.compose || S.pendingSend || S.taking || (phone() && thread && (!S.shown || key(S.shown) !== key(thread)))) return;
  S.compose = { mode, account, thread, msg, opts, atts: mode === 'forward' ? msg.attachments.map(a => ({ ...a, messageId: msg.id })) : [], inline: quotedImages(msg), uploads: [] };
  const subj = msg ? (thread.messages[0].subject || msg.subject || '') : '';
  const pre = mode === 'forward' ? 'Fwd:' : 'Re:';
  fillComposer({
    title: { new: 'New message', forward: 'Forward', reply: 'Reply', replyAll: 'Reply all' }[mode], opts, from,
    reply: mode === 'reply' || mode === 'replyAll' ? { to, cc } : undefined,
    to: joinAddrs(to), cc: joinAddrs(cc), bcc: '', text: '',
    subject: msg ? (subj.toLowerCase().startsWith(pre.toLowerCase()) ? subj : `${pre} ${subj}`) : '',
  });
  to.length ? focusBody() : CF.focus('to');
  return true;
}
// Takes the quote out of p (text and html stay as the writer's own part) and returns it.
function splitTail(p) {
  if (p.tail) return p.tail;
  const html = p.html || p.draftHtml;
  const h = splitHtml(html, x => new DOMParser().parseFromString(x, 'text/html'));
  if (h) { p.html = h.html; p.sign = h.sign; p.text = ''; return h.tail; }
  const t = html ? null : splitText(p.text);
  if (t) { p.text = t.text; return t.tail; }
  return '';
}
// Open a saved message in the composer: a Gmail draft (from Claude or Gmail) or a scheduled message being edited.
export async function openComposer(p, reservedOpts, blocked) {
  if (!reservedOpts && !await canCompose()) return;
  let mode = ['new', 'reply', 'replyAll', 'forward'].includes(p.mode) ? p.mode : 'raw';
  let thread = null, msg = null;
  if (p.threadId && mode !== 'new') {
    try {
      thread = S.cache.get(`${p.account}|${p.threadId}`) || await invoke('thread', { account: p.account, id: p.threadId });
      const real = thread.messages.filter(m => !(m.labelIds || []).includes('DRAFT'));
      msg = p.quoteId ? real.find(m => m.id === p.quoteId) : real.at(-1);
    } catch { thread = null; }
    if (!msg && mode !== 'raw') mode = 'raw';
  }
  if (p.quoteId && !msg) {
    mode = 'raw';
    p.html = p.fullHtml;
  }
  let opts; try { opts = reservedOpts || await getSendAs(p.account); } catch (e) { return plainError(e, 'load sending addresses'); }
  if (blocked?.()) return;
  if (!$('#composer').hidden && (phone() || !await closeComposer())) return;
  if (S.compose || S.pendingSend || (!reservedOpts && S.taking) || blocked?.()) return;
  const want = (parseAddrs(p.from)[0]?.email || '').toLowerCase();
  const from = opts.find(o => o.email.toLowerCase() === want) || opts.find(o => o.isDefault) || opts[0];
  const uploads = (Array.isArray(p.uploads) ? p.uploads : []).map(u => ({ ...u, size: u.size || (u.data ? Math.floor(u.data.length * 3 / 4) : 0) }));
  // A draft from elsewhere holds its quote in the body: edit only the text, keep the quote below the signature.
  const tail = mode === 'raw' && !p.quoteId ? splitTail(p) : '';
  // Saved inline images go back with the quote; in a raw draft without a quote they are plain files.
  const saved = Array.isArray(p.atts) ? p.atts : [];
  const inTail = a => !!(tail && a.contentId && tail.includes(`cid:${String(a.contentId).replace(/^<|>$/g, '')}`));
  const atts = mode === 'raw' ? saved.filter(a => !inTail(a)).map(({ contentId, ...a }) => a) : saved.filter(a => !a.contentId);
  const inline = mode === 'raw' ? saved.filter(inTail) : saved.some(a => a.contentId) ? saved.filter(a => a.contentId) : quotedImages(msg);
  S.compose = { mode, account: p.account, thread, msg, opts, atts, inline, uploads, tail, draftId: p.draftId || null, draftMessageId: p.draftMessageId, threadId: p.threadId || null,
    agent: p.agent, review: !!(p.agent || blocked),
    sendId: p.sendId, prior: p.prior, replaces: Array.isArray(p.replaces) ? p.replaces : undefined };
  // A draft from elsewhere with no signature: add the right one (reply or new mail), unless its text has it.
  if (mode === 'raw' && p.draftId && !p.quoteId) {
    const kind = p.isReply ? 'reply' : 'new', sig = sigText(kind === 'new' ? from?.signature : from?.replySignature);
    // The signature this address has now: Mailview adds it itself, with its pictures.
    // Only an exact copy: a changed signature, or a line typed after it, is the writer's text.
    const bare = t => t.replace(/\s+/g, '').replace(/^--/, '');
    if (sig && p.sign && bare(sigText(p.sign)) === bare(sig)) p.sign = '';
    const body = `${sigText(p.html || '')} ${String(p.text || '').replace(/\s+/g, ' ')}`;
    S.compose.rawSig = sig && !p.sign && !body.includes(sig.slice(0, 40)) ? kind : null;
  }
  if (p.sign) p.html += `<br>${p.sign}`;
  fillComposer({ title: p.title || (p.draftId ? 'Draft' : 'Message'), opts, from, to: p.to || '', cc: p.cc || '', bcc: p.bcc || '', subject: p.subject || '', text: p.text || '', html: p.html, remind: p.remind || '' });
  if (!S.compose.review) focusBody();
  return true;
}
function showAgent(c) {
  const a = c.agent;
  if (!a) return window.mailview.composer.setAgent(null);
  const { to, cc, bcc } = CF.get();
  const recipients = new Set(parseAddrs(`${to},${cc},${bcc}`).map(r => r.email));
  window.mailview.composer.setAgent({
    name: a.name, when: fullDate(a.at), reason: a.reason, bcc,
    reply: a.reply && `${a.reply.from} · ${fullDate(a.reply.date)}`,
    unknown: a.unknown.filter(address => recipients.has(address)),
    outside: a.outside.filter(address => recipients.has(address)),
    files: a.files,
  });
}
export async function openDraftRow() {
  const r = S.rows[S.sel]; if (!r) return;
  try { const p = await invoke('open_draft', { account: r.account, threadId: r.id }); await openComposer(p); }
  catch (e) { plainError(e, 'open this draft'); }
}
const fromOpt = () => S.compose.opts[+CF.get().fromIdx];
// A draft made elsewhere (agent, gog, Gmail) is sent as written, plus the signature if it has none.
const sigFor = () => {
  const c = S.compose, o = fromOpt();
  if (c.mode === 'raw') return c.rawSig === 'new' ? o.signature : c.rawSig === 'reply' ? o.replySignature : '';
  return c.mode === 'new' ? o.signature : o.replySignature;
};
const sigText = html => (new DOMParser().parseFromString(html || '', 'text/html').body.textContent || '').replace(/\s+/g, ' ').trim();
// The preview is always visible. Keep formatting but never load signature images or
// inject a stylesheet, live links or active content into the writing surface.
function sigHtmlSafe(html) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  doc.body.querySelectorAll('*').forEach(el => {
    if (el.namespaceURI !== 'http://www.w3.org/1999/xhtml' || /^(SCRIPT|STYLE|OBJECT|IFRAME|TEMPLATE)$/.test(el.tagName)) {
      el.remove(); return;
    }
    if (el.tagName === 'IMG') { el.replaceWith(el.alt); return; }
    if (!KEEP.has(el.tagName) && !/^(TABLE|TBODY|TR|TD|TH|FONT|SMALL|SUB|SUP)$/.test(el.tagName)) {
      el.replaceWith(...el.childNodes); return;
    }
    const { fontWeight, fontStyle, fontSize, textDecorationLine } = el.style;
    for (const attr of [...el.attributes]) el.removeAttribute(attr.name);
    Object.assign(el.style, { fontWeight, fontStyle, fontSize, textDecorationLine });
  });
  return doc.body.innerHTML;
}
export function updateSig() {
  if (!S.compose || !CF.ready()) return;
  const html = sigFor();
  CF.setSig(html ? sigHtmlSafe(html) : '');
  const c = S.compose;
  if (c.ready && c.draftId && c.account !== fromOpt().account) toast(`The previous draft stays in ${esc(c.account)}.`, 5000);
}
function buildHtml() {
  const c = S.compose, m = c.msg;
  const editor = $('#cBody');
  const direction = getComputedStyle(editor).direction === 'rtl' ? 'rtl' : 'ltr';
  const body = `<div dir="${direction}">${cleanHtml(editor.innerHTML)}</div>`;
  const sig = sigFor() ? `<br><div dir="ltr" class="gmail_signature">${sigFor()}</div>` : '';
  if (c.mode === 'raw') return body + sig + (c.tail ? `<br>${c.tail}` : '');
  if (!m) return body + sig;
  if (c.mode === 'forward') return `${body}${sig}<br><div class="gmail_quote"><div dir="ltr" class="gmail_attr">---------- Forwarded message ---------<br>From: ${esc(m.from)}<br>Date: ${esc(fullDate(m.date))}<br>Subject: ${esc(m.subject)}<br>To: ${esc(m.to)}<br>${m.cc ? `Cc: ${esc(m.cc)}<br>` : ''}</div><br><br>${m.html}</div>`;
  return `${body}${sig}<br><div class="gmail_quote"><div dir="ltr" class="gmail_attr">On ${esc(fullDate(m.date))}, ${esc(m.from)} wrote:<br></div><blockquote class="gmail_quote" style="margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex">${m.html}</blockquote></div>`;
}
// Keep autosave IDs separate when a writer switches From, even mid-save.
// Switching back updates that mailbox's existing draft rather than making a copy.
export function savedDraft(c, account) {
  return account === c.account ? c : c.otherDrafts?.get(account);
}
function forgetDraft(c, account) {
  const saved = savedDraft(c, account);
  if (!saved) return;
  saved.draftId = saved.draftMessageId = null;
  if (!saved.thread) saved.threadId = null;
}
function startNewCopy(c, account) {
  forgetDraft(c, account);
  c.goneDrafts?.delete(account);
  c.sendId = crypto.randomUUID();
  c.prior = c.replaces = undefined;
}
export function buildReq(draft = false) {
  const c = S.compose; if (!c) return null;
  const o = fromOpt(), m = c.msg, f = CF.get();
  const days = +f.remind;
  const saved = savedDraft(c, o.account);
  const threadId = saved?.thread?.id || saved?.threadId || null;
  const req = {
    account: o.account, from: o.email, to: f.to, cc: f.cc, bcc: f.bcc,
    subject: f.subject, html: buildHtml(),
    threadId,
    inReplyTo: m && c.mode !== 'forward' ? (m.messageId || '') : '',
    references: m ? `${m.references || ''} ${m.messageId || ''}`.trim() : '',
    forwardAttachments: fileRefs(c, m),
    uploads: (c.uploads || []).map(u => ({ filename: u.filename, mimeType: u.mimeType || '', data: u.data ?? null, path: u.path || null })),
    remindAt: days ? Date.now() + days * 864e5 : null,
    draftId: saved?.draftId || null, draftMessageId: saved?.draftMessageId || undefined,
    meta: { text: bodyText(), html: cleanHtml($('#cBody').innerHTML), mode: c.mode, account: o.account, threadId, remind: f.remind,
      agent: c.agent, quoteId: c.mode !== 'raw' ? m?.id : undefined, tail: c.tail || undefined },
  };
  if (!draft && !(req.to + req.cc + req.bcc).trim()) { toast('Add a recipient.'); return null; }
  // A save carries the ID too: Send can overtake it, and the queue then still finds the draft.
  // Only this page and the queue keep it; a draft opened again gets a new one.
  c.sendId ||= crypto.randomUUID();
  Object.assign(draft ? req.meta : req, { sendId: c.sendId, prior: c.prior, replaces: c.replaces });
  return req;
}
// Drafts save themselves: about 2 s after the last change, and when you close the composer.
const hasContent = () => {
  const f = CF.get();
  return !!(bodyText().trim() || f.subject.trim() || f.to.trim() || f.cc.trim() || f.bcc.trim() || S.compose.uploads.length);
};
export function markDirty() {
  const c = S.compose; if (!c || !c.ready) return;
  if (c.agent) showAgent(c);
  saveSoon(c);
}
function saveSoon(c) {
  c.dirty = true; CF.setSaved('');
  clearTimeout(c.saveT); c.saveT = setTimeout(() => saveDraft(c), 2000);
}
// Inline images of the quoted message: they go with the quote (Gmail does the same).
function quotedImages(msg) {
  if (!msg) return [];
  return (msg.inline || []).filter(a => a.contentId && String(msg.html || '').includes(`cid:${a.contentId}`)).map(a => ({ ...a, messageId: msg.id }));
}
// Kept files (forwarded, or already in the draft) and quoted inline images, as refs for save and send.
export function fileRefs(c, m = c.msg) {
  const ref = a => ({ messageId: a.messageId || m?.id, id: a.id, filename: a.filename, mimeType: a.mimeType, ...(a.contentId ? { contentId: a.contentId } : {}) });
  return [...(c.atts || []).map(a => ref({ ...a, contentId: undefined })), ...(c.mode === 'raw' && !c.tail ? [] : (c.inline || []).map(ref))];
}
async function retrySave(c = S.compose) {
  if (!c || c.scheduling || S.pendingSend) return;
  const account = fromOpt().account;
  if (c.goneDrafts?.has(account)) {
    if (!await ask({ title: 'Save your edits as a new draft?', text: draftGone, yes: 'Save as new draft' })) return;
    if (S.compose !== c || c.scheduling || S.pendingSend || fromOpt().account !== account) return;
    startNewCopy(c, account);
  }
  await saveDraft(c);
}
/** ⌘S. The draft also saves by itself. */
export function saveNow() {
  if (S.compose?.ready) saveDraft();
}
function saveDraft(c = S.compose) {
  if (!c || S.compose !== c || S.pendingSend || c.scheduling) return;
  clearTimeout(c.saveT);
  if (c.saving) { c.again = c.dirty; return c.saving; }
  const account = fromOpt().account;
  if (!c.dirty || c.goneDrafts?.has(account) || (!savedDraft(c, account)?.draftId && !hasContent())) return;
  const req = buildReq(true);
  c.dirty = false;
  CF.setSaved('Saving…');
  c.saving = invoke('save_draft', { req }).then(r => {
    if (c.account !== req.account && c.draftId) {
      c.otherDrafts ||= new Map();
      c.otherDrafts.set(c.account, { draftId: c.draftId, draftMessageId: c.draftMessageId, threadId: c.threadId });
      c.otherDrafts.delete(req.account);
    }
    c.account = req.account; c.draftId = r.draftId; c.draftMessageId = r.draftMessageId;
    if (r.copied) { c.copied = true; if (S.compose === c && !c.closing && !S.pendingSend) toast(draftSaved(c), 8000); }
    if (!c.thread) c.threadId = r.threadId;
    // Each save makes a new draft message: point the kept files at it. The list can have changed meanwhile.
    const move = a => {
      const i = req.forwardAttachments.findIndex(f => f.id === a.id && f.messageId === (a.messageId || c.msg?.id));
      return { ...a, ...r.atts?.[i] };
    };
    c.atts = (c.atts || []).map(move); c.inline = (c.inline || []).map(move);
    if (S.compose === c && !c.dirty) CF.setSaved(`Saved ${new Date().toTimeString().slice(0, 5)}`);
  }).catch(e => {
    c.dirty = true;
    if ((e?.message || String(e)) === draftGone) {
      forgetDraft(c, req.account);
      (c.goneDrafts ||= new Set()).add(req.account);
      if (S.compose === c && !c.closing && fromOpt().account === req.account) toast(draftGone, 0, true);
    }
    if (S.compose === c) CF.setSaved('Not saved');
  }).finally(() => {
    c.saving = null;
    if (c.again) { c.again = false; saveDraft(c); }
  });
  return c.saving;
}
const draftSaved = c => c.copied ? 'This draft was changed elsewhere. Your text is saved as a new draft.' : 'Draft saved';
function announceDraft(c) {
  const { account, draftId } = c;
  if (!phone()) return toast(draftSaved(c), c.copied ? 8000 : 1500);
  toast(draftSaved(c) + ' <button type="button" id="discardSavedDraft">Discard</button>', 5000);
  $('#discardSavedDraft').onclick = async () => {
    if (S.compose?.draftId === draftId && S.compose.account === account) return;
    if (await ask({ title: 'Discard this draft?', yes: 'Discard', danger: true })) await discardDraft(account, draftId);
  };
}

// Wait for the save, but not without end: false after 20 s, and then the user decides.
export async function saveEnded(c) {
  const end = performance.now() + 20000;
  let told;
  while (c.saving) {
    told ||= setTimeout(() => { if (S.compose === c && c.saving) CF.setSaved('Still saving…'); }, 1000);
    const left = end - performance.now();
    if (left <= 0) break;
    let timer;
    await Promise.race([c.saving, new Promise(resolve => { timer = setTimeout(resolve, left); })]);
    clearTimeout(timer);
  }
  clearTimeout(told);
  return !c.saving;
}
const slowSave = 'Gmail has not confirmed the last save.';
// Closed during a save: keep the text until Gmail has it, else open it again.
async function leaveSaving(c) {
  const req = buildReq(true), edited = c.dirty;
  c.again = false;
  closeComposer(true);
  await c.saving;
  if (!c.dirty && !edited) return toast(draftSaved(c), c.copied ? 8000 : 1500);
  Object.assign(req, { draftId: null, draftMessageId: undefined, forwardAttachments: fileRefs(c) });
  useDraft(c, req);
  if (!c.goneDrafts?.has(req.account)) {
    try {
      c.copied ||= (await invoke('save_draft', { req })).copied;
      return toast(draftSaved(c), c.copied ? 8000 : 1500);
    } catch { /* Open it again. */ }
  }
  returnDraft(req);
}

function leaveComposer(c) {
  const inside = $('#composer').contains(document.activeElement);
  $('#composer').shadowRoot?.activeElement?.blur?.();
  if (inside) document.activeElement.blur();
  returnFocus(c?.back);
}

// Esc: save and close. force: close without saving (after send or schedule).
export async function closeComposer(force = false) {
  const c = S.compose;
  if (c && !force) {
    if (c.closing) { toast('Still saving…'); return false; }
    if (c.scheduling || S.pendingSend) return false;
    if (c.readingFiles) { toast('Wait for the files to finish loading.'); return false; }
    clearTimeout(c.saveT);
    const account = fromOpt().account;
    const save = c.saving || (c.dirty && (savedDraft(c, account)?.draftId || hasContent()));
    if (save) {
      // Keep the only editable copy until the last write succeeds. A new edit
      // during the write must also keep the composer open.
      c.closing = true;
      try {
        if (c.dirty) saveDraft(c);
        if (!await saveEnded(c)) {
          if (!await ask({ title: 'Close without waiting?', text: `${slowSave} If it fails, Mailview opens your text again.`, yes: 'Close', no: 'Keep editing' }) || S.compose !== c) return false;
          if (c.saving) { leaveSaving(c); return true; }
        }
        if (c.goneDrafts?.has(account) && S.compose === c && fromOpt().account === account) await retrySave(c);
      } finally { c.closing = false; }
      if (S.compose !== c || c.dirty || S.pendingSend) return false;
    }
    if (c.draftId && c.account === account && (save || phone())) announceDraft(c);
  } else if (c) clearTimeout(c.saveT);
  clearTimeout(GRAM.timer); GRAM.seq++; clearGrammarPaint();
  $('#composer').hidden = true; S.compose = null; hideSuggest();
  leaveComposer(c);
  return true;
}
export async function discardComposer() {
  const c = S.compose; if (!c || c.scheduling || S.pendingSend) return;
  if (c.closing) return toast('Still saving…');
  if (c.readingFiles) return toast('Wait for the files to finish loading.');
  const account = fromOpt().account;
  if ((savedDraft(c, account)?.draftId || hasContent()) && !await ask({ title: 'Discard this draft?', yes: 'Discard', danger: true })) return;
  if (S.compose !== c || c.closing || c.scheduling || S.pendingSend) return;
  clearTimeout(c.saveT); c.again = false;
  // Preserve the latest edits in the undo snapshot. Never overwrite a draft in
  // a different mailbox, and don't create a remote draft to discard a local one.
  if (c.saving || (c.dirty && savedDraft(c, account)?.draftId)) {
    c.closing = true;
    let ended = await saveEnded(c);
    if (ended && c.dirty && savedDraft(c, account)?.draftId) { saveDraft(c); ended = await saveEnded(c); }
    c.closing = false;
    if (!ended) {
      if (!await ask({ title: 'Discard without waiting?', text: `${slowSave} Undo brings your text back.`, yes: 'Discard', no: 'Keep editing', danger: true }) || S.compose !== c) return;
      const req = buildReq(true), { saving } = c;
      c.again = false;
      closeComposer(true);
      discardDraft(account, null, { ...req, draftId: null, draftMessageId: undefined });
      await saving;
      const late = savedDraft(c, account)?.draftId;
      if (late) await invoke('delete_draft', { account, draftId: late }).catch(() => {});
      return;
    }
    if (c.dirty && savedDraft(c, account)?.draftId) return;
  }
  const id = savedDraft(c, account)?.draftId;
  const req = !id && hasContent() ? buildReq(true) : null;
  closeComposer(true);
  await discardDraft(account, id, req);
}

function setPendingSend(pending) {
  if (S.pendingSend === pending) return;
  S.pendingSend = pending;
  $('#composeBtn').disabled = $('#composeFab').disabled = !!pending;
  refreshReplies();
}

export function handleQueueAnswer(answer, req, c) {
  if (answer?.cancelled) {
    if (!answer.token) {
      c.sendId = crypto.randomUUID(); c.replaces = undefined;
      reopenSend('This send was cancelled. Check Sent before you send it again.');
      return true;
    }
    c.replaces = [...(c.replaces || []), answer.token].slice(-20);
    if (answer.prior && (!c.prior || answer.prior.at > c.prior.at)) c.prior = answer.prior;
    reopenSend('Send cancelled on another device.');
  } else if (answer?.alreadySent && answer.same) {
    setPendingSend(null); closeComposer(true);
    sentToast(req);
  } else if (answer?.alreadySent) {
    startNewCopy(c, req.account);
    c.dirty = true;
    reopenSend('The first version was sent. Press Send to send this one too.');
  } else if (answer?.attempted && !answer.same) {
    reopenSend('The first version is still in Send later. Check it before sending this one.');
  } else if (answer?.later) {
    setPendingSend(null); closeComposer(true);
    toast(`Already in Send later: it sends ${esc(fmtWhen(answer.at))}. Change the time there.`, 6000);
  } else return false;
  return true;
}

const offlineSend = 'No connection. Mailview keeps the message and sends it when Gmail answers (see Send later).';
function sentToast(req) {
  toast(`Sent from ${esc(req.from)}${req.remindAt ? ` · reminder ${esc(fmtWhen(req.remindAt))} if no reply` : ''}`, 3500);
}

function reopenSend(message, error = false) {
  setPendingSend(null);
  $('#composer').hidden = false; focusBody();
  if (S.compose.dirty) markDirty();
  if (error) {
    // Only validation errors are certain rejections. A lost reply can follow a committed send.
    const reason = error.message || String(error);
    if (reason === 'Unknown account') return plainError(error, 'send your message', { next: 'Check the sending address.' });
    if (reason === 'Invalid send ID.' || reason === 'Add a recipient.') return plainError(error, 'send your message');
    return toast('Send not confirmed. When connected, press Send again. Mailview checks first for a previous send.', 0, { error });
  }
  toast(message, 6000);
}

export const unconfirmed = 'Gmail did not confirm this mail. Check Sent before you send it again.';
export const draftGone = 'This draft was already sent or discarded on another device.';
// The queue holds the mail for these. It can only go as a new message.
export const draftTaken = error => error === draftGone || error === 'Gmail has not confirmed the first copy of this message. Check Sent before you send another.';

export async function confirmRetry(req) {
  const c = S.compose;
  let sent = false;
  if (req.prior) {
    try {
      const local = await invoke('send_status', { sendId: req.sendId });
      const status = local.state === 'unknown' ? await invoke('send_status', { sendId: req.sendId, hostOnly: true }) : local;
      sent = status.state === 'sent';
      // A lost answer, not a retry: the queue knows this send and answers for it without a second copy.
      if (local.state === 'sent' && !local.late && S.compose === c && !S.pendingSend && !c.goneDrafts?.has(req.account)) return true;
    }
    catch { toast('Could not check Sent. Try again when Gmail answers.', 0, true); return false; }
    if (S.compose !== c || S.pendingSend) return false;
  }
  if (sent || c.goneDrafts?.has(req.account)) {
    const text = sent ? 'The first copy was sent.' : draftGone;
    if (!await ask({ title: 'Send as a new message?', text, yes: 'Send as new message' })) return false;
    if (S.compose !== c || S.pendingSend || c.closing || c.scheduling || fromOpt().account !== req.account) return false;
    startNewCopy(c, req.account);
    Object.assign(req, { sendId: c.sendId, draftId: null, draftMessageId: undefined, threadId: savedDraft(c, req.account)?.thread?.id || null, prior: undefined, replaces: undefined });
    return true;
  }
  if (!await ask({ title: 'Send again?', text: `${unconfirmed} The first copy may still arrive.`, yes: 'Send again' })) return false;
  if (S.compose !== c || S.pendingSend || c.closing || c.scheduling || fromOpt().account !== req.account) return false;
  req.meta.confirmedRetry = true;
  return true;
}

// The newest saved version of the draft: only that one may be deleted after the send.
export function useDraft(c, req) {
  const saved = savedDraft(c, req.account);
  if (saved?.draftId) Object.assign(req, { draftId: saved.draftId, draftMessageId: saved.draftMessageId });
}

export async function sendNow() {
  const c = S.compose;
  if (!c || c.scheduling || S.pendingSend) return;
  if (c.closing) return toast('Still saving…');
  if (c.readingFiles) return toast('Wait for the files to finish loading.');
  const req = buildReq(); if (!req) return;
  if ((req.prior || c.goneDrafts?.has(req.account)) && !await confirmRetry(req)) return;
  const pending = { req };
  setPendingSend(pending);
  clearTimeout(c.saveT); c.again = false;
  $('#composer').hidden = true; hideSuggest();
  leaveComposer(c);
  toast('Sending…', 0);
  if (c.goneDrafts?.has(req.account)) return reopenSend(draftGone);
  // Do not wait for a save in flight: the queue row must exist before this page can close.
  useDraft(c, req);
  req.forwardAttachments = fileRefs(c);
  let answer, received;
  try {
    answer = await invoke('send', { req, delayMs: 5000 });
    received = performance.now();
    if (!answer?.alreadySent && !answer?.sid) throw new Error('No send confirmation.');
  } catch (e) {
    if (!req.draftId) c.dirty = true;
    return reopenSend('', e || 'No send confirmation.');
  }
  if (handleQueueAnswer(answer, req, c)) return;
  startUndoWindow(pending, answer, received);
}

// The message was reviewed in a dialog, not the composer. Keep the same five-second
// Undo and delivery checks without opening (or closing) a draft.
export async function queueReviewedSend(req, submit, onSent) {
  const pending = { req, onSent };
  setPendingSend(pending);
  try {
    const answer = await submit();
    if (answer.changed || answer.cancelled || answer.alreadySent) {
      setPendingSend(null);
      return answer;
    }
    if (!answer.sid || (answer.attempted && !answer.same)) throw Error('No send confirmation.');
    startUndoWindow(pending, answer, performance.now());
    return answer;
  } catch (e) {
    setPendingSend(null);
    throw e;
  }
}

function startUndoWindow(pending, answer, received) {
  const { req } = pending;
  pending.sid = answer.sid;
  if (pending.cancel) return undoSend();
  const left = answer.left - (performance.now() - received);
  if (!(left > 0)) return finishWindow(pending);
  toast(`Sending from ${esc(req.from)} in ${Math.ceil(left / 1000)} s · <button id="undoBtn">Undo${phone() ? '' : ' (z)'}</button>`, left);
  $('#undoBtn').onclick = undoSend;
  pending.timer = setTimeout(() => finishWindow(pending), left);
}

function finishWindow(pending, cancelError) {
  setPendingSend(null);
  if (!pending.onSent) closeComposer(true);
  if (cancelError) {
    const reason = cancelError.message || String(cancelError);
    if (reason === 'It is being sent now.' || reason === 'Already sent.') {
      plainError(cancelError, 'undo this send', { next: reason });
    } else plainError(cancelError, 'confirm Undo', { next: 'Mailview is checking the send status.' });
  } else toast('Sending…', 0);
  const { sendId, account, from, remindAt } = pending.req;
  watchSend({ sendId, account, from, remindAt }, pending.sid, !!cancelError, pending.onSent);
}

async function watchSend(req, sid, cancelling, onSent = sentToast) {
  const { account, sendId } = req;
  let offline = false, checking = false;
  for (;;) {
    let status;
    try { status = await invoke('send_status', { sendId }); }
    catch { await new Promise(resolve => setTimeout(resolve, 1500)); continue; }
    if (!status) return toast('Check Sent and Send later before sending again.', 6000);
    if (status.sid !== sid && status.state !== 'unknown') return toast('This send changed on another device. Check Send later.', 5000);
    if (status.state === 'sent') return onSent(req);
    if (status.state === 'unknown') return toast('Check Sent and Send later before sending again.', 6000);
    if (status.state === 'held' || status.state === 'taken') {
      if (status.state === 'taken' && !cancelling) return toast('Send cancelled on another device.', 5000);
      if (S.pendingSend || S.compose || S.taking) { await new Promise(resolve => setTimeout(resolve, 1500)); continue; }
      if (status.state === 'taken') return editScheduled({ sid, account, local: true });
      const action = { id: 'openHeld', label: 'Open', run: () => editScheduled({ sid, account, local: true, summary: status }) };
      if (status.error === unconfirmed || draftTaken(status.error) || status.error === 'The first version was sent. Open this one to send it too.') toast(esc(status.error), 0, { action });
      else plainError(status.error, 'finish sending your message', { ...action, next: 'Open it to review the message.' });
      return;
    }
    if (status.state === 'checking' && !checking) { toast('Checking with Gmail…', 6000); checking = true; offline = false; }
    if (status.state === 'retrying' && !offline) {
      toast(status.error?.startsWith('Gmail asked us to wait.') ? esc(status.error) : offlineSend, 6000);
      offline = true;
    }
    await new Promise(resolve => setTimeout(resolve, offline ? 15000 : 1500));
  }
}

export async function undoSend() {
  const pending = S.pendingSend;
  if (!pending || pending.cancelling) return;
  if (!pending.sid) { pending.cancel = true; return; }
  clearTimeout(pending.timer); pending.timer = null; pending.cancelling = true;
  toast('Cancelling…', 0);
  try {
    const req = await invoke('cancel_scheduled', { sid: pending.sid, local: true });
    if (pending.onSent) {
      setPendingSend(null);
      return toast('Send cancelled');
    }
    S.compose.replaces = req.replaces;
    S.compose.prior = req.prior;
    S.compose.dirty = true;
    reopenSend('Send cancelled');
  } catch (e) {
    finishWindow(pending, e);
  }
}
// Attachments: the file picker, drag and drop, and pasted images.
const MAX_ATT = 24 * 1024 * 1024;
const fmtSize = n => n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1000))} KB`;
function renderAtts() {
  const c = S.compose; if (!c || !CF.ready()) return;
  if (c.ready) markDirty();
  let bytes = 0;
  const item = (x, kind, index) => {
    bytes += x.size || 0;
    return { kind, index, filename: x.filename, sizeLabel: x.size ? fmtSize(x.size) : '', title: x.path || x.filename,
      image: x.mimeType?.startsWith('image/') || /\.(jpe?g|png|heic|webp|gif)$/i.test(x.filename) };
  };
  const items = [...c.atts.map((x, i) => item(x, 'fwd', i)), ...c.uploads.map((x, i) => item(x, 'up', i))];
  CF.setAtts(items, bytes ? fmtSize(bytes) : '', bytes >= 20e6);
}
export function onComposerRemove(kind, i) {
  if (!S.compose) return;
  if (kind !== 'fwd') S.compose.agent?.files.splice(+i, 1);
  (kind === 'fwd' ? S.compose.atts : S.compose.uploads).splice(+i, 1); renderAtts();
}
function readAsB64(f) {
  return new Promise((ok, bad) => { const r = new FileReader(); r.onload = () => ok(String(r.result).split(',')[1] || ''); r.onerror = () => bad(r.error); r.readAsDataURL(f); });
}
async function addFiles(files) {
  const c = S.compose; if (!c || S.pendingSend) return;
  c.readingFiles = (c.readingFiles || 0) + 1;
  try { await readFiles(c, files); }
  catch (e) { plainError(e, 'attach this file', { next: 'Choose the file again.' }); }
  finally { c.readingFiles--; if (S.compose === c) renderAtts(); }
}
async function readFiles(c, files) {
  let total = c.uploads.reduce((n, u) => n + (u.size || 0), 0);
  for (const f of files) {
    if (total + f.size > MAX_ATT) { plainError('', `attach ${f.name}`, { next: 'Keep attachments under 25 MB in total.' }); continue; }
    total += f.size;
    const name = f.name && f.name !== 'image.png' ? f.name : `pasted-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.${(f.type.split('/')[1] || 'png').replace('jpeg', 'jpg')}`;
    c.uploads.push({ filename: name, mimeType: f.type || '', size: f.size, data: await readAsB64(f) });
  }
}

let dragN = 0;

// ---------- Markdown paste ----------
// Pasted Markdown becomes formatted text: headings, bold, italic, strike, code, links, lists (nested), quotes, rules, code blocks.
const MD_HINT = /(^|\n) {0,3}(#{1,6} |[-*+] |\d+[.)] |> ?|```|(\*\s*){3,}$|(-\s*){3,}$)|\*\*[^*\n]+\*\*|__[^_\n]+__|\[[^\]\n]+\]\([^)\s]+\)|`[^`\n]+`|~~[^~\n]+~~/m;
function mdInline(t) {
  const codes = [];
  let h = esc(t).replace(/`([^`]+)`/g, (_, c) => `\u0000${codes.push(c) - 1}\u0000`);
  h = h.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+&quot;[^&]*&quot;)?\)/g, (m, txt, url) => /^(https?:|mailto:)/i.test(url) ? `<a href="${url}">${txt}</a>` : m)
    .replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, (m, pre, url) => `${pre}<a href="${url}">${url}</a>`)
    .replace(/\*\*\*([^*]+)\*\*\*/g, '<b><i>$1</i></b>')
    .replace(/\*\*([^*]+)\*\*|__([^_]+)__/g, (_, a, b) => `<b>${a ?? b}</b>`)
    .replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?!\*)/g, '$1<i>$2</i>')
    .replace(/(^|[^_\w])_([^_\s][^_]*?)_(?![_\w])/g, '$1<i>$2</i>')
    .replace(/~~([^~]+)~~/g, '<s>$1</s>');
  return h.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${codes[+i]}</code>`);
}
function mdToHtml(md) {
  const lines = md.replace(/\r\n?/g, '\n').split('\n');
  const out = []; let para = [], quote = [], lists = [];
  const flushPara = () => { if (para.length) { out.push(`<div>${para.map(mdInline).join('<br>')}</div>`); para = []; } };
  const closeLists = (depth = 0) => { while (lists.length > depth) out.push(`</li></${lists.pop().tag}>`); };
  const flushQuote = () => { if (quote.length) { out.push(`<blockquote>${mdToHtml(quote.join('\n'))}</blockquote>`); quote = []; } };
  const flushAll = () => { flushPara(); flushQuote(); closeLists(); };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let m;
    if ((m = line.match(/^ {0,3}(```|~~~)/))) {
      flushAll(); const code = [];
      while (++i < lines.length && !lines[i].trim().startsWith(m[1])) code.push(lines[i]);
      out.push(`<pre><code>${esc(code.join('\n'))}</code></pre>`); continue;
    }
    if ((m = line.match(/^ {0,3}> ?(.*)$/))) { flushPara(); closeLists(); quote.push(m[1]); continue; }
    flushQuote();
    if (!line.trim()) { flushPara(); if (lists.length && !/^\s*([-*+]|\d+[.)]) /.test(lines[i + 1] || '')) closeLists(); continue; }
    if ((m = line.match(/^ {0,3}(#{1,6}) +(.*?)\s*#*$/))) { flushAll(); const n = Math.min(4, m[1].length); out.push(`<h${n}>${mdInline(m[2])}</h${n}>`); continue; }
    if (/^ {0,3}([-*_])( *\1){2,} *$/.test(line)) { flushAll(); out.push('<hr>'); continue; }
    if ((m = line.match(/^(\s*)([-*+]|\d+[.)]) +(\[[ xX]\] +)?(.*)$/))) {
      flushPara();
      const depth = Math.floor(m[1].replace(/\t/g, '    ').length / 2) + 1, tag = /\d/.test(m[2]) ? 'ol' : 'ul';
      const box = m[3] ? (/x/i.test(m[3]) ? '☑ ' : '☐ ') : '';
      if (lists.length >= depth && lists[depth - 1].tag !== tag) closeLists(depth - 1);
      if (lists.length >= depth) { closeLists(depth); out.push('</li><li>'); }
      else { while (lists.length < depth) { lists.push({ tag }); out.push(`<${tag}><li>`); } }
      out.push(box + mdInline(m[4])); continue;
    }
    if (lists.length && /^\s{2,}\S/.test(line)) { out.push('<br>' + mdInline(line.trim())); continue; }
    closeLists(); para.push(line);
  }
  flushAll();
  return out.join('');
}

// Formatting toolbar. ⌘B ⌘I ⌘U work by default in the body; ⌘K adds a link.
let linkRange = null;
export function startLink() {
  const sel = getSelection();
  if (!sel.rangeCount || !$('#cBody').contains(sel.anchorNode)) return toast('Select text in the message first.');
  linkRange = sel.getRangeAt(0).cloneRange();
  CF.showLinkBox(); CF.focus('link');
}
export function onComposerLinkKey(key, value) {
  const url = String(value || '').trim(); CF.hideLinkBox();
  $('#cBody').focus(); const sel = getSelection(); sel.removeAllRanges(); if (linkRange) sel.addRange(linkRange);
  if (key === 'Enter' && url) {
    const href = /^(https?:|mailto:)/i.test(url) ? url : url.includes('@') && !url.includes('/') ? `mailto:${url}` : `https://${url}`;
    if (sel.isCollapsed) document.execCommand('insertHTML', false, `<a href="${esc(href)}">${esc(url)}</a>`);
    else document.execCommand('createLink', false, href);
  }
}
export function onComposerToolbar(cmd) {
  if (cmd === 'attach') return $('#cFile').click();
  if (cmd === 'link') return startLink();
  $('#cBody').focus();
  if (cmd === 'quote') document.execCommand('formatBlock', false, 'blockquote');
  else document.execCommand(cmd, false, null);
}

// ---------- spelling and grammar (Harper, offline) ----------
// Highlights use the CSS Custom Highlight API, so they are not in the DOM and
// cleanHtml / the sent message stay the same. Signature and quote are not in #cBody.
// Typing moves the text under the box: close it, so a pick never lands on the wrong letters.
function closeGrammarBox() {
  if (!GRAM.current && !window.mailview?.grammar?.isOpen?.()) return;
  window.mailview?.grammar?.close?.(); GRAM.current = null; GRAM.keys = false;
}
function grammarOn() { return P.grammar !== 'off' && P.grammar !== false; }
function grammarLive() {
  // The composer-parity harness stubs __TAURI__ and records every invoke. It does not
  // set __TAURI_INTERNALS__ (the Mac app) or MAILVIEW_REMOTE (a paired phone).
  const backend = !!(window.__TAURI_INTERNALS__ || window.MAILVIEW_REMOTE);
  return grammarOn() && backend && typeof CSS !== 'undefined' && !!CSS.highlights && typeof Highlight === 'function';
}
export function applyGrammar() {
  const body = $('#cBody');
  if (!body) return;
  // Harper draws the wavy lines. WebKit's own red underlines would sit on the same words.
  body.spellcheck = !grammarOn();
  if (!grammarOn()) clearGrammarPaint();
  else if (S.compose && !$('#composer').hidden) scheduleGrammar(30);
}
function clearGrammarPaint() {
  GRAM.lints = []; GRAM.current = null; GRAM.segs = []; GRAM.text = '';
  if (typeof CSS !== 'undefined' && CSS.highlights) {
    CSS.highlights.delete('mv-spell');
    CSS.highlights.delete('mv-grammar');
  }
  window.mailview?.grammar?.close?.();
}
// Text nodes in order, with '\n' (no node) for every <br> and block start, so two lines never
// read as one word. The same function builds the checked text and maps offsets back.
function grammarSegments(root) {
  const segs = [];
  const BLOCK = /^(DIV|P|LI|H1|H2|H3|H4|BLOCKQUOTE|PRE|UL|OL|HR)$/;
  const brk = () => segs.push({ node: null, text: '\n' });
  const walk = el => {
    for (let n = el.firstChild; n; n = n.nextSibling) {
      if (n.nodeType === 3) {
        const text = n.data.replace(/\u00a0/g, ' ');
        if (text.length) segs.push({ node: n, text });
      } else if (n.nodeType === 1) {
        if (n.tagName === 'BR') { segs.push({ node: null, text: '\n' }); continue; }
        const block = BLOCK.test(n.tagName);
        if (block && segs.length && segs[segs.length - 1].text !== '\n') brk();
        walk(n);
        if (block && segs.length && segs[segs.length - 1].text !== '\n') brk();
      }
    }
  };
  walk(root);
  return segs;
}
const grammarText = segs => segs.map(s => s.text).join('');
function paintGrammar(lints, segs) {
  if (!CSS.highlights || typeof Highlight !== 'function') return;
  const spell = [], grammar = [];
  const lengths = segs.map(s => s.text.length);
  for (const lint of lints) {
    const mapped = rangeFromOffsets(lengths, lint.start, lint.end);
    if (!mapped) continue;
    for (let i = mapped.startIndex; i <= mapped.endIndex; i++) {
      const seg = segs[i];
      if (!seg?.node) continue;
      const a = i === mapped.startIndex ? mapped.startOffset : 0;
      const b = i === mapped.endIndex ? mapped.endOffset : seg.text.length;
      if (a >= b) continue;
      try {
        const r = document.createRange();
        r.setStart(seg.node, a); r.setEnd(seg.node, b);
        (lint.kind === 'spelling' ? spell : grammar).push(r);
      } catch { /* the node changed while the check ran */ }
    }
  }
  CSS.highlights.set('mv-spell', new Highlight(...spell));
  CSS.highlights.set('mv-grammar', new Highlight(...grammar));
}
function filterSession(lints, text) {
  const skip = S.compose?.spellIgnore;
  if (!skip?.size) return lints;
  return lints.filter(l => l.kind !== 'spelling' || !skip.has(text.slice(l.start, l.end).trim().toLowerCase()));
}
function scheduleGrammar(delay = 400) {
  if (!grammarLive() || !S.compose) return;
  clearTimeout(GRAM.timer);
  const n = ++GRAM.seq;
  GRAM.timer = setTimeout(() => runGrammar(n), delay);
}
async function runGrammar(n) {
  if (n !== GRAM.seq || !grammarLive() || !S.compose || $('#composer').hidden) return;
  const segs = grammarSegments($('#cBody'));
  const text = grammarText(segs);
  let lints = [];
  try { lints = await invoke('check_text', { text }); } catch { return; }
  if (n !== GRAM.seq) return;
  if (grammarText(grammarSegments($('#cBody'))) !== text) return;
  lints = filterSession(Array.isArray(lints) ? lints : [], text);
  GRAM.segs = segs; GRAM.text = text; GRAM.lints = lints;
  paintGrammar(lints, segs);
}
function pointOffset(root) {
  const sel = getSelection();
  if (!sel?.rangeCount) return null;
  const node = sel.anchorNode, offset = sel.anchorOffset;
  if (!node || !root.contains(node)) return null;
  const segs = grammarSegments(root);
  const text = grammarText(segs);
  if (node.nodeType === 3) {
    let off = 0;
    for (const seg of segs) {
      if (seg.node === node) return { offset: off + Math.min(offset, seg.text.length), segs, text };
      off += seg.text.length;
    }
  }
  const caret = sel.getRangeAt(0).cloneRange(); caret.collapse(true);
  let off = 0;
  for (const seg of segs) {
    if (!seg.node) { off += seg.text.length; continue; }
    const end = document.createRange(); end.setStart(seg.node, seg.text.length); end.collapse(true);
    if (caret.compareBoundaryPoints(Range.START_TO_START, end) >= 0) { off += seg.text.length; continue; }
    const start = document.createRange(); start.setStart(seg.node, 0); start.collapse(true);
    if (caret.compareBoundaryPoints(Range.START_TO_START, start) <= 0) break;
    break;
  }
  return { offset: off, segs, text };
}
function lintAt(lints, offset) {
  return lints.find(l => offset >= l.start && offset < l.end) || lints.find(l => offset === l.end) || null;
}
// viaKeys: opened with ⌘. — only then do 1–5 pick (after a click, a typed digit is text).
export function openGrammarAtSelection(viaKeys) {
  if (!grammarLive() || !S.compose) return;
  const sel = getSelection();
  if (sel && !sel.isCollapsed) return;
  const here = pointOffset($('#cBody'));
  if (!here) return;
  const lint = lintAt(GRAM.lints, here.offset);
  if (!lint) { window.mailview?.grammar?.close?.(); GRAM.current = null; return; }
  const mapped = rangeFromOffsets(here.segs.map(s => s.text.length), lint.start, lint.end);
  const seg = mapped && here.segs[mapped.startIndex];
  if (!seg?.node) return;
  const range = document.createRange();
  try {
    range.setStart(seg.node, mapped.startOffset);
    const endSeg = here.segs[mapped.endIndex];
    if (endSeg?.node) range.setEnd(endSeg.node, mapped.endOffset);
    else range.collapse(true);
  } catch { return; }
  const rect = range.getBoundingClientRect();
  GRAM.current = lint; GRAM.keys = !!viaKeys;
  window.mailview?.grammar?.open?.({ x: rect.left, y: rect.bottom, width: rect.width, height: Math.max(rect.height, 1), lint, viaKeys: !!viaKeys });
}
export function replaceGrammar(text) {
  const lint = GRAM.current, body = $('#cBody');
  if (!lint || !body) return;
  const segs = grammarSegments(body);
  // The offsets belong to the text that was checked. If it changed, check again instead.
  if (grammarText(segs) !== GRAM.text) { closeGrammarBox(); scheduleGrammar(0); return; }
  const mapped = rangeFromOffsets(segs.map(s => s.text.length), lint.start, lint.end);
  const startSeg = mapped && segs[mapped.startIndex], endSeg = mapped && segs[mapped.endIndex];
  // Apply only inside one text node: a range across a break or a format tag would delete them.
  if (!startSeg?.node || startSeg !== endSeg) { closeGrammarBox(); toast('Change this one by hand: the mark crosses a line or a format.', 3000); return; }
  const range = document.createRange();
  range.setStart(startSeg.node, mapped.startOffset);
  range.setEnd(endSeg.node, mapped.endOffset);
  body.focus();
  const sel = getSelection(); sel.removeAllRanges(); sel.addRange(range);
  document.execCommand('insertText', false, text);
  window.mailview?.grammar?.close?.();
  GRAM.current = null;
  markDirty();
  scheduleGrammar(0);
}
export function ignoreGrammar() {
  const lint = GRAM.current;
  if (!lint || !S.compose) return;
  const word = (GRAM.text || '').slice(lint.start, lint.end).trim().toLowerCase();
  S.compose.spellIgnore ||= new Set();
  if (word) S.compose.spellIgnore.add(word);
  window.mailview?.grammar?.close?.();
  GRAM.current = null;
  GRAM.lints = filterSession(GRAM.lints, GRAM.text);
  paintGrammar(GRAM.lints, GRAM.segs);
}
export function addGrammar() {
  const lint = GRAM.current;
  const word = lint ? (GRAM.text || '').slice(lint.start, lint.end).trim() : '';
  ignoreGrammar();
  if (!word || /\s/.test(word)) {
    if (/\s/.test(word)) toast('That mark covers more than one word.');
    return;
  }
  invoke('grammar_ignore_word', { word }).then(() => scheduleGrammar(0)).catch(e => plainError(e, 'add this word to the dictionary'));
}
export function pickGrammar(i) {
  const text = GRAM.current?.suggestions?.[i];
  if (text != null) replaceGrammar(text);
}

// ---------- address suggestions ----------
const SG = { input: null, items: [], sel: 0, n: 0 };
function hideSuggest() {
  SG.n++;
  if (SG.list) SG.list.hidden = true;
  SG.input?.setAttribute('aria-expanded', 'false');
  SG.input?.removeAttribute('aria-activedescendant');
  SG.input = null;
}
function fieldFocused(el) {
  if (document.activeElement === el) return true;
  return document.activeElement?.shadowRoot?.activeElement === el;
}
function positionSuggest() {
  if (!SG.input) return;
  const b = SG.input.getBoundingClientRect(), u = SG.list;
  const top = window.visualViewport?.offsetTop || 0, bottom = top + (window.visualViewport?.height || innerHeight);
  const above = b.top - top, below = bottom - b.bottom;
  const flip = below < 160 && above > below;
  const width = phone() ? innerWidth - 16 : Math.min(innerWidth - 16, Math.max(340, b.width));
  u.style.width = `${width}px`;
  u.style.left = `${Math.max(8, Math.min(b.left, innerWidth - width - 8))}px`;
  u.style.maxHeight = `${Math.min(320, (flip ? above : below) - 10)}px`;
  u.style.top = `${flip ? b.top - 2 : b.bottom + 2}px`;
  u.classList.toggle('above', flip);
}
function highlightAddress(value, query) {
  const at = value.toLowerCase().indexOf(query.toLowerCase());
  if (at < 0) return esc(value);
  const end = at + query.length;
  return `${esc(value.slice(0, at))}<mark>${esc(value.slice(at, end))}</mark>${esc(value.slice(end))}`;
}
function selectSuggest(i) {
  const u = SG.list, row = u.children[i];
  u.children[SG.sel].setAttribute('aria-selected', 'false');
  SG.sel = i;
  row.setAttribute('aria-selected', 'true');
  SG.input.setAttribute('aria-activedescendant', row.id);
  row.scrollIntoView({ block: 'nearest' });
}
function renderSuggest(query) {
  const u = SG.list;
  u.innerHTML = SG.items.map(([n, e], i) => `<li class="menu-item" id="suggest-${i}" data-i="${i}" role="option" aria-selected="false">${n ? `<strong dir="auto">${highlightAddress(n, query)}</strong>` : ''}<span>${highlightAddress(e, query)}</span></li>`).join('');
  SG.input.setAttribute('aria-expanded', 'true');
  positionSuggest();
  u.hidden = false;
  selectSuggest(0);
}
async function suggestFor(el) {
  if (SG.input && SG.input !== el) hideSuggest();
  const tok = el.value.slice(0, el.selectionStart).split(',').pop().trim();
  const my = ++SG.n;
  if (!tok) return hideSuggest();
  const items = await invoke('suggest', { prefix: tok }).catch(() => []);
  if (my !== SG.n || !fieldFocused(el)) return;
  if (!items.length) return hideSuggest();
  Object.assign(SG, { input: el, list: el.getRootNode().getElementById('suggest'), items, sel: 0 });
  renderSuggest(tok);
}
function pickSuggest(i) {
  const [n, e] = SG.items[i], el = SG.input, pos = el.selectionStart;
  const before = el.value.slice(0, pos).split(','); before.pop();
  const name = n && /[,;"<>@()]/.test(n) ? `"${n.replace(/"/g, '')}"` : n;
  const head = [...before.map(s => s.trim()).filter(Boolean), name ? `${name} <${e}>` : e].join(', ') + ', ';
  const rest = el.value.slice(pos).replace(/^[^,]*,?\s*/, '');
  el.value = head + rest; el.setSelectionRange(head.length, head.length);
  hideSuggest();
  el.dispatchEvent(new Event('input', { bubbles: true }));
}
export function wireSuggest(el) {
  el.setAttribute('role', 'combobox');
  el.setAttribute('aria-autocomplete', 'list');
  el.setAttribute('aria-controls', 'suggest');
  el.setAttribute('aria-expanded', 'false');
  el.addEventListener('compositionstart', hideSuggest);
  el.addEventListener('input', e => { if (!e.isComposing) suggestFor(el); });
  el.addEventListener('blur', () => setTimeout(() => { if (SG.input === el && !fieldFocused(el)) hideSuggest(); }, 150));
  el.addEventListener('keydown', e => {
    if (e.isComposing || e.keyCode === 229) { e.stopPropagation(); return; }
    if (SG.input !== el || SG.list.hidden || e.metaKey || e.ctrlKey) return;
    if (e.key === 'Tab' && e.shiftKey) return hideSuggest();
    if (e.key === 'ArrowDown') selectSuggest((SG.sel + 1) % SG.items.length);
    else if (e.key === 'ArrowUp') selectSuggest((SG.sel - 1 + SG.items.length) % SG.items.length);
    else if (e.key === 'Enter' || e.key === 'Tab') pickSuggest(SG.sel);
    else if (e.key === 'Escape') hideSuggest();
    else return;
    e.preventDefault(); e.stopPropagation();
  });
}
function wireListbox(list) {
  list.addEventListener('mousedown', e => { if (e.target.closest('li')) e.preventDefault(); });
  list.addEventListener('click', e => {
    const li = e.target.closest('li');
    if (li && SG.input && SG.list === list) pickSuggest(+li.dataset.i);
  });
}
const suggestWired = new WeakSet();
export function onComposerSuggestWire(inputs) {
  // ARIA id references cannot cross a shadow boundary. Keep the fixed list outside
  // the editor's scrolling and size-containment boxes, in the same root as its fields.
  const root = inputs.to.getRootNode();
  if (!root.getElementById('suggest')) {
    const list = $('#suggest').cloneNode();
    list.hidden = true;
    list.removeAttribute('style');
    root.append($('link[href="css/composer.css"]').cloneNode(), list);
    wireListbox(list);
    root.addEventListener('scroll', e => {
      if (SG.list === list && e.target !== list) positionSuggest();
    }, true);
  }
  for (const el of [inputs.to, inputs.cc, inputs.bcc]) if (el && !suggestWired.has(el)) { suggestWired.add(el); wireSuggest(el); }
}

export function initComposer() {
  // A global send shortcut aimed at the previous screen is not consent.
  const composer = $('#composer');
  composer.addEventListener('click', () => { if (S.compose) S.compose.review = false; }, true);
  document.addEventListener('keydown', e => {
    if (!S.compose?.review || S.mode !== 'mail' || composer.hidden || sheetOpen() || menuOpen()) return;
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault(); e.stopImmediatePropagation();
      toast('Review this draft first. Click or type in the composer to continue.');
    } else if (e.composedPath().includes(composer) && !e.metaKey && !e.ctrlKey && !e.altKey && !e.repeat && (e.key === 'Tab' || e.key.length === 1)) {
      S.compose.review = false;
    }
  }, true);
  $('#cBody').addEventListener('beforeinput', () => {
    const c = S.compose;
    if (!c?.agent) return;
    const body = $('#cBody');
    c.replacing = !body.innerText.trim() || getSelection()?.toString().trim() === body.innerText.trim();
  });
  $('#cFile').addEventListener('change', e => { addFiles([...e.target.files]); e.target.value = ''; });

  document.addEventListener('dragenter', e => { if (S.compose && e.dataTransfer?.types?.includes('Files')) { dragN++; $('#composer').classList.add('drop'); } });
  document.addEventListener('dragleave', () => { if (--dragN <= 0) { dragN = 0; $('#composer').classList.remove('drop'); } });
  document.addEventListener('dragover', e => { if (e.dataTransfer?.types?.includes('Files')) e.preventDefault(); });
  document.addEventListener('drop', e => {
    if (!e.dataTransfer?.files?.length) return;
    e.preventDefault(); dragN = 0; $('#composer').classList.remove('drop');
    if (!S.compose) return toast('Open the composer (c) first, then drop files.');
    addFiles([...e.dataTransfer.files]);
  });

  // Paste: images become attachments; Markdown becomes formatting; other text comes in plain.
  $('#cBody').addEventListener('paste', e => {
    const cd = e.clipboardData; if (!cd) return;
    const imgs = [...cd.files].filter(f => f.type.startsWith('image/'));
    e.preventDefault();
    if (imgs.length) return addFiles(imgs);
    const text = cd.getData('text/plain');
    if (MD_HINT.test(text)) document.execCommand('insertHTML', false, cleanHtml(mdToHtml(text)));
    else document.execCommand('insertText', false, text);
  });

  // #cBody still lives in the light DOM, so its input bubbles here. Shadow fields call markDirty themselves.
  $('#composer').addEventListener('input', e => {
    const real = e.composedPath?.()[0] || e.target;
    if (real.id === 'cLinkInput' || real.closest?.('#cLinkBox')) return;
    if (real.id === 'cBody' && S.compose?.agent) {
      const c = S.compose;
      c.review = false;
      if (c.replacing && real.innerText.trim()) { c.agent = undefined; showAgent(c); }
      c.replacing = false;
    }
    if (real.id === 'cBody' && S.compose?.ready) saveSoon(S.compose);
    else markDirty();
    if (real.id === 'cBody') {
      real.classList.toggle('empty-line', real.childNodes.length === 1 && real.firstChild.nodeName === 'BR');
      closeGrammarBox(); scheduleGrammar();
    }
  });
  $('#cBody').addEventListener('click', () => { if (grammarLive()) openGrammarAtSelection(false); });

  window.visualViewport?.addEventListener('resize', positionSuggest);
  window.visualViewport?.addEventListener('scroll', positionSuggest);
  wireListbox($('#suggest'));
}
