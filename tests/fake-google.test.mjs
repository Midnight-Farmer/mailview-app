import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { start } from './fake-google/server.mjs';

const a = 'robin@example.org', b = 'finch@example.com';
const gmail = '/gmail/v1/users/me';
const events = '/calendar/v3/calendars/primary/events';
const raw = text => Buffer.from(text).toString('base64url');
const mail = (subject = 'Hello') => `From: Robin <${a}>\r\nTo: ${b}\r\nSubject: ${subject}\r\nX-Mailview-Send-Id: once\r\nMessage-ID: <client@example.org>\r\n\r\nHello there`;
const send = { raw: raw(mail()) };
const header = (m, name) => m.payload.headers.find(h => h.name === name)?.value;

async function fixture(t) {
  const api = await start({ accounts: [a, b] });
  t.after(() => api.close());
  const request = (path, { account = a, body, method = body === undefined ? 'GET' : 'POST', type = 'application/json', signal } = {}) => {
    const prefix = /^\/(?:_test|token|calendar|chat|people|upload)/.test(path) ? '' : gmail;
    return fetch(api.url + prefix + path, { method, signal,
      headers: { authorization: `Bearer fake-access-${account}`, 'content-type': type },
      body: type === 'application/json' ? JSON.stringify(body) : body });
  };
  async function get(path, options) {
    const r = await request(path, options);
    assert.equal(r.status, options?.status ?? 200, path);
    if (r.status !== 204) return r.json();
  }
  return { api, request, get };
}

test('refresh selects the account; disabled services and expired history return Google errors', async t => {
  const { get, api } = await fixture(t);
  const token = await get('/token', { body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: `fake-refresh-${b}` }),
    type: 'application/x-www-form-urlencoded' });
  assert.equal(token.access_token, `fake-access-${b}`);
  assert.match(token.scope, /calendar.events/);
  assert.equal((await get('/profile', { account: b })).emailAddress, b);
  assert.equal((await get('/settings/sendAs')).sendAs[0].sendAsEmail, a);
  for (const path of ['/chat/v1/spaces', '/people/v1/people:batchGet']) {
    const { error } = await get(path, { status: 403 });
    assert.equal(error.details[0].reason, 'SERVICE_DISABLED');
  }
  const { error } = await get('/history?startHistoryId=1&key=not-logged', { status: 404 });
  assert.equal(error.status, 'NOT_FOUND');
  assert.equal(api.requests().at(-1).path, `${gmail}/history`);
});

test('delivery replaces Message-ID, unfolds headers and uses the server clock, not the Date header', async t => {
  const { get, api } = await fixture(t);
  const text = mail('=?UTF-8?Q?R=C3=A9sum=C3=A9_?=\r\n =?UTF-8?B?5p2x5Lqs?=').replace('To:',
    `Date: 1 Dec 2000 00:00:00 GMT\r\nBcc: blind@example.org\r\nX-Extra: first\r\n second\r\nTo:`);
  api.clockOffsetMs(86_400_000);
  const start = Date.now() + 86_400_000;
  const { id, threadId } = await get('/messages/send', { body: { raw: raw(text) } });
  const m = await get(`/messages/${id}?format=full`);
  assert.deepEqual(m.labelIds, ['SENT']);
  assert.ok(Number(m.internalDate) >= start && Number(m.internalDate) <= Date.now() + 86_400_000);
  assert.match(header(m, 'Message-ID'), /^<.+@.+>$/);
  assert.notEqual(header(m, 'Message-ID'), '<client@example.org>');
  assert.equal(header(m, 'X-Extra'), 'first second');
  const meta = await get(`/messages/${id}?format=metadata&metadataHeaders=From&metadataHeaders=x-mailview-send-id`);
  assert.deepEqual(meta.payload.headers, [{ name: 'From', value: `Robin <${a}>` }, { name: 'X-Mailview-Send-Id', value: 'once' }]);
  assert.deepEqual(api.deliveries(), [{ at: Number(m.internalDate), from: a, to: [b, 'blind@example.org'],
    subject: 'Résumé 東京', sendId: 'once', messageId: id, bytes: Buffer.byteLength(text) }]);
  const inbox = await get('/messages?q=in:inbox+is:unread', { account: b });
  const delivered = await get(`/messages/${inbox.messages[0].id}`, { account: b });
  assert.equal(header(delivered, 'Message-ID'), header(m, 'Message-ID'));
  assert.equal(header(delivered, 'Bcc'), undefined);
  assert.equal(header(delivered, 'Subject'), 'Résumé 東京');
  const reply = raw(`From: ${b}\r\nTo: ${a}\r\nSubject: Re: Résumé 東京\r\n\r\nThanks`);
  await get('/messages/send', { account: b, body: { raw: reply, threadId: delivered.threadId } });
  const thread = await get(`/threads/${threadId}?format=minimal`);
  assert.deepEqual(thread.messages.map(m => m.labelIds), [['SENT'], ['INBOX', 'UNREAD']]);
  assert.equal(thread.messages[0].payload, undefined);
});

