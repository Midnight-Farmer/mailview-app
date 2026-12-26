// node web/proof/phone-client.mjs
// The real screens and the real phone client (ui/remote.js) against a fake server with fake mail.
// Covers what phone.mjs cannot (it replaces remote.js): events, a dropped answer, offline, reconnect.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { launchChrome } from './chrome.mjs'
const ui = path.resolve(import.meta.dirname, '../../ui'), port = 8877, dbg = 9977, sleep = ms => new Promise(r => setTimeout(r, ms))
const rows = Array.from({ length: 60 }, (_, i) => ({ id: 't' + i, account: 'me@example.com', from: 'Person ' + i, subject: 'Subject ' + i, snippet: 'Text', count: 1, date: Date.now() - i * 6e5, labels: ['INBOX', 'UNREAD'] }))
const calls = [], streams = new Set(); let up = true, dropThread = 0
let key = randomBytes(32).toString('base64url')
let upgraded = false, issued = 0, denied = 0, paired = false
const answer = (cmd, a) => {
  const r = rows.find(x => x.id === a.id)
  switch (cmd) {
    case 'get_accounts': return [{ email: 'me@example.com' }]
    case 'get_settings': case 'thread_notify_list': return {}
    case 'list': return rows.filter(x => x.labels.includes('INBOX'))
    case 'pending_ops': return 0
    case 'thread': return { id: r.id, account: r.account, messages: [{ id: 'm' + r.id, from: r.from + ' <p@example.com>', to: r.account, date: r.date, subject: r.subject, snippet: 'Text', labelIds: r.labels, attachments: [], html: '<p>Hello</p>' }] }
    case 'modify': r.labels = r.labels.filter(l => !a.remove.includes(l)).concat(a.add); return null
    case 'send_as': return [{ account: 'me@example.com', email: 'me@example.com', name: 'Me', isDefault: true, signature: '', replySignature: '' }]
    default: return []
  }
}
const types = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.ttf': 'font/ttf' }
const srv = createServer(async (q, s) => {
  if (!up) return q.socket.destroy()
  const u = new URL(q.url, 'http://x')
  if (u.pathname === '/api/pair' && q.method === 'POST') {
    let body = ''; for await (const c of q) body += c
    if (paired || JSON.parse(body).code !== '123456') { s.writeHead(403); return s.end() }
    paired = true
    key = randomBytes(32).toString('base64url')
    s.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'mv_dev=fresh; Path=/; HttpOnly; SameSite=Strict' })
    return s.end(JSON.stringify({ ok: true, key }))
  }
  if (u.pathname === '/api/invoke/device_key' && q.method === 'POST' && !upgraded) {
    issued++
    s.writeHead(200, { 'content-type': 'application/json' }); return s.end(JSON.stringify({ key }))
  }
  if (u.pathname.startsWith('/api/')) {
    if (q.headers['x-mailview-key'] !== key || (paired && q.headers.cookie !== 'mv_dev=fresh')) { denied++; s.writeHead(401); return s.end() }
    upgraded = true
  }
  if (u.pathname === '/api/events') { s.writeHead(200, { 'content-type': 'text/event-stream' }); s.write(':ok\n\n'); streams.add(s); q.on('close', () => streams.delete(s)); return }
  if (u.pathname.startsWith('/api/invoke/')) {
    let b = ''; for await (const c of q) b += c
    const cmd = u.pathname.split('/').pop(); calls.push(cmd)
    if (cmd === 'thread' && dropThread-- > 0) return q.socket.destroy()
    s.writeHead(200, { 'content-type': 'application/json' }); return s.end(JSON.stringify({ ok: answer(cmd, JSON.parse(b || '{}')) }))
  }
  try { const f = path.join(ui, u.pathname === '/' ? 'index.html' : u.pathname === '/pair' ? 'pair.html' : u.pathname); const d = await readFile(f); s.writeHead(200, { 'content-type': types[path.extname(f)] || 'application/octet-stream' }); s.end(d) } catch { s.writeHead(404).end() }
})
await new Promise(r => srv.listen(port, '127.0.0.1', r))
const chrome = await launchChrome({ debugPort: dbg, args: ['--window-size=900,1060'] })
try {
let page; for (let i = 0; !page && i < 200; i++) { page = (await fetch(`http://127.0.0.1:${dbg}/json/list`).then(r => r.json()).catch(() => [])).find(t => t.type === 'page'); if (!page) await sleep(100) }
const ws = new WebSocket(page.webSocketDebuggerUrl); await new Promise(r => ws.onopen = r)
let n = 0; const p = new Map(), errs = []; ws.onmessage = e => { const m = JSON.parse(e.data); if (m.method === 'Runtime.exceptionThrown') errs.push(m.params.exceptionDetails.exception?.description); p.get(m.id)?.(m.result) }
const call = (method, params = {}) => new Promise(r => { const id = ++n; p.set(id, r); ws.send(JSON.stringify({ id, method, params })) })
const ev = async x => (await call('Runtime.evaluate', { expression: x, returnByValue: true, awaitPromise: true })).result?.value
const wait = async (label, x, ms = 12000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await ev(x)) return console.log('PASS', label, Date.now() - t + ' ms'); await sleep(50) } throw Error(`Timed out: ${label}`) }
await call('Runtime.enable'); await call('Page.enable')
await call('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }); await call('Emulation.setTouchEmulationEnabled', { enabled: true })
await call('Page.navigate', { url: `http://127.0.0.1:${port}/` })
const count = `+document.querySelector('.row')?.ariaSetSize`
await wait('list through remote.js', `${count}===60`)
assert.ok(upgraded && issued === 1 && denied === 0)
console.log('PASS legacy pairing upgraded before commands')
await sleep(1500)
rows.unshift({ ...rows[0], id: 'new', subject: 'Fresh', labels: ['INBOX', 'UNREAD'] })
for (const s of streams) s.write('data: {"event":"changed","payload":"me@example.com"}\n\n')
await wait('new mail arrives by event', `${count}===61`)
dropThread = 1
await ev(`document.querySelector('.row .subj').click()`)
await wait('open survives one dropped answer', `!!document.querySelector('#thread iframe')`)
await wait('marked read once', `!document.querySelector('.row').classList.contains('unread')`)
await ev('history.back()'); await wait('Back', `!document.body.classList.contains('reading')`)
up = false; for (const s of streams) s.destroy(); srv.closeAllConnections()
await sleep(1200); assert.ok(!await ev(`document.getElementById('remoteDown') && !document.getElementById('remoteDown').hidden`), 'a short drop shows no banner')
await wait('offline shown', `phoneSync.textContent.includes('Offline')`)
rows.unshift({ ...rows[0], id: 'later', labels: ['INBOX', 'UNREAD'] }); up = true
await wait('reconnects and catches up', `!phoneSync.textContent.includes('Offline') && ${count}===62`)
assert.equal(calls.filter(c => c === 'modify').length, 1); assert.deepEqual(errs, [])
console.log('PASS one change sent, no uncaught errors')
await ev(`localStorage.clear(); window.__TAURI__.core.invoke('remote_ping').catch(() => {})`)
await wait('lost key returns to pairing', `location.pathname === '/pair' && document.querySelector('#msg')?.textContent.includes('Pair again')`)
assert.equal(issued, 1); assert.equal(denied, 1)
await ev(`document.querySelector('#code').value = '123456'; document.querySelector('#pairForm button').click()`)
await wait('fresh pair uses the new cookie and origin key', `location.pathname === '/' && ${count}===62`)
assert.ok(paired && issued === 1 && denied === 1)
ws.close()
} finally { srv.close(); srv.closeAllConnections(); await chrome.close() }
