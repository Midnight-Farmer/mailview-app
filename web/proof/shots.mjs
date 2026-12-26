// Serves ui/ with fake mail, for screenshots of the real screens (no Gmail, no Tauri).
//
//   node web/proof/shots.mjs [--ui path/to/ui] [--port 8750]
//   node web/proof/shots.mjs --ui path/to/ui --capture out/dir [--prefix before-]
//
// --capture saves composer, reply and palette (night, light, night with the Clay accent) at 1280x800 and 390x844,
// with headless Chrome, then exits.
//
// Open http://127.0.0.1:8750/?open=composer|palette&theme=night|light
// Every name and address here is made up.
import { createServer } from 'node:http'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { launchChrome } from './chrome.mjs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { SORTER_MOCK, captureSorter } from './sorter-shots.mjs'
import { imageMock, captureImages, IMG_SCENES } from './image-shots.mjs'
import { NOTIFY_MOCK, captureNotify } from './notify-shots.mjs'
import { UNDO_MOCK, captureUndo } from './undo-shots.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const flag = (name, d) => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : d
}
const ui = path.resolve(flag('--ui', path.resolve(here, '../../ui')))
const port = Number(flag('--port', 8750))
const captureDir = flag('--capture', null)
const prefix = flag('--prefix', '')

const ACCT = 'me@example.com'
const now = Date.now()
const rows = [
  ['Pat Rivera <pat@example.com>', 'Q1 plan, first draft', 'Here is the outline we talked about on Monday.', 1, true],
  ['Bea Lin <bea@example.com>', 'Lunch Thursday?', 'Noon at the usual place works for me.', 3, true],
  ['Acme Billing <billing@acme.test>', 'Your invoice is ready', 'Invoice 1042 for December is attached.', 30, false],
  ['Sam Ortiz <sam@example.com>', 'Re: site photos', 'Uploaded the last batch to the shared folder.', 200, false],
  ['Field Notes <news@fieldnotes.test>', 'This week in the field', 'Five things we learned from the spring trials.', 1500, false],
  ['Kim Park <kim@example.com>', 'Contract edits', 'Two small changes on page 3, see the redline.', 3000, false],
]
const LIST = rows.map(([from, subject, snippet, mins, unread], i) => ({
  account: ACCT, id: 't' + i, subject, from, snippet, date: now - mins * 60000,
  labels: unread ? ['INBOX', 'UNREAD'] : ['INBOX'], count: 1,
}))
const THREAD = {
  account: ACCT, id: 't0',
  messages: [{
    id: 'm0', from: rows[0][0], to: 'Me <me@example.com>', cc: '', bcc: '', replyTo: '', deliveredTo: [ACCT],
    date: now - 60000, subject: rows[0][1], messageId: '<m0@example.com>', references: '',
    html: '<div>Hi,</div><div><br></div><div>Here is the outline we talked about on Monday. <a href="https://example.com/plan">Plan link</a>.</div><div><br></div><div>Pat</div>',
    snippet: rows[0][2], attachments: [], inline: [], labelIds: ['INBOX', 'UNREAD'],
  }],
}
const SEND_AS = [{ account: ACCT, email: ACCT, name: 'Me', isDefault: true, signature: '<div>Me<br>Example Co.</div>', replySignature: '' }]

