// Mailview in a browser on another device (tailnet). Not used in the desktop app,
// where Tauri gives window.__TAURI__ before this runs.
// Gives the page the same invoke() and listen() over HTTPS to the host Mac.
(() => {
  if (window.__TAURI__) return;
  window.MAILVIEW_REMOTE = true;
  document.documentElement.classList.add('remote');

  // A lost response does not mean a write failed. A label change
  // sent again could land after a newer one (archive, then Undo).
  const reads = new Set([
    'get_accounts', 'list', 'thread', 'send_as', 'search_local', 'suggest', 'unsubscribe_plan',
    'snooze_times', 'list_scheduled', 'send_status', 'rsvp_state', 'open_draft', 'attachment_data',
    'splits', 'mcp_command', 'list_waiting', 'list_labels', 'thread_notify_list',
    'person', 'get_settings', 'pending_ops', 'calendar_status', 'list_events',
    'invite_context', 'chat_status', 'chat_list', 'chat_messages', 'chat_people',
    'chat_media', 'check_text', 'sorter_state', 'remote_ping',
  ]);
  // Files can be large on a slow line.
  const files = new Set(['attachment_data', 'chat_media', 'open_draft']);
  const host = location.hostname.split('.')[0] || 'the host Mac';
  const unreachable = `Cannot reach ${host}. Is it awake and on the tailnet?`;
  const keyName = 'mv.deviceKey';
  function unpaired(reason = '') {
    closeStream();
    // Clear before navigation: the network may drop before /pair loads.
    try {
      const raw = localStorage.getItem('prefs');
      localStorage.clear();
      const prefs = JSON.parse(raw), keep = {};
      if (['night', 'light', 'system'].includes(prefs?.theme)) keep.theme = prefs.theme;
      if (['compact', 'comfortable'].includes(prefs?.density)) keep.density = prefs.density;
      if (keep.theme || keep.density) localStorage.setItem('prefs', JSON.stringify(keep));
    } catch { /* Storage may be blocked. Still leave the inbox. */ }
    location.replace('/pair' + reason);
    throw 'This device is not paired.';
  }
  function storedKey() {
    try { return localStorage.getItem(keyName); }
    catch { return unpaired('?reason=storage'); }
  }
  let upgrading;
  async function upgrade() {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
      const r = await fetch('/api/invoke/device_key', {
        method: 'POST', credentials: 'same-origin', redirect: 'error', signal: controller.signal,
        headers: { 'X-Mailview': '1' },
      });
      // Another tab may have stored and confirmed the key while this call was in flight.
      if (r.status === 401) return storedKey() || unpaired('?reason=key');
      if (r.status === 404 || r.status === 405) throw 'Update Mailview on the host Mac and reload this page.';
      const { key, error } = await r.json();
      if (!r.ok || !key) throw error || 'Update Mailview on the host Mac and reload this page.';
      try { localStorage.setItem(keyName, key); }
      catch { return unpaired('?reason=storage'); }
      return key;
    } catch (e) {
      throw typeof e === 'string' ? e : unreachable;
    } finally {
      clearTimeout(timer);
    }
  }
  // Only the first key used stays valid, so one tab at a time asks for it.
  const oneTab = work => navigator.locks ? navigator.locks.request('mv.upgrade', work) : work();
  function deviceKey() {
    return storedKey() || (upgrading ??= oneTab(async () => storedKey() || upgrade()).finally(() => { upgrading = null; }));
  }

  async function call(cmd, args) {
    const body = JSON.stringify(args || {});
    const key = await deviceKey();
    const delayed = cmd === 'send' && Number.isInteger(args?.delayMs);
    const safe = reads.has(cmd) || (delayed && !!args.req?.sendId) || (cmd === 'cancel_scheduled' && Number.isInteger(args?.sid));
    // Older hosts must reject a queued send rather than ignore its delay and send every replay.
    const url = '/api/invoke/' + encodeURIComponent(cmd) + (delayed ? '/queued' : '');
    // The host Mac finishes a write even if this device gives up. So wait: a send that is still
    // running must not look failed, or it is sent twice.
    const timeout = files.has(cmd) ? 180000 : reads.has(cmd) ? 20000 : 900000;
    for (let attempt = 0; ; attempt++) {
      if (attempt) await new Promise(resolve => setTimeout(resolve, 300 * attempt));
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeout);
      let r, j;
      try {
        r = await fetch(url, {
          method: 'POST', credentials: 'same-origin', redirect: 'error', signal: controller.signal,
          headers: { 'Content-Type': 'application/json', 'X-Mailview': '1', 'X-Mailview-Key': key }, body,
        });
        if (r.status !== 401) j = await r.json();
      } catch (e) {
        if (r && !r.ok) throw `Error ${r.status}`;
        if (safe && attempt < 2) continue;
        if (e instanceof SyntaxError) throw `Invalid reply from ${host}.`;
        throw unreachable;
      } finally {
        clearTimeout(timer);
      }
      if (r.status === 401) return unpaired();
      // A host restart can invalidate a key before first use. Renew on the
      // next call, never by replaying a write.
      if (r.status === 409 && storedKey() === key) localStorage.removeItem(keyName);
      if (!r.ok) throw j?.error || `Error ${r.status}`;
      return j?.ok;
    }
  }
  const b64Blob = (b64, type) => { const s = atob(b64), u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return new Blob([u], { type: type || 'application/octet-stream' }); };
  async function fileOf(a) { return b64Blob(await call('attachment_data', { account: a.account, messageId: a.messageId, id: a.id })); }

  // Commands that act on this device instead of on the host Mac.
  const local = {
    open_link: ({ url }) => {
      if (!/^(https?:|mailto:)/i.test(url || '')) throw 'Blocked link';
      // Called in the same tick as the tap, so iOS allows the new window.
      // With noopener the answer is always null, so it cannot tell if the browser blocked it.
      window.open(url, '_blank', 'noopener,noreferrer');
      return null;
    },
    save_attachment: async a => {
      const blob = await fileOf(a), name = a.filename || 'attachment';
      // Phones: the share sheet has Save to Files.
      const file = new File([blob], name, { type: blob.type });
      if (navigator.canShare?.({ files: [file] }) && matchMedia('(pointer: coarse)').matches) {
        try { await navigator.share({ files: [file] }); return 'the share sheet'; } catch (e) { if (e?.name === 'AbortError') return 'nowhere (cancelled)'; }
      }
      const url = URL.createObjectURL(blob), l = document.createElement('a');
      l.href = url; l.download = name; document.body.appendChild(l); l.click(); l.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60e3);
      return 'the downloads of this device';
    },
    open_attachment: async a => {
      // The window opens in the tap; the file fills it when it arrives. Never replace the app itself.
      const w = window.open('', '_blank');
      const url = URL.createObjectURL(await fileOf(a));
      if (!w) throw 'The browser blocked the new window. Use Save instead.';
      w.location = url;
      setTimeout(() => URL.revokeObjectURL(url), 120e3);
      return null;
    },
  };
  // Local commands run in the same tick as the tap (iOS blocks window.open after an await).
  const invoke = (cmd, args) => {
    if (!local[cmd]) return call(cmd, args);
    try { return Promise.resolve(local[cmd](args || {})); } catch (e) { return Promise.reject(e); }
  };

  // One stream for all listeners. A refresh reads every changed account.
  const handlers = new Map(), networkListeners = new Set();
  let es = null, downTimer, reconnectTimer, changedTimer, pending, checking = false, streaming = false;
  const net = window.MAILVIEW_NET = {
    online: true,
    onChange(fn) {
      networkListeners.add(fn);
      return () => networkListeners.delete(fn);
    },
  };
  let offlineSeq = 0;
  function dispatch(event) {
    if (event.event === 'offline') offlineSeq++;
    for (const f of handlers.get(event.event) || []) {
      try { f(event); } catch (e) { console.error(e); }
    }
  }
  function changed(payload) {
    if (changedTimer) {
      if (pending !== payload) pending = null;
      return;
    }
    pending = payload;
    changedTimer = setTimeout(() => {
      changedTimer = null;
      dispatch({ event: 'changed', payload: pending });
    }, 250);
  }
  const banner = on => {
    let b = document.getElementById('remoteDown');
    if (!on) { if (b) b.hidden = true; return; }
    if (!b) { b = document.createElement('div'); b.id = 'remoteDown'; b.className = 'remote-down'; b.textContent = `Cannot reach ${host}. Trying again…`; document.body.appendChild(b); }
    b.hidden = false;
  };
  // Events are not kept while the stream is closed: read everything they would have told.
  function resync() {
    changed(null);
    dispatch({ event: 'chats', payload: null });
    // An event that arrives before this answer is newer than it.
    const seq = ++offlineSeq;
    call('pending_ops').then(n => { if (seq === offlineSeq) dispatch({ event: 'offline', payload: { pending: !!n } }); }).catch(() => {});
  }
  function connected(online) {
    banner(!online);
    if (net.online === online) return;
    net.online = online;
    for (const f of networkListeners) {
      try { f(online); } catch (e) { console.error(e); }
    }
  }
  function watchConnection() {
    if (document.hidden || downTimer) return;
    downTimer = setTimeout(() => {
      downTimer = null;
      if (!document.hidden && !streaming) connected(false);
    }, 2500);
  }
  // EventSource cannot attach the origin key. Read the host's one-line JSON
  // events with fetch instead; event payloads can contain addresses and subjects.
  async function stream() {
    if (document.hidden || es || reconnectTimer) return;
    const source = es = new AbortController();
    watchConnection();
    try {
      const key = await deviceKey();
      if (es !== source) return;
      const r = await fetch('/api/events', {
        credentials: 'same-origin', redirect: 'error', signal: source.signal,
        headers: { 'X-Mailview-Key': key },
      });
      if (es !== source) return;
      if (r.status === 401) return unpaired();
      if (r.status === 409 && storedKey() === key) localStorage.removeItem(keyName);
      if (!r.ok) throw unreachable;
      const reader = r.body.getReader(), decoder = new TextDecoder();
      let pending = '';
      streaming = true;
      clearTimeout(downTimer);
      downTimer = null;
      connected(true);
      resync();
      while (es === source) {
        const { done, value } = await reader.read();
        if (done || es !== source) break;
        const lines = (pending + decoder.decode(value, { stream: true })).split('\n');
        pending = lines.pop();
        for (const line of lines) {
          if (!line.startsWith('data:')) continue;
          let d; try { d = JSON.parse(line.slice(5)); } catch { continue; }
          if (d.event === 'resync') resync();
          else if (d.event === 'changed') changed(d.payload);
          else dispatch(d);
        }
      }
    } catch { /* Reconnect below unless the page closed the stream. */ }
    if (es !== source) return;
    source.abort();
    streaming = false;
    es = null;
    if (document.hidden) return;
    watchConnection();
    // Check for a revoked cookie. Reconnect before the banner delay on a brief drop.
    if (!checking) {
      checking = true;
      call('remote_ping').catch(() => {}).finally(() => { checking = false; });
    }
    reconnectTimer = setTimeout(() => { reconnectTimer = null; stream(); }, net.online ? 1000 : 3000);
  }
  // iOS can freeze an apparently open stream. Reconnect on return.
  function closeStream() {
    es?.abort();
    streaming = false;
    es = null;
    clearTimeout(downTimer);
    clearTimeout(reconnectTimer);
    downTimer = reconnectTimer = null;
    banner(false);
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) closeStream();
    else stream();
  });
  addEventListener('pageshow', e => { if (e.persisted) { closeStream(); stream(); } });
  async function listen(name, f) {
    if (!handlers.has(name)) handlers.set(name, new Set());
    handlers.get(name).add(f); stream();
    return () => handlers.get(name).delete(f);
  }

  window.__TAURI__ = { core: { invoke }, event: { listen } };
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
})();
