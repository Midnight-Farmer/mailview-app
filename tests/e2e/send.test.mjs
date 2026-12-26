// MAILVIEW_BIN=/path/to/testkit/mailview node --test tests/e2e/send.test.mjs
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { account, fixture, skip, until } from './harness.mjs';

const minute = 60_000, hour = 60 * minute;
const warning = 'Gmail did not confirm this mail. Check Sent before you send it again.';
const unsure = 'Gmail has not confirmed the first copy of this message. Check Sent before you send another.';
const sendPath = '/messages/send$';
const send = (action, extra) => ({ method: 'POST', path: sendPath, action, ...extra });
const mail = (sendId, extra) => ({ account, from: account, to: 'finch@example.org', subject: sendId,
  html: '<p>Please review.</p>', sendId, ...extra });
const large = { uploads: [{ filename: 'map.txt', data: Buffer.alloc(2_400_000, 65).toString('base64') }] };

async function setup(t, mode = 'later', opts) {
  const { google, core } = await fixture(t);
  const host = await core(opts);
  const mac = mode === 'linked' && await core();
  const call = await host.pair(mac);
  const count = id => google.deliveries().filter(d => d.sendId === id).length;
  const status = sendId => call('send_status', { sendId });
  const wait = (id, ...states) => until(() => status(id), r => states.includes(r.state), `${id}: ${states.join(' or ')}`);
  const submit = (req, at = host.now()) => mode === 'undo' ? call('send', { req, delayMs: 5000 }) : call('schedule_send', { req, at });
  async function due(req) {
    const row = await submit(req);
    if (mode === 'undo') {
      assert.ok(row.left > 0 && row.left <= 5000);
      await host.advance(5100);
      await host.restart();
    }
    return row.sid ?? row;
  }
  async function finish(id, deliveries, state = 'sent') {
    if (state === 'held' && (await wait(id, 'checking', 'held', 'sent')).state === 'checking') {
      await host.advanceChecks(91_000);
    }
    const r = await wait(id, 'held', 'sent');
    const actual = [count(id), r.state, r.error];
    assert.deepEqual(actual, [deliveries, state, state === 'held' ? warning : null], `${id}: ${JSON.stringify(actual)}`);
    const rows = (await call('list_scheduled')).filter(row => row.sid === r.sid);
    if (state === 'held') {
      assert.equal(rows[0].summary.held, true);
      assert.equal(rows[0].summary.uncertain, true);
      assert.equal(rows[0].summary.error, warning);
    } else assert.deepEqual(rows, []);
  }
  return { host, google, mac, call, count, status, wait, submit, due, finish };
}

const faults = [
  ['lost', send('drop-after')], ['half', send('half-answer')],
  ['broken', send('status-after', { code: 200, body: Buffer.from('{') })],
  ['empty', send('status', { code: 200, body: {} }), 0],
  ...[429, 500, 503].flatMap(code => [
    [`${code}-after`, send('status-after', { code, body: {} })], [`${code}-before`, send('status', { code, body: {} }), 0],
  ]),
  ['gateway', send('html-502'), 0], ['expired', send('status', { code: 401 })],
  ['slow', send('delay-after', { ms: 2400 })],
];

for (const mode of ['undo', 'later', 'linked']) {
  for (const size of ['json', 'upload']) {
    test(`${mode} ${size} answers`, { skip }, async t => {
      const { google, due, finish } = await setup(t, mode);
      for (const [id, fault, deliveries = 1] of faults) await t.test(id, async () => {
        google.faults([fault]);
        const start = google.requests().length;
        await due(mail(id, size === 'upload' ? large : {}));
        await finish(id, deliveries, deliveries ? 'sent' : 'held');
        const posts = google.requests().slice(start).filter(r => r.path.endsWith('/messages/send'));
        assert.equal(posts.length, id === 'expired' ? 2 : 1);
        assert.ok(posts.every(r => r.path.startsWith('/upload/') === (size === 'upload')));
        if (id === 'expired') assert.ok(google.requests().slice(start).some(r => r.path === '/token' && r.at >= posts[0].at));
        if (id === 'slow') assert.equal(posts[0].status, 0, 'the timeout, not the delayed reply, settled the send');
      });
    });
  }
}

for (const offset of [10 * minute, -10 * minute]) {
  test(`lost answer, host skew ${offset}`, { skip }, async t => {
    const { google, due, finish } = await setup(t, 'later', { offset });
    google.faults([send('drop-after')]);
    await due(mail('skew'));
    await finish('skew', 1);
  });
}

for (const lag of [5000, minute, 5 * minute]) {
  test(`Sent lag ${lag} resolves without a second POST`, { skip }, async t => {
    const { host, google, due, finish, submit, wait, call } = await setup(t);
    google.indexLagMs(lag);
    google.faults([send('drop-after')]);
    const req = mail('unindexed');
    await due(req);
    const quiet = await wait(req.sendId, 'checking', 'held');
    assert.equal(quiet.state, 'checking');
    assert.equal(quiet.error, null);
    await host.advance(2 * hour);
    assert.equal((await submit(req)).attempted, true);
    let previous = 0;
    for (const at of [10_000, 30_000, 90_000, 300_000]) {
      await host.advanceChecks(at - previous + 5);
      if (lag <= at) break;
      previous = at;
      const row = await until(() => call('list_scheduled'), rows => rows[0]?.summary.checked >= at, 'Sent check');
      assert.equal(row[0].summary.held, at >= 90_000);
      if (at >= 90_000) assert.equal(row[0].summary.error, warning);
      else assert.ok(!row[0].summary.error);
    }
    await wait(req.sendId, 'sent');
    await finish(req.sendId, 1);
    assert.equal(google.requests().filter(r => r.path.endsWith('/messages/send')).length, 1);
  });
}