const MOCK = `(() => {
  const FIX = ${JSON.stringify({ ACCT, LIST, THREAD, SEND_AS })};
  const q = new URLSearchParams(location.search);
  const theme = q.get('theme') || 'night';
  const prefs = JSON.parse(localStorage.getItem('prefs') || '{}');
  prefs.theme = theme;
  if (q.get('accent')) prefs.accent = q.get('accent');
  localStorage.setItem('prefs', JSON.stringify(prefs));
  function stub(cmd, args) {
    if (cmd === 'get_accounts') return [{ email: FIX.ACCT, name: 'Me', color: '#7fa7d6' }];
    if (cmd === 'get_settings') return {};
    if (cmd === 'splits') return [];
    if (cmd === 'pending_ops') return 0;
    if (cmd === 'list_labels') return [];
    if (cmd === 'list') return args && args.view && args.view !== 'inbox' ? [] : FIX.LIST;
    if (cmd === 'thread') return FIX.THREAD;
    if (cmd === 'send_as') return FIX.SEND_AS;
    if (cmd === 'suggest') return [];
    if (cmd === 'save_draft') return { draftId: 'd1', threadId: 't1' };
    if (cmd === 'grammar_check') return [];
    return null;
  }
  window.__TAURI__ = {
    core: { invoke(cmd, args) { return Promise.resolve(stub(cmd, args)); } },
    event: { listen() { return Promise.resolve(() => {}); } },
  };
  const open = q.get('open');
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  window.__shotReady = false;
  addEventListener('load', async () => {
    if (!open) { await sleep(800); window.__shotReady = true; return; }
    for (let i = 0; i < 100 && !(window.mailview && window.mailview.togglePalette && document.querySelector('#list [data-i]')); i++) await sleep(50);
    if (open !== 'composer') document.querySelector('#list [data-i]')?.click();
    await sleep(300);
    if (open === 'composer' || open === 'reply') {
      if (open === 'reply') document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', bubbles: true }));
      else document.getElementById(matchMedia('(max-width: 760px)').matches ? 'composeFab' : 'composeBtn').click();
      await sleep(300);
      const s = document.getElementById('composer').shadowRoot;
      const set = (id, v) => { const el = s.getElementById(id) || document.getElementById(id); if (!el) return; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); };
      if (open === 'composer') { set('cTo', 'pat@example.com'); set('cSubject', 'Re: Q1 plan'); }
      const b = document.getElementById('cBody'); b.focus(); document.execCommand('insertText', false, 'Thanks Pat. The outline looks good. I will send notes by Friday.');
    }
    if (open === 'palette') {
      await sleep(400);
      if (!window.mailview.paletteOpen()) window.mailview.togglePalette();
      const ql = q.get('q');
      await sleep(300);
      if (ql) { const i = document.getElementById('mv-react').shadowRoot.querySelector('input'); if (i) { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, ql); i.dispatchEvent(new Event('input', { bubbles: true })); } }
    }
    await sleep(500);
    window.__shotReady = true;
  });
})();`

