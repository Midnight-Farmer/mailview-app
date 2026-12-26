// Sorter changes run on the sort host. Show what it proposes before applying anything.
import { $, S, esc, fmtDate, fullDate, invoke, listen, narrow, phone, toastOffer } from './state.js';
import { setMode } from './shell.js';
import { ask, dragSheet, icon, openMenu, trapSheet } from './widgets.js';
import { plainError } from './actions.js';
import { ruleWords, labelShort, fromName, fromEmail, layerText, actionText, runTitle, runSummary, ago, movedCount, keepInstruction } from './sorter-model.js';

let X, previousFocus, releaseSheet;
const R = { open: false, tab: 'activity', data: null, err: '', seq: 0, proposal: null, proposeErr: '', busy: false, preview: null };
const tabs = [['activity', 'Activity'], ['needs', 'Needs you'], ['rules', 'Rules']];
const loading = '<div class="sr-loading" aria-label="Loading"><span class="skel"></span><span class="skel"></span></div>';

export function init(ctx) {
  X = ctx;
  document.body.insertAdjacentHTML('beforeend', `
    <div id="srScrim" class="panel-scrim" hidden></div>
    <aside id="sorter" class="sorter" hidden aria-label="Sorter">
      <header class="panel-head sheet-head">
        <div class="panel-title">Sorter<div class="hint" id="srSub"></div></div>
        <button class="icon-btn" id="srClose" type="button" aria-label="Close" data-tip="Close" data-key="Esc">${icon('x')}</button>
      </header>
      <div class="panel-scroll" id="srScroll">
        <form class="sr-tell" id="srTell" autocomplete="off">
          <label class="label" for="srText">Tell the Sorter what to do</label>
          <textarea class="field" id="srText" rows="2" maxlength="300" spellcheck="true" placeholder="Archive mail from news@example.org"></textarea>
          <div class="sr-tell-row"><span class="hint">Review the rule before you add it.</span>
            <button class="btn" id="srPropose" type="submit" disabled data-tip="Preview rule" data-key="Enter">Preview rule</button></div>
        </form>
        <div id="srProposal" aria-live="polite"></div>
        <div class="seg sr-tabs" role="group" aria-label="Sorter view" id="srTabs">${tabs.map(([id, label]) =>
          `<button type="button" data-sr-tab="${id}" aria-controls="srBody">${label}<span class="sr-n"></span></button>`).join('')}</div>
        <div id="srBody"></div>
      </div>
    </aside>`);
  const close = () => toggle(false);
  $('#srClose').onclick = $('#srScrim').onclick = close;
  dragSheet($('#sorter'), close);
  narrow.addEventListener('change', () => syncSheet());
  $('#srTell').onsubmit = e => { e.preventDefault(); propose(); };
  $('#srText').onkeydown = e => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); e.stopPropagation(); propose(); }
  };
  $('#srText').oninput = resetProposal;
  $('#srTabs').onclick = e => {
    const b = e.target.closest('[data-sr-tab]'); if (!b) return;
    R.tab = b.dataset.srTab; render();
  };
  $('#srTabs').onkeydown = e => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    e.preventDefault(); e.stopPropagation();
    const b = e.target.closest('button'), row = e.currentTarget;
    const next = e.key === 'ArrowRight' ? b.nextElementSibling || row.firstElementChild : b.previousElementSibling || row.lastElementChild;
    next.click(); next.focus();
  };
  $('#srProposal').onclick = onProposalClick;
  $('#srBody').onclick = onBodyClick;
  $('#toast').addEventListener('click', e => {
    const b = e.target.closest('[data-sr-keep]'); if (!b) return;
    const offer = b.closest('.toast-offer');
    if (offer) offer.remove(); else $('#toast').hidden = true;
    tell(keepInstruction(b.dataset.srKeep));
  });
  let timer;
  const later = () => { clearTimeout(timer); if (R.open) timer = setTimeout(() => { if (R.open) refresh(); }, 600); };
  listen('sorted', later); listen('changed', later);
}

function syncSheet(opening) {
  const panel = $('#sorter');
  if (S.mode === 'mail' && phone() && R.open) {
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
    releaseSheet ??= trapSheet(panel, { resized: !opening });
  } else if (releaseSheet) {
    panel.removeAttribute('role'); panel.removeAttribute('aria-modal');
    releaseSheet(); releaseSheet = null;
  }
}

