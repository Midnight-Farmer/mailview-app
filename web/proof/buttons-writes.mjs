// Every control that writes: two fast presses, a failed answer, then the same press again.
// The demo core holds its answer back (delay) or refuses it (fail), so both cases are certain.
import { C, conversationMenu, first, long, menu, menuItem, mode, newMail, openMail, openRow, openSettings, otherSection, proof, row, view } from './buttons-scenes.mjs'

const reasons = ['Error 500', 'Cannot reach the host.']
const chat = async (t, name = 'Rue Kestrel') => { await mode(t, 'chats'); await t.tap('#chatList .chat-open', name); await t.wait('#chatConv .conv-msgs .run') }
const chats = t => t.core('chat_list'), settings = t => t.core('get_settings')
const inbox = async (t, subject) => (await t.core('list', { account: 'all', view: 'inbox', q: '' })).some(r => r.subject === subject)
const event = async t => { await mode(t, 'calendar'); await t.tap('#cvViews [data-v="day"]'); await t.tap(proof); await t.wait('#cvPop [data-edit]') }
const page = name => t => openSettings(t, name)
const sorter = async t => { if (t.phone) { await t.tap('#sideBtn'); await t.tap('#phoneSorter') } else await t.tap('#sorterBtn'); await t.wait('#sorter [data-sr-tab]') }

