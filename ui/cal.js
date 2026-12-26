// Calendar helpers. Pure functions with no DOM, so tests can run them under Node.
// Events come from the Rust core: { start, end } in ms for timed events,
// { allDay, startDate, endDate } ("YYYY-MM-DD", end exclusive) for all-day events.

const pad = n => String(n).padStart(2, '0');
export const dateKey = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
/** "2026-11-12" -> local midnight ms. */
export function localDate(s) { const [y, m, d] = String(s).split('-').map(Number); return new Date(y, m - 1, d).getTime(); }
/** Local date "YYYY-MM-DD" and time "HH:MM" -> ms. */
export function localMs(date, time) {
  const [y, m, d] = String(date).split('-').map(Number), [h, mi] = String(time || '0:0').split(':').map(Number);
  return new Date(y, m - 1, d, h || 0, mi || 0).getTime();
}
const startOf = ms => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };
const addDay = (ms, n) => { const d = new Date(ms); d.setDate(d.getDate() + n); return d.getTime(); };

/** Start and end (ms) of any event; all-day events use local midnights. */
export function span(e) {
  if (e.allDay) {
    const start = localDate(e.startDate);
    return [start, e.endDate ? localDate(e.endDate) : addDay(start, 1)];
  }
  return [e.start, e.end ?? e.start];
}

/** The next half hour from now, for a new event. */
export function defaultStart(now = Date.now()) {
  const d = new Date(now); d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() < 30 ? 30 : 60);
  return d.getTime();
}

/**
 * Days from `now` for `days` days, each with its events. An event that spans midnight
 * or several all-day days shows on each day it covers. Today is always there.
 */
export function groupAgenda(events, now = Date.now(), days = 3) {
  const out = [];
  const first = startOf(now);
  for (let i = 0; i < days; i++) {
    const from = addDay(first, i), to = addDay(first, i + 1);
    const list = events.filter(e => { const [s, en] = span(e); return s < to && (en > from || (en === s && s >= from)); })
      .sort((a, b) => (b.allDay - a.allDay) || (span(a)[0] - span(b)[0]));
    if (i === 0 || list.length) out.push({ key: dateKey(new Date(from)), from, label: dayLabel(from, now), events: list });
  }
  return out;
}

export function dayLabel(ms, now = Date.now()) {
  const diff = Math.round((startOf(ms) - startOf(now)) / 864e5);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Tomorrow';
  if (diff === -1) return 'Yesterday';
  return new Date(ms).toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' });
}

const hm = ms => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
/** "9:00 AM – 9:30 AM", or "All day". */
export function fmtRange(e) {
  if (e.allDay) return 'All day';
  return e.end && e.end !== e.start ? `${hm(e.start)} – ${hm(e.end)}` : hm(e.start);
}

/** True when two timed ranges overlap (touching ends do not). */
export const overlaps = (a0, a1, b0, b1) => a0 < b1 && a1 > b0;

/** Busy, timed events I did not decline that overlap [start, end), except the one with skipUid. */
export function clashesWith(events, start, end, skipUid = '') {
  return events.filter(e => !e.allDay && e.status !== 'cancelled' && e.myResponse !== 'declined' && e.busy !== false
    && (!skipUid || e.iCalUID !== skipUid) && overlaps(e.start, e.end ?? e.start, start, end));
}

const RESP = { accepted: 'Going', tentative: 'Maybe', declined: 'Declined', needsAction: 'Not answered', organizer: 'Organizer' };
export const responseLabel = r => RESP[r] || '';
/** Calendar responseStatus -> the invite card answer (yes / maybe / no). */
export const answerOf = r => ({ accepted: 'yes', tentative: 'maybe', declined: 'no' })[r] || null;

/**
 * The form values -> the create_event request for the Rust core.
 * f: { account, summary, date, time, minutes, allDay, days, guests, description, location, meet }.
 */
