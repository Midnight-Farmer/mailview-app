// node web/proof/buttons.mjs [--size desktop,phone,drawer] [--only scene,…] [--random] [--seed N] [--steps N] [--full] [--jobs N] [--out dir]
// Presses every control that controls.mjs finds in the code, with real mouse, key and touch
// events. A control counts only when its own code ran in the press (V8 block coverage, counted from
// zero for each press) or, for a control without code of its own, when its own effect showed.
// The default is the fast part: every control once, at desktop and phone size, and between them
// (`drawer`) those of the sidebar, which is a drawer there. --full adds the write
// checks (two fast presses, failed answers) and the seeded random walks.
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { serve } from '../demo/serve.mjs'
import { connect, until } from './cdp.mjs'
import { launchChrome } from './chrome.mjs'
import { listControls, markdown } from './controls.mjs'
import { allowed, hidden, inDrawer, sized } from './buttons-allow.mjs'
import { scenes } from './buttons-scenes.mjs'
import { writes } from './buttons-writes.mjs'
import { randomWalk } from './buttons-random.mjs'

const { values: args } = parseArgs({ options: {
  size: { type: 'string', default: 'desktop,phone,drawer' }, ui: { type: 'string' }, only: { type: 'string' }, out: { type: 'string' },
  full: { type: 'boolean', default: false }, writes: { type: 'boolean', default: false }, random: { type: 'boolean', default: false },
  seed: { type: 'string' }, jobs: { type: 'string', default: '1' }, 'keep-going': { type: 'boolean', default: false }, steps: { type: 'string', default: '500' }, query: { type: 'string' },
} })
const only = args.only?.split(',')
const slow = Math.max(1, (Number(process.env.MAILVIEW_PROOF_WAIT_MS) || 0) / 5000)
process.env.MAILVIEW_PROOF_TIMEOUT_MIN ??= args.full ? '60' : '20'
const root = path.resolve(import.meta.dirname, '../..')
const list = listControls()
const sizes = { desktop: [1440, 900], phone: [390, 844], drawer: [900, 800] }

// Build the React island without minification and with a source map, so that coverage
// can be read per line of web/src. The rest of ui/ runs exactly as it ships.
const tmp = await mkdtemp(path.join(tmpdir(), 'mailview-buttons-'))
await cp(path.resolve(root, args.ui || 'ui'), path.join(tmp, 'ui'), { recursive: true })
const { build } = await import('../node_modules/vite/dist/node/index.js')
const built = await build({ root: path.join(root, 'web'), configFile: path.join(root, 'web/vite.config.ts'), logLevel: 'error',
  build: { minify: false, sourcemap: true, write: true, outDir: path.join(tmp, 'ui/react') } })
const bundle = [built].flat()[0].output.find(o => o.type === 'chunk')
locateProbes(list, bundle)

// Where each entry's own code starts in the script that the browser runs.
function locateProbes(list, { code, map }) {
  const digits = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  const starts = [0]
  for (let i = code.indexOf('\n'); i >= 0; i = code.indexOf('\n', i + 1)) starts.push(i + 1)
  const bySource = map.sources.map(() => [])
  let source = 0, line = 0, column = 0
  map.mappings.split(';').forEach((segments, row) => {
    let out = 0
    for (const segment of segments ? segments.split(',') : []) {
      const nums = []
      for (let i = 0, value = 0, shift = 0; i < segment.length; i++) {
        const d = digits.indexOf(segment[i])
        value += (d & 31) << shift
        if (d & 32) shift += 5
        else { nums.push(value & 1 ? -(value >> 1) : value >> 1); value = shift = 0 }
      }
      out += nums[0]
      if (nums.length < 4) continue
      source += nums[1]; line += nums[2]; column += nums[3]
      bySource[source].push([line, column, starts[row] + out])
    }
  })
  const texts = {}
  for (const e of list) {
    if (!e.probe) continue
    if (!e.probe.file.startsWith('web/')) { e.at = { url: e.probe.file.replace(/^ui/, ''), offset: e.probe.start }; continue }
    const i = map.sources.findIndex(s => s.endsWith(e.probe.file.replace(/^web/, '')))
    const text = texts[e.probe.file] ??= map.sourcesContent[i]
    const pos = offset => { const before = text.slice(0, offset); return [before.split('\n').length - 1, offset - before.lastIndexOf('\n') - 1] }
    const [from, to] = [pos(e.probe.start), pos(e.probe.end)]
    const after = (a, b) => a[0] > b[0] || (a[0] === b[0] && a[1] >= b[1])
    const hit = bySource[i].filter(m => after(m, from) && after(to, m)).sort((a, b) => a[0] - b[0] || a[1] - b[1])[0]
    if (!hit) throw Error(`No place in the bundle for ${e.id}`)
    e.at = { url: '/react/mailview-ui.js', offset: hit[2] }
  }
}

// What each kind of input can cause. Nothing else counts, also when its code ran.
const pointer = ['click', 'dblclick', 'auxclick', 'contextmenu', 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'pointermove', 'pointerover', 'pointercancel',
  'focus', 'blur', 'focusin', 'focusout', 'submit', 'change', 'input', 'wheel']