test('a delayed search index holds the history checkpoint but not direct reads', async t => {
  const { get, api } = await fixture(t);
  const { threadId } = api.addMail({ account: a, subject: 'Existing discussion' });
  const before = (await get('/profile')).historyId;
  api.indexLagMs(250);
  const sent = await get('/messages/send', { body: { ...send, threadId } });
  const query = `?q=in:sent+after:${Math.floor(Date.now() / 1000) - 60}`;
  const history = `/history?startHistoryId=${before}`;
  assert.equal((await get(`/messages/${sent.id}`)).id, sent.id);
  assert.deepEqual(await get('/messages' + query), { resultSizeEstimate: 0 });
  assert.deepEqual(await get('/threads' + query), { resultSizeEstimate: 0 });
  assert.equal((await get('/threads')).threads[0].historyId, before);
  assert.deepEqual(await get(history), { historyId: before });
  api.addMail({ account: a, subject: 'A later change' });
  await delay(260);
  assert.equal((await get('/messages' + query)).messages[0].id, sent.id);
  assert.equal((await get('/threads' + query)).threads[0].id, sent.threadId);
  const changes = await get(history);
  assert.equal(changes.history[0].messagesAdded[0].message.id, sent.id);
  assert.deepEqual(changes.history.map(r => r.id), [String(+before + 1), String(+before + 2)]);
  assert.deepEqual(await get(`/history?startHistoryId=${changes.historyId}`), { historyId: changes.historyId });
});

test('search and pagination, label changes, trash, restore and history pages', async t => {
  const { get, api } = await fixture(t);
  const { id: tag } = await get('/labels', { body: { name: 'To read' } });
  assert.ok((await get('/labels')).labels.some(l => l.id === tag));
  const fields = { account: a, from: 'desk@example.org', subject: 'Annual review', text: 'Appendix',
    attachments: [{ filename: 'report.txt', text: 'Some notes' }], labels: ['INBOX', 'UNREAD', tag] };
  const early = await get('/_test/addMail', { body: { ...fields, date: '2026-03-08T16:00:00Z' } });
  const late = api.addMail({ ...fields, date: '2026-03-09T16:00:00Z' });
  const search = 'in:inbox from:desk to:me has:attachment is:unread label:"To read" subject:"annual review" appendix';
  const query = `/threads?maxResults=1&labelIds=INBOX&labelIds=${tag}&q=${encodeURIComponent(search)}`;
  const first = await get(query);
  assert.equal(first.threads[0].id, late.threadId);
  assert.equal((await get(`${query}&pageToken=${first.nextPageToken}`)).threads[0].id, early.threadId);
  assert.deepEqual((await get('/messages?q=after:2026/03/08+before:2026/03/09')).messages, [early]);
  const cutoff = Date.parse('2026-03-09T08:00:00Z') / 1000;
  assert.deepEqual((await get(`/messages?q=before:${cutoff}`)).messages, [early]);
  api.clockOffsetMs(Date.parse('2026-03-10T08:00:00Z') - Date.now());
  assert.deepEqual((await get('/messages?q=newer_than:1d')).messages, [late]);
  const before = (await get('/profile')).historyId;
  await get(`/messages/${late.id}/modify`, { body: { removeLabelIds: ['UNREAD'], addLabelIds: ['STARRED'] } });
  const hist = `/history?startHistoryId=${before}&maxResults=1`;
  const one = await get(hist);
  assert.deepEqual(one.history[0].labelsRemoved[0], { message: late, labelIds: ['UNREAD'] });
  const two = await get(`${hist}&pageToken=${one.nextPageToken}`);
  assert.deepEqual(two.history[0].labelsAdded[0], { message: late, labelIds: ['STARRED'] });
  assert.equal(two.history[0].messages[0].threadId, late.threadId);
  await get(`/threads/${late.threadId}/trash`, { body: {} });
  assert.deepEqual((await get('/messages')).messages, [early]);
  assert.deepEqual((await get('/messages?q=in:trash')).messages, [late]);
  await get(`/threads/${late.threadId}/untrash`, { body: {} });
  await get(`/threads/${late.threadId}/modify`, { body: { addLabelIds: ['INBOX'] } });
  assert.deepEqual((await get('/messages?q=in:inbox+-is:unread')).messages, [late]);
});

