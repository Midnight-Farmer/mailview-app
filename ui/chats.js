// One list across accounts. Conversations are identified by account AND space.
import { filterChats, SOURCES, unreadCount, runs, groupNames, replyUnchanged } from './chatlist.js';
import { chatAtt } from './images.js';
import { $, esc, invoke, listen, once, phone } from './state.js';
import { plainError } from './actions.js';
import { ask, dragSheet, icon, openMenu, trapSheet } from './widgets.js';
import { openSettings } from './settings.js';

let X;
const H = { list: [], visible: [], status: [], chip: 'all', q: '', sel: null, seq: 0, load: 0, error: false, statusError: false };
const touch = () => matchMedia('(pointer: coarse)').matches;
const same = (a, b) => a && b && a.account === b.account && a.name === b.name;
const space = c => ({ account: c.account, space: c.name });
const source = c => SOURCES[c.source] || c.source;
const isSlack = e => e.startsWith('slack:');
const shortA = (e, name) => isSlack(e) ? (name || H.status.find(s => s.email === e)?.name || 'Slack') : e.split('@')[1]?.split('.')[0] || e;
const accountName = (e, name) => isSlack(e) ? shortA(e, name) : e;
const canSend = c => H.status.some(s => s.email === c.account && s.send);
const full = c => H.status.some(s => s.email === c.account && s.full);
const needMore = e => /^chat-send-off:/.test(String(e));
const button = (glyph, label, attrs, key = '') => `<button class="icon-btn" type="button" aria-label="${esc(label)}" data-tip="${esc(label)}"${key ? ` data-key="${key}"` : ''} ${attrs}>${icon(glyph)}</button>`;
const menuAttrs = 'aria-haspopup="menu" aria-expanded="false"';
const skeleton = '<div class="chat-loading" aria-label="Loading"><span class="skel"></span><span class="skel"></span></div>';
const empty = '<div class="empty-state"><strong>Choose a conversation</strong>Read and reply here, or start a new chat with <kbd class="kbd">c</kbd>.</div>';

export function init(ctx) {
  X = ctx;
  $('#chatFilters').onclick = filterMenu;
  $('#chatGroups').onclick = () => { filter('all'); $('#chatFilters').focus(); };
  $('#chatSearch').oninput = e => { H.q = e.target.value; renderList(); };
  $('#chatSearch').onkeydown = e => {
    if (e.key === 'Enter' && !e.isComposing && H.visible.length) {
      e.preventDefault(); e.stopPropagation(); e.currentTarget.blur(); open(H.visible[0]);
    }
  };
  $('#chatRefresh').onclick = refresh;
  $('#chatNew').onclick = newChat;
  $('#chatBody').addEventListener('click', e => {
    const b = e.target.closest('button');
    if (b?.matches('[data-chat-on]')) return turnOn(b.dataset.chatOn);
    if (b?.matches('[data-chat-slack]')) return openSettings('slack');
    if (b?.matches('[data-clear-chats]')) { $('#chatSearch').value = H.q = ''; filter('all'); return; }
    const row = e.target.closest('[data-chat]'); if (!row) return;
    const c = H.visible[+row.dataset.chat];
    if (b?.dataset.flag) toggle(c, b.dataset.flag);
    else if (b?.dataset.act === 'read') markRead(c);
    else if (b?.dataset.act === 'group') pickGroup(c, b);
    else open(c);
  });
  $('#chatConv').innerHTML = empty;
  listen('chats', () => load());
  load();
}

export async function load() {
  const seq = ++H.load;
  try {
    const list = await invoke('chat_list');
    if (seq !== H.load) return;
    H.list = list || []; H.error = false;
    if (H.sel) {
      const i = H.list.findIndex(c => same(c, H.sel));
      // Keep the object bound to the reply form through read receipts and refreshes.
      if (i >= 0) H.list[i] = Object.assign(H.sel, H.list[i]);
      else back();
    }
    badge();
  } catch (e) {
    if (seq !== H.load) return;
    H.error = true;
    if (!$('#chats').hidden) plainError(e, 'load chats', load);
  }
  if (!$('#chats').hidden) renderList();
}

export async function shown() {
  const loading = setTimeout(() => { if (!$('#chatList').hasChildNodes()) $('#chatList').innerHTML = skeleton; }, 150);
  try { H.status = await invoke('chat_status'); H.statusError = false; }
  catch (e) { H.statusError = true; plainError(e, 'check your chat accounts', shown); }
  await load(); clearTimeout(loading);
}

function badge() {
  const n = unreadCount(H.list), b = $('#modeChatBadge');
  b.hidden = !n; b.textContent = n > 99 ? '99+' : n;
}

