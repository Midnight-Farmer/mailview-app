import {
  Bell, Bold, Check, ChevronDown, Ellipsis, FileImage, FileText, Italic, Link2, List, ListOrdered,
  Maximize2, Minimize2, Paperclip, Quote, RemoveFormatting, Trash2, Type, Underline, X, type LucideIcon,
} from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState, type ComponentProps, type FormEvent, type MouseEvent } from 'react'
import { flushSync } from 'react-dom'
import { REMIND_OPTIONS, recipientLine, replyTitle, sendAsLabel, type ReplyRecipients, type SendAsChoice } from './composer-model'
import { bridge, type ComposerApi, type ComposerAtt, type ComposerFields, type ComposerFocus, type DraftNote } from './mailview'
import { useAppStyles } from './ui'

const TOOLS: { cmd: string; label: string; icon: LucideIcon; key?: string }[] = [
  { cmd: 'bold', label: 'Bold', icon: Bold, key: '⌘B' },
  { cmd: 'italic', label: 'Italic', icon: Italic, key: '⌘I' },
  { cmd: 'underline', label: 'Underline', icon: Underline, key: '⌘U' },
  { cmd: 'insertUnorderedList', label: 'Bulleted list', icon: List },
  { cmd: 'insertOrderedList', label: 'Numbered list', icon: ListOrdered },
  { cmd: 'quote', label: 'Quote', icon: Quote },
  { cmd: 'removeFormat', label: 'Clear formatting', icon: RemoveFormatting },
]

const FOCUS_ID: Record<Exclude<ComposerFocus, 'body'>, string> = {
  from: 'cFrom', to: 'cTo', cc: 'cCc', bcc: 'cBcc', subject: 'cSubject', link: 'cLinkInput',
}
const hooks = () => bridge()?.composerHooks
const shadow = () => document.getElementById('composer')?.shadowRoot ?? null
const fieldEl = (id: string) => shadow()?.getElementById(id) as HTMLInputElement | HTMLSelectElement | null

// The signature is read before React has committed a new set of From options.
function readFields(fromIdx: number): ComposerFields {
  const val = (id: string) => fieldEl(id)?.value ?? ''
  return { fromIdx, to: val('cTo'), cc: val('cCc'), bcc: val('cBcc'), subject: val('cSubject'), remind: val('cRemind') }
}

function writeFields(partial: Partial<ComposerFields>) {
  const set = (id: string, value: string | undefined) => {
    if (value == null) return
    const el = fieldEl(id)
    if (el) el.value = value
  }
  if (partial.fromIdx != null) set('cFrom', String(partial.fromIdx))
  set('cTo', partial.to)
  set('cCc', partial.cc)
  set('cBcc', partial.bcc)
  set('cSubject', partial.subject)
  set('cRemind', partial.remind)
}

function IconButton({ label, icon: Icon, shortcut, className = '', ...props }: ComponentProps<'button'> & {
  label: string; icon: LucideIcon; shortcut?: string
}) {
  return <button type="button" className={`icon-btn ${className}`} aria-label={label} data-tip={label} data-key={shortcut} {...props}>
    <Icon aria-hidden="true" />
  </button>
}

function Field({ id, label, onInput, children, hidden }: {
  id: string; label: string; onInput: (event: FormEvent<HTMLInputElement>) => void; children?: React.ReactNode; hidden?: boolean
}) {
  const address = id !== 'cSubject'
  return <div className="compose-field" hidden={hidden}>
    <label htmlFor={id}>{label}</label>
    <input id={id} autoComplete="off" spellCheck={address ? false : undefined} autoCapitalize={address ? 'none' : undefined}
      inputMode={address ? 'email' : undefined} onInput={onInput} />
    {children}
  </div>
}