// name, the command it sends, the way to it, the press, and what must be true after it.
// `kept`: what a failed answer must leave for the next try. `twice: false`: the press ends the
// screen at once or means "the next conversation", so a second press is another command.
export const table = [
  { name: 'done', cmd: 'modify', twice: false, open: t => openMail(t, first), press: { desktop: '#readerBar [data-action="done"]', phone: '[data-pact="done"]' }, done: async t => !await inbox(t, first), undo: t => inbox(t, first) },
  { name: 'trash', cmd: 'modify', twice: false, open: t => openMail(t, first), press: { desktop: '#readerBar [data-action="trash"]', phone: '[data-pact="trash"]' }, done: async t => !await inbox(t, first), undo: t => inbox(t, first) },
  { name: 'mute', cmd: 'mute', size: 'desktop', open: t => openMail(t, first), press: 'key m', done: async t => !await inbox(t, first), undo: t => inbox(t, first), undoCmd: 'mute' },
  { name: 'notifications', cmd: 'set_thread_notify', twice: false, size: 'desktop', open: t => openMail(t, first), press: 'key w', done: async t => Object.values(await t.core('thread_notify_list')).includes('watch') },
  { name: 'snooze', cmd: 'snooze', twice: false, open: async t => { await openMail(t, first); if (t.phone) await t.tap('[data-pact="snooze"]'); else await t.key('h'); await t.wait('#wList') }, press: '#wList li button', done: async t => !await inbox(t, first), undo: t => inbox(t, first), undoCmd: 'unsnooze' },
  { name: 'unsnooze', cmd: 'unsnooze', open: async t => { await view(t, 'snoozed'); await openRow(t, 'Workshop handouts') }, press: { desktop: '#readerBar [data-action="undone"]', phone: '[data-pact="undone"]' }, done: t => inbox(t, 'Workshop handouts'), undo: async t => !await inbox(t, 'Workshop handouts'), undoCmd: 'snooze' },
  { name: 'block', cmd: 'block', open: async t => { await openMail(t, first); await conversationMenu(t); await menuItem(t, 'Block') }, press: '[data-ask="yes"]', twice: false, done: async t => (await settings(t)).blocked.includes('tavi@example.org'), undo: async t => !(await settings(t)).blocked.includes('tavi@example.org'), undoCmd: 'unblock' },
  { name: 'new label', cmd: 'create_label', twice: false, size: 'desktop', open: async t => { await openMail(t, first); await t.key('l'); await t.type('#lInput', 'Pressroom'); await t.wait('#lList li', 'Create') }, press: 'key Enter', done: async t => (await t.core('list_labels', { account: 'hello@foldfern.test' })).some(l => l.name === 'Pressroom') },

  { name: 'send', cmd: 'send', open: t => newMail(t), press: C + '#cSend', kept: t => t.wait('#cBody', 'The paper is here.'), done: t => t.has('#undoBtn') },
  { name: 'send later', cmd: 'schedule_send', twice: false, open: async t => { await newMail(t); await t.tap(C + '#cSendOptions'); await menuItem(t, 'Send later'); await t.wait('#wList') }, press: '#wList li button', again: async t => { await t.tap(C + '#cSendOptions'); await menuItem(t, 'Send later'); await t.tap('#wList li button') }, words: /confirmation|Send later|schedule/, kept: t => t.wait('#cBody', 'The paper is here.'), done: async t => (await t.core('list_scheduled')).some(s => s.summary.to.includes('reader@')) },
  { name: 'cancel a scheduled mail', cmd: 'cancel_scheduled', open: async t => { await view(t, 'scheduled'); await openRow(t, 'Birthday pancakes') }, press: '#schCancel', words: /confirmation|Send later|cancel/, done: async t => !(await t.core('list_scheduled')).some(s => s.summary.subject === 'Birthday pancakes'), undo: async t => (await t.core('list_scheduled')).some(s => s.summary.subject === 'Birthday pancakes'), undoCmd: 'schedule_send' },
  { name: 'close with a draft', cmd: 'save_draft', open: t => newMail(t), press: C + '#cClose', alert: C + '.draft-status', words: /Not saved/, kept: t => t.wait('#cBody', 'The paper is here.'), done: async t => !await t.has('#composer') },
  { name: 'delete a draft', cmd: 'delete_drafts', open: async t => { await view(t, 'drafts'); await openRow(t, 'Cabin weekend') }, press: '#thread [data-draft-del]', done: async t => !(await t.core('list', { account: 'all', view: 'drafts', q: '' })).some(r => r.subject === 'Cabin weekend'), undo: async t => (await t.core('list', { account: 'all', view: 'drafts', q: '' })).some(r => r.subject === 'Cabin weekend'), undoCmd: 'restore_drafts' },
  { name: 'answer an invitation', cmd: 'rsvp', open: t => openMail(t, 'Invitation: River walk planning'), press: '#thread [data-rsvp$=":maybe"]', done: t => t.has('#thread [data-rsvp$=":maybe"][aria-pressed="true"]') },

  { name: 'new event', cmd: 'create_event', open: async t => { await mode(t, 'calendar'); await t.tap('#cvNew'); await t.type('#evSummary', 'Fold the maps'); await t.type('#evGuests', 'guest@example.org') }, press: '#evSend', kept: t => t.evaluate(() => document.querySelector('#evSummary').value === 'Fold the maps' && document.querySelector('#evGuests').value.concat(document.querySelector('#evChips').innerText).includes('guest@')), done: async t => !await t.has('#event') },
  { name: 'change an event', cmd: 'update_event', open: async t => { await event(t); await t.tap('#cvPop [data-edit]'); await t.type('#evLoc', ' upstairs'); if (t.phone) await t.tap('#evSend') }, press: '#evChoice [data-choice="notify"]', kept: t => t.evaluate(() => document.querySelector('#evLoc').value.includes('upstairs')), done: async t => !await t.has('#event') },
  { name: 'delete an event', layer: true, cmd: 'delete_event', open: async t => { await event(t); await t.tap('#cvPop [data-del]') }, press: '#cvPop [data-delc="notify"]', kept: t => t.has('#cvPop [data-delc="notify"]'), done: async t => !await t.has(proof) },
  { name: 'answer an event', cmd: 'rsvp_event', open: async t => { await t.open(); await mode(t, 'calendar'); await t.tap('#cvViews [data-v="day"]'); await t.wait('#cvBody [data-k]'); for (let i = 0; i < 4 && !await t.has('#cvBody [data-k][title^="River walk"]'); i++) if (t.phone) await t.drag({ x: 300, y: 500 }, -200, 0); else await t.tap('#cvNext'); await t.tap('#cvBody [data-k][title^="River walk"]') }, press: '#cvPop [data-ans="maybe"]', done: t => t.has('#cvPop [data-ans="maybe"][aria-pressed="true"]') },

  { name: 'chat reply', cmd: 'chat_send', open: async t => { await chat(t); await t.type('#chatConv textarea', 'See you there.') }, press: '#chatConv [type="submit"]', kept: t => t.evaluate(() => document.querySelector('#chatConv textarea').value === 'See you there.'), done: t => t.has('#chatConv .conv-msgs', 'See you there.') },
  { name: 'star a chat', cmd: 'chat_mark', size: 'desktop', open: chat, press: '#chatConv [data-cflag="starred"]', done: async t => (await chats(t)).find(c => c.title === 'Rue Kestrel').starred },
  { name: 'new chat', cmd: 'chat_start', open: async t => { await mode(t, 'chats'); await t.tap('#chatNew'); await t.type('#chatNewTo', 'fenn@example.org'); await t.type('.chat-new textarea', 'Is the gate open?') }, press: '.chat-new [type="submit"]', kept: t => t.evaluate(() => document.querySelector('.chat-new textarea')?.value === 'Is the gate open?'), done: t => t.has('#chatConv', 'Is the gate open?') },
  { name: 'new chat without permission', cmd: 'chat_start', twice: false, reasons: ['chat-send-off:nell@example.com'], open: async t => { await mode(t, 'chats'); await t.tap('#chatNew'); await t.type('#chatNewTo', 'fenn@example.org'); await t.type('.chat-new textarea', 'Is the gate open?') }, press: '.chat-new [type="submit"]', words: /[Ss]ign in/, alert: '#toast:has([aria-label="Close"]), #askBox', kept: t => t.evaluate(() => document.querySelector('.chat-new textarea')?.value === 'Is the gate open?'), done: t => t.has('#chatConv', 'Is the gate open?') },
  { name: 'new chat group', cmd: 'chat_group', twice: false, open: async t => { await chat(t); await t.tap(t.phone ? '#chatConv [data-cmore]' : '#chatConv [data-cgroup]'); if (t.phone) await menuItem(t, 'Group'); await menuItem(t, 'New group'); await t.type('.chat-new input', 'Pressroom') }, press: '.chat-new [type="submit"]', kept: t => t.evaluate(() => document.querySelector('.chat-new input')?.value === 'Pressroom'), done: async t => (await chats(t)).some(c => c.group === 'Pressroom') },

  { name: 'VIP', cmd: 'toggle_vip', size: 'desktop', open: async t => { await openMail(t, first); await t.key('p') }, press: '#psVip', done: async t => !(await settings(t)).vip.includes('tavi@example.org') },
  { name: 'add a VIP in Settings', cmd: 'set_settings', twice: false, open: async t => { await page('notifications')(t); await t.type('#setVipAdd', 'new@example.org') }, press: '#vipForm button', kept: t => t.evaluate(() => document.querySelector('#setVipAdd').value === 'new@example.org'), done: async t => (await settings(t)).vip.includes('new@example.org') },
  { name: 'signature', cmd: 'set_settings', open: async t => { await page('mail')(t); await t.type('#setSig', 'Nell, at the press') }, press: '#setSigSave', kept: t => t.evaluate(() => document.querySelector('#setSig').value === 'Nell, at the press'), done: async t => Object.values((await settings(t)).replySignatures || {}).includes('Nell, at the press') },
  { name: 'notifications in Settings', cmd: 'set_settings', twice: false, open: page('notifications'), press: '[data-conf="notify"] [data-v="all"]', done: async t => (await settings(t)).notify === 'all' },
  { name: 'pair a device', cmd: 'remote_pair', size: 'desktop', open: page('devices'), press: '#devPair', done: t => t.has('.dev-code') },
  { name: 'keep phone mail on', cmd: 'set_standby', size: 'desktop', open: page('devices'), press: '#setStandby', by: 'label.chk:has(#setStandby)', done: t => t.has('#standbyState', 'Standby') },
  { name: 'remove an account', cmd: 'remove_account', size: 'desktop', twice: false, open: async t => { await page('accounts')(t); await t.tap('#setCal [data-rm]'); await t.wait('#askBox') }, press: '[data-ask="yes"]', again: async t => { await t.tap('#setCal [data-rm]'); await t.tap('[data-ask="yes"]') }, done: async t => (await t.core('get_accounts')).length === 2 },

  { name: 'undo sorting in Settings', cmd: 'sort_undo', open: page('sorting'), press: '#sortUndo', done: t => t.has('#sortPreviewList', 'Undone') },
  { name: 'put a sorted mail back', cmd: 'sorter_put_back', open: async t => { await sorter(t); if (!t.phone) await t.hover('#sorter .sr-item', 'A night on the towpath') }, press: '[data-sr-back]', done: t => t.has('#toast [data-sr-keep]') },
  { name: 'undo a sorter run', cmd: 'sort_undo', open: sorter, press: '[data-sr-undo]', done: t => t.has('#toast', 'back in the inbox') },
  { name: 'apply a sort preview', cmd: 'sort_apply', open: async t => { await sorter(t); await t.tap('[data-sr-preview]'); await t.wait('[data-sr-apply]') }, press: '[data-sr-apply]', kept: t => t.has('[data-sr-apply]'), done: async t => !await t.has('[data-sr-apply]') },
  { name: 'add a sorter rule', cmd: 'sorter_add_rule', open: async t => { await sorter(t); await t.type('#srText', 'archive mail from nia@example.org'); await t.tap('#srPropose'); await t.wait('[data-sr-add]') }, press: '[data-sr-add]', kept: t => t.has('[data-sr-add]'), done: t => t.has('#toast', 'Rule added') },
]

