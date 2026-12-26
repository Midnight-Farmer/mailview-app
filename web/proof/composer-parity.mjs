// Records every Tauri invoke while driving the composer, on the old screen or the
// React shell. Run twice (this tree and a detached origin/main worktree) and diff.
//
//   node web/proof/composer-parity.mjs --out /tmp/branch.json
//   node web/proof/composer-parity.mjs --ui /path/to/main/ui --out /tmp/main.json
//   node web/proof/composer-parity.mjs --diff /tmp/main.json /tmp/branch.json
//
// Ignored on compare (wall clock, not user input): remindAt, and schedule_send's at.
// Everything else in the invoke log must match, including save_draft / send / schedule_send req.
import { createServer } from 'node:http'
import { readFile, writeFile } from 'node:fs/promises'
import { launchChrome } from './chrome.mjs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const flag = name => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : null
}

if (args[0] === '--diff') {
  const a = JSON.parse(await readFile(args[1], 'utf8'))
  const b = JSON.parse(await readFile(args[2], 'utf8'))
  const da = JSON.stringify(normalize(a), null, 2)
  const db = JSON.stringify(normalize(b), null, 2)
  if (da === db) {
    console.log(`identical (${normalize(a).length} invokes)`)
    console.log('ignored: remindAt, and schedule_send at (wall clock)')
    process.exit(0)
  }
  console.log('DIFFER')
  const al = da.split('\n'), bl = db.split('\n')
  for (let i = 0; i < Math.max(al.length, bl.length); i++) {
    if (al[i] !== bl[i]) {
      console.log(`line ${i + 1}`)
      console.log('  main:   ' + (al[i] || ''))
      console.log('  branch: ' + (bl[i] || ''))
      if (i > 40) break
    }
  }
  process.exit(1)
}

function normalize(calls) {
  return JSON.parse(JSON.stringify(calls)).map(c => {
    scrub(c.args)
    return c
  })
}
function scrub(v) {
  if (!v || typeof v !== 'object') return
  if (Array.isArray(v)) { v.forEach(scrub); return }
  if ('remindAt' in v) v.remindAt = '<time>'
  // schedule_send's at, and any other wall-clock "at" that is not a fixture date we set.
  if (typeof v.at === 'number' && v.req) v.at = '<time>'
  for (const k of Object.keys(v)) scrub(v[k])
}

const ui = path.resolve(flag('--ui') || path.resolve(here, '../../ui'))
const out = flag('--out')
const port = 8742
const debugPort = 9230