export function eventReq(f, timeZone = '') {
  const req = {
    account: f.account, summary: String(f.summary || '').trim(), guests: f.guests || '', description: f.description || '',
    location: f.location || '', meet: !!f.meet, allDay: !!f.allDay, timeZone,
  };
  if (req.allDay) Object.assign(req, { startDate: f.date, days: Math.max(1, +f.days || 1) });
  else Object.assign(req, { startMs: localMs(f.date, f.time), minutes: +f.minutes || 30 });
  return req;
}

/** Form errors in plain words, or ''. */
export function checkEvent(req, now = Date.now()) {
  if (!req.account) return 'Pick an account.';
  if (!req.summary) return 'Give the event a title.';
  if (req.allDay) return /^\d{4}-\d{2}-\d{2}$/.test(req.startDate || '') ? '' : 'Pick a date.';
  if (!Number.isFinite(req.startMs)) return 'Pick a date and time.';
  if (req.startMs < now - 3600e3) return 'The start is in the past.';
  return '';
}

/** Is this a "calendar-off" error from the core? Returns the account, or null. */
export function offAccount(err) {
  const m = /^calendar-off:([^:\s]+)/.exec(String(err || ''));
  return m ? m[1] : null;
}

// ---------- calendar view (week, day, month) ----------
/** Local midnight of the day that holds ms. */
export const dayStart = ms => startOf(ms);
export const addDays = (ms, n) => addDay(ms, n);

/**
 * The days a view shows around `anchor`. Weeks start on Sunday.
 * Returns { from, to, days: [midnight ms] } (to is exclusive).
 */
export function viewRange(anchor, view) {
  const a = startOf(anchor), wd = new Date(a).getDay();
  if (view === 'day') return { from: a, to: addDay(a, 1), days: [a] };
  // Three days from the anchor (not tied to the week), for the phone.
  if (view === '3day') { const days = [a, addDay(a, 1), addDay(a, 2)]; return { from: a, to: addDay(a, 3), days }; }
  if (view === 'month') {
    const first = new Date(a); first.setDate(1);
    const start = addDay(first.getTime(), -first.getDay());
    const days = Array.from({ length: 42 }, (_, i) => addDay(start, i));
    return { from: days[0], to: addDay(days[41], 1), days };
  }
  const start = addDay(a, -wd);
  const days = Array.from({ length: 7 }, (_, i) => addDay(start, i));
  return { from: start, to: addDay(start, 7), days };
}

/** Move the anchor one view step (dir = -1 or 1). */
export function stepAnchor(anchor, view, dir) {
  if (view === 'month') { const d = new Date(startOf(anchor)); d.setDate(1); d.setMonth(d.getMonth() + dir); return d.getTime(); }
  return addDay(startOf(anchor), dir * ({ day: 1, '3day': 3 }[view] || 7));
}

/** "Nov 8 – 14, 2026", "November 2026", "Thursday, Nov 12, 2026". */
export function rangeLabel(anchor, view) {
  if (view === 'day') return new Date(anchor).toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric', year: 'numeric' });
  if (view === 'month') return new Date(anchor).toLocaleDateString([], { month: 'long', year: 'numeric' });
  const r = viewRange(anchor, view);
  const a = new Date(r.days[0]), b = new Date(r.days[r.days.length - 1]);
  const am = a.toLocaleDateString([], { month: 'short' }), bm = b.toLocaleDateString([], { month: 'short' });
  return am === bm ? `${am} ${a.getDate()} – ${b.getDate()}, ${b.getFullYear()}` : `${am} ${a.getDate()} – ${bm} ${b.getDate()}, ${b.getFullYear()}`;
}

/** Events that touch the day starting at `day` (timed or all-day). */
export function onDay(events, day) {
  const next = addDay(day, 1);
  return events.filter(e => { const [s, en] = span(e); return s < next && (en > day || (en === s && s >= day)); });
}

