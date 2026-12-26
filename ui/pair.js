// The host sets an HttpOnly cookie and issues a separate key for this origin.
(() => {
  // An expired cookie can land here directly. The protected remote.js is unavailable.
  try {
    const raw = localStorage.getItem('prefs');
    // Visiting /pair directly must not break another open tab.
    const key = localStorage.getItem('mv.deviceKey');
    localStorage.clear();
    if (key) localStorage.setItem('mv.deviceKey', key);
    const prefs = JSON.parse(raw), keep = {};
    if (['night', 'light', 'system'].includes(prefs?.theme)) keep.theme = prefs.theme;
    if (['compact', 'comfortable'].includes(prefs?.density)) keep.density = prefs.density;
    if (keep.theme || keep.density) localStorage.setItem('prefs', JSON.stringify(keep));
    if (keep.theme) document.documentElement.dataset.theme = keep.theme === 'system' ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'night' : 'light') : keep.theme;
    if (keep.density) document.documentElement.dataset.density = keep.density;
  } catch { /* Explain blocked storage below. */ }

  const $ = s => document.querySelector(s);
  const host = location.hostname.split('.')[0];
  if (/^[a-z0-9-]+$/i.test(host) && /[a-z]/i.test(host) && host !== 'localhost') $('#host').textContent = host;

  const ua = navigator.userAgent;
  const ipad = /iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  const android = /Android/.test(ua);
  $('#name').value = /iPhone/.test(ua) ? 'iPhone' : ipad ? 'iPad' : android ? 'Android phone' : /Mac/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows PC' : '';
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  $('#pwaHint').hidden = standalone || !(ipad || android || /iPhone/.test(ua) || matchMedia('(max-width: 760px)').matches);
  if (android) $('#share').textContent = 'the browser menu';

  const viewport = window.visualViewport;
  if (viewport) {
    const resize = event => {
      document.documentElement.style.setProperty('--app-h', `${viewport.height}px`);
      document.documentElement.style.setProperty('--app-y', `${viewport.offsetTop}px`);
      if (event?.type === 'resize' && document.activeElement instanceof HTMLInputElement) document.activeElement.scrollIntoView({ block: 'nearest' });
    };
    viewport.addEventListener('resize', resize);
    viewport.addEventListener('scroll', resize);
    resize();
  }

  const code = $('#code'), message = $('#msg'), pair = $('#pairForm button');
  const blocked = 'Allow site storage for Mailview, then pair this device again.';
  if (location.search === '?reason=storage') message.textContent = blocked;
  else if (location.search === '?reason=key') message.textContent = 'This browser lost its device key. Pair again, then check Sent and Send later before resending.';
  else $('#findCode').append(' If an older tab brought you here, check Sent and Send later before resending.');
  function invalid(text) {
    code.setAttribute('aria-invalid', 'true');
    message.textContent = text;
    code.focus();
    code.select();
  }
  code.addEventListener('beforeinput', e => {
    if (e.inputType === 'insertText' && e.data?.length === 1 && code.value.length === 6 && code.selectionStart === code.selectionEnd) e.preventDefault();
  });
  code.addEventListener('input', () => {
    code.removeAttribute('aria-invalid');
    message.textContent = '';
    const digits = code.value.replace(/\D/g, '');
    if (digits.length > 6) {
      code.value = '';
      invalid('Use just the six digits shown on the Mac.');
    } else if (digits !== code.value) code.value = digits;
  });
  if (matchMedia('(pointer: fine)').matches) code.focus();

  $('#pairForm').addEventListener('submit', async e => {
    e.preventDefault();
    if (pair.disabled) return;
    if (!code.validity.valid) return invalid('Enter all six digits from the Mac.');
    message.textContent = '';
    pair.disabled = true;
    pair.setAttribute('aria-busy', 'true');
    pair.textContent = 'Pairing…';
    try {
      try { localStorage.setItem('mv.test', '1'); localStorage.removeItem('mv.test'); }
      catch { message.textContent = blocked; return; }
      const r = await fetch('/api/pair', { method: 'POST', credentials: 'same-origin', redirect: 'error', headers: { 'Content-Type': 'application/json', 'X-Mailview': '1' },
        body: JSON.stringify({ code: code.value, name: $('#name').value }) });
      const { key, error, triesLeft } = await r.json();
      if (r.ok) {
        if (!key) { message.textContent = 'Update Mailview on the host Mac and make a new pairing code.'; return; }
        try { localStorage.setItem('mv.deviceKey', key); }
        catch { message.textContent = blocked; return; }
        return location.replace('/');
      }
      if (/^Wrong code/.test(error)) {
        const hint = Number.isInteger(triesLeft) ? `${triesLeft} ${triesLeft === 1 ? 'try' : 'tries'} left.` : 'Check the code on the Mac and try again.';
        invalid(`Wrong code. ${hint}`);
      } else if (/expired|no pairing code|too many wrong/i.test(error)) {
        code.value = '';
        invalid(error);
      } else {
        message.textContent = /tailnet address/.test(error) ? error : 'Open the pairing link from Mailview settings on your Mac and try again.';
      }
    } catch {
      message.textContent = 'Could not reach the Mac. Check that Mailview is open and both devices are on your private network.';
    } finally {
      pair.disabled = false;
      pair.removeAttribute('aria-busy');
      pair.textContent = 'Pair';
    }
  });
})();
