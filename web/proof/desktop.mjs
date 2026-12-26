// node web/proof/desktop.mjs — real Chrome mouse and keyboard input, demo data only.
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { serve } from '../demo/serve.mjs'
import { launchChrome } from './chrome.mjs'
import { connect, until } from './cdp.mjs'

const { server, url } = await serve({ port: 0 })
const problems = []
let chrome, page
try {
  chrome = await launchChrome({ debugPort: 0 })
  page = await connect(chrome)
  page.collect(problems)
  await exercise(page)
  // Opening the newsletter must block the external picture. Chromium reports
  // that expected denial through Log.entryAdded, not as a failed fetch.
  const expected = p => p.type === 'console-error' && p.detail.includes('https://siltletter.test/guide.jpg') &&
    p.detail.includes('Content Security Policy') && p.detail.includes('img-src data: cid: blob:')
  assert.deepEqual(problems.filter(p => !expected(p)), [])
} catch (error) {
  if (page) {
    console.error(await page.evaluate(() => ({ focus: document.activeElement?.outerHTML.slice(0, 180),
      title: document.querySelector('#thread h1')?.textContent, toast: document.querySelector('#toast')?.innerText,
      dialog: document.querySelector('[role="menu"], [role="alertdialog"]')?.innerText })).catch(String))
  }
  throw error
} finally {
  page?.close()
  await chrome?.close()
  server.close()
}