async function refresh() {
  const btn = $('#chatRefresh'); btn.disabled = true; btn.setAttribute('aria-busy', 'true');
  const errs = await invoke('chat_refresh').catch(e => [{ error: String(e) }]);
  await shown();
  if (H.sel) showMessages(H.sel);
  btn.disabled = false; btn.removeAttribute('aria-busy');
  if (errs[0]?.error) plainError(errs[0].error, 'refresh chats', refresh);
  else if (!H.error && !H.statusError) X.toast('Chats are up to date', 1500);
}

export async function turnOn(email) {
  X.toast(`Google opens in your browser. Pick ${esc(email)} and allow chat access…`, 0);
  try {
    await invoke('add_account', { expect: email, chat: true });
    H.status = await invoke('chat_status');
    const on = H.status.some(s => s.email === email && s.chat);
    if (on) {
      X.toast(`Google Chat is on for ${esc(email)}. Loading…`, 6000);
      await refresh();
    } else plainError(`Google did not give chat access for ${email}.`, 'turn on Google Chat', { next: 'Sign in again and allow chat access.', label: 'Sign in', run: () => turnOn(email) });
  } catch (e) { plainError(e, 'turn on Google Chat'); }
  if (!$('#chats').hidden) renderList();
}

const filters = { all: 'All', unread: 'Unread', ...SOURCES, starred: 'Starred', muted: 'Muted' };
function filter(chip) { H.chip = chip; $('#chatList').scrollTop = 0; renderList(); }
function filterMenu() {
  const teams = H.status.some(s => s.chat && (s.teams || s.source === 'teams')) || H.list.some(c => c.source === 'teams');
  const choice = (id, label) => ({ label, checked: H.chip === id, run: () => filter(id) });
  const items = Object.entries(filters).filter(([id]) => id !== 'teams' || teams).map(([id, label]) => choice(id, label));
  const names = groupNames(H.list);
  if (names.length) items.push(null, ...names.map(n => choice(`group:${n}`, n)));
  items.push(null, { label: 'Mark all read', icon: 'done', hint: 'Only chats in this list', disabled: !H.visible.some(c => c.unread), run: allRead });
  openMenu($('#chatFilters'), items, { title: 'Filter chats' });
}

function setup(slackOnly = false) {
  const accounts = slackOnly ? [] : H.status.filter(s => !s.slack && (!s.chat || !s.full));
  return accounts.map(s => `<div><span>${esc(s.email)}</span>
    <button type="button" class="btn" data-chat-on="${esc(s.email)}">${s.chat ? 'Allow replies and new chats' : 'Turn on Google Chat'}</button></div>`).join('')
    + ((!slackOnly && H.list.length) || H.status.some(s => s.slack && s.chat) ? '' : '<button type="button" class="btn" data-chat-slack>Set up Slack</button>');
}

function chatRow(c, i, identify) {
  const preview = (c.from && c.from !== c.title ? `${c.from}: ` : '') + (c.preview || '');
  const account = accountName(c.account, c.accountName);
  const read = c.unread ? 'Mark read' : 'Mark unread';
  return `<div class="chat-row${c.unread ? ' unread' : ''}${c.muted ? ' muted' : ''}${H.sel === c ? ' sel' : ''}" data-chat="${i}">
    <button type="button" class="chat-open" aria-current="${H.sel === c}">
      ${X.avatar(c.title.replace(/^#/, ''))}
      <span class="chat-main">
        <span class="chat-top">${c.unread ? '<span class="chat-unread" role="img" aria-label="Unread"></span>' : ''}<span class="chat-title" dir="auto">${esc(c.title)}</span>
          ${c.starred ? icon('star', 'star-on') : ''}${c.muted ? icon('bell-off') : ''}
          <span class="chat-time">${c.active ? esc(X.fmtDate(c.active)) : ''}</span></span>
        <span class="chat-prev" dir="auto">${esc(preview)}</span>
        ${identify || c.group ? `<span class="chat-meta">${identify ? `<span class="chat-source" title="${esc(source(c))}" aria-label="${esc(source(c))}">${esc(source(c)[0])}</span><span title="${esc(account)}">${esc(shortA(c.account, c.accountName))}</span>` : ''}${c.group ? `<span>${esc(c.group)}</span>` : ''}</span>` : ''}
      </span>
    </button>
    <span class="chat-acts">
      ${button(c.unread ? 'done' : 'mail', read, 'data-act="read"', 'u')}
      ${button('tag', 'Group', `data-act="group" ${menuAttrs}`, 'l')}
      ${button('star', c.starred ? 'Unstar' : 'Star', `data-flag="starred" aria-pressed="${!!c.starred}"`, 's')}
      ${button('bell-off', c.muted ? 'Unmute' : 'Mute', `data-flag="muted" aria-pressed="${!!c.muted}"`, 'm')}
    </span>
  </div>`;
}

