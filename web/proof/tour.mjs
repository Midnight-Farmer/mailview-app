// One isolated browser, one fresh in-memory mailbox per shot. No app state hooks.
import { mkdir, writeFile } from 'node:fs/promises'
import { connect, until } from './cdp.mjs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { serve } from '../demo/serve.mjs'
import { launchChrome } from './chrome.mjs'

const first = 'The blue proof is ready'
const long = 'A table for the map room'
const photos = 'Five frames from the ferry'
const proof = '#cvBody [data-k][title^="Proofs at the long table"]'
const reply = 'Thanks, Tavi. The blue looks right. Could we leave a little more room at the fold?'
const sections = ['appearance', 'reading', 'mail', 'notifications', 'accounts', 'sorting', 'people', 'slack', 'devices', 'agents']
const openSettings = [['key', ',', 'ctrl'], ['wait', '#settingsNav [data-section]']]
const settingsPage = id => [...openSettings, ['click', `#settingsNav [data-section="${id}"]`], ['wait', `#settings [data-page="${id}"]`]]
const openChat = [['click', '[data-mode="chats"]'], ['click', '#chatList [data-chat] button[aria-current]', 'Tavi Sen'], ['wait', '#chatConv [data-cpic] img[src]']]
const startReply = [['open', first], ['key', 'r'], ['type', '#cBody', reply]]
const quickReply = [['open', first], ['key', 'q'], ['wait', '#qrBody:focus']]
const sendMenu = '#composer >>> #cSendOptions'
const later = '[role="menu"][aria-label="Send options"] [data-menu="0"]'
export const scenes = {
  inbox: {},
  'sidebar-collapsed': { sizes: ['desktop', 'wide'], steps: [['click', '#sideToggle'], ['wait', '#sideToggle[aria-expanded="false"]']] },
  'narrow-rail': { sizes: ['small'], steps: [['wait', '#sideToggle[aria-expanded="false"]']] },
  'inbox-unread-open': { steps: [['open', first]] },
  'thread-long': { steps: [['open', long], ['key', 'N'], ['click', '#thread [data-i="7"] [title="Show quoted text"]'], ['scroll', '#thread [data-i="7"] [title="Hide quoted text"]']] },
  'message-details': { steps: [['open', first], ['click', '#thread [data-details]'], ['wait', '#thread [data-details][aria-expanded="true"]']] },
  'reader-more': { desktopOnly: true, steps: [['open', first], ['click', '#readerBar [data-action="more"]'], ['wait', '[role="menu"][aria-label="Conversation actions"] [data-menu]']] },
  'link-question': { steps: [['open', 'Contours for the west ridge'], ['click', '#thread iframe[data-from]:not([inert]) >>> a[href]', 'ridge drawing'], ['wait', '#linkAsk [data-la="no"]']] },
  'thread-newsletter': { steps: [['open', 'First you hear the wings'], ['wait', '#thread [data-img="once"]']] },
  'thread-photos': { steps: [['open', photos], ['wait', '#thread [data-thumb="0:4"] img']] },
  'thread-invite': { steps: [['open', 'Invitation: River walk planning'], ['wait', '#thread [data-rsvp]']] },
  'thread-rtl': { steps: [['open', 'موعدنا على ضفاف النهر']] },
  'hover-row': { steps: [['hover', '#list [data-i="1"]']] },
  'select-many': { steps: [['click', '#list [data-i="0"] [data-key="x"]'], ['click', '#list [data-i="1"] [data-key="x"]'], ['click', '#list [data-i="2"] [data-key="x"]'], ['wait', '#pickedCount', '3 selected']] },
  'selection-bar': { steps: [['click', '#list [data-i="0"] [data-key="x"]'], ['click', '#selectAll'], ['wait', '#pickedCount']] },
  'phone-inboxes': { phoneOnly: true, steps: [['click', '#titleMenu'], ['wait', '[role="menu"][aria-label="Inboxes"]']] },
  'phone-select-hint': { phoneOnly: true, steps: [['click', '#selectMode'], ['wait', '#pickHeader']] },
  'phone-search-scope': { phoneOnly: true, steps: [['click', '#searchBtn'], ['click', '#searchScope'], ['wait', '[role="menu"][aria-label="Inboxes"]']] },
  'search-typing': { steps: [['type', '#search', 'from:ta'], ['wait', '#qChips [data-qrm]']] },
  'search-results': { steps: [['type', '#search', 'from:tavi in:inbox'], ['wait', '#searchHint'], ['key', 'Enter'], ['wait', '#searchHint', 'Gmail and local'], ['wait', '#list [data-i]', first]] },
  'search-none': { steps: [['type', '#search', 'subject:"featherweight telescope"'], ['wait', '#empty', 'No local matches']] },
  'empty-inbox': { query: { empty: 1 }, ready: '#empty', steps: [['wait', '#empty', 'Inbox zero']] },
  loading: { query: { slow: 1 }, ready: '#list [data-i]', steps: [['click', '#list [data-i]', photos], ['wait', '#thread [role="status"]', 'Loading']] },
  offline: { query: { offline: 1 }, steps: [['wait', '#offline, #phoneSync', 'Offline']] },
  error: { query: { fail: 'list' }, ready: '#empty button' },
  'toast-error': { query: { fail: 'modify' }, steps: [['open', first], ['key', 's'], ['wait', '#toast[data-error]']] },
  'compose-new': { steps: [['key', 'c'], ['wait', '#cBody']] },
  'compose-expanded': { desktopOnly: true, steps: [...startReply, ['click', '#composer >>> [aria-label="Expand"]'], ['wait', '#composer >>> [aria-label="Collapse"]']] },
  'send-options': { steps: [...startReply, ['click', sendMenu], ['wait', '[role="menu"] [data-menu]', 'Send later']] },
  'phone-attachments': { phoneOnly: true, steps: [['open', photos], ['key', 'f'], ['click', '#composer >>> #cFilesToggle'], ['wait', '#composer >>> [data-rmatt]']] },
  'quick-reply': { steps: quickReply },
  'quick-reply-typed': { steps: [...quickReply, ['type', '#qrBody', reply], ['wait', '#qrSend:enabled']] },
  reply: { steps: startReply },
  'reply-long': { steps: [['open', long], ['key', 'a'], ['type', '#cBody', `Yes, let’s look at the drawers while we’re there. I think they’ll fit beneath the windows on the far wall.\n\nI’ll bring a tape measure and a few moving blankets. Can you check whether the trolley has straps? If not, I can pick some up on the way.\n\nWe should leave the centre of the room clear until the chairs arrive. The volunteers will want space to turn the table over while they put the legs back on.\n\nSee you at ten,\nNell`]] },
  forward: { steps: [['open', photos], ['key', 'f'], ['type', '#composer >>> #cTo', 'rue@example.org'], ['type', '#cBody', 'Which of these would you put above the piano?']] },
  'send-undo-toast': { steps: [...startReply, ['click', '#composer >>> #cSend'], ['wait', '#undoBtn']] },
  'send-later-picker': { steps: [...startReply, ['sendLater'], ['wait', '#wList li']] },
  snooze: { steps: [['open', first], ['key', 'h'], ['wait', '#wList li']] },
  labels: { steps: [['open', first], ['key', 'l'], ['wait', '#lList li']] },
  'more-menu': { phoneOnly: true, steps: [['open', first], ['click', '#phoneMore'], ['wait', '[role="menu"][aria-label="Conversation actions"] [data-menu]']] },
  menu: { phoneOnly: true, steps: [['click', '#sideBtn'], ['wait', '#phoneViews [data-view="inbox"]']] },
  'swipe-done': { phoneOnly: true, steps: [['swipe', '#list [data-i="0"]'], ['wait', '#swipeHint', 'Done']] },
  palette: { steps: [['key', 'k', 'ctrl'], ['wait', '#mv-react >>> #paletteRoot[open] [aria-label="Type a command"]']] },
  help: { steps: [['key', '?'], ['wait', '#helpInput']] },
  'help-search': { steps: [['key', '?'], ['type', '#helpInput', 'reply'], ['wait', '#helpResults dt']] },
  settings: { steps: openSettings },
  'settings-scrolled': { steps: [...settingsPage('accounts'), ['wait', '#setSigFrom option', 'nell@', false], ['scroll', '#setChat']] },
  ...Object.fromEntries(sections.map(id => [`settings-${id}`, { steps: settingsPage(id) }])),
  person: { steps: [['open', first], ['key', 'p'], ['wait', '#psVip']] },
  agenda: { steps: [['open', first], ['key', 'y'], ['wait', '#agenda [data-link]']] },
  sorter: { steps: [['key', 'S'], ['wait', '#sorter [data-sr-run]']] },
  'sorter-rules': { steps: [['key', 'S'], ['wait', '#sorter [data-sr-run]'], ['click', '[data-sr-tab="rules"]'], ['wait', '[data-sr-rm]']] },
  'calendar-week': { steps: [['calendar', 'week']] },
  'calendar-day': { steps: [['calendar', 'day']] },
  'calendar-month': { steps: [['calendar', 'month']] },
  'event-details': { steps: [['calendar', 'day'], ['click', proof], ['wait', '#cvPop [data-edit]']] },
  'event-new': { steps: [['calendar', 'week'], ['click', '#cvNew'], ['wait', '#evSummary']] },
  'event-edit': { steps: [['calendar', 'day'], ['click', proof], ['click', '#cvPop [data-edit]'], ['wait', '#evSummary']] },
  chats: { steps: [['click', '[data-mode="chats"]'], ['wait', '#chatList [data-chat]']] },
  'chat-open': { steps: openChat },
  'picture-lightbox': { steps: [...openChat, ['click', '#chatConv [data-cpic]'], ['wait', '#lightbox img[src]']] },
  'chats-empty': { query: { chats: 'empty' }, steps: [['click', '[data-mode="chats"]'], ['wait', '#chatList', 'No conversations yet']] },
  'chats-off': { query: { chats: 'off' }, steps: [['click', '[data-mode="chats"]'], ['wait', '#chats [data-chat-on]']] },
  scheduled: { steps: [['view', 'scheduled', 'Doors open at ten']] },
  'snoozed-view': { steps: [['view', 'snoozed', 'A walk before breakfast?']] },
  drafts: { steps: [['view', 'drafts', 'Cabin weekend']] },
  'first-run': { query: { fresh: 1 }, ready: '#welcomeAdd, #welcomeRefresh' },
  welcome: { query: { fresh: 1, remote: 0 }, ready: '#welcomeAdd' },
  setup: { path: 'setup.html', query: { fresh: 'setup' }, ready: '#clientForm' },
  pair: { path: 'pair.html', ready: '#pairForm #code' },
}
const sizes = { desktop: [1280, 800], wide: [1680, 1000], small: [900, 700], phone: [390, 844], 'phone-small': [320, 568], zoom: [640, 400] }
const zoomScenes = ['inbox', 'thread-long', 'help', 'settings']
export const { values: args } = parseArgs({ options: Object.fromEntries(['out', 'ui', 'only', 'themes', 'sizes', 'port', 'scale'].map(k => [k, { type: 'string' }])) })
function selected(name, choices) {
  if (!args[name]) return choices
  const list = [...new Set(args[name].split(',').map(x => x.trim()))]
  for (const item of list) if (!choices.includes(item)) throw Error(`Unknown --${name} value: ${item}. Choose from ${choices.join(', ')}.`)
  return list
}
export const names = selected('only', Object.keys(scenes)), themes = selected('themes', ['night', 'light']), dimensions = selected('sizes', Object.keys(sizes))

