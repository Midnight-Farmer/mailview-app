// MAILVIEW_BIN=/path/to/testkit/mailview node --test tests/e2e/scale.test.mjs
// Add MAILVIEW_SCALE=full for Linux + headless Chrome. Individual passes:
// sync, cache, ui, history, day, idle. Use the release build for comparisons.
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { account, fixture, skip, until } from './harness.mjs';

const mode = process.env.MAILVIEW_SCALE;
const run = phase => mode === 'full' || mode === phase;
const accounts = [account, 'finch@example.org', 'swift@example.org'];
const sizes = mode ? [35000, 10000, 5000] : [3500, 1000, 500];
const inbox = { account: 'all', view: 'inbox', q: '' };
const samples = new Map();
function record(name, value) {
  if (!samples.has(name)) samples.set(name, []);
  samples.get(name).push(value);
}
function report() {
  for (const [name, times] of samples) {
    times.sort((a, b) => a - b);
    console.log(name, times.length, 'median / p95 / max', [times[times.length >> 1], times[Math.ceil(times.length * 0.95) - 1], times.at(-1)].map(n => n.toFixed(1)).join(' / '));
  }
  samples.clear();
}

// CPU milliseconds of the core so far. Unlike latency, other work on the box does not change it much.
export function cpuMs(pid) {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8').split(' ');
  return (+stat[13] + +stat[14]) * 10;
}

// Mirror IDs on the server and in SQLite so a real cache miss can still be opened.
// Don't confuse a full cache with first sync: the latter intentionally reads only
// two Inbox pages and one each of Sent and Starred, regardless of mailbox size.
function seed(google, db) {
  const add = db?.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?,?,?,?)');
  const large = `<p>Enclosed are the drawings.</p><img alt="map" src="data:image/png;base64,${'A'.repeat(2 ** 21)}">`;
  const start = Date.now() - 60000;
  db?.exec('BEGIN IMMEDIATE');
  for (const [a, email] of accounts.entries()) {
    let history = Number(google.historyId(email));
    for (let i = 0; i < sizes[a]; i++) {
      const count = i % 10 === 9 ? 12 : 1;
      const subject = `${i % 5 < 2 ? 'Workshop' : 'Invoice'} ${i % 137 === 0 ? 'Lakeside' : 'review'} #${i}`;
      const from = `Editor${i % 193} <editor${i % 193}@example.com>`;
      const date = start - i * 600000 - a * 1000;
      const labels = ['INBOX'];
      if (i % 4 === 3) labels.push('UNREAD');
      if (i % 11 === 1) labels.push('STARRED');
      if (i % 8 === 4) labels.push('SENT');
      if (i % 28 === 2) labels.push('Planning');
      const html = i === 5 ? large : undefined;
      const attachments = i % 127 === 11 ? [{ filename: 'agenda.txt', text: 'Studio review agenda'.repeat(500) }] : undefined;
      if (attachments) labels.push('_ATT');
      const text = `The revised schedule is attached for project ${i}. Please send feedback by Friday. `.repeat(1 + i % 40);
      let id;
      for (let j = count - 1; j >= 0; j--) {
        id = google.addMail({ account: email, threadId: id, date: date - j * 30000, labels, from, subject, text, html, attachments }).threadId;
      }
      history += count;
      add?.run(email, id, String(history), subject, `Editor${i % 193}`, text.slice(0, 175), date, count, ` ${labels.join(' ')} `);
    }
  }
  db?.exec(`INSERT INTO fts SELECT account,id,subject,from_names,snippet FROM threads;
    INSERT INTO fts_map SELECT account,id,rowid FROM fts; COMMIT`);
  google.faults([{ path: '.*', action: 'delay-before', ms: 60, times: 1000000 }]);
}

function quota(requests) {
  let total = 0, peak = 0;
  for (const email of accounts) {
    let used = 0, first = 0;
    const window = [];
    for (const { account, at, path } of requests) {
      if (account !== email || !path.includes('/gmail/')) continue;
      const cost = path.endsWith('/profile') || path.includes('/settings/') ? 1 : path.endsWith('/history') ? 2 :
        path.endsWith('/messages/send') ? 100 : path.includes('/messages') ? 5 : 10;
      while (first < window.length && window[first].at <= at - 1000) used -= window[first++].cost;
      window.push({ at, cost });
      total += cost;
      peak = Math.max(peak, used += cost);
    }
  }
  return { total, peak };
}

test('first pass and restart after interrupted sync', { skip: skip || !run('sync') }, async t => {
  const { google, core } = await fixture(t, { accounts });
  seed(google);
  let maxBurst = 0;
  for (let i = 0; i < 6; i++) {
    const first = google.requests().length, start = performance.now();
    const host = await core();
    const file = join(host.home, 'data/cache.db');
    const db = new DatabaseSync(file);
    const call = await host.pair();
    await until(() => call('list', inbox), r => r.length > 0, 'usable inbox');
    const usable = performance.now() - start;
    if (!i) await host.restart('SIGKILL');
    const done = db.prepare('SELECT count(*) AS n FROM sync');
    await until(() => done.get().n, n => n === 3, 'three sync points', 90000);
    const elapsed = performance.now() - start;
    const { peak, total } = quota(google.requests().slice(first));
    const rss = Number(/VmHWM:\s+(\d+)/.exec(readFileSync(`/proc/${host.pid()}/status`, 'utf8'))[1]);
    const count = db.prepare('SELECT count(*) AS n FROM threads').get().n;
    assert.ok(count >= 600);
    await host.stop();
    db.close();
    if (!i) { console.log('SIGKILL recovered', count); continue; }
    maxBurst = Math.max(maxBurst, peak);
    for (const [name, value] of Object.entries({ usable, elapsed, peak, total, rss, count, bytes: statSync(file).size })) record(name, value);
  }
  report();
  // The core reserves 250 per second. Requests can still bunch up on their way here.
  assert.ok(maxBurst <= 320, `Peak per-account cost: ${maxBurst} units/s`);
});

