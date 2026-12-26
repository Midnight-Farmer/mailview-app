// Pictures in mail and chats, for web/proof/shots.mjs. A thread with picture files and a
// cid: picture in the text, and a Google Chat conversation with pictures and a file.
// The pictures are drawn on a canvas in the page. Every name, address and number here is made up.
//
//   node web/proof/shots.mjs --port 8762 --img-capture docs/screenshots/images --prefix after-
//   node web/proof/shots.mjs --port 8762 --ui /old/ui --img-capture docs/screenshots/images --prefix before- --chat-names
//
// --chat-names: chat attachments come as names only, as the core sent them before pictures.
// Scenes: img-mail (the thread), img-files (scrolled to the files), img-preview (a picture
// file opened), img-chat (the conversation), img-lightbox (a chat picture opened).
// Open http://127.0.0.1:8762/?img=mail|files|preview|chat|lightbox&theme=night|light
import { writeFile, mkdir } from 'node:fs/promises'
import { launchChrome } from './chrome.mjs'
import path from 'node:path'

const ACCT = 'me@example.com'
const now = Date.now()
const min = 60000

const ROW = { account: ACCT, id: 'tp', subject: 'Site photos and this week’s numbers', from: 'Sam Ortiz <sam@example.com>',
  snippet: 'Here are this week’s numbers. The photos from the site are attached.', date: now - 4 * min, labels: ['INBOX', 'UNREAD'], count: 1 }
const THREAD = {
  account: ACCT, id: 'tp',
  messages: [{
    id: 'mp', from: ROW.from, to: 'Me <me@example.com>', cc: '', bcc: '', replyTo: '', deliveredTo: [ACCT],
    date: ROW.date, subject: ROW.subject, messageId: '<mp@example.com>', references: '',
    html: '<div>Hi,</div><div><br></div><div>Here are this week’s numbers:</div><div><img src="cid:chart_1@example.com" width="520" alt="Visits chart"></div><div><br></div><div>The photos from the site are attached. The north wall is done; the south side needs one more day.</div><div><br></div><div>Sam</div>',
    snippet: ROW.snippet, labelIds: ['INBOX', 'UNREAD'],
    inline: [{ id: 'cid1', filename: 'chart.png', mimeType: 'image/png', size: 42000, contentId: 'chart_1@example.com' }],
    attachments: [
      { id: 'p1', filename: 'north-wall.jpg', mimeType: 'image/jpeg', size: 820000, contentId: null },
      { id: 'p2', filename: 'south-side.jpg', mimeType: 'image/jpeg', size: 790000, contentId: null },
      { id: 'p3', filename: 'floor-plan.png', mimeType: 'image/png', size: 310000, contentId: null },
      { id: 'f1', filename: 'Change order 7.pdf', mimeType: 'application/pdf', size: 120000, contentId: null },
    ],
  }],
}
const CHAT = { source: 'gchat', account: ACCT, name: 'spaces/AAA', kind: 'DIRECT_MESSAGE', title: 'Bea Lin', others: ['Bea Lin'], active: now - 2 * min,
  read: now - 2 * min, unread: false, from: 'Bea Lin', preview: '[1 attachment]', link: 'https://chat.google.com/dm/AAA' }
const CHATS = [CHAT,
  { ...CHAT, name: 'spaces/BBB', kind: 'SPACE', title: 'Site crew', others: [], active: now - 60 * min, from: 'Pat Rivera', preview: 'Trucks at 7 tomorrow', link: 'https://chat.google.com/room/BBB' },
  { ...CHAT, name: 'spaces/CCC', title: 'Kim Park', others: ['Kim Park'], active: now - 300 * min, from: 'You', preview: 'Thanks!', link: 'https://chat.google.com/dm/CCC' }]
const img = (name, mime, resource) => ({ name, mime, resource, image: true, link: 'https://chat.google.com/api/get_attachment_url?url_type=DOWNLOAD_URL' })
const MSGS = [
  { id: 'c1', from: 'Bea Lin', mine: false, time: now - 30 * min, text: 'Morning! How did the pour go?', attachments: [], thread: null, edited: false },
  { id: 'c2', from: 'You', mine: true, time: now - 28 * min, text: 'Went well. Photos coming.', attachments: [], thread: null, edited: false },
  { id: 'c3', from: 'You', mine: true, time: now - 27 * min, text: '', attachments: [img('north-wall.jpg', 'image/jpeg', 'r-north')], thread: null, edited: false },
  { id: 'c4', from: 'Bea Lin', mine: false, time: now - 3 * min, text: 'Looks great. Here is the updated plan, and the quote.', attachments: [
    img('floor-plan.png', 'image/png', 'r-plan'),
    { name: 'Quote 2214.pdf', mime: 'application/pdf', resource: 'r-quote', image: false, link: 'https://chat.google.com/api/get_attachment_url?url_type=DOWNLOAD_URL' },
  ], thread: null, edited: false },
]

