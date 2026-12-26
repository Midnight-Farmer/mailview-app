import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import vm from 'node:vm';

const source = readFileSync(new URL('../ui/remote.js', import.meta.url), 'utf8');
const ok = value => ({ status: 200, ok: true, json: async () => ({ ok: value }) });

function phone(t, fetch = async () => ok(null)) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const window = {}, elements = {}, streams = [], events = {}, redirects = [];
  const saved = new Map([['mv.deviceKey', 'test-origin-key']]);
  const localStorage = {
    getItem: key => saved.get(key) ?? null,
    setItem: (key, value) => saved.set(key, value),
    removeItem: key => saved.delete(key),
    clear: () => saved.clear(),
  };
  const addEventListener = (name, fn) => { events[name] = fn; };
  const document = {
    hidden: false, addEventListener,
    documentElement: { classList: { add() {} } },
    createElement: () => ({}), getElementById: id => elements[id],
    body: { appendChild(el) { elements[el.id] = el; } },
  };
  function request(url, options) {
    if (url !== '/api/events') return fetch(url, options);
    assert.equal(options.headers['X-Mailview-Key'], saved.get('mv.deviceKey'));
    return new Promise((resolve, reject) => {
      let controller;
      const body = new ReadableStream({ start(c) { controller = c; } });
      options.signal.addEventListener('abort', () => reject(options.signal.reason));
      streams.push({
        async open() { resolve({ ok: true, status: 200, body }); await setImmediate(); },
        async disconnect() { controller.close(); await setImmediate(); },
        async message(event, payload) {
          const data = new TextEncoder().encode('data: ' + JSON.stringify({ event, payload }) + '\n\n');
          controller.enqueue(data.subarray(0, 7));
          controller.enqueue(data.subarray(7));
          await setImmediate();
        },
      });
    });
  }
  vm.runInNewContext(source, {
    window, document, localStorage, navigator: {}, location: { hostname: 'host.example.ts.net', replace: url => redirects.push(url) },
    AbortController, TextDecoder, fetch: request, addEventListener, setTimeout, clearTimeout, console,
  });
  return {
    invoke: window.__TAURI__.core.invoke, listen: window.__TAURI__.event.listen,
    net: window.MAILVIEW_NET, redirects, elements, streams, saved,
    visible(on) { document.hidden = !on; events.visibilitychange(); },
    async tick(ms) { await setImmediate(); t.mock.timers.tick(ms); await setImmediate(); },
  };
}

test('concurrent first requests upgrade once before sending any command', async t => {
  const calls = [];
  const p = phone(t, async (url, { headers }) => {
    calls.push(url);
    if (url.endsWith('/device_key')) return { status: 200, ok: true, json: async () => ({ key: 'issued' }) };
    assert.equal(headers['X-Mailview-Key'], 'issued');
    assert.equal(p.saved.get('mv.deviceKey'), 'issued');
    return ok(true);
  });
  p.saved.clear();
  await Promise.all([p.invoke('list'), p.invoke('send')]);
  assert.deepEqual(calls, ['/api/invoke/device_key', '/api/invoke/list', '/api/invoke/send']);
});

test('another tab confirming an upgrade does not clear the new key', async t => {
  const p = phone(t, async (url, { headers }) => {
    if (url.endsWith('/device_key')) {
      p.saved.set('mv.deviceKey', 'other-tab');
      return { status: 401 };
    }
    assert.equal(headers['X-Mailview-Key'], 'other-tab');
    return ok(true);
  });
  p.saved.clear();
  assert.equal(await p.invoke('send'), true);
  assert.deepEqual(p.redirects, []);
});

test('lost storage goes to pairing once, without submitting the pending send', async t => {
  const urls = [];
  const p = phone(t, async url => { urls.push(url); return { status: 401 }; });
  p.saved.clear();
  await assert.rejects(p.invoke('send', { req: { sendId: 'id' }, delayMs: 5000 }), /not paired/);
  assert.deepEqual(urls, ['/api/invoke/device_key']);
  assert.deepEqual(p.redirects, ['/pair?reason=key']);
});

test('a host restart during upgrade never replays a rejected send', async t => {
  const calls = [];
  const p = phone(t, async url => {
    calls.push(url);
    if (url.endsWith('/device_key')) return { status: 200, ok: true, json: async () => ({ key: 'fresh' }) };
    return calls.length === 1 ? { status: 409, ok: false, json: async () => ({ error: 'Try again.' }) } : ok(true);
  });
  await assert.rejects(p.invoke('send'), /Try again/);
  assert.equal(await p.invoke('list'), true);
  assert.deepEqual(calls, ['/api/invoke/send', '/api/invoke/device_key', '/api/invoke/list']);
});

test('network failure replays reads, not writes or unknown commands', async t => {
  const calls = [];
  const p = phone(t, async (url, req) => {
    calls.push([url, req.body]);
    if (calls.length < 3) throw new TypeError('Network error');
    return ok('restored');
  });
  for (const name of ['list', 'thread', 'attachment_data']) {
    calls.length = 0;
    const result = p.invoke(name, { id: 't1' });
    await p.tick(1000);
    await p.tick(1000);
    assert.equal(await result, 'restored');
    assert.deepEqual(calls, Array(3).fill(['/api/invoke/' + name, '{"id":"t1"}']));
  }
  for (const name of ['modify', 'send', 'schedule_send', 'save_draft', 'create_event', 'chat_send', 'snooze', 'future_write']) {
    calls.length = 0;
    await assert.rejects(p.invoke(name), /Cannot reach host\./);
    assert.equal(calls.length, 1, name);
  }
});