/** The grid and drag positions follow the clock, including on days when the clocks change. */
export function clockMinutes(ms) {
  const d = new Date(ms);
  return d.getHours() * 60 + d.getMinutes() + d.getSeconds() / 60;
}

/**
 * Timed events of one day in lanes. Reserve space for each hit target independently
 * of the visible duration, so adjacent short meetings stay individually tappable.
 */
export function layoutDay(events, day, targetMinutes = 15) {
  const next = addDay(day, 1);
  const items = onDay(events.filter(e => !e.allDay), day)
    .map(e => {
      const s = e.start <= day ? 0 : clockMinutes(e.start);
      const end = e.end >= next ? 1440 : clockMinutes(e.end ?? e.start);
      const height = Math.max(15, end - s);
      return { e, s, height, en: s + Math.max(height, targetMinutes) };
    }).sort((a, b) => a.s - b.s || b.height - a.height);
  const out = []; let group = [], groupEnd = -Infinity;
  const flush = () => { const lanes = Math.max(1, ...group.map(g => g.lane + 1)); group.forEach(g => { g.lanes = lanes; out.push(g); }); group = []; };
  for (const it of items) {
    if (it.s >= groupEnd) { flush(); groupEnd = -Infinity; }
    const used = new Set(group.filter(g => g.en > it.s).map(g => g.lane));
    let lane = 0; while (used.has(lane)) lane++;
    group.push({ ...it, lane, top: it.s });
    groupEnd = Math.max(groupEnd, it.en);
  }
  flush();
  // An event may widen into the lanes to its right while nothing there overlaps it.
  for (const it of out) {
    it.cols = 1;
    for (let k = it.lane + 1; k < it.lanes; k++) {
      if (out.some(o => o !== it && o.lane === k && o.lanes === it.lanes && o.s < it.en && o.en > it.s)) break;
      it.cols++;
    }
  }
  return out.map(({ e, top, height, lane, lanes, cols }) => ({ e, top, height, lane, lanes, cols }));
}

/**
 * All-day events as bars over the shown days: [{ e, col, cols, row }], col 0-based.
 * A bar spans every shown day it covers; bars that share a day get different rows.
 */
export function allDayLanes(events, days) {
  if (!days.length) return [];
  const first = days[0], end = addDay(days[days.length - 1], 1);
  const idx = ms => { let i = days.findIndex(d => d >= ms); return i < 0 ? days.length : i; };
  const items = events.filter(e => e.allDay).map(e => { const [s, en] = span(e); return { e, s, en: en > s ? en : addDay(s, 1) }; })
    .filter(x => x.s < end && x.en > first)
    .map(x => { const col = idx(Math.max(x.s, first)), last = idx(Math.min(x.en, end)); return { e: x.e, col, cols: Math.max(1, last - col) }; })
    .sort((a, b) => a.col - b.col || b.cols - a.cols);
  const rows = [];
  for (const it of items) {
    let r = 0;
    while ((rows[r] || []).some(o => o.col < it.col + it.cols && o.col + o.cols > it.col)) r++;
    (rows[r] = rows[r] || []).push(it);
    it.row = r;
  }
  return items;
}

/** A short name for an account chip: the domain ("example"), or the name before @ when two accounts share it. */
export function acctLabel(email, all = []) {
  const dom = e => String(e).split('@')[1]?.split('.')[0] || e;
  return all.filter(a => dom(a) === dom(email)).length > 1 ? String(email).split('@')[0] : dom(email);
}

/** A click y (px) in a day column -> ms, snapped to `snap` minutes. */
export function timeAt(day, y, hourPx, snap = 30) {
  const min = Math.max(0, Math.min(24 * 60 - snap, Math.floor((y / hourPx) * 60 / snap) * snap));
  const d = new Date(day); d.setHours(0, min, 0, 0); return d.getTime();
}

