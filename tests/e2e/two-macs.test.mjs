import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { account, fixture, skip, until } from './harness.mjs';

const minute = 60_000, hour = 60 * minute;
const gone = 'This draft was already sent or discarded on another device.';
const draft = { account, from: account, to: 'post@example.org', subject: 'Review', html: '<p>Check the map.</p>' };
const mail = (sendId, more) => ({ ...draft, sendId, ...more });
const state = (call, sendId) => call('send_status', { sendId });
const done = (call, id) => until(() => state(call, id), r => ['sent', 'held', 'retrying'].includes(r.state), `delivery of ${id}`);
const schedule = (call, req, at) => call('schedule_send', { req, at });

async function devices(t) {
  const { google, core } = await fixture(t);
  const { threadId: id } = google.addMail({ account, text: 'Morning', subject: 'Map', labels: ['INBOX', 'UNREAD'] });
  const host = await core({ offset: 5 * minute });
  const mac = await core({ offset: -5 * minute });
  const phone = await host.pair();
  const a = await host.pair();
  const b = await mac.pair();
  await host.pair(mac);
  const handover = (req, at, hostOnly = false) => b('testkit_schedule_send', { req, at, hostOnly });
  async function bothOpen() {
    const { threadId, draftId } = await a('save_draft', { req: draft });
    let draftMessageId;
    for (const call of [a, b]) {
      const opened = await call('open_draft', { account, threadId });
      assert.equal(opened.draftId, draftId);
      ({ draftMessageId } = opened);
    }
    return { draftId, draftMessageId, threadId };
  }
  return { host, mac, google, a, b, phone, handover, bothOpen, id };
}

for (const gap of [0, hour]) {
  test(`both Macs opened one draft, second send ${gap} ms later`, { skip }, async t => {
    const { host, mac, google, a, b, bothOpen } = await devices(t);
    const shared = await bothOpen();
    await schedule(a, mail('first', shared), host.now());
    assert.equal((await done(a, 'first')).state, 'sent');
    await until(() => google.requests(), rs => rs.some(r => r.path.endsWith(shared.draftId) && r.method === 'DELETE' && r.status === 204), 'draft removed');
    await mac.advance(gap);
    await schedule(b, mail('second', shared), mac.now());
    const result = await done(b, 'second');
    assert.deepEqual([google.deliveries().length, result.state, result.error], [1, 'held', gone]);
    const copy = await b('cancel_scheduled', { sid: result.sid });
    assert.equal(copy.html, draft.html);
    assert.ok(!copy.prior);
  });
}

test('stale autosave after delivery cannot bring a draft back', { skip }, async t => {
  const { host, google, a, b, bothOpen } = await devices(t);
  const shared = await bothOpen();
  await schedule(a, mail('first', shared), host.now());
  await until(() => google.requests(), rs => rs.some(r => r.method === 'DELETE' && r.status === 204), 'draft cleanup');
  await assert.rejects(b('save_draft', { req: { ...draft, ...shared, html: 'changed' } }), e => e.message.endsWith(gone));
  assert.equal(google.requests().filter(r => r.path.endsWith('/drafts') && r.method === 'POST').length, 1);
});

test('edit on Mac B while A sends, and discard elsewhere', { skip }, async t => {
  const { host, mac, google, a, b, phone, bothOpen } = await devices(t);
  const shared = await bothOpen();
  await schedule(a, mail('scheduled', shared), host.now() + minute);
  const { draftMessageId } = await b('save_draft', { req: { ...draft, ...shared, html: 'A revision' } });
  await host.advance(hour);
  await host.restart();
  assert.equal((await done(a, 'scheduled')).state, 'sent');
  // A sent the text that it had. B's newer text stays a draft, and B can send it.
  await schedule(b, mail('revision', { ...shared, draftMessageId, html: 'A revision' }), mac.now());
  assert.equal((await done(b, 'revision')).state, 'sent');
  await until(() => google.requests(), rs => rs.some(r => r.method === 'DELETE' && r.status === 204), 'deletion');
  assert.equal(google.deliveries().length, 2);
  const next = await bothOpen();
  await phone('delete_draft', { account, draftId: next.draftId });
  await schedule(b, mail('discarded', next), mac.now());
  assert.equal((await done(b, 'discarded')).error, gone);
  assert.equal(google.deliveries().length, 2);
});

