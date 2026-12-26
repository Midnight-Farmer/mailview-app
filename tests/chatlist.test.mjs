import test from 'node:test';
import assert from 'node:assert/strict';
import { filterChats, unreadCount, runs, groupNames, replyUnchanged } from '../ui/chatlist.js';

const L = [
  { source: 'gchat', title: 'Ops', preview: 'deploy done', from: 'Ann', unread: true },
  { source: 'gchat', title: 'Bob Lee', preview: 'lunch?', from: 'Bob Lee', unread: false },
  { source: 'slack', title: 'general', preview: 'hi', from: 'Cy', unread: true },
];

test('filters by chip and text', () => {
  assert.equal(filterChats(L, 'all').length, 3);
  assert.equal(filterChats(L, 'gchat').length, 2);
  assert.equal(filterChats(L, 'teams').length, 0);
  assert.deepEqual(filterChats(L, 'unread').map(c => c.title), ['Ops', 'general']);
  assert.deepEqual(filterChats(L, 'all', 'LUNCH').map(c => c.title), ['Bob Lee']);
  assert.equal(unreadCount(L), 2);
});

test('star and mute', () => {
  const l = [
    { source: 'gchat', title: 'A', preview: '', from: '', unread: true, muted: true },
    { source: 'gchat', title: 'B', preview: '', from: '', unread: false },
    { source: 'gchat', title: 'C', preview: '', from: '', unread: true, starred: true },
  ];
  assert.deepEqual(filterChats(l, 'all').map(c => c.title), ['C', 'B']);
  assert.deepEqual(filterChats(l, 'muted').map(c => c.title), ['A']);
  assert.deepEqual(filterChats(l, 'starred').map(c => c.title), ['C']);
  assert.deepEqual(filterChats(l, 'unread').map(c => c.title), ['C']);
  assert.deepEqual(filterChats(l, 'gchat').map(c => c.title), ['B', 'C']);
  assert.equal(unreadCount(l), 1);
});

test('groups', () => {
  const l = [
    { source: 'gchat', title: 'A', preview: '', from: '', group: 'Design', muted: true },
    { source: 'gchat', title: 'B', preview: '', from: '', group: 'Design' },
    { source: 'gchat', title: 'C', preview: '', from: '', group: 'Family' },
    { source: 'gchat', title: 'D', preview: '', from: '' },
  ];
  assert.deepEqual(groupNames(l), ['Design', 'Family']);
  assert.deepEqual(filterChats(l, 'group:Design').map(c => c.title), ['A', 'B']);
  assert.deepEqual(filterChats(l, 'all').map(c => c.title), ['B', 'C', 'D']);
});

test('a completed send only clears the submitted chat reply', () => {
  const sent = { text: 'Yes', thread: 'thread-a', revision: 3 };
  assert.equal(replyUnchanged(sent, 'Yes', 'thread-a', 3), true);
  assert.equal(replyUnchanged(sent, 'Yes', 'thread-b', 3), false);
  assert.equal(replyUnchanged(sent, 'Yes', null, 3), false);
  assert.equal(replyUnchanged(sent, 'No', 'thread-a', 3), false);
  assert.equal(replyUnchanged(sent, 'Yes', 'thread-a', 5), false);
});

test('groups messages into runs', () => {
  const m = (from, min) => ({ from, mine: from === 'You', time: min * 60e3, text: 'x' });
  const r = runs([m('Ann', 0), m('Ann', 5), m('You', 6), m('Ann', 7), m('Ann', 30)]);
  assert.deepEqual(r.map(x => [x.from, x.msgs.length]), [['Ann', 2], ['You', 1], ['Ann', 1], ['Ann', 1]]);
  assert.equal(r[1].mine, true);
});

test('a new day and an identically named participant each start their own run', () => {
  const midnight = new Date(2026, 3, 14).getTime();
  const r = runs([
    { from: 'Jo', mine: false, time: midnight - 60000 },
    { from: 'Jo', mine: false, time: midnight },
    { from: 'Jo', mine: true, time: midnight + 60000 },
  ]);
  assert.deepEqual(r.map(x => [x.day === midnight, x.mine]), [[false, false], [true, false], [true, true]]);
});
