// Label changes: order, accounts that fail, and changes made elsewhere.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { account, fixture, skip, until } from './harness.mjs';

const other = 'wren@example.org';

async function setup(t, accounts = [account]) {
  const { google, core } = await fixture(t, { accounts });
  const mail = to => google.addMail({ account: to, text: 'Morning', subject: 'Map', labels: ['INBOX', 'UNREAD'] }).threadId;
  const ids = accounts.map(mail);
  const host = await core();
  const call = await host.pair();
  for (const [i, email] of accounts.entries()) {
    await until(() => call('list', { account: email, view: 'inbox', q: '' }), rows => rows.some(r => r.id === ids[i]), `${email} inbox`);
  }
  // Another device: straight to Gmail, past Mailview.
  const gmail = async (email, path, body) => (await fetch(`${google.url}/gmail/v1/users/me${path}`, {
    method: body ? 'POST' : 'GET', body: body && JSON.stringify(body), headers: { authorization: `Bearer fake-access-${email}` } })).json();
  const labels = async (id, email = account) => (await gmail(email, `/threads/${id}?format=minimal`)).messages.map(m => m.labelIds.sort());
  const change = (id, add, remove, email = account) => call('modify', { account: email, id, add, remove });
  const trash = id => call('modify', { account, id, add: [], remove: [], trash: true });
  const settled = async () => { await call('sync_now'); await until(() => call('pending_ops'), n => n === 0, 'empty change queue'); };
  return { google, host, call, ids, id: ids[0], gmail, labels, change, trash, settled };
}
const failing = (path, action, more) => ({ method: 'POST', path, action, ...more });

test('an Undo waits for a slow archive of the same conversation', { skip }, async t => {
  const { google, id, change, labels, settled } = await setup(t);
  google.faults([failing('/modify', 'delay-before', { ms: 1500 })]);
  const archive = change(id, [], ['INBOX']);
  await until(() => google.faults()[0].times, n => n === 0, 'archive in flight');
  await Promise.all([archive, change(id, ['INBOX'], [])]);
  await settled();
  assert.deepEqual(await labels(id), [['INBOX', 'UNREAD']]);
});

test('an Undo of a slow trash survives a crash', { skip }, async t => {
  const { google, host, call, id, trash, labels, settled } = await setup(t);
  google.faults([failing('/trash', 'delay-after', { ms: 8000 })]);
  const slow = trash(id).catch(() => {});
  await until(() => labels(id), l => l[0].includes('TRASH'), 'trash at Gmail');
  const undo = call('modify', { account, id, add: ['INBOX'], remove: [], untrash: true }).catch(() => {});
  await until(() => call('pending_ops'), n => n === 2, 'Undo on disk');
  await host.stop('SIGKILL');
  await Promise.all([slow, undo]);
  await host.boot();
  await settled();
  assert.deepEqual(await labels(id), [['INBOX', 'UNREAD']]);
});

test('a slow archive that fails goes before its waiting Undo', { skip }, async t => {
  const { google, call, id, change, labels, settled } = await setup(t);
  google.faults([failing('/modify', 'delay-before', { ms: 5000 })]);
  const archive = change(id, [], ['INBOX']);
  await until(() => google.faults()[0].times, n => n === 0, 'archive in flight');
  const undo = change(id, ['INBOX'], []);
  await until(() => call('pending_ops'), n => n === 1, 'Undo on disk');
  await google.down(true);
  await Promise.all([archive, undo]);
  assert.equal(await call('pending_ops'), 2);
  await google.down(false);
  await settled();
  assert.deepEqual(await labels(id), [['INBOX', 'UNREAD']]);
});

test('one account that fails does not hold back another', { skip }, async t => {
  const { google, call, ids: [a, b], change, labels, settled } = await setup(t, [account, other]);
  await google.down(true);
  await change(a, ['STARRED'], []);
  await change(b, ['STARRED'], [], other);
  google.faults([failing(`/threads/${a}/`, 'status', { code: 401, times: 1000 })]);
  await google.down(false);
  await call('sync_now');
  await until(() => labels(b, other), l => l[0].includes('STARRED'), 'queued change of the other account');
  await change(b, [], ['UNREAD'], other);
  assert.deepEqual(await labels(b, other), [['INBOX', 'STARRED']], 'a fresh change does not queue behind another account');
  assert.equal(await call('pending_ops'), 1);
  google.faults([]);
  await settled();
  assert.deepEqual(await labels(a), [['INBOX', 'STARRED', 'UNREAD']]);
});

for (const code of [429, 503]) {
  test(`a change that Gmail answers with ${code} waits like an offline one`, { skip }, async t => {
    const { google, host, call, id, change, labels, settled } = await setup(t);
    google.faults([failing('/modify', 'status', { code })]);
    await change(id, [], ['INBOX']);
    assert.equal(await call('pending_ops'), 1);
    await host.restart(); // The one-minute quota pause lives in memory.
    await settled();
    assert.deepEqual(await labels(id), [['UNREAD']]);
  });
}

test('undo of trash finishes when its second request fails once', { skip }, async t => {
  const { google, call, id, trash, labels, settled } = await setup(t);
  await trash(id);
  google.faults([failing('/modify', 'drop-before')]);
  await call('modify', { account, id, add: ['INBOX'], remove: [], untrash: true });
  await settled();
  assert.deepEqual(await labels(id), [['INBOX', 'UNREAD']]);
});

for (const [name, elsewhere, expected] of [
  ['new mail in the conversation', ({ google, id }) => google.addMail({ account, threadId: id, text: 'One more thing', labels: ['INBOX', 'UNREAD'] }),
    [['INBOX', 'UNREAD'], ['INBOX', 'UNREAD']]],
  ['new mail that a filter keeps out of the inbox', ({ google, id }) => google.addMail({ account, threadId: id, text: 'One more thing', labels: ['UNREAD'] }),
    [['INBOX', 'UNREAD'], ['UNREAD']]],
  ['trashed and taken out again elsewhere', async ({ gmail, id }) => {
    await gmail(account, `/threads/${id}/trash`, {});
    await gmail(account, `/threads/${id}/untrash`, {});
    await gmail(account, `/threads/${id}/modify`, { addLabelIds: ['INBOX'] });
  }, [['INBOX', 'UNREAD']]],
  ['only a star elsewhere', ({ gmail, id }) => gmail(account, `/threads/${id}/modify`, { addLabelIds: ['STARRED'] }),
    [['STARRED', 'TRASH', 'UNREAD']]],
]) {
  test(`offline trash, then ${name}`, { skip }, async t => {
    const app = await setup(t);
    await app.google.down(true);
    await app.trash(app.id);
    await app.google.down(false);
    await elsewhere(app);
    await app.settled();
    assert.deepEqual(await app.labels(app.id), expected);
  });
}

test('an unreadable account list does not drop waiting changes', { skip }, async t => {
  const { google, host, id, change, labels, settled } = await setup(t);
  await google.down(true);
  await change(id, ['STARRED'], []);
  const file = join(host.home, '.config/mailview/accounts.json');
  const saved = await readFile(file, 'utf8');
  await writeFile(file, '[{"email":');
  await google.down(false);
  await host.restart();
  await new Promise(resolve => setTimeout(resolve, 1000)); // The first pass of the worker.
  await writeFile(file, saved);
  await settled();
  assert.deepEqual(await labels(id), [['INBOX', 'STARRED', 'UNREAD']]);
});