// ---------- calendar view: views, drag to create, swipe ----------
export const VIEWS = ['day', '3day', 'week', 'month'];
export const viewName = v => ({ day: 'Day', '3day': '3 days', week: 'Week', month: 'Month' })[v] || v;

/**
 * The view to start in. The phone keeps its own choice (default 3 days); the desktop keeps
 * its own (default week). A phone never starts in week view: seven columns are too narrow.
 */
export function initialView(phone, stored, storedPhone) {
  if (phone) return VIEWS.includes(storedPhone) && storedPhone !== 'week' ? storedPhone : '3day';
  return VIEWS.includes(stored) ? stored : 'week';
}

/** Minutes from midnight at y px in a day column, not snapped, inside the day. */
const minAt = (y, hourPx) => Math.max(0, Math.min(24 * 60, (y / hourPx) * 60));

/**
 * A press at y0 and a release at y1 (px in one day column) -> { startMs, minutes }.
 * Both ends snap to `snap` minutes (start down, end up), the range stays inside the day,
 * and it is at least one snap long. Dragging up works too.
 */
export function dragRange(day, y0, y1, hourPx, snap = 15) {
  const a = minAt(Math.min(y0, y1), hourPx), b = minAt(Math.max(y0, y1), hourPx);
  let s = Math.floor(a / snap) * snap, e = Math.ceil(b / snap) * snap;
  s = Math.min(s, 24 * 60 - snap);
  e = Math.min(24 * 60, Math.max(e, s + snap));
  const d = new Date(day); d.setHours(0, s, 0, 0);
  return { startMs: d.getTime(), minutes: e - s };
}

/** A plain click at y: one hour from the half hour under the pointer, ending by midnight. */
export function clickRange(day, y, hourPx) {
  const s = Math.min(23 * 60, Math.floor(minAt(y, hourPx) / 30) * 30);
  const d = new Date(day); d.setHours(0, s, 0, 0);
  return { startMs: d.getTime(), minutes: 60 };
}

/** "1:00 – 3:00 PM" for the live drag block. */
export function rangeText(startMs, minutes) {
  const t = ms => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const a = t(startMs), b = t(startMs + minutes * 60e3);
  const ap = s => (/\s?([AP]M)$/i.exec(s) || [])[1];
  return ap(a) && ap(a) === ap(b) ? `${a.replace(/\s?[AP]M$/i, '')} – ${b}` : `${a} – ${b}`;
}

/**
 * End of a horizontal swipe: 1 = next days, -1 = previous days, 0 = snap back.
 * dx: px moved (left is negative), vx: px/ms at release, width: the width of the days.
 */
export function swipeStep(dx, vx, width) {
  if (Math.abs(dx) > width * 0.25 || (Math.abs(dx) > 30 && Math.abs(vx) > 0.4)) return dx < 0 ? 1 : -1;
  return 0;
}

// ---------- edit and delete ----------
/** Can I change this event? Organizer, or a guest the organizer let change it. */
export const canEdit = e => !!(e && (e.canEdit ?? (e.organizerSelf || e.guestsCanModify)));
/** Can I delete (cancel) this event? Only the organizer: a guest answers No instead. */
export const canDelete = e => !!(e && e.organizerSelf);

/** Guests the form may change: not me, not the organizer, not rooms (those always stay). */
const editable = g => !g.self && !g.organizer && !g.resource && g.email;
/** Editable guests as "a@x.com, b@y.com" for the form. */
export function guestText(e) {
  return (e.guests || []).filter(editable).map(g => g.email).join(', ');
}
/** Is the guest list loaded? Events from a list without details carry only a count. */
export const guestsKnown = e => Array.isArray(e?.guests) || !(e?.attendees > 0);
/** People on the event other than me and rooms (the organizer counts). Unknown list -> null. */
export function otherPeople(e) {
  if (!Array.isArray(e?.guests)) return e?.attendees > 0 ? null : 0;
  return e.guests.filter(g => !g.self && !g.resource).length;
}

