// node web/proof/a11y.mjs [--only scene,scene] [--themes light] [--sizes phone] — made-up mail, no native bridge.
import assert from 'node:assert/strict'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { tmpdir } from 'node:os'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { serve } from '../demo/serve.mjs'
import { launchChrome } from './chrome.mjs'
import { connect, until } from './cdp.mjs'
import { args, audit, dimensions, driver, names, scenes, themes, visit } from './tour.mjs'

const controls = new Set(['button', 'togglebutton', 'textbox', 'searchbox', 'combobox', 'checkbox', 'radio',
  'spinbutton', 'slider', 'switch', 'Date', 'DateTime', 'InputTime', 'ColorWell', 'menuitem', 'menuitemradio',
  'menuitemcheckbox', 'option', 'link', 'dialog', 'alertdialog', 'menu', 'listbox', 'Iframe'])
const prop = (node, key) => node.properties?.find(p => p.name === key)?.value.value
async function tree({ call }) {
  const { nodes } = await call('Accessibility.getFullAXTree')
  return nodes.filter(n => !n.ignored).map(n => ({ role: n.role.value, name: n.name?.value || '',
    id: n.backendDOMNodeId, state: key => prop(n, key) }))
}
const extra = {
  'message-menu': { steps: [['open', 'The blue proof is ready'], ['click', '[data-msg-menu]'], ['wait', '[role=menu]']] },
  'notify-menu': { desktopOnly: true, steps: [['open', 'The blue proof is ready'], ['click', '#tBell'], ['wait', '[role=menu]']] },
  'phone-notify-menu': { phoneOnly: true, steps: [...scenes['more-menu'].steps, ['click', '[data-menu]', 'Notifications'], ['wait', '[role=menuitemradio]']] },
  'phone-reply-menu': { phoneOnly: true, steps: [['open', 'A table for the map room'], ['click', '[data-pact=reply]'], ['wait', '[data-reply-action]']] },
  'account-menu': { desktopOnly: true, steps: [['click', '.account-menu'], ['wait', '[role=menu]']] },
  'agenda-days': { steps: [...scenes.agenda.steps, ['click', '#agDays'], ['wait', '[role=menu]']] },
  'chat-filter': { steps: [...scenes.chats.steps, ['click', '#chatFilters'], ['wait', '[role=menu]']] },
  'chat-new': { steps: [...scenes.chats.steps, ['click', '#chatNew'], ['wait', '.chat-new']] },
  'calendar-picker': { phoneOnly: true, steps: [...scenes['calendar-day'].steps, ['click', '#cvPicker'], ['wait', '#cvPop [data-prev]']] },
  'calendar-filter': { phoneOnly: true, steps: [...scenes['calendar-day'].steps, ['click', '#cvFilter'], ['wait', '[role=menu]']] },
  preview: { steps: [...scenes['thread-photos'].steps, ['click', '#thread [data-thumb]'], ['wait', '#pvBody img']] },
  'thread-error': { query: { fail: 'thread' }, ready: '#list [data-i]', steps: [['click', '#list .row-open'], ['wait', '#thread button', 'Try again']] },
  'empty-labels': { steps: [...scenes.labels.steps, ['type', '#lInput', 'Missing label']] },
  'empty-palette': { steps: [...scenes.palette.steps, ['type', '#mv-react >>> [role=combobox]', 'missingxyz']] },
  'empty-help': { steps: [...scenes.help.steps, ['type', '#helpInput', 'missingxyz']] },
  'compose-format': { phoneOnly: true, steps: [...scenes.reply.steps, ['click', '#composer >>> #cFormat'], ['wait', '#composer >>> #cTools button']] },
  'compose-link': { steps: [...scenes.reply.steps, ['key', 'k', 'ctrl'], ['wait', '#composer >>> #cLinkInput']] },
  'compose-discard': { desktopOnly: true, steps: [...scenes.reply.steps, ['click', '#composer >>> #cCancel'], ['wait', '#askBox']] },
  'phone-discard': { phoneOnly: true, steps: [...scenes['send-options'].steps, ['click', '[data-menu]', 'Discard draft'], ['wait', '#askBox']] },
  'reminder-menu': { steps: [...scenes['send-options'].steps, ['click', '[data-menu]', 'Remind me'], ['wait', '[role=menuitemradio]']] },
  'chat-reply': { steps: [...scenes['chat-open'].steps.slice(0, 2), ['wait', '#chatConv textarea']] },
  'compose-suggest': { steps: [...scenes['compose-new'].steps, ['type', '#composer >>> #cTo', 'tavi'], ['wait', '#composer >>> #suggest li']] },
}

