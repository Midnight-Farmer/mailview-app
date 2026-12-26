// Loaded as /remote.js by the loopback demo only. Nothing here contacts a mail provider.
(() => {
  'use strict'
  const query = new URLSearchParams(location.search)
  const flag = name => query.get(name) === '1'
  const now = Date.now(), minute = 60000, day = 1440 * minute
  let serial = 0
  const next = prefix => prefix + ++serial
  const lower = s => String(s ?? '').toLowerCase()
  const address = s => lower(s.match(/<([^>]+)>/)?.[1] || s)
  const escape = s => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  const paragraphs = s => escape(s).split('\n\n').map(p => `<p>${p.replaceAll('\n', '<br>')}</p>`).join('')
  const short = s => s.replace(/\s+/g, ' ').slice(0, 180)
  const listeners = new Map()
  function emit(name, payload) {
    for (const fn of listeners.get(name) || []) fn({ payload })
  }
  async function listen(name, fn) {
    if (!listeners.has(name)) listeners.set(name, new Set())
    const set = listeners.get(name)
    set.add(fn)
    return () => set.delete(fn)
  }

  // Only the opt-in reload proof keeps a theme in this tab. Never persist searches or mail.
  const themeKey = 'mailview.demo.theme'
  const keepTheme = flag('keepPrefs') && !flag('remote')
  const prefs = new Map([['prefs', JSON.stringify({
    theme: (keepTheme && sessionStorage.getItem(themeKey)) || (query.get('theme') === 'light' ? 'light' : 'night'),
    density: query.get('density') === 'compact' ? 'compact' : 'comfortable', grammar: 'off',
  })]])
  Object.defineProperty(window, 'localStorage', { value: {
    getItem: k => prefs.get(k) ?? null,
    setItem(k, v) {
      prefs.set(k, String(v))
      if (keepTheme && k === 'prefs') sessionStorage.setItem(themeKey, JSON.parse(v).theme)
    },
    removeItem(k) {
      prefs.delete(k)
      if (keepTheme && k === 'prefs') sessionStorage.removeItem(themeKey)
    },
  } })
  if (flag('remote')) {
    window.MAILVIEW_REMOTE = true
    document.documentElement.classList.add('remote')
  }
  const net = window.MAILVIEW_NET = {
    online: !flag('offline'), onChange: fn => listen('network', () => fn(net.online)),
    update(on) {
      net.online = on
      emit('network'); emit('offline', { pending: !on })
      if (on) { deliverDue(); emit('changed') }
    },
  }

  window.addEventListener('offline', () => net.update(false))
  window.addEventListener('online', () => net.update(true))
  // A loopback-only browser may never receive online/offline events.
  // Probe only the demo server for draft writes and the send queue.
  async function checkConnection() {
    const online = await fetch(location.pathname, { method: 'HEAD', cache: 'no-store' }).then(() => true, () => false)
    if (online !== net.online) net.update(online)
  }

  const identities = [
    { email: 'nell@example.com', name: 'Nell Alder', color: '#8fa88f' },
    { email: 'hello@foldfern.test', name: 'Foldfern Studio', color: '#c27a55' },
    { email: 'team@reedsteps.test', name: 'Reed Steps Trust', color: '#c9963f' },
  ]
  let clientReady = query.get('fresh') !== 'setup' && !location.pathname.endsWith('/setup.html')
  const accounts = identities.slice(0, !clientReady || flag('fresh') ? 0 : flag('accounts') ? 1 : 3)
  const emailAt = i => identities[flag('accounts') ? 0 : i].email
  const active = email => accounts.some(a => a.email === email)
  const mine = email => `${identities.find(a => a.email === email).name} <${email}>`
  const available = (email, filter) => active(email) && (!filter || filter === 'all' || email === filter)
  const contacts = {
    tavi: 'Tavi Sen', mara: 'Mara Wren', jo: 'Jo Okafor', teo: 'Teo Santoro', rue: 'Rue Kestrel',
    nia: 'Nia Mensah', lin: 'Lin Qiao', oli: 'Oli Nowak', ina: 'Ina Vītola', eri: '絵里 宮野',
    rima: 'ريما ناصر', fritz: 'Fritz Auen', fenn: 'Fenn Park', ren: 'Ren Aster',
    neve: 'Neve García de la Vega-Hollingsworth', kit: 'Kit Bouchard', alma: 'Alma Quiñones',
    studio: 'Brindle Binderies', press: 'Fablewick Paper', news: 'Along the Silt',
    tickets: 'Larkspur Hall Box Office', bike: 'Dovetail Wheelhouse', atlas: 'Cairnfold Maps',
    desk: 'Orchard Loft Desk', pantry: 'Porchlight Pantry',
  }
  const people = Object.entries(contacts).map(([key, name]) => ({ name, email: `${key}@${({
    news: 'siltletter.test', press: 'fablewick.test', tickets: 'larkspurhall.test', bike: 'wheelhouse.test',
    desk: 'orchardloft.test', studio: 'brindlebind.test', pantry: 'porchlight.test', atlas: 'cairnfold.test',
  })[key] || 'example.org'}` }))
  const directory = new Map([...people, ...identities].map(p => [p.email, p.name]))
  // A display name can contain a quoted comma; a bare address has no display name.
  const recipients = to => (to?.match(/(?:[^,"]+|"[^"]*")+/g) || []).filter(s => s.trim()).map(raw => ({
    name: raw.includes('<') ? raw.slice(0, raw.indexOf('<')).trim().replace(/^"|"$/g, '') : '',
    email: address(raw.trim()),
  }))
  const person = key => people.find(p => p.name === contacts[key])
  const sender = key => `${contacts[key]} <${person(key).email}>`
  const suggest = q => people.filter(p => lower(`${p.name} ${p.email}`).includes(lower(q))).slice(0, 8)
  const splits = ['Receipts', 'News', 'Workshop']
  const settings = {
    waitingDays: 3, notify: 'vip', autostart: false, splits, vip: [person('tavi').email, person('mara').email],
    hideFromAll: [], blocked: ['offers@tinselbox.test'], replySignatures: {}, sortHost: true,
    sort: { enabled: true, backend: 'off', model: '', accounts: {} },
  }

  // Each control sends just its changed leaves. Keep sibling account settings
  // and replace lists (such as VIPs) as a whole, rather than merging indices.
  const settingMap = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  function mergeSettings(target, patch) {
    for (const [key, value] of Object.entries(patch)) {
      if (value === null) {
        delete target[key]
        continue
      }
      const previous = Object.hasOwn(target, key) ? target[key] : undefined
      const next = settingMap(value) ? mergeSettings(settingMap(previous) ? previous : Object.create(null), value) : value
      // Treat user-supplied account keys as data, never as prototype setters.
      Object.defineProperty(target, key, { value: next, enumerable: true, writable: true, configurable: true })
    }
    return target
  }

  function effectiveSettings() {
    const { accounts: config = {}, keepReceiptsFor = [] } = settings.sort || {}
    const items = value => Array.isArray(value) ? value : [value]
    const receipts = items(keepReceiptsFor)
    const invalidReceipts = receipts.some(v => typeof v !== 'string' || !/^[^@\s\p{Cc}]+@[^@\s\p{Cc}]+$/u.test(v.trim()))
    const sortPolicies = Object.fromEntries(accounts.map(({ email }) => {
      const key = Object.hasOwn(config, email) ? email : Object.keys(config).find(k => lower(k) === lower(email))
      const entry = key === undefined ? {} : config[key]
      const custom = items(entry?.keep ?? [])
      const keep = custom.filter(v => typeof v === 'string' && v.trim()).map(v => lower(v.trim()))
      const invalidAccount = !settingMap(config) || !settingMap(entry) || custom.length !== keep.length
      const inherited = entry?.keep === undefined && receipts.some(v => typeof v === 'string' && lower(v.trim()) === lower(email))
      if ((invalidReceipts || inherited) && !keep.includes('receipts')) keep.push('receipts')
      const enabled = k => !invalidAccount && (entry[k] === undefined || entry[k] === true)
      return [email, { keep, rules: enabled('rules'), model: enabled('model'), invalidReceipts, invalidAccount }]
    }))
    return { ...settings, sortPolicies }
  }

  // Calendar days are local, including across daylight saving changes.
  function at(offset, hour = 0, minutes = 0) {
    const d = new Date(now)
    d.setDate(d.getDate() + offset)
    return d.setHours(hour, minutes, 0, 0)
  }
  const isoDay = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  const events = new Map()
  const span = e => e.allDay ? [Date.parse(e.startDate + 'T00:00'), Date.parse(e.endDate + 'T00:00')] : [e.start, e.end]
  const overlaps = (e, from, to) => { const [s, end] = span(e); return s < to && end > from }
  function editEvent(e, req) {
    for (const key of ['summary', 'location', 'description']) if (key in req) e[key] = req[key]
    const t = req.time || req
    if (t.allDay) {
      const end = new Date(t.startDate + 'T00:00')
      end.setDate(end.getDate() + (t.days || 1))
      Object.assign(e, { allDay: true, start: null, end: null, startDate: t.startDate, endDate: isoDay(end) })
    } else if (t.startMs != null) {
      Object.assign(e, { allDay: false, start: t.startMs, end: t.startMs + t.minutes * minute, startDate: null, endDate: null })
    }
    if ('guests' in req) {
      const guests = new Map(recipients(req.guests.replaceAll(';', ',')).map(p => [p.email, p.name]))
      e.guests = [...new Set([e.organizer, e.account, ...guests.keys()])].map(email => ({
        email, name: guests.get(email) || directory.get(email) || e.guests.find(g => g.email === email)?.name || '',
        self: email === e.account, organizer: email === e.organizer,
        response: email === e.account ? e.myResponse : email === e.organizer ? 'accepted' : e.guests.find(g => g.email === email)?.response || 'needsAction',
      }))
      e.attendees = e.guests.length
    }
    return e
  }
  function addEvent(req, extra = {}) {
    const id = next('event-')
    const e = editEvent({
      id, account: req.account, iCalUID: `${id}@example.com`, location: '', description: '', guests: [], attendees: 0,
      organizer: req.account, organizerSelf: true, canEdit: true, guestsCanModify: false, recurring: false, busy: true,
      myResponse: 'accepted', status: 'confirmed', htmlLink: `https://calendar.test/${id}`, meet: req.meet ? `https://meet.test/${id}` : null, ...extra,
    }, req)
    events.set(id, e)
    return e
  }
  const appointment = (a, d, h, m, minutes, summary, opts, extra) => addEvent({ account: emailAt(a), summary, startMs: at(d, h, m), minutes, ...opts }, extra)
  const guest = key => ({ organizer: person(key).email, organizerSelf: false, canEdit: false, myResponse: 'needsAction' })
  const review = appointment(1, 0, 10, 0, 75, 'Proofs at the long table', {
    location: 'Bindery, second floor', description: 'Bring the uncoated stock.\nChoose a spine colour and check the foldouts.',
    guests: 'tavi@example.org, jo@example.org, mara@example.org', meet: true,
  })
  review.guests[1].response = 'accepted'; review.guests[2].response = 'tentative'
  const invitation = appointment(2, 1, 15, 0, 60, 'River walk planning', { location: 'Reed Steps boathouse', guests: 'jo@example.org', meet: true }, guest('nia'))
  appointment(0, 0, 8, 15, 30, 'Bike tune-up')
  appointment(0, 0, 10, 45, 30, 'Call the vet')
  appointment(2, 0, 12, 15, 45, 'Soup with the guides', { location: 'Porchlight Pantry' })
  appointment(1, 0, 14, 0, 120, 'Set type for the trail map')
  appointment(0, 0, 18, 30, 90, 'Pottery class')
  appointment(0, 1, 15, 30, 45, 'Pick up the keys')
  appointment(2, 2, 9, 0, 120, 'Path clearing', { guests: '' }, { ...guest('lin'), myResponse: 'tentative' })
  appointment(1, -1, 13, 30, 90, 'Letterpress demo', { guests: '' }, { ...guest('mara'), myResponse: 'declined' })
  const diary = ['Lino club', 'Order lunch', 'Book repairs', 'Check the gauges', 'Print exchange', 'Walk with Ren', 'Market errands']
  for (let d = -15; d <= 17; d++) {
    const i = (d + 21) % 7
    if (d !== 0) appointment(i % 3, d, 9 + i, i % 2 * 30, 45, diary[i], {}, { recurring: true })
  }
  addEvent({ account: emailAt(0), summary: 'Return library books', allDay: true, startDate: isoDay(new Date(now)), days: 1 })
  addEvent({ account: emailAt(1), summary: 'Open studios', allDay: true, startDate: isoDay(new Date(at(1))), days: 3 })
  const responses = { yes: 'accepted', no: 'declined', maybe: 'tentative' }
  function answer(e, response) {
    e.myResponse = responses[response]
    for (const g of e.guests) if (g.self) g.response = e.myResponse
    return e
  }
  const byUid = uid => [...events.values()].find(e => e.iCalUID === uid)

  // Draw the five prints only when the viewer or a chat requests them.
  const files = new Map()
  function landscape(i) {
    const c = document.createElement('canvas'); c.width = 600; c.height = 380
    const g = c.getContext('2d')
    const [zenith, horizon, ridge, shore, lake] = [
      ['#427b9c', '#f5e8c7', '#6e8d8e', '#183f43', '#397784'],
      ['#8e4c63', '#ffbd75', '#995b55', '#412f43', '#88474c'],
      ['#243a70', '#c1d8ee', '#5977a0', '#172e4e', '#274c77'],
      ['#346374', '#f0d097', '#607873', '#203737', '#4f756e'],
      ['#79998c', '#f6eddb', '#a1b0a8', '#394f50', '#749699'],
    ][i]
    const sun = [425, 158, 325, 92, 482][i], water = [250, 223, 270, 236, 208][i]
    const wash = (top, bottom, a, b) => {
      const fill = g.createLinearGradient(0, top, 0, bottom)
      fill.addColorStop(0, a); fill.addColorStop(1, b)
      g.fillStyle = fill; g.fillRect(0, top, c.width, bottom - top)
    }
    const shape = (color, ...points) => {
      g.fillStyle = color; g.beginPath()
      for (let p = 0; p < points.length; p += 2) g.lineTo(points[p], points[p + 1])
      g.closePath(); g.fill()
    }
    wash(0, water, zenith, horizon)
    g.fillStyle = '#fff2c4'; g.beginPath(); g.arc(sun, [70, 122, 78, 103, 52][i], 28 + i, 0, 7); g.fill()
    for (let j = 0; j < 3; j++) {
      g.fillStyle = [ridge, shore + '99', shore][j]
      g.beginPath(); g.moveTo(0, water)
      for (let x = 0; x <= 600; x += 4) {
        const y = water - 95 + j * 50 + (42 - j * 10) * Math.sin(x / 105 + j * 2 + i) + 8 * Math.cos(x / 23 + i)
        g.lineTo(x, y)
      }
      g.lineTo(600, water); g.fill()
    }
    // A cluster of tile roofs, a lit watch tower and dark firs on the far shore.
    const village = [80, 380, 50, 250, 115][i]
    for (let j = 0; j < 7; j++) {
      const x = village + j * 24, y = water - 14 - (j * 7 % 12) - (j === i + 1 ? 28 : 0)
      g.fillStyle = j % 2 ? '#d3a37b' : '#f2d3a0'; g.fillRect(x, y, 20, water - y)
      shape('#923e34', x - 3, y, x + 10, y - 11, x + 23, y)
      g.fillStyle = j === i + 1 ? '#fff2ac' : shore
      g.fillRect(x + 4, y + 4, 4, 6); g.fillRect(x + 12, y + 4, 4, 6)
    }
    for (let j = 0; j < 34; j++) {
      const x = (j * 71 + 13 * i) % 600, h = 9 + (j * 17 % 42)
      if (x < village || x > village + 163) shape(shore, x - 9, water, x, water - h, x + 9, water)
    }
    wash(water, c.height, horizon, lake)
    for (let j = 0; j < 240; j++) {
      const y = (j * 31) % (380 - water), x = (j * 137 + y) % 600
      g.fillStyle = Math.abs(x - sun) < 40 ? '#fff6c9' : j % 2 ? lake + '55' : horizon + '77'
      g.fillRect(x - 15, water + y, 6 + j % 31, 1 + y / 100)
    }
    if (i !== 4) {
      const x = [383, 249, 475, 161][i], y = water + 60
      shape(shore, x - 46, y, x + 40, y, x + 27, y + 10, x - 33, y + 10)
      shape('#fff1d6', x, y - 74, x, y - 4, x - 37, y - 4)
      shape('#b44c32', x + 3, y - 62, x + 30, y - 4, x + 3, y - 4)
    }
    for (let j = 0; j < 4; j++) {
      const x = 585 - sun + j * 16, y = 38 + 9 * Math.sin(j * 1.3)
      g.strokeStyle = shore; g.lineWidth = 1.6
      g.beginPath(); g.moveTo(x - 7, y); g.quadraticCurveTo(x - 2, y, x, y + 4)
      g.quadraticCurveTo(x + 1, y, x + 7, y - 2); g.stroke()
    }
    return c.toDataURL('image/jpeg', 0.88).split(',')[1]
  }
  function pdf() {
    const text = 'BT /F1 25 Tf 65 690 Td (Fablewick Paper) Tj /F1 15 Tf 0 -54 Td (Receipt 7148) Tj 0 -40 Td (Linen cover stock, 80 sheets) Tj 0 -30 Td (Paid in full: $48.00) Tj ET'
    const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', `<< /Length ${text.length} >>\nstream\n${text}\nendstream`]
    let doc = '%PDF-1.4\n', table = 'xref\n0 6\n0000000000 65535 f \n'
    objects.forEach((obj, i) => {
      table += `${String(doc.length).padStart(10, '0')} 00000 n \n`
      doc += `${i + 1} 0 obj\n${obj}\nendobj\n`
    })
    return btoa(`${doc}${table}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${doc.length}\n%%EOF\n`)
  }
  function file(filename, mimeType, data, contentId = null) {
    const id = next('file-')
    files.set(id, data)
    return { id, filename, mimeType, contentId, size: typeof data === 'function' ? 18000 : Math.floor(data.length * 3 / 4) }
  }
  function bytes(id) {
    if (!files.has(id)) throw Error('File not found.')
    if (typeof files.get(id) === 'function') files.set(id, files.get(id)())
    return files.get(id)
  }
  const photos = ['Ferry bend', 'Last light', 'Blue hills', 'North bank', 'Mist over the weir'].map((name, i) => file(`${name}.jpg`, 'image/jpeg', () => landscape(i)))
  const inline = { ...photos[1], contentId: 'sunset@example.org' }
  const receipt = file('Fablewick receipt 7148.pdf', 'application/pdf', pdf())
  const sheet = file('Seed inventory.csv', 'text/csv', btoa('Variety,Packets,Reserved\r\nAster,24,8\r\nYarrow,16,12\r\nIndigo,7,4\r\n'))
  function download({ id, filename }) {
    const blob = new Blob([Uint8Array.from(atob(bytes(id)), ch => ch.charCodeAt(0))])
    const a = document.createElement('a'); a.download = filename; a.href = URL.createObjectURL(blob)
    a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 30000)
    return filename
  }

  const newsletter = `<table role="presentation" width="100%" cellspacing="0" style="background:#edeadb;color:#153f39;font:17px/1.55 Georgia,serif">
    <tr><td style="padding:24px 7%;background:#174a43;color:#f9efcc;font-size:30px">Along the Silt <small style="font:12px sans-serif"> / ISSUE 28</small></td></tr>
    <tr><td style="padding:24px 7%"><i>From the old landing</i><h2 style="font-size:35px;line-height:1.04;font-weight:normal;margin:10px 0 20px">First you hear the wings.</h2>
    We left the gate unlatched at six. By half past, the shallows were full of swifts, close enough to see them drink on the turn.</td></tr>
    <tr><td><img src="cid:sunset@example.org" alt="Amber light on the far bank" width="600" style="display:block;width:100%;height:auto"></td></tr>
    <tr><td style="padding:24px 7%"><b>On foot this weekend</b><br>Join us for a slow mile at the bend. Wear old shoes and bring a cup for tea.<br><br><a style="color:#174a43" href="https://siltletter.test/walk">Read the route notes</a><br><img src="https://siltletter.test/guide.jpg" alt="Trail guide"></td></tr></table>`
  const receiptHtml = `<table width="100%" cellspacing="0" cellpadding="14" style="background:#fffdf8;color:#272936;font:15px/1.5 sans-serif;border:1px solid #d8d5cf">
    <tr><td colspan="2" style="font-size:24px;background:#e6ebfb">Fablewick Paper</td></tr>
    <tr><td>Order 7148</td><td align="right">Paid</td></tr><tr><td>80 sheets · Linen cover stock</td><td align="right">$48.00</td></tr>
    <tr><td style="border-top:1px solid #ddd"><b>Total</b></td><td align="right" style="border-top:1px solid #ddd"><b>$48.00</b></td></tr>
    <tr><td colspan="2">We set the box aside for you. Ring the bell at the blue door to pick it up.</td></tr></table>`
  const letter = `Nell, here are my notes from walking the whole route with the guides yesterday. We made it back before the rain, although only just. I wanted to get this down while I could still remember the little turns that felt obvious on the way out and completely mysterious on the way home. You asked what a first time visitor would need to know. I have a better answer now than I did when we were sitting around the table on Tuesday.

We started at the bus stop instead of the landing. That was Rue’s idea. She pointed out that our directions begin with the words “face the river” and that you cannot actually see the water from anywhere near the stop. A row of tall sheds blocks the view. We could put a small drawing of the sheds on the ticket, with an arrow through the gap beside the one with the broken clock. Even on a grey day that clock is easy to find.

The first stretch of gravel has been rolled since you and I were there. It is firm enough for wheels all the way to the iron gate. There is a lip where the path meets the bridge and I measured it with the little ruler from my sewing tin. Two inches at the near end, almost nothing at the other. Lin is going to ask the caretaker whether we can put a wedge down for the weekend. Please leave that off the map until we hear back.

At the gate we stopped to try the listening exercise. There were eight of us, counting the two children who came with Jo. We spent one minute facing the bank with our eyes shut and then drew whatever we thought we had heard. Everybody drew the same woodpecker. Only the youngest child drew the chain on the ferry. Once she showed us her drawing, the sound of the chain was the only thing any of us could hear. I would keep this part even if we have to shorten the walk.

The ferry keeper remembers the old paper mill and would be happy to tell the story about the night the rolls came loose. He asked whether we could give him a little warning before a group arrives. His dog gets nervous around crowds and he likes to take her into the office first. A wave from the bridge should do it. He can see the bright scarves from there, so there is no need to pass his number around or give every guide a radio.

I had been worried about finding a place to eat. In the end we took our sandwiches up the short path behind the pump house. Someone has put two more benches under the pear trees and there is a flat patch of grass big enough for the rest of us. The water tap turns the wrong way. I know this because I managed to soak both sleeves trying to turn it off again. A small sign would save the next person some trouble.

After lunch we tried both paths around the marsh. The lower one is beautiful but you can see where the water came over the boards last week. A couple of the boards rock if you put your weight near the edge. I would take the high path for now. It adds about twelve minutes at an easy pace and from the top you can see the long curve the river used to follow before the cut was dug. That view explains the shape of the fields better than our model does.

On the way back we met the woman who runs the little shop by the steps. She has offered us the use of her back room if the weather turns. It has a big table and enough chairs for one group at a time. The door is on the lane side of the building, under a striped awning. She would like us to bring our own mugs and to stack the chairs against the wall when we leave. I said we could certainly manage that.

One thing I did not expect was how much time people wanted to spend looking at the old photographs. I had slipped four prints into my bag in case we finished early. We passed them around at the last stop and stayed there for nearly half an hour trying to match the roof lines to the houses across the water. Do you still have the picture of the boatyard before the fire? If you do, could we borrow a copy for the next walk?

For the printed sheet I think we can lose the paragraph about the history of the trust and use the space for a simple return map. Mark the bus stop on both sides of the road. The timetable on the shelter is out of date and the last bus leaves earlier on Sundays. We can write the actual times on the board at the start of each walk so the sheet will still be useful when the winter service begins.

That is everything I can remember tonight. I left the measuring tape in the cupboard with the umbrellas and brought the wet scarves home to wash. I will drop them back when I come in on Friday. Thank you for talking me into going the long way round. I have lived here for eleven years and somehow never seen those pear trees in flower.

Mara`

  // The thread is authoritative. Rows are projections, just as in mail.rs.
  const threads = new Map(), labels = new Map(), notify = {}, snoozed = new Map()
  const labelList = account => {
    if (!labels.has(account)) labels.set(account, [...splits, 'Family', 'Field notes', 'Mailview/Needs you', 'Mailview/News', 'Mailview/Receipts'].map(name => ({ id: next('label-'), name })))
    return labels.get(account)
  }
  function label(account, name) {
    const list = labelList(account), found = list.find(l => lower(l.name) === lower(name))
    if (found) return found.id
    const id = next('label-')
    list.push({ id, name })
    return id
  }
  const has = (t, key) => t.messages.some(m => m.labelIds.includes(key))
  const last = t => t.messages.at(-1)
  const touch = t => { t.historyId = String(++serial) }
  function thread(account, id = next('thread-')) {
    if (!threads.has(id)) threads.set(id, { account, id, messages: [] })
    return threads.get(id)
  }
  function append(t, message) {
    const id = next('m')
    const m = {
      id, messageId: `<${id}@example.com>`, references: t.messages.map(m => m.messageId).join(' '),
      to: mine(t.account), cc: '', replyTo: '', deliveredTo: [t.account], date: Date.now(), labelIds: [],
      html: paragraphs(message.text), snippet: short(message.text), attachments: [], inline: [], invite: null,
      listUnsubscribe: '', listUnsubscribePost: '', fromOk: null, ...message,
    }
    t.messages.push(m); touch(t)
    return m
  }
  function row(t) {
    const m = last(t), names = new Set(), ids = new Set()
    for (const msg of t.messages) {
      const name = msg.from.replace(/<.*>/, '').trim() || address(msg.from)
      names.delete(name); names.add(name)
      for (const id of msg.labelIds) ids.add(id)
      if (msg.attachments.length) ids.add('_ATT')
    }
    if (t.messages.findLast(x => !x.labelIds.includes('DRAFT'))?.labelIds.includes('SENT')) ids.add('_LAST_SENT')
    const outgoing = t.messages.findLast(x => x.labelIds.includes('SENT') || x.labelIds.includes('DRAFT'))
    if (outgoing?.to) {
      const to = recipients(outgoing.to).slice(0, 3).map(p => p.name || p.email).join(', ')
      // Rust's urlencoding also escapes the five punctuation characters left by encodeURIComponent.
      if (to) ids.add('_TO:' + encodeURIComponent(to).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase()))
    }
    if (m.listUnsubscribe) ids.add('_LIST_UNSUB')
    ids.add('_FROM:' + address(m.from))
    return { account: t.account, id: t.id, history_id: t.historyId, subject: t.messages[0].subject || '(no subject)',
      from: [...names].slice(-3).join(', '), snippet: m.snippet, date: m.date, count: t.messages.length, labels: [...ids] }
  }
  function modify(t, { add = [], remove = [], trash, untrash }) {
    if (trash) { remove = [...remove, 'INBOX']; add = [...add, 'TRASH']; snoozed.delete(t.id) }
    if (untrash) remove = [...remove, 'TRASH']
    for (const m of t.messages) m.labelIds = m.labelIds.filter(id => !remove.includes(id))
    last(t).labelIds = [...new Set([...last(t).labelIds, ...add])]
    touch(t)
  }
  const wake = t => { snoozed.delete(t.id); modify(t, { add: ['INBOX'] }) }
  function snooze(t, until) {
    modify(t, { remove: ['INBOX'] })
    snoozed.set(t.id, until)
    alarm(until, () => {
      if (snoozed.get(t.id) === until) { wake(t); emit('changed') }
    })
  }
  // Timers above ~25 days would otherwise fire immediately.
  function alarm(at, fn) {
    const ms = at - Date.now()
    return setTimeout(ms > 2147483647 ? () => alarm(at, fn) : fn, Math.min(ms, 2147483647))
  }
  function inView(t, view) {
    switch (view) {
      case 'all': case 'anywhere': return true
      case 'done': case 'archive': return !has(t, 'INBOX') && !has(t, 'DRAFT') && !snoozed.has(t.id)
      case 'read': return !has(t, 'UNREAD')
      case 'snoozed': return snoozed.has(t.id)
      case 'drafts': return has(t, 'DRAFT')
      case 'waiting': {
        const m = t.messages.findLast(m => !m.labelIds.includes('DRAFT'))
        return m?.labelIds.includes('SENT') && m.date <= Date.now() - settings.waitingDays * day
      }
      default: {
        const name = lower(view.replace(/^label:/, ''))
        return has(t, view.toUpperCase()) || labelList(t.account).some(l => lower(l.name) === name && has(t, l.id))
      }
    }
  }
  function matches(t, term) {
    if (term.startsWith('-')) return !matches(t, term.slice(1))
    const [field, value] = term.split(/:(.*)/)
    const includes = s => lower(s).includes(value)
    const who = s => includes(s) || value === 'me' && lower(s).includes(t.account)
    switch (value && field) {
      case 'from': return t.messages.some(m => who(m.from))
      case 'to': return t.messages.some(m => who(`${m.to} ${m.cc} ${m.bcc || ''}`))
      case 'subject': return t.messages.some(m => includes(m.subject))
      case 'in': case 'is': case 'label': return inView(t, value)
      case 'has': return value === 'attachment' && t.messages.some(m => m.attachments.length)
      default: return t.messages.some(m => lower(`${m.subject} ${m.from} ${m.to} ${m.cc} ${m.text}`).includes(term))
    }
  }
  function list({ account, view = 'all', q = '' } = {}, local = false) {
    const terms = (lower(q).match(/(?:[^\s"]+|"[^"]*")+/g) || []).map(s => s.replaceAll('"', ''))
    const trash = view === 'trash' || terms.some(w => w === 'in:trash' || w === 'in:anywhere')
    const rows = []
    for (const t of threads.values()) {
      if (!available(t.account, account) || (!trash && has(t, 'TRASH'))) continue
      if (t.remoteOnly && (local || !terms.length)) continue
      if (terms.length ? !terms.every(term => matches(t, term)) : !inView(t, view)) continue
      const r = row(t)
      if (!terms.length && view === 'drafts') {
        const agent = [...drafts.values()].find(d => d.threadId === t.id)?.req.meta?.agent
        if (agent) r.labels.push('_DRAFT_BY:' + agent.name)
      }
      if (!terms.length && view === 'snoozed') r.date = snoozed.get(t.id)
      rows.push(r)
    }
    return rows.sort((a, b) => !terms.length && view === 'snoozed' ? a.date - b.date : b.date - a.date)
  }

  // ?unsubscribe=email or ?unsubscribe=page selects a single method. One-click
  // offers both alternatives, so a failed request can be reviewed separately.
  const unsubscribeScene = query.get('unsubscribe') || 'one-click'
  const leaveUrl = 'https://siltletter.test/leave'
  const leaveMail = { to: 'leave@example.org', subject: 'Unsubscribe from Along the Silt', body: 'Please remove me from the weekly list.' }
  const mailto = `mailto:${leaveMail.to}?subject=${encodeURIComponent(leaveMail.subject)}&body=${encodeURIComponent(leaveMail.body)}`
  function unsubscribePlan({ id, account }) {
    const t = threads.get(id), m = t?.messages.findLast(m => m.listUnsubscribe)
    if (!m || t.account !== account) throw Error('No unsubscribe link.')
    const page = { method: 'page', url: leaveUrl, host: new URL(leaveUrl).hostname }
    const email = { method: 'email', from: account, ...leaveMail }
    const review = m.id
    if (m.listUnsubscribePost) return { method: 'one-click', host: page.host, review, next: { ...email, next: page } }
    return { ...(m.listUnsubscribe.includes(mailto) ? email : page), review }
  }
  if (flag('unverified')) {
    for (const key of ['imgAllow', 'linkSenders']) prefs.set(key, JSON.stringify([person('news').email]))
  }

  // Inbox order is deliberate; conversations span a weekend workshop, home and the trust.
  const inbox = [
    [1, 'tavi', 'The blue proof is ready', 'Nell, I left the folded proof on your chair. The blue finally matches the sample from the river.\n\nCan you check the small type along the fold before I run the rest? I’ll be at the press until four.\n\nTavi', { tags: ['Workshop', 'Mailview/Needs you'] }],
    [2, 'mara', 'A table for the map room', [
      'Could the map room take a table long enough for six? The library has a spare one.',
      'Yes, if we can get it round the bend in the stairs. Do the legs come off?',
      'They do. The top is two metres long and weighs about as much as a canoe.',
      'I can borrow the little van on Thursday. Who has the key to the side door?',
      'Jo does. I’ve copied her here. We should take the side entrance and avoid the stairs altogether.',
      'Good idea. I measured the door this morning. We have a hand’s width on either side.',
      'The library can lend us a trolley too. Can we leave it at the desk overnight?',
      'Yes. I’ll put a note on it and take it back on Friday. Shall we meet there at ten?',
      'Ten is perfect. I’ll be by the side door with Jo and a set of spanners.\n\nOne more thing: the old map drawers are up for grabs too. Should we take a look while we’re there?',
    ], { cc: sender('jo'), star: true }],
    [0, 'teo', 'Five frames from the ferry', 'I finally got the film back! Number two is the one I’d put over the piano. Which would you print?', { attachments: photos }],
    [2, 'nia', 'Invitation: River walk planning', 'We’ll meet at the boathouse to divide up the route. Can you bring last year’s map? I’d like to mark the stretches that still get muddy after a shower.\n\nThere’s a call link below for anyone who can’t join us in person.\n\nNia', { invite: {
      uid: invitation.iCalUID, summary: invitation.summary, organizer: { name: contacts.nia, email: invitation.organizer },
      location: invitation.location, start: { ms: invitation.start }, end: { ms: invitation.end },
    } }],
    [0, 'news', 'First you hear the wings', 'From the old landing: a dawn walk, a flock of swifts and a mile on foot this weekend.', {
      html: newsletter, tags: ['News'], inline: [inline], fromOk: !flag('unverified'),
      listUnsubscribe: unsubscribeScene === 'email' ? `<${mailto}>` : unsubscribeScene === 'page' ? `<${leaveUrl}>` : `<${leaveUrl}>, <${mailto}>`,
      listUnsubscribePost: unsubscribeScene === 'one-click' ? 'List-Unsubscribe=One-Click' : '',
    }],
    [0, 'rima', 'موعدنا على ضفاف النهر', 'مرحباً نيل، هل نلتقي عند الجسر بعد ظهر الجمعة؟ سأحضر الشاي والخبز الطازج. أتطلع إلى رؤية الصور الجديدة!', { rtl: true }],
    [1, 'press', 'Receipt for order 7148', 'Your linen cover stock is ready for pickup. Thank you for your order.', { tags: ['Receipts'], attachments: [receipt], html: receiptHtml }],
    [2, 'mara', 'Notes from the long way round', letter, { tags: ['Field notes'], star: true }],
    [2, 'lin', 'Seed inventory for Saturday', 'I counted the packets again this morning. We have more yarrow than I thought.\n\nCould you bring a few things for the stall?\n\n• The old kitchen scales\n• A roll of brown paper\n• Something heavy to hold the signs down\n\nThe full count is attached. I’ve put the school order in a separate crate.\n\nLin', { attachments: [sheet] }],
    [0, 'fritz', 'Ein Platz am Fenster', 'Hallo Nell, ich habe einen Tisch am Fenster reserviert. Wir treffen uns um halb sieben. Bringst du das kleine Skizzenbuch mit?'],
    [1, 'eri', '展覧会のポスターについて', 'ネルさん、試し刷りを確認しました。青い紙と白い文字の組み合わせがとても素敵です。金曜日に受け取りに行きます。'],
    [0, 'rue', '', 'Found your green scarf in my bag. I’ll leave it on the peg by the door.\n\nP.S. The little silver pin is still on it. I checked twice!\n\nRue', { plain: true }],
    [1, 'neve', 'Final corrections to the illustrated walking guide, including alternative routes for wet weather, access from the lower landing and the revised opening hours for every stop between the two bridges and the orchard gate', 'I marked two gate numbers in pencil. The rest can go to print exactly as it is.\n\nIt was lovely to see the old ferryman in the margins. Did he ever tell you the story about the runaway piano?\n\nNeve'],
    [0, 'oli', 'Sunday noodles 🍜', ['I made enough broth for a small army. Free this weekend?', 'Can we come by at six?', 'Perfect!']],
    [1, 'tavi', 'Hold the paper order?', ['The smaller batch is half the price. Shall I change it?', 'Please do. Can we still get the deckled edge?', 'Yes, but only in the warm white. I saved you a sheet.']],
    [2, 'jo', 'Room for two more guides', 'My neighbours would love to help. They know the north path well and both speak German.\n\nWould you like me to bring them along on Sunday? We can turn up early and go through the safety notes before the first group arrives.'],
    [0, 'bike', 'Your back wheel', 'It was a bent spoke after all. We had a matching one in the parts drawer, so there’s no need to wait for a delivery.\n\nYou can ride home today if you get here before six. Bring the little claim ticket if you still have it.'],
    [1, 'desk', 'Freight lift inspection', 'Please leave the landing clear until lunchtime. The stairs will be open as usual.\n\nIf you have a delivery due this morning, send the driver round to the yard. We’ve made room in the storeroom downstairs.'],
    [2, 'pantry', 'Lunch count', ['Is it still twelve bowls?', 'Make that fourteen, two without cream.', 'Got it. I’ll label the lids.']],
    [0, 'ren', 'A spare ticket', 'I’ve got a seat next to me in the balcony. It’s yours if you want it.\n\nThe play starts at seven and there’s no interval. Shall we grab a bite afterwards?'],
    [1, 'studio', 'Spine widths for the pocket edition', 'The cloth adds two millimetres. Can you move the title a little to the left?\n\nI folded a blank copy so you can see where the letters fall. It’s on the counter beside the till.', { tags: ['Workshop'] }],
    [0, 'ina', 'Porch tomatoes', 'Take the red ones before the squirrels do. The basket is under the steps.\n\nI left a paper bag of green ones by your door as well. Give them a few days on the windowsill.'],
    [2, 'nia', 'Walk leaders needed', 'Would you mind taking the early group? I need to meet the minibus at the station.\n\nJo has the register and the first aid kit. I should catch up with you by the mill.'],
    [0, 'tickets', 'Two seats for the matinee', 'Collect your tickets at the side window. The house opens at half past one.\n\nYour seats are B11 and B12 in the balcony. A lift to the upper floor is available from the foyer.', { tags: ['Receipts'] }],
    [1, 'atlas', 'Contours for the west ridge', 'I traced the last section by hand. The fine lines should survive a reduction to postcard size.\n\nHave a look at the ridge drawing and compare it with the survey sheet. Do you see the old quarry just above the bend?', {
      html: '<p>I traced the last section by hand. The fine lines should survive a reduction to postcard size.</p><p>Have a look at the <a href="https://cairnfold.test/drawings/west">ridge drawing</a> and compare it with the <a href="https://cairnfold.test/survey/38">survey sheet</a>. Do you see the old quarry just above the bend?</p>',
    }],
    [2, 'mara', 'A place to dry the flags', 'Kit offered us the loft above the boats. We just need a length of washing line.\n\nDo we still have the coil we used for the bunting? I looked in the cupboard but there’s only fishing net in there.'],
    [0, 'alma', 'The little yellow bowl', ['Did it survive the kiln?', 'It did. I like the crackle on the rim.', 'Wonderful. It’s yours.']],
    [1, 'tavi', 'Open studio dates', 'I can cover the first weekend if you can do the second. Does that work?\n\nI promised the students a chance to pull their own print. Let’s save a stack of offcuts and one of the old blocks for them.'],
    [2, 'fenn', 'Gate latch', 'A drop of oil did the trick. No need to buy a new one.\n\nYou do still have to lift the gate a bit to close it. I’ll take a look at the hinges when the ground dries out.'],
    [0, 'teo', 'Film swap', 'I traded the old tripod for three rolls of black and white film. Let’s try one at dusk.\n\nThere’s a patch of light that hits the clock tower just as the street lamps come on. I’ve been waiting all week for a clear evening.'],
    [1, 'lin', 'Proofreading the index', 'The entry for the orchard points to page 18. It moved to 19 in the new layout.\n\nI checked the other references this morning and they all line up. Could you send me a copy of the revised page before lunch?'],
    [2, 'kit', 'Boot sizes for the school group', 'They need six small pairs and four medium. I’ll bring spare socks.\n\nOne child has a plaster cast and will stay on the paved path with a teacher. Could you leave a map at the gate for them?'],
    [0, 'rue', 'Train on Friday', ['Which service are you on?', 'The slow one through the hills.', 'Me too! I’ll look for you in the quiet carriage.']],
    [1, 'press', 'Two new shades of linen', 'The swatch pack is in the post. Let me know what you think of the moss green. It looks quite different in daylight.\n\nWe can hold a roll for you until Friday.'],
    [2, 'pantry', 'Jam jars', 'We can save about twenty a week if someone is willing to wash them. They all have lids and most of the labels peel straight off.\n\nCan you collect a crate on Thursday? We need the shelf space for the weekend deliveries.'],
    [0, 'oli', 'This might be your book', 'I found a sketch of a heron tucked inside the back cover. Ring any bells?\n\nIt’s a pocket guide to the hills with a coffee stain on the first page. If it’s yours, I’ll bring it to supper.'],
    [1, 'jo', 'Workshop benches', 'We can borrow the folding benches from the hall until Monday morning. They stack in pairs and fit in the back of my car.\n\nCan someone meet me outside to help unload? I’ll be there a little before nine.', { tags: ['Workshop'] }],
    [2, 'rima', 'Arabic route cards', 'I have the translation. Can we put the directions on the right and the sketch on the left?\n\nPlease send me a photo of the first card before you print the rest. I want to check that the numbers read in the right order.'],
    [0, 'alma', 'Dinner in the garden', 'Bring a jumper. It gets surprisingly cold once the sun dips behind the shed.\n\nI’m making that lemon tart you liked. You’re welcome to bring a friend, just let me know so I can find another chair.'],
    [1, 'neve', 'A smaller edition', 'Could we try a run of fifty with a plain cover for the school library? The children will make their own jackets in class.\n\nIf that changes the cost per book, please let me know before I put the order in.'],
    [2, 'nia', 'Minutes from the trust meeting', 'We agreed to repair the lower steps first. The quote covers materials and two days of work.\n\nJo will ask the contractor for dates. Could you check whether any school trips are booked for the first week of next month?'],
    [0, 'bike', 'Workshop night', 'We’ll show you how to patch a tube and adjust your brakes. Bring your own wheel if you can.\n\nWe have a few spares for anyone coming by bus. The kettle goes on at six.'],
    [1, 'studio', 'Binding samples', ['Are you still looking for blue thread?', 'Yes, something close to indigo.', 'I found a spool in the old cupboard.']],
    [2, 'kit', 'Rain plan', 'The hall is free from noon. If the forecast holds we can move the picnic inside.\n\nI’ll bring towels for the floor. Could you tell the families to leave their boots by the door?'],
    [0, 'ina', 'Your basil', 'Today it reached the kitchen window. Should I pinch the tops out?\n\nThe whole room smells like pesto. If you’re not back by Sunday I might have to make some.'],
    [1, 'desk', 'Parcel downstairs', 'There’s a long cardboard tube here with your name on it. It wouldn’t fit in the locker so we put it behind the desk. Please collect it before we close at five.'],
    [2, 'lin', 'Bird count at the bend', 'Two kingfishers this morning. That’s the first pair we’ve seen since the flood.\n\nThey sat on the same broken branch for almost ten minutes. If you’re passing that way tomorrow, bring the long lens.', { tags: ['Field notes'] }],
    [0, 'ren', 'Keys', 'Under the blue pot, not the green one. The front door sticks in damp weather, so lean on it a little as you turn the key.\n\nThanks again for feeding the fish.'],
    [1, 'tavi', 'A question about the colophon', 'Should we credit the whole group or list the guides by name? There’s space for two short lines under the date.\n\nIf we use names I’ll need the spellings by Thursday.'],
    [2, 'jo', 'Saturday rota', 'I can swap the first two hours for the last two if that helps. The kids have a match in the morning but I should be back by noon.\n\nGive me a ring if you still need someone to lock up.'],
    [0, 'fenn', 'Recipe for the flatbread', 'Equal weights of yoghurt and flour, then a good pinch of salt. Rest it while the pan heats. Roll each piece out as thin as you can.\n\nThe trick is to stop worrying when it starts to puff up. That’s when you flip it.'],
    [1, 'atlas', 'New path near the lock', 'The walking path has moved uphill. I’ll send the corrected trace once the gate is in.\n\nThe old route is still open to cyclists, so please keep the dotted line on the map for now.'],
    [2, 'teo', 'Permission to use the photographs', 'Yes, please use them on the notice board. A small credit in the corner is plenty.\n\nI can make a larger print of the harbour if you have room. How wide is the glass?'],
    [0, 'mara', 'Guess what turned up', 'The missing puzzle piece was inside the piano bench. I’ll pop it through your door.\n\nPlease tell me you haven’t taken the whole thing apart yet!'],
    [1, 'press', 'Paper offcuts', 'We filled a bag with strips for the bookmark workshop. No charge.\n\nMost are plain white, but there are a few marbled ends at the bottom. I thought the children might like those.'],
    [2, 'nia', 'Volunteer badges', 'Can we get the kind with clips this time? The pins left holes in the rain jackets.\n\nI have the old name cards in a drawer, so we only need to order the sleeves.'],
    [0, 'rue', 'First frost', 'I brought your plant inside just in time. It’s happy on the landing.\n\nThe pot is much heavier than I remember. What on earth have you got growing in there?'],
    [1, 'studio', 'Collecting the sample books', 'The glue needs another night. Tomorrow after ten would be best.\n\nWe’ll leave the books under a board until you arrive. Bring a flat bag so the corners don’t curl on the way home.'],
    [2, 'alma', 'The notice board is up', 'We put it near the gate so you can read it from the pavement. There’s room for two large posters and a row of postcards.\n\nWho should keep the spare key?'],
    [0, 'oli', 'Back from the hills', 'I brought you a jar of honey and a map with a very good swimming spot circled. The water is cold enough to take your breath away.\n\nCome over for tea this weekend and I’ll show you the pictures.'],
  ]
  function seed([a, key, subject, body, opts = {}], i) {
    const t = thread(emailAt(a)), lines = Array.isArray(body) ? body : [body]
    // A busy first week, then a thinner tail stretching back six weeks.
    const age = [3, 12, 23, 42, 59, 76, 117, 209, 398, 607][i] ?? (i < 28 ? 900 + (i - 10) * 490 : 10080 + (i - 28) * 1590)
    const date = now - age * minute
    const tags = (opts.tags || []).map(n => label(t.account, n))
    if (!flag('empty')) tags.push('INBOX')
    if (i < 2 || i % 5 === 3 || i === 5) tags.push('UNREAD')
    if (opts.star || i % 17 === 9) tags.push('STARRED')
    lines.forEach((text, j) => {
      const sent = j % 2 === 1, prev = last(t)
      let html = opts.html || paragraphs(text)
      if (opts.plain) html = `<div style="white-space:pre-wrap">${escape(text)}</div>`
      if (opts.rtl) html = `<div dir="rtl" lang="ar">${html}</div>`
      if (prev) html += `<div class="gmail_quote">On ${new Date(prev.date).toLocaleString()}, ${escape(prev.from)} wrote:<blockquote>${paragraphs(prev.text)}</blockquote></div>`
      append(t, { from: sent ? mine(t.account) : sender(key), to: sent ? sender(key) : mine(t.account), cc: opts.cc || '',
        subject: j ? `Re: ${subject}` : subject, text, html, date: date - (lines.length - j - 1) * minute * 47,
        labelIds: sent ? ['SENT'] : j === lines.length - 1 ? tags : [],
        attachments: opts.attachments || [], inline: opts.inline || [], invite: opts.invite || null,
        listUnsubscribe: opts.listUnsubscribe || '', listUnsubscribePost: opts.listUnsubscribePost || '', fromOk: opts.fromOk ?? null,
      })
    })
    return t
  }
  const seeded = inbox.map(seed)
  const archive = seed([2, 'mara', 'Winter ferry crossing', 'The last ferry leaves the north bank at four.'], 90)
  modify(archive, { remove: ['INBOX'] })
  archive.remoteOnly = true
  const keyOf = t => `${t.account}|${t.id}`
  notify[keyOf(seeded[1])] = 'watch'; notify[keyOf(seeded[4])] = 'silence'
  const held = seed([0, 'rue', 'A walk before breakfast?', 'Meet at the footbridge at seven. I’ll bring coffee.'], 21)
  snooze(held, at(1, 6))
  snooze(seed([1, 'jo', 'Workshop handouts', 'Could you make a dozen copies on the recycled paper?'], 18), at(2, 9))
  snooze(seed([2, 'nia', 'Renew the hall booking', 'We need to confirm by the end of the week.'], 25), at(3, 14))

  // A saved draft has a stable draft id, but each save gives its message a new id.
  const drafts = new Map(), queue = new Map(), sent = new Map()
  function removeDraft(id) {
    const d = drafts.get(id)
    if (!d) return
    const t = threads.get(d.threadId)
    t.messages = t.messages.filter(m => m.id !== d.messageId)
    if (t.messages.length) touch(t)
    else threads.delete(t.id)
    drafts.delete(id)
    return d.req
  }
  function plainText(req) {
    if (req.meta?.text != null) return req.meta.text
    const body = document.createElement('template')
    body.innerHTML = (req.html || '').replace(/<br\s*\/?>|<\/(?:div|p|li)>/gi, '\n')
    return body.content.textContent.trim()
  }
  function outgoing(req, state, date = Date.now()) {
    const t = thread(req.account, req.threadId || undefined)
    const refs = req.forwardAttachments || []
    const attachments = refs.filter(a => !a.contentId)
    for (const u of req.uploads || []) if (u.data) attachments.push(file(u.filename, u.mimeType, u.data))
    const text = plainText(req)
    const m = append(t, { from: mine(req.account), to: req.to, cc: req.cc, bcc: req.bcc, subject: req.subject,
      date, html: req.html, text, labelIds: [state], attachments, inline: refs.filter(a => a.contentId) })
    return { t, m }
  }
  function saveDraft(req, date) {
    const draftId = req.draftId || next('draft-')
    if (req.draftId && drafts.get(draftId)?.req.account !== req.account) throw Error('Draft not found.')
    const old = removeDraft(draftId)
    req = { ...req, draftId, threadId: req.threadId || old?.threadId || next('thread-') }
    const { m } = outgoing(req, 'DRAFT', date)
    drafts.set(draftId, { req, messageId: m.id, threadId: req.threadId })
    return { draftId, threadId: req.threadId, atts: req.forwardAttachments }
  }
  function openDraft({ threadId }) {
    const d = [...drafts.values()].findLast(d => d.threadId === threadId)
    if (!d) throw Error('Draft not found.')
    const r = d.req
    return { ...r, ...r.meta, sendId: undefined, prior: undefined, replaces: undefined, threadId, fullHtml: r.html, atts: r.forwardAttachments, isReply: !!r.inReplyTo,
      ...(!r.meta && { mode: 'draft', draftHtml: r.html, html: null, text: plainText(r) }) }
  }
  function deliverDue() {
    if (!net.online) return
    let changed = false
    for (const [sid, job] of queue) {
      if (job.at > Date.now()) continue
      queue.delete(sid)
      const { req } = job
      removeDraft(req.draftId)
      const { t } = outgoing(req, 'SENT')
      if (req.remindAt) snooze(t, req.remindAt)
      sent.set(req.sendId, job)
      changed = true
    }
    if (changed) emit('changed')
  }
  function schedule({ req, at, delayMs }) {
    req.sendId ||= next('send-')
    const { sendId } = req
    if (sent.has(sendId)) return { alreadySent: true, sendId, same: sent.get(sendId).req.html === req.html }
    let job = [...queue.values()].find(j => j.req.sendId === sendId)
    if (!job) {
      const sid = ++serial
      at ??= Date.now() + delayMs
      const preview = plainText(req).slice(0, 280).replace(/[\uD800-\uDBFF]$/, '')
      job = { sid, at, req, preview, undo: !!delayMs, timer: alarm(at, deliverDue) }
      queue.set(sid, job)
    }
    return { sid: job.sid, sendId, at: job.at, left: Math.max(0, job.at - Date.now()), local: true }
  }
  function status({ sendId }) {
    deliverDue()
    const job = [...queue.values()].find(j => j.req.sendId === sendId)
    if (job) return { sid: job.sid, state: job.at <= Date.now() ? 'retrying' : 'waiting', error: null }
    return { sid: sent.get(sendId)?.sid ?? null, state: sent.has(sendId) ? 'sent' : 'unknown', error: null }
  }
  function pending() {
    return [...queue.values()].filter(j => active(j.req.account)).map(({ sid, at, req, preview, undo }) => ({
      sid, at, account: req.account, local: true, summary: { from: req.from, subject: req.subject, to: req.to, preview, undo, error: at <= Date.now() && !net.online ? 'Offline' : null },
    }))
  }
  function note(a, key, subject, text) {
    const to = Array.isArray(key) ? key.map(sender).join(', ') : sender(key)
    return { account: emailAt(a), from: emailAt(a), to, cc: '', bcc: '', subject, html: paragraphs(text),
      meta: { mode: 'new', text, html: paragraphs(text) }, uploads: [], forwardAttachments: [] }
  }
  outgoing(note(1, 'tavi', 'Which ink for the endpapers?', 'Are you happy with the darker mix, or should we lighten it?'), 'SENT', now - 5 * day)
  outgoing(note(0, 'ina', 'Taking care of the cat', 'Can you come by on Saturday to meet him?'), 'SENT', now - 7 * day)
  outgoing(note(2, ['jo', 'nia', 'mara'], 'Permission slips', 'How many are we still missing? I found two folded into the back of the register. I’ll be at the hall until four if anyone needs to drop theirs off.'), 'SENT', now - 4 * day)
  outgoing(note(0, 'oli', 'Market list', 'Just the pears and some bread, please.'), 'SENT', now - 67 * minute)
  saveDraft(note(0, 'rue', 'Cabin weekend', 'I’m packing a few books for the train. Is there anything else'), now - 36 * minute)
  saveDraft(note(1, 'mara', 'A first look at the cover', 'I tried a different approach on the back. What if we'), now - 3 * day)
  saveDraft(note(2, ['nia', 'lin'], 'Thank you to the guides', 'Please pass along my thanks to everyone who stayed late.'), now - day)
  // A reply started outside Mailview has the quoted message but no local editor metadata.
  const route = seed([0, 'rue', 'Re: Picnic route', 'Can we meet at the old landing?'], 20)
  modify(route, { remove: ['INBOX'] })
  const reply = note(0, 'rue', 'Re: Picnic route', 'I can be there')
  delete reply.meta
  reply.threadId = route.id
  reply.inReplyTo = last(route).messageId
  reply.html += `<div class="gmail_quote">On Monday Rue wrote:<blockquote>${last(route).html}</blockquote></div>`
  saveDraft(reply, now - 2 * day)
  schedule({ req: note(1, 'jo', 'Doors open at ten', 'Morning Jo,\n\nThe spare key is at reception. Please give the press half an hour to warm up before the first group arrives. I left a fresh stack of paper on the cutting table.\n\nSee you at ten,\nNell'), at: at(1, 8) })
  schedule({ req: note(2, ['lin', 'mara'], 'Time to plant', 'The soil is warm enough now. Shall we start with the asters? I’ll bring the labels and a couple of trowels.'), at: at(2, 10, 30) })
  schedule({ req: note(0, 'ren', 'Birthday pancakes', 'Happy birthday, Ren! Shall I bring some berries? I’m passing the market on my way over.'), at: at(3, 9) })

  // Sort previews refer to actual inbox rows. Undo only removes a label the run added.
  const rules = [
    { name: 'Invitations', match: { subjectRegex: '(?i)invitation' }, label: 'Mailview/Needs you', archive: false },
    { name: 'Paper orders', match: { fromDomain: 'fablewick.test' }, label: 'Mailview/Receipts', archive: true },
    { name: 'Reading list', match: { hasListUnsubscribe: true }, label: 'Mailview/News', archive: true },
    { name: 'Studio notices', match: { fromAddress: person('desk').email }, label: 'Mailview/Notifications', archive: true },
  ]
  const runs = [], previews = new Map(), archiveCounts = new Map()
  function ruleMatches(rule, t) {
    const m = rule.match, from = address(last(t).from)
    return (!rule.account || rule.account === t.account) && (!m.fromAddress || from === m.fromAddress)
      && (!m.fromDomain || from.endsWith('@' + m.fromDomain))
      && (!m.subjectRegex || lower(t.messages[0].subject).includes(lower(m.subjectRegex.replace(/^\(\?i\)/, ''))))
      && (m.hasListUnsubscribe == null || !!last(t).listUnsubscribe === m.hasListUnsubscribe)
  }
  const canSort = () => !!(settings.sortHost && settings.sort?.enabled)
  function sortItem(t, rule) {
    return { id: t.id, account: t.account, subject: t.messages[0].subject, from: last(t).from, date: last(t).date, label: rule.label,
      action: rule.archive ? 'archive' : 'label', layer: rule.name, category: '', confidence: 1, putBack: false }
  }
  function plan(account, only, limit = 80) {
    const items = [], { sortPolicies } = effectiveSettings()
    for (const r of list({ account, view: 'inbox' }).slice(0, limit)) {
      if (!sortPolicies[r.account].rules) continue
      const t = threads.get(r.id), rule = (only || rules).find(rule => ruleMatches(rule, t))
      if (rule && (rule.archive || !inView(t, 'label:' + rule.label))) items.push(sortItem(t, rule))
    }
    return items
  }
  function applySort(items, at = Date.now(), kind = 'manual') {
    if (!canSort()) throw Error('Turn on sorting in Settings first.')
    const run = { runId: next('sort-'), kind, at, undone: false, items: [] }
    for (const it of items) {
      const t = threads.get(it.id)
      if (!has(t, 'INBOX')) continue
      const id = label(t.account, it.label)
      run.items.push({ ...it, at, added: !has(t, id) })
      modify(t, { add: [id], remove: it.action === 'archive' ? ['INBOX'] : [] })
    }
    if (run.items.length) runs.unshift(run)
    return { acted: run.items.length, runId: run.runId, summary: `Sorted ${run.items.length}` }
  }
  function putBack(it) {
    const t = threads.get(it.id)
    modify(t, { add: ['INBOX'], remove: it.added ? [label(t.account, it.label)] : [] })
    it.putBack = true
  }
  function proposal({ text }) {
    const input = lower(text)
    const who = people.find(p => input.includes(lower(p.name)) || input.includes(p.email) || input.split(/\s+/).includes(lower(p.name.split(' ')[0])))
    const addr = input.match(/[\w.+-]+@[\w.-]+\.\w+/)?.[0] || who?.email
    const domain = input.match(/[\w-]+\.(?:test|org|com)\b/)?.[0]
    const subject = text.match(/subject[: ]+["“]?([^"”]+?)["”]?(?:\s+(?:as|and|to)|$)/i)?.[1]
    const archive = !/\b(keep|stay|never|don't|don’t)\b/i.test(input)
    const name = text.match(/\b(?:as|under)\s+["“]?([^"”]+?)(?:["”.,]|\s+and\b|$)/i)?.[1]
      || text.match(/\blabel(?: it)?\s+["“]?([^"”]+?)(?:["”.,]|\s+(?:and|from)\b|$)/i)?.[1]
    const match = addr ? { fromAddress: addr } : domain ? { fromDomain: domain } : subject ? { subjectRegex: subject }
      : /newsletters?/.test(input) ? { hasListUnsubscribe: true } : null
    if (!match) throw Error('Include a sender, a domain or a subject. Try “archive mail from tavi@example.org”.')
    const rule = { name: short(text), match, label: 'Mailview/' + (name || (archive ? 'Filed' : 'Needs you')), archive }
    const items = plan('all', [rule])
    return { rule, count: items.length, samples: items.slice(0, 5) }
  }
  function addRule({ rule, apply }) {
    const i = rules.findIndex(r => r.archive)
    rules.splice(!rule.archive ? 0 : i < 0 ? rules.length : i, 0, rule)
    return { rules, applied: apply ? applySort(plan('all', [rule])) : null }
  }
  const sorted = [
    seed([1, 'desk', 'Lift back in service', 'The inspection is complete. Thanks for your patience.'], 14),
    seed([0, 'news', 'A night on the towpath', 'The moth count starts at eight. Bring a torch.', { listUnsubscribe: '<https://siltletter.test/leave>' }], 12),
    seed([1, 'press', 'Your paper has shipped', 'The courier has the parcel now.'], 11),
  ]
  if (!flag('empty') && accounts.length) {
    applySort([sortItem(sorted[0], rules[3])], now - day)
    applySort([sortItem(sorted[1], rules[2]), sortItem(sorted[2], rules[1])], now - 28 * minute, 'auto')
  }

  const chats = new Map(), chatMessages = new Map()
  function newChat(account, title, kind = 'DIRECT_MESSAGE', source = 'gchat') {
    const name = next('spaces/')
    const c = { account, name, source, title, kind, others: kind === 'SPACE' ? [] : [title], link: `https://chat.test/${name}`,
      starred: false, muted: false, unread: false, group: null, read: now }
    chats.set(name, c); chatMessages.set(name, [])
    return c
  }
  function message(c, text, from = 'You', time = Date.now(), thread = null, attachments = []) {
    const id = next('chat-')
    chatMessages.get(c.name).push({ id, from, time, text, mine: from === 'You', thread: thread || (c.kind === 'SPACE' ? id : null), attachments, edited: false })
    Object.assign(c, { active: time, from, preview: text || '[1 attachment]' })
    if (from === 'You') Object.assign(c, { read: time, unread: false })
    return id
  }
  if (query.get('chats') !== 'empty') {
    const chat = newChat(emailAt(1), contacts.tavi)
    message(chat, 'Are you near the press?', contacts.tavi, now - 42 * minute)
    message(chat, 'Just getting in. Did the new stock arrive?', 'You', now - 39 * minute)
    message(chat, 'Yes! I tried the warm one first.', contacts.tavi, now - 38 * minute)
    message(chat, 'This is the one for the front cover.', contacts.tavi, now - 36 * minute, null, [
      { name: photos[2].filename, resource: photos[2].id, mime: photos[2].mimeType, image: true },
    ])
    message(chat, 'Beautiful. A little more sky above the title?', 'You', now - 15 * minute)
    message(chat, 'I’ll print both so we can compare.', contacts.tavi, now - 2 * minute)
    Object.assign(chat, { starred: true, unread: true, read: now - 15 * minute, group: 'Studio' })
    for (const [a, who, title, age, text] of [
      [2, 'mara', 'River guides', 9, 'Meet at the iron gate. I have the keys.'],
      [0, 'rue', '', 18, 'I saved you the window seat.'],
      [1, 'jo', 'Print room', 37, 'Has anyone seen the bone folder?'],
      [0, 'oli', '', 205, 'I’ll bring the noodles!'],
      [2, 'nia', 'Trust board', 490, 'Two new volunteers signed up today.'],
      [1, 'neve', '', 1800, 'Tuesday works for me.'],
    ]) {
      const c = newChat(emailAt(a), title || contacts[who], title ? 'SPACE' : 'DIRECT_MESSAGE')
      message(c, text, contacts[who], now - age * minute)
      c.unread = age < 30; c.read = c.active - (c.unread ? minute : 0)
    }
  }
  const disconnected = new Set(query.get('chats') === 'off' ? accounts.map(a => a.email) : [])
  let team = null
  let standby = false
  const devices = [
    { id: 'phone', name: 'Nell’s phone', login: emailAt(0), created: now - 42 * day, seen: now - 14 * minute },
    { id: 'desk', name: 'Studio laptop', login: emailAt(1), created: now - 5 * day, seen: now - day },
  ]
  const ignored = new Set()
  let signIn
  function addAccount({ expect, chat, action }) {
    if (action === 'cancel') {
      if (signIn) {
        clearTimeout(signIn.timer)
        signIn.reject('Sign-in cancelled.')
        signIn = null
      }
      return ''
    }
    if (action === 'reopen') {
      if (signIn) emit('notice', { message: 'Demo sign-in is still open.' })
      return ''
    }
    if (!clientReady) throw Error('Set up the Google client first.')
    if (signIn) addAccount({ action: 'cancel' })
    const a = expect ? identities.find(a => a.email === expect) : identities.find(a => !active(a.email))
    if (!a) throw Error('All three demo accounts are connected.')
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        signIn = null
        if (query.get('fail') === 'add_account') {
          const failures = { denied: 'Google said: access_denied', client: 'Sign-in error: invalid_client', profile: 'Could not read the Gmail profile' }
          reject(failures[query.get('reason')] || 'Sign-in timed out.')
          return
        }
        if (!active(a.email)) accounts.push(a)
        if (chat) disconnected.delete(a.email)
        resolve(a.email)
        setTimeout(() => {
          emit('chats')
          emit('status', { account: a.email, ok: true })
          emit('changed', a.email)
        }, flag('slow') ? 600 : 100)
      }, flag('slow') ? 600 : 350)
      signIn = { reject, timer }
    })
  }
  const commands = {
    google_client_status: () => ({ ready: clientReady, source: clientReady ? 'own' : null }),
    set_google_client({ id, secret }) {
      if (!id?.trim() || !secret?.trim()) throw Error('Enter a demo client ID and secret.')
      clientReady = true
      return null
    },
    get_accounts: () => accounts,
    add_account: addAccount,
    remove_account({ account }) {
      const i = accounts.findIndex(a => a.email === account)
      if (i >= 0) accounts.splice(i, 1)
      emit('chats')
    },
    zoom: () => null, // the web view of the real app does it
    get_settings: effectiveSettings,
    set_settings({ patch }) {
      mergeSettings(settings, patch)
      return effectiveSettings()
    },
    splits: () => settings.splits || splits,
    pending_ops: () => net.online ? 0 : 1,
    sync_now() {
      if (!net.online) throw Error('Offline. Changes will wait.')
      deliverDue()
      for (const a of accounts) emit('status', { ok: true, account: a.email })
      emit('changed')
    },
    list, search_local: args => list(args, true),
    thread: ({ id }) => threads.get(id),
    // Bodies are already local. Warm the first picture for the requested threads.
    prefetch_threads({ items }) {
      for (const [, id] of items) {
        const img = last(threads.get(id)).attachments.find(a => a.mimeType.startsWith('image/'))
        if (img) bytes(img.id)
      }
    },
    modify: args => modify(threads.get(args.id), args),
    snooze: ({ id, until }) => snooze(threads.get(id), until),
    unsnooze: ({ id }) => wake(threads.get(id)),
    snooze_times: () => Object.fromEntries([...snoozed].map(([id, until]) => [`${threads.get(id).account}|${id}`, [until, 'snooze']])),
    mute: ({ id, on }) => modify(threads.get(id), on ? { add: ['MUTED'], remove: ['INBOX'] } : { add: ['INBOX'], remove: ['MUTED'] }),
    list_labels: ({ account }) => labelList(account),
    create_label: ({ account, name }) => label(account, name),
    block({ id, email }) {
      const blocked = settings.blocked ??= []
      if (!blocked.includes(email)) blocked.push(email)
      modify(threads.get(id), { trash: true })
    },
    unblock({ email }) { settings.blocked = (settings.blocked || []).filter(e => e !== email) },
    unsubscribe_plan: unsubscribePlan,
    unsubscribe({ account, id, method, review, sendId }) {
      let plan = unsubscribePlan({ account, id })
      if (review !== plan.review) return { changed: plan }
      while (plan && plan.method !== method) plan = plan.next
      if (!plan) throw Error('That method is not available.')
      if (method === 'page') return { method, url: plan.url }
      if (method === 'email') {
        const req = { ...note(0, 'news', plan.subject, plan.body), account, from: plan.from, to: plan.to, sendId }
        return { method, ...schedule({ req, delayMs: 5000 }) }
      }
      if (!net.online) throw Error('Offline')
      return { method }
    },
    thread_notify_list: () => Object.fromEntries(Object.entries(notify).filter(([k]) => active(k.split('|')[0]))),
    set_thread_notify({ account, id, mode }) {
      const key = `${account}|${id}`
      if (mode === 'default') delete notify[key]
      else notify[key] = mode
      return { mode }
    },
    person({ email }) {
      const name = people.find(p => p.email === email)?.name
      const recent = list().filter(r => threads.get(r.id).messages.some(m => lower(`${m.from} ${m.to} ${m.cc}`).includes(email)))
      const vault = email === person('tavi').email ? { title: name, role: 'Printmaker', company: 'Foldfern Studio',
        summary: 'Works at the long press on Tuesdays and Thursdays. Keeps the colour samples for the river maps.', url: 'https://notes.test/tavi' } : null
      return { name, recent: recent.slice(0, 8), count: recent.length, vault, vip: !!settings.vip?.includes(email), blocked: !!settings.blocked?.includes(email) }
    },
    toggle_vip({ email }) {
      const vip = settings.vip ??= []
      if (vip.includes(email)) settings.vip = vip.filter(e => e !== email)
      else vip.push(email)
      return settings.vip.includes(email)
    },
    suggest: ({ prefix }) => suggest(prefix).map(p => [p.name, p.email]),
    attachment_data: ({ id }) => bytes(id),
    save_attachment: download, open_attachment: download,
    open_link() { emit('notice', { message: 'Outside links stay closed in the demo.' }); return null },
    send_as({ account }) {
      const a = identities.find(a => a.email === account)
      return [{ ...a, account, isDefault: true, signature: `<div>${a === identities[0] ? a.name : `Nell<br>${a.name}`}</div>`, replySignature: settings.replySignatures?.[account] || '' }]
    },
    save_draft({ req }) {
      const result = saveDraft(req)
      emit('changed', req.account)
      return result
    },
    open_draft: openDraft,
    delete_draft({ account, draftId }) {
      if (drafts.get(draftId)?.req.account !== account) return []
      const req = removeDraft(draftId)
      emit('changed', account)
      return [req]
    },
    delete_drafts({ threadId, messageId }) {
      const saved = []
      for (const [id, d] of drafts) if (d.threadId === threadId && (!messageId || d.messageId === messageId)) saved.push(removeDraft(id))
      return saved
    },
    restore_drafts({ account, saved }) {
      for (const req of saved) saveDraft({ ...req, draftId: null })
      emit('changed', account)
    },
    send: schedule, schedule_send: schedule, send_status: status, list_scheduled: pending,
    reschedule_send({ sid, at, local }) {
      if (!Number.isSafeInteger(at) || at <= Date.now()) throw Error('Choose a time in the future.')
      const job = queue.get(sid)
      if (!local || !job || job.at <= Date.now() || !active(job.req.account)) {
        throw Error('This scheduled message changed or is no longer available. Refresh Send later.')
      }
      clearTimeout(job.timer)
      job.at = at
      job.timer = alarm(at, deliverDue)
      return { sid, at }
    },
    cancel_scheduled({ sid }) {
      const job = queue.get(sid)
      if (!job) throw Error('This message has already left the queue.')
      queue.delete(sid); clearTimeout(job.timer)
      return { ...job.req, sendAt: job.at }
    },
    check_text({ text }) {
      const corrections = { teh: 'the', recieve: 'receive', adress: 'address' }
      return [...text.matchAll(/\b(teh|recieve|adress)\b/gi)].filter(m => !ignored.has(lower(m[0]))).map(m => ({
        start: m.index, end: m.index + m[0].length, kind: 'spelling', message: 'Check spelling', suggestions: [corrections[lower(m[0])]],
      }))
    },
    grammar_ignore_word({ word }) { ignored.add(lower(word)) },
    remote_status: () => ({ on: true, url: `${location.origin}/pair.html`, devices }),
    standby_status: () => ({ supported: true, on: standby, status: standby ? 'waiting' : 'off' }),
    set_standby: ({ on }) => {
      standby = on
      return { on, status: on ? 'waiting' : 'off' }
    },
    remote_pair: () => ({ code: String(Math.floor(100000 + Math.random() * 900000)), expires: Date.now() + 5 * minute }),
    remote_unpair({ id }) {
      const i = devices.findIndex(d => d.id === id)
      if (i >= 0) devices.splice(i, 1)
    },
    mcp_command: () => 'mailview mcp',

    calendar_status: () => accounts.map(({ email }) => ({ email, calendar: true })),
    list_events: ({ account, from, to }) => ({
      events: [...events.values()].filter(e => available(e.account, account) && overlaps(e, from, to)).sort((a, b) => span(a)[0] - span(b)[0]),
      off: [], errors: [],
    }),
    create_event: ({ req }) => addEvent(req),
    update_event: ({ req }) => editEvent(events.get(req.id), req),
    delete_event({ id }) { events.delete(id) },
    rsvp_event: ({ id, answer: response }) => answer(events.get(id), response),
    invite_context({ uid, start, end }) {
      const event = byUid(uid)
      return { calendar: true, event, clashes: [...events.values()].filter(e => active(e.account) && e !== event && e.busy && !e.allDay && e.myResponse !== 'declined' && overlaps(e, start, end)) }
    },
    rsvp_state: ({ uid }) => Object.keys(responses).find(k => responses[k] === byUid(uid)?.myResponse) || null,
    rsvp({ threadId, messageId, response }) {
      const inv = threads.get(threadId).messages.find(m => m.id === messageId).invite
      const event = byUid(inv.uid)
      if (!event) throw Error('This invitation is no longer on your calendar.')
      answer(event, response)
      return { via: 'calendar' }
    },

    chat_status: () => [...accounts, ...(team ? [team] : [])].map(a => {
      const on = !disconnected.has(a.email)
      return { ...a, chat: on, send: on, full: on }
    }),
    chat_list: () => [...chats.values()].filter(c => (active(c.account) && !disconnected.has(c.account)) || team?.email === c.account).sort((a, b) => b.active - a.active),
    chat_messages: ({ space }) => chatMessages.get(space),
    chat_media: ({ resource }) => bytes(resource),
    chat_people: ({ q }) => suggest(q),
    chat_send: ({ space, text, thread }) => message(chats.get(space), text, 'You', Date.now(), thread),
    chat_read({ space, read }) { Object.assign(chats.get(space), { unread: !read, read: read ? Date.now() : 0 }) },
    chat_mark({ space, flag, on }) { chats.get(space)[flag] = on },
    chat_group({ space, group }) { chats.get(space).group = group || null },
    chat_refresh() {
      if (!net.online) return [{ error: 'Offline' }]
      emit('chats')
      return []
    },
    chat_start({ account, emails, text }) {
      const title = emails.map(e => people.find(p => p.email === e)?.name || e).join(', ')
      const c = [...chats.values()].find(c => c.account === account && c.title === title)
        || newChat(account, title, emails.length === 1 ? 'DIRECT_MESSAGE' : 'GROUP_CHAT', account === team?.email ? 'slack' : 'gchat')
      message(c, text)
      return c.name
    },
    slack_connect() {
      team = { email: 'slack:print', name: 'Foldfern', slack: true }
      if (![...chats.values()].some(c => c.account === team.email)) {
        const c = newChat(team.email, '#print-room', 'SPACE', 'slack')
        message(c, 'The big press is free now.', contacts.jo)
      }
      emit('chats')
      return team
    },
    slack_disconnect() { team = null; emit('chats') },

    sorter_state() {
      const { enabled = false, backend = 'off', model = '' } = settings.sort || {}
      const needsYou = list({ view: 'label:Mailview/Needs you' }).filter(r => r.labels.includes('INBOX')).map(r => ({ ...r, unread: r.labels.includes('UNREAD') }))
      const visible = runs.map(r => ({ ...r, items: r.items.filter(it => active(it.account)) })).filter(r => r.items.length)
      return { host: settings.sortHost, enabled, backend, model, canChange: canSort(), why: canSort() ? '' : 'Sorting is off.', runs: visible, needsYou, rules }
    },
    sorter_propose: proposal, sorter_add_rule: addRule,
    sorter_remove_rule({ index, name }) {
      if (rules[index]?.name !== name) throw Error('This rule changed. Reopen the sorter.')
      rules.splice(index, 1)
      return { rules }
    },
    sort_note_archive({ id }) {
      const email = address(last(threads.get(id)).from)
      archiveCounts.set(email, (archiveCounts.get(email) || 0) + 1)
      return archiveCounts.get(email) === 2 ? { email } : null
    },
    sort_add_rule: ({ email }) => addRule({ rule: { name: `Archive ${email}`, match: { fromAddress: email }, archive: true, label: 'Mailview/Filed' } }),
    sort_preview({ account, limit }) {
      const log = next('preview-'), items = canSort() ? plan(account, null, limit) : []
      previews.set(log, items)
      return { log, items, warning: canSort() ? null : 'Sorting is off.' }
    },
    sort_apply({ logPath }) {
      const items = previews.get(logPath)
      if (!items) throw Error('Run a new preview first.')
      previews.delete(logPath)
      return applySort(items)
    },
    sorter_put_back({ runId, id }) {
      const run = runs.find(r => r.runId === runId)
      const it = run.items.find(it => it.id === id)
      if (!it.putBack && !run.undone) putBack(it)
    },
    sort_undo({ runId }) {
      const run = runId ? runs.find(r => r.runId === runId) : runs[0]
      if (!run) throw Error('No sort to undo.')
      if (run.undone) throw Error('This sort was already undone.')
      const items = run.items.filter(it => !it.putBack)
      items.forEach(putBack); run.undone = true
      return { undone: items.length }
    },
  }

  const warned = new Set()
  async function invoke(cmd, args = {}) {
    // Browser offline means the paired phone cannot reach the host. On the
    // desktop the local queue still works, but Gmail cannot save a draft.
    if (!flag('offline') && ['save_draft', 'send', 'schedule_send', 'send_status'].includes(cmd)) await checkConnection()
    if (!net.online && flag('remote') && !flag('offline')) throw Error('Cannot reach the host while offline.')
    if (!net.online && cmd === 'save_draft') throw Error('Cannot save to Gmail while offline.')
    if (cmd === 'add_account') return commands.add_account(args)
    const request = cmd === 'set_google_client' ? args : structuredClone(args)
    if (flag('slow')) await new Promise(resolve => setTimeout(resolve, 600))
    if (query.get('fail') === cmd) throw Error(`Could not load ${cmd.replaceAll('_', ' ')}.`)
    if (!Object.hasOwn(commands, cmd)) {
      if (!warned.has(cmd)) { warned.add(cmd); console.warn('Unknown demo command:', cmd) }
      return []
    }
    // The real bridge serializes both ways; UI optimistic mutations must not affect our copy.
    return structuredClone(commands[cmd](request))
  }
  // Demo equivalent of an incoming agent proposal. Remote devices only see saved drafts.
  window.demoProposal = (subject, kind = 'draft') => {
    const account = emailAt(0)
    if (kind === 'event') return emit('open-event', { account, summary: subject, agent: 'Claude', guests: 'guest@example.org' })
    const req = note(0, 'ina', subject, 'The revised copy is ready for review.')
    const agent = req.meta.agent = { name: 'Claude', at: Date.now(), reason: 'You asked for a shorter update.', unknown: [], outside: [], files: [] }
    if (kind === 'reply') {
      const t = [...threads.values()].find(t => t.account === account && has(t, 'INBOX'))
      const m = last(t)
      Object.assign(req, { threadId: t.id, to: m.from, bcc: 'guest@example.org' })
      Object.assign(req.meta, { mode: 'reply', quoteId: m.id })
      Object.assign(agent, { reply: { from: m.from, date: m.date }, reason: 'Check the <final> copy before sharing.',
        outside: [req.bcc], unknown: [req.bcc], files: ['/home/editor/Documents/Proofs/changes.txt'] })
      req.uploads.push({ filename: 'changes.txt', data: btoa('Revision'), mimeType: 'text/plain' })
    }
    const saved = saveDraft(req)
    if (!window.MAILVIEW_REMOTE) emit('open-draft', openDraft(saved))
    return saved
  }
  window.__TAURI__ = { core: { invoke }, event: { listen } }
})()