// ---------- calendar screens ----------
//   node web/proof/shots.mjs --ui path/to/ui --capture out/dir --cal [--prefix before-] [--cal-scenes cal,cal-day]
// Opens http://127.0.0.1:8750/?cal=default|day|3day|week|month&act=event|drag|edit&theme=night|light
// The clock is fixed at Tue Dec 15 2026, 10:40 local time, so the now-line and "today" are the same on every run.
// Two made-up accounts; events overlap, span days, run long, have guests, and one is declined.
const CAL_SCENES = {
  cal: 'cal=default',
  'cal-day': 'cal=day',
  'cal-month': 'cal=month',
  'cal-event': 'cal=default&act=event',
  'cal-drag': 'cal=default&act=drag',
  'cal-edit': 'cal=default&act=edit',
  'cal-delete': 'cal=default&act=delete',
}
const CAL_MOCK = `(() => {
  const q = new URLSearchParams(location.search);
  const view = q.get('cal');
  if (!view) return;
  const RealDate = Date;
  const FIXED = new RealDate(2026, 11, 15, 10, 40).getTime();
  class FakeDate extends RealDate { constructor(...a) { if (a.length) super(...a); else super(FIXED); } static now() { return FIXED; } }
  window.Date = FakeDate;
  try {
    if (view === 'default') { localStorage.removeItem('mv.cal.view'); localStorage.removeItem('mv.cal.viewPhone'); }
    else { localStorage.setItem('mv.cal.view', JSON.stringify(view)); localStorage.setItem('mv.cal.viewPhone', JSON.stringify(view)); }
    localStorage.removeItem('mv.cal.hidden');
  } catch {}
  const A = 'me@example.com', B = 'home@example.net';
  const at = (d, h, m = 0) => new RealDate(2026, 11, d, h, m).getTime();
  let n = 0;
  const G = (email, response, extra = {}) => ({ email, response, ...extra });
  const T = (account, d, h0, m0, h1, m1, summary, x = {}) => ({ account, id: 'e' + (++n), iCalUID: 'u' + n + '@example.com', summary, allDay: false,
    start: at(d, h0, m0), end: at(d, h1, m1), startDate: null, endDate: null, location: '', meet: null, htmlLink: 'https://calendar.example.com/e' + n,
    status: 'confirmed', myResponse: 'accepted', organizer: account, organizerSelf: true, attendees: 0, busy: true, description: '', guests: [],
    guestsCanModify: false, canEdit: true, recurring: false, ...x });
  const D = (account, s, e, summary, x = {}) => ({ ...T(account, 1, 0, 0, 0, 0, summary, x), allDay: true, start: null, end: null, startDate: s, endDate: e });
  const guest = { organizerSelf: false, canEdit: false, organizer: 'host@example.org' };
  const EV = [
    T(B, 13, 18, 0, 19, 0, 'Call home'),
    T(A, 14, 9, 0, 9, 15, 'Standup', { ...guest, recurring: true, attendees: 6 }),
    T(A, 14, 15, 0, 15, 15, 'Quick sync', { ...guest, attendees: 2 }),
    T(A, 15, 9, 0, 9, 15, 'Standup', { ...guest, recurring: true, attendees: 6 }),
    T(A, 15, 9, 30, 10, 30, 'Design review', { attendees: 4, location: 'Room 4', meet: 'https://meet.example.com/abc-defg-hij',
      description: 'Walk through the new calendar screens.\\nBring your notes.',
      guests: [G(A, 'accepted', { self: true, organizer: true }), G('ana@example.com', 'accepted'), G('ben@example.org', 'tentative'), G('cy@example.com', 'needsAction')] }),
    T(A, 15, 10, 0, 11, 0, 'Vendor call: parts order', { ...guest, organizer: 'vendor@supplier.test', myResponse: 'needsAction', attendees: 3 }),
    T(B, 15, 10, 15, 10, 45, 'Pick up parts'),
    T(B, 15, 12, 0, 12, 30, 'Lunch with Dee', { location: 'Corner cafe' }),
    T(A, 15, 13, 0, 17, 30, 'Workshop: spring planning', { ...guest, location: 'Main hall', attendees: 12 }),
    T(A, 15, 20, 0, 23, 30, 'Late deploy window'),
    T(A, 16, 9, 0, 9, 15, 'Standup', { ...guest, recurring: true, attendees: 6 }),
    T(A, 16, 11, 0, 12, 0, 'Interview: field tech', { ...guest, myResponse: 'tentative', attendees: 3 }),
    T(A, 17, 8, 0, 8, 45, 'Breakfast with Eli', { location: 'Main St diner' }),
    T(A, 17, 9, 0, 9, 15, 'Standup', { ...guest, recurring: true, attendees: 6 }),
    T(A, 17, 16, 0, 17, 0, 'Budget check', { ...guest, myResponse: 'declined', attendees: 5 }),
    T(A, 18, 9, 0, 9, 15, 'Standup', { ...guest, recurring: true, attendees: 6 }),
    T(A, 18, 13, 0, 14, 0, 'Review contracts', { organizerSelf: false, organizer: 'lead@example.org', guestsCanModify: true, canEdit: true, attendees: 2,
      guests: [G('lead@example.org', 'accepted', { organizer: true }), G(A, 'accepted', { self: true })] }),
    T(B, 19, 10, 0, 12, 0, 'Farmers market'),
    D(B, '2026-12-15', '2026-12-16', 'Trash day'),
    D(A, '2026-12-16', '2026-12-18', 'Team offsite', { ...guest, attendees: 9 }),
    D(B, '2026-12-18', '2026-12-19', 'Office closed'),
    T(A, 3, 8, 30, 9, 30, 'Dentist'),
    T(A, 8, 15, 0, 16, 0, 'Board prep'),
    T(A, 10, 9, 0, 9, 30, 'Site visit'), T(A, 10, 11, 0, 12, 0, 'Supplier demo'), T(B, 10, 14, 0, 15, 0, 'Car service'), T(A, 10, 16, 0, 16, 30, 'Wrap-up'),
    T(A, 22, 18, 0, 21, 0, 'Holiday party', { ...guest, attendees: 30 }),
    D(B, '2026-12-24', '2026-12-27', 'Family visit'),
    T(A, 29, 10, 0, 11, 30, 'Year-end close'),
  ];
  const span = e => e.allDay ? [new RealDate(e.startDate + 'T00:00').getTime(), new RealDate(e.endDate + 'T00:00').getTime()] : [e.start, e.end];
  const base = window.__TAURI__.core.invoke;
  window.__calls = [];
  window.__TAURI__.core.invoke = (cmd, args = {}) => {
    if (['update_event', 'delete_event', 'create_event', 'rsvp_event'].includes(cmd)) window.__calls.push({ cmd, args: JSON.parse(JSON.stringify(args)) });
    if (cmd === 'get_accounts') return Promise.resolve([{ email: A, name: 'Me', color: '#7fa7d6' }, { email: B, name: 'Home', color: '#b48ead' }]);
    if (cmd === 'calendar_status') return Promise.resolve([{ email: A, calendar: true }, { email: B, calendar: true }]);
    if (cmd === 'list_events') return Promise.resolve({ events: EV.filter(e => { const [s, en] = span(e); return s < args.to && en > args.from; }), off: [], errors: [] });
    // A short wait, like the network, so a double press can be tested.
    if (cmd === 'update_event' || cmd === 'rsvp_event' || cmd === 'create_event') return new Promise(r => setTimeout(() => r(EV[0]), 250));
    if (cmd === 'delete_event') return new Promise(r => setTimeout(() => r(null), 250));
    return base(cmd, args);
  };
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const wait = async (fn, tries = 100) => { for (let i = 0; i < tries && !fn(); i++) await sleep(50); return fn(); };
  window.__calReady = false;
  addEventListener('load', async () => {
    await wait(() => document.querySelector('[data-mode="calendar"]') && document.querySelector('#list [data-i]'));
    document.querySelector('[data-mode="calendar"]').click();
    await wait(() => document.querySelector('#cvBody [data-k]'));
    await sleep(300);
    const act = q.get('act');
    if (act === 'event' || act === 'edit' || act === 'delete') {
      // Three overlapping entries share one cluster in a phone's three-day grid.
      if (matchMedia('(max-width: 760px)').matches) document.querySelector('#cvViews [data-v="day"]').click();
      const design = await wait(() => document.querySelector('#cvBody [data-k][title^="Design review"]'));
      design.click();
      await sleep(200);
      if (act === 'edit') { document.querySelector('#cvPop [data-edit]')?.click(); await sleep(300); }
      if (act === 'delete') { document.querySelector('#cvPop [data-del]')?.click(); await sleep(200); }
    }
    if (act === 'drag') {
      const day = new RealDate(2026, 11, 16).getTime();
      const col = document.querySelector('#cvBody .cv-col[data-day="' + day + '"]');
      const sc = document.querySelector('#cvBody .cv-scroll');
      if (col && sc) {
        const hour = col.offsetHeight / 24;
        sc.scrollTop = 11 * hour;
        await sleep(100);
        const r = col.getBoundingClientRect(), x = r.left + r.width / 2;
        const ev = (type, h) => col.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', button: 0, buttons: type === 'pointerup' ? 0 : 1, isPrimary: true, clientX: x, clientY: r.top + h * hour }));
        ev('pointerdown', 14.1); await sleep(30); ev('pointermove', 14.8); await sleep(30); ev('pointermove', 15.85);
      }
    }
    await sleep(400);
    window.__calReady = true;
  });
})();`

