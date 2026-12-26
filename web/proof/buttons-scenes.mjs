// The walk of buttons.mjs: what a person does on each screen. Each scene opens fresh made-up mail.
import { until } from './cdp.mjs'
import { keys as macKeys } from './mac-keys.mjs'
const C = '#composer >>> ', PAL = '#mv-react >>> '
const row = i => `#list [data-i="${i}"]`
const menu = '.menu-layer [data-menu]'
const first = 'The blue proof is ready', long = 'A table for the map room', photos = 'Five frames from the ferry'
const proof = '#cvBody [data-k][title^="Proofs at the long table"]'

// Shared moves
const openMail = async (t, subject) => { await t.tap('#list .row-open', subject); await t.wait('#thread h1', subject); await t.wait('#thread iframe') }
const leaveMail = async t => { if (t.phone) await t.tap('#backBtn') }
const menuItem = (t, label) => t.tap(menu, label)
const conversationMenu = async t => { await t.tap(t.phone ? '#phoneMore' : '#readerBar [data-action="more"]'); await t.wait(menu) }
const mode = (t, name) => t.tap(`[data-mode="${name}"]`)
const openSettings = async (t, page) => {
  if (t.phone) { await t.tap('#sideBtn'); await t.tap('#phoneSettings') } else await t.tap('#settingsBtn')
  if (page) { await t.tap(`[data-section="${page}"]`); await t.wait(`#settings [data-page="${page}"]`) }
}
const otherSection = async (t, page) => { if (t.phone && await t.has('#settingsBack')) await t.tap('#settingsBack'); await t.tap(`[data-section="${page}"]`); await t.wait(`#settings [data-page="${page}"]`) }
const palette = async (t, text, label = text) => {
  if (t.phone) { await t.tap('#sideBtn'); await t.tap('#phoneCommands') } else await t.key('Ctrl+k')
  await t.wait(PAL + '[role="combobox"]')
  await t.type('', text)
  await t.tap(PAL + '#mv-commands [role="option"]', label)
}
const view = async (t, name) => {
  if (t.phone) await t.tap('#sideBtn')
  if (!await t.has(`[data-view="${name}"]`)) await t.tap('#moreViews')
  await t.tap(`[data-view="${name}"]`)
  if (!t.phone) await t.wait(`[data-view="${name}"][aria-current="true"]`)
  await t.wait('#list:not([aria-busy])')
}
const newMail = async (t, to = 'reader@example.org', text = 'The paper is here.') => {
  if (t.phone) await t.tap('#composeFab'); else await t.tap('#composeBtn')
  await t.wait('#cBody')
  if (to) await t.type(C + '#cTo', to)
  if (text) await t.type('#cBody', text)
}
const discard = async t => {
  if (t.phone) { await t.tap(C + '#cSendOptions'); await menuItem(t, 'Discard draft') } else await t.tap(C + '#cCancel')
  if (await t.has('#askBox')) await t.tap('[data-ask="yes"]')
  await t.gone('#composer')
}

