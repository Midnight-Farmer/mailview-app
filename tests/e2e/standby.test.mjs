// MAILVIEW_BIN=/target/debug/mailview node --test tests/e2e/standby.test.mjs (Linux, --features testkit)
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import vm from 'node:vm';
import { start } from '../fake-google/server.mjs';

const bin = process.env.MAILVIEW_BIN;
const skip = !bin ? 'Set MAILVIEW_BIN to the Linux testkit binary to test standby.' : false;
const robin = 'robin@example.org', finch = 'finch@example.org', wren = 'wren@example.org';
const mail = (sendId, account = robin) => ({ account, from: account, to: 'nest@example.com', subject: sendId, html: 'Test', sendId });

async function until(check, what, timeout = 10000) {
  const deadline = performance.now() + timeout;
  while (!await check()) {
    assert.ok(performance.now() < deadline, `Timed out: ${what}`);
    await delay(25);
  }
}

async function fixture(t, initial = [robin], fast = true) {
  assert.equal(process.platform, 'linux');
  const dir = mkdtempSync(join(tmpdir(), 'mv-standby-'));
  const processes = new Set();
  const google = await start({ accounts: initial });
  t.after(async () => {
    await Promise.all([...processes].map(p => p.stop('SIGKILL')));
    await google.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const base = `http://127.0.0.1:${port}`;
  const env = { ...process.env, HOME: dir, MAILVIEW_TEST_DIR: dir, MAILVIEW_TEST_GOOGLE: google.url, MAILVIEW_TEST_PORT: String(port) };
  if (fast) env.MAILVIEW_TEST_STANDBY_FAST = '1';
  else delete env.MAILVIEW_TEST_STANDBY_FAST;
  // The sentinel is still absent. Never start a core with a shipping executable.
  assert.equal(spawnSync(bin, ['version'], { env }).status, 3, 'MAILVIEW_BIN must be built with --features testkit');
  const config = join(dir, '.config/mailview');
  mkdirSync(config, { recursive: true });
  const accountsFile = join(config, 'accounts.json'), secretsFile = join(dir, 'secrets.json');
  function save(file, value) {
    writeFileSync(file + '.tmp', JSON.stringify(value));
    renameSync(file + '.tmp', file);
  }
  const accounts = list => save(accountsFile, list.map(email => ({ email, color: '#123456' })));
  const secrets = mapping => save(secretsFile, {
    'mailview/client-secret': 'fake',
    ...Object.fromEntries(Object.entries(mapping).map(([email, id]) => [`mailview/refresh:${email}`, `fake-refresh-${id}`])),
  });
  save(join(dir, 'mailview-test'), true);
  save(join(config, 'config.json'), { clientId: '123-test.apps.googleusercontent.com' });
  accounts(initial);
  secrets(Object.fromEntries(initial.map(email => [email, email])));
  function run(...args) {
    const child = spawn(bin, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
    const exit = once(child, 'exit');
    let output = '';
    child.stderr.on('data', data => { output += data; });
    const proc = {
      child, pid: child.pid, exit,
      async stop(signal = 'SIGTERM') {
        child.kill(signal);
        const [code] = await exit;
        processes.delete(proc);
        return code;
      },
      async expect(pattern, timeout) {
        await until(() => {
          assert.equal(child.exitCode, null, `Unexpected exit while waiting for ${pattern}: ${output}`);
          assert.equal(child.signalCode, null);
          const match = pattern.exec(output);
          if (!match) return false;
          output = output.slice(match.index + match[0].length);
          return true;
        }, String(pattern), timeout);
      },
    };
    processes.add(proc);
    return proc;
  }
  const app = async () => { const p = run('serve'); await p.expect(/Mailview ready/); return p; };
  const standby = async () => { const p = run('serve', '--standby'); await p.expect(/Standby: waiting/); return p; };
  const status = () => execFileSync(bin, ['standby', 'status'], { env, encoding: 'utf8' }).trim();
  const headers = { 'Tailscale-User-Login': 'phone@example.org', 'X-Mailview': '1', 'Content-Type': 'application/json' };
  async function pair() {
    const socket = connect(join(dir, 'data/mcp.sock'));
    socket.write('{"pair":true}\n');
    const [reply] = await once(socket, 'data');
    socket.destroy();
    const { code } = JSON.parse(reply);
    const r = await fetch(base + '/api/pair', { method: 'POST', headers, body: JSON.stringify({ code, name: 'Phone' }) });
    assert.equal(r.status, 200);
    headers.Cookie = r.headers.get('set-cookie').split(';')[0];
    headers['X-Mailview-Key'] = (await r.json()).key;
  }
  async function invoke(cmd, args = {}) {
    const r = await fetch(`${base}/api/invoke/${cmd}`, { method: 'POST', headers, body: JSON.stringify(args) });
    const reply = await r.json();
    if (!r.ok) throw Error(reply.error);
    return reply.ok;
  }
  function clock(ms) { save(join(dir, 'clock-offset-ms'), ms); google.clockOffsetMs(ms); }
  return { dir, accountsFile, secretsFile, accounts, secrets, status, app, standby, run, base, headers, pair, invoke, google, clock };
}

// Use the phone's actual reconnect loop with a paired browser's cookie and origin key.
async function phone(t, f) {
  const window = {}, listeners = {};
  const document = { documentElement: { classList: { add() {} } }, getElementById: () => ({}),
    addEventListener: (name, fn) => { listeners[name] = fn; } };
  let streams = 0, resyncs = 0;
  vm.runInNewContext(readFileSync(new URL('../../ui/remote.js', import.meta.url), 'utf8'), {
    window, document, navigator: {}, location: { hostname: 'host.example.ts.net' }, addEventListener() {},
    localStorage: { getItem: () => f.headers['X-Mailview-Key'] }, AbortController, TextDecoder, setTimeout, clearTimeout, console,
    async fetch(path, opts) {
      const r = await fetch(f.base + path, { ...opts, headers: { ...opts.headers, Cookie: f.headers.Cookie, 'Tailscale-User-Login': f.headers['Tailscale-User-Login'] } });
      if (path === '/api/events' && r.ok) streams++;
      return r;
    },
  });
  t.after(() => { document.hidden = true; listeners.visibilitychange(); });
  await window.__TAURI__.event.listen('offline', () => resyncs++);
  await until(() => streams === 1 && resyncs > 0, 'initial paired SSE');
  const before = resyncs;
  return () => until(() => streams > 1 && resyncs > before, 'phone automatically reconnects and resyncs');
}

function dbOpen(pid) {
  const root = `/proc/${pid}/fd`;
  return readdirSync(root).some(fd => {
    try { return readlinkSync(join(root, fd)).endsWith('/cache.db'); }
    catch (e) { if (e.code !== 'ENOENT') throw e; return false; }
  });
}

test('SIGKILL: paired phone reconnects and both due sends arrive once', { skip }, async t => {
  const f = await fixture(t), app = await f.app(), job = await f.standby();
  assert.equal(dbOpen(job.pid), false);
  await f.pair();
  const reconnected = await phone(t, f);
  for (const cmd of ['standby_status', 'set_standby']) await assert.rejects(f.invoke(cmd, { on: true }), /host Mac/);
  await f.invoke('send/queued', { req: mail('undo'), delayMs: 5000 });
  await f.invoke('schedule_send', { req: mail('later'), at: Date.now() + 6000 });
  app.child.kill('SIGSTOP');
  f.clock(7000);
  await app.stop('SIGKILL');
  await job.expect(/Mailview ready/, 5000);
  await reconnected();
  for (const sendId of ['undo', 'later']) {
    await until(async () => (await f.invoke('send_status', { sendId })).state === 'sent', sendId);
  }
  assert.deepEqual(f.google.deliveries().map(d => d.sendId).sort(), ['later', 'undo']);
  assert.match(f.status(), /^serving since/);
  const bridge = f.run('mcp');
  bridge.child.stdin.write('{"handBack":true}\n');
  const [response] = await once(bridge.child.stdout, 'data');
  assert.equal(JSON.parse(response).error.code, -32600);
  assert.equal((await f.invoke('get_accounts'))[0].email, robin);
});

test('twenty handbacks and a delivery interrupted after Gmail accepts', { skip, timeout: 240000 }, async t => {
  const f = await fixture(t);
  let app = await f.app();
  const job = await f.standby();
  await f.pair();
  for (let n = 0; n < 20; n++) {
    assert.equal(await app.stop(), 0);
    await job.expect(/Mailview ready/);
    assert.ok(dbOpen(job.pid));
    if (n === 0) {
      f.google.faults([{ path: 'messages/send$', action: 'delay-after', ms: 3000, times: 1 }]);
      await f.invoke('schedule_send', { req: mail('handoff'), at: Date.now() });
      await until(() => f.google.deliveries().length === 1, 'Gmail accepted');
      f.clock(65000);
    }
    const started = performance.now();
    app = await f.app();
    assert.ok(performance.now() - started < 10000);
    assert.equal(dbOpen(job.pid), false);
    assert.ok(dbOpen(app.pid));
    await job.expect(/Standby: waiting/);
    if (n === 0) await until(async () => (await f.invoke('send_status', { sendId: 'handoff' })).state === 'sent', 'recover claim from Sent');
    assert.deepEqual(f.google.deliveries().map(d => d.sendId), ['handoff']);
  }
});

test('explicit stop survives standby restart; next app start re-arms takeover', { skip }, async t => {
  const f = await fixture(t), app = await f.app();
  let job = await f.standby();
  assert.equal(await app.stop('SIGINT'), 0);
  for (let i = 0; i < 2; i++) {
    await delay(900);
    assert.equal(f.status(), 'waiting');
    assert.equal(dbOpen(job.pid), false);
    if (!i) { await job.stop(); job = await f.standby(); }
  }
  const next = await f.app();
  await next.stop('SIGKILL');
  await job.expect(/Mailview ready/);
});

test('locked keychain: last good credentials work, cold standby waits for unlock', { skip }, async t => {
  const f = await fixture(t), app = await f.app(), job = await f.standby();
  await f.pair();
  rmSync(f.secretsFile);
  await job.expect(/cannot read sign-ins/);
  await app.stop('SIGKILL');
  await job.expect(/Mailview ready/);
  assert.match(f.status(), /serving since .*cannot read sign-ins/);
  await f.invoke('send/queued', { req: mail('locked'), delayMs: 0 });
  await until(() => f.google.deliveries().length === 1, 'delivery from memory');
  assert.equal(f.google.deliveries()[0].from, robin);
  await job.stop();
  const cold = await f.standby();
  await delay(900);
  assert.match(f.status(), /waiting: cannot read sign-ins/);
  assert.equal(dbOpen(cold.pid), false);
  f.secrets({ [robin]: robin });
  await cold.expect(/Mailview ready/);
});

test('remove, add and renew while waiting; no stale or removed mailbox after logout', { skip }, async t => {
  const f = await fixture(t, [robin, finch]);
  f.secrets({ [robin]: robin, [finch]: 'stale@example.org' });
  const app = await f.app(), job = await f.standby();
  await f.pair();
  f.accounts([finch, wren]);
  await job.expect(/cannot read sign-ins/);
  f.secrets({ [finch]: finch, [wren]: wren });
  await job.expect(/Standby: waiting\n/);
  rmSync(f.secretsFile);
  await app.stop('SIGKILL');
  await job.expect(/Mailview ready/);
  assert.deepEqual((await f.invoke('get_accounts')).map(a => a.email), [finch, wren]);
  await assert.rejects(f.invoke('send/queued', { req: mail('removed'), delayMs: 0 }), /Unknown account/);
  for (const account of [finch, wren]) await f.invoke('send/queued', { req: mail(account, account), delayMs: 0 });
  await until(() => f.google.deliveries().length === 2, 'delivery from both new sign-ins');
  assert.deepEqual(f.google.deliveries().map(d => d.from).sort(), [finch, wren]);
});

test('broken accounts list never opens the database or overwrites the file', { skip }, async t => {
  const f = await fixture(t);
  writeFileSync(f.accountsFile, '[{');
  const job = await f.standby();
  await delay(900);
  assert.match(f.status(), /waiting: .*accounts.json/);
  assert.ok(!existsSync(join(f.dir, 'data/cache.db')));
  assert.equal(readFileSync(f.accountsFile, 'utf8'), '[{');
  f.accounts([robin]);
  await job.expect(/Mailview ready/);
});

test('idle: measure five minutes with production polling intervals', { skip, timeout: 330000 }, async t => {
  const f = await fixture(t, [robin], false);
  await f.app();
  const job = await f.standby();
  const hz = Number(execFileSync('getconf', ['CLK_TCK']));
  function sample() {
    assert.equal(dbOpen(job.pid), false);
    const stat = readFileSync(`/proc/${job.pid}/stat`, 'utf8').split(' ');
    const rss = readFileSync(`/proc/${job.pid}/status`, 'utf8').match(/VmRSS:\s+(\d+)/)[1];
    return { ticks: Number(stat[13]) + Number(stat[14]), rss };
  }
  const before = sample();
  await delay(300000);
  const after = sample();
  t.diagnostic(`Standby RSS: ${before.rss} -> ${after.rss} KiB, CPU over 300 s: ${(after.ticks - before.ticks) / hz} s (${hz} ticks/s)`);
  assert.equal(f.status(), 'waiting');
});
