import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

// Chrome chooses a free debugging port. Read it from this run's temporary profile,
// never from a port that might already belong to another browser.
export async function connect(chrome) {
  let page
  for (let i = 0; i < 300 && !page; i++) {
    if (chrome.proc.exitCode !== null) throw Error('Chrome exited before opening a tab.')
    try {
      const port = (await readFile(path.join(chrome.profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]
      const tabs = await fetch(`http://127.0.0.1:${port}/json/list`).then(r => r.json())
      page = tabs.find(tab => tab.type === 'page')
    } catch (e) { if (e.code !== 'ENOENT' && !e.cause?.code) throw e }
    if (!page) await sleep(50)
  }
  if (!page) throw Error('No Chrome tab became available.')
  const socket = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject })
  let id = 0, problems = [], chooser, listener
  const pending = new Map()
  socket.onmessage = ({ data }) => {
    const msg = JSON.parse(data), p = msg.params
    if (msg.id != null) return pending.get(msg.id)?.(msg.error, msg.result)
    if (msg.method === 'Page.fileChooserOpened') chooser = p.backendNodeId
    listener?.(msg)
    if (msg.method === 'Runtime.exceptionThrown') problems.push({ type: 'page-error', detail: p.exceptionDetails.exception?.description || p.exceptionDetails.text })
    if (msg.method === 'Runtime.consoleAPICalled' && ['error', 'assert'].includes(p.type)) {
      problems.push({ type: 'console-error', detail: p.args.map(a => a.description ?? a.value).join(' ') })
    }
    if (msg.method === 'Log.entryAdded' && p.entry.level === 'error') problems.push({ type: 'console-error', detail: `${p.entry.text} ${p.entry.url || ''}`.trim() })
  }
  socket.onclose = () => { for (const done of pending.values()) done(Error('Chrome closed.')) }
  function call(method, params = {}) {
    return new Promise((resolve, reject) => {
      const n = ++id
      const timer = setTimeout(() => pending.get(n)?.(Error(`Timed out: ${method}`)), 10000)
      pending.set(n, (err, result) => {
        clearTimeout(timer); pending.delete(n)
        if (err) reject(Error(err.message)); else resolve(result)
      })
      socket.send(JSON.stringify({ id: n, method, params }))
    })
  }
  const evaluate = async (fn, ...args) => {
    const expression = `(${fn})(...${JSON.stringify(args)})`
    const r = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text)
    return r.result.value
  }
  for (const domain of ['Page', 'Runtime', 'Log']) await call(domain + '.enable')
  await call('Page.bringToFront')
  async function chooseFile(file, activate) {
    chooser = null
    await call('Page.setInterceptFileChooserDialog', { enabled: true })
    try {
      await activate()
      const backendNodeId = await until(() => chooser, 'file chooser')
      await call('DOM.setFileInputFiles', { backendNodeId, files: [file] })
    } finally { await call('Page.setInterceptFileChooserDialog', { enabled: false }) }
  }
  return { call, evaluate, chooseFile, collect: array => { problems = array }, listen: fn => { listener = fn }, close: () => socket.close() }
}

// A shared build machine can be many times slower than a laptop.
const patience = Number(process.env.MAILVIEW_PROOF_WAIT_MS) || 3500
export async function until(check, what, timeout = patience) {
  const end = Date.now() + timeout
  do {
    const result = await check()
    if (result) return result
    await sleep(30)
  } while (Date.now() < end)
  throw Error(`Not reached: ${what}`)
}