function renderList() {
  const box = $('#chatList'), groups = $('#chatGroups');
  if (H.chip.startsWith('group:') && !H.list.some(c => c.group === H.chip.slice(6))) H.chip = 'all';
  groups.hidden = H.chip === 'all';
  const label = filters[H.chip] || H.chip.slice(6);
  groups.innerHTML = groups.hidden ? '' : `<button class="chip on" type="button" data-src="${esc(H.chip)}" aria-label="Remove filter: ${esc(label)}"><span>${esc(label)}</span>${icon('x')}</button>`;
  const failed = H.error || H.statusError;
  const disconnected = !failed && !H.list.length && !H.status.some(s => s.chat);
  $('.chats-empty').hidden = !disconnected;
  $('.chat-search').hidden = $('#chatNew').hidden = $('#chatFilters').hidden = disconnected;
  if (disconnected) {
    groups.hidden = true; $('.chats-empty .acts').innerHTML = setup();
    box.replaceChildren(); H.visible = []; return;
  }
  const focused = document.activeElement, row = focused.closest('[data-chat]');
  const current = row && H.visible[+row.dataset.chat];
  H.visible = filterChats(H.list, H.chip, H.q);
  const identify = H.list.some(c => c.account !== H.list[0].account || c.source !== H.list[0].source);
  const issues = H.status.filter(s => s.chat && s.error).map(s => `<p class="hint warn">Could not refresh ${esc(accountName(s.email, s.name))}. Check your chat access in Settings.</p>`).join('');
  const slack = H.chip === 'slack' && !H.status.some(s => s.slack);
  const filtered = H.q || H.chip !== 'all';
  const none = `<div class="empty-state"><strong>${slack ? 'Slack isn’t connected' : filtered ? 'No matching chats' : 'No conversations yet'}</strong>
    ${slack ? 'Connect a workspace in Settings.' : filtered ? '<button class="btn" type="button" data-clear-chats>Clear filters</button>' : 'Start a new chat or refresh to check for messages.'}</div>`;
  box.innerHTML = (failed ? '<p class="hint warn">Could not load chats. Try refreshing.</p>' : '') + issues
    + (H.visible.length ? H.visible.map((c, i) => chatRow(c, i, identify)).join('') : failed ? '' : none)
    + `<div id="chatSetup" class="chat-setup">${setup(slack && !H.visible.length)}</div>`;
  if (current) {
    const index = H.visible.findIndex(c => same(c, current));
    const next = box.querySelector(`[data-chat="${index}"]`);
    const selector = focused.dataset.flag ? `[data-flag="${focused.dataset.flag}"]` : focused.dataset.act ? `[data-act="${focused.dataset.act}"]` : '.chat-open';
    (next?.querySelector(selector) || $('#chatFilters')).focus({ preventScroll: true });
  }
  if (H.sel) syncHead(H.sel);
}

function back() {
  H.seq++; H.sel = null;
  replySize.disconnect(); document.body.style.removeProperty('--chat-foot');
  $('#chatBody').classList.remove('open');
  $('#chatConv').innerHTML = empty;
  const old = $('#chatList .sel');
  if (old) { old.classList.remove('sel'); old.querySelector('.chat-open').setAttribute('aria-current', 'false'); }
  (old?.querySelector('.chat-open') || $('#chatFilters')).focus({ preventScroll: true });
}
export function search() { if (phone() && H.sel) back(); $('#chatSearch').focus(); }
export function escapeChat() {
  const input = $('#chatSearch');
  if (document.activeElement === input || (H.q && !H.sel)) { input.blur(); input.value = H.q = ''; renderList(); }
  else if (H.sel) back();
  else if (H.chip !== 'all') filter('all');
}

function actionsMenu(c, anchor) {
  const url = /^https?:\/\//i.test(c.link) ? c.link : '';
  openMenu(anchor, [
    { label: c.starred ? 'Unstar' : 'Star', icon: 'star', key: 's', run: () => toggle(c, 'starred') },
    { label: c.muted ? 'Unmute' : 'Mute', icon: c.muted ? 'bell' : 'bell-off', key: 'm', run: () => toggle(c, 'muted') },
    { label: 'Group', icon: 'tag', hint: c.group, key: 'l', run: () => pickGroup(c, anchor) },
    { label: c.unread ? 'Mark read' : 'Mark unread', icon: c.unread ? 'done' : 'mail', key: 'u', run: () => markRead(c) },
    { label: 'Open in browser', icon: 'ext', disabled: !url, run: () => invoke('open_link', { url }).catch(e => plainError(e, 'open the link')) },
  ], { title: c.title });
}

function syncHead(c) {
  const pane = $('#chatConv');
  for (const b of pane.querySelectorAll('[data-cflag]')) {
    const flag = b.dataset.cflag;
    b.setAttribute('aria-pressed', String(!!c[flag]));
    b.dataset.tip = flag === 'muted' ? (c.muted ? 'Unmute' : 'Mute') : (c.starred ? 'Unstar' : 'Star');
    b.setAttribute('aria-label', b.dataset.tip);
  }
  const group = pane.querySelector('[data-cgroup]');
  group.dataset.tip = c.group ? `Group: ${c.group}` : 'Group';
  group.setAttribute('aria-label', group.dataset.tip);
  const reply = pane.querySelector('.conv-reply');
  if (reply.matches('.off') && canSend(c)) { reply.outerHTML = replyBox(c); wireReply(pane, c); }
}