async function captureCal(dir) {
  await mkdir(dir, { recursive: true })
  const debugPort = port + 1000
  const chrome = await launchChrome({ debugPort, args: ['--hide-scrollbars'] })
  try {
    let target
    for (let i = 0; i < 200 && !target; i++) {
      try { target = (await fetch(`http://127.0.0.1:${debugPort}/json/list`).then(r => r.json())).find(t => t.type === 'page') } catch {}
      if (!target) await new Promise(r => setTimeout(r, 100))
    }
    if (!target) throw new Error('Chrome did not start')
    const ws = new WebSocket(target.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject })
    let seq = 0
    const pending = new Map()
    ws.onmessage = ev => {
      const m = JSON.parse(ev.data)
      if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result) }
    }
    const call = (method, params = {}) => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })) })
    await call('Page.enable')
    await call('Runtime.enable')
    const pick = flag('--cal-scenes', '')
    const scenes = pick ? pick.split(',').filter(s => CAL_SCENES[s]) : Object.keys(CAL_SCENES)
    let failures = 0
    for (const theme of ['night', 'light']) {
      for (const [width, height, mobile] of [[1280, 800, false], [390, 844, true]]) {
        await call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile })
        await call('Emulation.setTouchEmulationEnabled', { enabled: mobile })
        for (const scene of scenes) {
          const tag = `${scene}-${theme}-${width}`
          await call('Page.navigate', { url: `http://127.0.0.1:${port}/?${CAL_SCENES[scene]}&theme=${theme}` })
          let ready = false
          for (let i = 0; i < 100 && !ready; i++) {
            await new Promise(r => setTimeout(r, 100))
            try { ready = (await call('Runtime.evaluate', { expression: 'window.__calReady === true', returnByValue: true })).result.value === true } catch {}
          }
          if (!ready) { failures++; console.log(`  ${tag}: calendar did not load`) }
          const shot = await call('Page.captureScreenshot', { format: 'png' })
          const file = path.join(dir, `${prefix}${tag}.png`)
          await writeFile(file, Buffer.from(shot.data, 'base64'))
          console.log(file)
        }
      }
    }
    ws.close()
    if (failures) { console.log(`${failures} calendar screens did not load`); process.exitCode = 1 }
  } finally {
    await chrome.close()
  }
}