test('unknown 503 remains held through every check, even after a restart', { skip }, async t => {
  const { host, google, call, due, finish } = await setup(t);
  google.faults([send('status', { code: 503 })]);
  await due(mail('no-receipt'));
  await finish('no-receipt', 0, 'held');
  let elapsed = 91_000;
  for (const at of [5 * minute, 15 * minute, hour, 6 * hour]) {
    await host.advanceChecks(at - elapsed + 5);
    elapsed = at;
    const [row] = await until(() => call('list_scheduled'), rows => rows[0]?.summary.checked >= at, `check at ${at}`);
    assert.equal(row.summary.error, warning);
  }
  const n = google.requests().length;
  await host.restart();
  await until(() => google.requests().slice(n), rs => rs.some(r => r.path.endsWith('/messages')), 'startup check');
  await finish('no-receipt', 0, 'held');
  assert.equal(google.requests().filter(r => r.path.endsWith('/messages/send')).length, 1);
});

for (const [mode, reason] of [['undo', 'rateLimitExceeded'], ['later', 'userRateLimitExceeded'], ['linked', 'RESOURCE_EXHAUSTED']]) {
  test(`${mode} documented quota rejection: ${reason}`, { skip }, async t => {
    const { google, host, due, wait, finish } = await setup(t, mode);
    const error = reason === 'RESOURCE_EXHAUSTED' ? { status: reason } : { errors: [{ reason }] };
    google.faults([send('status', { code: 429, body: { error } })]);
    await due(mail('quota'));
    const state = await wait('quota', 'retrying', 'checking', 'held');
    assert.equal(state.state, 'retrying');
    assert.match(state.error, /minute/);
    // Stop first: a core that is still cooling would take the due retry and wait another minute.
    await host.stop();
    await host.advance(65_000);
    await host.boot();
    await finish('quota', 1);
    const paths = google.requests().map(r => r.path).filter(p => p.endsWith('/messages') || p.endsWith('/messages/send'));
    assert.deepEqual(paths.map(p => p.endsWith('/send')), [true, false, true]);
  });
}

test('even a Google-shaped quota response gets a Sent look before retry', { skip }, async t => {
  const { google, host, due, wait, finish } = await setup(t);
  google.faults([send('status-after', { code: 429 })]);
  await due(mail('quota-after'));
  await wait('quota-after', 'retrying');
  await host.stop();
  await host.advance(65_000);
  await host.boot();
  await finish('quota-after', 1);
  assert.equal(google.requests().filter(r => r.path.endsWith('/messages/send')).length, 1);
});

test('a lost answer followed by a failed Sent check stays recoverable', { skip }, async t => {
  const { google, due, finish } = await setup(t);
  google.faults([send('drop-after'), { method: 'GET', path: '/messages$', action: 'status', code: 403, times: 10 }]);
  await due(mail('no-check'));
  await finish('no-check', 1, 'held');
});

test('a sent receipt survives a fast clock at startup and a replay', { skip }, async t => {
  const { host, submit, finish, status } = await setup(t);
  const req = mail('old');
  await submit(req);
  await finish('old', 1);
  await host.advance(4 * 24 * hour);
  await host.restart();
  const receipt = await status('old');
  const replay = await submit(req);
  await finish('old', 1);
  assert.equal(receipt.state, 'sent');
  assert.equal(replay.alreadySent, true);
});

for (const mode of ['undo', 'later', 'linked']) {
  for (const size of ['json', 'upload']) {
    test(`${mode} ${size} Gmail commits after the timeout`, { skip }, async t => {
      const { host, google, due, wait, finish, count } = await setup(t, mode);
      const id = 'late';
      google.faults([send('accept-then-commit-late', { ms: 3500 })]);
      await due(mail(id, size === 'upload' ? large : {}));
      await wait(id, 'checking');
      assert.equal(count(id), 0);
      const elapsed = size === 'upload' ? 120_000 : 45_000;
      google.clockOffsetMs(elapsed);
      await host.advance(elapsed);
      if (elapsed > 90_000) await finish(id, 0, 'held');
      await until(() => count(id), n => n > 0, 'late delivery');
      await host.advanceChecks(elapsed > 90_000 ? 210_000 : 91_000);
      await wait(id, 'sent');
      await finish(id, 1);
    });

    test(`${mode} ${size} connection refused, offline for an hour`, { skip }, async t => {
      const { host, google, due, wait, count, finish, call } = await setup(t, mode);
      const id = 'offline';
      const req = mail(id, size === 'upload' ? large : {});
      if (mode !== 'undo') await call('send_as', { account });
      await google.down(true);
      await due(req);
      await wait(id, 'retrying');
      assert.equal(count(id), 0);
      await host.advance(hour);
      await google.down(false);
      await host.restart();
      await finish(id, 1);
    });
  }

  test(`${mode} refresh is rejected when Gmail expires a token`, { skip }, async t => {
    const { google, submit, wait, count, host, call } = await setup(t, mode);
    const id = 'no-auth';
    await call('send_as', { account });
    google.faults([send('status', { code: 401 }),
      { path: '/token', action: 'status', code: 401, body: { error: 'invalid_grant' }, times: 100 }]);
    await submit(mail(id));
    const r = await wait(id, 'held', 'retrying');
    assert.match(r.error, /invalid_grant/);
    assert.equal(count(id), 0);
    assert.equal(r.state, mode === 'undo' ? 'held' : 'retrying');
    if (r.state === 'retrying') {
      google.faults([]);
      await host.advance(6 * minute);
      await host.restart();
      await wait(id, 'sent');
      assert.equal(count(id), 1);
    }
  });
}