function open(c) {
  if (!c) return;
  // Refresh a reselected conversation without replacing its draft or reply destination.
  if (c !== H.sel) mountConversation(c);
  if (c.unread && full(c)) markRead(c, true, true);
  showMessages(c);
}

function mountConversation(c) {
  const pane = $('#chatConv');
  const old = $('#chatList .sel');
  if (old) { old.classList.remove('sel'); old.querySelector('.chat-open').setAttribute('aria-current', 'false'); }
  H.sel = c;
  const row = $(`#chatList [data-chat="${H.visible.indexOf(c)}"]`);
  row?.classList.add('sel'); row?.querySelector('.chat-open').setAttribute('aria-current', 'true');
  $('#chatBody').classList.add('open');
  pane.innerHTML = `<header class="conv-head">
    ${button('chat-prev', 'Back to chats', 'data-cback', 'Esc')}
    <div class="conv-who"><div class="conv-title" dir="auto">${esc(c.title)}</div><div class="conv-sub">${esc(source(c))} · ${esc(accountName(c.account, c.accountName))}</div></div>
    <div class="conv-acts">${button('star', 'Star', 'data-cflag="starred"', 's')}${button('bell-off', 'Mute', 'data-cflag="muted"', 'm')}
      ${button('tag', 'Group', `data-cgroup ${menuAttrs}`, 'l')}
      ${/^https?:\/\//i.test(c.link) ? `<a class="icon-btn" data-browser href="${esc(c.link)}" target="_blank" rel="noopener noreferrer" aria-label="Open in browser" data-tip="Open in browser">${icon('ext')}</a>` : ''}</div>
    ${button('more', 'More', `data-cmore ${menuAttrs}`)}</header>
    <div class="conv-msgs" aria-label="Messages" tabindex="0"></div>${replyBox(c)}`;
  pane.querySelector('[data-cback]').onclick = back;
  pane.querySelector('[data-cmore]').onclick = e => actionsMenu(c, e.currentTarget);
  pane.querySelector('[data-cgroup]').onclick = e => pickGroup(c, e.currentTarget);
  pane.querySelectorAll('[data-cflag]').forEach(b => b.onclick = () => toggle(c, b.dataset.cflag));
  wireReply(pane, c); syncHead(c);
  if (phone()) pane.querySelector('[data-cback]').focus({ preventScroll: true });
}

function linkify(text) {
  let out = '', start = 0;
  for (const m of (text || '').matchAll(/https?:\/\/[^\s<>"]+[^\s<>".,;:!?)\]]/gi)) {
    const url = esc(m[0]);
    out += esc(text.slice(start, m.index)) + `<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`;
    start = m.index + m[0].length;
  }
  return out + esc(text?.slice(start));
}

const clock = new Intl.DateTimeFormat([], { hour: 'numeric', minute: '2-digit' });
function messagesHtml(c, msgs) {
  const today = new Date().setHours(0, 0, 0, 0);
  let day, index = 0;
  return runs(msgs).map(r => {
    const date = new Date(r.day), change = day !== r.day;
    day = r.day;
    const stamp = change ? `<div class="chat-day">${day === today ? 'Today' : esc(date.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' }))}</div>` : '';
    return `${stamp}<div class="run${r.mine ? ' mine' : ''}">
      ${r.mine ? '' : X.avatar(r.from)}<div class="run-body"><div class="run-head"><b dir="auto">${esc(r.from)}</b><time title="${esc(X.fullDate(r.time))}">${esc(clock.format(r.time))}</time></div>
      ${r.msgs.map(m => {
        const threaded = m.thread && c.kind === 'SPACE' && canSend(c);
        return `<div class="bubble"${threaded ? ` data-thread="${esc(m.thread)}"` : ''}><span class="chat-text" dir="auto">${linkify(m.text)}</span>${m.edited ? '<span class="edited">Edited</span>' : ''}${attsHtml(m, index++)}${threaded ? button('reply', 'Reply in thread', 'data-reply-in') : ''}</div>`;
      }).join('')}</div></div>`;
  }).join('');
}