function inspect() {
  const problems = []
  if (!document.documentElement.lang || document.querySelector('meta[name=viewport]').content.includes('maximum-scale=1')) problems.push('language or zoom locked')
  for (const frame of document.querySelectorAll('#thread iframe:not([inert])')) {
    const doc = frame.contentDocument
    if (!doc?.body) continue
    if (frame.classList.contains('plain') && !(doc.body.dir || doc.documentElement.dir)) problems.push('missing mail direction')
    if (doc.querySelector('img:not([alt],[aria-label])')) problems.push('image without alt')
  }
  if (document.querySelector('#thread time.when:not([datetime])')) problems.push('time missing date')
  for (const el of document.querySelectorAll('button[aria-haspopup=menu], button[data-details], .msg-toggle')) {
    if (!el.hasAttribute('aria-expanded')) problems.push(`missing expanded: ${el.id || el.className}`)
  }
  if (document.getAnimations().some(a => a.playState === 'running')) problems.push('motion despite reduced motion')
  return problems
}

async function check(cdp, phone, name) {
  const issues = await cdp.evaluate(audit, phone, true)
  const problems = issues.map(p => `${p.type}: ${p.target} ${p.ratio || (p.width ? `${p.width}×${p.height}` : p.text || '')}`)
  problems.push(...await cdp.evaluate(inspect))
  const nodes = await tree(cdp)
  const roles = role => nodes.filter(n => n.role === role)
  for (const n of nodes) {
    if (controls.has(n.role) && !n.name.trim()) {
      const { node } = await cdp.call('DOM.describeNode', { backendNodeId: n.id })
      problems.push(`unnamed ${n.role}: ${node.localName} ${node.attributes?.slice(0, 4).join(' ')}`)
    }
  }
  if (!roles('dialog').length && !roles('alertdialog').length && !roles('menu').length) {
    if (roles('main').length !== 1) problems.push('missing main landmark')
    const top = roles('heading').filter(n => n.state('level') === 1).map(n => n.name)
    if (top.length !== 1) problems.push(`not one h1: ${top.join(' | ')}`)
  }
  if (name === 'inbox') {
    if (!roles('navigation').length || !roles('list').some(n => n.name === 'Conversations') || !roles('listitem').length) problems.push('missing navigation/list')
    if (!roles('button').some(n => n.name.includes('Unread'))) problems.push('silent unread')
  }
  return [...new Set(problems)]
}

// Only the transport is simulated. The reader, editors, focus, keyboard and accessibility tree are real.
function demoInputs() {
  if (window !== top) return
  if (location.pathname === '/pair.html') {
    const fetch = window.fetch
    window.fetch = (path, init) => path === '/api/pair' && init?.method === 'POST'
      ? Promise.resolve(Response.json({ key: 'demo-only' })) : fetch(path, init)
    return
  }
  Object.defineProperty(window, '__TAURI__', { configurable: true, set(bridge) {
    Object.defineProperty(window, '__TAURI__', { value: bridge, configurable: true })
    const invoke = bridge.core.invoke
    let incoming
    window.deliver = () => { incoming = Date.now() + 60000; return invoke('sync_now') }
    bridge.core.invoke = async (cmd, args) => {
      const value = await invoke(cmd, args)
      if (cmd === 'list' && incoming && args.view === 'inbox' && !args.q) {
        value.unshift({ ...value[0], id: 'fresh', subject: 'Just arrived', labels: ['INBOX', 'UNREAD'], date: incoming })
      }
      if (cmd === 'thread' && value?.messages?.length) value.messages.at(-1).html += '<img width="32" height="32">'
      if (cmd === 'send') window.sentFiles = args.req.uploads.map(f => f.filename)
      return value
    }
  } })
}

function focused() {
  let el = document.activeElement
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement
  if (!el || el === document.body) return ''
  if (el.tagName === 'IFRAME') return 'frame'
  return el.id || el.getAttribute('aria-label') || el.textContent.trim().slice(0, 40) || el.localName
}

