// Sorter panel screenshots for web/proof/shots.mjs. Fake sort runs, "Needs you" threads,
// rules and a proposed rule. Every name, address and subject here is made up.
//
//   node web/proof/shots.mjs --port 8761 --sorter-capture docs/screenshots/sorter --prefix after-
//   node web/proof/shots.mjs --port 8761 --sorter-capture out --prefix before- --sorter-scenes inbox
//
// Scenes: inbox (no panel), sorter (Activity), sorter-tell (a proposed rule), sorter-needs, sorter-rules.
// Each scene is saved at 1280x800 and 390x844, in Night and Light.
import { writeFile, mkdir } from 'node:fs/promises'
import { launchChrome } from './chrome.mjs'
import path from 'node:path'

const ACCT = 'me@example.com'
const now = Date.now()
const min = 60000
const item = (id, from, subject, label, layer, extra = {}) => ({
  account: ACCT, id, from, subject, label, layer, category: '', confidence: 1, action: 'archive', putBack: false, ...extra,
})

export const SORTER_FIX = {
  state: {
    host: true, enabled: true, backend: 'claude', model: 'haiku', canChange: true, why: '',
    runs: [
      {
        runId: '20261214-151200-auto.jsonl', kind: 'auto', at: now - 12 * min, undone: false,
        items: [
          item('s1', 'Field Notes <news@fieldnotes.test>', 'This week in the field', 'Mailview/News', 'model', { category: 'news', confidence: 0.96, at: now - 12 * min }),
          item('s2', 'Buildwise <noreply@buildwise.test>', 'Daily log: 3 new photos on Elm St', 'Mailview/Notifications', 'Project app mail', { at: now - 12 * min }),
          item('s3', 'Pat Rivera <pat@example.com>', 'Can you sign the change order?', 'Mailview/Needs you', 'model', { category: 'keep', confidence: 0.92, action: 'label', at: now - 12 * min }),
        ],
      },
      {
        runId: '20261214-120400-manual.jsonl', kind: 'manual', at: now - 195 * min, undone: false,
        items: [
          item('s4', 'Shopline <deals@shopline.test>', 'Weekend sale: 30% off everything', 'Mailview/Marketing', 'Promotions', { at: now - 195 * min }),
          item('s5', 'GitHub <notifications@github.com>', '[acme/site] Run failed: build', 'Mailview/Notifications', 'GitHub notifications', { at: now - 195 * min }),
          item('s6', 'Harbor Bank <alerts@harborbank.test>', 'Your December statement is ready', 'Mailview/Receipts', 'model', { category: 'receipts', confidence: 0.91, putBack: true, at: now - 195 * min }),
        ],
      },
      {
        runId: '20261213-084000-auto.jsonl', kind: 'auto', at: now - 30 * 60 * min, undone: true,
        items: [
          item('s7', 'Trailhead Weekly <hello@trailhead.test>', 'Five new routes for winter', 'Mailview/Marketing', 'model', { category: 'marketing', confidence: 0.97, at: now - 30 * 60 * min }),
        ],
      },
    ],
    needsYou: [
      { account: ACCT, id: 'n1', from: 'Pat Rivera <pat@example.com>', subject: 'Can you sign the change order?', date: now - 12 * min, unread: true },
      { account: ACCT, id: 'n2', from: 'Kim Park <kim@example.com>', subject: 'Contract edits on page 3', date: now - 50 * min, unread: true },
      { account: ACCT, id: 'n3', from: 'Lee Grant <lee@example.com>', subject: 'Site walk Friday at 9?', date: now - 26 * 60 * min, unread: false },
    ],
    rules: [
      { name: 'Security alerts stay', match: { subjectRegex: '(?i)security alert|new sign-in' }, label: 'Mailview/Needs you', archive: false },
      { name: 'Meeting reminders stay', match: { subjectRegex: '(?i)reminder|starts in' }, label: 'Mailview/Needs you', archive: false },
      { name: 'Project app mail', match: { fromDomain: 'buildwise.test' }, label: 'Mailview/Notifications', archive: true },
      { name: 'GitHub notifications', match: { fromAddress: 'notifications@github.com' }, label: 'Mailview/Notifications', archive: true },
      { name: 'Promotions', match: { gmailCategory: 'CATEGORY_PROMOTIONS', knownContact: false }, label: 'Mailview/Marketing', archive: true },
      { name: 'Social', match: { gmailCategory: 'CATEGORY_SOCIAL', knownContact: false }, label: 'Mailview/Social', archive: true },
    ],
  },
  proposal: {
    rule: { name: 'Harbor Bank to Banking', match: { fromDomain: 'harborbank.test' }, label: 'Mailview/Banking', archive: true },
    count: 3,
    samples: [
      { account: ACCT, id: 'p1', from: 'Harbor Bank <alerts@harborbank.test>', subject: 'Your December statement is ready', date: now - 40 * min },
      { account: ACCT, id: 'p2', from: 'Harbor Bank <alerts@harborbank.test>', subject: 'A deposit of $1,250.00 posted', date: now - 26 * 60 * min },
      { account: ACCT, id: 'p3', from: 'Harbor Bank <no-reply@mail.harborbank.test>', subject: 'New sign-in on your account', date: now - 50 * 60 * min },
    ],
  },
  instruction: 'label Harbor Bank mail as Banking and archive it',
}