const ACCT = 'me@example.com'
const SEND_AS = [
  { account: ACCT, email: ACCT, name: 'Me', isDefault: true, signature: '<div>Me</div>', replySignature: '<div>M</div>' },
  { account: ACCT, email: 'me.alt@example.com', name: 'Me Alt', isDefault: false, signature: '<div>Alt</div>', replySignature: '<div>A</div>' },
]
const INBOX = {
  account: ACCT, id: 'thr1', subject: 'Plan', from: 'Pat <pat@example.com>', snippet: 'See write',
  date: 1700000000000, labels: ['INBOX', 'UNREAD'], count: 1,
}
const DRAFT_ROW = {
  account: ACCT, id: 'dthr', subject: 'Draft subj', from: ACCT, snippet: 'Draft body',
  date: 1700000000000, labels: ['DRAFT'], count: 1,
}
const THREAD = {
  account: ACCT, id: 'thr1',
  messages: [{
    id: 'msg1', from: 'Pat <pat@example.com>', to: 'Me <me@example.com>', cc: 'Bea <bea@example.com>', bcc: '',
    replyTo: '', deliveredTo: [ACCT], date: 1700000000000, subject: 'Plan', messageId: '<m1@example.com>', references: '',
    html: '<div>See <a id="mt" href="mailto:ada@example.com?cc=bea@example.com&amp;subject=Hello%20Ada&amp;body=Hi%20Ada">write</a></div>',
    snippet: 'See write', attachments: [{ id: 'att1', filename: 'plan.pdf', mimeType: 'application/pdf', size: 100 }],
    inline: [], labelIds: ['INBOX', 'UNREAD'],
  }],
}
const OPEN_DRAFT = {
  account: ACCT, threadId: 'dthr', from: ACCT, to: 'pat@example.com', cc: '', bcc: '',
  subject: 'Draft subj', text: 'Draft body', html: '<div>Draft body</div>', draftId: 'draft-1',
  isReply: false, atts: [], uploads: [],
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
    } catch { /* starting */ }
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
await call('Page.addScriptToEvaluateOnNewDocument', {
  source: `(() => {
    const FIX = ${JSON.stringify({ ACCT, SEND_AS, INBOX, DRAFT_ROW, THREAD, OPEN_DRAFT })};
    const calls = [];
    window.__calls = calls;
    function stub(cmd, args) {
      if (cmd === 'get_accounts') return [{ email: FIX.ACCT, name: 'Me', color: '#888' }];
      if (cmd === 'get_settings') return {};
      if (cmd === 'splits') return [];
      if (cmd === 'pending_ops') return 0;
      if (cmd === 'list_labels') return [];
      if (cmd === 'list') return args && args.view === 'drafts' ? [FIX.DRAFT_ROW] : [FIX.INBOX];
      if (cmd === 'thread') return FIX.THREAD;
      if (cmd === 'send_as') return FIX.SEND_AS;
      if (cmd === 'suggest') return [];
      if (cmd === 'save_draft') return { draftId: 'd1', threadId: 't1' };
      if (cmd === 'send') return { sid: calls.filter(c => c.cmd === 'send').length, sendId: args.req.sendId, left: args.delayMs };
      if (cmd === 'send_status') return { state: 'sent', sid: calls.filter(c => c.cmd === 'send').length };
      if (cmd === 'cancel_scheduled') {
        const req = calls.filter(c => c.cmd === 'send')[args.sid - 1].args.req;
        return { ...req, replaces: [...(req.replaces || []), 'take-' + args.sid] };
      }
      if (cmd === 'schedule_send') return {};
      if (cmd === 'open_draft') return FIX.OPEN_DRAFT;
      if (cmd === 'sync_now') return null;
      return null;
    }
    window.__TAURI__ = {
      core: { invoke(cmd, args) {
        calls.push({ cmd, args: args === undefined ? null : JSON.parse(JSON.stringify(args)) });
        return Promise.resolve(stub(cmd, args));
      } },
      event: { listen() { return Promise.resolve(() => {}); } },
    };
  })();`,
})

async function evalIn(expression) {
  const result = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.text + ' ' + (result.exceptionDetails.exception?.description || ''))
  }
  return result.result.value
}

