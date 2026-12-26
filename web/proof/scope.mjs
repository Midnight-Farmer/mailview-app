// Proves the React bundle's Tailwind CSS cannot restyle the existing mail window.
// Serves ui/, loads the real index.html with and without the React bundle,
// and compares computed styles. Then injects the same CSS into document.head
// to show the probe would catch a leak. Run: node web/proof/scope.mjs
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { launchChrome } from './chrome.mjs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const ui = path.resolve(here, '../../ui')
const port = 8741
const debugPort = 9229

const PROPS = [
  'fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'color', 'backgroundColor',
  'marginTop', 'marginBottom', 'paddingTop', 'paddingLeft', 'borderTopWidth', 'borderTopStyle',
  'borderTopColor', 'borderRadius', 'boxSizing', 'display', 'outlineStyle', 'textDecorationLine',
  'letterSpacing', 'appearance', 'listStyleType', 'width', 'height',
]
const VARS = ['--bg', '--fg', '--card', '--muted', '--border', '--input', '--link', '--ring', '--accent', '--secondary', '--link-soft',
  '--paper', '--side', '--raised', '--hover', '--selected', '--edge', '--muted-fg', '--scrim', '--sans', '--serif', '--mono']
const SELECTORS = ['html', 'body', 'button', 'input', 'svg', 'ul', 'a', '.app', '.overlay', '#sidebar', '.kbd', '.btn', '#status', '#search', '#list', '.listcol', '#thread', '#viewer', '#cBody']

// Keep browser preferences across reloads, but never contact a mail server.
function fixture() {
  const account = { email: 'me@example.org', name: 'Me' }
  const data = {
    get_accounts: [account], get_settings: {}, list: [], list_labels: [], splits: [], pending_ops: 0,
    thread_notify_list: {}, send_as: [{ ...account, account: account.email, isDefault: true }],
  }
  if (location.search === '?reader-proof=1') {
    const row = { id: 'map', account: account.email, from: account.email, subject: 'Map of the river',
      labels: ['INBOX'], date: 1700000000000, count: 1, snippet: 'Three views of the river' }
    const html = `<link rel="preconnect" href="${location.origin}"><meta http-equiv="x-dns-prefetch-control" content="on">
      <style>body { background: #eee } #plain { font-weight: 700 }</style>
      <a id="plain" href="${location.origin}/map">Map</a>
      <map name="river"><area id="area" alt="Bend" shape="default" href="${location.origin}/bend"></map>
      <svg xmlns:xlink="http://www.w3.org/1999/xlink"><a id="svg" xlink:href="${location.origin}/bridge"><text>Bridge</text></a>
        <a id="svgHref" href="${location.origin}/landing"><text>Landing</text></a></svg>
      <img usemap="#river" src="${location.origin}/pending.png" alt="Map">`
    data.list = [row]
    // The From header matches the signed-in account, but this is not sent mail.
    data.thread = { ...row, messages: [{ ...row, id: 'map-1', to: account.email, labelIds: row.labels, html, attachments: [] }] }
  }
  const events = new Map()
  window.readerProof = { opened: [], emit: (name, payload) => events.get(name)({ payload }) }
  window.__TAURI__ = {
    core: { async invoke(cmd, args) {
      if (cmd === 'open_link') window.readerProof.opened.push(args.url)
      return data[cmd] ?? []
    } },
    event: { async listen(name, fn) { events.set(name, fn); return () => events.delete(name) } },
  }
}

function mime(file) {
  if (file.endsWith('.html')) return 'text/html'
  if (file.endsWith('.js') || file.endsWith('.mjs')) return 'text/javascript'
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
    if (url.pathname === '/pending.png') {
      // Keep load pending until the test page closes, without an external request.
      res.writeHead(200, { 'content-type': 'image/png' })
      res.flushHeaders()
      return
    }
    if (url.pathname === '/remote.js') {
      res.writeHead(200, { 'content-type': 'text/javascript' })
      res.end(`(${fixture})()`)
      return
    }
    if (url.pathname === '/before.html') {
      // Startup loads the bundle dynamically only when the React host exists.
      const html = (await readFile(path.join(ui, 'index.html'), 'utf8')).replace(/<div id="mv-react"[^>]*><\/div>/, '')
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end(html)
      return
    }
    const rel = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname).replace(/^\/+/, '')
    if (rel.includes('..')) { res.writeHead(400); res.end('no'); return }
    const body = await readFile(path.join(ui, rel))
    res.writeHead(200, { 'content-type': mime(rel) })
    res.end(body)
  } catch {
    res.writeHead(404)
    res.end('missing')
  }
})