// In-page lookups traverse open shadow roots. Input and gestures still go through Chrome.
function locate(selector, text = '', visible = true, action = 'wait') {
  for (const alternative of selector.split(' | ')) {
    const parts = alternative.split(' >>> ')
    let root = document
    while (root && parts.length > 1) {
      const host = root.querySelector(parts.shift())
      root = host?.shadowRoot || host?.contentDocument
    }
    if (!root) continue
    for (const el of root.querySelectorAll(parts[0])) {
      if (text && !el.textContent.includes(text)) continue
      if (visible && (!el.getClientRects().length || getComputedStyle(el).visibility !== 'visible')) continue
      if (action === 'wait') return true
      el.scrollIntoView({ block: action === 'scroll' ? 'center' : 'nearest', inline: 'nearest', behavior: 'instant' })
      if (action === 'click') el.click()
      if (action === 'focus') el.focus()
      if (action === 'rect') return el.getBoundingClientRect().toJSON()
      return true
    }
  }
  return false
}
export function driver({ call, evaluate }, phone) {
  const find = (selector, text = '', visible = true, action = 'wait') => until(() => evaluate(locate, selector, text, visible, action), `${selector} ${text}`.trim())
  const click = (s, text) => find(s, text, true, 'click')
  const key = async (key, mod) => {
    const params = { key, modifiers: mod === 'ctrl' ? 2 : key.toLowerCase() !== key ? 8 : 0 }
    if (key === 'Enter') Object.assign(params, { windowsVirtualKeyCode: 13, code: 'Enter', modifiers: 0, text: '\r' })
    await call('Input.dispatchKeyEvent', { type: 'keyDown', ...params })
    await call('Input.dispatchKeyEvent', { type: 'keyUp', key, modifiers: params.modifiers })
  }
  const touch = (type, point) => call('Input.dispatchTouchEvent', { type, touchPoints: point ? [point] : [] })
  return {
    click, key, wait: find,
    async open(subject) {
      await click('#list [data-i]', subject)
      await find('#thread h1', subject)
      await find('#thread iframe')
    },
    async sendLater() {
      await click(sendMenu)
      await click(phone ? '[role="menu"] [data-menu="1"]' : later, 'Send later')
    },
    async type(s, text) {
      if (phone && s === '#search') await click('#searchBtn')
      await find(s, '', true, 'focus')
      await call('Input.insertText', { text })
      await until(() => evaluate((s, text) => {
        const parts = s.split(' >>> '), root = parts.length === 1 ? document : document.querySelector(parts.shift()).shadowRoot
        const el = root.querySelector(parts[0])
        return (el.value ?? el.innerText).includes(text.split('\n')[0])
      }, s, text), `typing in ${s}`)
    },
    scroll: s => find(s, '', true, 'scroll'),
    async hover(s) {
      const b = await find(s, '', true, 'rect')
      await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: b.x + b.width / 2, y: b.y + b.height / 2 })
      if (!phone) await find(s + ':hover')
    },
    async swipe(s) {
      const b = await find(s, '', true, 'rect'), y = b.y + b.height / 2
      await touch('touchStart', { x: b.x + b.width * 0.24, y })
      for (let i = 1; i <= 6; i++) {
        await touch('touchMove', { x: b.x + b.width * (0.24 + i * 0.08), y })
        await sleep(18)
      }
    },
    release: () => touch('touchCancel'),
    async calendar(view) {
      await click('[data-mode="calendar"]')
      const selector = `#cvViews [data-v="${phone && view === 'week' ? '3day' : view}"]`
      await click(selector); await find(selector + '[aria-pressed="true"]'); await find('#cvBody [data-k]')
    },
    async view(view, subject) {
      if (phone) await click('#sideBtn')
      await click(`[data-view="${view}"]`)
      await find('#list [data-i]', subject)
    },
  }
}

