// node web/proof/phone.mjs [--port 8788] [--capture /tmp/mv-phone-after]
// Real UI and touch input. The only bridge is this local fixture; no Gmail or Tauri.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import path from 'node:path'
import { launchChrome } from './chrome.mjs'

function fixture() {
  const accounts = ['me@example.com', 'studio@example.test'].map(email => ({ email }))
  const subjects = ['Plans for the workshop', 'Review the latest proofs', 'Wednesday lunch', 'Print samples are ready', 'Tuesday’s notes', 'Room for one more?', 'Another date for the tour']
  const people = ['Alex Kim', 'Rae Taylor', 'Theo Adams', 'River Press', 'Sam Wright', 'Remy Hill', 'Mae Chan']
  const snippets = ['Can you bring the floor plan? I’ll bring the markers.', 'I made two changes on page four.', 'How does noon sound?', 'Pick up the samples after three.', 'The notes and slides are ready.', 'Can I bring a guest on Friday?', 'Monday works for us too.']
  const row = i => ({ id: `t${i}`, account: accounts[i % 2].email, from: people[i % 7], subject: subjects[i % 7], snippet: snippets[i % 7],
    count: i === 1 ? 3 : 1, date: Date.now() - 60000 * (4 + i * 32), labels: i % 4 < 2 ? ['INBOX', 'UNREAD'] : ['INBOX'] })
  const rows = Array.from({ length: 440 }, (_, i) => row(i))
  const listeners = {}, calls = [], fail = new Set()
  const queue = new Map(), sent = new Map(), byId = new Map()
  let sid = 0
  function stub(cmd, args) {
    const r = rows.find(x => x.id === args.id)
    switch (cmd) {
      case 'get_accounts': return accounts
      case 'get_settings': case 'thread_notify_list': return {}
      case 'splits': return ['Receipts']
      case 'list_labels': return [{ id: 'l1', name: 'Receipts' }]
      case 'list': return rows.filter(x => (args.view !== 'inbox' || x.labels.includes('INBOX')) && (args.account === 'all' || x.account === args.account))
      case 'search_local': return rows.slice(0, 4)
      case 'thread': return { id: r.id, account: r.account, messages: Array.from({ length: r.count }, (_, i) => ({
        id: `${r.id}-${i}`, messageId: `<m${i}@example.test>`, from: r.arrival && i === r.count - 1 ? r.arrival : `${r.from} <sender@example.test>`, to: r.account,
        cc: r.id === 't1' ? 'guest@example.com' : '', date: r.date + i * 1000, subject: r.subject, snippet: r.snippet,
        labelIds: i === r.count - 1 ? r.labels : [], attachments: [], html: `<p>Hi,</p><p>${r.snippet}</p><p>Thanks,<br>${r.from}</p><p>Version ${i}</p>`,
      })) }
      case 'modify': r.labels = [...new Set([...r.labels.filter(l => !args.remove.includes(l)), ...args.add])]; return
      case 'send_as': return [{ account: args.account, email: args.account, name: 'Me', isDefault: true, signature: F.sig || '', replySignature: F.sig || '' }]
      case 'save_draft': return { draftId: 'draft' }
      case 'send': {
        const { req, delayMs } = args, { sendId } = req
        if (!sendId || delayMs !== 5000) throw Error('Send did not use the queue')
        if (sent.has(sendId)) return { alreadySent: true, sendId, same: sent.get(sendId) === req.html }
        if (fail.delete('cancelled')) return { cancelled: true, sid: ++sid, sendId, token: `remote-${sid}`, prior: F.cancelPrior }
        const row = { sid: queue.get(sendId)?.sid || ++sid, sendId, req, at: Date.now() + delayMs }
        queue.set(sendId, row)
        byId.set(sendId, row.sid)
        if (fail.delete('lost')) {
          sent.set(sendId, req.html); queue.delete(sendId)
          throw Error('Lost answer')
        }
        if (fail.delete('held')) { row.state = 'held'; row.at = Date.now() }
        if (fail.delete('offline')) { row.state = 'retrying'; row.at = Date.now() }
        if (fail.delete('taken')) row.state = 'taken'
        if (fail.delete('changed')) { row.state = 'waiting'; row.sid++ }
        if (!row.state) setTimeout(() => {
          if (queue.get(sendId) === row) { sent.set(sendId, req.html); queue.delete(sendId) }
        }, delayMs)
        // Host clock is behind the page. Only left describes the Undo window.
        return { sid: byId.get(sendId), at: row.at - 60000, left: row.state ? 0 : delayMs, sendId }
      }
      case 'send_status': {
        const row = queue.get(args.sendId)
        if (sent.has(args.sendId)) return { state: 'sent', sid: byId.get(args.sendId) }
        if (!row) return { state: 'unknown' }
        return { state: row.state || 'waiting', sid: row.sid, error: row.state === 'held' ? 'Invalid address' : null }
      }
      case 'cancel_scheduled': {
        const row = [...queue.values()].find(r => r.sid === args.sid)
        if (!row || !args.local) throw Error('Unknown send')
        if (fail.delete('claimed')) { row.state = 'sending'; throw Error('It is being sent now.') }
        queue.delete(row.sendId)
        const copy = structuredClone(row.req)
        copy.replaces = [...(copy.replaces || []), `take-${row.sid}`]
        if (row.state === 'held') copy.prior = { at: 10, print: 'prior-print', account: row.req.account }
        if (fail.delete('missing-quote')) copy.meta.quoteId = 'removed'
        return copy
      }
      case 'chat_status': return accounts.map(({ email }) => ({ email, chat: true, full: true }))
      case 'chat_list': return rows.slice(0, 7).map(r => ({ account: r.account, name: r.id, source: 'gchat', title: r.from, preview: r.snippet, active: r.date, unread: r.labels.includes('UNREAD') }))
      case 'pending_ops': return 0
      case 'sync_now': setTimeout(() => emit('status', { ok: true, account: accounts[0].email }), 50); return
      default: return []
    }
  }
  const emit = (k, payload) => Promise.all((listeners[k] || []).map(fn => fn({ payload })))
  const invoke = async (cmd, args = {}) => {
    const request = { cmd, args, at: performance.now() }
    calls.push(request)
    await new Promise(resolve => setTimeout(resolve, 150))
    request.ready = performance.now()
    if (cmd === 'send' && fail.delete(cmd)) throw Error('Unknown account')
    if (fail.delete(cmd) || fail.delete(`${cmd}:${args.id}`)) throw new Error(`Could not load ${cmd}`)
    return structuredClone(stub(cmd, args))
  }
  window.__TAURI__ = { core: { invoke }, event: { async listen(k, fn) { (listeners[k] ||= []).push(fn); return () => {} } } }
  window.MAILVIEW_REMOTE = true
  window.MAILVIEW_NET = { online: true, onChange(fn) { this.update = on => { this.online = on; fn(on) } } }
  const q = new URLSearchParams(location.search)
  if (q.has('fail')) fail.add(q.get('fail'))
  localStorage.setItem('prefs', JSON.stringify({ theme: q.get('theme'), grammar: 'off' }))
  window.F = { rows, calls, emit, fail, queue, sent, add() { rows.unshift({ ...row(0), id: 'fresh' }) }, count: cmd => calls.filter(c => c.cmd === cmd).length }
  const first = new MutationObserver(() => {
    if (!document.querySelector('.row')) return
    first.disconnect()
    requestAnimationFrame(() => requestAnimationFrame(() => { F.paint = performance.now() }))
  })
  first.observe(document, { childList: true, subtree: true })
}