await new Promise(resolve => server.listen(port, '127.0.0.1', resolve))

const chrome = await launchChrome({ debugPort, args: ['--window-size=1280,800'] })

async function debuggerUrl() {
  for (let i = 0; i < 40; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${debugPort}/json/version`)
      if (res.ok) return (await res.json()).webSocketDebuggerUrl
    } catch { /* chrome still starting */ }
    await new Promise(r => setTimeout(r, 100))
  }
  throw new Error('Chrome did not open a debugger port')
}

await debuggerUrl()
const pages = await fetch(`http://127.0.0.1:${debugPort}/json/list`).then(r => r.json())
const page = pages.find(t => t.type === 'page')
if (!page?.webSocketDebuggerUrl) throw new Error('no page target')
const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((resolve, reject) => {
  ws.addEventListener('open', resolve, { once: true })
  ws.addEventListener('error', reject, { once: true })
})

let seq = 0
const pending = new Map()
ws.addEventListener('message', ev => {
  const msg = JSON.parse(ev.data)
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id)
    pending.delete(msg.id)
    if (msg.error) reject(new Error(JSON.stringify(msg.error)))
    else resolve(msg.result)
  }
})
const call = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++seq
  pending.set(id, { resolve, reject })
  ws.send(JSON.stringify({ id, method, params }))
})
await call('Page.enable')
await call('Runtime.enable')

async function evalIn(expression) {
  const result = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.text + ' ' + (result.exceptionDetails.exception?.description || ''))
  return result.result.value
}

async function load(urlPath) {
  await call('Page.navigate', { url: `http://127.0.0.1:${port}${urlPath}` })
  await new Promise(resolve => {
    const timer = setTimeout(resolve, 4000)
    const onMsg = ev => {
      const msg = JSON.parse(ev.data)
      if (msg.method === 'Page.loadEventFired') {
        clearTimeout(timer)
        ws.removeEventListener('message', onMsg)
        resolve()
      }
    }
    ws.addEventListener('message', onMsg)
  })
  await new Promise(r => setTimeout(r, 400))
}

const snapExpr = `(() => {
  const props = ${JSON.stringify(PROPS)};
  const vars = ${JSON.stringify(VARS)};
  const selectors = ${JSON.stringify(SELECTORS)};
  const out = { elements: {}, vars: {}, headStyles: document.head.querySelectorAll('style').length, sheets: document.styleSheets.length };
  const root = getComputedStyle(document.documentElement);
  for (const name of vars) out.vars[name] = root.getPropertyValue(name).trim();
  for (const sel of selectors) {
    const el = document.querySelector(sel);
    if (!el) { out.elements[sel] = null; continue; }
    const cs = getComputedStyle(el);
    out.elements[sel] = Object.fromEntries(props.map(p => [p, cs[p]]));
  }
  return out;
})()`

function diff(before, after) {
  const changes = []
  for (const sel of Object.keys(before.elements)) {
    const a = before.elements[sel]
    const b = after.elements[sel]
    if (!a || !b) continue
    for (const prop of PROPS) {
      if (a[prop] !== b[prop]) changes.push(`${sel} ${prop}: ${a[prop]} -> ${b[prop]}`)
    }
  }
  for (const name of VARS) {
    if (before.vars[name] !== after.vars[name]) changes.push(`var ${name}: ${before.vars[name]} -> ${after.vars[name]}`)
  }
  return changes
}

await load('/before.html')
const before = await evalIn(snapExpr)

await load('/index.html')
await evalIn(`new Promise(r => {
  const host = document.getElementById('mv-react');
  const start = Date.now();
  const tick = () => host && host.shadowRoot ? r(true) : (Date.now() - start > 3000 ? r(false) : setTimeout(tick, 30));
  tick();
})`)
const scoped = await evalIn(snapExpr)
const scopedDiff = diff(before, scoped)

