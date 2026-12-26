import { $, S, esc, invoke, listen, toast } from './state.js';
import { load } from './list.js';
import { splitsHere } from './shell.js';
import { icon } from './widgets.js';

// Keep the warning legible while the user switches back and forth to Google.
const consent = `
  <section class="welcome-consent" aria-label="Signing in with Google">
    <div>
      <p>Google asks for Gmail access to read and send mail. Calendar access is optional.</p>
      <p>Your private app isn’t verified by Google. If you see a warning, check the app name, then choose <strong>Advanced</strong> and <strong>Go to Mailview</strong>.</p>
    </div>
    <svg class="welcome-drawing" viewBox="0 0 156 106" aria-hidden="true">
      <path class="outline" d="M1 1h154v104H1zM1 16h154M10 9h3m5 0h3m5 0h3M12 29h78m-78 8h118"/>
      <text x="12" y="58">Advanced</text>
      <path d="M12 62h53m5-8 3-3 3 3M12 89h85"/>
      <text x="12" y="85">Go to Mailview</text>
      <path class="pointer" d="m105 76 18 7-8 3 6 7-4 3-6-7-3 6z"/>
    </svg>
  </section>`;

function nextSteps() {
  toast(`<button id="welcomeAnother">Add another account</button>
    <button id="welcomeKeys" data-tip="Shortcuts" data-key="?">Show me the shortcuts</button>
    <button class="icon-btn" id="welcomeDismiss" aria-label="Dismiss" data-tip="Dismiss">${icon('x')}</button>`, 0);
  $('#toast .toast-line').classList.add('welcome-offer');
  for (const [button, target] of [['#welcomeAnother', '#addAccount'], ['#welcomeKeys', '#helpBtn'], ['#welcomeDismiss', null]]) {
    $(button).onclick = () => {
      $('#toast').hidden = true;
      if (target) $(target).click();
    };
  }
}

function signInMessage(error) {
  const reason = String(error);
  if (/Sign-in cancelled/.test(reason)) return '';
  if (/already open/.test(reason)) return 'A sign-in is already open. Finish it in the browser or reopen Mailview to start over.';
  if (/access_denied|mail access|Gmail profile/.test(reason)) return 'Google didn’t give Mailview access. Check that the Gmail API is on, add your address as a test user and allow Gmail access.';
  if (/invalid_client|unauthorized_client|client secret/.test(reason)) return 'Google couldn’t match the client ID and secret. Check that both came from the same Desktop app.';
  if (/timed out/.test(reason)) return 'The sign-in page expired. Start again to open a new page.';
  if (/refresh token/.test(reason)) return 'Remove Mailview from your Google account’s third-party connections, then sign in again.';
  return 'Could not sign in to Google. Check your connection and try again.';
}

async function control(action) {
  try { await invoke('add_account', { action }); }
  catch {
    const error = $('#welcomeError');
    if (error) error.textContent = 'Could not reach Mailview. Reopen the app and try again.';
  }
}

function prompt(error) {
  $('#welcomeStep').innerHTML = `
    <p>Read and reply to mail from all your Gmail accounts in one inbox.</p>
    <div class="welcome-actions"><button class="btn primary" id="welcomeAdd">${icon('plus')}Add your Gmail account</button></div>
    ${error ? `<p role="alert">${esc(error)}</p>` : ''}
    ${error !== undefined ? '<button class="btn quiet" id="welcomeSetup">Check Google setup</button>' : ''}`;
  $('#welcomeAdd').onclick = connect;
  if ($('#welcomeSetup')) $('#welcomeSetup').onclick = () => location.assign('setup.html');
  $('#welcomeAdd').focus({ preventScroll: true });
}