// Runs after the main mock: wraps its invoke for the sorter commands, then opens the panel.
export const SORTER_MOCK = `(() => {
  const FIX = ${JSON.stringify(SORTER_FIX)};
  const base = window.__TAURI__.core.invoke;
  window.__TAURI__.core.invoke = (cmd, args) => {
    if (cmd === 'sorter_state') return Promise.resolve(FIX.state);
    if (cmd === 'sorter_propose') return new Promise(r => setTimeout(() => r(FIX.proposal), 150));
    if (cmd === 'chat_list') return Promise.resolve([]);
    if (cmd === 'sort_preview') return Promise.resolve({ items: [], log: '', warning: null });
    return base(cmd, args);
  };
  const q = new URLSearchParams(location.search);
  const open = q.get('open') || '';
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  // Back would save and close a phone draft just as the capture starts.
  if (['composer', 'reply', 'palette'].includes(open)) return;
  window.__sorterReady = false;
  addEventListener('load', async () => {
    for (let i = 0; i < 200 && !window.__shotReady; i++) await sleep(50);
    if (matchMedia('(max-width: 760px)').matches) { document.getElementById('backBtn')?.click(); await sleep(300); }
    if (open.startsWith('sorter')) {
      const phone = matchMedia('(max-width: 760px)').matches;
      if (phone) document.getElementById('sideBtn').click();
      const btn = document.getElementById(phone ? 'phoneSorter' : 'sorterBtn');
      if (btn) {
        btn.click();
        for (let i = 0; i < 60 && !document.querySelector('#sorter [data-sr-run], #sorter .sr-empty'); i++) await sleep(50);
        if (open === 'sorter-rules') document.querySelector('[data-sr-tab="rules"]')?.click();
        if (open === 'sorter-needs') document.querySelector('[data-sr-tab="needs"]')?.click();
        if (open === 'sorter-tell') {
          const t = document.getElementById('srText');
          if (t) {
            t.value = FIX.instruction;
            t.dispatchEvent(new Event('input', { bubbles: true }));
            document.getElementById('srPropose')?.click();
            for (let i = 0; i < 60 && !document.querySelector('#sorter .sr-proposal'); i++) await sleep(50);
          }
        }
      }
    }
    await sleep(400);
    window.__sorterReady = true;
  });
})();`

export async function captureSorter({ port, dir, prefix = '', scenes }) {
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
    ws.onmessage = ev => {
      const m = JSON.parse(ev.data)
      if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result) }
    }
    const call = (method, params = {}) => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })) })
    await call('Page.enable')
    await call('Runtime.enable')
    const errors = []
    ws.addEventListener('message', ev => {
      const m = JSON.parse(ev.data)
      if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text)
    })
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
            try {
              const r = await call('Runtime.evaluate', { expression: 'window.__sorterReady === true', returnByValue: true })
              ready = r.result.value === true
            } catch {}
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
  console.log(failures ? `${failures} sorter screens had problems` : 'sorter screens ok')
  return failures
}
