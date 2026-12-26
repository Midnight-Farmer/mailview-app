// Calendar view v2: drag to create, 3-day window, swipe, edit and delete requests.
// Run: node --test tests/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dragRange, clickRange, rangeText, viewRange, stepAnchor, rangeLabel, initialView, swipeStep, canEdit, canDelete, guestText, guestList,
  needsNotifyChoice, fixedOthers, guestsKnown, otherPeople, sendUpdatesFor, editFields, updateReq, emptyUpdate, allDayLanes, layoutDay, acctLabel, localMs } from '../ui/cal.js';

const H = 48; // px per hour
const day = new Date(2026, 11, 15).getTime(); // Tue Dec 15 2026, local midnight
const hhmm = ms => { const d = new Date(ms); return `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`; };

test('drag: both ends snap to 15 minutes (start down, end up)', () => {
  // 1:05 pm -> 2:50 pm becomes 1:00 -> 3:00.
  const r = dragRange(day, 13.083 * H, 14.833 * H, H);
  assert.equal(hhmm(r.startMs), '13:00');
  assert.equal(r.minutes, 120);
  // Exactly on the marks stays on the marks.
  const r2 = dragRange(day, 13 * H, 15 * H, H);
  assert.equal(hhmm(r2.startMs), '13:00');
  assert.equal(r2.minutes, 120);
});

test('drag: upward works, and a tiny drag is still one 15-minute slot', () => {
  const up = dragRange(day, 15 * H, 13 * H, H);
  assert.equal(hhmm(up.startMs), '13:00');
  assert.equal(up.minutes, 120);
  const tiny = dragRange(day, 9.5 * H, 9.5 * H + 1, H);
  assert.equal(hhmm(tiny.startMs), '9:30');
  assert.equal(tiny.minutes, 15);
});

test('drag: clamped inside the day', () => {
  const low = dragRange(day, -40, 1.1 * H, H);
  assert.equal(hhmm(low.startMs), '0:00');
  assert.equal(low.minutes, 75);
  const late = dragRange(day, 23.5 * H, 30 * H, H);
  assert.equal(hhmm(late.startMs), '23:30');
  assert.equal(late.minutes, 30); // ends at midnight, not after
  const edge = dragRange(day, 24 * H, 24 * H, H);
  assert.equal(hhmm(edge.startMs), '23:45');
  assert.equal(edge.minutes, 15);
  assert.equal(new Date(edge.startMs).getDate(), 15);
});

test('click: one hour from the half hour under the pointer, ending by midnight', () => {
  const c = clickRange(day, 13.7 * H, H);
  assert.equal(hhmm(c.startMs), '13:30');
  assert.equal(c.minutes, 60);
  assert.equal(hhmm(clickRange(day, 23.9 * H, H).startMs), '23:00');
  assert.equal(hhmm(clickRange(day, -5, H).startMs), '0:00');
});

test('the live label shares AM/PM when both ends have it', () => {
  const s = rangeText(localMs('2026-12-15', '13:00'), 120);
  assert.match(s, /^1:00\s?–\s?3:00\sPM$/);
  assert.match(rangeText(localMs('2026-12-15', '11:00'), 120), /AM.*PM/);
});

test('3-day window starts on the anchor day and steps by 3', () => {
  const r = viewRange(localMs('2026-12-15', '10:40'), '3day');
  assert.equal(r.days.length, 3);
  assert.equal(r.from, day);
  assert.deepEqual(r.days.map(d => new Date(d).getDate()), [15, 16, 17]);
  assert.equal(r.to, new Date(2026, 11, 18).getTime());
  assert.equal(stepAnchor(day, '3day', 1), new Date(2026, 11, 18).getTime());
  assert.equal(stepAnchor(day, '3day', -1), new Date(2026, 11, 12).getTime());
  // Across a month and a year.
  const nye = viewRange(new Date(2026, 11, 30).getTime(), '3day');
  assert.deepEqual(nye.days.map(d => new Date(d).toDateString()), ['Wed Dec 30 2026', 'Thu Dec 31 2026', 'Fri Jan 01 2027']);
  assert.match(rangeLabel(day, '3day'), /Dec 15 – 17, 2026/);
  assert.match(rangeLabel(new Date(2026, 11, 30).getTime(), '3day'), /Dec 30 – Jan 1, 2027/);
});