test('same host, two different IDs, even if Gmail refuses draft cleanup', { skip }, async t => {
  const { host, google, a, phone, bothOpen } = await devices(t);
  const shared = await bothOpen();
  google.faults([{ method: 'DELETE', path: '/drafts/', action: 'status', code: 403 }]);
  const at = host.now() + minute;
  await Promise.all([schedule(a, mail('desk', shared), at), schedule(phone, mail('hand', shared), at)]);
  await host.advance(hour);
  await host.restart();
  const results = await Promise.all(['desk', 'hand'].map(id => done(a, id)));
  assert.deepEqual(results.map(r => r.state).sort(), ['held', 'sent']);
  assert.equal(results.find(r => r.state === 'held').error, gone);
  await host.restart();
  await schedule(a, mail('again', shared), host.now());
  assert.equal((await done(a, 'again')).error, gone);
  assert.equal(google.deliveries().length, 1);
});

test('a failed draft lookup is retryable, not a missing draft', { skip }, async t => {
  const { host, google, a, bothOpen } = await devices(t);
  const shared = await bothOpen();
  google.faults([{ method: 'GET', path: '/drafts/', action: 'status', code: 503, times: 4 }]);
  await a('send', { req: mail('look', shared), delayMs: 0 });
  assert.equal((await done(a, 'look')).state, 'retrying');
  assert.equal(google.deliveries().length, 0);
  google.faults([]);
  await host.advance(2 * minute);
  await host.restart();
  await until(() => state(a, 'look'), r => r.state === 'sent', 'ordinary retry');
  assert.equal(google.deliveries().length, 1);
});

test('linked schedule, phone time change, host cancellation share one row', { skip }, async t => {
  const { host, google, a, b, phone, handover } = await devices(t);
  const at = host.now() + hour;
  const req = mail('devices');
  const sid = await handover(req, at);
  await phone('reschedule_send', { sid, at: at + minute });
  const cancelled = await a('cancel_scheduled', { sid });
  assert.equal(cancelled.sendAt, at + minute);
  assert.equal((await handover(req, at)).cancelled, true);
  assert.deepEqual(await b('list_scheduled'), []);
  await host.advance(2 * hour);
  await host.restart();
  assert.equal((await state(phone, req.sendId)).state, 'taken');
  assert.equal(google.deliveries().length, 0);
});

test('lost handover reply, then unreachable host, must not create a local copy', { skip }, async t => {
  const { host, mac, a, b, google, handover } = await devices(t);
  const req = mail('handover');
  const at = host.now() + hour;
  host.loseAnswer('/api/paired/schedule_send');
  await assert.rejects(handover(req, at), /check Send later/i);
  await host.relay.offline();
  await assert.rejects(handover(req, at), /reach|check Send later/i);
  await assert.rejects(b('send', { req, delayMs: 5000 }), /check Send later/i);
  assert.deepEqual(await b('list_scheduled'), []);
  await host.relay.online();
  assert.equal(await handover(req, at), (await a('list_scheduled'))[0].sid);
  await host.advance(2 * hour);
  await mac.advance(2 * hour);
  await host.restart();
  await mac.restart();
  assert.equal((await done(a, req.sendId)).state, 'sent');
  assert.equal(google.deliveries().length, 1);
});

test('a gateway error after the host saved the message makes no second copy', { skip }, async t => {
  const { host, a, b, google, handover } = await devices(t);
  const at = Date.now() + 3_600_000;
  host.relay.loseAnswer('/api/paired/schedule_send', 502);
  await assert.rejects(handover(mail('gateway'), at), /check Send later/i);
  const rows = await b('list_scheduled');
  assert.equal(rows.length, 0, 'no copy on the linked Mac');
  assert.equal((await a('list_scheduled')).length, 1);
  host.relay.gatewayOnly(true);
  const held = await handover(mail('host-off'), at);
  assert.equal(held.local, true);
  assert.equal((await b('list_scheduled')).length, 1);
  assert.equal(google.deliveries().length, 0);
});