/** A suggestion may include a quoted display name containing a comma. Keep the
 * final empty token: it tells the editor that the last address is complete. */
export function guestTokens(text) {
  const s = String(text || ''), tokens = [];
  let quoted = false, start = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '"' && s[i - 1] !== '\\') quoted = !quoted;
    else if (!quoted && (s[i] === ',' || s[i] === ';' || s[i] === '\n')) {
      tokens.push(s.slice(start, i).trim());
      start = i + 1;
    }
  }
  tokens.push(s.slice(start).trim());
  return tokens;
}

/** Addresses in a guests field, lower case. */
export function guestList(text) {
  return guestTokens(text).map(s => { const m = /<([^>]+)>/.exec(s); return (m ? m[1] : s).trim().toLowerCase(); }).filter(s => s.includes('@'));
}

/**
 * Do the guests have to be asked about? True when the event has other guests before or
 * after the change. Then the user must pick: notify them or not. There is no default.
 */
export function needsNotifyChoice(beforeText, afterText, fixedOthers = 0) {
  return fixedOthers > 0 || guestList(beforeText).length > 0 || guestList(afterText).length > 0;
}
/** People who stay on the event whatever the form says: the organizer when it is not me. */
export const fixedOthers = e => (e?.guests || []).filter(g => g.organizer && !g.self && !g.resource).length;

/** The button the user clicked -> Calendar sendUpdates. Anything else is an error, never a default. */
export function sendUpdatesFor(choice) {
  if (choice === 'notify') return 'all';
  if (choice === 'quiet') return 'none';
  throw new Error('Pick: notify the guests, or do not.');
}

/** An event -> the form values for Edit (same fields as the New event form). */
export function editFields(e, plainDescription = '') {
  const f = { account: e.account, summary: e.summary || '', guests: guestText(e), location: e.location || '', description: plainDescription, allDay: !!e.allDay };
  if (e.allDay) {
    const [s, en] = span(e);
    Object.assign(f, { date: e.startDate, days: Math.max(1, Math.round((en - s) / 864e5)), time: '09:00', minutes: 60 });
  } else {
    const d = new Date(e.start);
    Object.assign(f, { date: dateKey(d), time: `${pad(d.getHours())}:${pad(d.getMinutes())}`, minutes: Math.max(5, Math.round(((e.end ?? e.start) - e.start) / 60e3)), days: 1 });
  }
  return f;
}

/**
 * The update_event request: only what changed, so an HTML description or a guest list
 * that was not touched is never rewritten. `was` and `now` are editFields-shaped.
 */
export function updateReq(e, was, now, sendUpdates, timeZone = '') {
  const req = { account: e.account, id: e.id, sendUpdates };
  const t = s => String(s ?? '').trim();
  if (t(now.summary) !== t(was.summary)) req.summary = t(now.summary);
  if (t(now.location) !== t(was.location)) req.location = t(now.location);
  if (t(now.description) !== t(was.description)) req.description = t(now.description);
  if (guestList(now.guests).sort().join() !== guestList(was.guests).sort().join()) req.guests = now.guests || '';
  const timeKey = f => f.allDay ? `d|${f.date}|${+f.days || 1}` : `t|${f.date}|${f.time}|${+f.minutes || 30}`;
  if (timeKey(now) !== timeKey(was)) {
    req.time = now.allDay
      ? { allDay: true, startDate: now.date, days: Math.max(1, +now.days || 1), wasAllDay: !!was.allDay, timeZone }
      : { allDay: false, startMs: localMs(now.date, now.time), minutes: +now.minutes || 30, wasAllDay: !!was.allDay, timeZone };
  }
  return req;
}

/** True when the request changes nothing. */
export const emptyUpdate = req => !['summary', 'location', 'description', 'guests', 'time'].some(k => k in req);