async function connect() {
  $('#welcomeClose').hidden = true;
  $('#welcomeStep').innerHTML = `
    <p role="status">Waiting for Google. Finish signing in through your browser.</p>
    <div class="welcome-actions"><button class="btn" id="welcomeReopen">${icon('ext')}Open the page again</button>
      <button class="btn quiet" id="welcomeCancel" data-tip="Cancel" data-key="Esc">Cancel</button></div>
    <p id="welcomeError" role="alert"></p>`;
  $('#welcomeCancel').onclick = () => control('cancel');
  $('#welcomeReopen').onclick = () => control('reopen');
  $('#welcomeReopen').focus({ preventScroll: true });
  let email;
  try { email = await invoke('add_account'); }
  catch (error) {
    $('#welcomeClose').hidden = false;
    prompt(signInMessage(error));
    return;
  }
  $('#welcomeStep').innerHTML = `<h2>Getting your mail</h2><p>Signed in as ${esc(email)}.</p>
    <p role="status" id="welcomeProgress">Checking your inbox…</p>
    <div class="welcome-actions"><button class="btn" id="welcomeInbox" disabled>Open inbox</button></div>`;
  $('.welcome-consent').hidden = true;
  // A changed event marks the end of the inbox pass, even for an empty inbox.
  // Don't hold the user here for the rest of a large first sync.
  let finish, timer;
  const synced = new Promise(resolve => { finish = resolve; });
  const off = [];
  function inboxReady() {
    clearTimeout(timer);
    timer = setTimeout(finish, 600);
  }
  try {
    off.push(await listen('changed', ({ payload }) => { if (payload === email) inboxReady(); }));
    off.push(await listen('status', ({ payload }) => { if (payload.account === email) inboxReady(); }));
    S.accounts = await invoke('get_accounts');
    splitsHere();
    $('#welcomeInbox').disabled = false;
    $('#welcomeInbox').onclick = finish;
    timer ??= setTimeout(finish, 3500);
    load(false).then(() => {
      if (!S.rows.length || !$('#welcomeProgress')) return;
      $('#welcomeProgress').textContent = `${S.rows.length} ${S.rows.length === 1 ? 'conversation' : 'conversations'} in your inbox.`;
      inboxReady();
    });
    await synced;
  } catch {
    $('#welcomeStep').innerHTML = `<p role="alert">You’re signed in, but Mailview couldn’t load the account.</p>
      <button class="btn" id="welcomeRetry">Try again</button>`;
    $('#welcomeRetry').onclick = () => location.reload();
    return;
  } finally {
    clearTimeout(timer);
    for (const stop of off) stop();
  }
  hideWelcome();
  nextSteps();
}

// Don't let the inbox's single-letter shortcuts act behind the welcome screen.
function welcomeKeys(event) {
  event.stopPropagation();
  if (event.key === 'Escape') $('#welcomeCancel')?.click();
}

export function hideWelcome() {
  if (!$('#welcome')) return;
  window.removeEventListener('keydown', welcomeKeys, true);
  $('#welcome').remove();
  $('.app').inert = false;
}

export function showWelcome() {
  if ($('#welcome')) return;
  const remote = window.MAILVIEW_REMOTE;
  $('.app').inert = true;
  document.body.insertAdjacentHTML('beforeend', `<main id="welcome" aria-labelledby="welcomeName">
    <button class="icon-btn" id="welcomeClose" aria-label="Close" data-tip="Close">${icon('x')}</button>
    <div class="welcome-page">
      <h1 class="welcome-brand" id="welcomeName">Mailview</h1>
      <div id="welcomeStep"></div>
      ${remote ? '' : consent}
      <ul class="welcome-privacy">
        <li>${icon('done')}Mailview saves mail only on your computer.</li>
        <li>${icon('done')}Your phone stores no mail.</li>
        <li>${icon('done')}Mailview collects no usage data.</li>
      </ul>
    </div>
  </main>`);
  window.addEventListener('keydown', welcomeKeys, true);
  $('#welcomeClose').onclick = hideWelcome;
  if (remote) {
    $('#welcomeStep').innerHTML = `<p>Add your Gmail account in Mailview on your Mac first. Then check again here.</p>
      <div class="welcome-actions"><button class="btn" id="welcomeRefresh">Check again</button></div>`;
    $('#welcomeRefresh').onclick = () => location.reload();
  } else prompt();
}