test('host restarts in the middle of handover', { skip }, async t => {
  const { host, a, b, handover, google } = await devices(t);
  const req = mail('restart');
  const at = host.now() + hour;
  const blocked = host.relay.intercept('/api/paired/schedule_send');
  const sending = assert.rejects(handover(req, at), /check Send later/i);
  const disconnect = await blocked;
  await host.restart('SIGKILL');
  disconnect();
  await sending;
  assert.deepEqual(await b('list_scheduled'), []);
  await handover(req, at, true);
  await host.advance(2 * hour);
  await host.restart();
  assert.equal((await done(a, req.sendId)).state, 'sent');
  assert.equal(google.deliveries().length, 1);
});

test('offline linked Mac keeps the local hold when the host returns', { skip }, async t => {
  const { host, mac, a, b, handover, google } = await devices(t);
  const req = mail('local');
  const at = host.now() + hour;
  await host.relay.offline();
  const held = await handover(req, at);
  assert.equal(held.local, true);
  assert.match(held.notice, /Held on this Mac/);
  await host.relay.online();
  await handover(req, at);
  assert.deepEqual(await a('list_scheduled'), []);
  await mac.advance(2 * hour);
  await mac.restart();
  assert.equal((await done(b, req.sendId)).state, 'sent');
  assert.equal(google.deliveries().length, 1);
});

test('after the host refuses Send later, Send works on this Mac', { skip }, async t => {
  const { host, b, handover, google } = await devices(t);
  const req = mail('refused');
  host.relay.refuse('/api/paired/schedule_send');
  await assert.rejects(handover(req, host.now() + hour), /Three uploads/);
  await b('send', { req, delayMs: 0 });
  assert.equal((await done(b, req.sendId)).state, 'sent');
  assert.equal(google.deliveries().length, 1);
});

test('the draft of a mail cancelled on the host can be sent from the linked Mac', { skip }, async t => {
  const { host, a, b, handover, google, bothOpen } = await devices(t);
  const shared = await bothOpen();
  const req = mail('at-host', shared);
  // The linked Mac saved this draft while the mail had its send ID.
  const { draftMessageId } = await b('save_draft', { req: { ...draft, ...shared, meta: { sendId: req.sendId } } });
  await handover({ ...req, draftMessageId }, host.now() + hour);
  const [{ sid }] = await a('list_scheduled');
  await a('cancel_scheduled', { sid });
  const opened = await b('open_draft', { account, threadId: shared.threadId });
  const sendId = opened.sendId || 'from-b';
  await b('send', { req: mail('from-b', { ...shared, draftMessageId: opened.draftMessageId, sendId }), delayMs: 0 });
  assert.equal((await done(b, sendId)).state, 'sent');
});

test('a mail held here while the host is off can be cancelled and held again', { skip }, async t => {
  const { host, mac, b, handover, google } = await devices(t);
  const req = mail('again');
  const at = host.now() + hour;
  await host.relay.offline();
  const held = await handover(req, at);
  const { sendAt, ...edit } = await b('cancel_scheduled', { sid: held.sid });
  const again = await handover(edit, at + minute);
  assert.equal(again.local, true);
  await mac.advance(2 * hour);
  await mac.restart();
  assert.equal((await done(b, req.sendId)).state, 'sent');
  assert.equal(google.deliveries().length, 1);
});

async function labels(google, id) {
  const url = `${google.url}/gmail/v1/users/me/threads/${id}?format=minimal`;
  const res = await fetch(url, { headers: { authorization: `Bearer fake-access-${account}` } });
  return (await res.json()).messages[0].labelIds.sort();
}