test('draft replacement retires the old message; raw restore and send consume the draft', async t => {
  const { get, api } = await fixture(t);
  const draft = await get('/drafts', { body: { message: send } });
  const path = `/drafts/${draft.id}`;
  const changed = { raw: raw(mail('Final')) };
  const updated = await get(path, { method: 'PUT', body: { message: changed } });
  assert.equal(updated.id, draft.id);
  assert.notEqual(updated.message.id, draft.message.id);
  assert.equal(updated.message.threadId, draft.message.threadId);
  await get(`/messages/${draft.message.id}`, { status: 404 });
  assert.deepEqual((await get('/drafts')).drafts, [updated]);
  assert.equal(header((await get(path)).message, 'Subject'), 'Final');
  const saved = (await get(`${path}?format=raw`)).message;
  assert.equal(saved.raw, changed.raw);
  await get(path, { method: 'DELETE', status: 204 });
  const restored = await get('/drafts', { body: { message: saved } });
  const sent = await get('/drafts/send', { body: { id: restored.id } });
  assert.equal(sent.threadId, saved.threadId);
  assert.equal(api.deliveries()[0].subject, 'Final');
  await get('/drafts/send', { body: { id: restored.id }, status: 404 });
  assert.equal(api.deliveries().length, 1);
  assert.deepEqual(await get('/drafts'), { resultSizeEstimate: 0 });
});

test('multipart upload joins a thread and returns separate, unpadded attachment bodies', async t => {
  const { api, get } = await fixture(t);
  const { threadId } = api.addMail({ account: a });
  const prefix = ['--upload', 'Content-Type: application/json; charset=UTF-8', '', JSON.stringify({ threadId }),
    '--upload', 'Content-Type: message/rfc822', '', `From: ${a}`, `To: ${b}`, 'Subject: Files', 'X-Mailview-Send-Id: files',
    'Content-Type: multipart/mixed; boundary="mix"', '', '--mix', 'Content-Type: multipart/alternative; boundary=alt', '',
    '--alt', 'Content-Type: text/plain', 'Content-Transfer-Encoding: base64', '', 'SGVsbG8=', '--alt', 'Content-Type: text/html',
    '', '<p>Hello</p>', '--alt--', '--mix', 'Content-Type: text/plain', 'Content-Disposition: attachment; filename="=?UTF-8?Q?caf=C3=A9.txt?="',
    'Content-Transfer-Encoding: base64', '', '+/8=', '--mix', 'Content-Type: application/octet-stream',
    'Content-Disposition: attachment; filename="large.bin"', 'Content-Transfer-Encoding: base64', '', ''].join('\r\n');
  const bytes = Buffer.concat([Buffer.from(prefix), Buffer.alloc(33_333_332, 'QUJD'), Buffer.from('RA==\r\n--mix--\r\n\r\n--upload--\r\n')]);
  const result = await get(`/upload${gmail}/messages/send?uploadType=multipart`, { type: 'multipart/related; boundary=upload', body: bytes });
  assert.equal(result.threadId, threadId);
  assert.equal(api.deliveries()[0].sendId, 'files');
  const thread = await get(`/threads/${threadId}?format=full`);
  const [text, small, large] = thread.messages[1].payload.parts;
  assert.equal(text.parts[0].body.data, raw('Hello'));
  assert.equal(text.parts[1].body.data, raw('<p>Hello</p>'));
  assert.equal(small.filename, 'café.txt');
  assert.equal(large.body.size, 25_000_000);
  assert.deepEqual(await get(`/messages/${result.id}/attachments/${small.body.attachmentId}`), { data: '-_8', size: 2 });
});

