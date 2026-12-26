// Drives the calendar in headless Chrome with real touch, mouse and key input, on the
// made-up events of shots.mjs (no Google, no Tauri). Checks: phone starts in 3 days,
// swipe left/right moves 3 days, a short swipe snaps back, a vertical swipe scrolls,
// long press + drag and mouse drag open the New event form with the snapped range, a
// plain click gives one hour, Edit and Delete send sendUpdates only from the button the
// user clicked (no default), and an event I do not organize is read-only.
//
//   node web/proof/calendar-input.mjs [--port 8780]
import { spawn } from 'node:child_process'
import { launchChrome, trackChild } from './chrome.mjs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const here = path.dirname(fileURLToPath(import.meta.url))
const pi = process.argv.indexOf('--port')
const PORT = pi > 0 ? +process.argv[pi + 1] : 8780
const server = trackChild(spawn(process.execPath, [path.join(here, 'shots.mjs'), '--port', String(PORT)], { stdio: ['ignore', 'pipe', 'inherit'] }))
await new Promise((resolve, reject) => { server.stdout.once('data', resolve); server.once('exit', reject) })
const dbg = PORT + 1500
const chrome = await launchChrome({ debugPort: dbg })
const sleep = ms => new Promise(r => setTimeout(r, ms))
let target
for (let i = 0; i < 200 && !target; i++) { try { target = (await fetch(`http://127.0.0.1:${dbg}/json/list`).then(r => r.json())).find(t => t.type === 'page') } catch {} ; if (!target) await sleep(100) }
const ws = new WebSocket(target.webSocketDebuggerUrl)
await new Promise(r => { ws.onopen = r })
let seq = 0; const pend = new Map()
ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id) } }
const call = (method, params = {}) => new Promise(r => { const id = ++seq; pend.set(id, r); ws.send(JSON.stringify({ id, method, params })) })
const ev = async expr => (await call('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })).result?.result?.value
let fails = 0
const check = (name, ok, got) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ' -> ' + JSON.stringify(got)}`); if (!ok) fails++ }
async function open(query, mobile) {
  const [w, h] = mobile ? [390, 844] : [1280, 800]
  await call('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile })
  await call('Emulation.setTouchEmulationEnabled', { enabled: mobile, maxTouchPoints: 1 })
  await call('Page.navigate', { url: `http://127.0.0.1:${PORT}/?${query}&theme=night` })
  for (let i = 0; i < 100; i++) { await sleep(100); if (await ev('window.__calReady === true')) break }
}
const rect = sel => ev(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height } })()`)
const touch = (type, x, y) => call('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] })
const mouse = (type, x, y) => call('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 })
const WED = new Date(2026, 11, 16).getTime()

await call('Page.enable'); await call('Runtime.enable')

// Phone: default 3 days, swipe left = next 3 days, swipe right = back.
await open('cal=default', true)
check('phone starts in 3 days', await ev(`document.querySelector('#cvViews [aria-pressed="true"]').dataset.v`) === '3day', await ev(`document.querySelector('#cvViews [aria-pressed="true"]').dataset.v`))
const r0 = await ev(`document.getElementById('cvRange').textContent`)
let g = await rect('#cvBody .cv-scroll')
const sy = g.y + 200
await touch('touchStart', 300, sy); for (let x = 300; x >= 120; x -= 30) { await touch('touchMove', x, sy + 3); await sleep(16) } await touch('touchEnd', 120, sy)
await sleep(600)
const r1 = await ev(`document.getElementById('cvRange').textContent`)
check('swipe left moves forward 3 days', /18/.test(r1) && /20/.test(r1), [r0, r1])
await touch('touchStart', 100, sy); for (let x = 100; x <= 300; x += 30) { await touch('touchMove', x, sy + 2); await sleep(16) } await touch('touchEnd', 300, sy)
await sleep(600)
check('swipe right moves back', await ev(`document.getElementById('cvRange').textContent`) === r0, await ev(`document.getElementById('cvRange').textContent`))
// A short swipe snaps back.
await touch('touchStart', 200, sy); await touch('touchMove', 185, sy); await touch('touchMove', 170, sy); await sleep(300); await touch('touchEnd', 170, sy)
await sleep(500)
check('short swipe snaps back', await ev(`document.getElementById('cvRange').textContent`) === r0, await ev(`document.getElementById('cvRange').textContent`))
// A vertical swipe scrolls, it does not change the days.
const st0 = await ev(`document.querySelector('#cvBody .cv-scroll').scrollTop`)
await touch('touchStart', 200, sy + 200); for (let y = sy + 200; y >= sy - 100; y -= 30) { await touch('touchMove', 202, y); await sleep(16) } await touch('touchEnd', 202, sy - 100)
await sleep(500)
const st1 = await ev(`document.querySelector('#cvBody .cv-scroll').scrollTop`)
check('vertical swipe scrolls, days stay', st1 > st0 && await ev(`document.getElementById('cvRange').textContent`) === r0, [st0, st1])
check('no form after swipes', await ev(`document.getElementById('event').hidden`) === true, 'form opened')

// Phone: long press then drag on Wed 2 pm -> 4 pm opens the form with that range.
await open('cal=default', true)
await ev(`document.querySelector('#cvBody .cv-scroll').scrollTop = 11 * 52`)
await sleep(100)
let c = await rect(`#cvBody .cv-col[data-day="${WED}"]`)
const H = 52, x = c.x + c.w / 2
await touch('touchStart', x, c.y + 14.1 * H)
await sleep(600)
check('long press shows the selection', await ev(`!!document.querySelector('.cv-sel')`), false)
for (let h = 14.1; h <= 15.9; h += 0.3) { await touch('touchMove', x, c.y + h * H); await sleep(16) }
await touch('touchMove', x, c.y + 15.9 * H)
await sleep(100)
const label = await ev(`document.querySelector('.cv-sel span')?.textContent`)
await touch('touchEnd', x, c.y + 15.9 * H)
await sleep(400)
check('long press drag opens the form 2:00-4:00', await ev(`!document.getElementById('event').hidden && document.getElementById('evTime').value === '14:00' && document.getElementById('evLen').value === '120'`),
  [label, await ev(`[document.getElementById('evTime').value, document.getElementById('evLen').value, document.getElementById('evDate').value]`)])