// Ask Blink for actual names, including implicit labels, SVG titles and shadow DOM.
// Do not treat a nonempty aria-labelledby attribute as proof that its target exists.
async function missingNames({ call }) {
  const { nodes } = await call('Accessibility.getFullAXTree')
  const controls = new Set(['button', 'togglebutton', 'textbox', 'searchbox', 'combobox', 'checkbox', 'radio',
    'spinbutton', 'slider', 'switch', 'Date', 'DateTime', 'InputTime', 'ColorWell'])
  const missing = nodes.filter(n => !n.ignored && n.backendDOMNodeId && controls.has(n.role.value) && !n.name?.value?.trim())
  return Promise.all(missing.map(async n => {
    const { node } = await call('DOM.describeNode', { backendNodeId: n.backendDOMNodeId })
    const attrs = node.attributes || [], hints = []
    for (let i = 0; i < attrs.length; i += 2) {
      const k = attrs[i]
      if (['id', 'type', 'role', 'name'].includes(k) || k.startsWith('data-')) hints.push(`${k}="${attrs[i + 1]}"`)
    }
    return { type: 'missing-name', target: [node.localName, ...hints].join(' '), detail: n.role.value }
  }))
}

export function audit(phone, strict = false) {
  const problems = [], root = document.documentElement
  const overflow = Math.max(root.scrollWidth, document.body.scrollWidth) - root.clientWidth
  if (overflow > 0) problems.push({ type: 'horizontal-overflow', target: 'document', pixels: overflow })

  // Computed colors can be in any CSS color space (not just rgb).
  const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true })
  const colors = new Map(), backgrounds = new WeakMap()
  function color(value) {
    if (!colors.has(value)) {
      ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = value; ctx.fillRect(0, 0, 1, 1)
      colors.set(value, ctx.getImageData(0, 0, 1, 1).data)
    }
    return colors.get(value)
  }
  const blend = (fg, bg) => [0, 1, 2].map(i => bg[i] + (fg[i] - bg[i]) * fg[3] / 255)
  const parent = el => el.assignedSlot || el.parentElement || el.getRootNode().host || el.ownerDocument.defaultView.frameElement
  function background(el) {
    if (!el) return [255, 255, 255]
    if (backgrounds.has(el)) return backgrounds.get(el)
    const style = getComputedStyle(el)
    let result = null
    if (style.backgroundImage === 'none') {
      const fg = color(style.backgroundColor)
      if (fg[3] === 255) result = fg
      else {
        const behind = background(parent(el))
        if (behind) result = fg[3] ? blend(fg, behind) : behind
      }
    }
    backgrounds.set(el, result)
    return result
  }
  function luminance(rgb) {
    const linear = c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
    return 0.2126 * linear(rgb[0] / 255) + 0.7152 * linear(rgb[1] / 255) + 0.0722 * linear(rgb[2] / 255)
  }
  const name = el => el.id ? '#' + el.id : el.getAttribute('aria-label') || el.title || el.innerText?.trim().slice(0, 48) || el.localName
  function contrast(el, text, style) {
    const size = parseFloat(style.fontSize)
    if (!size || (!strict && (size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700)))) return
    const bg = background(el)
    if (!bg) return
    const fg = color(style.color), a = luminance(fg[3] === 255 ? fg : blend(fg, bg)), b = luminance(bg)
    const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
    if (ratio < 4.5) problems.push({ type: 'low-contrast', target: name(el), text: text.slice(0, 64), ratio: +ratio.toFixed(2) })
  }
  // Ignore off-screen, clipped-away and covered controls (for example behind a sheet).
  function visible(el, b) {
    const view = el.ownerDocument.defaultView
    if (!b.width || !b.height || b.left >= view.innerWidth || b.top >= view.innerHeight || b.bottom <= 0 || b.right <= 0) return false
    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false
    const x = (Math.max(0, b.left) + Math.min(view.innerWidth, b.right)) / 2
    const y = (Math.max(0, b.top) + Math.min(view.innerHeight, b.bottom)) / 2
    const hit = el.getRootNode().elementFromPoint(x, y)
    return hit && (el === hit || el.contains(hit) || hit.contains(el))
  }
  function clippedText(el, button) {
    if (!el.clientWidth || !el.innerText?.trim() || el.matches('.vh')) return false
    const wide = el.scrollWidth > el.clientWidth + 1, tall = el.scrollHeight > el.clientHeight + 1
    if (!wide && !tall) return false
    const style = getComputedStyle(el)
    // A row's subject or snippet is intentionally ellipsized. Still check
    // the enclosing button and its other text for accidental clipping.
    if (style.textOverflow === 'ellipsis') return false
    return (wide && (button || style.overflowX !== 'visible')) || (tall && (button || style.overflowY !== 'visible'))
  }
  function inspect(tree) {
    for (const el of tree.querySelectorAll('*')) {
      if (el.shadowRoot) inspect(el.shadowRoot)
      if (!(el instanceof el.ownerDocument.defaultView.HTMLElement)) continue
      const rect = el.getBoundingClientRect()
      if (!visible(el, rect)) continue
      if (el.localName === 'iframe' && el.contentDocument) { inspect(el.contentDocument); continue }
      const minimum = phone ? 44 : 24
      const control = el.matches('button, a[href], input, select, textarea, summary, [role=button], [role=tab], [role=checkbox], [role=menuitem], [role=option], [tabindex="0"]')
      if (strict && el.ownerDocument !== document) continue // Sender HTML has a separate content audit.
      if ((phone || strict) && control && !el.matches(':disabled, [aria-disabled=true]')) {
        const target = el.closest('label')?.getBoundingClientRect() || rect
        if (target.width < minimum || target.height < minimum) {
          problems.push({ type: 'small-target', target: name(el), width: +target.width.toFixed(1), height: +target.height.toFixed(1) })
        }
        if (strict) {
          const style = getComputedStyle(el)
          const ring = el.matches(':focus-visible') && style.outlineStyle !== 'none'
          const surface = background(el)
          const check = (kind, ink, paper) => {
            if (!paper) return
            const a = luminance(blend(color(ink), paper)), b = luminance(paper)
            const ratio = (Math.max(a, b) + .05) / (Math.min(a, b) + .05)
            if (ratio < 3) problems.push({ type: kind, target: name(el), ratio: +ratio.toFixed(2) })
          }
          // A tap opens a mail and moves the focus into it: no frame on a touch screen (app.css).
          const tapped = el.id === 'thread' && matchMedia('(pointer: coarse)').matches
          if (el.matches(':focus-visible') && !ring && !tapped && !el.matches('input, textarea, [tabindex="-1"]')) problems.push({ type: 'no-focus-ring', target: name(el) })
          if (ring) check('focus-contrast', style.outlineColor, parseFloat(style.outlineOffset) < 0 ? surface : background(parent(el)))
          if (el.matches('button, [role=button]') && !el.innerText.trim()) check('icon-contrast', style.color, surface)
          if (el.matches('.field') && style.borderTopStyle === 'solid') check('input-edge', style.borderTopColor, surface)
        }
      }
      if (el.matches('button, [role=button]') && el.innerText.trim()) {
        const cut = clippedText(el, true) || [...el.querySelectorAll('*')].some(child => clippedText(child, false))
        if (cut) problems.push({ type: 'cut-text', target: name(el), text: el.innerText.trim().slice(0, 72) })
      }
      const text = [...el.childNodes].filter(n => n.nodeType === Node.TEXT_NODE).map(n => n.textContent.trim()).join(' ').trim()
      if (text) contrast(el, text, getComputedStyle(el))
      else if (el.matches('input:not([type=checkbox],[type=radio],[type=file],[type=color]), textarea')) {
        if (el.value) contrast(el, el.value, getComputedStyle(el))
        else if (el.placeholder) contrast(el, el.placeholder, getComputedStyle(el, '::placeholder'))
      }
    }
  }
  inspect(document)
  return problems
}

