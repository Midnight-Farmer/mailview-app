// Local appearance, mailbox settings, access and integrations.
import * as Cal from './calendar.js';
import * as Chats from './chats.js';
import {
  $, P, S, accountColor, applyPrefs, applyPrefsLight, esc, fullDate, has, imgAllow, invoke, isNight,
  narrow, once, phone, setPref, store, toast, toastOffer,
} from './state.js';
import { addAccount, isHidden, removeAccount, renderTabs } from './shell.js';
import { load } from './list.js';
import { show } from './thread.js';
import { getSendAs } from './composer.js';
import { ask, icon } from './widgets.js';
import { openOverlay, plainError } from './actions.js';

export let CONF = {};
export let settingsReady = null; // Hidden accounts must be known before the first list.

export const sections = [
  ['appearance', 'Appearance', 'moon'], ['reading', 'Reading', 'eye'], ['mail', 'Mail', 'mail'],
  ['notifications', 'Notifications', 'bell'], ['accounts', 'Accounts', 'inbox'], ['sorting', 'Sorting', 'sorter'],
  ['people', 'People notes', 'user'], ['slack', 'Slack', 'chat'], ['devices', 'Devices', 'set-device'],
  ['agents', 'Agents', 'set-terminal'],
];
function summaries() {
  const values = {
    appearance: { night: 'Night', light: 'Light', system: 'System' }[P.theme],
    reading: P.images === 'load' ? 'Load images' : 'Hide images',
    notifications: { vip: 'VIPs only', all: 'All new mail', off: 'Off' }[CONF.notify || 'vip'],
    accounts: S.accounts.length, sorting: CONF.sort?.enabled ? 'On' : 'Off', people: CONF.vaultPeople ? 'On' : '',
  };
  for (const b of $('#settingsNav').children) b.querySelector('small').textContent = values[b.dataset.section] ?? '';
}
function selectSection(id, focus = true) {
  const section = sections.find(([k]) => k === id);
  const box = $('#settings');
  box.toggleAttribute('data-detail', !!section);
  $('.set-index').hidden = phone() && !!section;
  $('#settingsBack').hidden = !phone() || !section;
  $('#settingsTitle').textContent = section?.[1] || 'Settings';
  for (const page of box.querySelectorAll('[data-page]')) page.hidden = page.dataset.page !== id;
  for (const b of $('#settingsNav').children) {
    if (b.dataset.section === id) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  }
  $('.set-content').scrollTop = 0;
  if (focus && section) $('#settingsTitle').focus({ preventScroll: true });
  if (id === 'accounts') renderAccounts();
  if (id === 'slack') {
    if (window.MAILVIEW_REMOTE) $('#setSlack').textContent = 'Connect or disconnect workspaces on the host computer.';
    else Chats.renderSettings();
  }
  if (id === 'devices') renderDevices();
  if (id === 'agents') renderCommand();
}
export function settingsBack() {
  if (!phone() || $('#settings').hidden || !$('#settings').hasAttribute('data-detail')) return false;
  const old = $('#settingsNav [aria-current]');
  selectSection(null);
  old?.focus();
  return true;
}
let visit = 0;
export async function openSettings(section) {
  const current = ++visit;
  openOverlay($('#settings'));
  applyPrefs(); renderAllow(); renderConf();
  selectSection(sections.some(([id]) => id === section) ? section : phone() ? null : 'appearance', false);
  (phone() ? $('#settingsTitle') : $('#settingsNav [aria-current]')).focus({ preventScroll: true });
  $('#setSigFrom').disabled = $('#setSig').disabled = $('#setSigSave').disabled = true;
  const addresses = Promise.all(S.accounts.map(a => getSendAs(a.email).catch(() => [])));
  try {
    const conf = await invoke('get_settings');
    if (current !== visit) return;
    CONF = conf; renderConf();
  } catch (err) { plainError(err, 'load your settings'); }
  const opts = (await addresses).flat();
  if (current !== visit) return;
  $('#setSigFrom').innerHTML = opts.map(o => `<option>${esc(o.email)}</option>`).join('') || '<option value="">No sending addresses</option>';
  $('#setSigFrom').disabled = $('#setSig').disabled = $('#setSigSave').disabled = !opts.length;
  showSig();
}
function saved(row, text = 'Saved') {
  if (!row || $('#settings').hidden) return;
  const status = row.querySelector('.set-saved');
  if (!status) return;
  clearTimeout(status.timer); status.textContent = text;
  status.timer = setTimeout(() => { status.textContent = ''; }, 1800);
}
function chips(list, name, empty) {
  return (list || []).map(x => `<span class="chip">${esc(x)}<button class="icon-btn" ${name ? `data-unlist="${name}:${esc(x)}"` : `data-unallow="${esc(x)}"`} aria-label="Remove ${esc(x)}" data-tip="Remove">${icon('x')}</button></span>`).join('') || `<span class="hint">${empty}</span>`;
}
function renderAllow() { $('#imgAllow').innerHTML = chips(imgAllow(), '', 'No exceptions.'); }
const checkMark = () => `<span class="label-check" aria-hidden="true">${icon('done')}</span>`;
// A field saves when it loses the focus, so this can run between a press and its release.
// Buttons that did not change must stay, or the press is lost.
function fill(box, html) {
  if (box.shown === html && [...box.querySelectorAll('input')].every(x => x.checked === x.defaultChecked)) return;
  box.shown = box.innerHTML = html;
}
function renderConf() {
  summaries();
  for (const seg of document.querySelectorAll('#settings [data-conf]')) {
    const value = seg.dataset.conf === 'notify' ? CONF.notify || 'vip' : String(!!CONF[seg.dataset.conf]);
    for (const b of seg.children) b.setAttribute('aria-pressed', String(value === b.dataset.v));
  }
  for (const [id, value] of [['#setWait', CONF.waitingDays ?? 3], ['#setVault', CONF.vaultPeople || '']]) {
    if (document.activeElement !== $(id)) $(id).value = value;
  }
  const splits = $('#setSplits');
  if (document.activeElement !== splits) splits.defaultValue = splits.value = (CONF.splits || []).join(', ');
  fill($('#setVip'), chips(CONF.vip, 'vip', 'No VIPs yet.'));
  fill($('#setBlocked'), chips(CONF.blocked, 'blocked', 'No blocked senders.'));
  fill($('#setHide'), S.accounts.map(a => `<label class="chk"><input type="checkbox" data-hideset="${esc(a.email)}"${isHidden(a.email) ? ' checked' : ''}>${checkMark()}${esc(a.email)}</label>`).join('') || '<span class="hint">No accounts.</span>');
  renderSort();
}
function showSig() { $('#setSig').value = CONF.replySignatures?.[$('#setSigFrom').value] || ''; }