check('selection label 2:00 – 4:00 PM', /2:00\s*–\s*4:00\s*PM/.test(label || ''), label)

// Desktop: week by default; mouse drag Wed 1:05 pm -> 2:50 pm gives 1:00-3:00.
await open('cal=default', false)
check('desktop starts in week', await ev(`document.querySelector('#cvViews [aria-pressed="true"]').dataset.v`) === 'week', null)
await ev(`document.querySelector('#cvBody .cv-scroll').scrollTop = 10 * 48`)
await sleep(100)
c = await rect(`#cvBody .cv-col[data-day="${WED}"]`)
const mx = c.x + c.w / 2, MH = 48
await mouse('mouseMoved', mx, c.y + 13.08 * MH)
await mouse('mousePressed', mx, c.y + 13.08 * MH)
for (let h = 13.2; h <= 14.85; h += 0.25) await mouse('mouseMoved', mx, c.y + h * MH)
await mouse('mouseReleased', mx, c.y + 14.85 * MH)
await sleep(300)
check('mouse drag opens 1:00 pm for 2 h', await ev(`document.getElementById('evTime').value === '13:00' && document.getElementById('evLen').value === '120' && document.getElementById('evDate').value === '2026-12-16'`),
  await ev(`[document.getElementById('evTime').value, document.getElementById('evLen').value, document.getElementById('evDate').value]`))
await ev(`document.getElementById('evCancel').click()`)
// Plain click: one hour from the half hour.
await mouse('mouseMoved', mx, c.y + 16.4 * MH); await mouse('mousePressed', mx, c.y + 16.4 * MH); await mouse('mouseReleased', mx, c.y + 16.4 * MH)
await sleep(300)
check('plain click opens 4:00 pm for 1 h', await ev(`document.getElementById('evTime').value === '16:00' && document.getElementById('evLen').value === '60'`),
  await ev(`[document.getElementById('evTime').value, document.getElementById('evLen').value]`))
await ev(`document.getElementById('evCancel').click()`)

