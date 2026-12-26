// The keys that a Mac mail user expects, from outside the code: the standard Mac keys, Apple Mail and
// Gmail. controls.mjs lists only what the code has, so it cannot see a key that nobody made.
// `mac-keys` in buttons-scenes.mjs presses each one and looks at `works`, or finds the reason here why it is not there.
const calls = (cmd, test = 'true') => `window.__seen.calls.some(({ cmd, args }) => cmd === '${cmd}' && ${test})`
const shown = id => `!document.querySelector('${id}').hidden`
const draft = (title = '') => `${shown('#composer')} && document.querySelector('#composer').shadowRoot.textContent.includes('${title}')`
const command = cmd => `window.__commands.includes('${cmd}')`
const at = i => `document.querySelector('#list [aria-current="true"]')?.dataset.i === '${i}'`
const last = "+document.querySelector('#list [aria-current=\"true\"]')?.dataset.i > 5"

// place: list (nothing pressed yet), mail (a conversation is open), draft (the text of a new draft has the focus)
export const keys = [
  // The Mac
  ['Mac', 'Meta+n', 'New', 'list', shown('#composer')],
  ['Mac', 'Meta+f', 'Find', 'mail', "document.activeElement.id === 'search'"],
  ['Mac', 'Meta+z', 'Undo', 'mail', calls('modify', "JSON.stringify(args).includes('INBOX')"), { before: 'e' }],
  ['Mac', 'Meta+a', 'Select all', 'list', "document.body.classList.contains('picking')"],
  ['Mac', 'Meta+s', 'Save', 'draft', calls('save_draft')],
  ['Mac', 'Meta+,', 'Settings', 'list', shown('#settings')],
  ['Mac', 'Meta+Shift+?', 'Help', 'list', shown('#help')],
  ['Mac', 'Meta+=', 'Zoom in', 'mail', calls('zoom', 'args.step === 1')],
  ['Mac', 'Meta+-', 'Zoom out', 'mail', calls('zoom', 'args.step === -1')],
  ['Mac', 'Meta+0', 'Actual size', 'mail', calls('zoom', 'args.step === 0')],
  ['Mac', 'Meta+ArrowDown', 'To the end', 'list', last],
  ['Mac', 'Meta+ArrowUp', 'To the start', 'list', at(0), { before: 'End' }],
  ['Mac', 'End', 'To the end', 'list', last],
  ['Mac', 'Home', 'To the start', 'list', at(0), { before: 'End' }],
  ['Mac', 'PageDown', 'One page down', 'long', "document.querySelector('#thread').scrollTop > 100"],
  ['Mac', 'PageUp', 'One page up', 'long', "document.querySelector('#thread').scrollTop < 10", { before: 'PageDown' }],
  ['Mac', ' ', 'One page down', 'long', "document.querySelector('#thread').scrollTop > 100"],
  ['Mac', 'Escape', 'Close', 'draft', "document.querySelector('#composer').hidden"],
  // Apple Mail
  ['Mail', 'Meta+r', 'Reply', 'mail', draft()],
  ['Mail', 'Meta+Shift+r', 'Reply all', 'mail', draft()],
  ['Mail', 'Meta+Shift+f', 'Forward', 'mail', draft()],
  ['Mail', 'Meta+Shift+n', 'Get new mail', 'list', calls('sync_now')],
  ['Mail', 'Meta+Alt+f', 'Search in all mail', 'mail', "document.activeElement.id === 'search'"],
  ['Mail', 'Meta+Ctrl+a', 'Archive', 'mail', calls('modify', "JSON.stringify(args).includes('INBOX')")],
  ['Mail', 'Backspace', 'Delete', 'mail', calls('modify', 'args.trash')],
  ['Mail', 'Delete', 'Delete', 'mail', calls('modify', 'args.trash')],
  ['Mail', 'Meta+Backspace', 'Delete', 'mail', calls('modify', 'args.trash')],
  ['Mail', 'Meta+Shift+u', 'Read or unread', 'mail', calls('modify', "JSON.stringify(args).includes('UNREAD')")],
  ['Mail', 'Meta+Shift+l', 'Flag', 'mail', calls('modify', "JSON.stringify(args).includes('STARRED')")],
  ['Mail', 'Meta+Shift+a', 'Attach files', 'draft', 'window.__picker'],
  ['Mail', 'Meta+k', 'Add a link', 'draft', "document.querySelector('#composer').shadowRoot.activeElement?.id === 'cLinkInput'"],
  ['Mail', 'Meta+b', 'Bold', 'draft', command('bold')],
  ['Mail', 'Meta+i', 'Italic', 'draft', command('italic')],
  ['Mail', 'Meta+u', 'Underline', 'draft', command('underline')],
  // Gmail
  ...[['c', 'Compose', shown('#composer')], ['/', 'Search', "document.activeElement.id === 'search'"], ['j', 'Older', at(1)], ['?', 'Help', shown('#help')], ['x', 'Select', "document.body.classList.contains('picking')"]].map(([key, means, works]) => ['Gmail', key, means, 'list', works]),
  ['Gmail', 'k', 'Newer', 'list', at(0), { before: 'j' }],
  ['Gmail', 'o', 'Open', 'list', "document.body.classList.contains('reading')"],
  ['Gmail', 'Enter', 'Open', 'list', "document.body.classList.contains('reading')"],
  ...[['r', 'Reply'], ['a', 'Reply all'], ['f', 'Forward']].map(([key, means]) => ['Gmail', key, means, 'mail', draft()]),
  ['Gmail', 'e', 'Archive', 'mail', calls('modify', "JSON.stringify(args).includes('INBOX')")],
  ['Gmail', '#', 'Delete', 'mail', calls('modify', 'args.trash')],
  ['Gmail', 's', 'Star', 'mail', calls('modify', "JSON.stringify(args).includes('STARRED')")],
  ['Gmail', 'l', 'Label', 'mail', shown('#labels')],
  ['Gmail', 'm', 'Mute', 'mail', "!!document.querySelector('.menu, #askBox') || " + calls('mute')],
  ['Gmail', 'z', 'Undo', 'mail', calls('modify', "JSON.stringify(args).includes('INBOX')"), { before: 'e' }],
  ['Gmail', 'Meta+Enter', 'Send', 'draft', calls('send'), { before: 'address' }],
  ['Gmail', 'Meta+Shift+7', 'Numbered list', 'draft', command('insertOrderedList')],
  ['Gmail', 'Meta+Shift+8', 'Bullets', 'draft', command('insertUnorderedList')],
  ['Gmail', 'Meta+Shift+9', 'Quote', 'draft', command('formatBlock')],
]
// In the menu bar of the app. Tauri makes them; the running app shows them (docs/development.md).
export const menu = ['⌘Q close the window', '⌘W close the window', '⌘H hide', '⌥⌘H hide the others', '⌘M minimize', '⌃⌘F full screen', '⌘X ⌘C ⌘V ⌘A ⌘Z ⇧⌘Z in a text']
export const absent = [
  ['Mac', '⌘P', 'Print: Mailview cannot print yet'],
  ['Mac', '⌘G', 'Find next: Mailview has no search inside one mail yet'],
  ['Mac', '⌘T', 'Fonts: a draft has no choice of font'],
  ['Mail', '⇧⌘D', 'Send: ⌘Enter sends. A second key that sends needs a yes'],
  ['Mail', '⇧⌘J', 'Junk: Mailview has no Junk button (Gmail: !). Block and Trash are there'],
  ['Mail', '⌥⌘U', 'Raw text of a mail'],
  ['Mail', '⌘] ⌘[', 'Quote level'],
  ['Mail', '⌥⇧⌘V', 'Paste without format'],
  ['Mail', '⌘Y or Space', 'Quick Look of a file: v opens it'],
  ['Gmail', '!', 'Report spam: no Junk button yet'],
  ['Gmail', 'u', 'Back to the list: here u is read or unread, Esc goes back'],
  ['Gmail', 'b', 'Snooze: here h; b b blocks a sender'],
  ['Gmail', '⇧I ⇧U', 'Read, unread: here u changes both ways'],
  ['Gmail', '* a, * n', 'Select all, none: here ⌘A and Esc'],
  ['Gmail', '⇧⌘C ⇧⌘B', 'Cc and Bcc'],
  ['Gmail', '⇧T, v, .', 'Tasks, Move to, More actions'],
]
