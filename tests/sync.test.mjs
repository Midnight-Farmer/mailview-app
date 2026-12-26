// Run: node --test tests/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rowStamp, staleAfterReload, viewerAction, rollbackStamp, shouldWake } from '../ui/sync.js';

const row = (id, extra) => ({ account: 'a@x.com', id, history_id: '1', date: 10, count: 1, labels: ['INBOX'], snippet: 'hi', ...extra });

test('history_id change drops that thread only', () => {
  const first = staleAfterReload({}, [row('t1'), row('t2', { history_id: '2' })]);
  assert.deepEqual(first.stale, []);
  const next = staleAfterReload(first.seen, [row('t1', { history_id: '9', count: 2 }), row('t2', { history_id: '2' })]);
  assert.deepEqual(next.stale, ['a@x.com|t1']);
});

test('same history_id is not stale, even if the list is rebuilt', () => {
  const first = staleAfterReload({}, [row('t1', { labels: ['INBOX', 'UNREAD'] })]);
  const next = staleAfterReload(first.seen, [row('t1', { labels: ['UNREAD', 'INBOX'], snippet: 'hi' })]);
  assert.deepEqual(next.stale, []);
});

test('a thread that left and came back with a new history id is stale', () => {
  const first = staleAfterReload({}, [row('t1', { history_id: '1' })]);
  const gone = staleAfterReload(first.seen, []);
  assert.deepEqual(gone.stale, []);
  const back = staleAfterReload(gone.seen, [row('t1', { history_id: '4', count: 3 })]);
  assert.deepEqual(back.stale, ['a@x.com|t1']);
});

test('rows with no history id fall back to date, count, labels and snippet', () => {
  const bare = extra => ({ account: 'a@x.com', id: 't1', date: 10, count: 1, labels: ['INBOX'], snippet: 'hi', ...extra });
  assert.equal(rowStamp(bare()), rowStamp(bare({ history_id: '' })));
  const first = staleAfterReload({}, [bare()]);
  assert.deepEqual(staleAfterReload(first.seen, [bare()]).stale, []);
  assert.deepEqual(staleAfterReload(first.seen, [bare({ count: 2 })]).stale, ['a@x.com|t1']);
  assert.deepEqual(staleAfterReload(first.seen, [bare({ labels: ['INBOX', 'STARRED'] })]).stale, ['a@x.com|t1']);
  assert.deepEqual(staleAfterReload(first.seen, [bare({ snippet: 'new' })]).stale, ['a@x.com|t1']);
  assert.deepEqual(staleAfterReload(first.seen, [bare({ date: 11 })]).stale, ['a@x.com|t1']);
});

test('scheduled rows and rows with no id are ignored', () => {
  const first = staleAfterReload({}, [{ account: 'a@x.com', id: 's1', sid: 1, date: 1 }]);
  const next = staleAfterReload(first.seen, [{ account: 'a@x.com', id: 's1', sid: 1, date: 9 }]);
  assert.deepEqual(next.stale, []);
  assert.deepEqual(staleAfterReload({}, [{ account: 'a@x.com' }]).stale, []);
});

test('a quiet reload redraws the open thread only when it changed', () => {
  const open = 'a@x.com|t1';
  assert.equal(viewerAction(true, open, open, [], open), 'skip');
  assert.equal(viewerAction(true, open, open, [open], open), 'refresh');
  assert.equal(viewerAction(true, open, 'a@x.com|t2', [open], open), 'show');
  assert.equal(viewerAction(false, open, open, [], open), 'show');
  assert.equal(viewerAction(true, open, open, [], ''), 'show');
});

test('a failed refresh rolls the stamp back so the next reload refetches', () => {
  const open = 'a@x.com|t1';
  const first = staleAfterReload({}, [row('t1', { history_id: '1' })]);
  const next = staleAfterReload(first.seen, [row('t1', { history_id: '2' })]);
  assert.deepEqual(next.stale, [open]);
  const rolled = rollbackStamp(next.seen, open, first.seen[open]);
  const again = staleAfterReload(rolled, [row('t1', { history_id: '2' })]);
  assert.deepEqual(again.stale, [open]);
  assert.equal(rollbackStamp({ a: '1' }, 'missing', null).missing, undefined);
});

test('focus and visibility share one wake', () => {
  assert.equal(shouldWake(0, 1000), true);
  assert.equal(shouldWake(1000, 1200), false);
  assert.equal(shouldWake(1000, 2000), true);
});