const change = (call, id, add, remove) => call('modify', { account, id, add, remove });

for (const [name, online, offline, expected] of [
  ['archive then undo', [[[], ['INBOX']]], [[['INBOX'], []]], ['INBOX', 'UNREAD']],
  ['star then unstar', [[['STARRED'], []]], [[[], ['STARRED']]], ['INBOX', 'UNREAD']],
  ['archive, undo, then archive', [[[], ['INBOX']], [['INBOX'], []]], [[[], ['INBOX']]], ['UNREAD']],
  ['archive, then undo and archive', [[[], ['INBOX']]], [[['INBOX'], []], [[], ['INBOX']]], ['UNREAD']],
]) {
  test(`own online ${name} while offline before sync`, { skip }, async t => {
    const { b, id, google } = await devices(t);
    await until(() => b('list', { account, view: 'inbox', q: '' }), rows => rows.some(r => r.id === id), 'initial inbox');
    for (const step of online) await change(b, id, ...step);
    await google.down(true);
    for (const step of offline) await change(b, id, ...step);
    assert.equal(await b('pending_ops'), offline.length);
    await google.down(false);
    await b('sync_now');
    await until(() => b('pending_ops'), n => n === 0, 'offline replay');
    assert.deepEqual(await labels(google, id), expected);
  });
}

const inbox = (b, id) => until(() => b('list', { account, view: 'inbox', q: '' }), rows => rows.some(r => r.id === id), 'initial inbox');
async function replay(b, name) {
  await b('sync_now');
  await until(() => b('pending_ops'), n => n === 0, name);
}
const modifying = (action, more) => ({ method: 'POST', path: '/modify', action, ...more });

test('undo after an archive whose answer was lost', { skip }, async t => {
  const { b, id, google } = await devices(t);
  await inbox(b, id);
  google.faults([modifying('drop-after')]);
  await change(b, id, [], ['INBOX']);
  assert.deepEqual(await labels(google, id), ['UNREAD']);
  await google.down(true);
  await change(b, id, ['INBOX'], []);
  await google.down(false);
  await replay(b, 'replay after a lost answer');
  assert.deepEqual(await labels(google, id), ['INBOX', 'UNREAD']);
});

test('a replay interrupted between archive and undo ends with the undo', { skip }, async t => {
  const { mac, b, id, google } = await devices(t);
  await inbox(b, id);
  await google.down(true);
  await change(b, id, [], ['INBOX']);
  await change(b, id, ['INBOX'], []);
  google.faults([modifying('delay-before', { ms: 0 }), modifying('drop-before', { times: 100 })]);
  await google.down(false);
  await b('sync_now');
  await until(() => google.faults(), rules => rules[1].times < 100, 'interrupted replay');
  assert.deepEqual(await labels(google, id), ['UNREAD']);
  assert.equal(await b('pending_ops'), 1);
  await mac.stop('SIGKILL');
  google.faults([]);
  await mac.boot();
  await replay(b, 'second replay');
  assert.deepEqual(await labels(google, id), ['INBOX', 'UNREAD']);
});

test('trash online, then undo offline, returns to the inbox', { skip }, async t => {
  const { b, id, google } = await devices(t);
  await inbox(b, id);
  await b('modify', { account, id, add: [], remove: [], trash: true });
  await google.down(true);
  await b('modify', { account, id, add: ['INBOX'], remove: [], untrash: true });
  await google.down(false);
  await replay(b, 'untrash replay');
  assert.deepEqual(await labels(google, id), ['INBOX', 'UNREAD']);
});

test('mail that arrived before the user acted does not block an undo', { skip }, async t => {
  const { b, id, google } = await devices(t);
  await inbox(b, id);
  google.addMail({ account, threadId: id, text: 'Second note', labels: ['INBOX', 'UNREAD'] });
  await change(b, id, [], ['INBOX']);
  await google.down(true);
  await change(b, id, ['INBOX'], []);
  await google.down(false);
  await replay(b, 'undo replay');
  assert.deepEqual(await labels(google, id), ['INBOX', 'UNREAD']);
});