// The host merges object fields. Arrays replace, so rebase a list edit on a fresh read
// inside the queue, after the preceding edit has reached the host.
let writes = Promise.resolve();
function saveConf(patch, row, message) {
  writes = writes.then(async () => {
    let ok = false;
    try {
      const fresh = typeof patch === 'function' ? await invoke('get_settings') : null;
      const changes = fresh ? patch(fresh) : patch;
      CONF = changes ? await invoke('set_settings', { patch: changes }) : fresh;
      S.sendAs = {};
      if (row) saved(row); else if (message) toast(message);
      ok = true;
    } catch (err) { plainError(err, 'save this setting'); }
    if (!$('#settings').hidden) {
      const focused = document.activeElement;
      const group = focused.closest('#setHide, #setSortAccts');
      const index = group && [...group.querySelectorAll('input')].indexOf(focused);
      renderConf();
      if (group) group.querySelectorAll('input')[index]?.focus({ preventScroll: true });
    }
    return ok;
  });
  return writes;
}
function changeAddress(key, email, add, row, message) {
  const address = email.toLowerCase();
  return saveConf(fresh => {
    const list = fresh[key] || [];
    const matches = x => x.toLowerCase() === address;
    if (list.some(matches) === add) return null;
    const next = add ? [...list, address] : list.filter(x => !matches(x));
    return { [key]: next.length ? next : null };
  }, row, message);
}
export async function toggleHidden(email, row, hide = !isHidden(email)) {
  await changeAddress('hideFromAll', email, hide, row, hide
    ? `${esc(email)} is hidden from All inboxes. Search still finds it.`
    : `${esc(email)} is back in All inboxes.`);
  renderTabs(); load(true);
}