function mime(file) {
  if (file.endsWith('.html')) return 'text/html'
  if (file.endsWith('.js') || file.endsWith('.mjs')) return 'text/javascript'
  if (file.endsWith('.ttf')) return 'font/ttf'
  if (file.endsWith('.css')) return 'text/css'
  if (file.endsWith('.json')) return 'application/json'
  if (file.endsWith('.svg')) return 'image/svg+xml'
  if (file.endsWith('.png')) return 'image/png'
  if (file.endsWith('.webmanifest')) return 'application/manifest+json'
  return 'application/octet-stream'
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const rel = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname).replace(/^\/+/, '')
    if (rel.includes('..')) { res.writeHead(400); res.end('no'); return }
    if (rel === '__mock.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); res.end(MOCK + '\n' + CAL_MOCK); return }
    if (rel === '__sorter-mock.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); res.end(SORTER_MOCK); return }
    if (rel === '__notify-mock.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); res.end(NOTIFY_MOCK); return }
    if (rel === '__undo-mock.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); res.end(UNDO_MOCK); return }
    if (rel === '__img-mock.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); res.end(imageMock({ chatNames: args.includes('--chat-names') })); return }
    if (rel === 'sw.js') { res.writeHead(404); res.end(); return }
    let body = await readFile(path.join(ui, rel))
    if (rel === 'index.html') body = body.toString().replace('<head>', '<head><script src="/__mock.js"></script>')
    if (rel === 'index.html') body = body.toString().replace('<script src="/__mock.js"></script>', '<script src="/__mock.js"></script><script src="/__sorter-mock.js"></script>')
    if (rel === 'index.html') body = body.toString().replace('<script src="/__sorter-mock.js"></script>', '<script src="/__sorter-mock.js"></script><script src="/__notify-mock.js"></script><script src="/__img-mock.js"></script><script src="/__undo-mock.js"></script>')
    res.writeHead(200, { 'content-type': mime(rel), 'cache-control': 'no-store' })
    res.end(body)
  } catch {
    res.writeHead(404)
    res.end('missing')
  }
})
await new Promise(resolve => server.listen(port, '127.0.0.1', resolve))
console.log(`shots: http://127.0.0.1:${port}/  (ui: ${ui})`)
// Sorter panel shots (web/proof/sorter-shots.mjs): --sorter-capture dir [--sorter-scenes a,b].
const sorterDir = flag('--sorter-capture', null)
if (sorterDir) {
  const scenes = flag('--sorter-scenes', 'inbox,sorter,sorter-tell,sorter-needs,sorter-rules').split(',')
  const bad = await captureSorter({ port, dir: sorterDir, prefix, scenes })
  server.close()
  process.exit(bad ? 1 : 0)
}
// Pictures in mail and chats (web/proof/image-shots.mjs): --img-capture dir [--img-scenes a,b] [--img-themes night,light] [--chat-names].
const imgDir = flag('--img-capture', null)
if (imgDir) {
  const scenes = flag('--img-scenes', Object.keys(IMG_SCENES).join(',')).split(',').filter(s => IMG_SCENES[s])
  const bad = await captureImages({ port, dir: imgDir, prefix, scenes, themes: flag('--img-themes', 'night').split(',') })
  server.close()
  process.exit(bad ? 1 : 0)
}
// Watch / silence shots (web/proof/notify-shots.mjs): --notify-capture dir [--notify-scenes a,b].
const notifyDir = flag('--notify-capture', null)
if (notifyDir) {
  const bad = await captureNotify({ port, dir: notifyDir, prefix, scenes: flag('--notify-scenes', 'notify-list,notify-thread,notify-menu').split(',') })
  server.close()
  process.exit(bad ? 1 : 0)
}
// Undo shots (web/proof/undo-shots.mjs): --undo-capture dir [--undo-scenes a,b] [--undo-check].
const undoDir = flag('--undo-capture', null)
if (undoDir) {
  const bad = await captureUndo({ port, dir: undoDir, prefix, scenes: flag('--undo-scenes', 'undo-toast,undo-list').split(','), check: args.includes('--undo-check') })
  server.close()
  process.exit(bad ? 1 : 0)
}
if (captureDir) {
  await (args.includes('--cal') ? captureCal(captureDir) : capture(captureDir))
  server.close()
  process.exit(process.exitCode || 0)
}

async function capture(dir) {
  await mkdir(dir, { recursive: true })
  const debugPort = port + 1000
  const chrome = await launchChrome({ debugPort, args: ['--hide-scrollbars'] })
  try {
    let target
    for (let i = 0; i < 200 && !target; i++) {
      try { target = (await fetch(`http://127.0.0.1:${debugPort}/json/list`).then(r => r.json())).find(t => t.type === 'page') } catch {}
      if (!target) await new Promise(r => setTimeout(r, 100))
    }
    if (!target) throw new Error('Chrome did not start')
    const ws = new WebSocket(target.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject })
    let seq = 0
    const pending = new Map()
    ws.onmessage = ev => {
      const m = JSON.parse(ev.data)
      if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result) }
    }
    const call = (method, params = {}) => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })) })
    await call('Page.enable')
    await call('Runtime.enable')
    let failures = 0
    const sizes = [['desktop', 1280, 800, false], ['phone', 390, 844, true]]
    const scenes = ['composer', 'reply', 'palette']
    // The last pass uses a non-default accent (Clay), to check that account colors leave Send and the palette alone.
    for (const [theme, accent] of [['night', ''], ['light', ''], ['night', 'clay']]) {
      for (const [name, width, height, mobile] of sizes) {
        await call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile })
        await call('Emulation.setTouchEmulationEnabled', { enabled: mobile })
        for (const scene of scenes) {
          const tag = `${scene}-${theme}${accent ? '-' + accent : ''}-${name}`
          await call('Page.navigate', { url: `http://127.0.0.1:${port}/?open=${scene}&theme=${theme}${accent ? '&accent=' + accent : ''}` })
          let ready = false
          for (let i = 0; i < 100 && !ready; i++) {
            await new Promise(r => setTimeout(r, 100))
            try {
              const r = await call('Runtime.evaluate', { expression: 'window.__shotReady === true', returnByValue: true })
              ready = r.result.value === true
            } catch {}
          }
          if (!ready) { failures++; console.log(`  ${tag}: screen not ready`) }
          const shot = await call('Page.captureScreenshot', { format: 'png' })
          const file = path.join(dir, `${prefix}${tag}.png`)
          await writeFile(file, Buffer.from(shot.data, 'base64'))
          console.log(file)
        }
      }
    }
    ws.close()
    if (failures) { console.log(`${failures} screens did not load`); process.exitCode = 1 }
  } finally {
    await chrome.close()
  }
}