test('3-day window keeps local days across a daylight-saving change', () => {
  const r = viewRange(new Date(2026, 2, 7, 12).getTime(), '3day'); // US: clocks change on Mar 8 2026
  assert.deepEqual(r.days.map(d => [new Date(d).getDate(), new Date(d).getHours()]), [[7, 0], [8, 0], [9, 0]]);
});

test('start view: phone 3 days, desktop week, each keeps its own choice', () => {
  assert.equal(initialView(true, 'week', undefined), '3day');
  assert.equal(initialView(true, 'week', 'month'), 'month');
  assert.equal(initialView(true, 'day', 'week'), '3day'); // seven columns never on a phone
  assert.equal(initialView(false, undefined, '3day'), 'week');
  assert.equal(initialView(false, 'month', 'day'), 'month');
  assert.equal(initialView(false, 'nonsense'), 'week');
});

test('swipe: far or fast moves, a short slow one snaps back', () => {
  assert.equal(swipeStep(-120, 0.1, 340), 1);  // left = next days
  assert.equal(swipeStep(120, 0.1, 340), -1);  // right = previous days
  assert.equal(swipeStep(-40, 0.1, 340), 0);
  assert.equal(swipeStep(-40, -0.8, 340), 1);  // a flick
  assert.equal(swipeStep(-20, -2, 340), 0);    // too short even when fast
});

test('who may edit or delete', () => {
  assert.equal(canEdit({ canEdit: true }), true);
  assert.equal(canEdit({ canEdit: false, organizerSelf: true }), false); // the core's answer wins
  assert.equal(canEdit({ organizerSelf: false, guestsCanModify: true }), true);
  assert.equal(canEdit({ organizerSelf: false }), false);
  assert.equal(canDelete({ organizerSelf: true }), true);
  assert.equal(canDelete({ organizerSelf: false, guestsCanModify: true, canEdit: true }), false);
});

test('notify choice: needed when there are guests before or after the edit; no default mapping', () => {
  assert.equal(needsNotifyChoice('', ''), false);
  assert.equal(needsNotifyChoice('ann@x.com', ''), true);   // removing every guest still tells them, or not
  assert.equal(needsNotifyChoice('', 'Bob <bob@x.com>'), true);
  assert.equal(needsNotifyChoice('not an address', ''), false);
  assert.equal(sendUpdatesFor('notify'), 'all');
  assert.equal(sendUpdatesFor('quiet'), 'none');
  for (const bad of ['', undefined, 'all', 'none', 'yes']) assert.throws(() => sendUpdatesFor(bad));
});

const EV = { account: 'me@example.com', id: 'e1', summary: 'Plan', start: localMs('2026-12-15', '09:30'), end: localMs('2026-12-15', '10:30'),
  location: 'Room 4', organizerSelf: true, guests: [{ email: 'me@example.com', self: true, organizer: true }, { email: 'ann@example.com' }, { email: 'room@rooms.test', resource: true }] };

test('edit fields come from the event; I and rooms are not in the guest field', () => {
  const f = editFields(EV, 'Notes');
  assert.deepEqual(f, { account: 'me@example.com', summary: 'Plan', guests: 'ann@example.com', location: 'Room 4', description: 'Notes', allDay: false, date: '2026-12-15', time: '09:30', minutes: 60, days: 1 });
  assert.equal(guestText(EV), 'ann@example.com');
  assert.deepEqual(guestList('Ann <ANN@x.com>; bob@x.com, nope'), ['ann@x.com', 'bob@x.com']);
  const ad = editFields({ ...EV, allDay: true, start: null, end: null, startDate: '2026-12-16', endDate: '2026-12-18' });
  assert.equal(ad.allDay, true);
  assert.equal(ad.days, 2);
  assert.equal(ad.date, '2026-12-16');
});

