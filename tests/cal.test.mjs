// Run: node --test tests/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { groupAgenda, clashesWith, eventReq, checkEvent, defaultStart, localMs, span, offAccount, answerOf, overlaps } from '../ui/cal.js';

const at = (d, h, m = 0) => new Date(2026, 10, d, h, m).getTime(); // November 2026, local time
const ev = (id, s, e, extra = {}) => ({ id, iCalUID: id, summary: id, start: s, end: e, status: 'confirmed', myResponse: 'accepted', busy: true, ...extra });

test('agenda groups by day and keeps today when it is empty', () => {
  const now = at(12, 8);
  const days = groupAgenda([ev('b', at(13, 10), at(13, 11)), ev('a', at(13, 9), at(13, 9, 30))], now, 3);
  assert.deepEqual(days.map(d => d.label), ['Today', 'Tomorrow']);
  assert.equal(days[0].events.length, 0);
  assert.deepEqual(days[1].events.map(e => e.id), ['a', 'b']);
});

test('all-day events come first and cover each of their days', () => {
  const now = at(12, 8);
  const off = { id: 'off', allDay: true, startDate: '2026-11-12', endDate: '2026-11-14', status: 'confirmed' };
  const days = groupAgenda([ev('x', at(12, 9), at(12, 10)), off], now, 4);
  assert.deepEqual(days.map(d => d.events.map(e => e.id)), [['off', 'x'], ['off']]);
});

test('an event over midnight shows on both days', () => {
  const days = groupAgenda([ev('late', at(12, 23), at(13, 1))], at(12, 8), 2);
  assert.deepEqual(days.map(d => d.events.length), [1, 1]);
});

test('clashes skip declined, free, all-day and the invite itself', () => {
  const list = [
    ev('a', at(12, 9), at(12, 10)),
    ev('b', at(12, 9, 30), at(12, 9, 45), { myResponse: 'declined' }),
    ev('c', at(12, 10), at(12, 11)),
    ev('d', at(12, 9, 10), at(12, 9, 20), { busy: false }),
    ev('inv', at(12, 9), at(12, 10)),
    { id: 'e', allDay: true, startDate: '2026-11-12', endDate: '2026-11-13' },
  ];
  assert.deepEqual(clashesWith(list, at(12, 9), at(12, 10), 'inv').map(e => e.id), ['a']);
  assert.equal(overlaps(0, 10, 10, 20), false);
});

test('form values become a create_event request', () => {
  const r = eventReq({ account: 'me@x.com', summary: ' Plan ', date: '2026-11-20', time: '14:30', minutes: '45', guests: 'a@x.com', meet: true }, 'America/Denver');
  assert.equal(r.summary, 'Plan');
  assert.equal(r.startMs, localMs('2026-11-20', '14:30'));
  assert.equal(r.minutes, 45);
  assert.equal(r.meet, true);
  assert.equal(r.timeZone, 'America/Denver');
  assert.equal(checkEvent(r, at(12, 8)), '');
  const d = eventReq({ account: 'me@x.com', summary: 'Off', date: '2026-11-20', allDay: true, days: 2 });
  assert.deepEqual([d.allDay, d.startDate, d.days, d.startMs], [true, '2026-11-20', 2, undefined]);
  assert.equal(checkEvent({ ...r, summary: '' }), 'Give the event a title.');
  assert.equal(checkEvent(r, at(25, 8)), 'The start is in the past.');
});

test('default start is the next half hour', () => {
  assert.equal(defaultStart(at(12, 9, 10)), at(12, 9, 30));
  assert.equal(defaultStart(at(12, 9, 40)), at(12, 10));
});

test('small helpers', () => {
  assert.deepEqual(span({ allDay: true, startDate: '2026-11-12', endDate: '2026-11-13' }), [at(12, 0), at(13, 0)]);
  assert.equal(offAccount('calendar-off:me@x.com: Calendar is off'), 'me@x.com');
  assert.equal(offAccount('Network: down'), null);
  assert.equal(answerOf('tentative'), 'maybe');
});

import { viewRange, stepAnchor, layoutDay, timeAt, onDay, rangeLabel } from '../ui/cal.js';

test('week view starts on Sunday and has 7 days', () => {
  const r = viewRange(at(12, 15), 'week'); // Thu Nov 12 2026
  assert.equal(r.days.length, 7);
  assert.equal(new Date(r.from).getDay(), 0);
  assert.equal(r.from, at(8, 0));
  assert.equal(r.to, at(15, 0));
  assert.equal(viewRange(at(12, 15), 'day').from, at(12, 0));
});

test('month view is a 6-week grid around the first of the month', () => {
  const r = viewRange(at(12, 15), 'month');
  assert.equal(r.days.length, 42);
  assert.equal(new Date(r.days[0]).getDay(), 0);
  assert.ok(r.days.includes(at(1, 0)) && r.days.includes(at(30, 0)));
  assert.equal(new Date(stepAnchor(at(12, 15), 'month', 1)).getMonth(), 11);
  assert.equal(stepAnchor(at(12, 15), 'week', -1), at(5, 0));
  assert.match(rangeLabel(at(12, 15), 'week'), /8 – 14, 2026/);
});

test('overlapping events get side-by-side lanes', () => {
  const day = at(12, 0);
  const l = layoutDay([ev('a', at(12, 9), at(12, 10)), ev('b', at(12, 9, 30), at(12, 11)), ev('c', at(12, 10), at(12, 10, 30)), ev('d', at(12, 13), at(12, 14))], day);
  const by = Object.fromEntries(l.map(x => [x.e.id, x]));
  assert.deepEqual([by.a.lane, by.b.lane, by.c.lane], [0, 1, 0]);
  assert.equal(by.a.lanes, 2);
  assert.equal(by.d.lanes, 1);
  assert.equal(by.a.top, 9 * 60);
  assert.equal(by.a.height, 60);
});

test('an event over midnight is cut at the day edge; short events get a minimum height', () => {
  const l = layoutDay([ev('late', at(12, 23), at(13, 1)), ev('tiny', at(12, 8), at(12, 8, 5))], at(12, 0));
  const late = l.find(x => x.e.id === 'late'), tiny = l.find(x => x.e.id === 'tiny');
  assert.equal(late.top + late.height, 24 * 60);
  assert.equal(tiny.height, 15);
  assert.equal(layoutDay([ev('late', at(12, 23), at(13, 1))], at(13, 0))[0].top, 0);
  assert.equal(onDay([ev('x', at(12, 9), at(12, 10))], at(13, 0)).length, 0);
});

test('a click in a column snaps to half hours', () => {
  assert.equal(timeAt(at(12, 0), 9.4 * 48, 48), at(12, 9));
  assert.equal(timeAt(at(12, 0), 9.6 * 48, 48), at(12, 9, 30));
});