test('a lost answer replays only identified queue writes, with the long timeout', async t => {
  const calls = [];
  const p = phone(t, async (url, { body, signal }) => {
    calls.push({ url, body });
    if (calls.length === 1) return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    return ok('recovered');
  });
  for (const [cmd, args] of [['send', { delayMs: 0, req: { sendId: 'first' } }], ['cancel_scheduled', { sid: 5 }], ['send_status', { sendId: 'first' }]]) {
    calls.length = 0;
    const result = p.invoke(cmd, args);
    await p.tick(cmd === 'send_status' ? 19000 : 899000);
    assert.equal(calls.length, 1);
    await p.tick(1000); await p.tick(300);
    assert.equal(await result, 'recovered');
    const url = cmd === 'send' ? '/api/invoke/send/queued' : '/api/invoke/' + cmd;
    assert.deepEqual(calls, Array(2).fill({ url, body: JSON.stringify(args) }));
  }
  for (const args of [{ req: { sendId: 'first' } }, { delayMs: 5000, req: {} }]) {
    calls.length = 0;
    const failed = assert.rejects(p.invoke('send', args), /Cannot reach host\./);
    await p.tick(900000); await failed;
    assert.equal(calls.length, 1);
  }
});

test('a frozen fetch or response body aborts each attempt, then reports the outage', async t => {
  const signals = [];
  const p = phone(t, (url, { signal }) => {
    signals.push(signal);
    const hang = () => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    return signals.length === 1 ? { ok: true, status: 200, json: hang } : hang();
  });
  const failed = assert.rejects(p.invoke('thread'), /Cannot reach host\./);
  for (let i = 0; i < 3; i++) {
    await p.tick(19000);
    assert.equal(signals[i].aborted, false);
    await p.tick(2000);
    assert.equal(signals[i].aborted, true);
    await p.tick(1000);
  }
  await failed;
  assert.equal(signals.length, 3);
  const send = assert.rejects(p.invoke('send'), /Cannot reach host\./);
  await p.tick(600000);
  assert.equal(signals[3].aborted, false);
  await p.tick(300000);
  await send;
  assert.equal(signals.length, 4);
  // A big PDF on a slow line is still coming after a minute.
  p.invoke('attachment_data').catch(() => {});
  await p.tick(60000);
  assert.equal(signals[4].aborted, false);
});

test('server errors are not network retries; a removed device returns to pairing', async t => {
  let calls = 0;
  const p = phone(t, async () => ({ status: ++calls === 1 ? 500 : 401, ok: false, json: async () => ({ error: 'Denied' }) }));
  const appearance = { theme: 'light', density: 'compact' };
  p.saved.set('prefs', JSON.stringify({ ...appearance, accountNames: { 'a@example.test': 'Work' }, images: 'load' }));
  for (const key of ['recentQ', 'linkSenders', 'imgAllow', 'mv.cal.hidden', 'mv.cal.viewPhone', 'accountNames']) {
    p.saved.set(key, '["a@example.test"]');
  }
  const before = new Map(p.saved);
  await assert.rejects(p.invoke('list'), /Denied/);
  assert.deepEqual(p.saved, before);
  await assert.rejects(p.invoke('thread'), /not paired/);
  assert.equal(calls, 2);
  assert.deepEqual(p.redirects, ['/pair']);
  assert.deepEqual([...p.saved.keys()], ['prefs']);
  assert.deepEqual(JSON.parse(p.saved.get('prefs')), appearance);
});

test('damaged or unexpected preferences cannot retain personal data on revocation', async t => {
  const p = phone(t, async () => ({ status: 401, ok: false }));
  for (const value of ['{"theme":', '{"theme":"a@example.test","density":{"account":"Work"}}']) {
    p.saved.set('mv.deviceKey', 'test-origin-key');
    p.saved.set('prefs', value);
    p.saved.set('recentQ', '["a@example.test"]');
    await assert.rejects(p.invoke('remote_ping'), /not paired/);
    assert.equal(p.saved.size, 0);
  }
  assert.deepEqual(p.redirects, ['/pair', '/pair']);
});

test('stream merges account changes and leaves other events immediate', async t => {
  const p = phone(t), received = [];
  await p.listen('changed', e => received.push(e.payload));
  await p.listen('notice', e => received.push(e.payload));
  const [stream] = p.streams;
  await stream.open();
  await p.tick(250);
  await stream.message('changed', 'a@example.test');
  await stream.message('notice', 'hello');
  await stream.message('changed', 'b@example.test');
  assert.deepEqual(received, [null, 'hello']);
  await p.tick(250);
  assert.deepEqual(received, [null, 'hello', null]);
});

test('only a visible outage shows the banner; a reopened stream clears it immediately', async t => {
  const p = phone(t), state = [];
  const stop = p.net.onChange(online => state.push(online));
  await p.listen('changed', () => {});
  await p.streams[0].open();
  await p.streams[0].disconnect();
  await p.tick(1100);
  await p.streams.at(-1).open();
  await p.tick(3000);
  assert.equal(p.elements.remoteDown, undefined);
  await p.streams.at(-1).disconnect();
  p.visible(false);
  await p.tick(30000);
  assert.deepEqual(state, []);
  p.visible(true);
  await p.tick(2400);
  assert.equal(p.net.online, true);
  await p.tick(100);
  assert.equal(p.net.online, false);
  assert.equal(p.elements.remoteDown.hidden, false);
  await p.streams.at(-1).open();
  assert.equal(p.elements.remoteDown.hidden, true);
  assert.deepEqual(state, [false, true]);
  stop();
  await p.streams.at(-1).disconnect();
  await p.tick(3000);
  assert.equal(p.net.online, false);
  assert.deepEqual(state, [false, true]);
});