type Files = { items: ComposerAtt[]; total: string; nearLimit: boolean }
function Attachments({ items, total, nearLimit, phone }: Files & { phone: boolean }) {
  const [expanded, setExpanded] = useState(false)
  const group = phone && items.length > 1
  return <section className="compose-files" aria-label="Attachments">
    {group && <button id="cFilesToggle" type="button" className="btn quiet" aria-expanded={expanded}
      aria-controls="cFileList" onClick={() => setExpanded(value => !value)}>
      <Paperclip aria-hidden="true" />{items.length} files
      {total && <span className={nearLimit ? 'hint caution' : 'hint'}>· {total}{nearLimit && ' of 25 MB'}</span>}
      <ChevronDown aria-hidden="true" />
    </button>}
    <div id="cFileList" className="chips" hidden={group && !expanded}>
    {items.map(att => {
      const Icon = att.image ? FileImage : FileText
      return <span className="chip" key={`${att.kind}:${att.index}`}>
        <Icon aria-hidden="true" />
        <bdi data-tip={att.title}>{att.filename}</bdi>
        {att.sizeLabel && <span className="hint">{att.sizeLabel}</span>}
        <IconButton icon={X} label={`Remove ${att.filename}`} data-rmatt={`${att.kind}:${att.index}`}
          onClick={() => hooks()?.onRemoveAtt?.(att.kind, att.index)} />
      </span>
    })}
    {!group && nearLimit && <span role="status" className="hint caution">{total} of 25 MB</span>}
    </div>
  </section>
}

// Keep the selection in the light-DOM editor when operating the formatting bar.
function keepCaret(event: MouseEvent) {
  event.preventDefault()
}

function LinkBox({ open }: { open: boolean }) {
  function finish(key: 'Enter' | 'Escape') {
    hooks()?.onLinkKey?.(key, fieldEl('cLinkInput')?.value ?? '')
  }
  return <div id="cLinkBox" hidden={!open}>
    <input id="cLinkInput" className="field" aria-label="Link address" placeholder="https://…" inputMode="url"
      autoComplete="off" autoCapitalize="none" spellCheck={false} onInput={e => e.stopPropagation()}
      onKeyDown={e => {
        if (e.key !== 'Enter' && e.key !== 'Escape') return
        e.preventDefault()
        e.stopPropagation()
        finish(e.key)
      }} />
    <IconButton icon={Check} label="Insert link" shortcut="Enter" onClick={() => finish('Enter')} />
    <IconButton icon={X} label="Cancel link" shortcut="Esc" onClick={() => finish('Escape')} />
  </div>
}

function Send({ needsAddress = false }: { needsAddress?: boolean }) {
  return <button type="button" id="cSend" className="btn primary" data-tip="Send" data-key="⌘↵"
    aria-describedby={needsAddress ? 'cRecipientHint' : undefined} onClick={() => hooks()?.onSend?.()}>
    Send <kbd className="kbd">⌘↵</kbd>
  </button>
}

