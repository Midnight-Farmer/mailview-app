import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { start } from '../fake-google/server.mjs';

const exec = promisify(execFile);
const host = '127.0.0.1';
export const account = 'robin@example.org';
export const skip = !process.env.MAILVIEW_BIN && 'Set MAILVIEW_BIN to the executable built with cargo build --features testkit';

export async function until(read, done, description, ms = 12000) {
  const end = performance.now() + ms;
  for (;;) {
    const result = await read();
    if (done(result)) return result;
    if (performance.now() >= end) throw new Error(`Timed out waiting for ${description}`);
    await delay(20);
  }
}

async function listen(server) {
  server.listen(0, host);
  await once(server, 'listening');
  return server.address().port;
}

// One loopback origin per device host. No TLS in the fixture, so Secure has
// to come off the cookie; the core still enforces login, Origin and both keys.
async function proxy(port) {
  const origin = `http://${host}:${port}`;
  let dropPath, dropStatus, pausePath, paused, refusePath, off = false, streams = 0;
  const server = createServer((req, res) => {
    if (req.url === pausePath) {
      pausePath = null;
      paused(() => res.destroy());
      return;
    }
    if (req.url === refusePath) {
      refusePath = null;
      res.writeHead(429, { 'content-type': 'application/json' }).end('{"error":"Three uploads are in progress."}');
      return;
    }
    if (req.url === '/api/events') {
      streams++;
      res.once('close', () => streams--);
    }
    // As Tailscale Serve when the app behind it does not run.
    if (off) { res.writeHead(502).end(); return; }
    const headers = { ...req.headers, host: `${host}:${port}`, 'tailscale-user-login': account };
    if (headers.origin === url) headers.origin = origin;
    const upstream = request({ host, port, method: req.method, path: req.url, headers }, reply => {
      if (dropPath && req.url === dropPath) {
        dropPath = null;
        reply.resume();
        if (dropStatus) res.writeHead(dropStatus).end(); else res.destroy();
        return;
      }
      const cookies = reply.headers['set-cookie'];
      if (cookies) reply.headers['set-cookie'] = cookies.map(c => c.replace(/; Secure/i, ''));
      res.writeHead(reply.statusCode, reply.headers);
      reply.pipe(res);
    });
    upstream.on('error', () => res.destroy());
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  });
  const url = `http://${host}:${await listen(server)}`;
  return {
    url, streams: () => streams, loseAnswer(path, status) { dropPath = path; dropStatus = status; },
    gatewayOnly(on) { off = on; },
    refuse(path) { refusePath = path; },
    intercept(path) {
      pausePath = path;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`No request to ${path}`)), 12_000);
        paused = disconnect => { clearTimeout(timer); resolve(disconnect); };
      });
    },
    async offline() {
      const stopped = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await stopped;
    },
    async online() {
      server.listen(Number(new URL(url).port), host);
      await once(server, 'listening');
    },
    close() { if (server.listening) { server.close(); server.closeAllConnections(); } },
  };
}

async function post(url, path, args, headers = {}) {
  const res = await fetch(url + path, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
    headers: { 'content-type': 'application/json', 'X-Mailview': '1', ...headers }, body: JSON.stringify(args) });
  const data = await res.json();
  if (!res.ok || data.error) throw new Error(`${path}: ${data.error || res.status}`);
  return { data, cookie: res.headers.get('set-cookie')?.split(';')[0] };
}

