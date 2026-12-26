// A walk with chance: press, type, use keys and go back, 500 steps from one seed.
// The same seed makes the same choices on the same screens: --random --seed N.
const keys = ['j', 'k', 'ArrowDown', 'ArrowUp', 'Enter', 'Escape', 'Escape', 'Tab', 'Shift+Tab', 'n', 'N', 'e', 's', 'u', 'h', 'l', 'm', 'w', 'r', 'a', 'f', 'c', 'q', 'p', 'y', 'S', 'x', 'z', 'z', 'g', '/', '?', 'v', 'i', 'D', '1', '2', 't', 'd', ' ', 'Ctrl+k', 'Ctrl+a', 'Ctrl+1', 'Ctrl+2', 'Ctrl+3', 'Ctrl+Enter', 'Ctrl+,', 'Ctrl+/', 'Ctrl+b', 'Ctrl+\\']
const words = ['a', 'tavi', 'reader@example.org', 'Ten is fine. ', 'fri 9am', '12', 'from:mara', '"<b>&', '日本', 'teh ']

function chance(seed) { // mulberry32
  return () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296 }
}

// Everything that a person could press now, with a point that really hits it.
async function candidates() {
  // A person waits for a sheet that still moves.
  for (let i = 0; i < 40 && document.getAnimations().some(a => a.playState === 'running' && a.effect.getKeyframes().some(k => k.transform)); i++) await new Promise(r => setTimeout(r, 25))
  const out = [], seen = new Set()
  const scan = root => {
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) scan(el.shadowRoot)
      if (!el.matches('button, a[href], input, select, textarea, summary, label.chk, label.ev-check, [role=option], [contenteditable=true], .cv-col, .modal-bg, .overlay') || el.matches(':disabled, [type=color], [type=file]')) continue
      const r = el.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + Math.min(r.height / 2, 300)
      if (!r.width || !r.height || x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) continue
      const hit = el.getRootNode().elementFromPoint(x, y)
      if (!hit || !(el === hit || el.contains(hit))) continue
      const at = `${Math.round(x)},${Math.round(y)}`
      if (seen.has(at)) continue
      seen.add(at)
      out.push({ x, y, name: `${el.localName}${el.id ? '#' + el.id : ''} “${(el.getAttribute('aria-label') || el.innerText || el.placeholder || '').trim().replace(/\s+/g, ' ').slice(0, 40)}”` })
    }
  }
  scan(document)
  return out
}

// What must be true after every step.
function look() {
  const problems = [], shown = el => el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && el.getClientRects().length
  let focus = document.activeElement
  while (focus?.shadowRoot?.activeElement) focus = focus.shadowRoot.activeElement
  const modal = [...document.querySelectorAll('[aria-modal=true], [role=menu], .modal-bg, .overlay, #preview')].filter(shown)
  if (modal.length && (!focus || focus === document.body)) problems.push(['the focus is on nothing in a dialog', modal.at(-1).id || modal.at(-1).className])
  const root = document.documentElement, wide = Math.max(root.scrollWidth, document.body.scrollWidth) - root.clientWidth
  if (wide > 0) problems.push(['the page is wider than the window', `${wide} px`])
  const cut = tree => {
    for (const el of tree.querySelectorAll('*')) {
      if (el.shadowRoot) cut(el.shadowRoot)
      if (!el.matches('button, h1, h2, h3, label, .hint, .toast-message') || !el.innerText?.trim() || !shown(el)) continue
      for (const n of [el, ...el.querySelectorAll('*')]) {
        const style = getComputedStyle(n)
        if (n.clientWidth < 2 || n.clientHeight < 8 || style.textOverflow === 'ellipsis' || style.webkitLineClamp !== 'none' || !n.innerText?.trim()) continue
        if (n.scrollWidth > n.clientWidth + 1 && style.overflowX !== 'visible' || n.scrollHeight > n.clientHeight + 4 && style.overflowY === 'hidden') { problems.push(['cut-off text', `${el.localName}#${el.id} ${n.innerText.trim().slice(0, 50)}`]); break }
      }
    }
  }
  cut(document)
  return { problems, layers: modal.length, words: document.activeElement?.matches?.('input, textarea, [contenteditable]') || !!document.activeElement?.shadowRoot?.activeElement?.matches('input, textarea') }
}

export async function randomWalk(t, seed, steps, query = '') {
  const back = async () => { await t.evaluate(() => { setTimeout(() => history.back()) }); await t.pause(80) }
  // Back can leave the app: then the page is another one for a moment.
  const see = fn => t.evaluate(fn).catch(async error => { if (!/context|navigat/i.test(error.message)) throw error; await t.pause(500); return t.evaluate(fn) })
  const variant = Object.fromEntries(new URLSearchParams(query))
  await t.run(`random ${seed}${query && ' ' + query}`, async t => {
    const random = chance(seed), pick = list => list[Math.floor(random() * list.length)], known = new Set()
    await t.open(variant)
    let now = await see(look), before = t.problems.length, adrift = false
    for (let step = 1; step <= steps; step++) {
      const r = random(), choices = await see(candidates), a = pick(choices)
      const again = random(), twice = again < .08, key = pick(keys), word = pick(words)
      if (now.words && r < .35) await t.do(`type “${word}”`, () => t.call('Input.insertText', { text: word }))
      else if (r < (t.phone ? .08 : .3)) await (t.phone ? t.do('Back', back) : t.do(`key ${key}`, () => t.sendKey(key)))
      else if (a) await t.do(a.name, async () => { await t.hit(a); if (twice) await t.hit(a) })
      // Now and then leave every dialog, as a person does. It must always be possible.
      if (step % 25 === 0) {
        for (let i = 0; i < 8 && now.layers; i++) { if (await t.has('[data-ask="yes"]')) { const yes = await t.find('[data-ask="yes"]'); await t.do('answer yes', () => t.hit(yes)) } else await t.do(t.phone ? 'Back' : 'key Escape', () => t.phone ? back() : t.sendKey('Escape')); await t.pause(120); now = await see(look) }
        if (now.layers) { await t.fault('a dialog cannot be left', `seed ${seed}, step ${step}`); await t.open(variant) }
      }
      if (!await see(() => !!document.querySelector('#list, #clientForm'))) await t.open(variant) // Back left the app
      now = await see(look)
      // The focus may move one moment later (a closing sheet gives it back).
      if (now.problems.length) { await t.pause(400); now = await see(look) }
      // The second of two presses can land on plain text, which rightly takes the focus from a button.
      // It stays there until something takes the focus again.
      const nowhere = now.problems.some(([what]) => what.startsWith('the focus'))
      adrift = nowhere && (twice || adrift)
      if (adrift) now.problems = now.problems.filter(([what]) => !what.startsWith('the focus'))
      const found = [...now.problems, ...t.problems.slice(before).filter(p => !t.expected(p)).map(p => [p.type, p.detail])]
      before = t.problems.length
      for (const [what, detail] of found) if (!known.has(what + detail)) { known.add(what + detail); await t.fault(what, `${detail} (seed ${seed}, step ${step})`) }
    }
  })
}