test('update request carries only what changed', () => {
  const was = editFields(EV, 'Notes');
  const same = updateReq(EV, was, { ...was }, 'none');
  assert.equal(emptyUpdate(same), true);
  assert.deepEqual(same, { account: 'me@example.com', id: 'e1', sendUpdates: 'none' });
  const title = updateReq(EV, was, { ...was, summary: ' Plan v2 ' }, 'all');
  assert.deepEqual(title, { account: 'me@example.com', id: 'e1', sendUpdates: 'all', summary: 'Plan v2' });
  // Same guests in another order are not a change.
  assert.equal(emptyUpdate(updateReq(EV, { ...was, guests: 'a@x.com, b@x.com' }, { ...was, guests: 'B@x.com,a@x.com' }, 'none')), true);
  const moved = updateReq(EV, was, { ...was, time: '11:00', minutes: '90' }, 'none', 'America/Denver');
  assert.deepEqual(moved.time, { allDay: false, startMs: localMs('2026-12-15', '11:00'), minutes: 90, wasAllDay: false, timeZone: 'America/Denver' });
  const toAllDay = updateReq(EV, was, { ...was, allDay: true, days: '2' }, 'none');
  assert.deepEqual(toAllDay.time, { allDay: true, startDate: '2026-12-15', days: 2, wasAllDay: false, timeZone: '' });
  const cleared = updateReq(EV, was, { ...was, location: '', description: '' }, 'none');
  assert.equal(cleared.location, '');
  assert.equal(cleared.description, '');
  assert.equal('guests' in cleared, false);
});

test('the organizer stays: not in the guest field, and the guests must still be asked', () => {
  const e = { guestsCanModify: true, organizerSelf: false, attendees: 2, guests: [{ email: 'lead@x.com', organizer: true }, { email: 'me@x.com', self: true }] };
  assert.equal(guestText(e), '');
  assert.equal(fixedOthers(e), 1);
  assert.equal(needsNotifyChoice(guestText(e), '', fixedOthers(e)), true);
  assert.equal(fixedOthers(EV), 0); // I am the organizer
});

test('an unknown guest list is never read as "no guests"', () => {
  assert.equal(guestsKnown({ attendees: 3 }), false);
  assert.equal(otherPeople({ attendees: 3 }), null);
  assert.equal(guestsKnown({ attendees: 0 }), true);
  assert.equal(otherPeople({ attendees: 0 }), 0);
  assert.equal(otherPeople(EV), 1); // Ann; not me, not the room
  assert.equal(otherPeople({ guests: [{ email: 'lead@x.com', organizer: true }, { email: 'me@x.com', self: true }] }), 1);
});

test('all-day bars span the shown days and stack when they share a day', () => {
  const days = [0, 1, 2, 3, 4, 5, 6].map(i => new Date(2026, 11, 13 + i).getTime());
  const bars = allDayLanes([
    { id: 'off', allDay: true, startDate: '2026-12-16', endDate: '2026-12-18' },
    { id: 'trash', allDay: true, startDate: '2026-12-15', endDate: '2026-12-16' },
    { id: 'long', allDay: true, startDate: '2026-12-10', endDate: '2026-12-14' }, // starts before the week
    { id: 'thu', allDay: true, startDate: '2026-12-17', endDate: '2026-12-18' },
    { id: 'timed', start: 1, end: 2 },
  ], days);
  const by = Object.fromEntries(bars.map(b => [b.e.id, b]));
  assert.deepEqual([by.long.col, by.long.cols, by.long.row], [0, 1, 0]);
  assert.deepEqual([by.trash.col, by.trash.cols], [2, 1]);
  assert.deepEqual([by.off.col, by.off.cols, by.off.row], [3, 2, 0]);
  assert.equal(by.thu.row, 1);
  assert.equal(by.timed, undefined);
});

test('an event widens into free lanes to its right', () => {
  const at = (h, m = 0) => localMs('2026-12-15', `${h}:${m}`);
  const ev = (id, s, e) => ({ id, start: s, end: e });
  const out = layoutDay([ev('a', at(9), at(12)), ev('b', at(9), at(10)), ev('c', at(9), at(10)), ev('d', at(10, 30), at(11))], day);
  const by = Object.fromEntries(out.map(o => [o.e.id, o]));
  assert.equal(by.a.lanes, 3);
  assert.equal(by.a.cols, 1);
  assert.equal(by.d.lane, 1);
  assert.equal(by.d.cols, 2); // nothing in lane 2 after 10:00
});

test('account chips: domain, or the name before @ when two share a domain', () => {
  assert.equal(acctLabel('me@example.com', ['me@example.com', 'boss@work.test']), 'example');
  assert.equal(acctLabel('me@example.com', ['me@example.com', 'home@example.net']), 'me');
});