const kinds = {
  mouse: new Set(pointer), touch: new Set([...pointer, 'touchstart', 'touchmove', 'touchend', 'touchcancel']),
  key: new Set(['keydown', 'click', 'input', 'beforeinput', 'submit', 'change', 'focus', 'blur', 'focusin', 'focusout', 'cancel', 'paste']),
  text: new Set(['input', 'beforeinput', 'change', 'compositionstart']), drag: new Set(['dragenter', 'dragover', 'dragleave', 'drop']),
  back: new Set(['popstate', 'cancel']), file: new Set(['change', 'input']), app: new Set(),
}

// In the page, before its own code: report each trusted event and the listed elements on its
// path, note what a press changed, and let a check delay or fail one command of the core.
function watchPage(slow, list, effects, unseen) {
  const home = window.top
  if (window === home) {
    const seen = window.__seen = { changes: 0, calls: [], what: '' }
    const observe = node => new MutationObserver(records => { seen.changes += records.length }).observe(node, { subtree: true, childList: true, attributes: true, characterData: true })
    observe(document)
    const attach = Element.prototype.attachShadow
    Element.prototype.attachShadow = function (init) { const shadow = attach.call(this, init); observe(shadow); return shadow }
    for (const type of ['focus', 'scroll', 'input', 'selectionchange']) document.addEventListener(type, () => { seen.changes++ }, true)
    // The Mac app opens a link outside; here a second tab would only put this page to sleep.
    window.addEventListener('click', e => { const a = e.composedPath().find(n => n.localName === 'a' && n.target === '_blank'); if (a && !e.defaultPrevented) { e.preventDefault(); seen.calls.push({ cmd: 'window.open', args: [a.href] }) } })
    window.open = (...a) => { seen.calls.push({ cmd: 'window.open', args: a }); return null }
    // On a slow machine a message, an autosave and a closing step wait longer too, but less than the walk.
    const later = window.setTimeout
    if (slow > 2) window.setTimeout = (fn, ms = 0, ...args) => later(fn, ms >= 600 ? ms * slow / 2 : ms, ...args)
    let next
    try { next = sessionStorage.getItem('walk'); sessionStorage.removeItem('walk') } catch { /* No storage on a blank page. */ }
    const plan = window.__plan = { delay: {}, fail: {}, lost: {}, answer: {}, ...JSON.parse(next || '{}') }, heard = {}
    const each = (selector, fn) => { const parts = selector.split(' >>> '), root = parts[1] ? document.querySelector(parts[0])?.shadowRoot : document; return root ? fn(root, parts.at(-1)) : false }
    window.__now = () => effects.map(e => e.startsWith('!') ? !each(e.slice(1), (d, s) => d.querySelector(s)?.checkVisibility()) : !!each(e, (d, s) => d.querySelector(s)))
    // Controls that the list excuses as "not shown at this size", but that are shown.
    window.__shown = () => unseen.filter(([, selector]) => [document, document.querySelector('#mv-react')?.shadowRoot, document.querySelector('#composer')?.shadowRoot].some(d => d && [...d.querySelectorAll(selector)].some(el => el.getClientRects().length && el.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && !el.closest('[inert]')))).map(([i]) => i)
    window.__emit = (name, payload) => { for (const fn of heard[name] || []) fn({ payload }) }
    Object.defineProperty(window, '__TAURI__', { configurable: true, set(bridge) {
      Object.defineProperty(window, '__TAURI__', { configurable: true, writable: true, value: bridge })
      const { invoke } = bridge.core, { listen } = bridge.event
      bridge.event.listen = (name, fn) => { (heard[name] ||= []).push(fn); return listen(name, fn) }
      bridge.core.invoke = async (cmd, a) => {
        const call = { cmd, args: a === undefined ? {} : JSON.parse(JSON.stringify(a)) }
        seen.calls.push(call)
        if (plan.delay[cmd]) await new Promise(r => later(r, plan.delay[cmd]))
        if (plan.fail[cmd]?.length) { call.failed = true; throw plan.fail[cmd].shift() }
        if (plan.answer[cmd]?.length) return plan.answer[cmd].shift()
        const answer = await invoke(cmd, a)
        if (plan.lost[cmd]) { plan.lost[cmd]--; call.lost = true; throw 'Cannot reach the host.' } // Done, but the answer got lost.
        return answer
      }
    } })
  }
  const types = new Set(list.flatMap(e => e.events))
  for (const type of types) {
    const wanted = list.filter(e => e.events.includes(type))
    window.addEventListener(type, e => {
      if (!e.isTrusted) return
      const path = e.composedPath().filter(n => n.nodeType === 1)
      // A key in a list with a search field belongs to the chosen row.
      const button = type === 'keydown' && path[0]?.getRootNode().querySelector('[role=option][aria-selected=true]') || path.find(n => n.matches('button, a, li, [role=option], [role^=menuitem]'))
      const words = button ? button.textContent + (button.getAttribute('aria-label') || '') : ''
      const says = w => !w.texts || button && w.texts.some(text => words.includes(text)) && (!w.within || w.within.some(text => button.parentElement.textContent.includes(text)))
      const hits = wanted.filter(w => (w.selector || w.texts) && (!w.selector || path.some(n => n.matches(w.selector) || w.form && n.form?.matches(w.selector))) && says(w)).map(w => w.i)
      // Handlers that name this very element: a branch by its selector, else a listener on it or its form.
      const own = wanted.filter(w => w.own.some(s => w.branch ? path.some(n => n.matches(s)) : (button || path[0])?.matches(s) || type === 'submit' && path[0].matches(s))).map(w => w.i)
      window.__press(JSON.stringify({ type, key: e.key, hits, own }))
    }, true)
  }
}