const leak = await evalIn(`(() => {
  const host = document.getElementById('mv-react');
  const css = host?.shadowRoot?.querySelector('style')?.textContent || '';
  const tag = document.createElement('style');
  tag.id = 'unscoped-probe';
  tag.textContent = css;
  document.head.append(tag);
  return { bytes: css.length, hasPreflight: css.includes('box-sizing:border-box') || css.includes('box-sizing: border-box') };
})()`)
const leaked = await evalIn(snapExpr)
const leakDiff = diff(before, leaked)

await evalIn(`document.getElementById('unscoped-probe')?.remove()`)
await evalIn(`window.mailview.togglePalette()`)
await new Promise(r => setTimeout(r, 250))
const portal = await evalIn(`(() => {
  const host = document.getElementById('mv-react');
  const root = host?.shadowRoot;
  const dialog = root?.querySelector('#paletteRoot[open]');
  const overlay = dialog?.matches(':modal') && getComputedStyle(dialog, '::backdrop').display !== 'none';
  const outside = document.querySelector('#paletteRoot');
  const cs = dialog ? getComputedStyle(dialog) : null;
  const input = root?.querySelector('input');
  return {
    shadow: !!root,
    dialogInShadow: !!dialog,
    overlayInShadow: !!overlay,
    dialogInDocument: !!outside,
    dialogParentInShadow: dialog ? root.contains(dialog) : false,
    background: cs?.backgroundColor || '',
    color: cs?.color || '',
    font: cs?.fontFamily || '',
    radius: cs?.borderRadius || '',
    inputFocused: root?.activeElement === input || document.activeElement === host,
    title: root?.querySelector('#paletteTitle')?.textContent || '',
  };
})()`)

await load('/index.html?mv-proof=1')
await new Promise(r => setTimeout(r, 500))
const others = await evalIn(`(() => {
  const root = document.getElementById('mv-react')?.shadowRoot;
  const read = slot => {
    const el = root?.querySelector('[data-slot="' + slot + '"]');
    if (!el) return { present: false };
    const cs = getComputedStyle(el);
    return { present: true, inShadow: root.contains(el), background: cs.backgroundColor, color: cs.color, inDocument: !!document.querySelector('[data-slot="' + slot + '"]') };
  };
  return { menu: read('menu-content'), popover: read('popover-content'), dialog: read('dialog-content') };
})()`)

const behavior = await evalIn(`(async () => {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const host = document.getElementById('mv-react');
  const root = () => host.shadowRoot;
  const open = () => !!root().querySelector('#paletteRoot[open]');
  const bodyBefore = getComputedStyle(document.body).paddingRight;
  const composer = document.getElementById('composer');
  document.getElementById('composeBtn').click();
  for (let i = 0; i < 100 && composer.hidden; i++) await sleep(20);
  if (composer.hidden) throw Error('Composer did not open');
  document.getElementById('cBody').focus();
  document.getElementById('cBody').dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true, composed: true }));
  await sleep(50);
  const composerLink = !open() && composer.shadowRoot.querySelector('[data-cmd="link"]').ariaExpanded === 'true';
  if (composerLink) composer.shadowRoot.querySelector('[data-cmd="link"]').click();
  const field = composer.shadowRoot.getElementById('cTo');
  field.focus();
  field.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true, composed: true }));
  await sleep(50);
  const composerField = !open();
  const bodySlot = document.getElementById('cBody');
  const bodyInLight = bodySlot && !bodySlot.getRootNode().host && bodySlot.slot === 'body';
  composer.shadowRoot.getElementById('cClose').click();
  document.getElementById('search').focus();
  document.getElementById('search').dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true }));
  await sleep(80);
  const fromSearch = open();
  const input = root().querySelector('input');
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  set.call(input, 'inbox');
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await sleep(30);
  const labels = [...root().querySelectorAll('#mv-commands [role="option"]')].map(el => el.textContent);
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await sleep(80);
  const closed = !open();
  document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'P', shiftKey: true, metaKey: true, bubbles: true }));
  await sleep(80);
  const fromShiftP = open();
  const bodyWhileOpen = getComputedStyle(document.body).paddingRight;
  window.mailview.closePalette();
  localStorage.setItem('prefs', JSON.stringify({ theme: 'light' }));
  return { composerLink, composerField, bodyInLight, fromSearch, labels, closed, fromShiftP, bodyBefore, bodyWhileOpen };
})()`)

