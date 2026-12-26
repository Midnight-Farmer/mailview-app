// Run: node --test tests/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createUndoStack, undoLabel, undoCount, UNDO_MAX, UNDO_AGE } from '../ui/undo-stack.js';

const clock = (t = 1_000_000) => { const c = () => c.t; c.t = t; return c; };
const rows = n => Array.from({ length: n }, (_, i) => ({ r: { id: 't' + i }, undo: { add: ['INBOX'] } }));

test('z undoes the newest action, then the one before', () => {
  const now = clock(), s = createUndoStack({ now });
  s.push({ kind: 'done', done: rows(1) });
  now.t += 1000; s.push({ kind: 'trash', done: rows(2) });
  now.t += 1000; s.push({ kind: 'snooze', list: [{}] });
  assert.equal(s.size(), 3);
  assert.equal(s.pop().kind, 'snooze');
  assert.equal(s.pop().kind, 'trash');
  assert.equal(s.pop().kind, 'done');
  assert.equal(s.pop(), null);
  assert.equal(s.size(), 0);
});

test('an archive is not lost when another action follows it', () => {
  const s = createUndoStack({ now: clock() });
  s.push({ kind: 'done', done: rows(3) });
  s.push({ kind: 'star', done: rows(1) });
  assert.equal(s.peek().label, 'star changed 1');
  s.pop();
  assert.equal(s.peek().label, 'marked done 3');
});

test('keeps only the last UNDO_MAX actions', () => {
  const s = createUndoStack({ now: clock() });
  for (let i = 0; i < UNDO_MAX + 5; i++) s.push({ kind: 'done', done: rows(1), i });
  assert.equal(s.size(), UNDO_MAX);
  assert.equal(s.peek().i, UNDO_MAX + 4);
  let last; while (s.size()) last = s.pop();
  assert.equal(last.i, 5);
});

test('actions older than UNDO_AGE are dropped', () => {
  const now = clock(), s = createUndoStack({ now });
  s.push({ kind: 'done', done: rows(1), name: 'old' });
  now.t += UNDO_AGE / 2;
  s.push({ kind: 'done', done: rows(1), name: 'new' });
  assert.equal(s.nextExpiry(), 1_000_000 + UNDO_AGE);
  now.t += UNDO_AGE / 2;
  assert.equal(s.size(), 1);
  assert.equal(s.peek().name, 'new');
  now.t += UNDO_AGE;
  assert.equal(s.pop(), null);
  assert.equal(s.nextExpiry(), 0);
});

test('push does not change the caller entry and stamps a time and label', () => {
  const now = clock(5), s = createUndoStack({ now });
  const entry = { kind: 'done', done: rows(2) };
  const e = s.push(entry);
  assert.equal(entry.at, undefined);
  assert.equal(e.at, 5);
  assert.equal(e.label, 'marked done 2');
  s.clear();
  assert.equal(s.size(), 0);
});

test('a failed undo goes back to its old place with its old time', () => {
  const now = clock(), s = createUndoStack({ now });
  s.push({ kind: 'star', done: rows(1) });
  now.t += 1000; s.push({ kind: 'star', done: rows(2) });
  const newer = s.pop(), older = s.pop();
  now.t += 1000; s.push({ kind: 'mute', list: [{}] });
  assert.equal(s.putBack(newer), true);
  assert.equal(s.putBack(older), true);
  assert.deepEqual([s.pop().label, s.pop().label, s.pop().label], ['muted 1', 'star changed 2', 'star changed 1']);
  now.t = 1_000_000 + UNDO_AGE;
  assert.equal(s.putBack(older), false);
  assert.equal(s.size(), 0);
});

test('the only copy of a text gets a new time after a failed try', () => {
  for (const kind of ['drafts', 'unschedule', 'discard']) {
    const now = clock(), s = createUndoStack({ now });
    s.push({ kind });
    now.t += UNDO_AGE - 1;
    const u = s.pop();
    now.t += 15 * 60_000;
    assert.equal(s.putBack(u), true, kind);
    now.t += UNDO_AGE - 1;
    assert.equal(s.peek(), u, kind);
    now.t += 1;
    assert.equal(s.size(), 0, kind);
  }
});

test('newer actions do not push the only copy of a text out', () => {
  const s = createUndoStack({ now: clock() });
  s.push({ kind: 'done', done: rows(1) });
  const u = s.push({ kind: 'drafts', saved: [{ items: [1] }] });
  s.pop(); u.n = 0; s.putBack(u);
  for (let i = 0; i < UNDO_MAX * 2; i++) s.push({ kind: 'star', done: rows(1), i });
  assert.equal(s.size(), UNDO_MAX);
  assert.equal(s.peek().i, UNDO_MAX * 2 - 1);
  let last; while (s.size()) last = s.pop();
  assert.equal(last, u);
  // Only texts: the oldest one leaves, never the action that was just done.
  for (let i = 0; i < UNDO_MAX; i++) s.push({ kind: 'discard', i });
  s.push({ kind: 'done', done: rows(1) });
  assert.equal(s.peek().kind, 'done');
  while (s.size()) last = s.pop();
  assert.equal(last.i, 1);
});

test('labels name what will be undone', () => {
  assert.equal(undoLabel({ kind: 'done', done: rows(3) }), 'marked done 3');
  assert.equal(undoLabel({ kind: 'done', done: rows(1) }), 'marked done 1');
  assert.equal(undoLabel({ kind: 'trash', done: rows(2) }), 'trashed 2');
  assert.equal(undoLabel({ kind: 'mute', list: [{}, {}] }), 'muted 2');
  assert.equal(undoLabel({ kind: 'snooze', list: [{}] }), 'snoozed 1');
  assert.equal(undoLabel({ kind: 'unsnooze', list: [{}] }), 'unsnoozed 1');
  assert.equal(undoLabel({ kind: 'label', done: rows(1) }), 'labeled 1');
  assert.equal(undoLabel({ kind: 'label', removed: true, done: rows(2) }), 'label removed 2');
  assert.equal(undoLabel({ kind: 'notify', prev: [{}] }), 'notifications changed 1');
  assert.equal(undoLabel({ kind: 'block', email: 'pat@example.com', list: [{}] }), 'blocked pat@example.com');
  assert.equal(undoLabel({ kind: 'unschedule', req: {}, at: 1 }), 'cancelled send 1');
  assert.equal(undoLabel({ kind: 'drafts', saved: [{ items: [1] }] }), 'deleted draft');
  assert.equal(undoLabel({ kind: 'drafts', saved: [{ items: [1, 2] }, { items: [3] }] }), 'deleted 3 drafts');
  assert.equal(undoLabel({ kind: 'sort', id: 'r1', n: 4 }), 'sort run (4)');
  assert.equal(undoLabel({ kind: 'sort', id: 'r1' }), 'sort run');
  assert.equal(undoLabel(null), '');
});

test('undoCount handles every entry shape', () => {
  assert.equal(undoCount(null), 0);
  assert.equal(undoCount({ kind: 'done', done: rows(4) }), 4);
  assert.equal(undoCount({ kind: 'block', list: [{}] }), 1);
  assert.equal(undoCount({ kind: 'drafts', saved: [{ items: [] }] }), 1);
});
