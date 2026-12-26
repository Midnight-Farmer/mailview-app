/** The small bridge app.js puts on window. React does not reach into the mail DOM. */
import type { ReplyRecipients, SendAsChoice } from './composer-model'

export type MailviewCommand = {
  id: string
  label: string
  group?: string
  icon?: string
  shortcut: string
  run: () => void
}

export type ComposerFields = {
  fromIdx: number
  to: string
  cc: string
  bcc: string
  subject: string
  remind: string
}

export type ComposerAtt = {
  kind: string
  index: number
  filename: string
  sizeLabel: string
  image: boolean
  title: string
}

export type ComposerFocus = 'from' | 'to' | 'cc' | 'bcc' | 'subject' | 'body' | 'link'

export type MenuChoice = {
  label: string
  icon?: string
  key?: string
  checked?: boolean
  danger?: boolean
  run: () => void
} | null

export type DraftNote = {
  name: string
  when: string
  reason?: string
  reply?: string
  unknown: string[]
  outside: string[]
  bcc: string
  files: string[]
}

/** Imperative screen, set by React. app.js reads and writes fields through this. */
export type ComposerApi = {
  get: () => ComposerFields
  set: (partial: Partial<ComposerFields>) => void
  setTitle: (title: string, reply?: ReplyRecipients) => void
  setSaved: (text: string) => void
  setAgent: (note: DraftNote | null) => void
  setAtts: (list: ComposerAtt[], total: string, nearLimit: boolean) => void
  setSig: (html: string) => void
  setQuoteNote: (text: string) => void
  setFromOptions: (options: SendAsChoice[], multipleAccounts: boolean) => void
  showLinkBox: () => void
  hideLinkBox: () => void
  focus: (field: ComposerFocus) => void
}

/** Callbacks app.js installs. React calls these; it does not send mail. */
export type ComposerHooks = {
  onInput?: () => void
  onFromChange?: () => void
  onRemindChange?: () => void
  onRetrySave?: () => void
  recipientCount?: () => number
  openMenu?: (anchor: HTMLElement, items: MenuChoice[], options: { title: string; foot?: string; onClose?: () => void }) => void
  closeMenu?: () => void
  onClose?: () => void
  onSend?: () => void
  onSendLater?: () => void
  onDiscard?: () => void
  onAttach?: () => void
  onRemoveAtt?: (kind: string, index: number) => void
  onLinkKey?: (key: 'Enter' | 'Escape', value: string) => void
  onToolbar?: (cmd: string) => void
  onSuggestWire?: (inputs: { to: HTMLInputElement; cc: HTMLInputElement; bcc: HTMLInputElement }) => void
}

export type GrammarLint = {
  start: number
  end: number
  kind: 'spelling' | 'grammar' | 'style' | string
  message: string
  suggestions: string[]
}

export type GrammarOpen = {
  x: number
  y: number
  width: number
  height: number
  viaKeys: boolean
  lint: GrammarLint
}

/** React sets this. app.js opens it when a flagged word is clicked. */
export type GrammarApi = {
  open: (state: GrammarOpen) => void
  close: () => void
  isOpen: () => boolean
}

/** app.js sets this. The popover calls it; the shell does not edit the body. */
export type GrammarHooks = {
  replace: (text: string) => void
  ignore: () => void
  add: () => void
}

export type MailviewBridge = {
  commands: () => MailviewCommand[]
  dragSheet?: (el: HTMLElement, close: () => void) => void
  isNight: () => boolean
  onTheme: (fn: (night: boolean) => void) => () => void
  /** Set by the React screen once it has mounted. */
  togglePalette?: () => void
  paletteOpen?: () => boolean
  closePalette?: () => void
  /** Set by the composer shell once it has mounted. */
  composer?: ComposerApi
  /** Set by app.js. The shell calls these. */
  composerHooks?: ComposerHooks
  /** Set by the React screen. */
  grammar?: GrammarApi
  /** Set by app.js. */
  grammarHooks?: GrammarHooks
}

declare global {
  interface Window {
    mailview?: MailviewBridge
  }
}

export function bridge(): MailviewBridge | undefined {
  return window.mailview
}

/** Split a shortcut label ("g i", "⌘,", "⌘1  g m") into keys for <Kbd>. */
export function shortcutKeys(shortcut: string): string[] {
  return shortcut.split(/\s+/).map(part => part.trim()).filter(Boolean)
}