test('faults distinguish no acceptance, lost replies and ambiguous errors, even with socket reuse', async t => {
  const { get, api, request } = await fixture(t);
  for (const [action, code, accepted] of [
    ['drop-before', 0, false], ['drop-after', 0, true], ['half-answer', 200, true],
    ['status', 429, false], ['status-after', 429, true], ['status-after', 500, true], ['status-after', 503, true],
    ['html-502', 502, false], ['delay-before', 200, true], ['delay-after', 200, true], ['accept-then-commit-late', 200, true],
  ]) {
    const before = api.deliveries().length;
    await get('/_test/faults', { body: [{ method: 'POST', path: '/messages/send$', times: 1, action, code, ms: 10 }] });
    const pending = request('/messages/send', { body: send });
    if (!code) await assert.rejects(pending, /fetch failed/);
    else {
      const res = await pending;
      assert.equal(res.status, code, action);
      if (action === 'half-answer') await assert.rejects(res.text());
      else if (action === 'html-502') assert.match(await res.text(), /<html>/);
      else if (code !== 200) assert.equal((await res.json()).error.code, code);
      else assert.ok((await res.json()).id);
    }
    assert.equal(api.deliveries().length, before + Number(accepted), action);
    assert.equal(api.requests().at(-1).status, code, action);
    await get('/messages/send', { body: send });
    assert.equal(api.deliveries().length, before + Number(accepted) + 1, 'retry is a separate delivery');
  }
  assert.deepEqual(await get('/_test/deliveries'), api.deliveries());
});

test('a late commit survives client cancellation; a reset cancels pending work', async t => {
  const { request, api, get } = await fixture(t);
  for (const [action, reset] of [['accept-then-commit-late', false], ['accept-then-commit-late', true],
    ['delay-before', false], ['delay-after', false]]) {
    api.reset();
    api.faults([{ method: 'POST', path: /messages\/send$/, action, ms: 80 }]);
    const controller = new AbortController();
    const pending = request('/messages/send', { body: send, signal: controller.signal });
    for (let i = 0; !api.requests().length && i < 100; i++) await delay(2);
    assert.equal(api.requests().length, 1);
    assert.equal(api.deliveries().length, action === 'delay-after' ? 1 : 0);
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    if (reset) await get('/_test/reset', { body: {} });
    await delay(90);
    assert.equal(api.deliveries().length, reset || action === 'delay-before' ? 0 : 1, action);
  }
});

test('parallel clients share one mailbox and consume exactly the requested fault count', async t => {
  const { get, api, request } = await fixture(t);
  api.faults([{ method: 'POST', path: '/messages/send$', action: 'status', times: 3, code: 503, body: { error: { message: 'busy' } } }]);
  const results = await Promise.all(Array.from({ length: 12 }, () => request('/messages/send', { body: send }).then(r => r.json())));
  assert.equal(results.filter(r => r.error?.message === 'busy').length, 3);
  assert.equal(new Set(api.deliveries().map(d => d.messageId)).size, 9);
  assert.equal((await get('/messages', { account: b })).resultSizeEstimate, 9);
  await api.down(true);
  await assert.rejects(request('/profile'));
  await api.down(false);
  assert.equal((await get('/profile')).messagesTotal, 9);
});

test('calendar list, time overlap, UID lookup, edits and deletion', async t => {
  const { get } = await fixture(t);
  assert.equal((await get('/calendar/v3/users/me/calendarList')).items[0].id, a);
  const event = await get(events, { body: { summary: 'Lunch', start: { dateTime: '2026-06-05T12:00:00Z' }, end: { dateTime: '2026-06-05T13:00:00Z' } } });
  assert.equal(event.organizer.self, true);
  assert.deepEqual((await get(`${events}?iCalUID=${event.iCalUID}`)).items, [event]);
  assert.deepEqual((await get(`${events}?timeMin=2026-06-05T13:00:00Z`)).items, []);
  const path = `${events}/${event.id}`;
  await get(path, { method: 'PATCH', body: { summary: 'Review' } });
  assert.equal((await get(path)).summary, 'Review');
  await get(path, { method: 'DELETE', status: 204 });
  await get(path, { status: 404 });
});

test('50,000 deterministic threads with paged search, long conversations and expired cursors', async t => {
  const { api, get } = await fixture(t);
  const start = (await get('/profile')).historyId;
  const time = performance.now();
  api.seedMailbox(a, 50_000, { seed: 42 });
  t.diagnostic(`Seeded 50,000 threads in ${Math.round(performance.now() - time)} ms`);
  assert.equal((await get('/profile')).threadsTotal, 50_000);
  await get(`/history?startHistoryId=${start}`, { status: 404 });
  const first = await get('/threads?maxResults=10');
  assert.equal(first.resultSizeEstimate, 50_000);
  const long = await get(`/threads/${first.threads[7].id}?format=metadata&metadataHeaders=From`);
  assert.equal(long.messages.length, 40);
  assert.ok((await get('/threads?q=has:attachment+is:unread')).threads.length);
  api.reset();
  await get('/_test/seedMailbox', { body: { account: a, n: 10, seed: 42 } });
  assert.deepEqual((await get('/threads')).threads, first.threads);
});