export async function fixture(t, { accounts = [account] } = {}) {
  const bin = resolve(process.env.MAILVIEW_BIN);
  // Never issue a serve or pair command to a shipping executable.
  await exec('grep', ['-aq', 'MAILVIEW_TEST_GOOGLE', bin], { env: { ...process.env, LC_ALL: 'C' } })
    .catch(() => { throw new Error('MAILVIEW_BIN must be a testkit build'); });
  const google = await start({ accounts });
  t.after(() => google.close());

  async function core({ offset = 0, config = {}, timeout = 900 } = {}) {
    const home = await mkdtemp(join(tmpdir(), 'mv-'));
    const dir = join(home, '.config/mailview');
    const clock = join(home, 'clock-offset-ms');
    const secrets = join(home, 'secrets.json');
    const stub = createServer();
    const port = await listen(stub);
    const relay = await proxy(port);
    stub.close();
    const env = { ...process.env, HOME: home, MAILVIEW_TEST_DIR: home, MAILVIEW_TEST_PORT: String(port),
      MAILVIEW_TEST_GOOGLE: google.url, MAILVIEW_TEST_SEND_TIMEOUT_MS: String(timeout) };
    let child, exited;
    t.after(async () => {
      relay.close();
      try { await stop(); } finally { await rm(home, { recursive: true, force: true }); }
    });
    await mkdir(dir, { recursive: true });
    await writeFile(join(home, 'mailview-test'), '');
    await writeFile(join(dir, 'accounts.json'), JSON.stringify(accounts.map(email => ({ email, color: '#456789' }))));
    await writeFile(join(dir, 'config.json'), JSON.stringify({ clientId: '123-test.apps.googleusercontent.com',
      quotaPerMinute: 15000, ...config }));
    await writeFile(secrets, JSON.stringify({ 'mailview/client-secret': 'fake',
      ...Object.fromEntries(accounts.map(email => [`mailview/refresh:${email}`, `fake-refresh-${email}`])) }));
    let elapsed = 0;
    async function advanceChecks(ms) {
      elapsed += ms;
      google.advanceIndex(ms);
      const file = join(home, 'send-elapsed-ms');
      await writeFile(file + '.tmp', String(elapsed));
      await rename(file + '.tmp', file);
    }
    async function advance(ms) {
      offset += ms;
      await writeFile(clock + '.tmp', String(offset));
      await rename(clock + '.tmp', clock);
    }
    await advance(0);
    function launch() {
      return spawn(bin, ['serve'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    }
    async function boot() {
      child = launch();
      exited = once(child, 'exit');
      let ready = false;
      child.stderr.on('data', chunk => { if (chunk.includes('Mailview ready')) ready = true; });
      await until(() => {
        if (child.exitCode !== null || child.signalCode) throw new Error(`serve exited before startup (${child.exitCode ?? child.signalCode})`);
        return ready;
      }, Boolean, 'Mailview ready');
    }
    async function stop(signal = 'SIGTERM') {
      if (!child) return;
      const proc = child;
      child = null;
      proc.kill(signal);
      const timer = setTimeout(() => proc.kill('SIGKILL'), 6000);
      const [code, killed] = await exited;
      clearTimeout(timer);
      if (signal === 'SIGTERM' ? code !== 0 : killed !== signal) throw new Error(`serve stopped with ${code ?? killed}`);
    }
    async function restart(signal) { await stop(signal); await boot(); }
    async function cli(...args) {
      return (await exec(bin, args, { env, timeout: 10000 }).catch(() => { throw new Error(`${args[0]} failed`); })).stdout;
    }
    async function pair(mac) {
      const code = (await cli('pair')).match(/\b\d{6}\b/)?.[0];
      if (!code) throw new Error('Missing pairing code');
      const { url } = relay;
      let headers;
      if (mac) {
        await mac.cli('link', url, code);
        // The desktop UI runs in a webview. Use the credentials that the real
        // link command just saved to exercise its paired endpoint headlessly.
        const saved = JSON.parse(await readFile(join(mac.home, 'secrets.json'), 'utf8'));
        const [cookie, key] = saved['mailview/remote-device-keys'].split('.');
        assert.ok(key && cookie === saved['mailview/remote-device'], 'The linked test device must have both matching credentials');
        headers = { cookie: `mv_dev=${cookie}`, 'X-Mailview-Key': key };
      } else {
        const { data, cookie } = await post(url, '/api/pair', { code, name: 'Phone' }, { origin: url });
        headers = { origin: url, cookie, 'X-Mailview-Key': data.key };
      }
      return async (cmd, args = {}) => {
        const queued = !mac && cmd === 'send' && Number.isInteger(args.delayMs);
        const path = `/api/${mac ? 'paired' : 'invoke'}/${cmd}${queued ? '/queued' : ''}`;
        return (await post(url, path, args, headers)).data.ok;
      };
    }
    await boot();
    return { home, port, relay, url: relay.url, streams: relay.streams, pid: () => child.pid, loseAnswer: relay.loseAnswer, now: () => Date.now() + offset, advance, advanceChecks, pair, cli, launch, stop, boot, restart };
  }
  return { google, core };
}