async function settle() {
  await document.fonts.ready
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
}
export async function visit(cdp, url, scene, { name, theme, size }) {
    const { call, evaluate } = cdp, phone = size.startsWith('phone'), ops = driver(cdp, phone)
    const target = new URL(scene.path || '/', url)
    target.search = new URLSearchParams({ theme, remote: phone ? 1 : 0, scene: name, size, ...scene.query })
    const navigation = await call('Page.navigate', { url: target.href })
    if (navigation.errorText) throw Error(navigation.errorText)
    await until(async () => {
      try { return await evaluate(url => location.href === url && document.readyState === 'complete', target.href) }
      catch (error) {
        if (/context.*destroyed|Cannot find context/i.test(error.message)) return false
        throw error
      }
    }, target.href)
    await ops.wait(scene.ready || '#list [data-i]')
    if (!scene.ready && !phone && size !== 'zoom') await ops.wait('#thread iframe')
    for (const [action, ...params] of scene.steps || []) await ops[action](...params)
}

async function runScene(cdp, url, scene, result) {
  const { call, evaluate } = cdp, { name, theme, size, problems } = result
  const phone = size.startsWith('phone'), ops = driver(cdp, phone)
  cdp.collect(problems)
  try {
    await visit(cdp, url, scene, result)
    if (name !== 'loading') await sleep(260)
    await evaluate(settle)
    if (args.scale) { // Pictures for the docs: no pointer and no focus ring.
      await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 0, y: 0 })
      await call('Runtime.evaluate', { expression: 'document.activeElement.closest("#composer") || document.activeElement.blur()' })
    }
    const { data } = await call('Page.captureScreenshot', { format: 'png', fromSurface: true })
    result.file = `${name}-${theme}-${size}.png`
    await writeFile(path.join(args.out, result.file), Buffer.from(data, 'base64'))
  } catch (err) {
    result.error = err.message
    process.exitCode = 1
  }
  try {
    problems.push(...await evaluate(audit, phone))
    problems.push(...await missingNames(cdp))
  } catch (err) {
    problems.push({ type: 'audit-error', detail: err.message })
    process.exitCode = 1
  }
  try {
    if (scene.steps?.some(([action]) => action === 'swipe')) await ops.release()
    if (!result.error && scene.steps?.some(([action]) => action === 'hover')) await ops.hover('#view')
  } catch (err) {
    problems.push({ type: 'gesture-error', detail: err.message })
    process.exitCode = 1
  }
  const label = `${name}-${theme}-${size}`
  if (result.error) console.error(`${label}: ${result.error}`)
  console.log(`${label}: ${problems.length} problems`)
  for (const [kind, issues] of Object.entries(Object.groupBy(problems, p => p.type))) {
    const summary = [...new Set(issues.map(p => p.detail || p.text || p.target))]
    console.log(`  ${kind} (${issues.length}): ${summary.join(' · ')}`)
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) await tour()
async function tour() {
if (!args.out) throw Error('Usage: node web/proof/tour.mjs --out dir [--ui dir] [--only a,b] [--themes night,light] [--sizes desktop,phone] [--scale N] [--port N]')
await mkdir(args.out, { recursive: true })
const { server, url } = await serve({ ui: args.ui, port: args.port || 0 })
let chrome, cdp
const report = []
try {
  chrome = await launchChrome({ debugPort: 0, args: ['--hide-scrollbars'] })
  cdp = await connect(chrome)
  for (const size of dimensions) {
    const [width, height] = sizes[size], mobile = size.startsWith('phone')
    await cdp.call('Emulation.setDeviceMetricsOverride', { width, height, mobile, deviceScaleFactor: +args.scale || (mobile || size === 'zoom' ? 2 : 1) })
    await cdp.call('Emulation.setTouchEmulationEnabled', { enabled: mobile, maxTouchPoints: 1 })
    for (const theme of themes) {
      for (const name of names) {
        const scene = scenes[name]
        if (scene.phoneOnly && !mobile || scene.desktopOnly && mobile || scene.sizes && !scene.sizes.includes(size)) continue
        if (size === 'zoom' && !zoomScenes.includes(name)) continue
        const result = { name, theme, size, problems: [] }
        report.push(result)
        await runScene(cdp, url, scenes[name], result)
      }
    }
  }
  if (!report.length) throw Error('No selected scenes at these sizes. Choose a phone size for phone-only scenes.')
} finally {
  cdp?.close()
  server.close()
  await chrome?.close()
  await writeFile(path.join(args.out, 'report.json'), JSON.stringify(report, null, 2) + '\n')
}
}