const arg = k => process.argv.includes(k) ? process.argv[process.argv.indexOf(k) + 1] : null
const port = Number(arg('--port') || 8788), capture = arg('--capture'), debugPort = port + 1500
const ui = path.resolve(import.meta.dirname, '../../ui')
let dropComposer = 1 // The early background load of the composer fails, like a phone between networks.
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost')
  if (url.pathname.endsWith('mailview-ui.js') && dropComposer-- > 0) return res.writeHead(503).end()
  const file = path.join(ui, url.pathname === '/' ? 'index.html' : url.pathname)
  const types = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.ttf': 'font/ttf' }
  try {
    if (!file.startsWith(ui + path.sep)) throw new Error()
    const data = url.pathname === '/remote.js' ? `(${fixture})()` : await readFile(file)
    res.writeHead(200, { 'content-type': types[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' }).end(data)
  } catch { res.writeHead(404).end() }
})
await new Promise(resolve => server.listen(port, '127.0.0.1', resolve))
const chrome = await launchChrome({ debugPort, args: ['--window-size=900,1060'] })
try {
  let page
  for (let i = 0; !page && i < 400; i++) {
    const tabs = await fetch(`http://127.0.0.1:${debugPort}/json/list`).then(r => r.json()).catch(() => [])
    page = tabs.find(t => t.type === 'page')
    if (!page) await sleep(50)
  }
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise(resolve => { ws.onopen = resolve })
  let seq = 0
  const pending = new Map(), errors = []
  ws.onmessage = e => {
    const m = JSON.parse(e.data)
    if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text)
    if (pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) }
  }
  // No answer in 20 s is a failure with a name, not a script that waits for ever.
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq
    const late = setTimeout(() => reject(Error(`No answer from the browser: ${method} ${JSON.stringify(params).slice(0, 300)}`)), 20_000)
    pending.set(id, m => { clearTimeout(late); if (m.error) reject(Error(m.error.message)); else resolve(m.result) })
    ws.send(JSON.stringify({ id, method, params }))
  })
  const ev = async expression => {
    const r = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description || expression)
    return r.result.value
  }
  const wait = async (expr, ms = 3000) => {
    const end = Date.now() + ms
    while (Date.now() < end) { if (await ev(expr)) return; await sleep(30) }
    const state = await ev(`JSON.stringify({ body: document.body.className, toast: toast.hidden ? "" : toast.innerHTML, rows: document.querySelectorAll(".row").length, scroll: list.scrollTop, focus: document.activeElement?.id, calls: window.F?.calls.slice(-10).map(c => c.cmd + (c.ready ? "" : " (open)") + JSON.stringify(c.args).slice(0, 80)) }, null, 1)`).catch(String)
    throw Error(`Timed out: ${expr}\n${state}\n${errors.join("\n")}`)
  }
  const check = async (label, expr) => { assert.ok(await ev(expr), `${label}: ${expr}`); console.log('PASS', label) }
  const touch = (type, x, y) => call('Input.dispatchTouchEvent', { type, touchPoints: x == null ? [] : [{ x, y }] })
  const end = () => touch('touchEnd')
  const drag = async (x, y, dx, dy, hold = false) => {
    await touch('touchStart', x, y)
    for (let i = 1; i <= 6; i++) { await touch('touchMove', x + dx * i / 6, y + dy * i / 6); await sleep(17) }
    if (!hold) { await end(); await sleep(600) } // Chrome on Linux drops a tap that comes sooner after a swipe than a finger can.
  }
  const el = s => `${s.startsWith('@') ? 'composer.shadowRoot' : 'document'}.querySelector(${JSON.stringify(s.replace(/^@/, ''))})`
  const tap = async (s, hold = 0) => {
    await wait(`${el(s)}?.getClientRects().length`)
    const [x, y] = await ev(`(async () => {
      const b = ${el(s)};
      // Measure after the enclosing drawer or sheet finishes moving.
      for (let a = b; a; a = a.parentElement || a.getRootNode().host) {
        const moves = a.getAnimations().filter(m => m.effect.getKeyframes().some(f => f.transform));
        if (moves.length) await Promise.allSettled(moves.map(m => m.finished));
      }
      b.scrollIntoView({ block: 'nearest', behavior: 'instant' });
      // In particular, wait for Chrome to commit the hit-test region of the
      // new Undo button after a swipe, even if the toast was already visible.
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      const r = b.getBoundingClientRect(), x = r.x + r.width/2, y = r.y + r.height/2
      if (b.matches('button') && !b.contains(b.getRootNode().elementFromPoint(x, y))) {
        throw Error('Covered button: ' + b.outerHTML.slice(0, 100))
      }
      return [x, y]
    })()`)
    await touch('touchStart', x, y); await sleep(hold || 45); await end(); await sleep(45)
  }
  const type = async (s, text) => { await tap(s); await call('Input.insertText', { text }) }
  const back = async expr => {
    await ev('history.back()'); await wait(`!!window.F && (${expr})`)
    assert.equal(await ev('location.href'), current)
  }
  let current, prefix
  const open = async (width = 390, theme = 'night', fail = '') => {
    prefix = `${theme}-${width}`
    await call('Emulation.setDeviceMetricsOverride', { width, height: width === 320 ? 568 : 844, deviceScaleFactor: 1, mobile: true })
    current = `http://127.0.0.1:${port}/?theme=${theme}&size=${width}${fail ? `&fail=${fail}` : ''}`
    const loaded = new Promise(resolve => { const handler = e => { if (JSON.parse(e.data).method === 'Page.loadEventFired') { ws.removeEventListener('message', handler); resolve() } }; ws.addEventListener('message', handler) })
    // A sheet that closes goes back in history, and that can cancel this navigation: ask again.
    let to
    for (let i = 0; i < 5 && (!to || to.errorText === 'net::ERR_ABORTED'); i++) { if (to) await sleep(200); to = await call('Page.navigate', { url: current }) }
    assert.equal(to.errorText, undefined, `The page did not load: ${to.errorText}`)
    await loaded
    if (['list', 'get_accounts'].includes(fail)) await wait('document.querySelector("#empty button")')
    else await wait('window.F?.paint')
  }
  const shot = async name => {
    if (!capture) return
    await ev('document.fonts.ready.then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))))')
    const img = await call('Page.captureScreenshot', { format: 'png' })
    await writeFile(path.join(capture, `${prefix}-${name}.png`), Buffer.from(img.data, 'base64'))
  }
  await call('Runtime.enable'); await call('Page.enable'); await call('Page.bringToFront')
  await call('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 })
  if (capture) await mkdir(capture, { recursive: true })
  await open()
  console.log('First list paint (ms)', await ev('F.paint'))
  await sleep(1800)
  await check('list marks nothing read', `!F.count('modify') && !thread.querySelector('iframe') && !list.querySelector('.sel')`)
  await check('parallel startup', `Math.max(...F.calls.filter(c => ['get_accounts','get_settings','splits','thread_notify_list','list'].includes(c.cmd)).map(c => c.at)) < F.calls[0].at + 150`)
  await ev('list.scrollTop = 3000'); await sleep(60)
  await ev(`F.writes = 0; new MutationObserver(ms => F.writes += ms.length).observe(document.body,{childList:true,attributes:true,characterData:true,subtree:true}); F.anchor = document.elementFromPoint(100,210).closest('.row'); F.top = F.anchor.getBoundingClientRect().top`)
  await sleep(300) // Let the scroll settle before timing the reload.
  const reload = () => ev(`(async () => {
    const start = performance.now()
    await F.emit('changed')
    const done = performance.now(), listCall = F.calls.findLast(c => c.cmd === 'list')
    return { total: Math.round(done - start), afterListLatency: Math.round(done - listCall.ready) }
  })()`)
  console.log('Unchanged reload (ms)', await reload())
  await check('scroll kept and no writes', 'F.writes === 0 && list.scrollTop === 3000')
  await ev('F.add()'); console.log('One new row (ms)', await reload())
  await check('same anchor after insert', `F.anchor.isConnected && Math.abs(F.anchor.getBoundingClientRect().top - F.top) <= 1 && [...list.querySelectorAll('.row')].every(e => F.rows[e.dataset.i].id===e.row.id)`)
  // Window edges. A row that is fully under the sticky header is not the reader's place.
  await ev(`list.scrollTop = 0`); await sleep(60)
  const under = await ev(`(async () => {
    const y = list.getBoundingClientRect().top, group = list.querySelector('.grp').offsetHeight
    const target = [...list.querySelectorAll('.row')].find(r => +r.dataset.i === 6)
    list.scrollTop = target.getBoundingClientRect().top - y - group + 1
    await new Promise(r => setTimeout(r, 60))
    const top = target.getBoundingClientRect().top
    const [gone] = F.rows.splice(5, 1)
    await F.emit('changed')
    const moved = list.querySelector('.row[data-i="5"]').getBoundingClientRect().top - top
    F.rows.splice(5, 0, gone); await F.emit('changed')
    return moved
  })()`)
  assert.ok(Math.abs(under) <= 1, `a row under the header left: moved ${under}px`)
  await ev('list.scrollTop = 0'); await sleep(60)
  await ev(`F.held = list.querySelector('.row[data-i="3"] .av'); F.held.focus({ preventScroll: true }); list.scrollTop = 9000`); await sleep(60)
  await check('focus stays on a row that scrolled away', 'document.activeElement === F.held && F.held.isConnected')
  await ev(`(async () => {
    list.scrollTop = 1e6
    await new Promise(r => setTimeout(r, 60))
    const rest = F.rows.splice(100)
    await F.emit('changed')
    const { left, top } = list.getBoundingClientRect()
    F.blank = !document.elementFromPoint(left + 100, top + 200)?.closest('.row')
    F.rows.push(...rest); await F.emit('changed')
  })()`)
  await check('a much shorter list is not blank', '!F.blank')
  await ev('document.activeElement.blur(); list.scrollTop = 0'); await sleep(60)
  await ev(`(async () => {
    const real = Date, day = 864e5
    window.Date = class extends real { constructor(...a) { if (a.length) super(...a); else super(real.now() + day) } static now() { return real.now() + day } }
    list.scrollTop = 500; await new Promise(r => setTimeout(r, 60)); list.scrollTop = 0; await new Promise(r => setTimeout(r, 60))
    F.header = list.querySelector('.grp').textContent
    window.Date = real; await F.emit('changed')
  })()`)
  await check('scrolling after midnight renames Today', `F.header !== 'Today' && list.querySelector('.grp').textContent !== F.header`)
  await ev('list.scrollTop=0'); await sleep(60)
  const reading = `document.body.classList.contains('reading')`, frame = `thread.querySelector('iframe')`
  await tap('.row .subj'); await wait(frame); await wait(`F.count('modify')===1`); await sleep(170)
  await check('opened row marked read', `F.calls.some(c=>c.cmd==='modify' && c.args.id==='fresh' && c.args.remove.includes('UNREAD'))`)
  await ev(`F.frame = ${frame}; F.rows[0].labels.push('l1')`); await reload(); await wait('tLabels.textContent.includes("Receipts")')
  await check('label-only refresh kept iframe', `${frame}===F.frame`)
  await ev('F.rows[0].count++'); await reload(); await wait(`thread.querySelectorAll('.msg').length===2`)
  const more = `document.querySelector('[role="menu"][aria-label="Conversation actions"] [data-menu]')`
  await tap('#phoneMore'); await wait(more); await back(`!${more} && ${reading}`)
  await type('#qrBody', 'Half a reply'); await ev(`F.gone = F.rows.shift()`); await reload()
  await check('a mail that left the list stays open', `${reading} && qrBody.value==='Half a reply' && +list.querySelector('.row')?.ariaSetSize===441`)
  await ev('document.activeElement.blur()'); await back('!' + reading)
  await check('and leaves the list with Back', `+list.querySelector('.row')?.ariaSetSize===440`)
  await ev('F.rows.unshift(F.gone)'); await reload(); await tap('.row .subj'); await wait(frame)
  await check('Back kept the quick reply text', `qrBody.value==='Half a reply'`)
  await ev(`qrBody.value=''; qrBody.dispatchEvent(new Event('input'))`); await back('!' + reading)
  // A group mail: Reply (not all) must stay Reply after Back, and a slow composer must not move the text to another mail.
  await tap('.row[data-i="2"] .subj'); await wait(`${frame} && qrMode.value==='replyAll'`)
  await ev(`qrMode.value='reply'; qrMode.dispatchEvent(new Event('change'))`); await type('#qrBody', 'Only for you')
  await ev('document.activeElement.blur()'); await back('!' + reading)
  await tap('.row[data-i="2"] .subj'); await wait(`${frame} && qrWho.textContent`)
  await check('Back kept Reply, not Reply all', `qrBody.value==='Only for you' && qrMode.value==='reply' && !qrWho.textContent.includes('guest')`)
  await ev(`qrBody.value=''; qrBody.dispatchEvent(new Event('input'))`); await back('!' + reading)
  // The Labels sheet of a selection that a refresh removed must not act on the next row.
  await tap('#list [data-i="0"] [data-key="x"]'); await tap('#phoneActions [data-pact=labels]'); await wait('!labels.hidden')
  await ev('F.gone = F.rows.shift()'); await reload(); await check('sheet closed with its selection', `labels.hidden && !document.querySelector('.picked')`)
  await ev('F.rows.unshift(F.gone)'); await reload()
  await tap('#titleMenu'); await wait('titleMenu.ariaExpanded==="true"'); await back(`titleMenu.ariaExpanded==="false" && !document.querySelector('[role="menu"][aria-label="Inboxes"]')`)
  await tap('#sideBtn'); await wait('sideBtn.ariaExpanded==="true"'); await back(`!document.body.classList.contains('side-open')`)
  assert.ok(dropComposer < 1, 'the early load failed'); await tap('#composeFab'); await wait('!composer.hidden'); await type('@#cTo', 'draft@example.com'); await back('composer.hidden')
  await check('Back saved draft', `F.calls.some(c=>c.cmd==='save_draft' && c.args.req.to==='draft@example.com')`)
  await sleep(200)
  await tap('#composeFab'); await tap('@#cCopies'); await type('@#cCc', 'copy@example.org')
  await ev(`F.fail.add('save_draft')`)
  await tap('@#cClose')
  await wait(`!composer.hidden && ${el('@.draft-status')}.textContent.includes('Not saved')`)
  await check('a failed Close keeps the only address', `${el('@#cCc')}.value==='copy@example.org'`)
  await tap('@.draft-status button')
  await wait(`${el('@.draft-status')}.textContent.includes('Saved')`)
  await tap('@#cClose'); await wait('composer.hidden')
  await check('Retry saved a Cc-only draft', `F.calls.findLast(c=>c.cmd==='save_draft').args.req.cc==='copy@example.org'`)
  const y = await ev(`Math.ceil(list.querySelector('.row').getBoundingClientRect().top+45)`)
  await drag(80, y, 215, 1); await wait(`F.calls.some(c=>c.cmd==='modify' && c.args.id==='fresh' && c.args.remove.includes('INBOX'))`)
  await tap('#toast [data-undo]'); await wait(`+list.querySelector('.row')?.ariaSetSize===441`)
  await check('swipe Done + Undo', `F.rows[0].labels.includes('INBOX') && !${reading}`)
  const snoozeClosed = `document.getElementById('when').hidden`
  await drag(270, y, -200, 1); await wait('!' + snoozeClosed); await check('swipe Snooze without keyboard', `document.activeElement!==wInput`); await back(snoozeClosed)
  await ev(`F.n = F.count('modify')`)
  await drag(100, y, 28, 1); await wait(`getComputedStyle(list.querySelector('.row')).transform==='none' && swipeHint.hidden`)
  await check('short swipe snapped back', `F.n===F.count('modify') && !${reading} && list.querySelector('.row').getBoundingClientRect().left===0`)
  await drag(15, y, 235, 0)
  await check('edge start ignored', `F.n===F.count('modify') && !${reading} && swipeHint.hidden`)
  await drag(110, y + 115, 4, -130); await wait('list.scrollTop>0'); await sleep(500)
  await check('vertical scroll wins', `F.n===F.count('modify') && !${reading}`)
  for (let still = 0; still < 8; still++) if (await ev('list.scrollTop !== 0 && (list.scrollTop = 0, true)')) still = 0; else await sleep(40) // A fling can still coast.
  await tap('.row .av'); await tap('.row[data-i="1"] .subj'); await tap('[data-pact=done]')
  await check('multi-select Done', `F.count('modify')===F.n+2 && +list.querySelector('.row')?.ariaSetSize===439 && !${reading}`)
  await wait('list.scrollTop===0 && phoneActions.hidden && F.calls.filter(c=>c.cmd==="modify").every(c=>c.ready)')
  const syncs = await ev(`F.count('sync_now')`)
  await drag(120, y, 5, 150); await wait(`F.count('sync_now')>${syncs}`); await wait(`phoneSync.textContent.includes('Synced')`)
  await ev('MAILVIEW_NET.update(false)'); await check('pull to refresh and offline state', `phoneSync.textContent.includes('Offline')`); await ev('MAILVIEW_NET.update(true)')
  await tap('#composeFab'); await wait('!composer.hidden'); await check('Cc collapsed', `!${el('@#cCc')}.offsetHeight`)
  await type('@#cTo', 'reader@example.com'); await tap('@#cCopies'); await type('@#cCc', 'cc@example.test'); await type('@#cSubject', 'Paper order'); await type('#cBody', 'Please send two samples.')
  await tap('@#cSend'); await wait('composer.hidden'); await wait(`F.count('send')`, 6000); await sleep(200)
  await check('one stub send, correct request', `F.count('send')===1 && F.calls.some(({cmd,args:{req:r}})=>cmd==='send' && r.from==='me@example.com' && r.to==='reader@example.com' && r.cc==='cc@example.test' && !r.bcc && r.subject==='Paper order' && r.meta.text==='Please send two samples.' && r.html.includes(r.meta.text))`)
  const sendId = `F.calls.findLast(c=>c.cmd==='send').args.req.sendId`
  const toastText = 'document.getElementById("toast").textContent'
  await ev(`F.original = ${sendId}`)
  await tap('#composeFab'); await check('new composer waits for Undo', `composer.hidden && F.queue.size===1`)
  await tap('#undoBtn'); await wait('!composer.hidden')
  await check('Undo takes the message back', `!F.queue.size && !F.sent.size && ${el('@#cSubject')}.value==='Paper order' && cBody.textContent.includes('two samples')`)
  await ev(`F.fail.add('held')`); await tap('@#cSend'); await tap('#openHeld'); await wait('!composer.hidden')
  await check('held → Open restores the request', `${sendId}===F.original && !F.queue.size && ${el('@#cTo')}.value==='reader@example.com' && cBody.textContent.includes('two samples')`)
  const retrySend = async () => {
    const before = await ev(`F.count('send')`)
    await tap('@#cSend')
    await wait(`document.querySelector('#askBox #askTitle')?.textContent.includes('Send again')`)
    await check('a prior attempt needs explicit confirmation', `F.count('send')===${before}`)
    await tap('#askBox [data-ask="yes"]')
  }
  await ev(`F.fail.add('send')`); await retrySend(); await wait(`!composer.hidden && ${toastText}.includes('Could not send your message. Check the sending address.')`)
  await check('Undo and Open keep both take tokens and the prior attempt', `F.calls.filter(c=>c.cmd==='send')[1].args.req.replaces.join()==='take-1' && F.calls.findLast(c=>c.cmd==='send').args.req.replaces.join()==='take-1,take-2' && F.calls.findLast(c=>c.cmd==='send').args.req.prior.print==='prior-print'`)
  await type('#cBody', 'Version B')
  const lostAnswer = `!composer.hidden && !!document.querySelector('#toast[data-error]:not([hidden]) #toastDetails') && ${toastText}.includes('Send again')`
  await ev(`F.fail.add('lost')`); await retrySend(); await wait(lostAnswer)
  await tap('@#cSend'); await wait(`composer.hidden && ${toastText}.includes('Sent from')`)
  await check('A never arrived, B lost its answer, retrying B sends once', `F.sent.size===1 && ${sendId}===F.original && F.sent.get(F.original).includes('Version B') && !F.queue.size`)
  await tap('#composeFab'); await type('@#cTo', 'another@example.com'); await type('#cBody', 'First')
  await ev(`F.fail.add('lost')`); await tap('@#cSend'); await wait(lostAnswer)
  await type('#cBody', 'Changed'); await tap('@#cSend'); await wait(`!composer.hidden && ${toastText}.includes('The first version was sent')`)
  await check('sent first version keeps edits', `cBody.textContent.includes('Changed') && F.sent.size===2 && !F.queue.size`)
  await tap('@#cSend'); await wait(`composer.hidden && ${toastText}.includes('Sent from')`, 7000)
  await check('explicit send of changed version has a fresh ID', `F.sent.size===3 && !F.queue.size && F.count('send_status')>=2`)
  await tap('#composeFab'); await type('@#cTo', 'race@example.com')
  await ev(`F.fail.add('claimed')`); await tap('@#cSend'); await tap('#undoBtn')
  await wait(`${toastText}.includes('being sent now')`)
  await check('Undo lost the claim race', `composer.hidden && F.queue.size===1`)
  await tap('#composeFab'); await type('@#cTo', 'offline@example.com')
  await ev(`F.fail.add('offline')`); await tap('@#cSend'); await wait(`${toastText}.includes('No connection')`)
  await check('can compose during delivery, offline mail waits', `composer.hidden && [...F.queue.values()].some(row=>row.state==='retrying')`)
  await check('no implicit read after archive', `F.n+2===F.count('modify')`)
  for (const v of ['starred','snoozed','scheduled','waiting','drafts','sent','done','all','inbox']) {
    await tap('#sideBtn'); await tap(`#phoneViews [data-view=${v}]`); await sleep(180)
    await check(`menu: ${v}`, `document.querySelector('#phoneViews [data-view=${v}]').ariaCurrent==='true' && !document.body.classList.contains('side-open')`)
  }
  await open()
  await tap('.row[data-i="1"] .subj'); await tap('#thread [data-i="0"] [data-msg-menu]'); await tap('[data-mreply="reply:0"]')
  await type('#cBody', 'Answer to the first one')
  await ev(`F.fail.add('held')`); await tap('@#cSend'); await tap('#openHeld'); await wait('!composer.hidden')
  await ev(`F.fail.add('held'); F.fail.add('missing-quote')`); await retrySend(); await tap('#openHeld'); await wait('!composer.hidden')
  await check('Open keeps the chosen earlier message', `F.calls.filter(c=>c.cmd==='send').every(({args:{req}})=>req.meta.quoteId==='t1-0' && req.inReplyTo==='<m0@example.test>' && req.html.includes('Version 0') && !req.html.includes('Version 2'))`)
  await check('missing original opens the full saved quote as raw', `cBody.textContent.includes('Answer to the first one') && cBody.textContent.includes('Version 0') && !cBody.textContent.includes('Version 2')`)
  for (const at of [11, null, 9]) {
    await ev(`F.cancelPrior = ${at} && { at: ${at}, print: 'remote', account: 'me@example.com' }; F.fail.add('cancelled')`)
    await retrySend(); await wait(`!composer.hidden && ${toastText}.includes('cancelled on another device')`)
  }
  await ev(`F.fail.add('changed')`); await retrySend(); await wait(`composer.hidden && ${toastText}.includes('changed on another device')`)
  await check('cancellation accumulates tokens and keeps the newest attempt', `F.calls.findLast(c=>c.cmd==='send').args.req.replaces.join()==='take-1,take-2,remote-3,remote-4,remote-5' && F.calls.findLast(c=>c.cmd==='send').args.req.prior.at===11`)
  await tap('#backBtn'); await wait('!' + reading)
  await tap('#composeFab'); await wait('!composer.hidden')
  await check('new message opens with To visible after the send changed', `${el('@#cTo')}.offsetHeight && !${el('@#cTo')}.value`)
  await type('@#cTo', 'taken@example.com')
  await ev(`F.fail.add('taken')`); await tap('@#cSend'); await wait(`composer.hidden && ${toastText}.includes('cancelled on another device')`)
  console.log('PASS cancelled replay reopens, changed and taken dismiss Sending')
  // Drafts made outside Mailview: the quoted mail stays out of the text and goes below the signature.
  await open(390, 'night')
  await ev(`F.sig = '<b>Me · Studio</b>'`)
  const quote = '<div class="gmail_quote"><div class="gmail_attr">On Tue, Pat wrote:<br></div><blockquote class="gmail_quote">Old mail<img src="cid:logo@x"></blockquote></div>'
  const drafts = {
    gog: { draftHtml: `<div>My answer</div><br>${quote}`, text: 'My answer Old mail', atts: [{ id: 'a1', messageId: 'd', filename: 'logo.png', mimeType: 'image/png', contentId: 'logo@x' }, { id: 'a2', messageId: 'd', filename: 'plan.pdf', mimeType: 'application/pdf', contentId: null }] },
    gmailSignBelow: { draftHtml: `<div>My answer</div><br>${quote}<br><span class="gmail_signature_prefix">-- </span><div class="gmail_signature"><b>Me · Studio</b></div>`, text: 'x' },
    apple: { draftHtml: '<div>My answer<br><br><div>On 22 Dec 2026, at 09:00, Pat &lt;pat@example.com&gt; wrote:</div><br><blockquote type="cite">Old mail</blockquote></div>', text: 'x' },
    outlook: { draftHtml: '<style>p{color:red}</style><div>My answer</div><div id="appendonsend"></div><hr><div id="divRplyFwdMsg">From: Pat</div><div>Old mail</div>', text: 'x' },
    plain: { draftHtml: null, text: 'My answer\n\nOn Tue, 22 Dec 2026 at 09:00, Pat\n<pat@example.com> wrote:\n> Old mail\n>\n> Bye' },
    forward: { draftHtml: '<div>My answer</div><div class="gmail_quote">---------- Forwarded message ---------<br>Old mail</div>', text: 'x' },
  }
  const openIt = d => ev(`F.emit('open-draft', ${JSON.stringify({ draftId: 'dq', account: 'me@example.com', from: 'me@example.com', to: 'pat@example.com', cc: '', bcc: '', subject: 'Re: Plan', mode: 'draft', isReply: true, atts: [], ...d })})`)
  const last = `F.calls.findLast(c=>c.cmd==='save_draft').args.req`
  const count = (t, w) => `${t}.split(${JSON.stringify(w)}).length-1`
  // Incoming drafts do not take focus. The reviewer chooses where to type.
  const write = async w => {
    await tap('#cBody')
    await ev(`getSelection().collapse(cBody, 0); document.execCommand('insertText', false, '${w}')`)
  }
  for (const [name, d] of Object.entries(drafts)) {
    await openIt(d); await wait('!composer.hidden')
    await check(`${name}: only the text is in the editor`, `cBody.innerText.includes('My answer') && !/Old mail|wrote:|Forwarded|color:red/.test(cBody.innerText)`)
    const saves = await ev(`F.count('save_draft')`)
    await write('Edited. '); await wait(`F.count('save_draft')>${saves}`)
    await check(`${name}: text, signature, quote`, `(h => { const at = ['Edited.','Me · Studio','Old mail'].map(w => h.indexOf(w)); return at[0]>=0 && at[0]<at[1] && at[1]<at[2] && ${count('h', 'Me · Studio')}===1 && ${count('h', 'Old mail')}===1 })(${last}.html)`)
    if (name === 'gog') await check('gog: quoted image goes with the quote, the file stays a file', `${last}.forwardAttachments.map(a => a.filename + (a.contentId || '')).join()==='plan.pdf,logo.pnglogo@x'`)
    // Open the saved copy again: the same split, nothing is doubled.
    const meta = await ev(`JSON.stringify(${last}.meta)`), atts = await ev(`JSON.stringify(${last}.forwardAttachments)`)
    await wait(`F.calls.filter(c=>c.cmd==='save_draft').every(c=>c.ready)`)
    await tap('@#cClose'); await wait('composer.hidden')
    await openIt({ ...JSON.parse(meta), mode: 'raw', atts: JSON.parse(atts), title: undefined }); await wait('!composer.hidden')
    await write('Again. '); await wait(`F.count('save_draft')>${saves + 1}`)
    await check(`${name}: reopened copy keeps the order`, `(h => { const at = ['Again.','Me · Studio','Old mail'].map(w => h.indexOf(w)); return at[0]>=0 && at[0]<at[1] && at[1]<at[2] && ${count('h', 'Me · Studio')}===1 && ${count('h', 'Old mail')}===1 })(${last}.html) && !cBody.innerText.includes('Old mail')`)
    await wait(`F.calls.filter(c=>c.cmd==='save_draft').every(c=>c.ready)`)
    await tap('@#cClose'); await wait('composer.hidden')
  }
  await openIt({ draftHtml: `<div>My answer</div><div class="gmail_signature"><b>Me · Studio</b><div>PS: call me Friday</div></div><br>${quote}`, text: 'x' }); await wait('!composer.hidden')
  await write('Edited. '); await wait(`${last}.html.includes('Edited.')`)
  await check('a line typed after the signature stays', `cBody.innerText.includes('PS: call me Friday') && (h => ${count('h', 'Me · Studio')}===1 && h.indexOf('PS: call') < h.indexOf('Old mail'))(${last}.html)`)
  await wait(`F.calls.filter(c=>c.cmd==='save_draft').every(c=>c.ready)`); await tap('@#cClose'); await wait('composer.hidden')
  // An answer below, between or inside the quoted lines is the writer's text: the draft stays in one piece.
  const split = h => ev(`import('/draft-split.js').then(({ splitHtml }) => JSON.stringify(splitHtml(${JSON.stringify(h)}, x => new DOMParser().parseFromString(x, 'text/html'))))`).then(JSON.parse)
  const fwd = '<div class="gmail_quote"><div class="gmail_attr">---------- Forwarded message ---------<br></div>Old mail</div>'
  for (const h of [quote + '<div>My answer below</div>', fwd + '<div>Please answer by Friday</div>',
    '<div class="gmail_quote"><div class="gmail_attr">On Tue, Pat wrote:</div><blockquote>A</blockquote><div>My answer</div><blockquote>B</blockquote></div>',
    '<blockquote type="cite">A</blockquote>Yes<blockquote type="cite">B</blockquote>No',
    '<div>Hi</div><blockquote type="cite">A<div id="divRplyFwdMsg">From: Pat</div></blockquote><div>My answer below</div>']) assert.equal(await split(h), false, h)
  for (const h of ['<p>No quote</p>', '']) assert.equal(await split(h), null)
  assert.ok((await split('<div>FYI</div>' + fwd)).tail.includes('Old mail'))
  const shared = await split('<div>On it.<br>On Tue, Pat wrote:</div><blockquote type="cite">Old</blockquote>')
  assert.ok(shared.html.includes('On it.') && !shared.html.includes('Pat wrote') && shared.tail.includes('Pat wrote'), JSON.stringify(shared))
  for (const h of ['<div style="white-space:pre-wrap">On it.\nOn Tue, Pat wrote:</div>', '<div><span><div>On it.</div><div>On Tue, Pat wrote:</div></span></div>']) {
    const s = await split(h + '<blockquote type="cite">Old</blockquote>'); assert.ok(s.html.includes('On it.') && !s.tail.includes('On it.'), JSON.stringify(s))
  }
  const theirs = await split('<style>p{margin:0}</style><div>Hi</div><div id="divRplyFwdMsg">From: Pat</div><div>Old<div class="gmail_signature">Pat Smith</div></div>')
  assert.ok(!theirs.sign && theirs.tail.includes('Pat Smith') && theirs.tail.includes('p{margin:0}') && !theirs.html.includes('margin'), JSON.stringify(theirs))
  const grid = await split('<table><tr><td>Price</td><td>$5</td></tr><tr><td>Qty</td><td>2</td></tr></table><div style="white-space:pre-wrap">a\nb</div>' + quote)
  assert.equal(grid.html, '<div>Price $5</div><div>Qty 2</div><div style="white-space:pre-wrap">a<br>b</div>')
  console.log('PASS drafts from elsewhere: text, signature, quote')
  await open()
  // A local search includes archived conversations. The swipe hint and the
  // operation must describe this result, not the view behind the search.
  await ev(`F.rows[0].labels = ['UNREAD']`)
  await tap('#searchBtn'); await type('#search', 'workshop')
  await wait(`list.querySelectorAll('[data-i]').length===4 && !list.hasAttribute('aria-busy')`)
  const searchY = await ev(`Math.ceil(list.querySelector('[data-i]').getBoundingClientRect().top+40)`)
  await drag(80, searchY, 215, 1, true)
  await check('archived search result previews Move to inbox', `!swipeHint.hidden && /move to inbox/i.test(swipeHint.textContent)`)
  await end()
  await wait(`F.rows[0].labels.includes('INBOX')`)
  await check('archived result moves to inbox', `F.calls.some(c=>c.cmd==='modify' && c.args.id==='t0' && c.args.add.includes('INBOX'))`)

  // At desktop width, check the visible cursor and the actual shortcut target
  // while Gmail is still answering a repeated search.
  await open(900)
  await type('#search', 'workshop')
  await ev('searchForm.requestSubmit()')
  await wait(`!list.hasAttribute('aria-busy') && +list.querySelector('.row')?.ariaSetSize===440 && searchHint.textContent.includes('Gmail and local')`)
  await tap('#list [data-i="1"] .subj')
  await wait(`thread.querySelectorAll('.msg').length===3`)
  await ev(`F.fail.add('list'); search.focus(); searchForm.requestSubmit();
    document.body.dispatchEvent(new KeyboardEvent('keydown', {key:'s', bubbles:true}))`)
  await check('repeat Gmail search still stars the open second result', `F.calls.find(c=>c.cmd==='modify' && c.args.add.includes('STARRED'))?.args.id==='t1'`)
  await wait(`toast.hasAttribute('data-error')`)
  await check('failed repeat keeps the open result', `list.querySelector('.row.sel .subj')?.textContent===F.rows[1].subject`)
  await ev(`F.rows[1].date=F.rows[0].date+60000; search.focus(); searchForm.requestSubmit()`)
  await wait(`list.querySelector('.row .subj')?.textContent===F.rows[1].subject`)
  await check('reordered Gmail results keep selection by ID', `list.querySelector('.row.sel .subj')?.textContent===F.rows[1].subject`)

  await open(390)
  for (const exit of ['Cancel', 'Back']) {
    await tap('#searchBtn'); await type('#search', 'workshop')
    await wait(`+list.querySelector('.row')?.ariaSetSize===4`)
    // Close in the same turn as Clear, inside the search debounce.
    await ev(`clearSearch.click(); ${exit === 'Cancel' ? 'cancelSearch.click()' : 'history.back()'}`)
    await wait(`!document.body.classList.contains('searching') && +list.querySelector('.row')?.ariaSetSize===440`)
    await check(`${exit} right after Clear restores an actionable inbox`, `!selectMode.disabled && !list.hasAttribute('aria-busy')`)
  }

  await open()
  await tap('#list [data-i="1"] .subj'); await wait(`${frame} && qrWho.textContent`)
  await tap('[data-pact="reply"]')
  const replyAll = '[role="menu"][aria-label="Reply"] [data-reply-action="replyAll"]'
  await wait(el(replyAll))
  await ev(`(async () => {
    const item = F.rows[1]
    item.arrival = 'Milo North <milo@example.org>'
    item.count++; item.date = Date.now(); item.snippet = 'I will bring some paper.'
    await F.emit('changed')
  })()`)
  await wait(`thread.querySelectorAll('.msg').length===4`)
  await tap(replyAll); await wait('!composer.hidden')
  await type('#cBody', 'I will bring the ink.'); await tap('@#cSend')
  await wait(`F.count('send')===1 && document.getElementById('undoBtn')`)
  const request = await ev(`F.calls.find(c=>c.cmd==='send').args.req`)
  assert.deepEqual([request.to, request.cc, request.inReplyTo], ['Rae Taylor <sender@example.test>', 'guest@example.com', '<m2@example.test>'])
  await tap('#undoBtn'); await wait('!composer.hidden')
  console.log('PASS a new arrival cannot retarget an open Reply menu')

  for (const fail of ['get_accounts','list','get_settings']) {
    await open(390, 'night', fail)
    if (fail !== 'get_settings') await tap('#empty button')
    await wait('F.paint'); await check(`recover from ${fail} failure`, `+list.querySelector('.row')?.ariaSetSize===440`)
  }
  await ev(`F.fail.add('thread:t3')`); await tap('.row[data-i="3"] .subj')
  await wait(`thread.textContent.includes('Couldn’t load this conversation')`)
  await tap('#thread button'); await wait(frame); await back('!' + reading)
  await tap('.row .subj', 580); await wait(`list.querySelector('.picked')`); await back(`!list.querySelector('.picked')`)
  await tap('#searchBtn'); await type('#search', 'meeting'); await sleep(280); await back('!search.value'); await wait(`+list.querySelector('.row')?.ariaSetSize===440`)
  console.log('PASS thread retry, long press, search Back')
  for (const width of [390, 320, 430]) for (const theme of capture ? ['night','light'] : ['night']) {
    await open(width, theme); await shot('list')
    if (width === 390) {
      await tap('#sideBtn'); await sleep(250); await shot('menu'); await tap('#phoneSettings'); await sleep(360); await shot('settings'); await back('settings.hidden')
      await drag(70, y, 148, 0, true); await shot('swipe'); await touch('touchCancel')
      await wait(`getComputedStyle(list.querySelector('.row')).transform==='none' && swipeHint.hidden`)
      await tap('.row .av'); await tap('.row[data-i="1"] .av'); await shot('selection'); await tap('#cancelPick')
    }
    await tap('.row .subj')
    await wait(`${frame}?.contentDocument?.body?.textContent.includes('floor plan') && qrWho.textContent`)
    await shot('conversation')
    if (width === 390) {
      await tap('#phoneMore'); await wait(more); await sleep(250); await shot('more'); await back(`!${more}`)
      const message = el('[role="menu"][aria-label="Message actions"] [data-mreply]')
      await tap('#thread [data-msg-menu]'); await wait(message); await back(`!${message} && ${reading}`)
      await tap('[data-pact=snooze]'); await sleep(250); await shot('snooze'); await back(snoozeClosed)
      await tap('#nextThread')
      await wait(`thread.querySelectorAll('.msg').length===3 && ${frame}?.contentDocument?.body?.textContent.includes('page four') && qrWho.textContent`)
      await shot('thread')
      await tap('[data-pact=reply]'); await tap('[role="menu"][aria-label="Reply"] [data-menu="0"]')
      await wait('!composer.hidden'); await check('reply-all Cc visible', `${el('@#cCc')}.offsetHeight && ${el('@#cCc')}.value==='guest@example.com'`)
      await check('reply-all names the number of recipients', `${el('@h2')}.textContent==='Reply all · 2 recipients'`)
      await tap('@#cSendOptions')
      const options = '[role="menu"][aria-label="More"]'
      await wait(el(options))
      await check('composer More offers a link and send later', `${el(options + ' [data-menu="0"]')}.textContent.includes('Insert link') && ${el(options + ' [data-menu="1"]')}.textContent.includes('Send later')`)
      await back(`!${el(options)} && !composer.hidden`)
      await tap('@#cClose'); await wait('composer.hidden')
    }
    await tap('#backBtn'); await tap('#composeFab'); await wait('!composer.hidden'); await sleep(80); await shot('composer')
    await check(`${prefix} new composer fits`, `${el('@h2')}.textContent==='New message' && ${el('@#cTo')}.offsetHeight && composer.scrollWidth<=innerWidth && ${el('@#cSend')}.getBoundingClientRect().right<=innerWidth`)
    await back('composer.hidden'); await tap('[data-mode=chats]'); await wait(`document.querySelector('#chatList [data-chat]')`); if (width === 390) await shot('chats')
    await tap('#chatList [data-chat] button[aria-current]'); await wait(`chatBody.classList.contains('open')`); await back(`!chatBody.classList.contains('open')`)
  }
  assert.deepEqual(errors, [])
  console.log('PASS history, chat, reader, sheets, no uncaught errors')
  ws.close()
} finally { server.close(); await chrome.close() }