// Edit: change the title of an event with guests; there is no default; quiet maps to none.
await open('cal=default&act=edit', false)
check('edit form open', await ev(`document.getElementById('evTitle').textContent === 'Edit event' && !document.getElementById('evChoice').hidden && document.getElementById('evSend').hidden`), null)
await ev(`(() => { const i = document.getElementById('evSummary'); i.value = 'Design review v2'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`)
// Cmd-Enter must not pick for the user.
await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', modifiers: 4, windowsVirtualKeyCode: 13 })
await sleep(200)
check('cmd-enter does not save without a choice', await ev(`window.__calls.length === 0 && /Pick one/.test(document.getElementById('evErr').textContent)`), await ev(`[window.__calls, document.getElementById('evErr').textContent]`))
await ev(`document.querySelector('[data-choice="quiet"]').click()`)
await sleep(300)
const call1 = await ev(`window.__calls[0]`)
check('save without notifying sends only the title with sendUpdates none', call1?.cmd === 'update_event' && call1.args.req.sendUpdates === 'none' && call1.args.req.summary === 'Design review v2'
  && !('guests' in call1.args.req) && !('time' in call1.args.req) && !('description' in call1.args.req), call1)
await open('cal=default&act=edit', false)
await ev(`(() => { const i = document.getElementById('evTime'); i.value = '11:00'; i.dispatchEvent(new Event('change', { bubbles: true })); })()`)
await ev(`document.querySelector('[data-choice="notify"]').click()`)
await sleep(300)
const call2 = await ev(`window.__calls[0]`)
check('save and notify sends the new time with sendUpdates all', call2?.args.req.sendUpdates === 'all' && call2.args.req.time?.minutes === 60 && !('summary' in call2.args.req), call2)

// A second Cmd-Enter while the save runs does not send a second update (no guests: Cmd-Enter saves).
await open('cal=default', false)
await ev(`document.querySelector('#cvBody [data-k][title^="Lunch with Dee"]').click()`)
await sleep(150)
await ev(`document.querySelector('#cvPop [data-edit]').click()`)
await sleep(200)
await ev(`(() => { const i = document.getElementById('evSummary'); i.value = 'Lunch with Dee and Eli'; i.dispatchEvent(new Event('input', { bubbles: true })); i.focus(); })()`)
for (let i = 0; i < 3; i++) await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', modifiers: 4, windowsVirtualKeyCode: 13 })
await sleep(500)
check('triple Cmd-Enter sends one update', await ev(`window.__calls.filter(c => c.cmd === 'update_event').length`) === 1, await ev(`window.__calls`))
// A guest who may modify: the organizer stays on the list, so the user must still pick.
await open('cal=default', false)
await ev(`document.querySelector('#cvBody [data-k][title^="Review contracts"]').click()`)
await sleep(150)
await ev(`document.querySelector('#cvPop [data-edit]').click()`)
await sleep(200)
check('organizer is not in the editable guest field, and the choice is still asked', await ev(`document.getElementById('evGuests').value === '' && !document.getElementById('evChoice').hidden && /organizer \\(lead@example.org\\) stays/.test(document.getElementById('evEditNote').textContent)`),
  await ev(`[document.getElementById('evGuests').value, document.getElementById('evChoice').hidden, document.getElementById('evEditNote').textContent]`))
// An event without its guest list (count only) cannot be edited or deleted by guessing.
await ev(`document.getElementById('evCancel').click()`)
const refused = await ev(`(async () => { const m = await import('/calendar.js'); const t = document.getElementById('toast'); await m.openEdit({ account: 'me@example.com', id: 'zz', summary: 'X', organizerSelf: true, canEdit: true, attendees: 3, start: Date.now(), end: Date.now() + 36e5 }); return document.getElementById('event').hidden; })()`)
check('edit without a loaded guest list is refused', refused === true, refused)

// Delete: confirm inside the app, explicit choice.
await open('cal=default&act=delete', false)
check('delete asks inside the popover', await ev(`!document.querySelector('#cvPop .cv-confirm').hidden && document.querySelectorAll('#cvPop [data-delc]').length === 2`), null)
await ev(`document.querySelector('#cvPop [data-delc="notify"]').click()`)
await sleep(300)
const call3 = await ev(`window.__calls[0]`)
check('delete and notify maps to all', call3?.cmd === 'delete_event' && call3.args.sendUpdates === 'all' && call3.args.id, call3)
// Events I do not organize: no Edit, no Delete.
await open('cal=default', false)
await ev(`document.querySelector('#cvBody [data-k][title^="Workshop"]').click()`)
await sleep(200)
check('guest event is read-only', await ev(`!document.querySelector('#cvPop [data-edit]') && !document.querySelector('#cvPop [data-del]') && /Only the organizer/.test(document.getElementById('cvPop').textContent)`), null)

ws.close(); await chrome.close(); server.kill()
console.log(fails ? `${fails} failed` : 'all passed')
process.exit(fails ? 1 : 0)