await call('Page.navigate', { url: `http://127.0.0.1:${port}/index.html` })
await new Promise(resolve => {
  const timer = setTimeout(resolve, 5000)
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

const drive = `(async () => {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const waitFor = async (fn, ms = 8000) => {
    const start = Date.now();
    while (Date.now() - start < ms) {
      try { if (fn()) return; } catch {}
      await sleep(30);
    }
    throw new Error('timeout: ' + fn + ' toast=' + (document.getElementById('toast')?.textContent || '') + ' hidden=' + document.getElementById('composer')?.hidden);
  };
  const q = id => document.getElementById(id) || document.getElementById('composer')?.shadowRoot?.getElementById(id);
  const composerOpen = () => { const h = document.getElementById('composer'); return h && !h.hidden; };
  const setField = (id, value) => {
    const el = q(id);
    if (!el) throw new Error('no field ' + id);
    const Proto = el.tagName === 'SELECT' ? HTMLSelectElement : HTMLInputElement;
    Object.getOwnPropertyDescriptor(Proto.prototype, 'value').set.call(el, value);
    if (el.setSelectionRange) { try { el.setSelectionRange(String(value).length, String(value).length); } catch {} }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const typeBody = text => {
    const b = document.getElementById('cBody');
    b.focus();
    document.execCommand('insertText', false, text);
  };
  const press = key => document.body.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  const close = async () => {
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await waitFor(() => document.getElementById('composer').hidden);
  };
  const clickSend = () => q('cSend').click();
  const waitInvoke = async (cmd, n) => {
    await waitFor(() => window.__calls.filter(c => c.cmd === cmd).length >= n, 12000);
  };

  await waitFor(() => document.getElementById('cTo') || window.mailview?.composer?.get);
  await waitFor(() => document.querySelector('#thread iframe'));

  // 1. New message: change From, add Cc, type body, attach, remove, save, send.
  document.getElementById('composeBtn').click();
  await waitFor(composerOpen);
  setField('cTo', 'ada@example.com');
  if (!q('cCc').offsetHeight) q('cCopies').click();
  await waitFor(() => q('cCc').offsetHeight);
  setField('cCc', 'bea@example.com');
  setField('cSubject', 'Hello');
  setField('cFrom', '1');
  typeBody('Hello there');
  const file = new File(['hello'], 'note.txt', { type: 'text/plain' });
  const dt = new DataTransfer();
  dt.items.add(file);
  const input = document.getElementById('cFile');
  input.files = dt.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
  await sleep(50);
  const rm = document.querySelector('[data-rmatt="up:0"]') || document.getElementById('composer').shadowRoot.querySelector('[data-rmatt="up:0"]');
  if (!rm) throw new Error('no remove button');
  rm.click();
  const saves = () => window.__calls.filter(c => c.cmd === 'save_draft').length;
  const beforeSave = saves();
  await waitFor(() => saves() > beforeSave, 5000);
  const sends = () => window.__calls.filter(c => c.cmd === 'send').length;
  const sendAndWait = async () => {
    const n = sends();
    clickSend();
    await waitFor(() => sends() > n, 9000);
    const request = window.__calls.filter(c => c.cmd === 'send')[n].args;
    if (request.delayMs != null) {
      await waitFor(() => window.__calls.some(c => c.cmd === 'send_status' && c.args.sendId === request.req.sendId));
    }
  };
  await sendAndWait();

  // 2. Reply.
  press('r');
  await waitFor(composerOpen);
  await sendAndWait();

  // 3. Reply all.
  press('a');
  await waitFor(composerOpen);
  await sendAndWait();

  // 4. Forward (the message already has plan.pdf). Send needs a recipient.
  await sleep(40);
  press('f');
  await waitFor(composerOpen);
  setField('cTo', 'ada@example.com');
  await sendAndWait();

  // 5. Edit a draft (openComposer raw) from the Drafts view.
  document.querySelector('[data-view="drafts"]').click();
  await waitFor(() => window.__calls.some(c => c.cmd === 'list' && c.args && c.args.view === 'drafts'));
  await sleep(50);
  press('Enter');
  await waitFor(() => window.__calls.some(c => c.cmd === 'open_draft') && composerOpen());
  typeBody('!');
  const beforeDraftSave = saves();
  await waitFor(() => saves() > beforeDraftSave, 5000);
  await close();

  // 6. mailto composeTo (cc, subject, body from the link).
  document.querySelector('[data-view="inbox"]').click();
  await waitFor(() => document.querySelector('#thread iframe'));
  await sleep(80);
  const frame = document.querySelector('#thread iframe');
  const link = frame.contentDocument.getElementById('mt');
  if (!link) throw new Error('no mailto link');
  link.click();
  await waitFor(() => composerOpen() && q('cTo').value.includes('ada@example.com'));
  typeBody('!');
  const beforeMailSave = saves();
  await waitFor(() => saves() > beforeMailSave, 5000);
  await close();

  // 7. Send, undo, then send later.
  document.getElementById('composeBtn').click();
  await waitFor(composerOpen);
  setField('cTo', 'ada@example.com');
  const sendsBeforeUndo = sends();
  clickSend();
  await waitFor(() => document.getElementById('undoBtn'));
  document.getElementById('undoBtn').click();
  await waitFor(composerOpen);
  if (sends() !== sendsBeforeUndo) {
    const submitted = window.__calls.filter(c => c.cmd === 'send').at(-1);
    const cancel = window.__calls.find(c => c.cmd === 'cancel_scheduled');
    if (sends() !== sendsBeforeUndo + 1 || submitted.args.delayMs !== 5000 || cancel?.args.sid !== sends() || !cancel.args.local) {
      throw new Error('undo did not cancel the queued send');
    }
  }
  // Both the older single button and the split Send button are comparison targets.
  if (q('cSendOptions')) {
    q('cSendOptions').click();
    const item = () => document.querySelector('[role="menu"][aria-label="Send options"] [data-menu="0"]');
    await waitFor(item);
    item().click();
  } else q('cLater').click();
  await waitFor(() => !document.getElementById('when').hidden);
  const w = document.querySelector('#wList button') || document.getElementById('wInput');
  w.focus();
  w.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true, cancelable: true }));
  await waitFor(() => window.__calls.some(c => c.cmd === 'schedule_send'));
  return { calls: window.__calls.length, to: q('cTo')?.value || '', composerHidden: document.getElementById('composer').hidden };
})()`

const driven = await evalIn(drive)
const calls = await evalIn('window.__calls')
if (out) await writeFile(out, JSON.stringify(calls, null, 2))
console.log(JSON.stringify({ ui, driven, invokes: calls.length, cmds: calls.map(c => c.cmd) }, null, 2))

ws.close()
await chrome.close()
server.close()
process.exit(0)