const press = (t, w) => typeof w.press === 'string' ? w.press : w.press[t.size]
async function act(t, w, times = 1) {
  const what = press(t, w)
  if (what.startsWith('key ')) return t.press('key', `${times} × ${what}`, async () => { for (let i = 0; i < times; i++) await t.sendKey(what.slice(4)) })
  const p = await t.find(w.by || what)
  await t.press(t.phone ? 'touch' : 'mouse', `${times} × press ${what}`, async () => { for (let i = 0; i < times; i++) await t.hit(p) })
}
const holds = async (t, check) => { for (let i = 0; i < 60 * t.slow; i++) { if (await check(t).catch(() => false)) return true; await t.pause(50) } return false }

export const writes = table.map(w => ({ name: w.name, size: w.size, check: t => t.run(`write: ${w.name}`, async t => {
  if (w.twice !== false) {
    await t.open(); await w.open(t); await t.forget(); await t.plan({ [w.cmd]: 250 })
    await act(t, w, 2)
    await t.check(await holds(t, w.done), 'the write had no result', w.cmd)
    await t.pause(300)
    const sent = await t.calls(w.cmd)
    await t.check(sent.length === 1, 'two fast presses made more than one write', `${sent.length} × ${w.cmd}`)
  }
  for (const reason of w.reasons || reasons) {
    await t.open(); await w.open(t); await t.forget(); await t.plan({}, { [w.cmd]: [reason] })
    await act(t, w)
    const alert = w.alert || '#toast:has([aria-label="Close"])'
    if (await holds(t, () => t.has(alert))) {
      const words = await t.evaluate(s => { const [a, b] = s.split(' >>> '); return (b ? document.querySelector(a).shadowRoot.querySelector(b) : document.querySelector(a)).innerText }, alert)
      await t.check((w.words || /Could not|confirm/).test(words), 'the words do not say what failed', words)
    } else await t.fault('a failed write says nothing', `${w.cmd}: ${reason}`)
    if (await t.has('#askBox')) await t.tap('[data-ask="no"]')
    if (w.kept) await t.check(await w.kept(t), 'a failed write lost the work', `${w.cmd}: ${reason}`)
    // The person can try again: the same press if it is still there, else from the start.
    // A press outside would close a small layer with its question.
    if (!w.layer && await t.has('#toast [aria-label="Close"]')) await t.tap('#toast [aria-label="Close"]')
    if (w.kept) await (w.again ? w.again(t) : act(t, w))
    else { await t.open(); await w.open(t); await act(t, w) }
    await t.check(await holds(t, w.done), 'the second try did not work', `${w.cmd}: ${reason}`)
  }
  if (w.undo) {
    const button = '#toast [data-undo]'
    await t.plan({}, { [w.undoCmd || w.cmd]: ['Error 500'] })
    await t.tap(button); await t.check(await holds(t, () => t.has('#toast:has([aria-label="Close"])')), 'a failed undo says nothing')
    if (!await t.has(button) && !await t.has('#toast button', 'Undo')) await t.fault('a failed undo cannot be tried again', w.name)
    else { await t.tap('#toast button', 'Undo'); if (await t.has('#askBox')) await t.tap('[data-ask="yes"]'); await t.check(await holds(t, w.undo), 'undo did not bring it back', w.name) }
  }
}) }))