async function showMessages(c) {
  const seq = ++H.seq, box = $('#chatConv .conv-msgs');
  const loading = setTimeout(() => { if (!box.hasChildNodes()) box.innerHTML = skeleton; }, 150);
  try {
    const msgs = await invoke('chat_messages', space(c));
    if (seq !== H.seq) return;
    box.innerHTML = msgs.length ? messagesHtml(c, msgs) : '<div class="empty-state"><strong>No messages yet</strong>Send the first message below.</div>';
    box.scrollTop = box.scrollHeight;
    for (const b of box.querySelectorAll('[data-cpic]')) {
      const [mi, ai] = b.dataset.cpic.split(':'), a = chatAtt(msgs[mi].attachments[ai]);
      const img = b.querySelector('img');
      X.lazyPic(img, async () => {
        const pic = await picture(c, a, true);
        if (box.scrollHeight - box.scrollTop - box.clientHeight < 60) img.onload = () => { box.scrollTop = box.scrollHeight; };
        return pic;
      }, () => { b.classList.add('big'); b.textContent = a.name; });
    }
    box.onclick = e => {
      const pic = e.target.closest('[data-cpic]');
      if (pic) {
        const [mi, ai] = pic.dataset.cpic.split(':').map(Number);
        const attachments = msgs[mi].attachments.map(chatAtt), pictures = attachments.filter(a => a.image);
        return lightbox(c, pictures, pictures.indexOf(attachments[ai]));
      }
      const b = e.target.closest('[data-thread]');
      if (b && !e.target.closest('a') && !window.getSelection()?.toString()) setThread(b.dataset.thread, b.querySelector('.chat-text').textContent.trim().slice(0, 60) || 'Attachment');
    };
  } catch (e) {
    if (seq !== H.seq) return;
    plainError(e, 'load messages');
    box.innerHTML = '<div class="empty-state"><strong>Couldn’t load messages</strong><button class="btn" type="button">Try again</button></div>';
    box.querySelector('button').onclick = () => showMessages(c);
  } finally { clearTimeout(loading); }
}

function attsHtml(m, mi) {
  return (m.attachments || []).map((raw, ai) => {
    const a = chatAtt(raw), name = esc(a.name);
    if (a.image) return `<button type="button" class="chat-pic" data-cpic="${mi}:${ai}" aria-label="View ${name}" data-tip="View ${name}"><img alt="${name}"></button>`;
    return `<div class="att-note">${icon('clip')}${a.link ? `<a href="${esc(a.link)}" target="_blank" rel="noopener noreferrer">${name}</a>` : name}</div>`;
  }).join('');
}
const picture = (c, a, thumb) => X.pic(`chat|${c.account}|${a.resource}`, () => invoke('chat_media', { account: c.account, resource: a.resource, thumb }), a.mime);

function lightbox(c, pictures, index) {
  const box = document.createElement('div'); box.id = 'lightbox'; box.className = 'lightbox';
  box.innerHTML = `<div role="dialog" aria-modal="true" aria-label="Pictures">
    <header class="lb-bar"><span class="lb-name" aria-live="polite"></span><span class="lb-link"></span>
      <button class="btn" type="button" data-lb-save disabled>${icon('dl')}Save</button>${button('x', 'Close', 'data-lb-close', 'Esc')}</header>
    <div class="lb-img"></div>
    ${pictures.length > 1 ? `<div class="lb-nav">${button('chat-prev', 'Previous picture', 'data-lb-prev', 'Left')}
      <span aria-live="polite"></span>${button('chat-next', 'Next picture', 'data-lb-next', 'Right')}</div>` : ''}</div>`;
  document.body.append(box);
  const restoreFocus = trapSheet(box);
  const stage = box.querySelector('.lb-img'), save = box.querySelector('[data-lb-save]');
  let seq = 0, url, blob;
  const release = () => { if (url) URL.revokeObjectURL(url); url = blob = null; };
  const show = async delta => {
    const request = ++seq;
    index = (index + delta + pictures.length) % pictures.length;
    const a = pictures[index];
    release(); save.disabled = true;
    box.querySelector('.lb-name').textContent = a.name;
    box.querySelector('.lb-link').innerHTML = a.link ? `<a class="icon-btn" aria-label="Open in browser" data-tip="Open in browser" href="${esc(a.link)}" target="_blank" rel="noopener noreferrer">${icon('ext')}</a>` : '';
    if (pictures.length > 1) box.querySelector('.lb-nav span').textContent = `${index + 1} of ${pictures.length}`;
    stage.replaceChildren();
    const loading = setTimeout(() => { if (request === seq) stage.innerHTML = skeleton; }, 150);
    try {
      const p = await picture(c, a, false);
      if (request !== seq) return;
      blob = p.blob; url = URL.createObjectURL(blob); save.disabled = false;
      const img = new Image(); img.alt = a.name;
      img.onerror = () => { if (request === seq) stage.textContent = 'Can’t display this picture. Save it to view it on your device.'; };
      img.src = url; stage.replaceChildren(img);
    } catch (e) {
      if (request === seq) {
        stage.textContent = a.link ? 'Try opening this picture in your browser.' : 'This picture couldn’t be loaded.';
        plainError(e, 'load this picture');
      }
    }
    finally { clearTimeout(loading); }
  };
  save.onclick = async () => {
    const name = pictures[index].name;
    if (touch() && navigator.canShare) {
      const files = [new File([blob], name, { type: blob.type })];
      if (navigator.canShare({ files })) {
        try { await navigator.share({ files }); return; } catch (e) { if (e.name === 'AbortError') return; }
      }
    }
    const link = document.createElement('a'); link.href = url; link.download = name; box.append(link); link.click(); link.remove();
  };
  const close = () => {
    seq++; release(); document.removeEventListener('keydown', keys, true);
    box.remove(); restoreFocus();
  };
  const keys = e => {
    e.stopPropagation();
    if (e.key === 'Escape') { e.preventDefault(); close(); }
    else if (pictures.length > 1 && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) { e.preventDefault(); show(e.key === 'ArrowLeft' ? -1 : 1); }
  };
  document.addEventListener('keydown', keys, true);
  box.onclick = e => {
    if (e.target === box || e.target === stage || e.target.closest('[data-lb-close]')) close();
    else if (e.target.closest('[data-lb-prev]')) show(-1);
    else if (e.target.closest('[data-lb-next]')) show(1);
  };
  box.querySelector('[data-lb-close]').focus(); show(0);
}