export const isOpen = () => R.open;
export function toggle(on = !R.open) {
  if (on && S.mode !== 'mail') setMode('mail');
  if (on === R.open) return;
  R.open = on;
  if (on) { X.onOpen(); previousFocus = phone() ? null : document.activeElement; }
  $('#sorter').hidden = $('#srScrim').hidden = !on;
  syncSheet(on);
  document.body.classList.toggle('sorter-open', on);
  $('#sorterBtn')?.setAttribute('aria-pressed', String(on));
  if (on) { render(); refresh(); $('#srClose').focus({ preventScroll: true }); }
  else if (!phone() && previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
}
export function tell(text = '') {
  toggle(true);
  const t = $('#srText'); t.value = text; resetProposal();
  $('#srScroll').scrollTop = 0; t.focus(); t.setSelectionRange(text.length, text.length);
}
export function sortNow() {
  toggle(true); R.tab = 'activity'; preview();
}

async function refresh() {
  const my = ++R.seq;
  try { const d = await invoke('sorter_state'); if (my !== R.seq) return; R.data = d; R.err = ''; }
  catch (e) {
    if (my !== R.seq) return;
    R.err = 'Could not load the Sorter.';
    if (R.open) plainError(e, 'load the Sorter');
  }
  render();
}

function sub(d) {
  if (!d) return '';
  const model = d.backend === 'off' ? 'Rules only' : `Rules, then ${d.backend === 'claude' ? 'Claude' : 'pi'} ${d.model}`;
  return `${d.enabled ? 'On' : 'Off'} · ${model}`;
}

function render() {
  if (!R.open) return;
  const d = R.data, body = $('#srBody');
  $('#srSub').textContent = sub(d);
  for (const b of $('#srTabs').children) {
    const id = b.dataset.srTab;
    b.setAttribute('aria-pressed', String(R.tab === id));
    b.firstElementChild.textContent = !d || id === 'activity' ? '' : ` ${id === 'needs' ? d.needsYou.length : d.rules.length}`;
  }
  renderProposal();
  const error = R.err ? `<div class="sr-error" role="alert">${esc(R.err)}<p class="hint">Check the sort host in Settings, under Sorting.</p><button class="btn" type="button" data-sr-refresh>Try again</button></div>` : '';
  if (!d) { body.innerHTML = error || loading; return; }
  const off = d.canChange ? '' : `<div class="sr-note">${esc(d.why || 'Sorting is off.')} Turn on sorting in Settings to put mail back, undo a run or apply changes.</div>`;
  body.innerHTML = error + off + (R.tab === 'needs' ? needsHtml(d) : R.tab === 'rules' ? rulesHtml(d) : activityHtml(d));
}

function sender(it, time = '') {
  return `<span class="sr-line"><span class="sr-from" dir="auto">${esc(fromName(it.from))}</span>${time ? `<time>${esc(time)}</time>` : ''}</span>
    <span class="sr-subj" dir="auto">${esc(it.subject || '(no subject)')}</span>`;
}
function previewHtml(p, canChange) {
  if (!p) return '';
  if (p.loading) return loading;
  if (p.err) return `<div class="sr-error" role="alert">${esc(p.err)}</div>`;
  const moves = p.items.filter(it => it.action === 'archive' || it.action === 'label');
  return `<section class="sr-preview">
    ${p.warning ? `<p class="hint caution">${esc(p.warning)}</p>` : ''}
    <strong>${moves.length} to sort, ${p.items.length - moves.length} left alone.</strong> Nothing has moved yet.
    <ul class="sr-samples">${moves.map(it => `<li>${sender(it)}
      <span class="hint">${it.action === 'archive' ? 'Archive' : 'Keep'} · ${esc(labelShort(it.label))} · ${esc(layerText(it))}</span></li>`).join('')}</ul>
    <div class="sr-acts">${moves.length ? `<button class="btn" type="button" data-sr-apply ${!canChange || p.applying ? 'disabled' : ''}>Apply</button>` : ''}
      <button class="btn quiet" type="button" data-sr-unpreview ${p.applying ? 'disabled' : ''}>Close</button></div></section>`;
}
function activityHtml(d) {
  const runs = d.runs.map((run, i) => {
    const n = movedCount(run);
    return `<section class="sr-run${run.undone ? ' undone' : ''}" data-sr-run="${i}">
      <div class="sr-run-head"><h3 title="${esc(runTitle(run))}">${esc(runSummary(run))}, <time title="${esc(fullDate(run.at))}">${esc(fmtDate(run.at))}</time></h3>
        ${n ? `<button class="btn quiet" type="button" data-sr-undo="${i}" data-tip="Put the whole run back" ${d.canChange ? '' : 'disabled'}>Undo run</button>` : ''}</div>
      <ul class="sr-items">${run.items.map((it, j) => {
        const back = it.putBack || run.undone;
        const why = `${back ? 'Put back · ' : ''}${actionText(it)} · ${layerText(it)}`;
        return `<li class="sr-item${back ? ' back' : ''}">
          <button class="sr-open" type="button" data-sr-open="${i}:${j}">${sender(it)}<span class="sr-why" title="${esc(why)}">${esc(why)}</span></button>
          ${back ? '' : `<button class="btn quiet" type="button" data-sr-back="${i}:${j}" data-tip="Return to inbox and remove the label" ${d.canChange ? '' : 'disabled'}>Put back</button>`}</li>`;
      }).join('')}</ul></section>`;
  }).join('');
  return `<div class="sr-now"><button class="btn" type="button" data-sr-preview ${R.preview?.loading || R.preview?.applying ? 'disabled' : ''}>Sort inbox now</button><span class="hint">See a preview before you apply changes.</span></div>
    ${previewHtml(R.preview, d.canChange)}${runs || '<div class="empty-state sr-empty"><strong>No sorting yet</strong>Sort the inbox to see what changed.</div>'}`;
}
function needsHtml(d) {
  const now = Date.now();
  if (!d.needsYou.length) return '<div class="empty-state sr-empty"><strong>Nothing is waiting</strong>Mail marked Needs you stays in the inbox and appears here.</div>';
  return `<div class="sr-now"><span class="hint">${d.needsYou.length} waiting in the inbox</span><button class="btn" type="button" data-sr-needsview>Open as a list</button></div>
    <ul class="sr-items">${d.needsYou.map((it, i) => `<li class="sr-item${it.unread ? ' unread' : ''}">
      <button class="sr-open" type="button" data-sr-need="${i}">${sender(it, ago(it.date, now))}</button></li>`).join('')}</ul>`;
}
function rulesHtml(d) {
  if (!d.rules.length) return '<div class="empty-state sr-empty"><strong>No rules yet</strong>Describe a rule above and preview it before you add it.</div>';
  return `<p class="hint">The first matching rule wins. Keep rules come before archive rules.</p>
    <ol class="sr-rules">${d.rules.map((r, i) => `<li>
      <div class="sr-rule-t"><strong>${esc(r.name)}</strong><div>${esc(ruleWords(r))}</div></div>
      <button class="icon-btn" type="button" data-sr-rm="${i}" aria-haspopup="menu" aria-expanded="false" aria-label="Actions for ${esc(r.name)}" data-tip="Rule actions">${icon('more')}</button></li>`).join('')}</ol>`;
}
async function removeRule(i, rule) {
  if (!await ask({ title: `Remove “${rule.name}”?`, text: 'The Sorter will stop using this rule. Mail already sorted won’t change.', yes: 'Remove rule', danger: true })) return;
  try {
    const r = await invoke('sorter_remove_rule', { index: i, name: rule.name });
    R.data.rules = r.rules; render(); X.toast('Rule removed. No mail was changed.', 3000);
    ($(`[data-sr-rm="${Math.min(i, r.rules.length - 1)}"]`) || $('[data-sr-tab="rules"]')).focus();
  } catch (err) { plainError(err, 'remove this rule'); refresh(); }
}

// Editing an instruction invalidates its preview. Never apply the previous text by mistake.
function resetProposal() { R.proposal = null; R.proposeErr = ''; renderProposal(); }
function renderProposal() {
  const box = $('#srProposal'), p = R.proposal;
  $('#srPropose').disabled = !!R.busy || !$('#srText').value.trim();
  $('#srPropose').setAttribute('aria-busy', String(R.busy === 'propose'));
  $('#srText').readOnly = !!R.busy;
  if (R.busy === 'propose') { box.innerHTML = loading; return; }
  if (R.proposeErr) { box.innerHTML = `<div class="sr-error" role="alert">${esc(R.proposeErr)}</div>`; return; }
  if (!p) { box.replaceChildren(); return; }
  const r = p.rule;
  box.innerHTML = `<section class="sr-proposal">
    <h3>Preview: ${esc(r.name)}</h3>
    <p>${esc(ruleWords(r))}</p>
    <p class="hint">${r.archive ? 'Runs after the keep rules.' : 'Runs first, before other rules.'}</p>
    <p><strong>${p.count === 1 ? '1 inbox conversation matches' : `${esc(p.count)} inbox conversations match`} now.</strong> Nothing has moved yet.</p>
    ${p.samples.length ? `<ul class="sr-samples">${p.samples.map((s, i) => `<li><button type="button" class="sr-open" data-sr-sample="${i}">${sender(s)}</button></li>`).join('')}</ul>` : ''}
    <div class="sr-acts">
      <button class="btn" type="button" data-sr-add ${R.busy ? 'disabled' : ''}>Add for new mail</button>
      ${p.count ? `<button class="btn" type="button" data-sr-add-apply ${R.busy || !R.data?.canChange ? 'disabled' : ''}>Add and apply to inbox now</button>` : ''}
      <button class="btn quiet" type="button" data-sr-cancel ${R.busy ? 'disabled' : ''}>Cancel</button></div></section>`;
}
async function propose() {
  const text = $('#srText').value.trim();
  if (!text || R.busy) return;
  R.busy = 'propose'; resetProposal();
  try { R.proposal = await invoke('sorter_propose', { text }); }
  catch (e) {
    R.proposeErr = 'Could not preview this rule. Nothing changed.';
    if (R.open) plainError(e, 'preview this rule');
  }
  R.busy = false; renderProposal();
  if (R.open) $('#srProposal').scrollIntoView({ block: 'nearest' });
}
async function onProposalClick(e) {
  const p = R.proposal;
  const sample = e.target.closest('[data-sr-sample]');
  if (sample && p) return openItem(p.samples[+sample.dataset.srSample]);
  if (e.target.closest('[data-sr-cancel]')) { resetProposal(); $('#srText').focus(); return; }
  const apply = !!e.target.closest('[data-sr-add-apply]');
  if (!p || !(apply || e.target.closest('[data-sr-add]')) || R.busy) return;
  R.busy = 'add'; renderProposal();
  try {
    const res = await invoke('sorter_add_rule', { rule: p.rule, apply });
    R.proposal = null; R.preview = null; $('#srText').value = '';
    const a = res.applied;
    if (a?.error) plainError(a.error, 'apply the new rule to your inbox');
    else if (a) X.toast(`Rule added. ${esc(a.summary || `Sorted ${a.acted || 0}`)}.`, 4000);
    else X.toast('Rule added. It acts on new mail.', 3000);
    R.tab = apply ? 'activity' : 'rules';
    if (apply) X.reload();
  } catch (err) { plainError(err, 'add this rule'); }
  R.busy = false; render(); refresh();
}

function openItem(it) {
  if (!it) return;
  if (phone()) toggle(false);
  X.openThread({ account: it.account, id: it.id });
}
const pair = s => s.split(':').map(Number);
async function onBodyClick(e) {
  const t = e.target.closest('button'); if (!t) return;
  if (t.hasAttribute('data-sr-refresh')) return refresh();
  const d = R.data; if (!d) return;
  if (t.hasAttribute('data-sr-preview')) return preview();
  if (t.hasAttribute('data-sr-unpreview')) { R.preview = null; return render(); }
  if (t.hasAttribute('data-sr-apply')) return applyPreview();
  if (t.hasAttribute('data-sr-needsview')) { if (phone()) toggle(false); return X.setView('label:Mailview/Needs you'); }
  if (t.dataset.srBack) {
    const [i, j] = pair(t.dataset.srBack), run = d.runs[i], it = run.items[j];
    t.disabled = true;
    try {
      await invoke('sorter_put_back', { runId: run.runId, account: it.account, id: it.id });
      it.putBack = true; render();
      toastOffer(`Back in the inbox. <button type="button" data-sr-keep="${esc(fromEmail(it.from))}">Always keep this sender</button>`, 7000);
      X.reload(); refresh();
    } catch (err) { t.disabled = false; plainError(err, 'put this conversation back'); }
    return;
  }
  if (t.dataset.srUndo) {
    const run = d.runs[+t.dataset.srUndo];
    t.disabled = true;
    try { const r = await invoke('sort_undo', { runId: run.runId }); X.toast(`Undone: ${esc(r.undone || 0)} back in the inbox.`, 3000); X.reload(); refresh(); }
    catch (err) { t.disabled = false; plainError(err, 'undo this run'); }
    return;
  }
  if (t.dataset.srRm) {
    const i = +t.dataset.srRm, rule = d.rules[i];
    return openMenu(t, [{ icon: 'trash', label: 'Remove…', danger: true, run: () => removeRule(i, rule) }], { title: rule.name });
  }
  if (t.dataset.srOpen) { const [i, j] = pair(t.dataset.srOpen); return openItem(d.runs[i].items[j]); }
  if (t.dataset.srNeed) return openItem(d.needsYou[+t.dataset.srNeed]);
}
async function preview() {
  if (R.preview?.loading || R.preview?.applying) return;
  R.preview = { loading: true }; render();
  try {
    const res = await invoke('sort_preview', { account: 'all', limit: 80 });
    R.preview = { items: res.items || [], log: res.log, warning: res.warning };
  } catch (e) {
    R.preview = { err: 'Could not preview sorting. Nothing moved.' };
    if (R.open) plainError(e, 'preview inbox sorting');
  }
  render();
  if (R.open) $('.sr-preview')?.scrollIntoView({ block: 'nearest' });
}
async function applyPreview() {
  const p = R.preview; if (!p?.log || p.applying) return;
  p.applying = true; render();
  try {
    const done = await invoke('sort_apply', { account: 'all', limit: 80, logPath: p.log });
    X.toast(esc(done.summary || `Sorted ${done.acted || 0}`), 3000);
    R.preview = null; X.reload(); refresh();
  } catch (e) { p.applying = false; plainError(e, 'sort the inbox'); }
  render();
}
