// Run: node --test tests/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseAddrs, replyTargets } from '../ui/addr.js';

const me = [{ email: 'me@example.com', isDefault: true }, { email: 'alias@example.com', isDefault: false }];
const emails = l => l.map(a => a.email);

// I wrote to Ann and Bob, with Carl in BCC. Carl replied only to me.
const mine = { from: 'Me <me@example.com>', to: 'Ann <ann@x.com>', cc: 'Bob <bob@x.com>', deliveredTo: [] };
const carl = { from: 'Carl <carl@x.com>', to: 'me@example.com', cc: '', deliveredTo: ['me@example.com'] };

test('reply to a BCC reply goes to its sender only', () => {
  const r = replyTargets(carl, me, 'reply');
  assert.deepEqual(emails(r.to), ['carl@x.com']);
  assert.deepEqual(r.cc, []);
  assert.equal(r.from.email, 'me@example.com');
});

test('reply all to a BCC reply does not add the people Carl never saw', () => {
  const r = replyTargets(carl, me, 'replyAll');
  assert.deepEqual(emails(r.to), ['carl@x.com']);
  assert.deepEqual(emails(r.cc), []);
});

test('reply to my own message writes again to the same people', () => {
  const r = replyTargets(mine, me, 'replyAll');
  assert.deepEqual(emails(r.to), ['ann@x.com']);
  assert.deepEqual(emails(r.cc), ['bob@x.com']);
});

test('reply all keeps others and drops me', () => {
  const m = { from: 'Ann <ann@x.com>', to: 'me@example.com, Dan <dan@x.com>', cc: 'Bob <bob@x.com>, ann@x.com', deliveredTo: [] };
  const r = replyTargets(m, me, 'replyAll');
  assert.deepEqual(emails(r.to), ['ann@x.com']);
  assert.deepEqual(emails(r.cc), ['dan@x.com', 'bob@x.com']);
});

test('Reply-To wins over From', () => {
  const m = { from: 'List <list@x.com>', replyTo: 'Ann <ann@x.com>', to: 'me@example.com', cc: '', deliveredTo: [] };
  assert.deepEqual(emails(replyTargets(m, me, 'reply').to), ['ann@x.com']);
});

test('the From address is the one the mail was sent to', () => {
  const m = { from: 'Ann <ann@x.com>', to: 'alias@example.com', cc: '', deliveredTo: [] };
  assert.equal(replyTargets(m, me, 'reply').from.email, 'alias@example.com');
});

test('forward has no recipients', () => {
  const r = replyTargets(carl, me, 'forward');
  assert.deepEqual(r.to, []); assert.deepEqual(r.cc, []);
});

test('parseAddrs keeps commas inside quotes', () => {
  assert.deepEqual(emails(parseAddrs('"Doe, Jane" <jane@x.com>, bob@x.com')), ['jane@x.com', 'bob@x.com']);
});

test('reply all to my own message: no me, no alias, no repeat in Cc', () => {
  const m = { from: 'me@example.com', to: 'Ann <ann@x.com>', cc: 'me@example.com, alias@example.com, ann@x.com, bob@x.com', deliveredTo: [] };
  const r = replyTargets(m, me, 'replyAll');
  assert.deepEqual(emails(r.to), ['ann@x.com']); assert.deepEqual(emails(r.cc), ['bob@x.com']);
});

test('reply all skips "undisclosed-recipients:;"', () => {
  const m = { from: 'ann@x.com', to: 'undisclosed-recipients:;', cc: '', deliveredTo: [] };
  const r = replyTargets(m, me, 'replyAll');
  assert.deepEqual(emails(r.to), ['ann@x.com']); assert.deepEqual(r.cc, []);
});