function Actions({ phone, remind, onRemind, linkOpen, needsAddress }: {
  phone: boolean; remind: string; onRemind: (value: string) => void; linkOpen: boolean; needsAddress: boolean
}) {
  const [format, setFormat] = useState(false)
  const footer = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    if (!footer.current) return
    const observer = new ResizeObserver(([entry]) => {
      const height = entry.borderBoxSize[0].blockSize
      if (height) document.body.style.setProperty('--compose-tools', `${height}px`)
      else document.body.style.removeProperty('--compose-tools')
    })
    observer.observe(footer.current)
    return () => {
      observer.disconnect()
      document.body.style.removeProperty('--compose-tools')
    }
  }, [])
  const tools = useRef<HTMLDivElement>(null)
  const toggles = useRef<NodeListOf<HTMLButtonElement> | null>(null)
  const reminder = REMIND_OPTIONS.find(option => option.value === remind)
  function syncFormatting() {
    if (document.activeElement?.id !== 'cBody' || !toggles.current) return
    for (const button of toggles.current) {
      const cmd = button.dataset.cmd!
      const active = cmd === 'quote' ? document.queryCommandValue('formatBlock') === 'blockquote' : document.queryCommandState(cmd)
      const pressed = String(active)
      if (button.getAttribute('aria-pressed') !== pressed) button.setAttribute('aria-pressed', pressed)
    }
  }
  useEffect(() => {
    toggles.current = tools.current?.querySelectorAll<HTMLButtonElement>('[aria-pressed]') ?? null
    document.addEventListener('selectionchange', syncFormatting)
    return () => document.removeEventListener('selectionchange', syncFormatting)
  }, [])
  function choose(value: string) {
    writeFields({ remind: value })
    onRemind(value)
    hooks()?.onRemindChange?.()
  }
  function reminderMenu(anchor: HTMLElement) {
    hooks()?.openMenu?.(anchor, REMIND_OPTIONS.map(({ value, label }) => ({
      label: label.charAt(0).toUpperCase() + label.slice(1), checked: remind === value, run: () => choose(value),
    })), { title: 'Remind me if no reply', foot: phone ? '' : 'Remind me if no reply' })
  }
  function sendMenu(anchor: HTMLElement) {
    const options = [
      { label: 'Send later…', icon: 'later', key: '⌘⇧↵', run: () => hooks()?.onSendLater?.() },
      { label: 'Remind me if no reply', icon: 'bell', run: () => reminderMenu(anchor) },
    ]
    if (!phone) return hooks()?.openMenu?.(anchor, options, { title: 'Send options' })
    // Focusing a sheet can clear the WebKit selection. Restore it before opening the URL field.
    const body = document.getElementById('cBody')!
    const sel = getSelection()
    const range = sel?.rangeCount && body.contains(sel.anchorNode) ? sel.getRangeAt(0).cloneRange() : null
    hooks()?.openMenu?.(anchor, [
      { label: 'Insert link', icon: 'ext', key: '⌘K', run() {
        body.focus()
        if (range && sel) { sel.removeAllRanges(); sel.addRange(range) }
        hooks()?.onToolbar?.('link')
      } },
      ...options,
      null,
      { label: 'Discard draft', icon: 'trash', danger: true, run: () => hooks()?.onDiscard?.() },
    ], { title: 'More' })
  }
  return <footer className="compose-foot" ref={footer}>
    <select id="cRemind" aria-label="Remind me if no reply" hidden defaultValue="">
      {REMIND_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
    </select>
    {remind && reminder && <span className="chip compose-reminder">
      <Bell aria-hidden="true" />Remind {reminder.label} if no reply
      <IconButton icon={X} label="Remove reminder" onClick={() => choose('')} />
    </span>}
    <LinkBox open={linkOpen} />
    <div className="compose-actions" role="group" aria-label="Message actions">
      {!phone && <div className="send-pair">
        <Send />
        <IconButton icon={ChevronDown} className="btn primary" id="cSendOptions" label="Send options" aria-haspopup="menu"
          aria-expanded={false} onClick={e => sendMenu(e.currentTarget)} />
      </div>}
      <button type="button" className="icon-btn foot-tool" aria-label="Attach files" data-tip="Attach files"
        data-cmd="attach" onMouseDown={keepCaret} onClick={() => hooks()?.onAttach?.()}>
        <Paperclip aria-hidden="true" />{phone && 'Attach'}
      </button>
      <button type="button" className="icon-btn foot-tool" id="cFormat" aria-label="Formatting" data-tip="Formatting"
        aria-expanded={format} aria-controls="cTools" onMouseDown={keepCaret} onClick={() => setFormat(value => !value)}>
        <Type aria-hidden="true" />{phone && 'Format'}
      </button>
      <IconButton icon={Link2} hidden={phone} label="Insert link" shortcut="⌘K" data-cmd="link" aria-expanded={linkOpen} aria-controls="cLinkBox"
        onMouseDown={keepCaret} onClick={() => linkOpen ? hooks()?.onLinkKey?.('Escape', '') : hooks()?.onToolbar?.('link')} />
      <div id="cTools" ref={tools} role="group" aria-label="Formatting" className={format ? 'shown' : ''}>
        {TOOLS.map(tool => <IconButton key={tool.cmd} icon={tool.icon} label={tool.label} shortcut={tool.key}
          data-cmd={tool.cmd} aria-pressed={tool.cmd === 'removeFormat' ? undefined : false} onMouseDown={keepCaret}
          onClick={() => { hooks()?.onToolbar?.(tool.cmd); syncFormatting() }} />)}
      </div>
      <IconButton icon={Trash2} hidden={phone} label="Discard draft" id="cCancel" onClick={() => hooks()?.onDiscard?.()} />
      {phone && <>
        <button type="button" className="icon-btn foot-tool" id="cSendOptions" aria-haspopup="menu" aria-expanded={false}
          onMouseDown={keepCaret} onClick={e => sendMenu(e.currentTarget)}>
          <Ellipsis aria-hidden="true" />More
        </button>
        <Send needsAddress={needsAddress} />
      </>}
    </div>
  </footer>
}