function saveSplits(field, row) {
  const parse = text => new Set(text.split(',').map(x => x.trim()).filter(Boolean));
  const before = parse(field.defaultValue), edited = parse(field.value);
  field.defaultValue = field.value;
  return saveConf(({ splits = [] }) => {
    // A removal or append keeps the host's order. A deliberate reorder keeps
    // concurrent additions, without resurrecting labels removed elsewhere.
    const current = new Set(splits), desired = [...edited];
    const reorder = [...before].filter(x => edited.has(x)).some((x, i) => desired[i] !== x);
    const primary = reorder ? edited : current, other = reorder ? current : edited;
    const next = [...primary].filter(x => !before.has(x) || other.has(x));
    for (const x of other) if (!before.has(x) && !primary.has(x)) next.push(x);
    return { splits: next.length ? next : null };
  }, row).then(async () => {
    try { S.splits = await invoke('splits'); renderTabs(); } catch (err) { plainError(err, 'reload your splits'); }
  });
}

async function renderAccounts() {
  const host = window.MAILVIEW_REMOTE;
  const box = $('#setChat');
  $('#settingsAdd').hidden = !!host;
  $('#accessHint').textContent = host ? 'Manage accounts and access on the host computer.' : 'Turn on access by signing in again in your browser.';
  const current = visit;
  box.setAttribute('aria-busy', 'true');
  const [cal, chat] = await Promise.all([Cal.calStatus(true), invoke('chat_status').catch(() => [])]);
  if (current !== visit) return;
  box.removeAttribute('aria-busy');
  box.innerHTML = S.accounts.map(a => {
    const email = esc(a.email), c = cal.find(s => s.email === a.email), h = chat.find(s => s.email === a.email && !s.slack);
    const on = [];
    const access = (name, available, action, error = '') => available && !error && !action ? (on.push(name), '') : `<div class="access-line"><span>${name}</span><span class="hint ${error ? 'warn' : available ? 'ok' : ''}">${esc(error || (available == null ? 'Unavailable' : available ? 'On' : 'Off'))}</span>${action && !host ? `<button class="btn" ${action}="${email}" aria-label="Turn on ${name} for ${email}">Turn on</button>` : ''}</div>`;
    const issue = S.accountStatus?.[a.email];
    const lines = access('Mail', true, null, issue) + access('Calendar', c?.calendar, !c?.calendar && 'data-cal-on')
      + access('Google Chat', h?.chat, (!h?.chat || !h.send || h.error) && 'data-chat-on', h?.error || (h?.chat && !h.send ? 'Read only' : ''));
    return `<div class="set-row wide account-access"><div class="account-name"><i style="background:${esc(accountColor(a.email))}"></i><strong>${email}</strong>${host ? '' : `<button class="btn quiet" data-rm="${email}" aria-label="Remove ${email}">Remove</button>`}</div>
      ${on.length ? `<p class="hint">${on.join(', ')} on</p>` : ''}${lines}</div>`;
  }).join('') || '<p class="hint">No connected accounts.</p>';
}
async function changeAccess(b) {
  if (b.disabled) return;
  b.disabled = true;
  try {
    if (b.id === 'settingsAdd') await addAccount();
    else if (b.dataset.rm) { b.disabled = false; if (!await removeAccount(b.dataset.rm)) return; }
    else if (b.dataset.calOn) await Cal.turnOn(b.dataset.calOn);
    else await Chats.turnOn(b.dataset.chatOn);
    if ($('#settings').hidden) return;
    if (b.dataset.calOn || b.dataset.chatOn) {
      await renderAccounts();
      if (!$('#settings').hidden && !b.isConnected && !$('#setCal').closest('section').hidden) $('#settingsTitle').focus();
    } else if (!$('#setCal').closest('section').hidden) await openSettings('accounts');
  } finally { b.disabled = false; }
}
async function renderCommand() {
  const cmd = $('#mcpCmd'); $('#mcpCopy').disabled = true;
  try { cmd.textContent = await invoke('mcp_command'); $('#mcpCopy').disabled = false; }
  catch (err) { cmd.textContent = 'Command unavailable.'; plainError(err, 'load the agent command'); }
}
async function renderDevices(code) {
  const box = $('#setDevices');
  if (window.MAILVIEW_REMOTE) {
    const host = location.hostname;
    const loopback = host === 'localhost' || host === '[::1]' || /^127(?:\.\d+){3}$/.test(host);
    const name = /^[\d.]+$/.test(host) || host.startsWith('[') ? host : host.split('.')[0];
    $('#devHint').textContent = loopback ? 'This computer is the host. Manage devices in the Mac app.' : `Paired with ${name || 'the host Mac'}. Manage devices there.`;
    return;
  }
  let st, standby;
  try { [st, standby] = await Promise.all([invoke('remote_status'), invoke('standby_status')]); }
  catch (err) { box.replaceChildren(); plainError(err, 'load your devices', () => renderDevices()); return; }
  if (st.error) { box.textContent = st.error; return; }
  if (!st.on) { box.innerHTML = '<p class="hint">Off (<code>"remote": false</code> in config.json).</p>'; return; }
  box.innerHTML = `<div class="access-line">Address <code class="dev-url">${esc(st.url || `Tailscale is not running. Local port ${st.port}.`)}</code></div>
    ${st.accountError ? `<p class="hint warn" role="status">${esc(st.accountError)}</p>` : ''}
    ${st.blocked ? `<p class="hint warn" role="status">At ${esc(fullDate(st.blocked.at))}, ${esc(st.blocked.login)} entered the fifth wrong code and ended pairing.</p>` : ''}
    ${code ? `<div class="dev-code"><b>${esc(code.code.replace(/(\d{3})(\d{3})/, '$1 $2'))}</b><span class="hint">Enter this code once on the other device before ${new Date(code.expires).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.</span></div>` : ''}
    ${st.devices.map(d => `<div class="access-line"><span class="grow">${esc(d.name)}<small>${esc(d.login)} · Paired ${esc(fullDate(d.created))} · Last used ${esc(fullDate(d.seen))}</small>${d.old ? '<small class="warn">Not updated. Open Mailview on this device once, or remove it.</small>' : ''}</span><button class="btn" data-unpair="${esc(d.id)}">Remove</button></div>`).join('') || '<p class="hint">No paired devices.</p>'}
    <button class="btn" id="devPair">Pair a device</button>`;
  if (!standby.supported) return;
  box.insertAdjacentHTML('beforeend', `<label class="chk"><input type="checkbox" role="switch" id="setStandby" aria-describedby="standbyHint standbyState" ${standby.on ? 'checked' : ''}>${checkMark()}Keep phone mail on when nobody is logged in</label>
    <small id="standbyHint">This Mac keeps syncing after logout, but you must sign in once after a restart.</small>
    <small id="standbyState" role="status">${standby.on ? `Standby: ${esc(standby.status)}` : ''}</small>`);
}
async function changeStandby(field) {
  field.disabled = true;
  try {
    const state = await invoke('set_standby', { on: field.checked });
    field.checked = state.on;
    if (field.isConnected) $('#standbyState').textContent = `Standby: ${state.status}`;
  } catch (err) {
    field.checked = !field.checked;
    plainError(err, 'change standby');
  } finally { field.disabled = false; }
}
// Mirror the sorter's case-insensitive account lookup, including when saving a switch.
function sortAccountKey(accounts, email) {
  if (!accounts || Object.hasOwn(accounts, email)) return email;
  return Object.keys(accounts).find(k => k.toLowerCase() === email.toLowerCase()) || email;
}
function renderSort() {
  const s = CONF.sort || {};
  for (const seg of document.querySelectorAll('#setSort [data-sort]')) {
    const k = seg.dataset.sort;
    const value = k === 'enabled' ? String(!!s.enabled) : k === 'host' ? String(!!CONF.sortHost) : s.backend || 'off';
    for (const b of seg.children) b.setAttribute('aria-pressed', String(value === b.dataset.v));
  }
  const model = $('#setSortModel');
  if (document.activeElement !== model) model.value = s.model || '';
  model.placeholder = s.backend === 'claude' ? 'haiku' : 'xai/grok-4.7';
  // The core computes the same policy for preview, manual and automatic sorting.
  const policies = CONF.sortPolicies || {};
  const warning = Object.values(policies).some(p => p.invalidReceipts)
    ? '<p class="hint warn" role="status">Receipts stay in the inbox for every account: the list in config.json is not valid.</p>' : '';
  const rows = S.accounts.map(a => {
    const policy = policies[a.email];
    const keep = policy?.keep.map(name => name === 'receipts' ? 'Receipts' : name).join(', ');
    const note = policy?.invalidAccount ? '<small class="warn">Sorting paused. Check this account in config.json.</small>' : '';
    return `<div class="access-line" role="group" aria-label="${esc(a.email)}"><span class="grow">${esc(a.email)}${note}${keep ? `<small>Keep in the inbox: ${esc(keep)}</small>` : ''}</span>
      ${['rules', 'model'].map(k => `<label class="chk"><input type="checkbox" data-sort-acct="${esc(a.email)}" data-k="${k}"${policy?.[k] ? ' checked' : ''}${!policy || policy.invalidAccount ? ' disabled' : ''}>${checkMark()}${k === 'rules' ? 'Rules' : 'Model'}</label>`).join('')}</div>`;
  }).join('');
  fill($('#setSortAccts'), warning + (rows || '<span class="hint">No accounts.</span>'));
}
export function noteSortArchive(list) {
  for (const r of list) {
    if (r.sid || !has(r, 'UNREAD')) continue;
    invoke('sort_note_archive', { account: r.account, id: r.id }).then(offer => {
      if (offer?.email) toastOffer(`Always archive mail from ${esc(offer.email)}? <button type="button" data-sort-rule="${esc(offer.email)}">Yes</button>`);
    }).catch(() => {});
  }
}
async function runSortPreview() {
  const account = S.filter, box = $('#sortPreviewList');
  box.innerHTML = '<p class="hint">Looking at the inbox…</p>';
  try {
    const res = await invoke('sort_preview', { account, limit: 80 });
    const items = res.items || [];
    box.innerHTML = `${res.warning ? `<p class="hint caution">${esc(res.warning)}</p>` : ''}
      ${items.length ? `<ul class="sort-prev">${items.map(it => `<li><b>${esc(it.action)}</b> ${esc(it.category || '')} · ${esc(it.from)} · ${esc(it.subject)}</li>`).join('')}</ul>
      <button id="sortApply" class="btn" type="button">Apply changes</button>` : '<p class="hint">Nothing in the inbox to sort.</p>'}`;
    const apply = $('#sortApply');
    if (apply) apply.onclick = async () => {
      apply.disabled = true;
      try {
        const done = await invoke('sort_apply', { account, limit: 80, logPath: res.log });
        box.textContent = done.summary || `Sorted ${done.acted || 0}`; load(true);
      } catch (e) { plainError(e, 'apply the sorting changes'); apply.disabled = false; }
    };
  } catch (e) { box.replaceChildren(); plainError(e, 'preview sorting'); }
}

function changePref(key, value, row) {
  setPref(key, value); saved(row); summaries();
}
let savingSignature;
function saveSignature() {
  const address = $('#setSigFrom').value, value = $('#setSig').value.trim();
  if (!address || (savingSignature?.address === address && savingSignature.value === value)) return;
  const pending = savingSignature = { address, value };
  return saveConf({ replySignatures: { [address]: value || null } }, $('#setSig').closest('.set-row')).finally(() => {
    if (pending === savingSignature) savingSignature = null;
  });
}
function changeSetting(e) {
  const field = e.target, row = field.closest('.set-row'), value = field.value;
  if (field.dataset.hideset) return toggleHidden(field.dataset.hideset, row, field.checked);
  if (field.dataset.sortAcct) {
    const { sortAcct, k } = field.dataset;
    const address = sortAccountKey(CONF.sort?.accounts, sortAcct);
    return saveConf({ sort: { accounts: { [address]: { [k]: field.checked } } } }, row);
  }
  switch (field.id) {
    case 'setWait': return saveConf({ waitingDays: Math.max(0, Math.min(60, Math.trunc(+value) || 0)) }, row);
    case 'setSplits': return saveSplits(field, row);
    case 'setVault': return saveConf({ vaultPeople: value.trim() || null }, row);
    case 'setSortModel': return saveConf({ sort: { model: value.trim() } }, row);
    case 'accentCustom': return changePref('accent', value, row);
    case 'bgCustom': return changePref(isNight() ? 'bgNight' : 'bgLight', value, row);
    case 'setSigFrom': return showSig();
    case 'setSig': return saveSignature();
    case 'setStandby': return changeStandby(field);
  }
}
async function settingsClick(e) {
  const b = e.target.closest('button'); if (!b) return;
  const d = b.dataset, row = b.closest('.set-row');
  if (d.section) return selectSection(d.section);
  if (d.accent) return changePref('accent', d.accent, row);
  if (d.bg) return changePref(isNight() ? 'bgNight' : 'bgLight', d.bg, row);
  if (d.v) {
    const { pref, conf, sort } = b.parentElement.dataset;
    if (pref) return changePref(pref, d.v, row);
    if (conf) return saveConf({ [conf]: conf === 'autostart' ? d.v === 'true' : d.v }, row);
    if (sort === 'host') return saveConf({ sortHost: d.v === 'true' }, row);
    if (sort) return saveConf({ sort: { [sort]: sort === 'enabled' ? d.v === 'true' : d.v } }, row);
  }
  if (b.closest('[data-page="accounts"]')) return changeAccess(b);
  if (d.unallow) {
    store.set('imgAllow', imgAllow().filter(x => x !== d.unallow)); renderAllow(); saved(row);
    if (S.shown) show();
  }
  try {
    if (d.unlist) {
      const [key, ...rest] = d.unlist.split(':'), value = rest.join(':');
      if (key !== 'blocked') return changeAddress(key, value, false, row);
      await invoke('unblock', { email: value }); CONF = await invoke('get_settings'); renderConf(); saved(row);
    }
    if (b.id === 'devPair') await once('pair', async () => renderDevices(await invoke('remote_pair')));
    if (d.unpair && await ask({ title: 'Remove this device?', text: 'It will need a new code to connect again.', yes: 'Remove', danger: true })) {
      await invoke('remote_unpair', { id: d.unpair }); await renderDevices(); saved(row);
    }
    if (b.id === 'sortUndo') await once('sort undo', async () => {
      const r = await invoke('sort_undo', {}); $('#sortPreviewList').textContent = `Undone: ${r.undone || 0}`; load(true);
    });
  } catch (err) {
    const what = d.unlist ? 'unblock this sender' : d.unpair ? 'remove this device' : b.id === 'devPair' ? 'pair a device' : 'undo sorting';
    plainError(err, what);
  }
}
export function initSettings() {
  const box = $('#settings');
  $('#settingsNav').innerHTML = sections.map(([id, name, symbol]) => `<button class="btn quiet" data-section="${id}">${icon(symbol)}${name}<small></small>${icon('set-next', 'set-next')}</button>`).join('');
  for (const row of box.querySelectorAll('.set-row')) {
    row.firstElementChild.insertAdjacentHTML('beforeend', '<span class="set-saved" role="status"></span>');
    const seg = row.querySelector('.seg');
    if (seg) { seg.setAttribute('role', 'group'); seg.setAttribute('aria-label', row.firstElementChild.firstChild.textContent); }
  }
  if (window.MAILVIEW_REMOTE) {
    $('#setVault').readOnly = true;
    $('label[for="setVault"] small').textContent = 'Choose the notes folder on the host computer.';
  }
  $('#settingsBtn').addEventListener('click', () => openSettings());
  $('#settingsBack').onclick = settingsBack;
  narrow.addEventListener('change', () => {
    if (box.hidden) return;
    if (!phone() && !box.hasAttribute('data-detail')) selectSection('appearance');
    else {
      $('.set-index').hidden = phone() && box.hasAttribute('data-detail');
      $('#settingsBack').hidden = !phone() || !box.hasAttribute('data-detail');
    }
  });
  box.addEventListener('click', async e => {
    const b = e.target.closest('button'), row = b?.closest('.set-row');
    await settingsClick(e);
    // Remove takes its own button away. Keep the keyboard on the same setting, not in a field: that opens the phone keyboard.
    if (row && !b.isConnected && document.activeElement === document.body) (row.querySelector('button') || $('#settingsTitle')).focus({ preventScroll: true });
  });
  box.addEventListener('change', changeSetting);
  box.addEventListener('input', e => {
    const field = e.target;
    if (field.id === 'accentCustom') P.accent = field.value;
    else if (field.id === 'bgCustom') P[isNight() ? 'bgNight' : 'bgLight'] = field.value;
    else return;
    applyPrefsLight();
  });
  $('#vipForm').onsubmit = e => {
    e.preventDefault();
    const field = $('#setVipAdd'), value = field.value.trim().toLowerCase();
    changeAddress('vip', value, true, field.closest('.set-row')).then(ok => { if (ok && field.value.trim().toLowerCase() === value) field.value = ''; });
  };
  $('#setSigSave').onclick = () => {
    if ($('#setSig').value.trim() !== (CONF.replySignatures?.[$('#setSigFrom').value] || '')) saveSignature();
    else saved($('#setSig').closest('.set-row'));
  };
  $('#sortPreview').onclick = runSortPreview;
  $('#mcpCopy').onclick = async () => {
    try { await navigator.clipboard.writeText($('#mcpCmd').textContent); saved($('#mcpCmd').closest('.set-row'), 'Copied'); }
    catch (err) { plainError(err, 'copy the command', { next: 'Select the command and copy it.' }); }
  };
}
export function initSettingsLoad() {
  settingsReady = invoke('get_settings').then(conf => { CONF = conf; }, () => {});
}