test('full inbox, indexed search and cached startup', { skip: skip || mode === 'sync' }, async t => {
  const { google, core } = await fixture(t, { accounts });
  const host = await core();
  const file = join(host.home, 'data/cache.db');
  const db = new DatabaseSync(file);
  t.after(() => db.close());
  const synced = db.prepare('SELECT count(*) AS n FROM sync');
  await until(() => synced.get().n, n => n === 3, 'empty mailbox sync');
  const call = await host.pair();
  await host.stop();
  seed(google, db);
  // The seed isn't a history delta. Start history immediately after it.
  for (const email of accounts) {
    db.prepare('UPDATE sync SET history_id=? WHERE account=?').run(google.historyId(email), email);
  }
  const checkpoint = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)');
  assert.equal(checkpoint.get().busy, 0);
  console.log('seed bytes', statSync(file).size);
  if (run('cache')) {
    const plans = [
      ['a', 'b', 'c'].map(a => `SELECT * FROM threads WHERE account='${a}' AND labels LIKE '% INBOX %'`).join(' UNION ALL ') + ' ORDER BY date DESC LIMIT 3000',
      `SELECT * FROM threads WHERE account IN ('a','b','c') AND labels LIKE '% INBOX %' ORDER BY date DESC LIMIT 3000`,
      `SELECT * FROM threads WHERE account='a' AND labels LIKE '% INBOX %' ORDER BY date DESC LIMIT 3000`,
      `SELECT t.* FROM threads t JOIN fts f ON f.account=t.account AND f.id=t.id WHERE fts MATCH 'Workshop*'
       AND t.account IN ('a','b','c') AND t.labels NOT LIKE '% TRASH %' AND t.labels NOT LIKE '% SPAM %' ORDER BY t.date DESC LIMIT 200`,
      `SELECT json FROM bodies WHERE account='a' AND id='b'`,
    ];
    for (const query of plans) console.log('plan', db.prepare('EXPLAIN QUERY PLAN ' + query).all().map(r => r.detail));
  }
  const rounds = run('cache') ? 5 : 1;
  for (let i = 0; i < rounds; i++) {
    if (i) await host.stop();
    const start = performance.now();
    await host.boot();
    const rows = await call('list', inbox);
    record('cached startup', performance.now() - start);
    assert.equal(rows.length, 3000);
    assert.deepEqual(rows.slice(0, 3).map(r => r.account), accounts);
    if (mode && !run('cache')) break;
    for (const [name, cmd, args] of [
      ['list', 'list', inbox], ['one account', 'list', { ...inbox, account }],
      ['starred', 'list', { ...inbox, view: 'starred' }], ['sent', 'list', { ...inbox, view: 'sent' }],
      ...['Lakeside', 'Workshop Lakeside', 'from:Editor17', 'Workshop', 'absentword'].map(q => [q, 'search_local', { q, account: 'all' }]),
    ]) {
      const tries = mode ? 10 : 1, cpu = mode && cpuMs(host.pid());
      let result, ms;
      for (let j = 0; j < tries; j++) {
        const then = performance.now();
        result = await call(cmd, args);
        ms = performance.now() - then;
        record(name, ms);
      }
      if (mode) record(name + ' CPU', (cpuMs(host.pid()) - cpu) / tries);
      assert.ok(ms < 2500, `${name}: ${ms} ms`);
      if (name === 'absentword') assert.equal(result.length, 0);
      else assert.ok(result.length && result.every((r, j) => !j || r.date <= result[j - 1].date), name);
      if (name === 'Workshop') assert.equal(result.length, 200);
      if (name === 'Workshop Lakeside') assert.ok(result.every(r => r.subject.startsWith(name)));
      if (name === 'one account') assert.ok(result.every(r => r.account === account));
      if (name === 'starred') assert.ok(result.every(r => r.labels.includes('STARRED')));
    }
  }
  report();
  if (!mode) {
    // Sixty concurrent, genuinely cold opens need more than two seconds of quota.
    const ids = db.prepare('SELECT id FROM threads WHERE account=? ORDER BY date LIMIT 60').all(account);
    const first = google.requests().length;
    const threads = await Promise.all(ids.map(({ id }) => call('thread', { account, id })));
    assert.deepEqual(threads.map(t => t.id), ids.map(t => t.id));
    const { peak, total } = quota(google.requests().slice(first));
    assert.ok(total >= 600 && peak <= 400, `Cold opens: ${total} units, peak ${peak} units/s`);
  }
  if (run('ui') || run('history') || run('day') || run('idle')) {
    const { exercise } = await import('./scale-browser.mjs');
    await exercise({ host, call, google, db, accounts, run, record, report, quota });
  }
});