async function day(cdp, url, size, theme, file, byTree) {
  const { call, evaluate } = cdp, { wait } = driver(cdp, size === 'phone')
  const route = async (scene = scenes.inbox) => visit(cdp, url, scene, { size, theme, name: 'keyboard' })
  const key = async (key, modifiers = 0) => {
    const code = { Enter: 13, Escape: 27, Tab: 9, ArrowDown: 40, ArrowUp: 38, ',': 188, '/': 191 }[key] || key.toUpperCase().charCodeAt(0)
    const params = { key, modifiers, windowsVirtualKeyCode: code }
    await call('Input.dispatchKeyEvent', { ...params, type: 'keyDown', text: key === 'Enter' && !modifiers ? '\r' : '' })
    await call('Input.dispatchKeyEvent', { ...params, type: 'keyUp' })
  }
  const type = text => call('Input.insertText', { text })
  const enter = () => key('Enter')
  const phone = size === 'phone'
  const tabTo = async (target, limit = 25) => {
    const seen = []
    for (let i = 0; i <= limit; i++) {
      const at = await evaluate(focused)
      if (target.test(at)) return
      seen.push(at); await key('Tab')
      const rings = (await evaluate(audit, phone, true)).filter(p => p.type.includes('focus'))
      assert.deepEqual(rings, [], `focus ring after ${at}`)
    }
    assert.fail(`Unreachable ${target}: ${seen.join(' → ')}`)
  }
  const find = async (role, name) => until(async () => (await tree(cdp)).find(n => n.role === role && name.test(n.name)), `${role} ${name}`)
  // A list or a toolbar can be drawn again between the two calls.
  const focus = (role, name) => until(async () => {
    const node = await find(role, name)
    return call('DOM.focus', { backendNodeId: node.id }).then(() => node, () => null)
  }, `focus on ${role} ${name}`)
  const activate = async name => { await focus('button', name); await enter() }
  const live = async text => {
    const zones = await until(() => evaluate(text => {
      const said = [...document.querySelectorAll('[aria-live], [role=status], [role=alert]')]
        .filter(el => el.getClientRects().length && el.textContent.includes(text)).map(el => el.getAttribute('aria-live'))
      return said.length ? said : null
    }, text), `announced: ${text}`)
    assert.deepEqual(zones, ['polite'], text)
  }
  const restore = async action => {
    const before = await evaluate(focused)
    assert.ok(before, 'focus before opening')
    await action()
    await until(async () => await evaluate(focused) === before, `return focus to ${before}`)
  }
  await route()
  await key('Tab')
  assert.ok(await evaluate(focused), 'first Tab enters controls')
  if (byTree) await activate(/The blue proof is ready/)
  else { await key('/'); await key('ArrowDown'); await enter() }
  await wait('#thread h1', 'The blue proof is ready')
  await wait('#thread iframe:not([inert])')
  assert.ok(await evaluate(() => document.querySelector('#thread iframe').contentDocument.images[0]?.getAttribute('aria-label')), 'image without alt is named')
  if (byTree) await activate(/^Done$/)
  else await key('e')
  await live('Marked done')
  await wait('#list .row-open:focus')
  if (byTree) await activate(/^Undo:/)
  else await key('z')
  await live('Undone')
  await wait('#list .row-open:focus')
  const button = byTree && !phone
  if (button) await focus('button', /^Settings$/)
  await restore(async () => {
    if (button) await enter()
    else await key(',', 2)
    await find('dialog', /^Settings$/)
    for (const shift of [8, 8, 0, 0, 0, 0]) {
      await key('Tab', shift)
      assert.ok(await evaluate(() => document.activeElement.closest('#settings')), 'settings trap')
    }
    await key('Escape')
  })
  await key('/')
  await type('subject:blue')
  await wait('#list:not([aria-busy]) .row-open', 'The blue proof is ready')
  if (byTree) await activate(/The blue proof is ready/)
  else { await key('ArrowDown'); await enter() }
  await wait('#thread h1', 'The blue proof is ready')
  await key('l'); await wait('#lList [role=option]')
  await tabTo(/^lInput$/, 2)
  await type('Family')
  const label = await find('option', /Family/)
  assert.equal(label.state('checked'), 'false')
  await enter(); await live('Family')
  if (byTree) await activate(/^Reply$/)
  else await key('r')
  await wait('#cBody:focus')
  await type('A note with an attachment.')
  if (byTree) await focus('button', /^Attach files$/)
  else await tabTo(/^Attach files$/)
  await cdp.chooseFile(file, enter)
  await wait('#composer >>> [data-rmatt]')
  if (byTree) await activate(/^Send(?! later| options)/)
  else await key('Enter', 2)
  await live('Sending from')
  assert.deepEqual(await evaluate(() => window.sentFiles), [path.basename(file)])
  if (byTree) await activate(/^Undo(?: |$)/)
  else await key('z')
  await wait('#cBody:focus', 'A note with an attachment.')
  await key('Escape')
  await until(() => evaluate(() => document.querySelector('#composer').hidden), 'composer closed')
  assert.ok(await evaluate(focused), 'composer returned focus')

  await route()
  await key('/')
  await type('subject:River')
  await wait('#list:not([aria-busy]) .row-open', 'Invitation: River walk planning')
  if (byTree) await activate(/Invitation: River walk planning/)
  else { await key('ArrowDown'); await enter() }
  await wait('[data-rsvp]')
  if (byTree) await activate(/^Yes$/)
  else { await tabTo(/^Yes$/); await enter() }
  await live('Answered yes')
  assert.equal((await find('button', /^Yes$/)).state('pressed'), 'true')

  if (phone) {
    const height = () => evaluate(() => document.querySelector('.app').offsetHeight)
    const before = await height()
    await call('Emulation.setPageScaleFactor', { pageScaleFactor: 2 })
    await until(() => evaluate(() => visualViewport.scale > 1.9), 'pinch zoom')
    assert.equal(await height(), before, 'pinch zoom keeps the layout')
    await call('Emulation.setPageScaleFactor', { pageScaleFactor: 1 })
  }

  await route()
  await evaluate(() => window.deliver())
  await live('New mail')
  await route(scenes.pair)
  if (byTree) await focus('textbox', /Six-digit code/)
  else await tabTo(/^code$/)
  await type('12'); await enter()
  await wait('#code[aria-invalid=true]')
  await type('123456'); await enter()
  await wait('#list .row-open')
  console.log(`PASS ${size} ${theme}: ${byTree ? 'AX controls' : 'keyboard'} mail day`)
}