function update(c, patch) {
  Object.assign(c, patch);
  const current = H.list.find(x => same(x, c));
  if (current && current !== c) Object.assign(current, patch);
  badge(); renderList();
}
export async function toggle(c, flag) {
  c ||= H.sel; if (!c) return;
  await once(`${flag} ${c.account} ${c.name}`, async () => {
    const on = !c[flag];
    try { await invoke('chat_mark', { ...space(c), flag, on }); }
    catch (e) { plainError(e, 'update this chat'); return; }
    update(c, { [flag]: on });
    const verb = flag === 'muted' ? (on ? 'Muted' : 'Unmuted') : (on ? 'Starred' : 'Unstarred');
    X.toast(`${verb} ${esc(c.title)}`, 2500);
  });
}

export async function askAllow(account, feature) {
  if (await ask({ title: `Sign in again to ${feature}?`, text: `Choose ${account} in Google and allow chat access. Your mail and settings stay the same.`, yes: 'Sign in again', no: 'Not now' })) turnOn(account);
}
function fail(e, account, feature) {
  if (needMore(e)) return askAllow(account, feature);
  plainError(e, feature);
}
export async function markRead(c, read, quiet = false) {
  c ||= H.sel; if (!c) return;
  read ??= !!c.unread;
  try {
    await invoke('chat_read', { ...space(c), read });
    update(c, { unread: !read });
    if (!quiet) X.toast(read ? 'Marked read' : 'Marked unread', 1500);
  } catch (e) { if (!quiet) fail(e, c.account, read ? 'mark chats read' : 'mark chats unread'); }
}
async function allRead() {
  const list = H.visible.filter(c => c.unread);
  if (!list.length) return;
  X.toast(`Marking ${list.length} read…`, 0);
  let problem;
  for (const c of list) {
    try { await invoke('chat_read', { ...space(c), read: true }); c.unread = false; }
    catch (e) { problem = { error: e, account: c.account }; }
  }
  badge(); renderList();
  if (problem) { X.toast('', 1); fail(problem.error, problem.account, 'mark chats read'); }
  else X.toast(`Marked ${list.length} read`, 2000);
}

function chatForm(id, title, content, submit) {
  const box = document.createElement('div');
  box.id = id; box.className = 'modal-bg chat-dialog';
  box.innerHTML = `<form class="dialog chat-new" role="dialog" aria-modal="true" aria-label="${title}">
    <header class="sheet-head"><h2>${title}</h2>${button('x', 'Close', 'data-cn="no"', 'Esc')}</header>
    ${content}<div class="dialog-acts"><button type="button" class="btn quiet" data-cn="no">Cancel</button><button class="btn" type="submit">${submit}</button></div></form>`;
  document.body.append(box);
  const f = box.querySelector('form'), restoreFocus = trapSheet(box);
  const close = () => {
    document.removeEventListener('keydown', escape, true); box.remove(); $('#suggest').hidden = true;
    restoreFocus();
  };
  const escape = e => {
    if (e.key === 'Escape' && $('#suggest').hidden) { e.preventDefault(); e.stopPropagation(); close(); }
  };
  document.addEventListener('keydown', escape, true);
  box.onkeydown = e => e.stopPropagation();
  box.onclick = e => { if (e.target === box || e.target.closest('[data-cn=no]')) close(); };
  dragSheet(f, close);
  return { f, close };
}