// Find an element, scroll it into view and return a point on it that a finger or
// mouse would really hit. Reasons are strings, so a failed step says what is wrong.
function spot(selector, text, action) {
  const parts = selector.split(' >>> ')
  let doc = document
  while (parts.length > 1) { const host = doc.querySelector(parts.shift()); doc = host?.shadowRoot || host?.contentDocument; if (!doc) return 'not there' }
  const all = [...doc.querySelectorAll(parts[0])].filter(el => (el.textContent + (el.getAttribute('aria-label') || '')).includes(text))
  const el = all.find(el => el.getClientRects().length && el.checkVisibility({ visibilityProperty: true, opacityProperty: el.localName !== 'select' }))
  if (!el) return all.length ? 'hidden' : 'not there'
  if (action === 'wait') return { ok: true }
  if (el.matches(':disabled')) return 'off'
  if (action !== 'still') el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' })
  for (let n = el; n; n = n.parentElement || n.getRootNode().host) {
    if (n.inert) return 'inert'
    if (n.getAnimations().some(a => a.playState === 'running' && a.effect.getKeyframes().some(k => k.transform))) return 'moving'
  }
  let r = el.getBoundingClientRect()
  let dx = 0, dy = 0
  for (let f = doc.defaultView?.frameElement; f; f = f.ownerDocument.defaultView.frameElement) { const b = f.getBoundingClientRect(); dx += b.x; dy += b.y }
  // A wrapped link has a hole in the middle of its box.
  if (el.getClientRects().length > 1) r = el.getClientRects()[0]
  // A person presses a free part when a toast or a badge covers the middle.
  let x, y, over
  for (const [fx, fy] of [[.5, .5], [.25, .5], [.75, .5], [.5, .2], [.5, .8]]) {
    x = r.x + r.width * fx; y = r.y + r.height * fy; over = doc.elementFromPoint(x, y)
    if (over && (el.contains(over) || over.contains(el) && over.localName === 'label')) break
    over = null
  }
  if (!over) {
    over = doc.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
    return `covered by ${over ? over.localName + (over.id ? '#' + over.id : '.' + over.className) : 'nothing'}`
  }
  return { x: x + dx, y: y + dy, width: r.width, height: r.height, left: r.x + dx, top: r.y + dy }
}

const keyCodes = { Tab: 9, Enter: 13, Escape: 27, Backspace: 8, ' ': 32, Home: 36, End: 35, PageUp: 33, PageDown: 34, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Delete: 46 }