for (const signal of ['SIGKILL', 'SIGTERM']) {
  for (const point of ['waiting', 'preparing', 'posting', 'accepted', 'cleanup']) {
    test(`${signal} while ${point}`, { skip }, async t => {
      const { host, google, submit, call, finish, status } = await setup(t);
      const id = 'restart';
      const req = mail(id);
      if (point === 'cleanup') req.draftId = (await call('save_draft', { req })).draftId;
      const block = {
        preparing: { method: 'GET', path: '/settings/sendAs$', action: 'delay-before' },
        posting: send('delay-before'),
        accepted: send('delay-after'),
        cleanup: { method: 'DELETE', path: '/drafts/', action: 'delay-before' },
      }[point];
      if (block) google.faults([{ ...block, ms: 8000 }]);
      await submit(req, host.now() + (block ? 0 : minute));
      if (block) {
        await until(() => google.faults()[0].times, n => n === 0, point);
        assert.equal((await status(id)).state, point === 'cleanup' ? 'sent' : 'sending');
      } else assert.equal((await status(id)).state, 'waiting');
      if (point === 'accepted') {
        // The old process owns the store even after the POST has arrived.
        const second = host.launch();
        const [code] = await once(second, 'exit');
        assert.equal(code, 0);
        assert.equal((await status(id)).state, 'sending');
      }
      await host.stop(signal);
      await host.advance(8 * hour);
      await host.boot();
      if (point === 'posting') await finish(id, 0, 'held');
      else await finish(id, 1);
    });
  }
}

test('more than one page of newer Sent mail after a crash', { skip }, async t => {
  const { host, google, submit, count, finish } = await setup(t);
  google.faults([send('delay-after', { ms: 8000 })]);
  await submit(mail('paged'));
  await until(() => count('paged'), Boolean, 'acceptance');
  await host.stop('SIGKILL');
  for (let i = 0; i < 36; i++) google.addMail({ account, from: account, labels: ['SENT'], text: `newer ${i}` });
  await host.advance(2 * hour);
  await host.boot();
  await finish('paged', 1);
  assert.ok(google.requests().filter(r => r.path.endsWith('/messages')).length >= 2);
});

for (const shift of [2 * hour, -2 * hour]) {
  test(`clock changes ${shift} during undo and Send later`, { skip }, async t => {
    const { host, call, submit, count, finish, wait } = await setup(t);
    const scheduled = mail('wall');
    const dueAt = host.now() + hour;
    await submit(scheduled, dueAt);
    const req = mail('elapsed');
    const start = performance.now();
    const row = await call('send', { req, delayMs: 5000 });
    await host.advance(shift);
    const replay = await call('send', { req, delayMs: 5000 });
    assert.equal(replay.sid, row.sid);
    assert.ok(replay.left > 0 && replay.left <= 5000, `remaining: ${replay.left}`);
    assert.equal(count('elapsed'), 0);
    await wait('elapsed', 'sent');
    assert.ok(performance.now() - start >= 4950);
    await finish('elapsed', 1);
    if (shift < 0) {
      assert.equal(count('wall'), 0);
      await host.advance(8 * hour);
      await submit(scheduled, dueAt);
    }
    await finish('wall', 1);
  });

  test(`clock changes ${shift} after Gmail accepts`, { skip }, async t => {
    const { host, google, submit, count, finish } = await setup(t);
    google.faults([send('delay-after', { ms: 8000 })]);
    await submit(mail('jump'));
    await until(() => count('jump'), Boolean, 'delivery');
    await host.stop('SIGKILL');
    await host.advance(shift);
    await host.boot();
    await finish('jump', 1);
  });
}