export function pickGroup(c, anchor) {
  c ||= H.sel; if (!c) return;
  const set = async group => {
    try { await invoke('chat_group', { ...space(c), group }); }
    catch (e) { plainError(e, 'change the chat group'); return false; }
    update(c, { group: group || null });
    X.toast(group ? `Added to ${esc(group)}` : 'Removed from group', 1500);
    return true;
  };
  const create = () => {
    const { f, close } = chatForm('chatGroupMenu', 'New group', '<label>Group name<input class="field" name="group" maxlength="40" required></label>', 'Create group');
    f.group.focus();
    f.onsubmit = e => { e.preventDefault(); const g = f.group.value.trim(); if (g) once(`new chat group ${c.account} ${c.name}`, async () => { if (await set(g)) close(); }); };
  };
  const items = groupNames(H.list).map(g => ({ label: g, checked: c.group === g, run: () => set(g) }));
  if (items.length) items.push(null);
  items.push({ icon: 'plus', label: 'New group…', run: create });
  if (c.group) items.push({ label: 'Remove from group', icon: 'x', run: () => set('') });
  openMenu(phone() || touch() ? $('#chatConv [data-cmore]') : anchor, items, { title: 'Group chat' });
}

// Software keyboards keep Return for a new line. Hardware keyboards send on Enter.
function sendKeys(e) {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && (!touch() || e.metaKey || e.ctrlKey)) {
    e.preventDefault(); e.stopPropagation(); e.currentTarget.form.requestSubmit();
  }
}
function sendState(form, text) {
  const send = form.querySelector('[type=submit]'), ready = !!text.value.trim();
  send.disabled = !ready || !!form.dataset.busy; send.classList.toggle('primary', ready);
  send.setAttribute('aria-busy', String(!!form.dataset.busy));
}

export function newChat() {
  const on = H.status.filter(s => s.chat);
  if (!on.length) return X.toast('Turn on Google Chat or connect Slack first.', 4000);
  const { f, close } = chatForm('chatNewBox', 'New chat', `
    <label>From<select class="field" name="account">${on.map(s => `<option value="${esc(s.email)}">${esc(accountName(s.email, s.name))}${s.full ? '' : ' (needs permission)'}</option>`).join('')}</select></label>
    <label>To<input class="field" name="to" id="chatNewTo" autocomplete="off" placeholder="Names or addresses, separated by commas"></label>
    <div class="cn-people" hidden></div>
    <label>Message<textarea class="field" name="text" rows="3" data-tip="Enter sends. Shift+Enter starts a new line."></textarea></label>
    <div class="hint">Add more than one person to start a group chat.</div>`, 'Send');
  const to = f.to, ppl = f.querySelector('.cn-people');
  X.wireSuggest(to);
  let t = 0;
  const suggest = () => {
    clearTimeout(t); ppl.hidden = true;
    const q = to.value.split(',').pop().trim(), account = f.account.value;
    if (q.length < 2) return;
    t = setTimeout(async () => {
      const list = await invoke('chat_people', { account, q }).catch(() => []);
      if (account !== f.account.value || q !== to.value.split(',').pop().trim()) return;
      ppl.hidden = !list.length;
      ppl.innerHTML = list.map(p => `<button type="button" data-p="${esc(p.email)}">${esc(p.name)} <span>${esc(p.email)}</span></button>`).join('');
    }, 250);
  };
  to.oninput = f.account.onchange = suggest;
  ppl.onclick = e => {
    const b = e.target.closest('[data-p]'); if (!b) return;
    const parts = to.value.split(','); parts.pop();
    to.value = [...parts.map(x => x.trim()).filter(Boolean), b.dataset.p].join(', ') + ', ';
    ppl.hidden = true; to.focus();
  };
  f.text.onkeydown = sendKeys;
  f.text.oninput = () => sendState(f, f.text);
  f.onsubmit = async e => {
    e.preventDefault(); if (f.dataset.busy) return;
    const emails = [...to.value.matchAll(/[^\s<>,;"]+@[^\s<>,;"]+/g)].map(m => m[0]);
    if (!emails.length) return X.toast('Add at least one address.', 3000);
    if (!f.text.value.trim()) return X.toast('Write a message first.', 3000);
    const account = f.account.value;
    f.dataset.busy = '1'; sendState(f, f.text);
    try {
      const name = await invoke('chat_start', { account, emails, text: f.text.value });
      if (!f.isConnected) return load();
      close(); await load();
      open(H.list.find(c => c.name === name && c.account === account));
      X.toast('Sent', 1500);
    } catch (err) {
      delete f.dataset.busy; sendState(f, f.text);
      plainError(err, 'start this chat', needMore(err) && { next: 'Sign in again and allow chat access.', label: 'Sign in', run: () => turnOn(account) });
    }
  };
  sendState(f, f.text); to.focus();
}