// Runs after the main mock: wraps its invoke for the picture and chat commands, then opens the scene.
export const imageMock = ({ chatNames = false } = {}) => `(() => {
  const q = new URLSearchParams(location.search);
  const scene = q.get('img');
  if (!scene) return;
  const FIX = ${JSON.stringify({ ROW, THREAD, CHATS, MSGS })};
  const chatNames = ${JSON.stringify(chatNames)};
  if (chatNames) FIX.MSGS.forEach(m => { m.attachments = m.attachments.map(a => a.name); });
  // Made-up pictures, drawn here so the repo needs no image files.
  function art(kind, type) {
    const sizes = { photo: [1200, 800], photo2: [1200, 800], plan: [1000, 700], chart: [1040, 520] };
    const [w, h] = sizes[kind];
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const g = c.getContext('2d');
    if (kind === 'photo' || kind === 'photo2') {
      const sky = g.createLinearGradient(0, 0, 0, h); sky.addColorStop(0, kind === 'photo' ? '#7fb3e6' : '#f2b880'); sky.addColorStop(1, '#e9eef2');
      g.fillStyle = sky; g.fillRect(0, 0, w, h);
      g.fillStyle = '#fff6d0'; g.beginPath(); g.arc(w * 0.78, h * 0.22, 70, 0, 7); g.fill();
      g.fillStyle = '#6b8f5e'; g.beginPath(); g.moveTo(0, h * 0.7); g.bezierCurveTo(w * 0.3, h * 0.55, w * 0.6, h * 0.8, w, h * 0.62); g.lineTo(w, h); g.lineTo(0, h); g.fill();
      g.fillStyle = '#9a8f84'; g.fillRect(w * 0.18, h * 0.38, w * 0.46, h * 0.34);
      g.fillStyle = '#c9c1b6'; for (let x = 0; x < 6; x++) for (let y = 0; y < 4; y++) g.fillRect(w * 0.2 + x * w * 0.073, h * 0.4 + y * h * 0.08, w * 0.06, h * 0.06);
      g.fillStyle = '#e0a63a'; g.fillRect(w * 0.7, h * 0.58, 160, 70); g.fillStyle = '#333'; g.beginPath(); g.arc(w * 0.7 + 35, h * 0.58 + 75, 18, 0, 7); g.arc(w * 0.7 + 125, h * 0.58 + 75, 18, 0, 7); g.fill();
    } else if (kind === 'plan') {
      g.fillStyle = '#1d4e89'; g.fillRect(0, 0, w, h);
      g.strokeStyle = 'rgba(255,255,255,.12)'; g.lineWidth = 1;
      for (let x = 0; x < w; x += 25) { g.beginPath(); g.moveTo(x, 0); g.lineTo(x, h); g.stroke(); }
      for (let y = 0; y < h; y += 25) { g.beginPath(); g.moveTo(0, y); g.lineTo(w, y); g.stroke(); }
      g.strokeStyle = '#fff'; g.lineWidth = 6; g.strokeRect(100, 100, 800, 500); g.lineWidth = 4;
      g.strokeRect(100, 100, 350, 260); g.strokeRect(450, 100, 450, 260); g.strokeRect(100, 360, 500, 240);
      g.fillStyle = '#fff'; g.font = '28px Helvetica, Arial, sans-serif';
      g.fillText('Kitchen', 200, 240); g.fillText('Living', 620, 240); g.fillText('Garage', 290, 490); g.fillText('Bath', 720, 490);
    } else {
      g.fillStyle = '#ffffff'; g.fillRect(0, 0, w, h);
      g.fillStyle = '#222'; g.font = 'bold 30px Helvetica, Arial, sans-serif'; g.fillText('Site visits this week', 40, 56);
      const v = [12, 18, 9, 22, 16, 7, 4], days = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
      g.font = '22px Helvetica, Arial, sans-serif';
      v.forEach((n, i) => { const x = 60 + i * 138, bh = n * 17; g.fillStyle = i === 3 ? '#d9822b' : '#4a7fb5'; g.fillRect(x, 470 - bh, 90, bh); g.fillStyle = '#444'; g.fillText(days[i], x + 22, 505); g.fillText(String(n), x + 30, 460 - bh); });
    }
    return c.toDataURL(type).split(',')[1];
  }
  const ART = { p1: ['photo', 'image/jpeg'], p2: ['photo2', 'image/jpeg'], p3: ['plan', 'image/png'], cid1: ['chart', 'image/png'],
    'r-north': ['photo', 'image/jpeg'], 'r-plan': ['plan', 'image/png'] };
  const later = (v, ms = 120) => new Promise(r => setTimeout(() => r(v), ms));
  const base = window.__TAURI__.core.invoke;
  window.__TAURI__.core.invoke = (cmd, args = {}) => {
    if (cmd === 'list') return Promise.resolve(args.view && args.view !== 'inbox' ? [] : [FIX.ROW]);
    if (cmd === 'thread') return Promise.resolve(FIX.THREAD);
    if (cmd === 'attachment_data') return ART[args.id] ? later(art(...ART[args.id])) : Promise.reject('No such file');
    if (cmd === 'chat_status') return Promise.resolve([{ email: FIX.ROW.account, chat: true, send: true, full: true }]);
    if (cmd === 'chat_list') return Promise.resolve(FIX.CHATS);
    if (cmd === 'chat_messages') return later(args.space === 'spaces/AAA' ? FIX.MSGS : [], 60);
    if (cmd === 'chat_media') return ART[args.resource] ? later(art(...ART[args.resource])) : Promise.reject('No such file');
    if (cmd === 'chat_read') return Promise.resolve(null);
    return base(cmd, args);
  };
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const wait = async (fn, tries = 80) => { for (let i = 0; i < tries && !fn(); i++) await sleep(50); return fn(); };
  window.__imgReady = false;
  addEventListener('load', async () => {
    // The sorter mock goes back to the list on a phone when it is done: start after it.
    await wait(() => window.__sorterReady === true, 200);
    await wait(() => document.querySelector('#list [data-i]') && document.querySelector('[data-mode="chats"]'));
    if (scene === 'chat' || scene === 'lightbox') {
      document.querySelector('[data-mode="chats"]').click();
      await wait(() => document.querySelector('#chatList [data-chat]'));
      const row = document.querySelector('#chatList [data-chat]');
      (row.querySelector('button[aria-current]') || row).click();
      await wait(() => document.querySelector('#chatConv .bubble'));
      await wait(() => document.querySelectorAll('#chatConv [data-cpic] img[src]').length >= 2, 40);
      await sleep(300);
      const box = document.querySelector('.conv-msgs'); if (box) box.scrollTop = box.scrollHeight;
      if (scene === 'lightbox') {
        document.querySelectorAll('#chatConv [data-cpic]')[1]?.click();
        await wait(() => document.querySelector('#lightbox img'), 40);
      }
    } else {
      // The first list load can redraw after the click and close the reading pane on a phone: click until it stays open.
      for (let i = 0; i < 10; i++) {
        document.querySelector('#list [data-i]')?.click();
        await sleep(400);
        if (document.body.classList.contains('reading') && document.querySelector('#thread iframe')) break;
      }
      await wait(() => document.querySelector('#thread iframe'));
      await wait(() => document.querySelectorAll('#thread [data-thumb] img[src]').length >= 3, 40);
      await sleep(500);
      if (scene === 'files') document.querySelector('#thread [data-thumb], #thread [data-att]')?.scrollIntoView({ block: 'center' });
      if (scene === 'preview') {
        (document.querySelector('[data-thumb]') || [...document.querySelectorAll('[data-att]')].find(b => /north-wall/.test(b.textContent)))?.click();
        await wait(() => document.querySelector('#pvBody img'), 40);
      }
    }
    await sleep(500);
    window.__imgReady = true;
  });
})();`

export const IMG_SCENES = { 'img-mail': 'mail', 'img-files': 'files', 'img-preview': 'preview', 'img-chat': 'chat', 'img-lightbox': 'lightbox' }

export async function captureImages({ port, dir, prefix = '', scenes, themes = ['night'] }) {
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
      if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result) }
      if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text)
    }
    const call = (method, params = {}) => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })) })
    await call('Page.enable')
    await call('Runtime.enable')
    for (const theme of themes) {
      for (const [width, height, mobile] of [[1280, 800, false], [390, 844, true]]) {
        await call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile })
        await call('Emulation.setTouchEmulationEnabled', { enabled: mobile })
        for (const scene of scenes) {
          const tag = `${scene}-${theme}-${width}`
          errors.length = 0
          await call('Page.navigate', { url: `http://127.0.0.1:${port}/?img=${IMG_SCENES[scene]}&theme=${theme}` })
          let ready = false
          for (let i = 0; i < 150 && !ready; i++) {
            await new Promise(r => setTimeout(r, 100))
            try { ready = (await call('Runtime.evaluate', { expression: 'window.__imgReady === true', returnByValue: true })).result.value === true } catch {}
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
  console.log(failures ? `${failures} picture screens had problems` : 'picture screens ok')
  return failures
}