await evalIn(`window.mailview.togglePalette()`)
await new Promise(r => setTimeout(r, 150))
await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 })
await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 })
await new Promise(r => setTimeout(r, 150))
const trustedEsc = await evalIn(`!document.getElementById('mv-react').shadowRoot.querySelector('#paletteRoot[open]')`)
await evalIn(`window.mailview.togglePalette()`)
await new Promise(r => setTimeout(r, 150))
await call('Input.dispatchMouseEvent', { type: 'mousePressed', x: 8, y: 8, button: 'left', clickCount: 1 })
await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 8, y: 8, button: 'left', clickCount: 1 })
await new Promise(r => setTimeout(r, 200))
const outsideClick = await evalIn(`!document.getElementById('mv-react').shadowRoot.querySelector('#paletteRoot[open]')`)

await load('/index.html')
await evalIn(`localStorage.setItem('prefs', JSON.stringify({ theme: 'light' }))`)
await load('/index.html')
await new Promise(r => setTimeout(r, 300))
await evalIn(`window.mailview.togglePalette()`)
await new Promise(r => setTimeout(r, 200))
const light = await evalIn(`(() => {
  const root = document.getElementById('mv-react').shadowRoot;
  const theme = root.querySelector('[data-theme]')?.getAttribute('data-theme');
  const dialog = root.querySelector('#paletteRoot[open]');
  const cs = dialog ? getComputedStyle(dialog) : null;
  return { theme, background: cs?.backgroundColor || '', color: cs?.color || '' };
})()`)

// A map or an SVG link must ask just like an ordinary link, even while an
// allowed picture is still loading and when the native web view reports it.
async function readerChecks() {
  const frame = () => document.querySelector('#thread iframe[data-from]')
  const old = frame()
  document.querySelector('#thread [data-img="once"]')?.click()
  for (let i = 0; i < 100; i++) {
    const f = frame(), doc = f?.contentDocument
    if (f && f !== old && !f.inert && doc?.readyState === 'interactive' && doc.querySelector('img')?.complete === false) break
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  const f = frame(), doc = f?.contentDocument
  if (!f || f === old || f.inert || doc?.readyState !== 'interactive' || doc.querySelector('img')?.complete !== false) return { pendingPicture: false }
  const results = {
    pendingPicture: true,
    noHints: !doc.querySelector('link, meta[http-equiv][content="on"]') &&
      !!doc.querySelector('meta[http-equiv="x-dns-prefetch-control"][content="off"]'),
    designed: getComputedStyle(doc.querySelector('#plain')).fontWeight === '700',
  }
  function check(url) {
    const cancel = document.querySelector('#linkAsk [data-la="no"]')
    const asked = document.querySelector('#laUrl')?.textContent === url && cancel === document.activeElement
    cancel?.click()
    return asked
  }
  for (const id of ['plain', 'area', 'svg', 'svgHref']) {
    const el = doc.getElementById(id)
    const url = el.getAttribute('href') || el.getAttribute('xlink:href')
    const click = new MouseEvent('click', { bubbles: true, cancelable: true })
    el.dispatchEvent(click)
    results[id] = click.defaultPrevented && check(url)
    window.readerProof.emit('link-new-window', url)
    results[`${id}Native`] = check(url)
  }
  window.readerProof.emit('link-new-window', `${location.origin}/unmatched`)
  results.noUnapprovedOpen = window.readerProof.opened.length === 0
  return results
}

await load('/index.html?reader-proof=1')
const reader = await evalIn(`(${readerChecks})()`)
console.log(JSON.stringify({
  reader,
  scopedDiff,
  leakBytes: leak.bytes,
  leakHasPreflight: leak.hasPreflight,
  leakDiffCount: leakDiff.length,
  leakSample: leakDiff.slice(0, 12),
  portal,
  others,
  headStylesBefore: before.headStyles,
  headStylesScoped: scoped.headStyles,
  behavior,
  trustedEsc,
  outsideClick,
  light,
}, null, 2))

ws.close()
await chrome.close()
server.close()
process.exit(scopedDiff.length === 0 && portal.dialogInShadow && !portal.dialogInDocument && behavior.bodyInLight && Object.values(reader).every(Boolean) ? 0 : 1)
