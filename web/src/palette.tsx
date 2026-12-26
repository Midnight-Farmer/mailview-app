import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { bridge, shortcutKeys, type MailviewCommand } from './mailview'
import { rankActions } from './palette-rank'

type PaletteProps = {
  open: boolean
  container: HTMLElement | null
  onOpenChange: (open: boolean) => void
}

function match(label: string, query: string) {
  const q = query.trim().toLowerCase()
  if (!q) return label
  const start = label.toLowerCase().indexOf(q)
  if (start < 0) return label
  return <>{label.slice(0, start)}<mark>{label.slice(start, start + q.length)}</mark>{label.slice(start + q.length)}</>
}

export function Palette({ open, container, onOpenChange }: PaletteProps) {
  // Unmount on close so each visit starts with a fresh snapshot of the current conversation.
  return open && container ? createPortal(<Commands close={() => onOpenChange(false)} />, container) : null
}

// A shadow root cannot resolve the page's CSS or <use> targets. Share the
// same cached sheets and sprite once rather than duplicating control styles.
function mountPaletteAssets(el: HTMLElement) {
  const root = el.getRootNode() as ShadowRoot
  if (root.querySelector('#i-search')) return
  for (const source of document.querySelectorAll('link[href="app.css"], link[href="css/overlays.css"], body > svg[aria-hidden="true"]')) {
    root.append(source.cloneNode(true))
  }
}

function Commands({ close }: { close: () => void }) {
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)
  const [commands] = useState(() => bridge()?.commands() ?? [])
  const dialog = useRef<HTMLDialogElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLUListElement>(null)
  const closeButton = useRef<HTMLButtonElement>(null)
  const items = useMemo(() => rankActions(commands, query), [commands, query])
  const selected = Math.min(index, Math.max(0, items.length - 1))

  useLayoutEffect(() => {
    const el = dialog.current!
    const button = closeButton.current!
    mountPaletteAssets(el)
    bridge()?.dragSheet?.(el, () => button.click())
    el.showModal()
    input.current!.focus({ preventScroll: true })
    return () => el.close()
  }, [])
  useLayoutEffect(() => {
    list.current?.querySelector('[data-selected="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [selected, items])

  function run(command?: MailviewCommand) {
    if (!command) return
    close()
    // Let the dialog return focus before running an action that may open a new window.
    window.setTimeout(() => command.run(), 0)
  }
  function onKeyDown(e: React.KeyboardEvent) {
    e.stopPropagation()
    if (e.nativeEvent.isComposing) return
    const mod = e.metaKey || e.ctrlKey
    if (e.key === 'Escape' || (mod && !e.altKey && e.key.toLowerCase() === (e.shiftKey ? 'p' : 'k'))) {
      e.preventDefault()
      close()
    } else if (e.key === 'Tab') {
      e.preventDefault()
      if (e.target === input.current) closeButton.current?.focus()
      else input.current?.focus()
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      input.current?.focus()
      setIndex(Math.max(0, Math.min(selected + (e.key === 'ArrowDown' ? 1 : -1), items.length - 1)))
    } else if (e.key === 'Enter' && e.target === input.current) {
      e.preventDefault()
      run(items[selected])
    }
  }
  return (
    <dialog id="paletteRoot" className="dialog" ref={dialog} aria-labelledby="paletteTitle" onKeyDown={onKeyDown}
      onCancel={e => { e.preventDefault(); close() }}
      onClick={e => { if (e.target === dialog.current) close() }}>
      <div className="sheet-head">
        <strong id="paletteTitle">Commands</strong>
        <button className="btn quiet" data-tip="Close" data-key="Esc" ref={closeButton} onClick={close}>Close</button>
      </div>
      <div className="pick-search">
        <input className="field" ref={input} value={query} spellCheck={false} autoComplete="off"
          role="combobox" aria-autocomplete="list" aria-expanded="true" aria-label="Type a command"
          placeholder="Search commands, accounts and people" aria-controls="mv-commands"
          aria-activedescendant={items[selected] ? `mv-cmd-${items[selected].id}` : undefined}
          onChange={e => { setQuery(e.target.value); setIndex(0) }} />
      </div>
      <ul id="mv-commands" role="listbox" aria-label="Commands" ref={list}>
        {!items.length && <li className="hint" role="presentation">No matching commands. Try another word.</li>}
        {items.map((command, i) => (
          <li key={command.id} role="presentation">
            {command.group !== items[i - 1]?.group && <div className="sec">{command.group}</div>}
            <button type="button" tabIndex={-1} className="menu-item" role="option" aria-selected={i === selected}
              id={`mv-cmd-${command.id}`} data-selected={i === selected}
              onPointerMove={e => { if (e.pointerType === 'mouse' && selected !== i) setIndex(i) }}
              onMouseDown={e => e.preventDefault()} onClick={() => run(command)}>
              <svg aria-hidden="true"><use href={`#i-${command.icon ?? 'search'}`} /></svg>
              <span className="menu-text">{match(command.label, query)}</span>
              {shortcutKeys(command.shortcut).map((key, n) => <kbd className="kbd" key={n}>{key}</kbd>)}
            </button>
          </li>
        ))}
      </ul>
    </dialog>
  )
}
