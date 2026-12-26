import test from 'node:test';
import assert from 'node:assert/strict';
import { createLayers, dragAxis, swipeAction, sameMessages } from '../ui/phone.js';

test('Back dismisses only the top layer; closing two by button consumes both entries', () => {
  const events = [];
  const stack = createLayers({ push: n => events.push(n), go: n => events.push(n) });
  const reader = () => events.push('reader'), composer = () => events.push('save'), sheet = () => events.push('sheet');
  stack.set([reader, composer, sheet]);
  stack.pop(2);
  stack.set([]);
  stack.pop(0);
  assert.deepEqual(events, [1, 2, 3, 'sheet', -2]);
});

test('a delayed pop from closing a menu does not close a new composer', () => {
  const events = [];
  const stack = createLayers({ push: n => events.push(n), go: n => events.push(n) });
  const menu = () => events.push('menu'), composer = () => events.push('save');
  stack.set([menu]); stack.set([]); stack.set([menu]); stack.set([]); stack.set([composer]);
  assert.deepEqual(events, [1, -1]);
  stack.pop(0);
  stack.pop(0);
  assert.deepEqual(events, [1, -1, 1, 'save']);
});

test('diagonal scroll, short swipe, flick and Snoozed direction', () => {
  assert.equal(dragAxis(10, 9), 'y');
  assert.equal(dragAxis(-20, 4), 'x');
  assert.equal(swipeAction(100, .2, 390), null);
  assert.equal(swipeAction(80, -.8, 390), null);
  assert.equal(swipeAction(-65, -.8, 390), 'snooze');
  assert.equal(swipeAction(141, 0, 390, true), 'undone');
});

test('only label changes keep the existing message frames', () => {
  const m = { id: 'one', html: '<p>How about Monday?</p>', labelIds: ['INBOX'] };
  const same = (...messages) => sameMessages({ messages: [m] }, { messages });
  assert.ok(same({ ...m, labelIds: ['STARRED'] }));
  assert.ok(!same({ ...m, labelIds: ['DRAFT'] }));
  assert.ok(!same({ ...m, html: 'Tuesday' }));
  assert.ok(!same({ ...m, id: 'another' }));
  assert.ok(!same(m, { ...m, id: 'second' }));
});
