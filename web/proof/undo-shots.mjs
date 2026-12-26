// Undo screenshots for web/proof/shots.mjs: the toast after archiving unread mail (the sorter
// offers a rule for that sender) and the list with the Undo button after two archives.
// Every name and address here is made up (see shots.mjs).
//
//   node web/proof/shots.mjs --port 8781 --undo-capture docs/screenshots/undo --prefix after- --undo-check
//   node web/proof/shots.mjs --port 8781 --ui /path/to/main/ui --undo-capture docs/screenshots/undo --prefix before-
//
// Scenes: undo-toast (4 s after archiving unread mail: the old screen had replaced the Undo with
// the rule offer by then), undo-list (two archives, toasts gone). 1280x800 and 390x844, Night.
// --undo-check then presses the Undo button twice and checks both archives came back, newest first.
import { writeFile, mkdir } from 'node:fs/promises'
import { launchChrome } from './chrome.mjs'
import path from 'node:path'

// Runs after the other mocks: offers a sort rule for unread mail, records modify calls, sets up the scene.
export const UNDO_MOCK = `(() => {
  const base = window.__TAURI__.core.invoke;
  window.__undoCalls = [];
  window.__TAURI__.core.invoke = (cmd, args) => {
    if (cmd === 'modify') window.__undoCalls.push({ id: args.id, add: args.add || [], remove: args.remove || [] });
    if (cmd === 'sort_note_archive') return Promise.resolve(args.id === 't1' ? { email: 'bea@example.com' } : null);
    return base(cmd, args);
  };
  const open = new URLSearchParams(location.search).get('open') || '';
  if (!open.startsWith('undo')) return;
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const wait = async (fn, tries = 100) => { for (let i = 0; i < tries && !fn(); i++) await sleep(50); return fn(); };
  // Desktop: the row's own Done button. Phone: select the row, then Done in the bar.
  const archive = subject => {
    const row = [...document.querySelectorAll('#list [data-i]')].find(r => r.textContent.includes(subject));
    const done = row?.querySelector('[data-ract="done"]');
    if (done) return done.click();
    row.querySelector('[data-key="x"]').click();
    document.querySelector('#phoneActions [data-pact="done"]').click();
  };
  window.__undoReady = false;
  addEventListener('load', async () => {
    await wait(() => window.__sorterReady === true, 200);
    await wait(() => document.querySelector('#list [data-i]'));
    archive('Lunch Thursday?');
    if (open === 'undo-toast') await sleep(4000);
    if (open === 'undo-list') { await sleep(600); archive('Your invoice is ready'); await sleep(9000); }
    window.__undoReady = true;
  });
})();`

// In the page: press the Undo button twice. Both archives must come back, newest first.
const CHECK = `(async () => {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const btn = document.getElementById('undoCtl');
  if (!btn || btn.hidden) return { ok: false, why: 'no Undo button' };
  const title1 = btn.getAttribute('aria-label');
  const before = window.__undoCalls.length;
  btn.click(); await sleep(300);
  const title2 = btn.hidden ? '' : btn.getAttribute('aria-label');
  btn.click(); await sleep(300);
  const back = window.__undoCalls.slice(before).filter(c => c.add.includes('INBOX')).map(c => c.id);
  const ok = /marked done 1/.test(title1) && back.join() === 't2,t1' && btn.hidden;
  return { ok, title1, title2, back, hiddenAfter: btn.hidden };
})()`

export async function captureUndo({ port, dir, prefix = '', scenes, check = false }) {
  await mkdir(dir, { recursive: true })
  const debugPort = port + 1000
  const chrome = await launchChrome({ debugPort, args: ['--hide-scrollbars'] })
  let failures = 0
  try {
    let target
    for (let i = 0; i < 200 && !target; i++) {
      try { target = (await fetch(`http://127.0.0.1:${debugPort}/json/list`).then(r => r.json())).find(t => t.type === 'page') } catch {}
      if (!target) await new Promise(r => setTimeout(r, 100))
    }
    if (!target) throw new Error('Chrome did not start')
    const ws = new WebSocket(target.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject })
    let seq = 0
    const pending = new Map()
    const errors = []
    ws.onmessage = ev => {
      const m = JSON.parse(ev.data)
      if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text)
      if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result) }
    }
    const call = (method, params = {}) => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })) })
    await call('Page.enable')
    await call('Runtime.enable')
    for (const [name, width, height, mobile] of [['desktop', 1280, 800, false], ['phone', 390, 844, true]]) {
      await call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile })
      await call('Emulation.setTouchEmulationEnabled', { enabled: mobile })
      for (const scene of scenes) {
        const tag = `${scene}-night-${name}`
        errors.length = 0
        await call('Page.navigate', { url: `http://127.0.0.1:${port}/?open=${scene}&theme=night` })
        let ready = false
        for (let i = 0; i < 300 && !ready; i++) {
          await new Promise(r => setTimeout(r, 100))
          try { ready = (await call('Runtime.evaluate', { expression: 'window.__undoReady === true', returnByValue: true })).result.value === true } catch {}
        }
        if (!ready) { failures++; console.log(`  ${tag}: screen not ready`) }
        if (errors.length) { failures++; console.log(`  ${tag}: page errors: ${errors.join(' | ')}`) }
        const shot = await call('Page.captureScreenshot', { format: 'png' })
        const file = path.join(dir, `${prefix}${tag}.png`)
        await writeFile(file, Buffer.from(shot.data, 'base64'))
        console.log(file)
        if (check && scene === 'undo-list') {
          const r = (await call('Runtime.evaluate', { expression: CHECK, awaitPromise: true, returnByValue: true })).result.value
          console.log(`  ${tag} check: ${JSON.stringify(r)}`)
          if (!r?.ok) failures++
        }
      }
    }
    ws.close()
  } finally {
    await chrome.close()
  }
  console.log(failures ? `${failures} undo screens had problems` : 'undo screens ok')
  return failures
}
