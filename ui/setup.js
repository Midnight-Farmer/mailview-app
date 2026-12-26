(() => {
  const $ = s => document.querySelector(s);
  const invoke = window.__TAURI__?.core.invoke;
  const form = $('#clientForm'), id = $('#clientId'), secret = $('#clientSecret');
  const reveal = $('#reveal'), submit = $('button[type="submit"]');
  const signIn = () => location.replace('index.html');
  $('#back').onclick = signIn;
  if (invoke) invoke('google_client_status').then(({ ready }) => { $('#back').hidden = !ready; }, () => {
    $('#err').textContent = 'Could not check Google setup. Reopen Mailview and try again.';
  });

  for (const link of document.querySelectorAll('.setup a')) {
    link.addEventListener('click', async e => {
      if (!invoke) return;
      e.preventDefault();
      if (link.origin !== 'https://console.cloud.google.com') return;
      const error = $('#linkError');
      error.textContent = '';
      try { await invoke('open_link', { url: link.href }); }
      catch { error.textContent = 'Could not open the browser. Copy the link and open it in your browser.'; }
    });
  }

  function showSecret(show) {
    secret.type = show ? 'text' : 'password';
    reveal.textContent = show ? 'Hide' : 'Show';
    reveal.setAttribute('aria-pressed', String(show));
  }
  reveal.onclick = () => showSecret(secret.type === 'password');
  function fieldError(field, text) {
    $(field === id ? '#idError' : '#secretError').textContent = text;
    field.setAttribute('aria-invalid', String(!!text));
    if (text) field.focus();
  }
  for (const field of [id, secret]) field.oninput = () => {
    fieldError(field, '');
    $('#err').textContent = '';
  };

  form.onsubmit = async e => {
    e.preventDefault();
    if (submit.disabled) return;
    if (!/^[a-zA-Z0-9._-]+\.apps\.googleusercontent\.com$/.test(id.value.trim())) {
      return fieldError(id, 'Copy the full client ID ending in .apps.googleusercontent.com.');
    }
    if (!/^[ -~]{1,200}$/.test(secret.value)) {
      return fieldError(secret, 'Copy the client secret from Google, without line breaks (up to 200 characters).');
    }
    if (!invoke) {
      $('#err').textContent = 'Open the Mailview desktop app to save your Google client.';
      return;
    }
    showSecret(false);
    $('#err').textContent = '';
    submit.setAttribute('aria-busy', 'true');
    submit.textContent = 'Saving…';
    submit.disabled = reveal.disabled = $('#back').disabled = id.readOnly = secret.readOnly = true;
    try {
      await invoke('set_google_client', { id: id.value.trim(), secret: secret.value });
      secret.value = '';
      signIn();
    } catch (e) {
      submit.disabled = reveal.disabled = $('#back').disabled = id.readOnly = secret.readOnly = false;
      submit.removeAttribute('aria-busy');
      submit.textContent = 'Continue';
      const msg = String(e);
      if (msg.startsWith('Client ID: ')) fieldError(id, msg.slice(11));
      else if (msg.startsWith('Client secret: ')) fieldError(secret, msg.slice(15));
      else $('#err').textContent = msg;
    }
  };
})();