function replyBox(c) {
  if (!canSend(c)) return `<div class="conv-reply off"><span>Allow replies for ${esc(c.account)}.</span><button class="btn" data-chat-on="${esc(c.account)}">Sign in again</button></div>`;
  return `<form class="conv-reply"><div class="reply-thread" hidden><span></span>${button('x', 'Send as a new message', 'data-clear-thread')}</div>
    <textarea class="field" rows="1" placeholder="Reply to ${esc(c.title)}" aria-label="Reply" data-tip="Enter sends. Shift+Enter starts a new line." data-key="r"></textarea>
    <button class="btn" type="submit" disabled>Send</button></form>`;
}
function setThread(thread, label) {
  const f = $('#chatConv form.conv-reply'); if (!f) return;
  f.draftRevision++;
  f.dataset.thread = thread || '';
  const t = f.querySelector('.reply-thread'); t.hidden = !thread;
  t.querySelector('span').textContent = thread ? `Reply in thread: ${label}` : '';
  f.querySelector('textarea').focus();
}
// The reply can grow by several lines and include a thread destination.
const replySize = new ResizeObserver(([entry]) => {
  const height = entry.borderBoxSize?.[0]?.blockSize ?? entry.target.offsetHeight;
  if (height) document.body.style.setProperty('--chat-foot', `${height}px`);
});
function wireReply(pane, c) {
  const f = pane.querySelector('.conv-reply');
  replySize.disconnect(); replySize.observe(f, { box: 'border-box' });
  if (!f.matches('form')) return;
  f.draftRevision = 0;
  const ta = f.querySelector('textarea');
  const grow = () => {
    ta.style.height = 'auto'; ta.style.height = ta.scrollHeight + 2 + 'px';
    sendState(f, ta);
  };
  ta.oninput = () => { f.draftRevision++; grow(); };
  ta.onkeydown = e => {
    if (e.key === 'Escape') { e.stopPropagation(); ta.blur(); }
    else sendKeys(e);
  };
  f.querySelector('[data-clear-thread]').onclick = () => setThread('');
  f.onsubmit = async e => {
    e.preventDefault();
    if (!ta.value.trim() || f.dataset.busy) return;
    const sent = { text: ta.value, thread: f.dataset.thread || null, revision: f.draftRevision };
    f.dataset.busy = '1'; sendState(f, ta);
    try {
      await invoke('chat_send', { ...space(c), text: sent.text, thread: sent.thread });
      if (f.isConnected) {
        if (replyUnchanged(sent, ta.value, f.dataset.thread || null, f.draftRevision)) {
          ta.value = ''; grow(); setThread('');
        }
        showMessages(c);
      }
      await load();
    } catch (err) { fail(err, c.account, 'reply to chats'); }
    finally { delete f.dataset.busy; sendState(f, ta); }
  };
}
export function reply() {
  const ta = $('#chatConv form.conv-reply textarea'); if (!ta) return false;
  ta.focus(); return true;
}
export function step(d) {
  if (!H.visible.length) return;
  const at = H.visible.indexOf(H.sel);
  const i = Math.max(0, Math.min(H.visible.length - 1, at < 0 ? 0 : at + d));
  $(`#chatList [data-chat="${i}"]`)?.scrollIntoView({ block: 'nearest' });
  if (i !== at) open(H.visible[i]);
}

// Google Chat lives with its account in Settings. Slack workspaces are independent.
export async function renderSettings() {
  const box = $('#setSlack'); if (!box) return;
  try { H.status = await invoke('chat_status'); }
  catch (e) {
    box.innerHTML = '<p class="hint warn">Could not load workspaces.</p>';
    plainError(e, 'load Slack workspaces', renderSettings); return;
  }
  const teams = H.status.filter(s => s.slack);
  box.innerHTML = teams.map(s => `<div class="cal-row"><span>${esc(s.name || s.email)}</span>
    <span class="hint ${s.error ? 'warn' : 'ok'}">${s.error ? 'Could not sync' : 'On, can reply'}</span><button class="btn" type="button" data-slack-off="${esc(s.email.slice(6))}">Disconnect</button></div>`).join('')
    + `<form class="cal-row slack-add"><label class="label">${teams.length ? 'Another workspace' : 'Slack user OAuth token'}<input class="field" type="password" name="tok" autocomplete="off" spellcheck="false" placeholder="User OAuth token" required></label><button class="btn">Connect</button></form>`;
  box.onclick = async e => {
    const b = e.target.closest('[data-slack-off]'); if (!b) return;
    if (!await ask({ title: 'Disconnect this workspace?', text: 'It will stop appearing in Mailview. Nothing changes in Slack.', yes: 'Disconnect', danger: true })) return;
    try { await invoke('slack_disconnect', { team: b.dataset.slackOff }); } catch (e) { plainError(e, 'disconnect this workspace'); }
    await renderSettings(); load();
  };
  box.querySelector('.slack-add').onsubmit = async e => {
    e.preventDefault();
    const f = e.currentTarget, token = f.tok.value.trim();
    f.tok.value = ''; if (!token) return;
    f.querySelector('button').disabled = true;
    X.toast('Checking the token with Slack…', 0);
    try {
      const t = await invoke('slack_connect', { token });
      X.toast(`Slack ${esc(t.name || '')} is on. Loading chats…`, 4000);
    } catch (err) { plainError(err, 'connect Slack'); }
    await renderSettings(); load();
  };
}