const BRANCH = /\b(if|for|while|case|try)\b|\?|&&|\|\|/, sources = new Map()
async function openSize(size, url) {
  const phone = size === 'phone', [width, height] = sizes[size]
  const chrome = await launchChrome({ debugPort: 0, // Code that Chrome compiled for an earlier page has no branch counts.
    args: [`--window-size=${width},${height}`, '--js-flags=--no-compilation-cache --no-flush-bytecode'] })
  const page = await connect(chrome)
  const { call, evaluate } = page
  const problems = [], faults = [], steps = { count: 0, silent: [] }, pressed = new Map(), shown = new Map()
  page.collect(problems)
  let events = [], chooser, left = false
  page.listen(m => {
    if (m.method === 'Fetch.requestPaused') call('Fetch.fulfillRequest', { requestId: m.params.requestId, responseCode: 200, responseHeaders: [{ name: 'content-type', value: 'application/json' }], body: btoa('{"ok":true,"key":"made-up"}') })
    if (m.method === 'Page.frameNavigated' && !m.params.frame.parentId) left = true
    if (m.method === 'Page.fileChooserOpened') chooser = m.params.backendNodeId
    if (m.method === 'Runtime.bindingCalled' && m.params.name === '__press') events.push(JSON.parse(m.params.payload))
  })
  await call('Runtime.addBinding', { name: '__press' })
  await call('Browser.setDownloadBehavior', { behavior: 'deny' })
  const watched = list.flatMap((e, i) => {
    const named = e.selectors?.length ? e.selectors : e.guards || [], own = !e.at ? [] : named.length ? named : e.selector ? [e.selector.split(' >>> ').at(-1)] : []
    return e.selector || e.texts || own.length ? [{ i, events: e.events, selector: e.selector?.split(' >>> ').at(-1), texts: e.texts, within: e.within, form: e.events.includes('submit'), own, branch: named.length > 0 }] : []
  })
  const effects = list.map((e, i) => ({ e, i })).filter(({ e }) => e.effect), unseen = list.flatMap((e, i) => e.selector && hidden(e, size) ? [[i, e.selector.split(' >>> ').at(-1)]] : [])
  const types = [...new Set(list.flatMap(e => e.events))].filter(t => t !== 'native')
  await call('Page.addScriptToEvaluateOnNewDocument', { source: `(${watchPage})(${slow}, ${JSON.stringify([...watched, { i: -1, events: types, texts: ['\u0002'], own: [] }])}, ${JSON.stringify(effects.map(({ e }) => e.effect))}, ${JSON.stringify(unseen)})` })
  await call('Profiler.enable')
  await call('Profiler.startPreciseCoverage', { callCount: true, detailed: true })
  const metrics = (w = width, h = height, scale = phone ? 2 : 1) => call('Emulation.setDeviceMetricsOverride', { width: w, height: h, mobile: phone, deviceScaleFactor: scale })
  await metrics()
  // The fast part waits for no movement; the random walk keeps it.
  if (!args.full && !args.random) await call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
  await call('Emulation.setTouchEmulationEnabled', { enabled: phone, maxTouchPoints: 1 })

  const settle = () => evaluate(() => new Promise(done => {
    const end = () => { const s = window.__seen, changes = s?.changes || 0; if (s) s.changes = 0; done(changes) }
    requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(end, 10)))
  })).catch(error => { if (/context|navigat/i.test(error.message)) return 1; throw error })

  const at = list.map((e, i) => ({ e, i })).filter(({ e }) => e.at)
  function record(coverage, kind, scene, came) {
    const scripts = new Map()
    for (const s of coverage) {
      const url = s.url.startsWith('http') ? new URL(s.url).pathname : ''
      if (!url) continue
      // A function with branches but without branch counts says nothing about them.
      scripts.set(url, [...(scripts.get(url) || []), s.functions.flatMap(f => f.isBlockCoverage || !BRANCH.test(sources.get(url)?.slice(f.ranges[0].startOffset, f.ranges[0].endOffset)) ? f.ranges : f.ranges.map(r => ({ ...r, count: 0 })))])
    }
    const ran = ({ url, offset }) => (scripts.get(url) || []).some(ranges => {
      let best
      for (const r of ranges) if (r.startOffset <= offset && offset < r.endOffset && (!best || r.endOffset - r.startOffset <= best.endOffset - best.startOffset)) best = r
      return best?.count > 0
    })
    const allow = kinds[kind], hits = new Map()
    for (const ev of events) for (const i of ev.hits) hits.set(i, [...(hits.get(i) || []), ev])
    const mark = i => { if (!pressed.has(i)) pressed.set(i, scene) }
    for (const { e, i } of at) {
      if (pressed.has(i) || !e.events.some(t => allow.has(t))) continue
      if (e.key && !events.some(ev => ev.type === 'keydown' && ev.key.toLowerCase() === e.key.toLowerCase() && (e.key.length > 1 || ev.key === e.key || !list.some(o => o !== e && o.at?.url === e.at.url && o.at.offset === e.at.offset && o.key === ev.key)))) continue
      if ((e.selector || e.texts) && e.events[0] !== 'popstate' && !hits.has(i)) continue
      // A press that opens another page takes the counts of the old page with it.
      if (ran(e.at) || left && hits.has(i)) mark(i)
    }
    // Rows of a table and plain markup have no code of their own. The press must hit the element, and
    // then its effect must show, or a handler that names this element must have run.
    // The form of a Send button does its work: the click and the submit are one press.
    const worked = events.filter(ev => ev.own.some(o => ran(list[o].at)))
    const owned = new Set((worked.some(ev => ev.type === 'submit') ? events.filter(ev => ['click', 'submit'].includes(ev.type)) : worked).flatMap(ev => ev.hits))
    list.forEach((e, i) => {
      if (e.at || pressed.has(i)) return
      const hit = e.after ? t.lastKey === e.after && events.some(ev => ev.type === 'keydown' && ev.key === e.key) : hits.has(i)
      // The browser itself serves a field, a link and a fold.
      if (hit && (e.effect ? came.has(i) : owned.has(i) || /^(input|textarea|select|a|summary)$/.test(e.tag))) mark(i)
    })
  }

  let scene = ''
  const t = { phone, size, page, call, evaluate, problems, faults, pressed, shown, steps, metrics, lastKey: '', trail: [] }
  const said = async () => evaluate(() => ({ url: location.pathname + location.search, focus: document.activeElement?.outerHTML.slice(0, 120), toast: document.querySelector('#toast:not([hidden])')?.innerText, error: document.querySelector('#evErr')?.innerText, menu: document.querySelector('.menu-layer')?.innerText,
    dialog: [...document.querySelectorAll('[role=dialog], [role=alertdialog], [role=menu], dialog[open]')].filter(e => e.checkVisibility()).map(e => (e.getAttribute('aria-label') || e.innerText || '').slice(0, 60)) })).catch(String)
  t.fault = async (what, detail = '') => {
    const f = { scene, size, what, detail, trail: t.trail.slice(-6), page: await said() }
    faults.push(f)
    console.log(`FAULT ${size} ${scene}: ${what}${detail ? ` — ${detail}` : ''}\n  after ${f.trail.join(' › ')}\n  ${JSON.stringify(f.page)}`)
    if (args.out) await t.shot(`fault-${size}-${scene.replace(/\W+/g, '-')}-${faults.length}`)
  }
  // --keep-going shows more than one wrong step of a scene, but not all that follow from it.
  let missed = 0
  t.missed = async why => { await t.fault('step not possible', why); if (++missed >= 2) throw Error('stopped') }
  t.shot = async name => {
    const { data } = await call('Page.captureScreenshot', { format: 'png' })
    await writeFile(path.join(args.out, name + '.png'), Buffer.from(data, 'base64'))
  }
  // One input from a person: only the code that runs because of it is counted.
  t.press = async (kind, what, input, { quiet = false, until: end } = {}) => {
    events = []; left = false
    const look = () => evaluate(() => { if (window.__seen) window.__seen.changes = 0; return window.__now?.() }).catch(() => null)
    // Reading the counts also clears them: what ran before is not part of this press.
    const [before] = await Promise.all([look(), call('Profiler.takePreciseCoverage')])
    await input()
    if (end) await t.wait(...[end].flat())
    const changes = await settle()
    const { result } = await call('Profiler.takePreciseCoverage')
    const { now, seen } = await evaluate(() => ({ now: window.__now?.(), seen: window.__shown?.() })).catch(() => ({}))
    for (const i of seen || []) if (!shown.has(i)) shown.set(i, `${scene}: ${what}`)
    record(result, kind, scene, new Set(effects.flatMap(({ i }, n) => now?.[n] && !before?.[n] ? [i] : [])))
    t.trail.push(what); if (t.trail.length > 40) t.trail.shift()
    steps.count++
    if (!changes && !quiet) steps.silent.push(`${scene}: ${what}`)
    return changes
  }
  // One step of the random walk: input and settle, no record of the controls.
  t.do = async (what, input) => { t.trail.push(what); if (t.trail.length > 40) t.trail.shift(); steps.count++; await input(); return settle() }
  t.spot = (selector, text = '', action = 'hit') => evaluate(spot, selector, text, action)
  t.find = async (selector, text = '', action = 'hit', ms = 4000) => {
    let last = 'no answer'
    return until(async () => {
      let r
      try { r = await t.spot(selector, text, action) } catch (e) { if (/context|navigat/i.test(e.message)) return false; throw e }
      if (typeof r === 'string') last = r
      return typeof r !== 'string' && r
    }, '', ms * slow).catch(() => { throw Error(`${selector} ${text}: ${last}`.replace(' :', ':')) })
  }
  t.wait = (selector, text = '', ms) => t.find(selector, text, 'wait', ms).catch(e => { if (!args['keep-going']) throw e; return t.missed(e.message) })
  t.has = async (selector, text = '') => typeof await t.spot(selector, text, 'wait') !== 'string'
  t.gone = selector => until(async () => !await t.has(selector), `close ${selector}`).catch(e => { if (!args['keep-going']) throw e; return t.missed(e.message) })
  const mouse = (type, p, extra = {}) => call('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button: 'none', ...extra })
  const touch = (type, p) => call('Input.dispatchTouchEvent', { type, touchPoints: p ? [{ x: p.x, y: p.y }] : [] })
  t.hit = async (p, { modifiers = 0, button = 'left', count = 1, hold = 0 } = {}) => {
    if (phone) { await touch('touchStart', p); if (hold) await pause(hold); await touch('touchEnd'); return }
    await mouse('mouseMoved', p)
    for (let n = 1; n <= count; n++) for (const type of ['mousePressed', 'mouseReleased']) { if (hold && type === 'mouseReleased') await pause(hold); await mouse(type, p, { button, buttons: type !== 'mousePressed' ? 0 : button === 'right' ? 2 : 1, clickCount: n, modifiers }) }
  }
  t.tap = async (selector, text = '', opts = {}) => {
    let p = opts.at
    try { p ??= await t.find(selector, text) } catch (e) { if (!args['keep-going']) throw e; return t.missed(e.message) }
    // The event form grows when its checks answer.
    if (/^#ev/.test(selector)) for (let was; was?.y !== p.y;) { was = p; await pause(120); p = await t.find(selector, text) }
    const point = opts.corner ? { x: p.left + 3, y: p.top + 3 } : p
    await t.press(phone ? 'touch' : 'mouse', `${opts.name || 'press'} ${selector}${text ? ` “${text}”` : ''}`, () => t.hit(point, opts), opts)
  }
  t.hover = async (selector, text = '') => {
    const p = await t.find(selector, text)
    await t.press('mouse', `point at ${selector}`, () => mouse('mouseMoved', p), { quiet: true })
  }
  // 'Ctrl+Shift+p', 'ArrowDown', '#'
  t.sendKey = async combo => {
    const parts = Array.isArray(combo) ? [...combo] : combo.length > 1 ? combo.split('+') : [combo], key = parts.pop()
    const modifiers = parts.reduce((m, p) => m | { Alt: 1, Ctrl: 2, Meta: 4, Shift: 8 }[p], 0)
    const shifted = key.length === 1 && key !== key.toLowerCase() ? 8 : 0
    const code = key.length === 1 && /[a-z]/i.test(key) ? `Key${key.toUpperCase()}` : /^\d$/.test(key) ? `Digit${key}` : key
    const printable = !(modifiers & 7) && (key.length === 1 || key === 'Enter')
    const common = { key, modifiers: modifiers | shifted, code, windowsVirtualKeyCode: keyCodes[key] || key.toUpperCase().charCodeAt(0) }
    await call('Input.dispatchKeyEvent', { type: printable ? 'keyDown' : 'rawKeyDown', ...common, ...(printable ? { text: key === 'Enter' ? '\r' : key } : {}) })
    await call('Input.dispatchKeyEvent', { type: 'keyUp', ...common })
  }
  t.key = async (combo, opts) => { await t.press('key', `key ${combo}`, async () => {
    await t.sendKey(combo)
    // A mail frame may not run scripts, so the page cannot report its keys. The code that ran still decides.
    if (!events.some(e => e.type === 'keydown') && await evaluate(() => document.activeElement?.localName === 'iframe')) events.push({ type: 'keydown', key: combo.split('+').at(-1), hits: [], own: [] })
  }, opts); t.lastKey = combo }
  t.keys = async (...all) => { for (const k of all) await t.key(k) }
  t.type = async (selector, text, { clear = false } = {}) => {
    if (selector) { await t.tap(selector, '', { quiet: true }); if (clear) await t.press('key', 'select all', async () => { await call('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'a', modifiers: 2, windowsVirtualKeyCode: 65, commands: ['selectAll'] }) }, { quiet: true }) }
    await t.press('text', `type “${text}”`, () => call('Input.insertText', { text }))
  }
  // A native list opens outside the page. Choose with the keyboard, as a person can.
  t.choose = async (selector, label) => {
    await t.find(selector)
    await evaluate((selector) => { const parts = selector.split(' >>> '); let d = document; if (parts.length > 1) d = d.querySelector(parts.shift()).shadowRoot; d.querySelector(parts[0]).focus() }, selector)
    await t.press('key', `choose “${label}” in ${selector}`, async () => { for (const c of label) await t.sendKey(c); if (!phone) await t.sendKey('Enter') })
  }
  // A finger that changes its mind on the way.
  t.stroke = async (selector, moves) => {
    const p = await t.find(selector)
    await t.press('touch', `stroke over ${selector}`, async () => { await touch('touchStart', p); for (const [dx, dy] of moves) { await touch('touchMove', { x: p.x + dx, y: p.y + dy }); await pause(20) } await pause(120); await touch('touchEnd') })
  }
  // A long press: only this way Chrome also sends the menu event of a finger.
  t.hold = async from => {
    const p = typeof from === 'string' ? await t.find(from) : from
    await t.press('touch', `hold ${typeof from === 'string' ? from : 'a point'}`, () => call('Input.synthesizeTapGesture', { x: p.x, y: p.y, duration: 900, gestureSourceType: 'touch' }))
  }
  t.pickFile = async (selector, files) => {
    const { root: doc } = await call('DOM.getDocument')
    const { nodeId } = await call('DOM.querySelector', { nodeId: doc.nodeId, selector })
    await t.press('file', `choose files for ${selector}`, () => call('DOM.setFileInputFiles', { nodeId, files }))
  }
  t.drag = async (from, dx, dy, { end = 'touchEnd', steps: n = 8, hold = 0, quiet = false } = {}) => {
    const p = typeof from === 'string' ? await t.find(from) : from
    await t.press(phone ? 'touch' : 'mouse', `drag ${typeof from === 'string' ? from : 'from a point'} by ${dx},${dy}`, async () => {
      if (phone) await touch('touchStart', p); else { await mouse('mouseMoved', p); await mouse('mousePressed', p, { button: 'left', buttons: 1, clickCount: 1 }) }
      if (hold) await pause(hold)
      for (let i = 1; i <= n; i++) {
        const q = { x: p.x + dx * i / n, y: p.y + dy * i / n }
        if (phone) await touch('touchMove', q); else await mouse('mouseMoved', q, { button: 'left', buttons: 1 })
        await pause(16)
      }
      // Chrome ignores the next tap while a flick is still running. Stop the finger first.
      if (phone) { await pause(70); await touch('touchMove', { x: p.x + dx, y: p.y + dy }) }
      if (phone) await touch(end); else await mouse('mouseReleased', { x: p.x + dx, y: p.y + dy }, { button: 'left', clickCount: 1 })
    }, { quiet })
    await pause(phone ? 350 : 30) // The sheet or the row finishes its own movement.
  }
  // The file dialog of the system: Chrome hands the question to the test.
  t.chooseFile = async (selector, files) => {
    await call('Page.setInterceptFileChooserDialog', { enabled: true })
    chooser = null
    await t.tap(selector)
    await until(() => chooser, `a file dialog from ${selector}`)
    // A person takes a while to choose. The page must still have the field then.
    await call('HeapProfiler.collectGarbage')
    await t.press('file', 'choose a file', () => call('DOM.setFileInputFiles', { backendNodeId: chooser, files }))
    await call('Page.setInterceptFileChooserDialog', { enabled: false })
  }
  t.back = async () => {
    await t.press('back', 'Back', async () => { await evaluate(() => { history.back() }); await pause(60) })
  }
  t.dropFile = async (selector, name = 'plan.txt') => {
    const p = await t.find(selector)
    const file = path.join(tmp, name)
    await writeFile(file, 'Made-up text')
    const data = { items: [], files: [file], dragOperationsMask: 1 }
    await t.press('drag', `drop a file on ${selector}`, async () => { for (const type of ['dragEnter', 'dragOver', 'drop']) await call('Input.dispatchDragEvent', { type, x: p.x, y: p.y, data }) })
  }
  t.dragOut = async selector => {
    const p = await t.find(selector), data = { items: [], files: [path.join(tmp, 'plan.txt')], dragOperationsMask: 1 }
    await t.press('drag', 'drag a file in and out', async () => { for (const [type, y] of [['dragEnter', p.y], ['dragOver', p.y], ['dragOver', 20], ['dragCancel', 20]]) await call('Input.dispatchDragEvent', { type, x: p.x, y, data }) })
  }
  t.core = (cmd, args) => evaluate((cmd, args) => window.__TAURI__.core.invoke(cmd, args), cmd, args)
  t.calls = (...cmds) => evaluate(cmds => window.__seen.calls.filter(c => cmds.includes(c.cmd)), cmds)
  t.forget = () => evaluate(() => { window.__seen.calls.length = 0 })
  // The next calls of a command: later, with these errors, or with these made-up answers.
  t.plan = (delay = {}, fail = {}, answer = {}) => evaluate((delay, fail, answer) => { Object.assign(window.__plan, { delay, fail, answer }) }, Object.fromEntries(Object.entries(delay).map(([cmd, ms]) => [cmd, ms * slow])), fail, answer)
  t.slow = slow
  // The command does its work, but its answer does not arrive.
  t.lose = cmd => evaluate(cmd => { window.__plan.lost[cmd] = 1 }, cmd)
  // The same for the next page: its first questions come before a script can plan.
  t.next = plan => evaluate(p => { sessionStorage.setItem('walk', JSON.stringify(p)) }, plan)
  t.emit = (name, payload) => evaluate((n, p) => { window.__emit(n, p) }, name, payload)
  t.check = async (ok, what, detail) => { if (!ok) await t.fault(what, typeof detail === 'string' ? detail : JSON.stringify(detail)) }
  t.open = async (query = {}, file = '', ready = '#list [data-i], #empty:not([hidden]), #welcomeAdd, #welcomeRefresh, #clientForm, #pairForm') => {
    const target = new URL(file, url)
    target.search = new URLSearchParams({ theme: 'night', remote: phone ? 1 : 0, ...query, at: ++t.serial })
    await call('Page.navigate', { url: target.href })
    await until(async () => { try { return await evaluate(href => location.href === href && document.readyState === 'complete', target.href) } catch { return false } }, `open ${target.search}`, 8000 * slow)
    await t.wait(ready, '', 8000)
    await settle()
    t.trail.length = 0
  }
  t.serial = 0
  t.reload = async () => { t.trail.push('reload'); await call('Page.reload'); await pause(150); await t.wait('#list [data-i], #empty:not([hidden]), #welcomeAdd', '', 8000); await settle() }
  t.settle = settle
  t.pause = pause
  // A step that cannot be done is a fault of the page or of the script: never skip it silently.
  t.run = async (name, body) => {
    scene = name; missed = 0
    const from = Date.now()
    const before = problems.length
    try { await body(t) } catch (error) { if (error.message !== 'stopped') await t.fault('step not possible', error.message.split('\n')[0]) }
    if (!name.startsWith('random')) for (const p of problems.slice(before).filter(p => !expected(p))) await t.fault(p.type, p.detail)
    if (args['keep-going']) console.log(`${size} ${name}: ${Date.now() - from} ms`)
  }
  t.close = async () => { page.close(); await chrome.close() }
  return t
}
const pause = ms => new Promise(r => setTimeout(r, ms))
// The newsletter asks for a picture that the mail's own policy must block.
// (or, with pictures allowed, that this made-up address does not have). Mail frames forbid scripts, so
// Chromium also notes every press in them; the app's own listeners still get it.
const expected = p => p.type === 'console-error' && (p.detail.includes('siltletter.test/guide.jpg') || p.detail.startsWith("Blocked script execution in 'about:srcdoc'"))

const { server, url } = await serve({ port: 0, ui: path.join(tmp, 'ui') })
// The demo server adds lines to some scripts. Move the places behind such an addition.
for (const place of new Set(list.map(e => e.at?.url))) {
  if (!place) continue
  const disk = await readFile(path.join(tmp, 'ui', place), 'utf8'), served = await fetch(new URL(place, url)).then(r => r.text())
  sources.set(place, served)
  let same = 0
  while (same < disk.length && disk[same] === served[same]) same++
  for (const e of list) if (e.at?.url === place && e.at.offset >= same) e.at.offset += served.length - disk.length
}
let failed = false
try {
  if (args.out) await mkdir(args.out, { recursive: true })
  const started = Date.now()
  const results = await Promise.all(args.size.split(',').map(async size => {
    const wanted = part => part.filter(s => (!only || only.some(o => s.name.startsWith(o))) && (s.size ? s.size === size : size !== 'drawer'))
    const queue = []
    if (args.full || !(args.random || args.writes)) for (const s of wanted(scenes)) queue.push(t => t.run(s.name, s.run))
    if (args.full || args.writes) for (const w of wanted(writes)) queue.push(w.check)
    if (args.full || args.random) for (const seed of args.seed ? args.seed.split(',').map(Number) : [1, 2, 3]) queue.push(t => randomWalk(t, seed, +args.steps, args.query))
    // Every scene starts on a fresh page, so more browsers can share the work.
    const [t, ...more] = await Promise.all(Array.from({ length: +args.jobs }, async () => {
      const t = await openSize(size, url)
      t.expected = expected
      try { for (let next; (next = queue.shift());) await next(t); return t } finally { await t.close() }
    }))
    for (const o of more) {
      for (const [i, scene] of o.pressed) if (!t.pressed.has(i)) t.pressed.set(i, scene)
      t.faults.push(...o.faults); t.steps.count += o.steps.count; t.steps.silent.push(...o.steps.silent)
      for (const [i, where] of o.shown) if (!t.shown.has(i)) t.shown.set(i, where)
    }
    return t
  }))
  const report = {}
  for (const t of results) {
    const rows = list.map((e, i) => ({ ...e, i, pressed: t.pressed.get(i), reason: t.pressed.has(i) ? '' : allowed(e, t.size) })).filter(e => t.size !== 'drawer' || inDrawer(e))
    const missing = rows.filter(r => !r.pressed && !r.reason), stale = rows.filter(r => r.pressed && allowed(r, t.size) && !/keyboard|mouse/.test(allowed(r, t.size)))
    const done = rows.filter(r => r.pressed).length
    // One id can stand for two elements in the code, one for each size. The zoom scene makes the window narrow.
    const seen = [...t.shown].filter(([i, where]) => !where.startsWith('zoom:') && !t.pressed.has(i) && !list.some((o, j) => j !== i && o.selector === list[i].selector && t.pressed.has(j)))
    report[t.size] = { controls: rows.length, pressed: done, allowed: rows.length - done - missing.length, presses: t.steps.count, silent: t.steps.silent, faults: t.faults }
    console.log(`${t.size}: ${rows.length} controls in the code, ${done} pressed, ${rows.length - done - missing.length} named with a reason, ${missing.length} missing; ${t.steps.count} presses, ${t.faults.length} faults`)
    if (!only && (args.full || !(args.random || args.writes))) {
      for (const r of missing) console.log(`  NOT PRESSED ${t.size} ${r.id} (${r.file}:${r.line})`)
      for (const r of stale) console.log(`  ALLOWED BUT PRESSED ${t.size} ${r.id}: remove it from buttons-allow.mjs`)
      for (const [i, where] of seen) console.log(`  SAID NOT SHOWN, BUT SHOWN ${t.size} ${list[i].id} (${where})`)
      failed ||= missing.length > 0 || stale.length > 0 || seen.length > 0
    }
    failed ||= t.faults.length > 0
  }
  // A reason for one size only: then another size must press it.
  if (!only && results.length === Object.keys(sizes).length && (args.full || !(args.random || args.writes))) {
    for (const [i, e] of list.entries()) if (!results.some(t => t.pressed.has(i)) && Object.keys(sizes).some(size => sized(e, size))) { failed = true; console.log(`  PRESSED AT NO SIZE ${e.id}`) }
  }
  if (args.out) {
    const state = size => { const t = results.find(t => t.size === size); return e => { const i = list.findIndex(x => x.id === e.id); return !t || size === 'drawer' && !inDrawer(e) ? '' : t.pressed.has(i) ? 'pressed' : allowed(e, size) ? `no: ${allowed(e, size)}` : 'NOT PRESSED' } }
    await writeFile(path.join(args.out, 'controls.json'), JSON.stringify({ report, controls: list.map((e, i) => ({ id: e.id, file: e.file, line: e.line, events: e.events, ...Object.fromEntries(results.map(t => [t.size, t.pressed.get(i) || (t.size === 'drawer' && !inDrawer(e) ? '' : allowed(e, t.size) || 'NOT PRESSED')])) })) }, null, 1) + '\n')
    await writeFile(path.join(args.out, 'controls.md'), markdown(list, Object.fromEntries(results.map(t => [t.size, state(t.size)]))))
  }
  console.log(`${Math.round((Date.now() - started) / 1000)} s`)
} finally {
  server.close()
  await rm(tmp, { recursive: true, force: true })
}
process.exit(failed ? 1 : 0)