// Return a point only after scrolling, sheet motion and hit testing. Do not
// dispatch a synthetic click through an overlay, an inert ancestor or a toast.
function target(selector, text, action) {
  const parts = selector.split(' >>> ')
  const root = parts.length === 1 ? document : document.querySelector(parts.shift())?.shadowRoot
  const el = [...(root?.querySelectorAll(parts[0]) || [])].find(b => b.getClientRects().length && b.textContent.includes(text))
  if (!el || !el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return false
  if (action === 'wait') return true
  if (el.matches(':disabled')) return false
  el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' })
  for (let node = el; node; node = node.parentElement || node.getRootNode().host) {
    if (node.inert || node.getAnimations().some(a => a.effect.getKeyframes().some(k => k.transform))) return false
  }
  const b = el.getBoundingClientRect(), x = b.x + b.width / 2, y = b.y + b.height / 2
  return el.contains(root.elementFromPoint(x, y)) && { x, y }
}

// Install before remote.js runs: app modules capture invoke at import time.
// Hold a single transport response, never edit the application's state or DOM.
function observeDemo() {
  if (window !== top) return
  Object.defineProperty(window, '__TAURI__', { configurable: true, set(bridge) {
    Object.defineProperty(window, '__TAURI__', { configurable: true, writable: true, value: bridge })
    const invoke = bridge.core.invoke
    const log = window.proof = { writes: [], hold: '', reject: '', pending: null }
    const watched = new Set(['modify', 'save_draft', 'send', 'schedule_send', 'cancel_scheduled', 'reschedule_send', 'open_attachment', 'save_attachment', 'unsubscribe', 'open_link', 'create_event'])
    bridge.core.invoke = async (cmd, args) => {
      if (watched.has(cmd)) log.writes.push({ cmd, args: structuredClone(args) })
      if (cmd === log.hold) {
        log.hold = ''
        await new Promise(resolve => { log.pending = resolve })
        log.pending = null
      }
      if (cmd === log.reject) {
        log.reject = ''
        throw Error(log.reason)
      }
      const answer = await invoke(cmd, args)
      return cmd === 'save_draft' && log.copied ? { ...answer, copied: true } : answer
    }
  } })
}

async function exercise({ call, evaluate }) {
  const wait = (selector, text = '') => until(() => evaluate(target, selector, text, 'wait'), `${selector} ${text}`)
  const gone = selector => until(async () => !await evaluate(target, selector, '', 'wait'), `close ${selector}`)
  const click = async (selector, text = '') => {
    const pos = await until(() => evaluate(target, selector, text, 'hit'), `click ${selector} ${text}`)
    await clickAt(pos)
  }
  const clickAt = async pos => {
    await call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...pos })
    for (const type of ['mousePressed', 'mouseReleased']) {
      await call('Input.dispatchMouseEvent', { type, ...pos, button: 'left', clickCount: 1, buttons: type === 'mousePressed' ? 1 : 0 })
    }
  }
  const key = async (key, modifiers = 0) => {
    const code = key === '#' ? 'Digit3' : key.length === 1 ? `Key${key.toUpperCase()}` : key
    const windowsVirtualKeyCode = { Tab: 9, Enter: 13, Escape: 27, Home: 36, End: 35, '#': 51 }[key] || key.toUpperCase().charCodeAt(0)
    for (const type of ['keyDown', 'keyUp']) {
      await call('Input.dispatchKeyEvent', { type, key, modifiers, code, windowsVirtualKeyCode,
        text: key === 'Enter' && type === 'keyDown' ? '\r' : '' })
    }
  }
  const type = async (selector, text) => { await click(selector); await call('Input.insertText', { text }) }
  const resize = (width, height) => call('Emulation.setDeviceMetricsOverride', { width, height, mobile: false, deviceScaleFactor: 1 })
  const painted = () => evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))))
  const writes = (...commands) => evaluate(cmds => proof.writes.filter(r => cmds.includes(r.cmd)), commands)
  const rejectNext = (cmd, reason) => evaluate((cmd, reason) => {
    proof.reject = cmd; proof.reason = reason; proof.writes.length = 0
  }, cmd, reason)
  const subjects = () => evaluate(() => [...document.querySelectorAll('#list [data-i] .subj')].map(s => s.textContent))
  const expectRows = async expected => {
    await until(async () => (await subjects()).length === expected.length, `${expected.length} rows`)
    assert.deepEqual(await subjects(), expected)
  }
  const view = async name => {
    const button = `[data-view="${name}"]`
    await click(button)
    await wait(`${button}[aria-current="true"]`)
    await wait('#list:not([aria-busy]) [data-i]')
  }
  const pick = async (...indexes) => {
    for (const i of indexes) await click(`#list [data-i="${i}"] [data-key="x"]`)
    await wait('#pickedCount', `${indexes.length} selected`)
  }
  const undo = () => click('#toast [data-undo]')
  const row = i => `#list [data-i="${i}"]`
  const reader = id => `#readerBar [data-action="${id}"]`
  const composer = '#composer >>> '
  const palette = '#mv-react >>> #paletteRoot[open]'
  const menu = '[role="menu"][aria-label="Conversation actions"]'
  const first = 'The blue proof is ready', group = 'A table for the map room'

  async function slowSwitch(name, command) {
    await evaluate(command => { proof.hold = command }, command)
    await click(`[data-view="${name}"]`)
    await key('#', 8)
    await painted()
    assert.equal(await evaluate(() => !!proof.pending), true, `${command} should still be pending`)
    assert.equal(await evaluate(target, '#askBox', '', 'wait'), false, 'stale conversation prompted a destructive action')
    assert.deepEqual(await writes('modify', 'cancel_scheduled'), [])
    await evaluate(() => proof.pending())
    await wait('#list:not([aria-busy]) [data-i]')
  }

  await call('Page.addScriptToEvaluateOnNewDocument', { source: `(${observeDemo})()` })
  await call('Browser.setDownloadBehavior', { behavior: 'deny' })
  await resize(1280, 800)
  await call('Page.navigate', { url: new URL('?keepPrefs=1', url).href })
  await wait('#thread h1', first)
  await wait('#thread iframe')
  const inbox = await subjects()
  assert.deepEqual(inbox.slice(0, 2), [first, group])
  for (const [letter, index] of [['j', 1], ['k', 0]]) {
    await key(letter)
    await wait('#thread h1', inbox[index])
    await wait(`${row(index)}[aria-current="true"] > button:focus`)
  }
  const account = i => `#tabs [data-key="${i}"]`
  await key('Tab'); await wait(account(1) + '[aria-current="true"]')
  await wait('#list:not([aria-busy]) [data-i]')
  await key('j'); await wait(`${row(1)} > button:focus`)
  await key('Tab', 8); await wait(account(0) + '[aria-current="true"]')
  await wait('#thread h1', first)
  await click('#search'); await key('Tab')
  await wait(`${row(0)} > button.row-open:focus`)
  await key('Tab'); await wait(`${row(0)} [data-key="x"]:focus`)
  assert.ok(await evaluate(target, account(0) + '[aria-current="true"]', '', 'wait'))
  console.log('PASS j/k then Tab and Shift-Tab cycle inboxes; native keyboard focus still traverses controls')

  await evaluate(() => { proof.writes.length = 0 })
  await slowSwitch('scheduled', 'list_scheduled')
  await wait('#schChange')
  const scheduled = () => evaluate(() => window.__TAURI__.core.invoke('list_scheduled'))
  const before = await scheduled()
  const chosen = before.find(item => item.summary.subject === 'Doors open at ten')
  await wait('#thread h1', chosen.summary.subject)
  await click('#schChange'); await wait('#wList button'); await key('Escape'); await gone('#when')
  const queueWrites = () => writes('reschedule_send', 'send', 'schedule_send', 'cancel_scheduled')
  assert.deepEqual(await queueWrites(), [])
  assert.deepEqual(await scheduled(), before)
  await click('#schChange'); await click('#wList li:last-child button')
  await gone('#when')
  await until(async () => (await queueWrites()).length, 'reschedule command')
  const changes = await queueWrites()
  assert.deepEqual(changes.map(r => r.cmd), ['reschedule_send'])
  const { at } = changes[0].args
  assert.ok(at > chosen.at)
  assert.deepEqual(changes[0].args, { sid: chosen.sid, local: chosen.local, at })
  assert.deepEqual(await scheduled(), before.map(item => item.sid === chosen.sid ? { ...item, at } : item))
  await wait('#list [data-i]:last-child', chosen.summary.subject)
  // The cancelled message is out of the queue: an Undo that fails must stay available.
  const times = items => items.map(item => item.at).sort(), queued = times(await scheduled())
  await click('#schCancel')
  await wait('#toast', 'Send cancelled')
  assert.equal((await scheduled()).length, before.length - 1)
  await rejectNext('schedule_send', 'The connection was lost.')
  await undo(); await wait('#toast[data-error]')
  assert.equal((await scheduled()).length, before.length - 1)
  await click('#undoCtl')
  await until(async () => (await scheduled()).length === before.length, 'the cancelled message is back')
  assert.deepEqual(times(await scheduled()), queued, 'and keeps its time')
  await slowSwitch('inbox', 'list')
  await wait('#thread h1', first)
  await rejectNext('list', 'The other inbox could not be loaded.')
  await click(account(1)); await wait('#empty button', 'Retry')
  await key('a', 4); await key('e'); await painted()
  assert.deepEqual(await writes('modify', 'cancel_scheduled'), [])
  assert.equal(await evaluate(target, '#pickedCount', '', 'wait'), false)
  assert.deepEqual(await subjects(), [])
  await click(account(0)); await wait('#thread h1', first); await expectRows(inbox)
  console.log('PASS loading and failed lists cannot act on old rows; Change time preserves scheduled messages')

  await click(reader('more'))
  await wait(menu)
  await key('k', 4)
  await painted()
  assert.ok(await evaluate(target, menu, '', 'wait'), 'Command-K dismissed the action menu')
  assert.ok(!await evaluate(target, '#mv-react >>> #paletteRoot[open]', '', 'wait'), 'Command-K opened a second modal')
  await key('Escape'); await gone(menu)
  console.log('PASS j/k moves focus and opens mail; menu owns Command-K')

  await click(reader('done')); await expectRows(inbox.slice(1))
  await undo(); await expectRows(inbox)
  await pick(0, 1, 2)
  await click('[data-pick="done"]', 'Done'); await expectRows(inbox.slice(3))
  await undo(); await expectRows(inbox)
  await click('#moreViews[aria-expanded="false"]')
  await view('done')
  const done = await subjects()
  assert.ok(done.length >= 3)
  await pick(0, 2)
  await click('[data-pick="undone"]', 'Move to inbox')
  await expectRows(done.filter((_, i) => i !== 0 && i !== 2))
  await undo(); await expectRows(done)
  await view('inbox'); await expectRows(inbox)
  // A mixed group also contains mail that was already archived. Undo must
  // restore the inbox member without moving that other conversation to Inbox.
  await view('all')
  const all = await subjects(), archived = all.indexOf(done[0]), active = all.indexOf(first)
  assert.ok(archived >= 0 && active >= 0)
  await pick(archived, active); await click('[data-pick="done"]')
  await view('inbox'); await expectRows(inbox.slice(1))
  await undo(); await expectRows(inbox)
  console.log('PASS Done, bulk Done, Move to inbox and exact undo, including mixed selections')

  await click(`${row(1)} > button.row-open`)
  await wait('#thread h1', group)
  const privateNote = 'This note is only for the last message.'
  await key('q'); await wait('#qrBody:focus')
  await call('Input.insertText', { text: privateNote }); await key('Escape')
  await key('N', 8)
  const earlier = '#thread .msg.focus[data-i="7"]'
  await wait(earlier)
  // Inspect the outgoing content, not just the (empty) editor: the forwarded
  // message and earlier text are assembled only when building the request.
  async function checkEarlier(mode) {
    await wait('#cBody')
    const req = await evaluate(async () => (await import(new URL('/composer.js', location.href).href)).buildReq(true))
    assert.equal(req.meta.mode, mode)
    assert.equal(req.meta.text, '')
    assert.match(req.html, /Shall we meet there at ten\?/)
    assert.doesNotMatch(req.html, /Ten is perfect\./)
    assert.ok(!req.html.includes(privateNote))
    await click(composer + '#cClose'); await gone('#composer')
    assert.equal(await evaluate(() => document.querySelector('#qrBody').value), privateNote)
  }
  for (const mode of ['reply', 'replyAll']) {
    const pos = await until(() => evaluate(target, `${earlier} .msg-toggle`, '', 'hit'), 'earlier message header')
    await call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...pos })
    await click(`${earlier} [data-msg-menu]`)
    await click(`[data-mreply="${mode}:7"]`)
    await checkEarlier(mode)
  }
  await click(reader('forward')); await checkEarlier('forward')
  await key('k', 4); await wait(palette + ' [role="combobox"]:focus')
  await call('Input.insertText', { text: 'Forward' })
  await wait(palette + ' [role="option"][aria-selected="true"]', 'Forward')
  await key('Enter'); await checkEarlier('forward')
  await key('f'); await checkEarlier('forward')
  await click(reader('reply'), 'Continue reply'); await wait('#cBody', privateNote)
  const resumed = await evaluate(async () => (await import(new URL('/composer.js', location.href).href)).buildReq(true))
  assert.match(resumed.html, /Ten is perfect\./)
  await click(composer + '#cCancel'); await click('#askBox [data-ask="yes"]'); await gone('#composer')
  await key('n'); await wait('#thread .msg.focus[data-i="8"]')
  console.log('PASS older replies and focused forwards keep the quick reply with its original message')
  for (const [shortcut, cc] of [['r', ''], ['a', 'jo@example.org']]) {
    const sentence = cc ? 'Both of you can leave the van here.' : 'I have the keys, Mara.'
    await key('q'); await wait('#qrBody:focus')
    await call('Input.insertText', { text: sentence }); await key('Escape'); await key(shortcut)
    await wait(composer + 'h2', cc ? 'Reply all · 2 recipients' : 'Reply')
    await wait('#cBody', sentence)
    const recipients = await evaluate(() => {
      const root = document.querySelector('#composer').shadowRoot
      return ['cTo', 'cCc', 'cBcc'].map(id => root.getElementById(id).value.match(/[\w.-]+@[\w.-]+/g) || [])
    })
    assert.deepEqual(recipients, [['mara@example.org'], cc ? [cc] : [], []])
    if (!cc) {
      await click(composer + '#cCancel'); await click('#askBox [data-ask="yes"]'); await gone('#composer')
    }
  }
  console.log('PASS quick reply text is preserved; r addresses only the sender, a includes Cc')
  const answer = 'I can bring the trolley and two blankets.'
  await type('#cBody', answer); await click(composer + '#cSend')
  await click('#undoBtn'); await wait('#cBody', answer)
  assert.ok(await evaluate(() => document.querySelector('#composer').shadowRoot.getElementById('cCc').value.includes('jo@')))
  await click(composer + '#cSendOptions')
  await click('[role="menu"] [data-menu]', 'Send later')
  await wait('#wTitle', 'Send later'); await click('#wList button'); await gone('#composer')
  await view('scheduled'); await wait('#list [data-i]', group)
  await click('#list [data-i] button.row-open', group); await wait('#thread', answer)
  console.log('PASS reply all, send, undo restores recipients and text, send later')

  await view('inbox'); await wait('#thread h1', first)
  await click(reader('snooze')); await wait('#wTitle', 'Snooze'); await click('#wList button')
  await expectRows(inbox.slice(1)); await view('snoozed'); await wait('#list [data-i]', first)
  await view('inbox'); await undo(); await expectRows(inbox)
  await click(`${row(0)} > button.row-open`); await wait('#thread h1', first)
  await key('l'); await click('#lList [role="option"][aria-checked="true"]', 'Workshop')
  await gone('#labels'); await key('l'); await wait('#lList [role="option"][aria-checked="false"]', 'Workshop')
  await key('Escape'); await gone('#labels')
  await type('#search', 'from:tavi in:inbox'); await wait('#searchHint', 'Local results')
  await wait('#list:not([aria-busy]) [data-i]', first)
  const local = await subjects()
  assert.ok(local.includes('Hold the paper order?') && !local.includes(group))
  await key('Enter'); await wait('#searchHint', 'Gmail and local')
  await wait('#list:not([aria-busy]) [data-i]'); await expectRows(local)
  await click('#clearSearch'); await expectRows(inbox)
  await click('#list [data-i] > button.row-open', 'First you hear the wings')
  await wait('#thread', 'Images blocked')
  await until(() => evaluate(() => {
    const doc = document.querySelector('#thread iframe[data-from]')?.contentDocument
    const guide = doc?.querySelector('img[src="https://siltletter.test/guide.jpg"]')
    return guide?.complete && !guide.naturalWidth && doc.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content.includes('img-src data: cid: blob:')
  }), 'newsletter image blocked in sandbox')
  console.log('PASS snooze, label change, local then Gmail search, blocked newsletter picture')

  await rejectNext('unsubscribe', 'One-click request failed.')
  const beforeUnsubscribe = await scheduled()
  await key('u', 4); await wait('#askTitle', 'siltletter.test')
  await key('u', 4); await painted()
  assert.deepEqual(await writes('unsubscribe'), [])
  await click('#askBox [data-ask="yes"]')
  await wait('#askTitle', 'Send this unsubscribe email?')
  await wait('#askText', 'leave@example.org')
  assert.deepEqual(await evaluate(() => [...document.querySelectorAll('#askText dd, #askText .sch-preview')].map(el => el.textContent)),
    ['nell@example.com', 'leave@example.org', 'Unsubscribe from Along the Silt', 'Please remove me from the weekly list.'])
  assert.deepEqual((await writes('unsubscribe', 'send')).map(w => w.args.method), ['one-click'])
  assert.deepEqual(await scheduled(), beforeUnsubscribe)
  await click('#askBox [data-ask="yes"]')
  await wait('#toast #undoBtn')
  assert.deepEqual((await writes('unsubscribe', 'send')).map(w => w.args.method), ['one-click', 'email'])
  assert.equal((await scheduled()).filter(job => job.summary.to === 'leave@example.org' && job.summary.undo).length, 1)
  await click('#toast #undoBtn'); await wait('#toast', 'Send cancelled')
  assert.deepEqual(await scheduled(), beforeUnsubscribe)
  assert.deepEqual(await subjects(), inbox)
  console.log('PASS one-click failure shows the whole email before Send, Undo cancels it and keeps the conversation')

  await click(`${row(2)} > button.row-open`); await click('#thread [data-thumb="0:0"]')
  await wait('#pvBody img')
  const refusal = 'This file is not a picture or a PDF. Save it and open it yourself.'
  await rejectNext('open_attachment', refusal)
  await click('#pvOpen'); await wait('#toast', refusal); await click('#toast button', 'Save')
  const files = await writes('open_attachment', 'save_attachment')
  assert.deepEqual(files.map(r => r.cmd), ['open_attachment', 'save_attachment'])
  assert.deepEqual(files[1].args, files[0].args)
  await click('#pvClose'); await gone('#preview')
  console.log('PASS system viewer refusal explains why and offers Save for the same file')

  await click('#settingsBtn'); await wait('[data-pref="theme"] [data-v="night"][aria-pressed="true"]')
  await click('[data-pref="theme"] [data-v="light"]'); await wait('html[data-theme="light"]')
  await click('#settings [data-close]'); await gone('#settings')
  const start = await evaluate(() => performance.timeOrigin)
  await call('Page.reload')
  await until(async () => {
    try { return await evaluate(start => performance.timeOrigin !== start && document.readyState === 'complete', start) }
    catch (e) { if (/context.*destroyed|Cannot find context/i.test(e.message)) return false; throw e }
  }, 'reload')
  await wait('html[data-theme="light"]'); await wait('#thread h1', first)
  console.log('PASS theme choice survives reload')

  await key('r')
  const unsent = 'I need to check the type before I send this.'
  await type('#cBody', unsent)
  for (const mode of ['calendar', 'chats']) {
    await click(`[data-mode="${mode}"]`); await wait(`[data-mode="${mode}"][aria-current="true"]`)
    await key('k', 4); await type(palette + ' [role="combobox"]', 'send'); await painted()
    const labels = await evaluate(() => [...document.querySelector('#mv-react').shadowRoot.querySelectorAll('#mv-commands [role=option]')]
      .map(b => b.querySelector('span').textContent))
    assert.ok(!labels.some(label => /^send(?:$| later)/i.test(label)), `${mode} offered Send`)
    await key('Escape'); await gone(palette)
    await key('Enter', 4); await painted()
    assert.deepEqual(await writes('send', 'schedule_send'), [])
    await click('[data-mode="mail"]'); await wait('#cBody', unsent)
  }
  await click(composer + '#cCancel'); await click('#askBox [data-ask="yes"]'); await gone('#composer')
  console.log('PASS Calendar and Chats cannot send a hidden draft via palette or shortcut')

  await click('[data-mode="calendar"]'); await click('#cvNew')
  const title = 'Deliver the new proofs'
  await type('#evSummary', title); await click('#evCancel')
  await wait('#askTitle', 'Discard'); await click('[data-ask="no"]'); await gone('#askBox')
  assert.equal(await evaluate(() => document.getElementById('evSummary').value), title)
  await click('#evCancel'); await click('[data-ask="yes"]'); await gone('#event')
  await click('[data-mode="chats"]'); await click('#chatList [data-chat] button[aria-current]', 'Tavi Sen')
  const chat = 'See you at the press at four.'
  await type('#chatConv textarea', chat); await click('#chatConv button[type="submit"]')
  await wait('#chatConv', chat); await wait('#chatList [data-chat]', chat)
  assert.equal(await evaluate(() => document.querySelector('#chatConv textarea').value), '')
  console.log('PASS event discard confirmation and chat delivery')

  await click('[data-mode="mail"]'); await click(`${row(0)} > button.row-open`); await wait('#thread h1', first)
  await key('p'); await wait('#psVip[aria-pressed="true"]')
  await click('#settingsBtn'); await wait('#settingsNav')
  await resize(390, 844); await click('#settings [data-close]'); await gone('#settings')
  await wait('#person[aria-modal="true"] #psVip')
  await click('#psVip'); await wait('#psVip[aria-pressed="false"]')
  await key('e'); await painted()
  assert.ok(await evaluate(target, '#person', '', 'wait'), 'e dismissed the person sheet')
  await click('#psClose'); await gone('#person')
  if (await evaluate(target, '#backBtn', '', 'wait')) await click('#backBtn')
  await expectRows(inbox)
  await click(`${row(0)} > button.row-open`); await wait('#thread h1', first)
  await click('#backBtn'); await wait('#sideBtn')
  console.log('PASS resizing beneath Settings keeps Person usable, blocks mail shortcuts and releases the list')

  await resize(1280, 800)
  await call('Page.navigate', { url: new URL('?unsubscribe=page&unverified=1', url).href })
  await until(async () => {
    try { return await evaluate(() => location.search.includes('unverified') && document.readyState === 'complete') }
    catch (e) { if (/context.*destroyed|Cannot find context/i.test(e.message)) return false; throw e }
  }, 'page unsubscribe scene')
  await click('#list [data-i] > button.row-open', 'First you hear the wings')
  await wait('.imgbar', 'Gmail couldn’t verify')
  // Activate by keyboard: the frame can still move as the inline photo loads.
  await until(() => evaluate(() => {
    const frame = document.querySelector('#thread iframe[data-from]')
    const doc = frame?.contentDocument, link = doc?.querySelector('a[href="https://siltletter.test/walk"]')
    if (!link || frame.inert || !doc.querySelector('meta[http-equiv="Content-Security-Policy"]')) return false
    link.focus()
    return document.activeElement === frame && doc.activeElement === link
  }), 'link in unverified mail')
  await key('Enter'); await wait('#laHint', 'Gmail couldn’t verify')
  await click('#linkAsk [data-la="no"]'); await gone('#linkAsk')
  await key('u', 4); await wait('#laTitle', 'unsubscribe page')
  assert.deepEqual(await writes('open_link', 'send'), [])
  await click('#linkAsk [data-la="yes"]'); await wait('#toast', 'Finish unsubscribing there')
  assert.deepEqual((await writes('open_link')).map(w => w.args.url), ['https://siltletter.test/leave'])
  assert.deepEqual(await subjects(), inbox)
  console.log('PASS failed sender checks override both exceptions; unsubscribe opens the reviewed page without archiving')

  await call('Page.navigate', { url: new URL('?theme=light', url).href })
  await wait('#thread h1', first)
  const offer = '#agentOffer'
  const proposal = (subject, kind) => evaluate((s, k) => demoProposal(s, k), subject, kind)
  const capture = async scene => {
    if (!process.env.MAILVIEW_SHOTS) return
    await painted()
    const { data } = await call('Page.captureScreenshot', { format: 'png' })
    await writeFile(`${process.env.MAILVIEW_SHOTS}/${scene}.png`, Buffer.from(data, 'base64'))
  }
  const review = composer + '.agent-note'
  await resize(1280, 820)
  await click('#settingsBtn'); await wait('#settingsNav')
  await proposal('During a dialog'); await wait(offer, 'During a dialog')
  await gone('#composer')
  await click('#settings [data-close]'); await gone('#settings')
  await click(offer + ' .icon-btn'); await gone(offer)
  await click('#composeBtn')
  await type(composer + '#cTo', 'owner@example.org')
  await type('#cBody', 'My own words')
  await proposal('First proposal')
  await painted()
  assert.equal(await evaluate(() => document.activeElement.id), 'cBody')
  assert.equal(await evaluate(() => document.querySelector('#cBody').innerText), 'My own words')
  await wait(offer, 'Draft from Claude: First proposal')
  await key('Enter', 4)
  await wait('#undoBtn')
  assert.equal((await writes('send')).at(-1).args.req.to, 'owner@example.org')
  await proposal('Second proposal')
  await wait(offer, '2 drafts')
  await click('#undoBtn'); await wait('#cBody', 'My own words')
  await click(composer + '#cClose'); await gone('#composer')
  for (const s of ['First proposal', 'Second proposal']) {
    await click(offer + ' button', 'Open')
    await wait(review, 'Drafted by Claude')
    assert.equal(await evaluate(() => document.querySelector('#composer').shadowRoot.querySelector('#cSubject').value), s)
    await click(composer + '#cClose'); await gone('#composer')
  }
  await gone(offer)
  await type('#qrBody', 'My quick reply')
  await proposal('Event proposal', 'event')
  await wait(offer, 'Event from Claude')
  assert.equal(await evaluate(() => document.activeElement.value), 'My quick reply')
  await key('a', 2); await call('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Backspace', windowsVirtualKeyCode: 8 })
  await click(offer + ' button', 'Open'); await wait('#event:not([hidden])')
  await key('Enter', 4); await painted()
  assert.deepEqual(await writes('create_event'), [])
  await click('#evCancel'); await gone('#event')
  await click('#search')
  await proposal('While searching')
  await wait(offer, 'While searching')
  assert.equal(await evaluate(() => document.activeElement.id), 'search')
  await evaluate(() => { proof.hold = 'open_draft' })
  await click(offer + ' button', 'Open')
  await until(() => evaluate(() => !!proof.pending), 'reading the queued draft')
  await click('#search')
  await evaluate(() => proof.pending()); await painted()
  assert.equal(await evaluate(() => document.activeElement.id), 'search')
  await gone('#composer')
  await click(offer + ' button', 'Open'); await wait(review)
  await capture('light-simple')
  await click(composer + '#cClose'); await gone('#composer')
  await evaluate(() => { proof.writes.length = 0 })
  await proposal('Review details', 'reply'); await wait(review, 'guest@example.org')
  await wait(review, 'Not in this conversation')
  await wait(review, 'No previous mail to')
  await wait(review, 'Bcc')
  await wait(review, '/home/editor/Documents/Proofs/changes.txt')
  await wait(review, '“Check the <final> copy before sharing.”')
  await wait(review, 'Reply to')
  await capture('light-reply')
  await key('Enter', 4); await key('Enter', 12); await painted()
  assert.deepEqual(await writes('send', 'schedule_send'), [])
  await wait('#toast', 'Review')
  await type('#cBody', 'One change. ')
  await click(composer + '#cClose'); await gone('#composer')
  await view('drafts')
  const replySubject = await evaluate(() => document.querySelector('#list .draft-writer').closest('.row-open').querySelector('.subj').textContent)
  await click('#list .row-open', 'Drafted by Claude'); await click('[data-draft-edit]'); await wait(review, 'guest@example.org')
  await key('Enter', 4); await painted()
  assert.deepEqual(await writes('send'), [])
  await click('#cBody'); await key('Enter', 4); await wait('#undoBtn')
  const sent = (await writes('send')).at(-1).args.req
  assert.ok(!sent.html.includes('before sharing.'))
  assert.equal(atob(sent.uploads[0].data), 'Revision')
  await click('#undoBtn'); await wait(review)
  await click('#cBody'); await key('a', 2); await call('Input.insertText', { text: 'Entirely my own message.' })
  await gone(review)
  await click(composer + '#cClose'); await gone('#composer')
  await view('inbox'); await view('drafts')
  await wait('#list .row-open', replySubject)
  assert.ok(await evaluate(subject => [...document.querySelectorAll('#list .row-open')].some(row =>
    row.textContent.includes(subject) && !row.textContent.includes('Drafted by Claude')), replySubject))
  await click('#list .row-open', replySubject); await click('[data-draft-edit]')
  await wait('#cBody', 'Entirely my own message.'); await gone(review)
  console.log('PASS agent drafts and events wait their turn, preserve Undo and require review')

  for (const theme of ['night', 'light']) {
    for (const mobile of [false, true]) {
      await resize(mobile ? 390 : 1280, mobile ? 844 : 820)
      await call('Emulation.setTouchEmulationEnabled', { enabled: mobile })
      await call('Page.navigate', { url: `${url}?theme=${theme}&remote=${Number(mobile)}` })
      await wait(`html[data-theme="${theme}"] #list .row-open`)
      const tap = async (selector, text = '') => {
        const pos = await until(() => evaluate(target, selector, text, 'hit'), `tap ${selector} ${text}`)
        await call('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [pos] })
        await call('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      }
      for (const kind of ['draft', 'reply']) {
        await proposal('Review this draft', kind)
        if (mobile) {
          await tap('#sideBtn'); await tap('[data-view="drafts"]')
          await tap('#list .row-open', 'Drafted by Claude')
          await tap('[data-draft-edit]')
        }
        await wait(review, kind === 'reply' ? 'guest@example.org' : 'shorter update')
        assert.ok(await evaluate(() => {
          const note = document.querySelector('#composer').shadowRoot.querySelector('.agent-note')
          return note.scrollWidth <= note.clientWidth && note.getBoundingClientRect().top >= 0
        }))
        await capture(`${theme}-${mobile ? 'phone' : 'desktop'}-${kind}`)
        if (mobile) {
          await tap(composer + '#cClose'); await gone('#composer')
          if (await evaluate(target, '#backBtn', '', 'wait')) await tap('#backBtn')
          await tap('#sideBtn'); await tap('[data-view="inbox"]'); await wait('#list .row-open', first)
        } else { await click(composer + '#cClose'); await gone('#composer') }
      }
    }
  }
  console.log('PASS agent notes in both themes, desktop and paired phone Drafts')

  await call('Emulation.setTouchEmulationEnabled', { enabled: false })
  await resize(1440, 900)
  await call('Page.navigate', { url })
  await wait('#thread h1', first)
  await click('#composeBtn')
  await type(composer + '#cTo', 'reader@example.org')
  const text = 'Keep this draft until it is saved.'
  await type('#cBody', text)
  await rejectNext('save_draft', 'Cannot reach the host.')
  await click(composer + '#cClose')
  await wait(composer + '.draft-status', 'Not saved')
  await wait('#cBody', text)
  await click(composer + '.draft-status button', 'Retry')
  await wait(composer + '.draft-status', 'Saved')
  const saves = await writes('save_draft')
  assert.equal(saves.at(-1).args.req.meta.text, text)
  await click(composer + '#cCancel'); await click('[data-ask="yes"]'); await gone('#composer')
  await undo(); await wait('#toast', 'Undone')
  await view('drafts'); await wait('#thread', text)
  await click('[data-draft-edit]'); await wait('#cBody', text)
  assert.equal(await evaluate(() => document.querySelector('#composer').shadowRoot.getElementById('cTo').value), 'reader@example.org')
  await click(composer + '#cSendOptions'); await click('[data-menu]', 'Remind me if no reply')
  await click('[data-menu]', 'In 2 days'); await click(composer + '#cClose'); await gone('#composer')
  await click('[data-draft-edit]'); await wait(composer + '.compose-reminder', '2 days')
  await click(composer + '#cClose'); await gone('#composer')
  console.log('PASS failed Close, Retry, Undo discard and reopening a saved reminder')

  await view('inbox')
  await evaluate(() => { proof.writes.length = 0 })
  await pick(0, 1, 2, 3, 4, 5, 6, 7)
  await click('[data-pick="label"]'); await click('#lList [role="option"]', 'Family')
  await wait('#toast', 'Family')
  const changesByAccount = await writes('modify')
  const labels = changesByAccount.filter(({ args }) => args.add.length)
  assert.equal(labels.length, 8)
  const ids = await evaluate(async () => Object.fromEntries(await Promise.all(
    (await window.__TAURI__.core.invoke('get_accounts')).map(async ({ email: account }) => [
      account, (await window.__TAURI__.core.invoke('list_labels', { account })).find(l => l.name === 'Family').id,
    ]))))
  for (const { args } of labels) assert.deepEqual(args.add, [ids[args.account]])
  await undo(); await wait('#toast', 'Undone')
  const removed = (await writes('modify')).filter(({ args }) => args.remove.includes(ids[args.account]))
  assert.deepEqual(removed.map(({ args }) => args.id).sort(), labels.map(({ args }) => args.id).sort())
  console.log('PASS a mixed-account selection and Undo use the right local label IDs')

  await click('#composeBtn')
  await type(composer + '#cTo', 'reader@example.org')
  await type('#cBody', 'After the first save')
  await wait(composer + '.draft-status', 'Saved')
  const beforeSwitch = (await writes('save_draft')).at(-1).args.req
  await click(composer + '#cTo'); await key('Tab', 8)
  assert.equal(await evaluate(() => document.querySelector('#composer').shadowRoot.activeElement?.id), 'cFrom')
  const index = await evaluate(() => document.querySelector('#composer').shadowRoot.activeElement.selectedIndex)
  await key(index ? 'Home' : 'End')
  await click(composer + '#cClose'); await gone('#composer')
  const afterSwitch = (await writes('save_draft')).at(-1).args.req
  assert.notEqual(afterSwitch.account, beforeSwitch.account)
  assert.equal(afterSwitch.meta.account, afterSwitch.account)
  assert.equal(afterSwitch.draftId, null)
  assert.equal(afterSwitch.threadId, null)
  console.log('PASS changing From after autosave does not reuse another mailbox’s draft or thread')

  await click('#composeBtn')
  await type(composer + '#cTo', 'reader@example.org')
  await type('#cBody', 'Keep these edits')
  await wait(composer + '.draft-status', 'Saved')
  await rejectNext('save_draft', 'This draft was already sent or discarded on another device.')
  await type('#cBody', ' here')
  await click(composer + '#cClose')
  await wait('#askBox', 'Save your edits as a new draft?')
  await click('#askBox [data-ask="no"]')
  await wait('#cBody', 'Keep these edits here')
  await click(composer + '#cClose')
  await wait('#askBox', 'Save your edits as a new draft?')
  await click('#askBox [data-ask="yes"]')
  await gone('#composer')
  const [missing, replacement] = (await writes('save_draft')).slice(-2).map(w => w.args.req)
  assert.ok(missing.draftId)
  assert.equal(replacement.draftId, null)
  assert.equal(replacement.threadId, null)
  assert.equal(replacement.account, missing.account)
  assert.equal(replacement.meta.text, missing.meta.text)
  assert.match(replacement.meta.text, /here/)
  console.log('PASS closing a missing draft keeps its edits until a new save is agreed')

  const holdSave = async text => {
    await click('#composeBtn')
    await type(composer + '#cTo', 'reader@example.org')
    await evaluate(() => { proof.hold = 'save_draft'; proof.writes.length = 0 })
    await type('#cBody', text)
    await until(() => evaluate(() => !!proof.pending), 'save in flight')
  }
  const slow = question => until(() => evaluate(target, '#askBox', question, 'wait'), question, 25000)
  await holdSave('A slow save')
  await click(composer + '#cClose')
  await wait(composer + '.draft-status', 'Still saving')
  await click(composer + '#cClose'); await wait('#toast', 'Still saving')
  await slow('Close without waiting?')
  await click('#askBox [data-ask="no"]')
  await wait('#cBody', 'A slow save')
  await click(composer + '#cSend')
  await wait('#undoBtn')
  assert.equal((await writes('send')).length, 1)
  assert.equal(await evaluate(() => !!proof.pending), true, 'Send must not wait for the save')
  await click('#undoBtn'); await wait('#cBody', 'A slow save')
  await click(composer + '#cCancel'); await click('#askBox [data-ask="yes"]')
  await slow('Discard without waiting?')
  await click('#askBox [data-ask="yes"]'); await gone('#composer')
  await evaluate(() => proof.pending())
  await undo(); await wait('#cBody', 'A slow save')
  await click(composer + '#cClose'); await gone('#composer')

  await holdSave('Closed too early')
  await click(composer + '#cClose')
  await slow('Close without waiting?')
  await click('#askBox [data-ask="yes"]'); await gone('#composer')
  await evaluate(() => { proof.reject = 'save_draft'; proof.reason = 'Cannot reach the host.'; proof.pending() })
  await until(async () => (await writes('save_draft')).length === 2, 'second try')
  await wait('#toast', 'Draft saved')
  assert.match((await writes('save_draft'))[1].args.req.meta.text, /Closed too early/)
  console.log('PASS a hanging save does not trap the writer, lose text or delay Send')

  await holdSave('Changed elsewhere')
  await evaluate(() => { proof.copied = true; proof.pending() })
  await wait('#toast', 'saved as a new draft')
  await click(composer + '#cClose'); await gone('#composer')
  await wait('#toast', 'saved as a new draft')
  await evaluate(() => { proof.copied = false })
  console.log('PASS a save beside a version from elsewhere says so')
}