function AgentNote({ note }: { note: DraftNote }) {
  return <aside className="agent-note" aria-label="Draft details">
    <div><strong>Drafted by <bdi>{note.name}</bdi></strong> · {note.when}</div>
    {note.reply && <div>Reply to <bdi>{note.reply}</bdi></div>}
    {note.reason && <div><bdi>{note.name}</bdi>: “<bdi>{note.reason}</bdi>”</div>}
    {!!note.outside.length && <div className="agent-check">Not in this conversation: <bdi>{note.outside.join(', ')}</bdi></div>}
    {!!note.unknown.length && <div className="agent-check">No previous mail to: <bdi>{note.unknown.join(', ')}</bdi></div>}
    {note.bcc && <div className="agent-check">Bcc: <bdi>{note.bcc}</bdi></div>}
    {note.files.map((path, i) => <div key={i}>Attached: <bdi dir="ltr">{path}</bdi></div>)}
  </aside>
}

/** Fields stay mounted and uncontrolled. The bridge, not React state, owns the send payload. */
export function Composer() {
  useAppStyles(shadow())
  const [title, setTitle] = useState('New message')
  const [saved, setSaved] = useState('')
  const [agent, setAgent] = useState<DraftNote | null>(null)
  const [fromOptions, setFromOptions] = useState<SendAsChoice[]>([])
  const [from, setFrom] = useState(0)
  const fromIdx = useRef(0)
  const [multipleAccounts, setMultipleAccounts] = useState(false)
  const [files, setFiles] = useState<Files>({ items: [], total: '', nearLimit: false })
  const [sig, setSig] = useState('')
  const [quote, setQuote] = useState('')
  const [remind, setRemind] = useState('')
  const [linkOpen, setLinkOpen] = useState(false)
  const [copies, setCopies] = useState(false)
  const [showBcc, setShowBcc] = useState(false)
  const [hasRecipient, setHasRecipient] = useState(false)
  const [summary, setSummary] = useState<ReplyRecipients | null>(null)
  const [count, setCount] = useState(0)
  const [reply, setReply] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [phone, setPhone] = useState(() => matchMedia('(max-width: 760px)').matches)
  useEffect(() => {
    const media = matchMedia('(max-width: 760px)')
    const resize = () => setPhone(media.matches)
    media.addEventListener('change', resize)
    return () => media.removeEventListener('change', resize)
  }, [])

  useLayoutEffect(() => {
    shadow()?.host.classList.toggle('compact-reply', reply && !expanded)
  }, [reply, expanded])
  useLayoutEffect(() => {
    const el = fieldEl('cFrom')
    if (el) el.value = String(from)
  }, [from, fromOptions])

  useLayoutEffect(() => {
    // The same mounted shell serves successive messages; reset only on a new one, not an account change.
    shadow()?.querySelectorAll('.compose-workspace, .compose-fields, .compose-page, #cFileList, #cTools')
      .forEach(el => { el.scrollTop = el.scrollLeft = 0 })
  }, [fromOptions])

  function syncRecipients() {
    setHasRecipient(!!(fieldEl('cTo')?.value.trim() || fieldEl('cCc')?.value.trim() || fieldEl('cBcc')?.value.trim()))
    setCount(hooks()?.recipientCount?.() ?? 0)
  }

  function chooseFrom(index: number) {
    fromIdx.current = index
    setFrom(index)
  }

  useLayoutEffect(() => {
    const ui = bridge(), root = shadow()
    if (!ui || !root) return
    const to = root.querySelector<HTMLInputElement>('#cTo')
    const cc = root.querySelector<HTMLInputElement>('#cCc')
    const bcc = root.querySelector<HTMLInputElement>('#cBcc')
    if (to && cc && bcc) hooks()?.onSuggestWire?.({ to, cc, bcc })
    const api: ComposerApi = {
      get: () => readFields(fromIdx.current),
      set(partial) {
        if (partial.fromIdx != null) chooseFrom(partial.fromIdx)
        if (partial.remind != null) setRemind(partial.remind)
        writeFields(partial)
        if (partial.cc != null || partial.bcc != null) setCopies(!!(cc?.value || bcc?.value))
        if (partial.bcc != null) setShowBcc(!!partial.bcc)
        syncRecipients()
      },
      setTitle(value, recipients) {
        setTitle(value)
        setReply(!!recipients)
        setSummary(recipients?.to.length ? recipients : null)
      },
      setSaved,
      setAgent,
      setAtts(items, total, nearLimit) { setFiles({ items, total, nearLimit }) },
      setSig,
      setQuoteNote: setQuote,
      setFromOptions(options, multiple) {
        setFromOptions(options)
        setMultipleAccounts(multiple)
      },
      showLinkBox() {
        const input = fieldEl('cLinkInput')
        if (input) input.value = ''
        flushSync(() => setLinkOpen(true))
      },
      hideLinkBox: () => setLinkOpen(false),
      focus(field) {
        if (field === 'body') return document.getElementById('cBody')?.focus()
        // App calls focus immediately after filling a draft, even if the last reply had hidden rows.
        if (field !== 'link') flushSync(() => {
          setSummary(null)
          if (field === 'cc' || field === 'bcc') setCopies(true)
          if (field === 'bcc') setShowBcc(true)
        })
        fieldEl(FOCUS_ID[field])?.focus()
      },
    }
    ui.composer = api
    window.dispatchEvent(new Event('composer-ready'))
    return () => { if (ui.composer === api) ui.composer = undefined }
  }, [])

  function onField(event: FormEvent<HTMLInputElement>) {
    event.stopPropagation()
    if (event.currentTarget.id !== 'cSubject') syncRecipients()
    hooks()?.onInput?.()
  }
  const collapsed = !!summary && !(phone && copies)
  const summaryLine = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    // Reveal every recipient without moving focus away from the message body.
    const line = summaryLine.current
    if (line && line.scrollWidth > line.clientWidth) setSummary(null)
  }, [collapsed, summary])
  const openAddresses = () => bridge()?.composer?.focus('to')
  const bccVisible = copies && (!phone || showBcc)
  const readOnlyFrom = fromOptions.length < 2
  const saveState = <span className="draft-status" role="status">
    {saved === 'Not saved' ? <><span>{saved}</span><button className="btn quiet" type="button" onClick={() => hooks()?.onRetrySave?.()}>Retry</button></> : saved}
  </span>
  return <div id="mv-composer" onKeyDown={event => {
    // Button activation belongs to the composer, not the conversation underneath it.
    if (!event.metaKey && !event.ctrlKey && event.key !== 'Escape' && (event.target as Element).closest('button')) event.stopPropagation()
  }}>
    <header className="compose-head">
      {phone && <button type="button" className="btn quiet" id="cClose" data-tip="Save and close" data-key="Esc" onClick={() => hooks()?.onClose?.()}>Close</button>}
      <div className="compose-heading">
        <h2>{reply ? replyTitle(count) : title}</h2>
        {saveState}
      </div>
      {!phone && <>
        {reply && <IconButton icon={expanded ? Minimize2 : Maximize2} label={expanded ? 'Collapse' : 'Expand'} aria-expanded={expanded} onClick={() => setExpanded(value => !value)} />}
        <IconButton icon={X} label="Save and close" shortcut="Esc" id="cClose" onClick={() => hooks()?.onClose?.()} />
      </>}
    </header>
    <div className="compose-workspace">
    <div className="compose-fields">
      {agent && <AgentNote note={agent} />}
      <div className="compose-field compose-from" hidden={readOnlyFrom && !multipleAccounts}>
        <label htmlFor="cFrom">From</label>
        <span className="account-mark" aria-hidden="true" style={{ backgroundColor: fromOptions[from]?.color }} />
        <bdi aria-hidden={!readOnlyFrom}>{fromOptions[from]?.email}</bdi>
        <select id="cFrom" hidden={readOnlyFrom} defaultValue="0" onChange={e => {
          chooseFrom(Number(e.target.value))
          hooks()?.onFromChange?.()
        }}>
          {fromOptions.map(o => <option key={o.value} value={o.value}>{sendAsLabel(o.name, o.email)}</option>)}
        </select>
        {!readOnlyFrom && <ChevronDown aria-hidden="true" />}
      </div>
      {collapsed && summary && <button className="btn quiet compose-summary" type="button"
        aria-expanded="false" aria-controls="cAddresses" onFocus={openAddresses} onClick={openAddresses}>
        <span ref={summaryLine}>{recipientLine(summary)}</span>
        <ChevronDown aria-hidden="true" />
      </button>}
      <div id="cAddresses" hidden={collapsed}>
        <Field id="cTo" label="To" onInput={onField}>
          {phone && !hasRecipient && <span id="cRecipientHint" className="hint">Add a recipient</span>}
          <button type="button" className="btn quiet" hidden={bccVisible} id="cCopies" aria-expanded={bccVisible}
            aria-controls={copies ? 'cBcc' : 'cCc cBcc'} onClick={() => bridge()?.composer?.focus(copies ? 'bcc' : 'cc')}>
            {copies ? 'Bcc' : 'Cc Bcc'}
          </button>
        </Field>
        <Field id="cCc" label="Cc" hidden={!copies} onInput={onField} />
        <Field id="cBcc" label="Bcc" hidden={!bccVisible} onInput={onField} />
        <Field id="cSubject" label="Subject" onInput={onField} />
      </div>
    </div>
    <div className="compose-page" onClick={e => {
      if (e.target === e.currentTarget || ((e.target as Element).closest('.compose-signature, .compose-quote') && getSelection()?.isCollapsed)) {
        document.getElementById('cBody')?.focus()
      }
    }}>
      {/* WebKit selection and execCommand require #cBody in the light DOM. */}
      <slot name="body" />
      {sig && <div dir="auto" className="compose-signature" dangerouslySetInnerHTML={{ __html: sig }} />}
      {quote && <p dir="ltr" className="compose-quote"><Quote aria-hidden="true" />{quote}</p>}
    </div>
    </div>
    {!!files.items.length && <Attachments {...files} phone={phone} />}
    <Actions phone={phone} remind={remind} onRemind={setRemind} linkOpen={linkOpen} needsAddress={!hasRecipient} />
    <div id="cDrop"><Paperclip aria-hidden="true" />Drop files to attach</div>
  </div>
}