test('after sync has seen our own changes, a newer change on the phone still wins', { skip }, async t => {
  const { b, phone, id, google } = await devices(t);
  await inbox(b, id);
  await change(b, id, [], ['INBOX']);
  await change(b, id, ['INBOX'], []);
  const { threadId } = google.addMail({ account, text: 'After the changes', labels: ['INBOX'] });
  await b('sync_now');
  await inbox(b, threadId);
  await google.down(true);
  await change(b, id, [], ['INBOX']);
  await google.down(false);
  await change(phone, id, [], ['INBOX']);
  await change(phone, id, ['INBOX'], []);
  await replay(b, 'archive replay');
  assert.deepEqual(await labels(google, id), ['INBOX', 'UNREAD']);
});

test('offline change to a newly read thread sorted after the last sync', { skip }, async t => {
  const { b, phone, google, id: initial } = await devices(t);
  await until(() => b('list', { account, view: 'inbox', q: '' }), rows => rows.some(r => r.id === initial), 'initial inbox');
  const { threadId: id } = google.addMail({ account, text: 'New map', labels: ['INBOX', 'UNREAD'] });
  await change(phone, id, ['STARRED'], ['INBOX']);
  await b('thread', { account, id });
  await google.down(true);
  await change(b, id, ['INBOX'], ['STARRED']);
  await google.down(false);
  await b('sync_now');
  await until(() => b('pending_ops'), n => n === 0, 'new thread replay');
  assert.deepEqual(await labels(google, id), ['INBOX', 'UNREAD']);
});

test('offline archive cannot replay over a newer undo; unrelated labels survive', { skip }, async t => {
  const { a, b, phone, id, google } = await devices(t);
  await until(() => b('list', { account, view: 'inbox', q: '' }), rows => rows.some(r => r.id === id), 'Mac B sync');
  await google.down(true);
  await change(b, id, [], ['INBOX']);
  assert.equal(await b('pending_ops'), 1);
  await google.down(false);
  await change(a, id, [], ['INBOX']);
  await change(a, id, ['INBOX'], []);
  await change(phone, id, ['STARRED'], []);
  await b('sync_now');
  await until(() => b('pending_ops'), n => n === 0, 'queue replay');
  assert.deepEqual(await labels(google, id), ['INBOX', 'STARRED', 'UNREAD']);
  await b('sync_now');
  await delay(100);
  assert.deepEqual(await labels(google, id), ['INBOX', 'STARRED', 'UNREAD']);
});

test('offline changes flush in order without reverting a newer phone label', { skip }, async t => {
  const { b, phone, id, google } = await devices(t);
  await until(() => b('list', { account, view: 'inbox', q: '' }), rows => rows.some(r => r.id === id), 'Mac B sync');
  await google.down(true);
  await change(b, id, ['STARRED'], ['INBOX']);
  await change(b, id, ['INBOX'], []);
  await google.down(false);
  await change(phone, id, ['IMPORTANT'], []);
  await b('sync_now');
  await until(() => b('pending_ops'), n => n === 0, 'ordered replay');
  assert.deepEqual(await labels(google, id), ['IMPORTANT', 'INBOX', 'STARRED', 'UNREAD']);
});

test('snooze due on both Macs leaves new-mail preferences alone', { skip }, async t => {
  const { host, mac, a, b, phone, google, id } = await devices(t);
  await phone('set_thread_notify', { account, id, mode: 'watch' });
  const before = await phone('thread_notify_list');
  for (const call of [a, b]) await call('snooze', { account, id, until: host.now() + hour });
  await host.advance(2 * hour);
  await mac.advance(2 * hour);
  await Promise.all([host.restart(), mac.restart()]);
  for (const call of [a, b]) await until(() => call('snooze_times'), v => !Object.keys(v).length, 'wake');
  assert.deepEqual(await labels(google, id), ['INBOX', 'UNREAD']);
  assert.deepEqual(await phone('thread_notify_list'), before);
});