const features = [{ name: 'prefers-reduced-motion', value: 'reduce' }]
async function prepare({ call }, phone, width = phone ? 390 : 1280, height = phone ? 844 : 800) {
  await call('Emulation.setDeviceMetricsOverride', { width, height, mobile: phone, deviceScaleFactor: 1 })
  await call('Emulation.setTouchEmulationEnabled', { enabled: phone, maxTouchPoints: 1 })
  await call('Emulation.setEmulatedMedia', { features })
}
async function matrix(cdp, url, phone) {
  const size = phone ? 'phone' : 'desktop'
  await prepare(cdp, phone)
  let count = 0
  const errors = new Map()
  for (const [name, scene] of Object.entries({ ...scenes, ...extra })) {
    if (args.only && !names.includes(name)) continue
    if (scene.phoneOnly && !phone || scene.desktopOnly && phone || scene.sizes && !scene.sizes.includes(size)) continue
    const pageErrors = []
    cdp.collect(pageErrors)
    try {
      await visit(cdp, url, scene, { name, theme: themes[0], size })
      for (const theme of themes) {
        // The theme is one attribute. A second page load for it would double the time of this check.
        await cdp.evaluate(async theme => {
          document.documentElement.dataset.theme = theme
          await document.fonts.ready
          await new Promise(requestAnimationFrame)
        }, theme)
        // Styles in a shadow root and Chrome's accessibility tree can come a moment after the scene. A real fault stays.
        let problems = await check(cdp, phone, name)
        for (let i = 0; problems.length && i < 5; i++) { await sleep(200); problems = await check(cdp, phone, name) }
        for (const problem of problems) if (!errors.has(problem)) errors.set(problem, `${name} ${theme}`)
      }
      for (const error of pageErrors) if (error.type === 'page-error') errors.set(error.detail, name)
      if (name === 'swipe-done') await driver(cdp, phone).release()
      count++
    } catch (e) { errors.set(`${name}: ${e.message}`, name) }
  }
  console.log(`${size}: ${count} scenes in ${themes.join(' and ')}`)
  for (const [issue, name] of errors) console.error(`${name}: ${issue}`)
  if (errors.size) process.exitCode = 1
}

const attachment = path.join(await mkdtemp(path.join(tmpdir(), 'mailview-a11y-')), 'note.txt')
await writeFile(attachment, 'Made-up note.\n')
// 1280 px at 200 % and 400 % zoom, and a phone at 200 %: one column, and a way to every control.
const zoomed = [[640, 400], [320, 256], [320, 568]]
const reflow = ['inbox', 'search-results', 'thread-long', 'thread-invite', 'reply', 'compose-new', 'send-options', 'labels', 'snooze',
  'palette', 'help', 'settings-accounts', 'settings-mail', 'agenda', 'sorter', 'calendar-day', 'event-new', 'event-details', 'chat-reply', 'pair', 'setup']
