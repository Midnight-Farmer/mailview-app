// Watch / silence screenshots for web/proof/shots.mjs: the bell in the thread toolbar, its menu,
// and the bell marks in the list. Every name and address here is made up (see shots.mjs).
//
//   node web/proof/shots.mjs --port 8771 --notify-capture docs/screenshots/notify --prefix after-
//   node web/proof/shots.mjs --port 8771 --ui /path/to/main/ui --notify-capture docs/screenshots/notify --prefix before-
//
// Scenes: notify-list (the list; on a phone the list pane), notify-thread (the open conversation,
// watched), notify-menu (the bell menu open). Each at 1280x800 and 390x844, in Night and Light.
import { writeFile, mkdir } from 'node:fs/promises'
import { launchChrome } from './chrome.mjs'
import path from 'node:path'

// t0 (the open conversation) is watched, t3 is silenced. The other rows are at the default.
export const NOTIFY_FIX = { 'me@example.com|t0': 'watch', 'me@example.com|t3': 'silence' }

// Runs after the main and sorter mocks: answers thread_notify_list, then sets up the scene.
export const NOTIFY_MOCK = `(() => {
  const FIX = ${JSON.stringify(NOTIFY_FIX)};
  const base = window.__TAURI__.core.invoke;
  window.__TAURI__.core.invoke = (cmd, args) => {
    if (cmd === 'thread_notify_list') return Promise.resolve(FIX);
    if (cmd === 'set_thread_notify') return Promise.resolve({ account: args.account, thread_id: args.id, mode: args.mode });
    return base(cmd, args);
  };
  const open = new URLSearchParams(location.search).get('open') || '';
  if (!open.startsWith('notify')) return;
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  window.__notifyReady = false;
  addEventListener('load', async () => {
    for (let i = 0; i < 200 && !window.__sorterReady; i++) await sleep(50);
    const phone = matchMedia('(max-width: 760px)').matches;
    // The sorter mock goes back to the list on a phone. The thread scenes open it again.
    if (open !== 'notify-list' || !phone) { document.querySelector('#list [data-i]')?.click(); await sleep(400); }
    if (open === 'notify-menu') {
      if (phone) {
        document.getElementById('phoneMore').click();
        const items = document.querySelectorAll('[role="menu"][aria-label="Conversation actions"] [data-menu]');
        [...items].find(b => b.textContent.includes('Notifications:')).click();
      } else document.getElementById('tBell').click();
      await sleep(250);
    }
    await sleep(200);
    window.__notifyReady = true;
  });
})();`

export async function captureNotify({ port, dir, prefix = '', scenes }) {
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
    for (const theme of ['night', 'light']) {
      for (const [name, width, height, mobile] of [['desktop', 1280, 800, false], ['phone', 390, 844, true]]) {
        await call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile })
        await call('Emulation.setTouchEmulationEnabled', { enabled: mobile })
        for (const scene of scenes) {
          const tag = `${scene}-${theme}-${name}`
          errors.length = 0
          await call('Page.navigate', { url: `http://127.0.0.1:${port}/?open=${scene}&theme=${theme}` })
          let ready = false
          for (let i = 0; i < 150 && !ready; i++) {
            await new Promise(r => setTimeout(r, 100))
            try { ready = (await call('Runtime.evaluate', { expression: 'window.__notifyReady === true', returnByValue: true })).result.value === true } catch {}
          }
          if (!ready) { failures++; console.log(`  ${tag}: screen not ready`) }
          if (errors.length) { failures++; console.log(`  ${tag}: page errors: ${errors.join(' | ')}`) }
          const shot = await call('Page.captureScreenshot', { format: 'png' })
          const file = path.join(dir, `${prefix}${tag}.png`)
          await writeFile(file, Buffer.from(shot.data, 'base64'))
          console.log(file)
        }
      }
    }
    ws.close()
  } finally {
    await chrome.close()
  }
  console.log(failures ? `${failures} notify screens had problems` : 'notify screens ok')
  return failures
}