// Undo when it fails, and a second press while the first still runs.
const undoButton = '#undoCtl', closed = '#toast:has([aria-label="Close"])'
const finish = async (t, subject, how) => { await openMail(t, subject); await t.tap(t.phone ? `[data-pact="${how}"]` : `#readerBar [data-action="${how}"]`); await t.wait(undoButton); if (t.phone && await t.has('#backBtn')) await t.tap('#backBtn') }
const drafts = async (t, subject) => (await t.core('list', { account: 'all', view: 'drafts', q: '' })).filter(r => r.subject === subject).length
const checks = {
  'a refused undo does not stand before the older one': async t => {
    await finish(t, first, 'done'); await finish(t, long, 'done')
    await t.plan({}, { modify: ['This conversation is gone.'] }); await t.tap(undoButton); await t.wait(closed, 'not try again')
    await t.tap(undoButton); await t.check(await holds(t, t => inbox(t, first)), 'the older action could not be undone')
  },
  'a failed undo keeps its place': async t => {
    await finish(t, first, 'done'); await finish(t, long, 'done')
    await t.forget(); await t.plan({ modify: 2500 }, { modify: ['Error 500'] })
    const p = await t.find(undoButton); await t.press(t.phone ? 'touch' : 'mouse', '2 × press Undo', async () => { await t.hit(p); await t.hit(p) }, { until: ['#toast', 'Still working'] })
    await t.wait(closed, 'confirmation')
    await t.check((await t.calls('modify')).length === 1, 'two undos ran at the same time', await t.calls('modify'))
    await t.plan(); await t.tap(undoButton); await t.check(await holds(t, async t => await inbox(t, long) && !await inbox(t, first)), 'the newest action was not undone first')
    await t.tap(undoButton); await t.check(await holds(t, t => inbox(t, first)), 'the older action could not be undone')
  },
  'a lost answer does not make a second draft': async t => {
    await view(t, 'drafts'); await openRow(t, 'Cabin weekend'); await t.tap('#thread [data-draft-del]'); await t.wait(undoButton)
    await t.lose('restore_drafts'); await t.tap(undoButton); await t.wait(closed, 'Look in Drafts'); await t.tap('#toast button', 'Undo')
    await t.tap('[data-ask="no"]'); await t.check(await drafts(t, 'Cabin weekend') === 1, 'the draft is there more than one time')
  },
  'a lost answer does not make mail unread again': async t => {
    await openMail(t, first); if (t.phone) await t.tap('[data-pact="snooze"]'); else await t.key('h')
    await t.tap('#wList li button'); await t.wait(undoButton); await t.forget(); await t.lose('unsnooze')
    await t.tap(undoButton); await t.wait(closed, 'confirmation'); await t.tap('#toast button', 'Undo'); await t.wait('#toast', 'Undone')
    await t.check((await t.calls('unsnooze')).length === 1 && await inbox(t, first), 'the mail was put back two times', await t.calls('unsnooze'))
  },
}
// The only copy of a text must not run out while a try to give it back hangs, or after it failed.
const later = (t, ms) => t.evaluate(ms => { const now = Date.now; Date.now = () => now() + ms }, ms)
const again = async (t, cmd, reason, back) => {
  await later(t, 9.5 * 60e3); await t.plan({ [cmd]: 1500 }, { [cmd]: [reason] }); await t.tap(undoButton); await later(t, 60e3)
  await t.wait(closed, 'Look in'); await t.plan(); await t.tap('#toast button', 'Undo')
  if (reason === 'Error 500' && cmd === 'restore_drafts') await t.tap('[data-ask="yes"]')
  await t.check(await holds(t, back), 'the text is lost', cmd)
}
for (const reason of ['Error 500', 'The host restarted during the device upgrade. Try again.']) {
  checks[`a late failed undo keeps the draft: ${reason.slice(0, 9)}`] = async t => {
    await view(t, 'drafts'); await openRow(t, 'Cabin weekend'); await t.tap('#thread [data-draft-del]'); await t.wait(undoButton)
    await again(t, 'restore_drafts', reason, async t => await drafts(t, 'Cabin weekend') === 1)
  }
  checks[`a late failed undo keeps the scheduled mail: ${reason.slice(0, 9)}`] = async t => {
    await view(t, 'scheduled'); await t.tap('#list .row-open'); const count = async () => (await t.core('list_scheduled')).length, before = await count()
    await t.tap('#schCancel'); await t.wait(undoButton); await t.check(await holds(t, async () => await count() === before - 1), 'the send was not cancelled')
    await again(t, 'schedule_send', reason, async () => await count() === before)
  }
}
Object.assign(checks, {
  'a refused draft stays, but after the older actions': async t => {
    await finish(t, first, 'done'); await view(t, 'drafts'); await openRow(t, 'Cabin weekend'); await t.tap('#thread [data-draft-del]'); await t.wait(undoButton)
    await t.plan({}, { restore_drafts: ['This account was removed.'] }); await t.tap(undoButton); await t.wait(closed, 'keeps the text')
    await t.tap(undoButton); await t.check(await holds(t, t => inbox(t, first)), 'the older action could not be undone')
    await t.tap(undoButton); await t.check(await holds(t, async t => await drafts(t, 'Cabin weekend') === 1), 'the text is lost')
  },
  'a text that was not saved waits for a running undo': async t => {
    await finish(t, first, 'done'); await t.plan({ modify: 2500 }); await t.tap(undoButton)
    await t.evaluate(() => { import('/actions.js').then(m => m.returnDraft({ account: 'nell@example.com', to: 'reader@example.org', cc: '', bcc: '', subject: 'Paper', text: 'The paper is here.', html: '<p>The paper is here.</p>', meta: { mode: 'new' } })) })
    await t.wait('#cBody', 'The paper is here.', 8000); await t.check(await holds(t, t => inbox(t, first)), 'the running undo was lost')
  },
  'the Send button of an event says Sending while it sends': async t => {
    await mode(t, 'calendar'); await t.tap('#cvNew'); await t.type('#evSummary', 'Press visit'); await t.type('#evGuests', 'guest@example.org'); await t.pause(400)
    await t.plan({ create_event: 2500 }); await t.tap('#evSend', '', { hold: 300 }); await t.pause(200)
    await t.check(await t.has('#evSend', 'Sending'), 'the button does not say that it sends', await t.evaluate(() => document.querySelector('#evSend').textContent))
  },
})
const desktopChecks = {
  'z after two fast presses on w undoes the second': async t => {
    await openMail(t, first); await t.forget(); await t.plan({ set_thread_notify: 250 }); await t.press('key', 'w w z', async () => { await t.sendKey('w'); await t.sendKey('w'); await t.sendKey('z') })
    await t.check(await holds(t, async t => (await t.calls('set_thread_notify')).map(c => c.args.mode).join() === 'watch,silence,watch'), 'undo did not wait', await t.calls('set_thread_notify'))
  },
  'a hanging w does not hold another conversation': async t => {
    await openMail(t, first); await t.forget(); await t.plan({ set_thread_notify: 20000 }); await t.key('w'); await t.plan()
    await openMail(t, long); await t.key('w'); await t.check(await holds(t, async t => (await t.calls('set_thread_notify')).length === 2), 'the second conversation waits', await t.calls('set_thread_notify'))
  },
  'two fast presses on w': async t => {
    await openMail(t, first); await t.forget(); await t.plan({ set_thread_notify: 250 }); await t.press('key', '2 × key w', async () => { await t.sendKey('w'); await t.sendKey('w') })
    await t.check(await holds(t, async t => (await t.calls('set_thread_notify')).map(c => c.args.mode).join() === 'watch,silence'), 'the second press was lost', await t.calls('set_thread_notify'))
  },
}
// What is under a slow press must not move away from it.
Object.assign(checks, {
  'a slow press on Send of a new chat': async t => {
    await mode(t, 'chats'); await t.tap('#chatNew'); await t.type('.chat-new textarea', 'Is the gate open?'); await t.type('#chatNewTo', 'Fenn'); await t.pause(700)
    await t.forget(); await t.tap('.chat-new [type="submit"]', '', { hold: 400 }); await t.wait('#toast', 'at least one address')
  },
  'a slow press on a box after typing a guest': async t => {
    await mode(t, 'calendar'); await t.tap('#cvNew'); await t.type('#evGuests', 'guest@example.org'); await t.pause(400)
    const on = () => t.evaluate(() => document.querySelector('#evMeet').checked), was = await on()
    await t.tap('#event label:has(#evMeet)', '', { hold: 300 }); await t.check(await on() !== was, 'the press on the box was lost')
    await t.wait('#event', 'guest@example.org')
  },
})
for (const [size, list] of [[undefined, checks], ['desktop', desktopChecks]]) for (const [name, run] of Object.entries(list)) {
  writes.push({ name, size, check: t => t.run(`write: ${name}`, async t => { await t.open(); await run(t) }) })
}