function unreachable() {
  const top = [...document.querySelectorAll('.menu-layer, #askBox, .overlay:not([hidden]), #event:not([hidden]), #cvPop:not([hidden])')].at(-1)
    || document.querySelector('#mv-react')?.shadowRoot?.querySelector('dialog[open]') || document
  const lost = []
  const scan = root => {
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) scan(el.shadowRoot)
      if (!el.matches('button, a[href], input, select, textarea, [contenteditable=true]') || el.closest('[inert]') || !el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue
      if (el.closest('.vh, body:not(.searching) #searchForm')) continue
      el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' })
      const b = el.getBoundingClientRect(), x = b.left + b.width / 2, y = Math.max(b.top, 0) + Math.min(b.height, innerHeight) / 2
      const hit = el.getRootNode().elementFromPoint(x, y)
      if (!hit || !(el === hit || el.contains(hit) || hit.contains(el))) lost.push(`unreachable: ${el.id || el.getAttribute('aria-label') || el.textContent.trim().slice(0, 30)}`)
    }
  }
  scan(top)
  return lost
}
async function zoom(cdp, url) {
  const errors = []
  for (const [width, height] of zoomed) {
    const phone = width < 761
    for (const name of reflow) {
      if (args.only && !names.includes(name)) continue
      try {
        await prepare(cdp, phone, width, height)
        await visit(cdp, url, scenes[name] || extra[name], { name, theme: 'light', size: 'phone' })
        const problems = (await cdp.evaluate(audit, phone)).filter(p => ['horizontal-overflow', 'cut-text'].includes(p.type)).map(p => `${p.type}: ${p.target}`)
        problems.push(...await cdp.evaluate(unreachable))
        errors.push(...problems.map(p => `${width}×${height} ${name}: ${p}`))
      } catch (e) { errors.push(`${width}×${height} ${name}: ${e.message}`) }
    }
  }
  report('zoom', errors)
}
async function contrast(cdp, url) {
  const errors = []
  for (const [name, value] of [['prefers-contrast', 'more'], ['forced-colors', 'active']]) {
    for (const scene of ['inbox', 'select-many', 'thread-invite', 'reply', 'labels', 'settings', 'calendar-week']) {
      if (args.only && !names.includes(scene)) continue
      try {
        await prepare(cdp, false)
        await cdp.call('Emulation.setEmulatedMedia', { features: [...features, { name, value }] })
        await visit(cdp, url, scenes[scene], { name: scene, theme: 'light', size: 'desktop' })
        errors.push(...(await cdp.evaluate(audit, false, true)).filter(p => /contrast|focus/.test(p.type)).map(p => `${value} ${scene}: ${p.type} ${p.target} ${p.ratio || ''}`))
        if (value === 'active' && scene === 'inbox' && !await cdp.evaluate(() => {
          const row = document.querySelector('.row.unread'), plain = getComputedStyle(row).backgroundColor
          return getComputedStyle(row, '::before').backgroundColor !== plain
        })) errors.push('forced colors: no unread mark')
      } catch (e) { errors.push(`${value} ${scene}: ${e.message}`) }
    }
  }
  report('contrast', errors)
}
function report(what, errors) {
  if (!errors.length) return console.log(`PASS ${what}`)
  for (const error of new Set(errors)) console.error(error)
  process.exitCode = 1
}

const { server, url } = await serve({ port: 0 })
const browser = async work => {
  const chrome = await launchChrome({ debugPort: 0 })
  let cdp
  try { cdp = await connect(chrome); await work(cdp) } finally { cdp?.close(); await chrome.close() }
}
const days = async (cdp, phone) => {
  await prepare(cdp, phone)
  await cdp.call('Page.addScriptToEvaluateOnNewDocument', { source: `(${demoInputs})()` })
  for (const [theme, byTree] of [['night', false], ['light', true]]) {
    try { await day(cdp, url, phone ? 'phone' : 'desktop', theme, attachment, byTree) }
    catch (e) { console.error(`${phone ? 'phone' : 'desktop'} ${theme} ${byTree ? 'tree' : 'keyboard'} day: ${e.stack}`); process.exitCode = 1 }
  }
}
try {
  await Promise.all([browser(async cdp => { await zoom(cdp, url); await contrast(cdp, url) }), ...[false, true].filter(phone => dimensions.includes(phone ? 'phone' : 'desktop')).flatMap(phone => [
    browser(cdp => matrix(cdp, url, phone)),
    args.only || browser(cdp => days(cdp, phone)),
  ])])
} finally { server.close(); await rm(path.dirname(attachment), { recursive: true }) }