export const scenes = [
  { name: 'list', async run(t) {
    await t.open()
    if (!t.phone) {
      await t.hover(row(1)); await t.hover(row(2))
      await t.tap(`${row(2)} [data-ract="star"]`)
      await t.hover(row(3)); await t.tap(`${row(3)} [data-ract="done"]`)
      await t.wait('#undoCtl'); await t.tap('#undoCtl')
      await t.hover(row(1)); await t.tap(`${row(1)} [data-ract="snooze"]`)
      await t.wait('#when'); await t.key('ArrowDown'); await t.key('ArrowUp'); await t.key('1'); await t.gone('#when')
      await t.tap('#toast [data-undo]')
      await t.tap(row(4) + ' .row-open', '', { modifiers: 2 }); await t.tap(row(6) + ' .row-open', '', { modifiers: 8 })
      for (const id of ['label', 'snooze', 'read', 'trash', 'done']) {
        if (!await t.has('[data-pick]')) { await t.tap(row(4) + ' .av'); await t.tap(row(5) + ' .av') }
        await t.tap(`[data-pick="${id}"]`)
        for (const box of ['#when', '#labels']) if (await t.has(box)) { await t.key('Escape'); await t.gone(box) }
      }
    } else {
      if (await t.has('#dismissGuide')) await t.tap('#dismissGuide')
      await t.tap('#selectMode'); await t.tap('#cancelPick')
      await t.drag(row(1), 230, 0); await t.wait('#toast [data-undo]'); await t.tap('#toast [data-undo]')
      const p = await t.find(row(1)); await t.drag({ x: 330, y: p.y }, -220, 0); await t.wait('#when'); await t.tap('#when [data-close]')
      await t.drag(row(1), 60, 0); await t.drag(row(2), 90, 0, { end: 'touchCancel' })
      await t.drag(row(3), 120, 80)
      await t.drag(row(2), 0, 0, { hold: 600, steps: 1 }); await t.wait('#pickHeader')
      await t.tap(row(3) + ' .row-open'); await t.tap('#cancelPick')
      await t.drag(row(1), 0, 190); await t.pause(300)
      await t.drag(row(4), 0, -260)
    }
    await t.tap(row(1) + ' .av'); await t.tap(row(2) + ' .av')
    await t.tap('#selectAll'); await t.tap('#cancelPick')
    if (t.phone) {
      for (const [id] of [['done'], ['snooze'], ['read'], ['labels'], ['trash']]) {
        await t.tap(row(1) + ' .av'); await t.tap(row(2) + ' .av')
        await t.tap(`#phoneActions [data-pact="${id}"]`)
        if (await t.has('#when')) await t.tap('#when [data-close]')
        if (await t.has('#labels')) await t.tap('#labels [data-close]')
        if (await t.has('#cancelPick')) await t.tap('#cancelPick')
      }
    }
  } },
  { name: 'reader', async run(t) {
    await t.open()
    await openMail(t, long)
    await t.tap('#thread [data-details]'); await t.tap('#thread [data-details]')
    await t.tap('#thread .msg:not(.collapsed) .msg-toggle'); await t.wait('#thread .msg.collapsed:last-of-type .msg-toggle'); await t.tap('#thread .msg.collapsed:last-of-type .msg-toggle')
    await t.tap('#thread [data-earlier]')
    if (await t.has('#thread [title="Show quoted text"]')) { await t.tap('#thread [title="Show quoted text"]'); await t.tap('#thread [title="Hide quoted text"]') }
    await t.tap('#thread [data-msg-menu]'); await menuItem(t, 'details')
    await t.tap('#thread [data-msg-menu]'); await t.tap('.menu-layer', '', { corner: true })
    if (t.phone) { await t.tap('#nextThread'); await t.tap('#prevThread') }
    await conversationMenu(t); await menuItem(t, 'Previous message')
    await conversationMenu(t); await menuItem(t, 'Next message')
    for (const again of [0, 1]) { await conversationMenu(t); await menuItem(t, again ? 'Close person panel' : 'Person'); if (t.phone) { if (await t.has('#psClose')) await t.tap('#psClose'); break } }
    for (const label of ['Dark mail', 'Light mail']) { await conversationMenu(t); if (await t.has(menu, label)) await menuItem(t, label); else await t.key('Escape') }
    await conversationMenu(t); await menuItem(t, 'Mute'); await t.tap('#toast [data-undo]')
    if (t.phone && await t.has('#backBtn')) await leaveMail(t)
    await openMail(t, 'First you hear the wings')
    await t.tap('#thread [data-img="once"]')
    await leaveMail(t); await openMail(t, 'Final corrections to the illustrated'); await t.tap('.subject-toggle'); await t.tap('.subject-toggle'); await leaveMail(t)
  } },
  // Between phone and desktop size the sidebar is a drawer over the page.
  { name: 'drawer', size: 'drawer', async run(t) {
    await t.open()
    const open = async () => { await t.tap('#sideToggle'); await t.wait('.side-open #sidebar[role="dialog"]') }
    const shut = () => t.gone('.side-open #sidebar')
    await open(); await t.tap('#sideToggle'); await shut()
    await open(); await t.tap('#sideScrim', '', { at: { x: 800, y: 400 } }); await shut()
    await open(); await t.tap('#commandsBtn'); await t.wait(PAL + '#paletteRoot[open]'); await t.key('Escape'); await shut()
    await open(); await t.tap('#agendaBtn'); await shut(); await t.wait('#agenda'); await t.tap('#agClose')
    for (const [button, box] of [['#helpBtn', '#help'], ['#settingsBtn', '#settings']]) { await open(); await t.tap(button); await t.wait(box); await shut(); await t.tap(box + ' [data-close]'); await t.gone(box) }
    await open(); await t.tap('#composeBtn'); await t.wait('#cBody'); await t.tap(C + '#cClose'); await t.gone('#composer')
    for (const name of ['calendar', 'chats', 'mail']) { if (!await t.has('.side-open #sidebar')) await open(); await mode(t, name) }
    for (const name of ['starred', 'drafts', 'inbox']) { if (!await t.has('.side-open #sidebar')) await open(); if (!await t.has(`[data-view="${name}"]`)) await t.tap('#moreViews'); await t.tap(`[data-view="${name}"]`) }
    if (!await t.has('.side-open #sidebar')) await open()
    if (await t.has('#moreViews')) await t.tap('#moreViews')
    await t.tap('#splits button'); if (!await t.has('.side-open #sidebar')) await open()
    await t.hover('#tabs .account-row:has(.account-menu)'); await t.tap('#tabs .account-menu'); await t.key('Escape')
    if (!await t.has('.side-open #sidebar')) await open()
    await t.tap('#tabs [data-f]', 'nell'); if (!await t.has('.side-open #sidebar')) await open()
    await t.tap('#addAccount'); await t.wait('#toast', 'Could not add')
  } },
  // Every message with Retry: the first answer is an error, the press asks again.
  { name: 'retries', async run(t) {
    const no = 'Could not load.', again = async what => { await t.wait('#toast', what); await t.tap('#toast button', 'Retry') }
    await t.open(); await t.next({ fail: { list: [no] } }); await t.open(); await t.tap('#empty button'); await t.wait('#list [data-i]')
    await t.plan({}, { list: [no] })
    if (t.phone) await t.tap('#sideBtn')
    await t.tap('[data-view="starred"]'); await t.tap('#empty button'); await t.wait('#list [data-i]')
    await t.open(); await t.plan({}, { list: [no] }); await t.emit('changed', 'nell@example.com'); await again('load your inbox')
    const [away] = await t.core('list', { account: 'all', view: 'done', q: '' })
    await t.plan({}, { thread: [no] }); await t.emit('open-thread', { account: away.account, id: away.id }); await again('open this conversation'); await t.wait('#thread h1', away.subject); await leaveMail(t)
    await t.plan({}, { chat_list: [no] }); await mode(t, 'chats'); await again('load chats'); await t.wait('#chatList .chat-open')
    await mode(t, 'mail'); await t.plan({}, { chat_status: [no] }); await mode(t, 'chats'); await again('check your chat accounts')
    await t.plan({}, { chat_refresh: [no] }); await t.tap('#chatRefresh'); await again('refresh chats'); await t.wait('#toast', 'up to date')
    const partly = { events: [], off: [], errors: [{ account: 'nell@example.com', error: no }] }
    await t.plan({}, {}, { list_events: [partly] }); await mode(t, 'calendar'); await again('load all events'); await t.wait('#cvBody [data-k]')
    await mode(t, 'mail'); await t.plan({}, {}, { list_events: [partly] }); if (t.phone) await palette(t, 'agenda', 'Agenda'); else await t.tap('#agendaBtn')
    await again('load all events'); await t.wait('#agBody .ag-event'); await t.tap('#agClose')
    if (t.phone) { await t.plan({}, { sync_now: [no] }); await t.drag('#list', 0, 190); await again('check mail'); return }
    await t.plan({}, { chat_status: [no] }); await openSettings(t, 'slack'); await again('load Slack workspaces')
    await t.plan({}, { remote_status: [no] }); await t.open(); await t.plan({}, { remote_status: [no] }); await openSettings(t, 'devices'); await again('load your devices'); await t.tap('#settings [data-close]')
    await t.plan({}, { sync_now: [no] }); await palette(t, 'Sync now'); await again('check mail')
    await t.tap('#addAccount'); await again('add this account')
    await t.plan({}, { remove_account: [no] }); await t.hover('#tabs .account-row:has(.account-menu)'); await t.tap('#tabs .account-menu'); await menuItem(t, 'Remove account'); await t.tap('[data-ask="yes"]'); await again('remove this account'); await t.tap('#askBox', '', { corner: true })
  } },
  { name: 'reader-bar', async run(t) {
    await t.open()
    if (!t.phone) {
      await openMail(t, 'Hold the paper order?')
      for (const id of ['star', 'read', 'done']) { if (!await t.has(`#readerBar [data-action="${id}"]`)) continue; await t.tap(`#readerBar [data-action="${id}"]`); await t.tap('#undoCtl') }
      await openMail(t, 'Hold the paper order?')
      await t.tap('#readerBar [data-action="snooze"]'); await t.tap('#wPick'); await t.tap('#when [data-close]')
      await t.tap('#readerBar [data-action="labels"]'); await t.tap('#labels [data-close]')
      await t.tap('#readerBar [data-action="bell"]'); for (const name of ['Watch', 'Silence', 'Default']) if (await t.has(menu, name)) { await menuItem(t, name); await t.tap('#readerBar [data-action="bell"]') }
      await t.key('Escape')
      await t.tap('#readerBar [data-action="trash"]'); await t.tap('#undoCtl')
      await openMail(t, 'Hold the paper order?')
      await openMail(t, long); await t.tap('#readerBar [data-action="replyAll"]'); await t.wait('#cBody'); await t.tap(C + '#cClose'); await t.gone('#composer'); await openMail(t, 'Hold the paper order?')
      for (const id of ['reply', 'forward']) if (await t.has(`#readerBar [data-action="${id}"]`)) { await t.tap(`#readerBar [data-action="${id}"]`); await t.wait('#cBody'); await t.tap(C + '#cClose'); await t.gone('#composer'); if (!await t.has('#readerBar [data-action="reply"]')) await openMail(t, 'Hold the paper order?') }
    } else {
      await openMail(t, long)
      await t.tap('[data-pact="reply"]'); await menuItem(t, 'Reply all'); await t.wait('#cBody'); await t.tap(C + '#cClose'); await t.gone('#composer')
      await conversationMenu(t); await menuItem(t, 'Forward'); await t.wait('#cBody'); await t.tap(C + '#cClose'); await t.gone('#composer')
      await conversationMenu(t); await menuItem(t, 'tar')
      await conversationMenu(t); await menuItem(t, 'Labels'); await t.tap('#labels [data-close]')
      await conversationMenu(t); await menuItem(t, 'Notifications'); await menuItem(t, 'Silence')
      await conversationMenu(t); await menuItem(t, 'Mark unread')
      if (!await t.has('[data-pact="snooze"]')) await openMail(t, long)
      await t.tap('[data-pact="snooze"]'); await t.drag('#when .sheet-head', 0, 260); await t.gone('#when')
      await t.tap('[data-pact="done"]'); await t.tap('#toast [data-undo]')
      if (await t.has('#backBtn')) await leaveMail(t)
      await openMail(t, first); await t.tap('[data-pact="trash"]')
      await t.tap('#toast [data-undo]')
    }
    if (t.phone && await t.has('#backBtn')) await leaveMail(t)
    await openMail(t, 'First you hear the wings')
    await conversationMenu(t); await menuItem(t, 'Load images')
    await leaveMail(t)
  } },
  { name: 'reader-keys', size: 'desktop', async run(t) {
    await t.open()
    for (const k of ['j', 'k', 'ArrowDown', 'ArrowUp', 'J', 'K', 'Escape', 'Enter', 'o', 'n', 'N', ']', '[', ' ']) await t.key(k, { quiet: true })
    for (const k of ['r', 'R', 'a', 'A', 'f', 'F', 'c']) { await openMail(t, long); await t.key(k); await t.wait('#cBody'); await t.key('Escape'); await t.gone('#composer') }
    await t.key('C'); await t.wait('#event'); await t.key('Escape')
    for (const k of ['e', '#', 'm']) { await openMail(t, long); await t.key(k); await t.wait('#undoCtl'); await t.key('z') }
    await t.key('s'); await t.key('Z')
    for (const k of ['u', 'U', 'E']) { await openMail(t, long); await t.key(k) }
    for (const k of ['h', 'H']) { await openMail(t, long); await t.key(k); await t.wait('#when'); await t.keys('ArrowDown', 'f', 'Escape') }
    for (const k of ['l', 'L']) { await openMail(t, long); await t.key(k); await t.wait('#labels'); await t.key('Escape') }
    await t.key('w'); await t.key('p'); await t.wait('#person'); await t.key('Escape'); await t.key('S'); await t.wait('#sorter'); await t.key('S')
    await t.key('y'); await t.wait('#agenda'); await t.key('Escape')
    await t.key('D'); await t.key('D')
    await openMail(t, 'First you hear the wings'); await t.key('i')
    await openMail(t, photos); await t.key('v'); await t.wait('#preview'); await t.key('d'); await t.key('D'); await t.key('Escape')
    await t.key('x'); await t.key('ArrowDown'); await t.key('x'); await t.key('Escape')
    await t.key('Ctrl+a'); await t.key('Escape')
    await t.key('/'); await t.key('Escape'); await t.key('?'); await t.key('Escape')
    await openMail(t, long); await t.key('q'); await t.wait('#qrBody'); await t.type('', 'Ten works.'); await t.key('Escape')
    await t.key('Ctrl+/'); await t.wait('#help'); await t.key('Escape')
    await t.key('Ctrl+,'); await t.wait('#settings'); await t.key('Escape')
    await t.key('Ctrl+Shift+P'); await t.wait(PAL + '#paletteRoot'); await t.key('Ctrl+Shift+P')
    await t.key('Ctrl+\\'); await t.key('Ctrl+\\')
    await openSettings(t); await t.key('j', { quiet: true }); await t.key('Escape'); await t.tap('#sideToggle'); await t.keys('Enter', ' ')
    await t.type('#search', 'paper'); await t.key('Enter'); await t.tap('#search'); await t.press('key', 'clear the field', async () => { for (let i = 0; i < 5; i++) await t.sendKey('Backspace') }); await t.key('Escape')
    await openMail(t, first); await t.key('b'); await t.key('b'); await t.wait('#toast', 'Blocked'); await t.key('z')
    await openMail(t, first); await t.key('Ctrl+b'); await t.key('Ctrl+b'); await t.wait('#toast', 'Blocked'); await t.key('z')
    await openMail(t, 'First you hear the wings'); await t.key('Ctrl+u'); await t.wait('#askBox'); await t.key('ArrowLeft'); await t.key('ArrowRight'); await t.key('Home'); await t.key('End'); await t.key('Tab'); await t.key('PageDown', { quiet: true }); await t.key('PageUp', { quiet: true }); await t.key('ArrowDown', { quiet: true }); await t.key('ArrowUp', { quiet: true }); await t.key('Escape')
    await t.key('Tab'); await t.key('Shift+Tab')
  } },
  { name: 'go-keys', size: 'desktop', async run(t) {
    await t.open()
    for (const k of ['s', 't', 'd', 'e', 'a', 'h', 'l', 'w', 'i', 'm', 'c', 'y']) { await t.key('g'); await t.key(k, { quiet: k === 'm' }); await t.wait('body') }
    await t.key('g'); await t.key('m'); await t.keys('Ctrl+2', 'Ctrl+3', 'Ctrl+1'); await t.key('g'); await t.key('q')
    for (let i = 0; i < 4; i++) await t.key(String(i))
  } },
  { name: 'views', async run(t) {
    await t.open()
    for (const name of ['starred', 'snoozed', 'scheduled', 'waiting', 'drafts', 'sent', 'done', 'all', 'inbox']) await view(t, name)
    if (!t.phone) { await t.tap('#moreViews'); await t.tap('#sideToggle'); await t.tap('#sideToggle'); await t.tap('#tabs button', 'nell@'); await t.tap('#tabs button', 'All') }
    else {
      await t.tap('#titleMenu'); await menuItem(t, 'nell@'); await t.tap('#titleMenu'); await menuItem(t, 'All inboxes')
      await t.tap('#sideBtn'); await t.tap('#sideClose'); await t.tap('#sideBtn'); await t.tap('#sideScrim', '', { at: { x: 380, y: 400 } })
      await t.tap('#sideBtn'); await t.drag('#sidebar', -200, 0)
      await t.tap('#sideBtn'); await t.tap('#phoneSorter'); await t.wait('#sorter'); await t.tap('#srClose')
    }
    if (t.phone) await t.tap('#sideBtn')
    if (await t.has('#splits [data-split]')) await t.tap('#splits [data-split]')
    else if (t.phone) await t.tap('#sideClose')
    if (t.phone && await t.has('#sideClose')) await t.tap('#sideClose')
    if (!t.phone) {
      const more = async () => { await t.hover('#tabs .account-row:has(.account-menu)'); await t.tap('#tabs .account-menu') }
      await more(); await menuItem(t, 'Hide from'); await more(); await menuItem(t, 'Show in')
      await t.tap('#tabs button', 'nell@', { button: 'right' }); await t.key('Escape')
      await more(); await menuItem(t, 'Remove account'); await t.tap('[data-ask="no"]')
      await t.tap('#helpBtn'); await t.type('#helpInput', 'reply'); await t.tap('#help [data-close]')
      await t.tap('#commandsBtn'); await t.tap(PAL + '#paletteRoot button', 'Close')
    }
    await view(t, 'inbox')
  } },
  { name: 'search', async run(t) {
    await t.open()
    if (t.phone) await t.tap('#searchBtn')
    await t.type('#search', 'from:tavi in:inbox'); await t.wait('#qChips [data-qrm]')
    await t.tap('#qChips [data-qrm]'); await t.wait('#list [data-i]')
    if (t.phone) { await t.tap('#searchScope'); await menuItem(t, 'nell@'); await t.tap('#searchGmail') } else { await t.tap('#search'); await t.key('ArrowDown'); await t.tap('#search'); await t.key('Enter') }
    await t.wait('#searchHint', 'Gmail')
    await t.tap('#clearSearch')
    await t.type('#search', 'featherweight telescope'); await t.wait('#empty'); await t.tap('#empty button', 'Search all'); await t.wait('#empty', 'No results')
    await t.tap('#clearSearch'); await t.tap('#search')
    await t.wait('#recent [data-rq]'); await t.tap('#recent [data-rq]')
    if (t.phone) await t.tap('#cancelSearch'); else { await t.tap('#search'); await t.key('Escape'); await t.key('Escape') }
    if (t.phone) { await t.tap('#searchBtn'); await t.key('Escape') }
  } },
  { name: 'compose', async run(t) {
    await t.open()
    await newMail(t, '', '')
    await t.type(C + '#cTo', 'tav'); await t.wait(C + '#suggest li')
    await t.key('ArrowDown'); await t.key('ArrowUp'); await t.tap(C + '#suggest li')
    await t.type('', 'mar'); await t.wait(C + '#suggest li'); await t.key('Enter')
    await t.type('', 'teo'); await t.wait(C + '#suggest li'); await t.key('Escape'); await t.key('Tab')
    if (!t.phone) { await t.tap(C + '#cTo'); await t.key('End'); await t.type('', ', nia'); await t.wait(C + '#suggest li'); await t.key('Tab'); await t.type('', 'jo'); await t.wait(C + '#suggest li'); await t.key('Shift+Tab') }
    if (await t.has(C + '#cCopies')) await t.tap(C + '#cCopies')
    await t.type(C + '#cCc', 'copy@example.org'); if (await t.has(C + '#cCopies')) await t.tap(C + '#cCopies')
    await t.type(C + '#cBcc', 'blind@example.org'); await t.type(C + '#cSubject', 'Paper order')
    await t.tap('#cBody'); await t.type('', 'Please send two samples')
    if (t.phone) await t.tap(C + '#cFormat')
    const tools = await t.evaluate(() => [...document.querySelector('#composer').shadowRoot.querySelectorAll('#cTools [data-cmd]')].map(b => b.dataset.cmd))
    for (const cmd of tools) await t.tap(`${C}#cTools [data-cmd="${cmd}"]`, '', { quiet: true })
    const link = async () => { if (t.phone) { await t.tap(C + '#cSendOptions'); await menuItem(t, 'Insert link') } else await t.tap(C + '[data-cmd="link"]') }
    await link(); await t.tap(C + '[aria-label="Cancel link"]')
    await link(); await t.type(C + '#cLinkInput', 'https://example.org/paper'); await t.tap(C + '[aria-label="Insert link"]:not([data-cmd])')
    await link(); await t.type(C + '#cLinkInput', 'https://example.org/ink'); await t.key('Enter')
    await t.key(' '); await t.key('.'); await t.dropFile('#cBody'); await t.wait(C + '.compose-files .chip'); await t.dragOut('#cBody')
    await t.tap(C + '[data-cmd="attach"]', '', { quiet: true })
    await t.pickFile('#cFile', [import.meta.filename, import.meta.dirname + '/cdp.mjs'])
    if (t.phone) await t.tap(C + '#cFilesToggle')
    await t.tap(C + '[data-rmatt]')
    await t.tap(C + '#cSendOptions'); await menuItem(t, 'Remind me'); await menuItem(t, 'In 2 days'); await t.tap(C + '[aria-label="Remove reminder"]')
    await t.tap(C + '.compose-page', '', { at: await t.evaluate(() => { const r = document.querySelector('#composer').shadowRoot.querySelector('.compose-page').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.bottom - 6 } }), quiet: true })
    if (!t.phone) {
      await t.tap('#cBody'); await t.key('Ctrl+k'); await t.key('Escape'); await t.tap(C + '#cTo'); await t.key('Tab'); await t.key('Shift+Tab')
    }
    await t.tap(C + '#cClose'); await t.gone('#composer')
    if (t.phone) { await t.tap('#discardSavedDraft'); await t.tap('[data-ask="yes"]'); await t.wait('#toast [data-undo]') }
    // Never saved: Undo opens the text again. (A saved draft goes back to Drafts.)
    await t.plan({}, { save_draft: Array(4).fill('Error 500') }); await newMail(t); await discard(t); await t.tap('#toast [data-undo]'); await t.wait('#cBody'); await discard(t)
  } },
  { name: 'send', async run(t) {
    await t.open()
    await newMail(t); await t.tap(C + '#cSend'); await t.tap('#undoBtn'); await t.wait('#cBody', 'The paper is here.')
    if (t.phone) await t.tap(C + '#cSend'); else await t.key('Ctrl+Enter')
    await t.gone('#composer'); await t.wait('#toast', 'Sent', 9000)
    await newMail(t); await t.tap(C + '#cSendOptions'); await menuItem(t, 'Send later'); await t.type('#wInput', 'tomorrow 9am'); await t.tap('#wApply'); await t.gone('#composer')
    await view(t, 'scheduled'); await openRow(t, 'Doors open at ten')
    await t.tap('#schEdit'); await t.wait('#cBody'); await t.tap(C + '#cClose'); await t.gone('#composer')
    await view(t, 'scheduled'); await openRow(t, 'Time to plant'); await t.tap('#schChange'); await t.tap('#wList li button, #wList li'); await t.gone('#when')
    if (t.phone && await t.has('#backBtn')) await t.tap('#backBtn')
    await openRow(t, 'Birthday pancakes'); await t.tap('#schCancel'); if (await t.has('#askBox')) await t.tap('[data-ask="yes"]')
    await t.wait('#toast'); if (await t.has('#toast [data-undo]')) await t.tap('#toast [data-undo]')
    if (!t.phone) { await newMail(t); await t.key('Ctrl+Shift+Enter'); await t.wait('#when'); await t.tap('#wPick'); await t.key('Escape'); if (await t.has('#when')) await t.key('Escape'); await discard(t) }
  } },
  { name: 'drafts', async run(t) {
    await t.open()
    await view(t, 'drafts'); await openRow(t, 'Cabin weekend')
    await t.tap('#thread [data-draft-edit]'); await t.wait('#cBody'); await t.tap(C + '#cClose'); await t.gone('#composer')
    if (!await t.has('#thread [data-draft-del]')) await openRow(t, 'Cabin weekend')
    await t.tap('#thread [data-draft-del]'); await t.wait('#toast [data-undo]'); await t.tap('#toast [data-undo]')
    if (t.phone && await t.has('#backBtn')) await t.tap('#backBtn')
    await view(t, 'snoozed'); await openRow(t, 'Workshop handouts')
    if (t.phone) await t.tap('[data-pact="undone"], [data-pact="done"]'); else await t.tap('#readerBar [data-action="undone"], #readerBar [data-action="done"]')
    await t.tap('#toast [data-undo]')
  } },
  { name: 'quick-reply', async run(t) {
    await t.open(); await openMail(t, long)
    await t.type('#qrBody', 'Ten is fine.'); await t.choose('#qrMode', 'Reply'); await t.tap('#qrFull'); await t.wait('#cBody', 'Ten is fine.'); await t.tap(C + '#cClose'); await t.gone('#composer')
    await leaveMail(t); await openMail(t, first)
    await t.type('#qrBody', 'Blue it is.'); await t.tap('#qrSend'); await t.wait('#undoBtn'); await t.tap('#undoBtn'); await t.wait('#cBody'); await discard(t)
    if (t.phone && await t.has('#backBtn')) { await leaveMail(t) } await openMail(t, 'Hold the paper order?')
    await t.chooseFile('#qrAttach', [import.meta.filename]); await t.wait(C + '.compose-files'); await t.tap(C + '#cClose'); await t.gone('#composer')
    if (!t.phone) { await openMail(t, 'Porch tomatoes'); await t.type('#qrBody', 'Thank'); await t.key('Escape'); await t.type('#qrBody', ' you!'); await t.key('Ctrl+Enter'); await t.wait('#undoBtn') }
  } },
  { name: 'attachments', async run(t) {
    await t.open(); await openMail(t, photos)
    await t.tap('#thread [data-thumb="0:0"]'); await t.wait('#pvBody img'); await t.tap('#pvSave'); await t.tap('#pvOpen'); await t.tap('#pvClose'); await t.gone('#preview')
    await t.tap('#thread [data-save-all]')
    await leaveMail(t); await openMail(t, 'Receipt for order 7148')
    await t.plan({}, { attachment_data: Array(9).fill('Could not load.') }); await t.tap('#thread [data-att]'); await t.tap('#pvFallback'); await t.plan(); await t.tap('#pvClose')
    if (await t.has('#toast [aria-label="Close"]')) await t.tap('#toast [aria-label="Close"]')
    await t.tap('#thread [data-att]'); await t.wait('#pvBody .pv-pages canvas')
    if (!t.phone) for (const k of ['End', 'Home', 'PageDown', 'ArrowDown', 'Tab', 'Tab', 'Tab', 'Tab', 'Tab', 'Shift+Tab', 'Shift+Tab', 'Shift+Tab', 'Shift+Tab', 'Shift+Tab']) await t.key(k, { quiet: true })
    if (await t.has('#pvDark')) await t.tap('#pvDark')
    await t.tap('#pvClose')
    await leaveMail(t); await openMail(t, 'Seed inventory for Saturday')
    if (await t.has('#thread [data-save]')) await t.tap('#thread [data-save]'); else await t.tap('#thread [data-att]')
    if (await t.has('#pvClose')) await t.tap('#pvClose')
  } },
  { name: 'invite', async run(t) {
    await t.open(); await openMail(t, 'Invitation: River walk planning')
    for (const label of ['Maybe', 'No', 'Yes']) { await t.tap('#thread [data-rsvp]', label); await t.wait('#thread [data-rsvp][aria-pressed="true"]', label) }
  } },
  { name: 'links', async run(t) {
    await t.open()
    const link = '#thread iframe[data-from] >>> a[href]'
    await openMail(t, 'Contours for the west ridge'); await t.pause(300)
    await t.tap(link, 'ridge drawing'); await t.wait('#linkAsk')
    if (!t.phone) await t.keys('ArrowRight', 'ArrowLeft')
    await t.tap('[data-la="no"]'); await t.tap(link, 'ridge drawing'); await t.tap('#linkAsk', '', { corner: true }); await t.gone('#linkAsk')
    if (!t.phone) { await t.tap(link, 'ridge drawing'); await t.key('Escape'); await t.gone('#linkAsk') }
    await t.tap(link, 'ridge drawing'); await t.tap('[data-la="yes"]'); await t.gone('#linkAsk')
    if (!t.phone) {
      await t.tap(link, 'ridge drawing', { button: 'middle' }); if (await t.has('#linkAsk')) await t.key('Escape')
      const p = await t.find(link, 'ridge drawing')
      await t.press('mouse', 'turn the wheel over the mail', () => t.call('Input.dispatchMouseEvent', { type: 'mouseWheel', x: p.x, y: p.y, deltaX: 0, deltaY: 30 }), { quiet: true })
      await t.key('Ctrl+c', { quiet: true })
      const b = await t.find('#thread h1'); await t.drag({ x: b.left + 2, y: b.y }, 160, 0, { quiet: true }); await t.key('Ctrl+c', { quiet: true })
      await t.tap(link, 'ridge drawing', { quiet: true }).catch(() => {}); if (await t.has('#linkAsk')) await t.key('Escape')
      const text = await t.find('#thread iframe[data-from] >>> p'); await t.tap('', '', { at: { x: text.left + 3, y: text.y }, name: 'press the text of the mail', quiet: true }); await t.key('Ctrl+a', { quiet: true }); await t.key('Ctrl+c', { quiet: true }); await t.key('Ctrl+u', { quiet: true })
    }
    await leaveMail(t); await openMail(t, 'First you hear the wings')
    await conversationMenu(t); await menuItem(t, 'Unsubscribe'); await t.tap('#askBox', '', { corner: true })
    await conversationMenu(t); await menuItem(t, 'Unsubscribe'); await t.tap('[data-ask="yes"]')
    if (t.phone) await openMail(t, first)
    await conversationMenu(t); await menuItem(t, 'Block'); await t.tap('[data-ask="yes"]'); await t.wait('#toast'); if (await t.has('#toast [data-undo]')) await t.tap('#toast [data-undo]')
  } },
  { name: 'zoom', size: 'desktop', async run(t) {
    const steps = async place => {
      await t.evaluate(() => { window.__seen.calls = [] })
      for (const key of ['=', '-', '_', '0']) await t.key('Ctrl+' + key, { quiet: true })
      await t.press('key', 'key Ctrl and +', () => t.sendKey(['Ctrl', '+']), { quiet: true })
      const got = await t.evaluate(() => window.__seen.calls.filter(c => c.cmd === 'zoom').map(c => c.args.step))
      if (String(got) !== '1,-1,-1,0,1') throw Error(`Zoom keys in ${place}: ${got}`)
    }
    await t.open(); await steps('the list')
    await openMail(t, 'Contours for the west ridge'); await t.pause(300)
    // A press on the text gives the focus back to the page. It stays in the mail on a link.
    if (!await t.evaluate(() => { const f = document.querySelector('#thread iframe'); f.contentDocument.querySelector('a[href]').focus(); return document.activeElement === f })) throw Error('The mail body does not have the focus')
    await steps('the mail body')
    await t.tap('#search', '', { quiet: true }); await steps('the search field'); await t.key('Escape')
    await t.key('Ctrl+,'); await t.wait('#settings'); await steps('Settings'); await t.key('Escape')
    await t.key('c'); await t.wait(C + '#cSubject'); await t.type(C + '#cSubject', 'Paper'); await steps('the subject')
    await t.tap('#cBody'); await steps('the text of a draft')

    // A larger size crosses the limit of the one-column layout. The mail and the caret stay.
    const width = async w => { await t.call('Emulation.setDeviceMetricsOverride', { width: w, height: 800, mobile: false, deviceScaleFactor: 1 }); await t.pause(400) }
    const at = () => t.evaluate(() => ({ mail: document.querySelector('#thread h1')?.textContent || '', rows: document.querySelectorAll('#list .row').length, quick: document.querySelector('#qrBody')?.value, search: document.querySelector('#search').value }))
    const same = async (what, ok) => { const now = await at(); if (!ok(now)) throw Error(`${what} after the switch to one column: ${JSON.stringify(now)}`) }
    await t.open(); await t.key('j', { quiet: true }); await t.wait('#thread h1'); const { mail } = await at()
    await width(720); await same('the open mail', now => now.mail === mail)
    await width(1200); await t.open(); await t.key('j', { quiet: true }); await t.tap('#qrBody', '', { quiet: true }); await t.type('', 'pap'); await width(720); await t.type('', 'er'); await same('a quick reply', now => now.mail === mail && now.quick === 'paper')
    await width(1200); await t.open(); await t.tap('#search', '', { quiet: true }); await t.type('', 'pap'); await t.pause(400); const { rows } = await at()
    await width(720); await t.type('', 'e'); await same('a search', now => now.search === 'pape' && rows > 0)
    await t.key('Escape', { quiet: true }); await width(1200); await t.key('c', { quiet: true }); await t.wait(C + '#cSubject'); await t.type(C + '#cSubject', 'Pap'); await width(720); await t.type('', 'er')
    if (await t.evaluate(() => document.querySelector('#composer').shadowRoot.querySelector('#cSubject').value) !== 'Paper') throw Error('The subject lost the caret')
    await width(1440)
  } },
  // The keys from outside the code (mac-keys.mjs). All of them, then one report.
  { name: 'mac-keys', size: 'desktop', async run(t) {
    const bad = []
    for (const [from, combo, means, place, works, { before } = {}] of macKeys) {
      await t.open()
      await t.evaluate(() => {
        window.__commands = []; const run = document.execCommand.bind(document)
        document.execCommand = (cmd, ...a) => { window.__commands.push(cmd); return run(cmd, ...a) }
        document.addEventListener('click', e => { if (e.composedPath()[0].id === 'cFile') { window.__picker = true; e.preventDefault() } }, true)
      })
      if (place === 'mail') await openMail(t, first)
      await t.call('Emulation.setDeviceMetricsOverride', { width: 1440, height: place === 'long' ? 360 : 900, mobile: false, deviceScaleFactor: 1 })
      if (place === 'long') { await openMail(t, long); await t.pause(300); await t.evaluate(() => document.querySelector('#thread').scrollTo({ top: 0, behavior: 'instant' })) }
      if (place === 'draft') { await newMail(t, before === 'address' ? undefined : ''); await t.tap('#cBody', '', { quiet: true }) }
      else if (before) { await t.key(before, { quiet: true }); await t.pause(150) }
      await t.evaluate(() => { window.__seen.calls = [] })
      await t.press('key', `${from} ${combo}`, () => t.sendKey(combo), { quiet: true })
      if (!await until(() => t.evaluate(works => !!(0, eval)(works), works).catch(() => false), 'x', 3000).then(() => true, () => false)) bad.push(`${from} ${combo} ${means}`)
    }
    // In the app the Edit menu takes ⌘A and ⌘Z and asks the page. A browser has no such menu.
    await t.open(); await t.key('j', { quiet: true })
    await t.evaluate(() => window.editMenu('selectAll')); await t.wait('body.picking')
    await t.key('Backspace', { quiet: true }); await t.wait('#askBox', 'Move '); await t.tap('[data-ask="no"]')
    if (await t.evaluate(() => window.__seen.calls.some(c => c.cmd === 'modify' && c.args.trash))) bad.push('Trash after ⌘A must ask')
    await t.open(); await openMail(t, long); await t.key('p', { quiet: true }); await t.wait('#person button'); await t.evaluate(() => document.querySelector('#person button').focus()); await t.key('Backspace', { quiet: true }); await t.pause(200)
    if (await t.evaluate(() => window.__seen.calls.some(c => c.cmd === 'modify' && c.args.trash))) bad.push('⌫ in a panel must do nothing')
    await t.open(); await newMail(t, ''); await t.type(C + '#cSubject', 'Kiln')
    await t.evaluate(() => window.editMenu('selectAll')); await t.type('', 'Ferry')
    if (await t.evaluate(() => document.querySelector('#composer').shadowRoot.querySelector('#cSubject').value) !== 'Ferry') bad.push('Select All in the subject')
    if (bad.length) throw Error(`Keys that a Mac user expects do nothing: ${bad.join('; ')}`)
  } },
  { name: 'images', async run(t) {
    await t.open(); await openMail(t, 'First you hear the wings')
    const always = '#thread [data-img="always"]'
    if (!t.phone) await t.tap(always)
    else { await t.tap('#thread [data-msg-menu]'); await menuItem(t, 'Always show images') }
    await leaveMail(t); await openSettings(t, 'reading'); await t.tap('#imgAllow [data-unallow]'); await t.wait('#settings :focus'); await t.tap('#settings [data-close]')
  } },
  { name: 'pickers', async run(t) {
    await t.open(); await openMail(t, first)
    const snooze = () => t.phone ? t.tap('[data-pact="snooze"]') : t.key('h')
    await snooze(); await t.type('#wInput', 'fri 9am'); await t.tap('#wPick')
    await t.evaluate(() => document.querySelector('#wDate').focus())
    await t.press('key', 'type a date', async () => { await t.sendKey('Escape'); for (const k of '12312030') await t.sendKey(k); await t.sendKey('ArrowRight'); for (const k of '0900a') await t.sendKey(k) })
    await t.tap('#when', '', { corner: true }); await t.gone('#when')
    await snooze(); await t.tap('#wList li'); await t.gone('#when'); await t.tap('#toast [data-undo]')
    if (t.phone && !await t.has('#phoneMore')) await openMail(t, first)
    const labels = async () => { if (t.phone) { await conversationMenu(t); await menuItem(t, 'Labels') } else await t.key('l') }
    if (!t.phone) await openMail(t, first)
    await labels(); await t.type('#lInput', 'Fam'); if (!t.phone) await t.keys('ArrowDown', 'ArrowUp'); await t.key('Enter'); await t.gone('#labels')
    await labels(); await t.tap('#lList li', 'Family'); await t.gone('#labels')
    await labels(); await t.type('#lInput', 'Brand new'); await t.tap('#lList li', 'Brand new'); await t.gone('#labels')
  } },
  { name: 'person', async run(t) {
    await t.open(); await openMail(t, first)
    const panel = async () => { if (t.phone) { await conversationMenu(t); await menuItem(t, 'Person') } else await t.key('p'); await t.wait('#psVip') }
    await panel(); await t.tap('#psVip'); await t.wait('#psVip[aria-pressed="false"]'); await t.tap('#psVip'); await t.tap('#psCopy'); await t.tap('#psVault')
    await t.tap('#psBody .ps-list button')
    if (!await t.has('#psWrite')) { await panel() } await t.tap('#psWrite'); await t.wait('#cBody'); if (!t.phone && await t.has(C + '#cFormat')) for (const twice of [1, 2]) await t.tap(C + '#cFormat', '', { name: `press ${twice}` })
    await t.tap(C + '#cClose'); await t.gone('#composer')
    if (!await t.has('#psClose')) await panel()
    await t.tap('#psClose'); await t.gone('#person')
    await t.plan({}, { person: ['Could not load.'] }); if (t.phone) { await conversationMenu(t); await menuItem(t, 'Person') } else await t.key('p'); await t.tap('#psBody button', 'Try again'); await t.wait('#psVip'); await t.tap('#psClose'); await t.gone('#person')
    if (t.phone) { await panel(); await t.tap('#psScrim', '', { at: { x: 195, y: 30 } }); await t.gone('#person'); await panel(); await t.drag('#person .panel-title, #psName', 0, 320); await t.gone('#person') }
  } },
  { name: 'blocked-person', async run(t) {
    await t.open(); await openMail(t, first)
    await conversationMenu(t); await menuItem(t, 'Block'); await t.tap('[data-ask="yes"]'); await t.wait('#toast')
    await openSettings(t, 'mail'); await t.tap('#setBlocked [data-unlist]'); await t.wait('#settings :focus'); await t.tap('#settings [data-close]')
    if (t.phone && await t.has('#backBtn')) await t.tap('#backBtn')
    if (t.phone) await t.tap('#searchBtn')
    await t.type('#search', 'in:trash'); await t.key('Enter'); await t.wait('#list:not([aria-busy]) [data-i]')
    await openRow(t, first)
    if (t.phone) { await conversationMenu(t); await menuItem(t, 'Person') } else await t.key('p')
    if (await t.has('#psUnblock')) await t.tap('#psUnblock')
  } },
  { name: 'agenda', async run(t) {
    await t.open()
    const show = async () => { if (t.phone) await palette(t, 'agenda', 'Agenda'); else await t.tap('#agendaBtn'); await t.wait('#agenda .ag-event, #agBody') }
    await show(); await t.tap('#agDays'); await menuItem(t, '3 days').catch(() => t.key('Escape'))
    if (await t.has('#agBody [data-meet]')) await t.tap('#agBody [data-meet]')
    await t.tap('#agBody .ag-event')
    if (!await t.has('#agNew')) await show()
    await t.tap('#agNew'); await t.wait('#event'); await t.pause(700); await t.tap('#evCancel'); await t.gone('#event')
    if (!await t.has('#agClose')) await show()
    if (!t.phone) await t.key('Escape'); else await t.tap('#agClose')
    if (await t.has('#agClose')) await t.tap('#agClose')
    if (!t.phone) { await show(); await t.tap('#agClose') }
    if (t.phone) { await show(); await t.tap('#agScrim', '', { at: { x: 195, y: 20 } }); await show(); await t.drag('#agenda .panel-title', 0, 320); await t.gone('#agenda') }
  } },
  { name: 'calendar', async run(t) {
    await t.open(); await mode(t, 'calendar'); await t.wait('#cvBody [data-k]')
    for (const v of ['day', '3day', 'month', 'week']) if (await t.has(`#cvViews [data-v="${v}"]`)) await t.tap(`#cvViews [data-v="${v}"]`)
    if (!t.phone) { await t.tap('#cvNext'); await t.tap('#cvPrev'); await t.tap('#cvPrev') }
    await t.tap('#cvToday')
    await t.tap('#cvFilter'); await menuItem(t, 'nell@'); await menuItem(t, 'hello@'); await menuItem(t, 'team@')
    if (!t.phone) await t.keys('Home', 'End', 'ArrowDown', 'ArrowUp', 'h', ' ', 'Enter', 'Tab')
    if (await t.has('.menu-layer [data-menu-close]')) await t.tap('.menu-layer [data-menu-close]'); else if (await t.has('.menu-layer')) await t.tap('.menu-layer', '', { corner: true })
    for (let i = 0; i < 3 && !await t.has('[data-show-all]'); i++) { await t.tap('#cvFilter'); const off = await t.evaluate(() => [...document.querySelectorAll('.menu-layer [data-menu]')].map((b, i) => [i, b.getAttribute('aria-checked') ?? b.getAttribute('aria-selected')]).filter(x => x[1] === 'true').map(x => x[0])); for (const n of off) await t.tap(`.menu-layer [data-menu="${n}"]`); await t.key('Escape') }
    await t.tap('[data-show-all]')
    await t.tap('#cvViews [data-v="day"]'); await t.tap(proof); await t.wait('#cvPop [data-edit]')
    await t.tap('#cvPop [data-open]'); await t.tap('#cvPop [data-del]'); await t.tap('#cvPop [data-keep]')
    if (t.phone) { await t.emit('notice', { message: 'Made-up notice.' }); await t.tap('#toast', 'Made-up notice'); await t.gone('#cvPop'); await t.tap(proof)
      await t.tap('#cvScrim', '', { at: { x: 195, y: 20 } }); await t.tap(proof); await t.drag('#cvPop .cv-pt', 0, 320); await t.gone('#cvPop') }
    else { await t.tap('#cvRange', '', { quiet: true }); await t.gone('#cvPop'); await t.tap(proof); await t.key('Escape') }
    await t.tap(proof); await t.tap('#cvPop [data-close]')
    await t.tap(proof); await t.tap('#cvPop [data-del]'); await t.tap('#cvPop [data-delc="notify"]'); await t.gone('#cvPop')
    await t.tap('#cvBody [data-k]', 'Bike tune-up'); await t.tap('#cvPop [data-del]'); await t.tap('#cvPop [data-delc="quiet"]'); await t.gone('#cvPop')
    if (t.phone) await t.drag({ x: 300, y: 500 }, -200, 0); else await t.tap('#cvNext')
    await t.tap('#cvBody [data-k]', 'River walk'); for (const a of ['maybe', 'no', 'yes']) { await t.tap(`#cvPop [data-ans="${a}"]`); await t.wait(`#cvPop [data-ans="${a}"][aria-pressed="true"]`) }
    await t.tap('#cvPop [data-close]')
  } },
  { name: 'calendar-month', async run(t) {
    await t.open(); await mode(t, 'calendar'); await t.tap('#cvViews [data-v="month"]'); await t.wait('.cv-month')
    if (t.phone) {
      await t.tap('.cv-mgrid [data-day]:nth-child(10)'); await t.tap('.cv-mgrid [data-day]:last-child'); await t.tap('#cvPicker'); await t.tap('#cvPop [data-next]'); await t.tap('#cvPop [data-prev]'); await t.tap('#cvPop .cv-mgrid [data-day]:nth-child(12)')
      if (await t.has('#cvPop [data-close]')) await t.tap('#cvPop [data-close]')
      await t.drag({ x: 300, y: 300 }, -200, 0); await t.drag({ x: 100, y: 300 }, 200, 0)
      if (await t.has('.cv-picked [data-new], .cv-picked button')) await t.tap('.cv-picked button')
      if (await t.has('#evCancel')) await t.tap('#evCancel'); if (await t.has('#cvPop [data-close]')) await t.tap('#cvPop [data-close]')
      await t.tap('#cvViews [data-v="day"]'); await t.tap('.cv-strip [data-day]:nth-child(3)')
      await t.tap('#cvViews [data-v="3day"]'); await t.wait('.cv-col')
      const p = await t.evaluate(() => { const c = document.querySelectorAll('.cv-col')[1].getBoundingClientRect(), s = document.querySelector('.cv-scroll').getBoundingClientRect(); for (let y = s.top + 60; y < s.bottom - 160; y += 12) { const x = c.x + c.width / 2; if ([0, 30, 60, 100].every(d => document.elementFromPoint(x, y + d)?.classList.contains('cv-col'))) return { x, y } } })
      await t.drag(p, 0, 70, { hold: 560 }); await t.wait('#event'); await t.tap('#evFootCancel'); await t.gone('#event')
      await t.drag(p, 60, 10, { end: 'touchCancel' }); await t.drag(p, 0, -120); await t.tap('', '', { at: p, name: 'touch the empty grid' }); if (await t.has('#evFootCancel')) await t.tap('#evFootCancel')
    } else {
      if (await t.has('.cv-more')) await t.tap('.cv-more'); await t.tap('#cvViews [data-v="month"]')
      const cell = await t.find('.cv-cell:nth-child(9)')
      await t.tap('', '', { at: { x: cell.left + cell.width - 8, y: cell.top + cell.height - 6 }, count: 2, name: 'press twice on a day' }); await t.wait('#event'); await t.key('Escape')
      await t.tap('.cv-cell:nth-child(9) .cv-date'); await t.wait('.cv-n1'); await t.tap('#cvViews [data-v="week"]'); await t.wait('.cv-n7')
      const p = await t.evaluate(() => { const c = document.querySelectorAll('.cv-col')[6].getBoundingClientRect(), s = document.querySelector('.cv-scroll').getBoundingClientRect(); for (let y = s.top + 40; y < s.bottom - 160; y += 12) { const x = c.x + c.width / 2; if ([0, 30, 60, 100].every(d => document.elementFromPoint(x, y + d)?.classList.contains('cv-col'))) return { x, y } } })
      await t.drag(p, 0, 90); await t.wait('#event'); await t.key('Escape'); await t.gone('#event')
      await t.tap('', '', { at: p, name: 'press the empty grid' }); await t.wait('#event'); await t.tap('#event', '', { corner: true }); await t.gone('#event')
      await t.tap('.cv-dh'); await t.wait('.cv-n1')
      await t.tap('#cvViews [data-v="month"]'); await t.tap('.cv-month button.cv-chip'); await t.tap('#cvPop [data-close]')
      await t.tap('#cvViews [data-v="week"]'); await t.tap('#cvToday'); await t.tap('button.cv-chip.cv-bar'); await t.tap('#cvPop [data-close]')
      for (const k of ['j', 'k', 'n', 'p', 'ArrowRight', 'ArrowLeft', 't', '3', 'w', 'm', 'd', 'r']) await t.key(k, { quiet: k === 'r' })
      await t.key('c'); await t.wait('#event'); await t.key('Escape'); await t.key('C'); await t.wait('#event'); await t.type('#evSummary', 'Ink stock'); await t.tap('#evSend'); await t.gone('#event')
      await t.key('t', { quiet: true }); await t.tap(proof); await t.key('e'); await t.wait('#event'); await t.key('Escape')
    }
  } },
  { name: 'event', async run(t) {
    await t.open(); await mode(t, 'calendar'); await t.tap('#cvNew'); await t.wait('#evSummary')
    await t.type('#evSummary', 'Fold the maps'); await t.choose('#evAcct', 'hello'); await t.choose('#evLen', '30')
    await t.evaluate(() => document.querySelector('#evDate').focus()); await t.press('key', 'change the date', async () => { for (const k of ['ArrowRight', 'ArrowRight', 'ArrowUp', 'Tab']) await t.sendKey(k) })
    await t.evaluate(() => document.querySelector('#evTime').focus()); await t.press('key', 'change the time', async () => { await t.sendKey('ArrowUp'); await t.sendKey('Tab') })
    await t.tap('.ev-check', 'All day'); await t.choose('#evDays', '2'); await t.tap('.ev-check', 'All day')
    await t.type('#evGuests', 'guest@example.org'); await t.key('Enter'); await t.type('#evGuests', 'tav'); await t.wait('#suggest li'); await t.key('Escape')
    await t.press('key', 'clear the guest', async () => { for (let i = 0; i < 4; i++) await t.sendKey('Backspace') })
    await t.type('#evGuests', 'guest@example.org, two@example.org'); await t.type('#evLoc', 'Bindery'); await t.type('#evDesc', 'Bring the ruler.')
    await t.tap('#evChips [data-remove]')
    if (await t.has('#evMeetRow')) await t.tap('#evMeetRow')
    if (!t.phone) await t.key('Tab')
    await t.tap(t.phone ? '#evFootCancel' : '#evCancel'); await t.tap('[data-ask="no"]')
    if (t.phone) await t.tap('#evSend'); else await t.key('Ctrl+Enter')
    await t.gone('#event')
    await t.tap('#cvViews [data-v="day"]'); await t.tap('#cvToday')
    for (const choice of ['quiet', 'notify']) {
      await t.tap(proof); await t.tap('#cvPop [data-edit]'); await t.wait('#evSummary'); await t.type('#evLoc', '!')
      await t.type('#evGuests', `${choice}@example.org`); await t.key('Enter')
      if (t.phone) await t.tap('#evSend')
      await t.tap(`[data-choice="${choice}"]`); await t.gone('#event')
    }
    await t.tap(proof); await t.tap('#cvPop [data-edit]'); await t.type('#evGuests', 'x@example.org'); await t.key('Enter'); if (t.phone) await t.tap('#evSend')
    await t.tap('[data-choice-cancel]'); if (await t.has('#askBox')) await t.tap('[data-ask="yes"]')
  } },
  { name: 'chats', async run(t) {
    await t.open(); await mode(t, 'chats'); await t.wait('#chatList [data-chat]')
    await t.tap('#chatRefresh'); await t.tap('#chatFilters'); await menuItem(t, 'Unread'); await t.tap('#chatFilters'); await menuItem(t, 'Mark all read').catch(() => t.key('Escape'))
    await t.tap('#chatFilters'); await t.tap('.menu-layer [data-menu="0"]', 'All')
    if (await t.has('[data-clear-chats]')) await t.tap('[data-clear-chats]')
    await t.tap('#chatFilters'); await menuItem(t, 'Studio'); await t.tap('#chatGroups button')
    await t.type('#chatSearch', 'zebra'); if (await t.has('[data-clear-chats]')) await t.tap('[data-clear-chats]')
    await t.type('#chatSearch', 'River'); await t.key('Enter'); if (t.phone && await t.has('[data-cback]')) await t.tap('[data-cback]')
    if (await t.has('[data-clear-chats]')) await t.tap('[data-clear-chats]')
    if (!t.phone) { await t.tap('#chatSearch'); await t.key('Escape') } else { await t.type('#chatSearch', '', { clear: true }); await t.press('key', 'clear the search', () => t.sendKey('Backspace')) }
    if (!t.phone) {
      const last = '#chatList [data-chat]:nth-last-child(2)'
      await t.hover(last)
      for (const s of ['[data-flag="starred"]', '[data-act="read"]', '[data-act="group"]', '[data-flag="muted"]']) if (await t.has(`${last} ${s}`)) { await t.tap(`${last} ${s}`); if (await t.has('.menu-layer')) await t.key('Escape') }
    }
    await t.tap('#chatList .chat-open', 'Tavi Sen'); await t.wait('#chatConv [data-cpic] img[src]')
    await t.type('#chatConv textarea', 'Four is fine.'); if (!t.phone) { await t.key('Shift+Enter', { quiet: true }); await t.key('Enter') } else await t.tap('#chatConv button[type="submit"]')
    await t.wait('#chatConv .conv-msgs', 'Four is fine.')
    await t.type('#chatConv textarea', 'And bring tea.'); await t.key('Escape'); await t.tap('#chatConv button[type="submit"]')
    if (!t.phone) for (const s of ['[data-cflag="starred"]', '[data-cflag="muted"]', '[data-cflag="muted"]']) await t.tap('#chatConv ' + s)
    if (!t.phone) await t.tap('#chatConv [data-browser]', '', { quiet: true })
    if (t.phone) for (const label of ['tar', 'ute', 'Mark ', 'Open in browser', 'Group']) { await t.tap('#chatConv [data-cmore]'); await menuItem(t, label) }
    if (t.phone) { await t.key('Escape'); await t.pause(3500) } // The demo's words for a link lie over the next dialog.
    const group = async () => { if (t.phone) { await t.tap('#chatConv [data-cmore]'); await menuItem(t, 'Group') } else await t.tap('#chatConv [data-cgroup]') }
    await group(); await menuItem(t, 'New group'); await t.type('.chat-new input', 'Press'); await t.tap('.chat-new [type="submit"]'); await t.wait('#toast', 'Press')
    await group(); await menuItem(t, 'Press'); await group(); await menuItem(t, 'Remove from group'); await group(); await menuItem(t, 'New group'); await t.tap('.chat-new [data-cn="no"]')
    await group(); if (await t.has(menu, 'Studio')) await menuItem(t, 'Studio'); else await t.key('Escape')
    await group(); await menuItem(t, 'New group'); if (t.phone) await t.drag('.chat-new .sheet-head', 0, 300); else await t.tap('.chat-dialog', '', { corner: true })
    await t.gone('.chat-dialog')
    if (t.phone) await t.tap('[data-cback]')
    await t.tap('#chatList .chat-open', 'River guides'); await t.wait('#chatConv [data-thread]')
    if (!t.phone) await t.hover('#chatConv .bubble[data-thread]')
    await t.tap('#chatConv [data-reply-in]'); await t.tap('[data-clear-thread]')
    if (t.phone) await t.tap('[data-cback]')
  } },
  { name: 'chat-pictures', async run(t) {
    await t.open(); await mode(t, 'chats'); await t.wait('#chatList .chat-open', 'Tavi Sen')
    const two = await t.evaluate(async () => { const { invoke } = window.__TAURI__.core, c = (await invoke('chat_list')).find(c => c.title === 'Tavi Sen'), all = structuredClone(await invoke('chat_messages', { account: c.account, space: c.name })); for (const m of all) if (m.attachments?.length) m.attachments.push(structuredClone(m.attachments[0])); return all })
    await t.plan({}, {}, { chat_messages: [two] })
    await t.tap('#chatList .chat-open', 'Tavi Sen'); await t.wait('#chatConv [data-cpic] img[src]')
    await t.tap('#chatConv [data-cpic]'); await t.wait('#lightbox img[src]'); await t.tap('[data-lb-save]', '', { quiet: true })
    await t.tap('[data-lb-next]'); await t.tap('[data-lb-prev]'); if (!t.phone) await t.keys('ArrowRight', 'ArrowLeft')
    await t.tap('#lightbox [data-lb-close]'); await t.gone('#lightbox')
    if (!t.phone) { await t.tap('#chatConv [data-cpic]'); await t.key('Escape'); await t.gone('#lightbox') }
  } },
  { name: 'chat-new', async run(t) {
    await t.open(); await mode(t, 'chats'); await t.tap('#chatNew'); await t.wait('#chatNewTo')
    await t.choose('.chat-new select', 'team')
    await t.type('#chatNewTo', 'Fenn'); await t.wait('#suggest li'); await t.key('Escape'); await t.wait('.cn-people [data-p]'); await t.tap('.cn-people [data-p]')
    await t.type('.chat-new textarea', 'Is the gate open?'); await t.key('Shift+Enter', { quiet: true })
    if (t.phone) await t.tap('.chat-new [type="submit"]'); else await t.key('Enter')
    await t.wait('#chatConv', 'Is the gate open?')
    if (t.phone) await t.tap('[data-cback]')
    await t.tap('#chatNew'); await t.type('#chatNewTo', 'fenn@example.org'); await t.type('.chat-new textarea', 'And the key?')
    await t.plan({}, { chat_start: ['chat-send-off:nell@example.com'] }); await t.tap('.chat-new [type="submit"]'); await t.tap('#toast button', 'Sign in'); await t.plan()
    await t.key('Escape'); await t.gone('.chat-dialog')
  } },
  { name: 'chat-keys', size: 'desktop', async run(t) {
    await t.open(); await mode(t, 'chats'); await t.wait('#chatList [data-chat]')
    await t.press('mouse', 'press the empty part', async () => {}, { quiet: true })
    for (const k of ['j', 'j', 'k', 'ArrowDown', 'ArrowUp', 's', 's', 'm', 'm', 'u']) await t.key(k)
    await t.key('l'); await t.key('Escape'); await t.key('r'); await t.key('Escape'); await t.key('/'); await t.key('Escape')
    await t.key('c'); await t.wait('.chat-dialog'); await t.key('Escape')
  } },
  { name: 'chats-off', async run(t) {
    await t.open({ chats: 'off' }); await mode(t, 'chats'); await t.wait('[data-chat-on]')
    await t.tap('[data-chat-slack]'); await t.wait('#setSlack' + (t.phone ? '' : ' input')); if (t.phone) await t.tap('#settingsBack'); await t.tap('#settings [data-close]')
    // Google can answer without the chat permission: the toast offers a second try.
    await t.plan({}, {}, { chat_status: [await t.evaluate(() => window.__TAURI__.core.invoke('chat_status'))] })
    await t.tap('[data-chat-on]'); await t.tap('#toast button', 'Sign in'); await t.wait('#chatList [data-chat]')
    // An account that may read chats but not answer: the reply field comes after the second sign-in.
    const read = await t.evaluate(async () => (await window.__TAURI__.core.invoke('chat_status')).map(s => ({ ...s, send: false, full: false })))
    await t.open(); await t.plan({}, {}, { chat_status: [read] }); await t.evaluate(() => dispatchEvent(new Event('focus')))
    await t.next({ answer: { chat_status: [read] } }); await t.open(); await mode(t, 'chats'); await t.tap('#chatList .chat-open', 'Rue Kestrel'); await t.tap('.conv-reply.off [data-chat-on]', '', { until: '#chatConv textarea' })
  } },
  { name: 'settings-look', async run(t) {
    await t.open(); await openSettings(t, 'appearance')
    for (const v of ['light', 'system', 'night']) await t.tap(`[data-pref="theme"] [data-v="${v}"]`, '', { quiet: v === 'night' })
    for (const v of ['compact', 'comfortable']) await t.tap(`[data-pref="density"] [data-v="${v}"]`)
    for (const v of ['clay', 'amber', 'plum', 'graphite', 'ink', 'sage']) await t.tap(`[data-accent="${v}"]`)
    for (const v of ['charcoal', 'warm', 'forest', 'black', 'slate']) await t.tap(`[data-bg="${v}"]`)
    for (const v of ['off', 'auto']) await t.tap(`[data-pref="mailDark"] [data-v="${v}"]`)
    await t.tap('[data-pref="theme"] [data-v="light"]')
    for (const v of ['white', 'stone', 'sand', 'paper']) await t.tap(`[data-bg="${v}"]`)
    await otherSection(t, 'reading'); await otherSection(t, 'appearance'); await otherSection(t, 'reading')
    for (const [pref, all] of [['images', ['load', 'block']], ['grammar', ['on', 'off']]]) for (const v of all) if (await t.has(`[data-pref="${pref}"] [data-v="${v}"]`)) await t.tap(`[data-pref="${pref}"] [data-v="${v}"]`)
    if (t.phone) await t.tap('#settingsBack')
    await t.tap('#settings [data-close]')
  } },
  { name: 'settings-mail', async run(t) {
    await t.open(); await openSettings(t, 'mail')
    await t.type('#setWait', '5', { clear: true }); await t.type('#setSplits', 'Receipts, News', { clear: true }); await t.tap('#setHidden label, #setHide label, [data-hideset]').catch(() => t.evaluate(() => 0))
    await t.tap('.chk', '', { quiet: true })
    await t.choose('#setSigFrom', 'hello'); await t.type('#setSig', '<b>Foldfern</b>'); await t.tap('#setSigSave')
    await otherSection(t, 'notifications')
    for (const v of ['all', 'off', 'vip']) await t.tap(`[data-conf="notify"] [data-v="${v}"]`)
    for (const v of ['true', 'false']) await t.tap(`[data-conf="autostart"] [data-v="${v}"]`)
    await t.type('#setVipAdd', 'new@example.org'); await t.tap('#vipForm button'); await t.wait('#setVip', 'new@example.org'); await t.tap('#setVip [data-unlist]'); await t.wait('#settings :focus')
    await otherSection(t, 'people')
    if (!t.phone) { await t.type('#setVault', '/made/up'); await t.key('Tab') }
    await otherSection(t, 'slack')
    if (!t.phone) {
      await t.type('#setSlack input', 'made-up-token'); await t.tap('.slack-add button'); await t.wait('[data-slack-off]')
      await t.tap('[data-slack-off]'); await t.tap('[data-ask="yes"]')
    }
    await otherSection(t, 'devices')
    if (!t.phone) {
      await t.wait('#devPair'); await t.tap('#devPair'); await t.wait('.dev-code'); await t.tap('[data-unpair]'); await t.tap('[data-ask="yes"]')
      await t.tap('label.chk', 'Keep phone mail')
    }
    await otherSection(t, 'agents'); await t.tap('#mcpCopy')
  } },
  { name: 'settings-accounts', async run(t) {
    await t.open({ accounts: 1 }); await openSettings(t, 'accounts')
    if (!t.phone) { await t.tap('#settingsAdd'); await t.wait('#setCal', 'foldfern', 6000); await t.tap('#setCal [data-rm]'); await t.tap('[data-ask="no"]') }
    await otherSection(t, 'sorting')
    await t.tap('#sortPreview'); await t.tap('#sortApply')
    await t.wait('#sortUndo'); await t.tap('#sortUndo')
    for (const [k, all] of [['enabled', ['false', 'true']], ['host', ['false', 'true']], ['backend', ['pi', 'claude', 'off']]]) for (const v of all) await t.tap(`[data-sort="${k}"] [data-v="${v}"]`)
    await t.type('#setSortModel', 'haiku'); await t.tap('#setSortAccts label:has(input:enabled)', '', { hold: 200, until: '#setSortAccts label:has(input:enabled:not(:checked))' })
    if (!t.phone) { await t.tap('#settings', '', { corner: true }); await t.gone('#settings') }
  } },
  { name: 'settings-off', async run(t) {
    await t.open({ chats: 'off' }); await openSettings(t, 'accounts')
    if (!t.phone) { await t.tap('#settings [data-chat-on]'); await t.pause(700) }
    await t.tap('#settings [data-close]')
  } },
  { name: 'custom-colors', async run(t) {
    await t.open(); await openSettings(t, 'appearance')
    // The system colour panel is outside the page. The browser gives its result as this event.
    for (const id of ['accentCustom', 'bgCustom']) await t.press('app', `choose a colour in #${id}`, () => t.evaluate(id => { const f = document.getElementById(id); f.value = '#336699'; f.dispatchEvent(new Event('input', { bubbles: true })); document.getElementById(id).dispatchEvent(new Event('change', { bubbles: true })) }, id))
    await t.tap('#settings [data-close]')
  } },
  { name: 'sorter', async run(t) {
    await t.open()
    const show = async () => { if (t.phone) { await t.tap('#sideBtn'); await t.tap('#phoneSorter') } else await t.tap('#sorterBtn'); await t.wait('#sorter [data-sr-tab]') }
    await show(); await t.tap('[data-sr-preview]'); await t.wait('[data-sr-unpreview]'); await t.tap('[data-sr-unpreview]'); await t.tap('[data-sr-preview]'); await t.tap('[data-sr-apply]'); await t.wait('[data-sr-undo]')
    await t.tap('[data-sr-back]'); await t.wait('[data-sr-keep]'); await t.tap('[data-sr-keep]'); if (await t.has('[data-sr-cancel]')) await t.tap('[data-sr-cancel]')
    // The same offer below words that can still be undone.
    await t.tap('[data-sr-tab="activity"]'); if (!t.phone) await t.hover('#sorter .sr-item:has([data-sr-back])')
    await t.plan({ sorter_put_back: 1500 }); await t.tap('[data-sr-back]')
    if (t.phone) { await t.tap('#srClose'); await t.drag(row(1), 230, 0) } else { await t.hover(row(1)); await t.tap(row(1) + ' [data-ract="done"]') }
    await t.tap('.toast-offer [data-sr-keep]'); await t.plan(); if (!await t.has('#sorter [data-sr-tab]')) await show()
    await t.tap('#srPropose'); await t.wait('[data-sr-add]')
    await t.tap('[data-sr-cancel]'); await t.tap('[data-sr-undo]')
    await t.type('#srText', 'archive mail from nia@example.org', { clear: true }); if (t.phone) await t.tap('#srPropose'); else await t.key('Enter')
    await t.wait('[data-sr-add-apply]'); await t.tap('[data-sr-sample]'); if (!await t.has('#sorter [data-sr-tab]')) { if (await t.has('#backBtn')) await t.tap('#backBtn'); await show() }
    if (!await t.has('[data-sr-add-apply]')) { await t.type('#srText', 'archive mail from nia@example.org', { clear: true }); await t.tap('#srPropose') }
    await t.tap('[data-sr-add-apply]'); await t.wait('#toast', 'Rule added')
    await t.type('#srText', 'keep mail from jo@example.org'); await t.tap('#srPropose'); await t.tap('[data-sr-add]'); await t.wait('[data-sr-rm]')
    await t.tap('[data-sr-rm]'); await menuItem(t, 'Remove'); await t.tap('[data-ask="yes"]')
    await t.tap('[data-sr-tab="activity"]'); await t.tap('[data-sr-tab="rules"]')
    if (!t.phone) { await t.tap('[data-sr-tab="activity"]'); await t.keys('ArrowRight', 'ArrowLeft') }
    await t.tap('[data-sr-tab="needs"], [data-sr-tab]:nth-child(2)')
    if (await t.has('[data-sr-need]')) { await t.tap('[data-sr-need]'); if (!await t.has('[data-sr-tab]')) { if (await t.has('#backBtn')) await t.tap('#backBtn'); await show(); await t.tap('[data-sr-tab]:nth-child(2)') } }
    if (await t.has('[data-sr-needsview]')) { await t.tap('[data-sr-needsview]') }
    if (!await t.has('[data-sr-tab]')) await show()
    await t.tap('[data-sr-tab="activity"]'); await t.tap('[data-sr-open]')
    if (t.phone && await t.has('#backBtn')) await t.tap('#backBtn')
    if (t.phone) await show(); await t.tap('[data-sr-tab="activity"]')
    if (t.phone) await t.tap('#srClose'); else await t.tap('#srClose')
    await t.plan({}, { sorter_state: ['Could not read.'] }); await t.tap(t.phone ? '#sideBtn' : '#sorterBtn'); if (t.phone) await t.tap('#phoneSorter'); await t.tap('[data-sr-refresh]')
    if (t.phone) { await t.tap('#srScrim', '', { at: { x: 195, y: 20 } }); await show(); await t.drag('#sorter .panel-title', 0, 330); await t.gone('#sorter') } else await t.tap('#srClose')
  } },
  { name: 'sort-offer', async run(t) {
    await t.open()
    await t.plan({}, {}, { sort_note_archive: [{ email: 'nia@example.org' }] })
    const unread = '#list .row.unread:not(.sel)'
    if (t.phone) await t.drag(unread, 230, 0); else { await t.hover(unread); await t.tap(unread + ' [data-ract="done"]') }
    await t.tap('[data-sort-rule]'); await t.wait('#toast', 'Rule saved')
    await t.emit('sorted', { n: 2, summary: 'Sorted 2', runId: '' }); await t.tap('[data-sort-undo]'); await t.wait('#toast', 'Sort undone')
  } },
  { name: 'palette', async run(t) {
    await t.open(); await openMail(t, long)
    if (t.phone) await leaveMail(t)
    const labels = async () => {
      if (t.phone) { await t.tap('#sideBtn'); await t.tap('#phoneCommands') } else await t.key('Ctrl+k')
      await t.wait(PAL + '#mv-commands [role="option"]')
    }
    await labels()
    if (!t.phone) await t.keys('ArrowDown', 'ArrowUp', 'Tab', 'Tab', 'Escape'); else await t.tap(PAL + '#paletteRoot button', 'Close')
    if (!t.phone) { await labels(); await t.tap('', '', { at: { x: 8, y: 8 }, name: 'press beside the palette' }) }
    const mail = [['Tavi Sen'], ['Next inbox'], ['Previous inbox'], ['Search mail'], ['Settings', 'Settings'], ['Keyboard shortcuts'], ['Sorter panel'], ['Person panel'], ['Agenda'], ['Compose'],
      ['Settings: Reading'], ['Agents: connect'], ['Calendar access'], ['Sort inbox now'], ['Tell the sorter'], ['Sync now'], ['Accent: Clay'], ['Theme: Light'], ['Theme: Night'], ['All inboxes'], ['Go to Starred', 'Starred'], ['nell@example.com'], ['Trash', 'Trash'], ['Undo']]
    for (const [text, label] of mail.filter(([text]) => !t.phone || !['Person panel', 'Trash'].includes(text))) { await palette(t, text, label); await t.pause(60); await clear(t) }
    if (t.phone) return
    for (const text of ['Done (archive)', 'Snooze', 'Remind me if no reply', 'Star / unstar', 'Mark read', 'Labels', 'Mute conversation', 'Cycle notifications', 'Watch conversation', 'Silence notifications', 'Use default notifications', 'Block sender',
      'Next message', 'Previous message', 'Dark / light mail', 'Reply', 'Reply all', 'Forward', 'Quick reply', 'New event from mail']) {
      await clear(t); if (!await t.has('#thread h1', long)) { await t.open(); await openMail(t, long) }
      if (text === 'Undo') continue
      await palette(t, text, text); await t.pause(80)
    }
    await clear(t); await openMail(t, photos); await palette(t, 'View attachment'); await t.wait('#preview'); await clear(t)
    await openMail(t, 'First you hear the wings'); await palette(t, 'Load images'); await palette(t, 'Unsubscribe'); await t.wait('#askBox'); await clear(t)
    await view(t, 'done'); await t.tap(row(0) + ' .row-open'); await palette(t, 'Move to inbox')
    await newMail(t); await t.tap('#search'); await palette(t, 'Send later'); await t.wait('#when'); await t.key('Escape')
    await mode(t, 'chats'); await palette(t, 'Return to draft'); await t.wait('#cBody'); await t.tap('#search'); await palette(t, 'Send', 'Send'); await t.wait('#undoBtn')
  } },
  { name: 'palette-more', async run(t) {
    await t.open({ accounts: 1 }); if (!t.phone) { await palette(t, 'Add account'); await t.wait('#toast', 'Signed in', 6000) }
    await palette(t, 'Workshop', 'Workshop')
    if (!t.phone) { await t.key('Ctrl+k'); await t.type(PAL + '[role="combobox"]', 'Agenda'); await t.key('Enter'); await t.wait('#agenda') }
  } },
  { name: 'spelling', async run(t) {
    await t.open()
    // The Mac app has this mark; the app checks words only with a core that can do it.
    if (!t.phone) await t.evaluate(() => { window.__TAURI_INTERNALS__ = {} })
    await openSettings(t, 'reading'); await t.tap('[data-pref="grammar"] [data-v="on"]'); if (t.phone) await t.tap('#settingsBack'); await t.tap('#settings [data-close]')
    await newMail(t, 'reader@example.org', 'I put teh adress on the parcel and will recieve it. ')
    await t.pause(900)
    const box = t.phone ? menu : '#mv-react >>> [aria-label="Suggestions"] button'
    const word = w => t.evaluate(w => { const body = document.querySelector('#cBody'), walk = document.createTreeWalker(body, NodeFilter.SHOW_TEXT); for (let n; (n = walk.nextNode());) { const i = n.data.indexOf(w); if (i >= 0) { const r = document.createRange(); r.setStart(n, i); r.setEnd(n, i + w.length); const b = r.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 } } } }, w)
    const open = async w => { const p = await word(w); await t.tap('', '', { at: p, name: `press “${w}”` }); await t.wait(box) }
    await open('teh'); await t.tap(box, 'the')
    if (!t.phone) { await t.pause(700); await open('adress'); await t.tap(C + '#cSubject') }
    await t.pause(700); await open('adress'); await t.tap(box, 'Ignore')
    await t.pause(700); await open('recieve'); await t.tap(box, 'dictionary')
    // A phone with a keyboard: the same key opens the sheet, and a number picks.
    if (t.phone) { await t.tap('#cBody'); await t.key('End'); await t.type('', ' teh'); await t.pause(900); await t.key('ArrowLeft'); await t.key('Ctrl+.'); await t.wait(box); await t.key('1') }
    if (!t.phone) {
      await t.type('#cBody', ' teh'); await t.pause(900); await t.key('ArrowLeft'); await t.key('Ctrl+.'); await t.keys('ArrowDown', 'ArrowUp'); await t.key('Escape')
      await t.check(await t.evaluate(() => !mailview.grammar.isOpen() && document.activeElement.id === 'cBody'), 'Escape does not go back to the text')
      await t.key('Ctrl+.'); await t.key('ArrowDown'); await t.key('Ctrl+2'); await t.check(await t.evaluate(() => !/the/.test(document.querySelector('#cBody').innerText.slice(-4))), 'Ctrl and a number chose a word')
      await mode(t, 'mail'); await t.tap('#cBody'); await t.key('ArrowLeft'); await t.key('Ctrl+.'); await t.keys('ArrowDown', '1'); await t.wait('#cBody', 'the'); await t.type('', ' teh'); await t.pause(900); await t.key('ArrowLeft'); await t.key('Ctrl+.'); await t.key('1'); await t.type('', ' teh'); await t.pause(900); await t.key('ArrowLeft'); await t.key('Ctrl+.'); await t.keys('ArrowDown', 'Enter')
    }
  } },
  { name: 'paste', async run(t) {
    await t.open(); await newMail(t); await t.tap('#cBody')
    await t.call('Browser.grantPermissions', { permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] })
    await t.evaluate(async () => { const c = document.createElement('canvas'); c.width = c.height = 8; c.getContext('2d').fillRect(0, 0, 8, 8); const b = await new Promise(r => c.toBlob(r, 'image/png')); await navigator.clipboard.write([new ClipboardItem({ 'image/png': b })]) })
    await t.press('key', 'paste a picture', () => t.call('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'v', code: 'KeyV', windowsVirtualKeyCode: 86, modifiers: 2, commands: ['paste'] }))
    await t.wait('#cBody img, #composer >>> .compose-files .chip')
    await t.call('Input.imeSetComposition', { text: 'あ', selectionStart: 1, selectionEnd: 1 }); await t.tap(C + '#cTo')
    await t.press('text', 'compose with an input method', () => t.call('Input.imeSetComposition', { text: 'た', selectionStart: 1, selectionEnd: 1 }))
  } },
  { name: 'agent', size: 'desktop', async run(t) {
    await t.open()
    if (!t.phone) {
      await t.press('app', 'an agent offers a draft', () => t.evaluate(() => { demoProposal('Review the copy') })); await t.wait('#cBody')
      await t.key('Ctrl+Enter'); await t.wait('#toast', 'Review this draft first'); await t.evaluate(() => { document.querySelector('#cBody').focus() }); await t.key('Tab')
      await t.type('#cBody', 'One change. '); await t.press('key', 'replace the text', async () => { await t.call('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'a', modifiers: 2, windowsVirtualKeyCode: 65, commands: ['selectAll'] }) }, { quiet: true }); await t.type('', 'My own words.')
      await t.tap(C + '#cClose'); await t.gone('#composer')
      await openSettings(t); await t.evaluate(() => { demoProposal('While in settings') }); await t.tap('#settings [data-close]'); await t.wait('#agentOffer'); await t.tap('#agentOffer button', 'Open'); await t.wait('#cBody'); await t.tap(C + '#cClose'); await t.gone('#composer')
      await openSettings(t); await t.evaluate(() => { demoProposal('Another one') }); await t.tap('#settings [data-close]'); await t.tap('#agentOffer .icon-btn')
    }
  } },
  { name: 'welcome', async run(t) {
    if (t.phone) { await t.open({ fresh: 1, remote: 0 }); await t.tap('#welcomeClose') }
    await t.open({ fresh: 1, remote: 0 }); await t.plan({ add_account: 1500 }, { add_account: ['Sign-in cancelled'] })
    await t.tap('#welcomeAdd'); await t.tap('#welcomeCancel'); await t.wait('#welcomeAdd')
    await t.open({ fresh: 1, remote: 0 }); await t.plan({ add_account: 3000 })
    await t.tap('#welcomeAdd'); await t.tap('#welcomeReopen'); await t.wait('#welcomeInbox', '', 8000)
    await t.open({ fresh: 1, remote: 0 })
    if (!t.phone) { await t.plan({ add_account: 1500 }, { add_account: ['Sign-in cancelled'] }); await t.tap('#welcomeAdd'); await t.key('Escape'); await t.wait('#welcomeAdd') }
    await t.tap('#welcomeAdd'); await t.tap('#welcomeInbox'); await t.wait('#welcomeDismiss')
    for (const id of ['#welcomeDismiss', '#welcomeAnother', '#welcomeKeys'].slice(0, t.phone ? 2 : 3)) { await t.open({ fresh: 1, remote: 0 }); await t.tap('#welcomeAdd'); await t.wait(id, '', 6000); await t.tap(id) }
    await t.open({ fresh: 1, remote: 1 }); await t.tap('#welcomeRefresh')
    await t.open({ fresh: 1, remote: 0, fail: 'add_account' }); await t.tap('#welcomeAdd'); await t.wait('#welcomeSetup'); await t.tap('#welcomeSetup')
    await t.open({ fresh: 1, remote: 0 }); await t.plan({}, { get_accounts: ['Could not read.'] }); await t.tap('#welcomeAdd'); await t.tap('#welcomeRetry')
  } },
  { name: 'setup', async run(t) {
    await t.open({ fresh: 'setup' }, 'setup.html', '#clientForm')
    await t.tap('.setup a', '', { quiet: true }); await t.tap('summary')
    await t.type('#clientId', 'made-up.apps.googleusercontent.com'); await t.type('#clientSecret', 'made-up'); await t.tap('#reveal'); await t.tap('#clientForm button.primary')
    await t.wait('#welcomeAdd, #welcomeRefresh', '', 6000)
    await t.open({ fresh: 'setup' }, 'setup.html', '#clientForm'); await t.tap('#clientForm button.primary'); await t.type('#clientId', 'x')
    await t.next({ answer: { google_client_status: [{ ready: true }] } }); await t.open({}, 'setup.html', '#clientForm'); await t.tap('#back')
  } },
  { name: 'pair', async run(t) {
    await t.call('Fetch.enable', { patterns: [{ urlPattern: '*/api/pair' }] })
    try {
      await t.open({}, 'pair.html', '#pairForm')
      await t.type('#name', 'Test phone'); await t.tap('#code'); for (const n of '12345') await t.press('text', `type ${n}`, () => t.call('Input.insertText', { text: n }))
      await t.press('text', 'type 6', () => t.call('Input.insertText', { text: '6' }))
      if (await t.has('#pairForm button:enabled')) await t.tap('#pairForm button')
    } finally { await t.call('Fetch.disable') }
  } },
  { name: 'failures', async run(t) {
    await t.open({ fail: 'list' }); await t.tap('#empty button')
    await t.open(); await t.plan({}, { thread: Array(9).fill('Could not load.') })
    await t.tap('#list .row-open', 'Porch tomatoes'); await t.wait('#thread .empty-state button'); await t.plan(); await t.tap('#thread .empty-state button'); await t.wait('#thread h1', 'Porch tomatoes'); await leaveMail(t)
    await mode(t, 'chats'); await t.plan({}, { chat_messages: ['Could not load.'] }); await t.tap('#chatList .chat-open', 'Rue'); await t.tap('#chatConv button', 'Try again'); await t.wait('#chatConv .run')
    if (t.phone) await t.tap('[data-cback]')
    await mode(t, 'mail'); await openMail(t, photos); await t.plan({}, { modify: ['Error 500'] })
    if (t.phone) { await conversationMenu(t); await menuItem(t, 'tar') } else await t.key('s')
    await t.wait('#toast:has([aria-label="Close"])'); await t.tap('#toast [aria-controls="toastDetails"]'); await t.tap('#toast .icon-btn, #toast button[aria-label]')
    await t.plan({}, { open_attachment: ['This file is not a picture or a PDF.'] }); await t.tap('#thread [data-thumb="0:0"]'); await t.tap('#pvOpen'); await t.tap('#toast button', 'Save'); await t.tap('#pvClose')
    await leaveMail(t)
    await newMail(t); await t.plan({}, { save_draft: ['Error 500'] }); await t.tap(C + '#cClose'); await t.wait(C + '.draft-status', 'Not saved'); await t.tap(C + '.draft-status button'); await t.wait(C + '.draft-status', 'Saved'); await t.tap(C + '#cClose')
  } },
  { name: 'calendar-off', async run(t) {
    const off = accounts => ({ events: [], off: accounts, errors: [] }), one = ['nell@example.com']
    await t.open({ accounts: 1 }); await t.plan({}, {}, { list_events: [off(one)] })
    const show = async () => { if (t.phone) await palette(t, 'agenda', 'Agenda'); else await t.tap('#agendaBtn') }
    await show(); await t.tap('#agBody [data-cal-on]'); await t.wait('#agBody .ag-event, #agBody [data-create]'); await t.tap('#agClose')
    await t.plan({}, { list_events: ['Could not load.'] }); await show(); await t.tap('[data-retry]'); await t.wait('#agBody [data-create], #agBody .ag-event'); await t.tap('#agClose')
    await t.plan({}, {}, { list_events: [{ events: [], off: [], errors: [] }] }); await show(); await t.tap('#agBody [data-create]'); await t.wait('#event'); await t.tap(t.phone ? '#evFootCancel' : '#evCancel'); await t.gone('#event')
    await t.open(); await t.plan({}, {}, { list_events: [off(['nell@example.com', 'hello@foldfern.test', 'team@reedsteps.test'])] })
    await show(); await t.tap('[data-enable]'); await menuItem(t, 'nell@')
    await t.open(); await t.plan({}, {}, { list_events: Array(3).fill(off(['nell@example.com', 'hello@foldfern.test', 'team@reedsteps.test'])) }); await mode(t, 'calendar'); await t.tap('#cvBody [data-enable]'); await menuItem(t, 'nell@')
    if (t.phone) return
    await t.open({ accounts: 1 }); await openSettings(t, 'accounts'); await t.tap('#setCal [data-rm]'); await t.tap('[data-ask="yes"]'); await t.pause(200); await t.tap('#settings [data-close]')
    await t.tap('#agendaBtn'); await t.tap('[data-add-account]')
    await t.open(); await t.plan({}, {}, { calendar_status: Array(2).fill([{ email: 'nell@example.com', calendar: false }]) }); await openSettings(t, 'accounts'); await t.tap('#setCal [data-cal-on]', '', { until: '#settingsTitle:focus' })
    await t.open(); await t.tap('#addAccount'); await t.wait('#toast')
  } },
  { name: 'two-calendars', async run(t) {
    await t.open(); await t.next({ answer: { get_accounts: [(await t.core('get_accounts')).slice(0, 2)] } }); await t.open()
    await mode(t, 'calendar'); await t.tap('#cvAccts [data-a]'); await t.wait('#cvAccts [data-a][aria-pressed="false"]'); await t.tap('#cvAccts [data-a]')
    if (t.phone) { await t.tap('#cvViews [data-v="3day"]'); await t.tap('button.cv-chip.cv-bar'); await t.tap('#cvPop [data-close]'); await t.hold('.cv-col') ; if (await t.has('#evFootCancel')) await t.tap('#evFootCancel'); await mode(t, 'mail'); await t.hold(row(2)) }
  } },
  { name: 'send-trouble', async run(t) {
    await t.open(); await newMail(t); await t.plan({}, { schedule_send: ['Cannot reach the host.'] })
    await t.tap(C + '#cSendOptions'); await menuItem(t, 'Send later'); await t.tap('#wList li button'); await t.tap('#toast button', 'Open Send later')
    await t.open(); await newMail(t); await t.tap(C + '#cSend'); await t.wait('#undoBtn')
    const sid = await t.evaluate(async () => (await window.__TAURI__.core.invoke('list_scheduled')).find(s => s.summary.undo)?.sid)
    await t.plan({}, {}, { send_status: Array(9).fill({ sid, state: 'held', error: 'Gmail refused the address.' }) }); await t.wait('#openHeld', '', 9000); await t.tap('#openHeld')
  } },
  { name: 'from', async run(t) {
    // A Gmail account can have more than one address to send from.
    const address = (email, name, isDefault) => ({ email, name, account: 'nell@example.com', isDefault, signature: '' }), both = [address('nell@example.com', 'Nell Alder', true), address('studio@example.com', 'Studio')]
    await t.open(); await t.next({ answer: { send_as: Array(6).fill(both) } }); await t.open({ accounts: 1 })
    await openMail(t, long); await conversationMenu(t); if (t.phone) { await t.key('Escape'); await t.tap('[data-pact="reply"]'); await t.tap('.menu-layer [data-reply-action="reply"]') } else { await t.key('Escape'); await t.tap('#readerBar [data-action="replyAll"], #readerBar [data-action="reply"]') }
    await t.wait('#cBody'); if (await t.has(C + '.compose-summary')) await t.tap(C + '.compose-summary')
    if (!t.phone) { await t.tap(C + '[aria-label="Expand"]'); await t.tap(C + '[aria-label="Collapse"]') }
    await t.tap(C + '#cFrom', '', { quiet: true }); await t.press('key', 'choose the next address', async () => { await t.sendKey('ArrowDown'); await t.sendKey('Enter') }); await t.wait(C + '.compose-from', 'studio@')
  } },
  { name: 'unsubscribe-mail', async run(t) {
    await t.open({ unsubscribe: 'email' }); await openMail(t, 'First you hear the wings')
    await conversationMenu(t); await menuItem(t, 'Unsubscribe'); await t.wait('#askBox .ask-mail')
    if (!t.phone) await t.keys('ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'End', 'Home', 'Tab', 'ArrowRight', 'ArrowLeft', ' ')
    if (!t.phone) { await t.open(); await openMail(t, 'First you hear the wings'); await conversationMenu(t); await menuItem(t, 'Unsubscribe'); await t.wait('#askBox'); await t.key('Enter') } else await t.tap('[data-ask="no"]')
  } },
  { name: 'corners', async run(t) {
    if (t.phone) {
      await t.open(); await t.stroke(row(1), [[30, 0], [80, 0], [80, 200]]); await view(t, 'drafts'); await t.drag(row(0), -120, 0)
      await mode(t, 'calendar'); await t.wait('#cvBody [data-k]'); await t.drag({ x: 10, y: 400 }, 60, 0, { quiet: true })
      await mode(t, 'mail'); await t.tap('#sideBtn'); await t.tap('#phoneSorter'); await t.wait('#sorter [data-sr-tab]'); await t.key('j', { quiet: true })
      // A phone with a keyboard, and the Undo button above the list.
      await t.open(); await openMail(t, first); await t.tap('[data-pact="done"]'); await t.wait('#undoCtl'); await t.tap('#undoCtl'); await t.wait('#toast', 'Undone')
      await openMail(t, first); await t.evaluate(() => { document.querySelector('#phoneActions button').focus() }); await t.key('Tab')
    } else {
      await t.open(); await t.tap(row(1), '', { button: 'right', quiet: true }); await mode(t, 'calendar'); await t.wait('#cvBody [data-k]'); await t.tap('#cvBody .cv-col', '', { button: 'right', quiet: true })
      await t.open(); await mode(t, 'chats'); await t.tap('#chatList .chat-open', 'Rue Kestrel'); await t.type('#chatConv textarea', 'https://example.org/map'); await t.key('Enter')
      await t.wait('#chatConv .conv-msgs a[href*="example.org/map"]'); await t.evaluate(() => { document.querySelector('#chatConv .conv-msgs a[href*="example.org/map"]').focus() }); await t.key('Enter', { quiet: true })
    }
  } },
  { name: 'back', size: 'phone', async run(t) {
    await t.open()
    const back = async (closed, still) => { await t.back(); await t.gone(closed); if (still) await t.wait(still) }
    await t.tap(row(1) + ' .av'); await back('#pickHeader')
    await t.tap('#sideBtn'); await back('#sideClose')
    await t.tap('#searchBtn'); await t.type('#search', 'paper'); await back('#cancelSearch')
    await openMail(t, long); await conversationMenu(t); await back('.menu-layer', '#backBtn')
    await conversationMenu(t); await menuItem(t, 'Person'); await back('#person', '#backBtn')
    await conversationMenu(t); await menuItem(t, 'Labels'); await back('#labels', '#backBtn')
    await t.tap('[data-pact="snooze"]'); await back('#when', '#backBtn')
    await conversationMenu(t); await menuItem(t, 'Block'); await back('#askBox', '#backBtn')
    await back('#backBtn')
    await openMail(t, photos); await t.tap('#thread [data-thumb="0:0"]'); await t.wait('#preview'); await back('#preview', '#backBtn'); await back('#backBtn')
    await t.tap('#sideBtn'); await t.tap('#phoneSorter'); await t.wait('#sorter'); await back('#sorter')
    await palette(t, 'agenda', 'Agenda'); await t.wait('#agenda'); await back('#agenda')
    await t.tap('#sideBtn'); await t.tap('#phoneCommands'); await t.wait(PAL + '#paletteRoot'); await back(PAL + '#paletteRoot[open]')
    await palette(t, 'Keyboard shortcuts'); await t.wait('#help'); await t.type('#helpInput', 'undo'); await back('#help')
    await openSettings(t, 'reading'); await back('#settingsBack', '#settings'); await back('#settings')
    await t.tap('#composeFab'); await t.wait('#cBody'); await back('#composer')
    await mode(t, 'calendar'); await t.tap('#cvNew'); await t.wait('#event'); await back('#event')
    await t.tap('#cvViews [data-v="day"]'); await t.tap(proof); await t.wait('#cvPop'); await back('#cvPop')
    await mode(t, 'chats'); await t.type('#chatSearch', 'River'); await t.back()
    await t.tap('#chatList .chat-open', 'Tavi Sen'); await t.wait('#chatConv [data-cpic] img[src]'); await t.tap('#chatConv [data-cpic]'); await t.wait('#lightbox'); await back('#lightbox', '[data-cback]')
    await t.tap('#chatConv [data-cmore]'); await menuItem(t, 'Group'); await menuItem(t, 'New group'); await back('.chat-dialog', '[data-cback]'); await back('[data-cback]')
    await t.tap('#chatNew'); await back('.chat-dialog')
    await t.drag('#chatList', 0, 190)
    await t.open({ empty: 1 }); await t.drag('#empty', 0, 190)
  } },
]
async function openRow(t, subject) { await t.tap('#list .row-open', subject); if (t.phone) await t.wait('#backBtn'); await t.wait('#thread', subject) }
// Close whatever a command opened, the way a person does.
async function clear(t) {
  for (let i = 0; i < 6; i++) {
    if (await t.has('#askBox')) await t.tap('[data-ask="no"]')
    else if (await t.has('.menu-layer') || await t.has(PAL + '#paletteRoot[open]')) await t.key('Escape')
    else if (await t.has('#when')) await t.tap('#when [data-close]')
    else if (await t.has('#labels')) await t.tap('#labels [data-close]')
    else if (await t.has('#help')) await t.tap('#help [data-close]')
    else if (await t.has('#settings')) await t.tap('#settings [data-close]')
    else if (await t.has('#event')) { await t.tap('#evCancel'); if (await t.has('#askBox')) await t.tap('[data-ask="yes"]') }
    else if (await t.has('#composer')) { await t.tap(C + '#cClose'); await t.gone('#composer') }
    else if (await t.has('#preview')) await t.tap('#pvClose')
    else if (await t.has('#srClose')) await t.tap('#srClose')
    else if (await t.has('#psClose')) await t.tap('#psClose')
    else if (await t.has('#agClose')) await t.tap('#agClose')
    else if (t.phone && await t.has('#cancelSearch')) await t.tap('#cancelSearch')
    else return
  }
}
export { C, PAL, menu, row, first, long, proof, openMail, conversationMenu, menuItem, mode, openSettings, otherSection, view, newMail, openRow, clear }