for (const stage of ['claim', 'receipt']) {
  test(`database rejects the ${stage} write`, { skip }, async t => {
    const { host, submit, count, status, finish } = await setup(t);
    const db = new DatabaseSync(join(host.home, 'data/cache.db'));
    t.after(() => db.close());
    const event = stage === 'claim' ? 'UPDATE OF claimed ON scheduled WHEN NEW.claimed=1' : 'INSERT ON send_log';
    db.exec(`CREATE TRIGGER full BEFORE ${event} BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    await submit(mail('disk'));
    if (stage === 'receipt') await until(() => count('disk'), Boolean, 'Gmail delivery');
    await delay(200);
    assert.equal((await status('disk')).state, stage === 'claim' ? 'waiting' : 'sending');
    await host.stop('SIGKILL');
    db.exec('DROP TRIGGER full');
    await host.advance(4 * 24 * hour);
    await host.boot();
    await finish('disk', 1);
  });
}

test('reply, Sent evidence, and draft cleanup failure', { skip }, async t => {
  const { google, call, submit, finish, host } = await setup(t);
  const { threadId } = google.addMail({ account, subject: 'reply', text: 'Question' });
  const req = mail('reply', { threadId, inReplyTo: '<question@example.org>' });
  google.indexLagMs(5 * minute);
  req.draftId = (await call('save_draft', { req })).draftId;
  google.faults([send('drop-after'), { method: 'DELETE', path: '/drafts/', action: 'status', code: 403 }]);
  await submit(req);
  await finish('reply', 1);
  const cleanup = await until(() => google.requests().find(r => r.method === 'DELETE'), Boolean, 'draft cleanup');
  assert.equal(cleanup.status, 403);
  assert.ok(cleanup.at >= google.deliveries()[0].at);
  await host.advance(8 * hour);
  await host.restart();
  assert.equal((await submit(req)).alreadySent, true);
  await finish('reply', 1);
});

test('an unconfirmed draft stays intact and Edit alone does not authorize a second POST', { skip }, async t => {
  const { google, submit, call, finish } = await setup(t);
  const req = mail('uncertain');
  req.draftId = (await call('save_draft', { req })).draftId;
  google.indexLagMs(5 * minute);
  google.faults([send('status-after', { code: 200, body: Buffer.from('{') })]);
  const sid = await submit(req);
  await finish(req.sendId, 1, 'held');
  const edit = await call('cancel_scheduled', { sid });
  assert.equal(edit.draftId, req.draftId);
  assert.equal(edit.html, req.html);
  assert.equal(edit.prior.account, account);
  await submit(edit);
  await finish(req.sendId, 1, 'held');
  assert.equal(google.requests().some(r => r.method === 'DELETE'), false);
});

test('a late receipt while editing is visible before another send', { skip }, async t => {
  const { host, google, submit, status, call, finish } = await setup(t);
  google.indexLagMs(5 * minute);
  google.faults([send('drop-after')]);
  const req = mail('late-edit');
  const sid = await submit(req);
  await finish(req.sendId, 1, 'held');
  await call('cancel_scheduled', { sid });
  assert.equal((await status(req.sendId)).state, 'taken');
  await host.advanceChecks(5 * minute);
  assert.equal((await status(req.sendId)).state, 'sent');
  assert.equal(google.deliveries().length, 1);
});

test('background confirmation runs the draft and reminder work once', { skip }, async t => {
  const { host, google, submit, wait, call, finish } = await setup(t);
  const req = mail('cleanup', { remindAt: host.now() + hour });
  req.draftId = (await call('save_draft', { req })).draftId;
  google.indexLagMs(minute);
  google.faults([send('drop-after')]);
  await submit(req);
  await wait(req.sendId, 'checking');
  assert.equal(google.requests().some(r => r.method === 'DELETE'), false);
  await host.advanceChecks(91_000);
  await finish(req.sendId, 1);
  await until(() => call('snooze_times'), rows => Object.values(rows).some(([at, kind]) => kind === 'remind' && at === req.remindAt), 'reminder');
  assert.equal(google.requests().filter(r => r.method === 'DELETE').length, 1);
});

for (const uncertain of [true, false]) {
  test(`draft ID survives ${uncertain ? 'alarm and confirmed retry' : 'Undo inside five seconds'} and edit`, { skip }, async t => {
    const { google, call, due, submit, finish } = await setup(t, 'undo');
    const req = mail('draft-edit');
    req.draftId = (await call('save_draft', { req })).draftId;
    let sid;
    if (uncertain) {
      google.faults([send('html-502')]);
      sid = await due(req);
      await finish(req.sendId, 0, 'held');
    } else {
      const row = await submit(req);
      assert.ok(row.left > 0 && row.left <= 5000);
      sid = row.sid;
    }
    const edit = await call('cancel_scheduled', { sid });
    assert.equal(edit.draftId, req.draftId);
    assert.equal(edit.sendId, req.sendId);
    assert.equal(!!edit.prior, uncertain);
    edit.html = '<p>Revised text.</p>';
    edit.subject = 'Updated draft';
    if (uncertain) edit.meta = { confirmedRetry: true };
    const saved = await call('save_draft', { req: edit });
    assert.equal(saved.draftId, req.draftId);
    edit.draftMessageId = saved.draftMessageId;
    await due(edit);
    await finish(req.sendId, 1);
    await until(() => google.requests(), rs => rs.some(r => r.method === 'DELETE' && r.path.endsWith(req.draftId) && r.status === 204), 'draft removed');
    assert.equal(google.requests().filter(r => r.path.endsWith('/messages/send')).length, uncertain ? 2 : 1);
    assert.equal(google.deliveries().length, 1);
  });
}

test('explicit retry after checking Sent is consumed before the next POST', { skip }, async t => {
  const { google, submit, call, host, count, finish } = await setup(t);
  const req = mail('confirm');
  google.faults([send('html-502')]);
  const sid = await submit(req);
  await finish(req.sendId, 0, 'held');
  const edit = await call('cancel_scheduled', { sid });
  edit.meta = { confirmedRetry: true };
  google.indexLagMs(5 * minute);
  google.faults([send('delay-after', { ms: 8000 })]);
  await submit(edit);
  await until(() => count(req.sendId), Boolean, 'acceptance');
  await host.restart('SIGKILL');
  await finish(req.sendId, 1, 'held');
});

for (const mode of ['undo', 'linked']) {
  test(`${mode} host saved the send but the device lost its reply`, { skip }, async t => {
    const { submit, host, call, finish } = await setup(t, mode);
    const req = mail('device');
    const at = host.now() + minute;
    host.loseAnswer(mode === 'undo' ? '/api/invoke/send/queued' : '/api/paired/schedule_send');
    await assert.rejects(submit(req, at), /fetch failed/);
    const row = await submit(req, at);
    assert.deepEqual((await call('list_scheduled')).map(item => item.sid), [row.sid ?? row]);
    await host.advance(2 * minute);
    await host.restart();
    await finish(req.sendId, 1);
  });
}

test('replaying a phone request without delay also goes through the ledger', { skip }, async t => {
  const { call, finish } = await setup(t);
  const req = mail('direct');
  await Promise.all([call('send', { req }), call('send', { req })]);
  await finish(req.sendId, 1);
  assert.equal((await call('send', { req })).alreadySent, true);
});

test('Undo and cancel stay cancelled across clock jumps and pruning', { skip }, async t => {
  const { host, google, call, submit, status } = await setup(t, 'undo');
  const req = mail('cancel');
  const { sid } = await submit(req);
  await host.advance(2 * hour);
  const cancelled = await call('cancel_scheduled', { sid });
  assert.equal(cancelled.html, req.html);
  await host.advance(4 * 24 * hour);
  await host.restart();
  assert.equal((await submit(req)).cancelled, true);
  assert.equal((await status(req.sendId)).state, 'taken');
  assert.equal(google.deliveries().length, 0);
});

test('50 scheduled at the same instant, replayed through the linked Mac', { skip }, async t => {
  const { host, mac, google, submit, status, call } = await setup(t, 'linked');
  const at = host.now() + hour;
  const batch = Array.from({ length: 50 }, (_, i) => mail(`batch-${i}`));
  for (const req of batch) await submit(req, at);
  assert.match(await mac.cli('scheduled'), /batch-/);
  assert.equal(google.deliveries().length, 0);
  await host.advance(8 * hour);
  for (const req of batch) await submit(req, at);
  // A send costs 100 quota units, so at most two leave each second.
  await until(() => call('list_scheduled'), rows => !rows.length, 'empty queue', 90000);
  assert.deepEqual(google.deliveries().map(d => d.sendId).sort(), batch.map(r => r.sendId).sort());
  for (const req of batch) assert.equal((await status(req.sendId)).state, 'sent');
});

async function drafts(google) {
  const res = await fetch(`${google.url}/gmail/v1/users/me/drafts`, { headers: { authorization: `Bearer fake-access-${account}` } });
  return (await res.json()).drafts || [];
}
const noDrafts = google => until(() => drafts(google), rows => !rows.length, 'no draft left');

test('a sent mail does not delete newer text in its draft', { skip }, async t => {
  const { google, host, call, submit, finish } = await setup(t);
  const req = mail('rewrite');
  const { draftId, threadId } = await call('save_draft', { req });
  await submit({ ...req, draftId, threadId }, host.now() + hour);
  const rewrite = { ...mail('unused'), sendId: undefined, draftId, threadId, html: '<p>New text.</p>', meta: { text: 'New text.', sendId: req.sendId } };
  await call('save_draft', { req: rewrite });
  await host.advance(2 * hour);
  await host.restart();
  await finish(req.sendId, 1);
  await delay(500);
  assert.deepEqual((await drafts(google)).map(d => d.id), [draftId]);
  const draft = await call('open_draft', { account, threadId });
  assert.equal(draft.text, 'New text.');
  // The kept draft is a mail of its own now.
  await submit({ ...rewrite, sendId: draft.sendId || 'second' });
  await finish('second', 1);
  await noDrafts(google);
});

for (const wait of ['before', 'after']) {
  test(`a draft save that ends ${wait} the delivery leaves no draft`, { skip }, async t => {
    const { google, host, call, submit, finish } = await setup(t);
    const req = mail('saving');
    if (wait === 'before') Object.assign(req, await call('save_draft', { req }), { atts: undefined });
    google.faults([{ method: req.draftId ? 'PUT' : 'POST', path: '/drafts', action: 'delay-before', ms: 2500 }]);
    const saving = call('save_draft', { req: { ...req, meta: { sendId: req.sendId } } });
    await until(() => google.faults()[0].times, n => n === 0, 'save in flight');
    await submit(req, host.now() + (wait === 'before' ? minute : 0));
    if (wait === 'before') {
      await saving;
      await host.advance(hour);
      await host.restart();
    }
    await finish(req.sendId, 1);
    await saving;
    await noDrafts(google);
    assert.equal(google.deliveries().length, 1);
  });
}

test('a quota answer before the POST waits instead of holding the mail', { skip }, async t => {
  const { google, host, call, due, wait, finish } = await setup(t, 'undo');
  const req = mail('early-quota');
  req.draftId = (await call('save_draft', { req })).draftId;
  google.faults([{ method: 'GET', path: '/drafts/', action: 'status', code: 429, times: 4 }]);
  await due(req);
  const state = await wait(req.sendId, 'retrying', 'held');
  assert.equal(state.state, 'retrying');
  assert.match(state.error, /minute/);
  google.faults([]);
  await host.stop();
  await host.advance(65_000);
  await host.boot();
  await finish(req.sendId, 1);
});

test('the edited version can use the draft after the first one was found in Sent', { skip }, async t => {
  const { host, google, submit, call, finish } = await setup(t);
  const req = mail('first');
  req.draftId = (await call('save_draft', { req })).draftId;
  google.indexLagMs(5 * minute);
  google.faults([send('drop-after')]);
  await submit(req);
  await finish(req.sendId, 1, 'held');
  const [{ sid }] = await call('list_scheduled');
  const edit = { ...await call('cancel_scheduled', { sid }), html: '<p>Revised.</p>', meta: { confirmedRetry: true } };
  Object.assign(edit, await call('save_draft', { req: edit }), { atts: undefined });
  await host.advanceChecks(5 * minute);
  await submit(edit);
  const [row] = await until(() => call('list_scheduled'), rows => /first version was sent/.test(rows[0]?.summary.error), 'first version found');
  const second = await call('cancel_scheduled', { sid: row.sid });
  assert.notEqual(second.sendId, req.sendId);
  await submit(second);
  await finish(second.sendId, 1);
  await noDrafts(google);
});

test('a lost answer to Discard still returns the text for Undo', { skip }, async t => {
  const { google, call } = await setup(t);
  const { draftId } = await call('save_draft', { req: mail('discard') });
  google.faults([{ method: 'DELETE', path: '/drafts/', action: 'drop-after' }]);
  const saved = await call('delete_draft', { account, draftId });
  assert.equal(saved.length, 1);
  await call('restore_drafts', { account, saved });
  assert.equal((await drafts(google)).length, 1);
});

test('the first of two drafts stays recoverable when the second cannot be deleted', { skip }, async t => {
  const { google, call } = await setup(t);
  const { threadId } = google.addMail({ account, subject: 'two', text: 'Question' });
  for (const id of ['one', 'two']) await call('save_draft', { req: mail(id, { threadId }) });
  const remove = { method: 'DELETE', path: '/drafts/' };
  google.faults([{ ...remove, action: 'delay-before', ms: 0 }, { ...remove, action: 'status', code: 403 }]);
  const saved = await call('delete_drafts', { account, threadId });
  assert.equal(saved.length, 1);
  await call('restore_drafts', { account, saved });
  assert.equal((await drafts(google)).length, 2);
});

test('a broken account list after a crash cannot lead to a second send', { skip }, async t => {
  const { host, google, submit, count, finish } = await setup(t);
  google.faults([send('delay-after', { ms: 8000 })]);
  await submit(mail('broken-list'));
  await until(() => count('broken-list'), Boolean, 'acceptance');
  await host.stop('SIGKILL');
  const file = join(host.home, '.config/mailview/accounts.json');
  const saved = await readFile(file, 'utf8');
  await writeFile(file, '[{"email":');
  await host.boot();
  // No device command works without the list, so look at the row itself.
  const db = new DatabaseSync(join(host.home, 'data/cache.db'), { readOnly: true });
  t.after(() => db.close());
  await until(() => JSON.parse(db.prepare('SELECT summary FROM scheduled').get().summary), s => s.error || s.uncertain, 'first check');
  await writeFile(file, saved);
  await host.advance(6 * minute);
  await host.advanceChecks(91_000);
  await finish('broken-list', 1);
});

async function gmail(google, path) {
  return (await fetch(`${google.url}/gmail/v1/users/me${path}`, { headers: { authorization: `Bearer fake-access-${account}` } })).json();
}
async function draftHtml(google, id) {
  const { message } = await gmail(google, `/drafts/${id}`);
  const html = part => part.mimeType === 'text/html' ? part.body.data : part.parts?.map(html).find(Boolean);
  return Buffer.from(html(message.payload), 'base64url').toString();
}
// Two pictures with one name, kept from another mail.
function pictures(google) {
  const { id } = google.addMail({ account, subject: 'pictures', text: 'Two', attachments: ['first', 'second'].map(text => ({ filename: 'image.png', mimeType: 'image/png', text })) });
  return [0, 1].map(i => ({ messageId: id, id: `att${i}`, filename: 'image.png', mimeType: 'image/png' }));
}
async function sentFiles(google) {
  const [{ messageId }] = google.deliveries();
  const { payload } = await gmail(google, `/messages/${messageId}`);
  const files = (payload.parts || []).filter(p => p.filename);
  return Promise.all(files.map(async f => {
    const { data } = await gmail(google, `/messages/${messageId}/attachments/${f.body.attachmentId}`);
    return Buffer.from(data, 'base64url').toString();
  }));
}
// What a composer keeps of a save.
const saved = ({ draftId, draftMessageId, threadId, atts }) => ({ draftId, draftMessageId, threadId, forwardAttachments: atts });

for (const [kept, expected] of [[[0, 1], ['first', 'second']], [[1], ['second']]]) {
  test(`Send during a save sends the right ${kept.length} of two pictures with one name`, { skip }, async t => {
    const { google, host, call, submit, finish } = await setup(t);
    const req = mail('pictures', { forwardAttachments: pictures(google) });
    const meta = { sendId: req.sendId };
    Object.assign(req, saved(await call('save_draft', { req: { ...req, meta } })));
    google.faults([{ method: 'PUT', path: '/drafts', action: 'delay-before', ms: 1500 }]);
    const saving = call('save_draft', { req: { ...req, meta } });
    await until(() => google.faults()[0].times, n => n === 0, 'save in flight');
    await submit({ ...req, forwardAttachments: kept.map(i => req.forwardAttachments[i]) }, host.now() + minute);
    await saving;
    await host.advance(hour);
    await host.restart();
    await finish(req.sendId, 1);
    assert.deepEqual(await sentFiles(google), expected);
  });
}

test('a mail whose kept file is gone is held, not sent with another file', { skip }, async t => {
  const { google, host, call, submit, wait } = await setup(t);
  const [picture] = pictures(google);
  const req = mail('file-gone', { forwardAttachments: [picture] });
  Object.assign(req, saved(await call('save_draft', { req: { ...req, meta: { sendId: req.sendId } } })));
  await submit(req, host.now() + hour);
  const replaced = { ...req, forwardAttachments: [], uploads: [{ filename: 'image.png', data: Buffer.from('third').toString('base64') }] };
  await call('save_draft', { req: { ...replaced, sendId: undefined, meta: { sendId: 'other' } } });
  await host.advance(2 * hour);
  await host.restart();
  const row = await wait(req.sendId, 'held', 'sent', 'retrying');
  assert.equal(row.state, 'held');
  assert.match(row.error, /Could not get the file image\.png/);
  assert.equal(google.deliveries().length, 0);
});

for (const files of [0, 1]) test(`a save with ${files} kept files never replaces a version that another composer wrote`, { skip }, async t => {
  const { google, host, call, submit } = await setup(t);
  const req = mail('old-text', { html: '<p>Old text.</p>', forwardAttachments: pictures(google).slice(0, files) });
  const meta = { sendId: req.sendId };
  Object.assign(req, saved(await call('save_draft', { req: { ...req, meta } })));
  const sid = await submit(req, host.now() + hour);
  await call('save_draft', { req: { ...req, sendId: undefined, html: '<p>Newer text.</p>', forwardAttachments: [], meta: { sendId: 'other' } } });
  const edit = await call('cancel_scheduled', { sid });
  const copy = await call('save_draft', { req: { ...edit, sendId: undefined, meta } });
  assert.match(await draftHtml(google, req.draftId), /Newer text/);
  assert.equal(copy.copied, true);
  assert.notEqual(copy.draftId, req.draftId);
  assert.notEqual(copy.threadId, req.threadId);
  assert.match(await draftHtml(google, copy.draftId), /Old text/);
  // The next save goes to the copy, and its lost file is still listed.
  const again = await call('save_draft', { req: { ...edit, ...saved(copy), sendId: undefined, meta } });
  assert.equal(again.draftId, copy.draftId);
  const opened = await call('open_draft', { account, threadId: again.threadId });
  assert.deepEqual(opened.atts.map(a => a.filename), ['image.png'].slice(0, files));
});

test('a save with a lost answer is not a version from elsewhere', { skip }, async t => {
  const { google, call } = await setup(t);
  const req = mail('lost-save', { forwardAttachments: pictures(google) });
  const meta = { sendId: req.sendId };
  Object.assign(req, saved(await call('save_draft', { req: { ...req, meta } })), { sendId: undefined });
  google.faults([{ method: 'PUT', path: '/drafts/', action: 'drop-after', times: 4 }]);
  await assert.rejects(call('save_draft', { req: { ...req, meta } }));
  google.faults([]);
  const r = await call('save_draft', { req: { ...req, html: '<p>Final.</p>', meta } });
  assert.equal(r.draftId, req.draftId);
  assert.equal((await drafts(google)).length, 1);
  assert.match(await draftHtml(google, r.draftId), /Final/);
});

test('a late save of one device keeps its text when another device sends the draft', { skip }, async t => {
  const { google, host, call, submit, finish } = await setup(t);
  const { draftId, threadId } = await call('save_draft', { req: { ...mail('x'), sendId: undefined, meta: { sendId: 'first-composer' } } });
  const [mac, phone] = [await call('open_draft', { account, threadId }), await call('open_draft', { account, threadId })];
  const from = (opened, id) => ({ draftId, threadId, draftMessageId: opened.draftMessageId, sendId: opened.sendId || id });
  google.faults([{ method: 'PUT', path: '/drafts', action: 'delay-before', ms: 2500 }]);
  const { sendId, ...late } = mail('late', { ...from(phone, 'phone'), html: '<p>Phone text.</p>' });
  const saving = call('save_draft', { req: { ...late, meta: { sendId } } });
  await until(() => google.faults()[0].times, n => n === 0, 'save in flight');
  const req = mail('sent', from(mac, 'mac'));
  await submit(req, host.now() + minute);
  const { draftId: kept } = await saving;
  await host.advance(hour);
  await host.restart();
  await finish(req.sendId, 1);
  await delay(500);
  assert.match(await draftHtml(google, kept), /Phone text/);
});

test('the draft of a cancelled mail can be sent at the first press', { skip }, async t => {
  const { host, call, submit, finish } = await setup(t);
  const req = mail('cancelled');
  Object.assign(req, saved(await call('save_draft', { req: { ...req, sendId: undefined, meta: { sendId: req.sendId } } })));
  const sid = await submit(req, host.now() + hour);
  await call('cancel_scheduled', { sid });
  const { draftId, draftMessageId, threadId, sendId = 'reopened' } = await call('open_draft', { account, threadId: req.threadId });
  await submit(mail('reopened', { draftId, draftMessageId, threadId, sendId }));
  await finish(sendId, 1);
});

test('a reopened draft of an unconfirmed mail is not sent without a question', { skip }, async t => {
  const { google, host, call, submit, finish, wait } = await setup(t);
  google.indexLagMs(hour);
  google.faults([send('drop-after')]);
  const req = mail('unsure');
  await submit(req);
  await finish(req.sendId, 1, 'held');
  const [{ sid }] = await call('list_scheduled');
  const { sendId, prior, replaces, sendAt, ...edit } = await call('cancel_scheduled', { sid });
  const { draftId, threadId } = await call('save_draft', { req: { ...edit, meta: { sendId, prior, replaces } } });
  const opened = await call('open_draft', { account, threadId });
  await submit(mail('reopened', { draftId, threadId, draftMessageId: opened.draftMessageId }), host.now());
  const row = await wait('reopened', 'held', 'sent');
  assert.deepEqual([row.state, row.error], ['held', unsure]);
  assert.equal(google.deliveries().length, 1);
});

test('a first save that ends after an unconfirmed send reserves its draft', { skip }, async t => {
  const { google, host, call, submit, count, finish, wait } = await setup(t);
  google.indexLagMs(hour);
  google.faults([{ method: 'POST', path: '/drafts', action: 'delay-before', ms: 2500 }, send('drop-after')]);
  const req = mail('late-draft');
  const saving = call('save_draft', { req: { ...req, sendId: undefined, meta: { sendId: req.sendId } } });
  await until(() => google.faults()[0].times, n => n === 0, 'save in flight');
  await submit(req);
  await until(() => count(req.sendId), Boolean, 'acceptance');
  const { draftId, threadId } = await saving;
  await finish(req.sendId, 1, 'held');
  const { draftMessageId } = await call('open_draft', { account, threadId });
  await submit(mail('reopened', { draftId, threadId, draftMessageId }), host.now());
  const row = await wait('reopened', 'held', 'sent');
  assert.deepEqual([row.state, row.error], ['held', unsure]);
  assert.equal(google.deliveries().length, 1);
});

const upload = { filename: 'image.png', data: Buffer.from('new').toString('base64') };

test('an upload never takes the place of a lost file with the same name', { skip }, async t => {
  const { google, host, call, submit, wait } = await setup(t);
  const req = mail('lost-file', { forwardAttachments: pictures(google).slice(0, 1) });
  const meta = { sendId: req.sendId };
  Object.assign(req, saved(await call('save_draft', { req: { ...req, meta } })));
  const sid = await submit(req, host.now() + hour);
  await call('save_draft', { req: { ...req, sendId: undefined, forwardAttachments: [], meta: { sendId: 'other' } } });
  const edit = { ...await call('cancel_scheduled', { sid }), uploads: [upload] };
  Object.assign(edit, saved(await call('save_draft', { req: { ...edit, meta } })));
  Object.assign(edit, saved(await call('save_draft', { req: { ...edit, meta } })));
  assert.equal((await call('open_draft', { account, threadId: edit.threadId })).atts.length, 1);
  await submit(edit, host.now());
  const row = await wait(req.sendId, 'held', 'sent');
  assert.equal(row.state, 'held');
  assert.match(row.error, /Could not get the file image\.png/);
  assert.equal(google.deliveries().length, 0);
});

test('a reopened draft keeps its file beside an upload with the same name', { skip }, async t => {
  const { google, call, submit, finish } = await setup(t);
  const { threadId } = await call('save_draft', { req: { ...mail('both'), sendId: undefined, uploads: [upload], forwardAttachments: pictures(google).slice(0, 1) } });
  const { draftId, draftMessageId, atts, uploads } = await call('open_draft', { account, threadId });
  await submit(mail('both', { draftId, draftMessageId, threadId, uploads, forwardAttachments: atts }));
  await finish('both', 1);
  assert.deepEqual(await sentFiles(google), ['first', 'new']);
});
