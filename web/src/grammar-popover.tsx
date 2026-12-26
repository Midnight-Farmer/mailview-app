import { useEffect, useState } from 'react'
import { ScopedPopover } from './scoped-dialog'
import { bridge, type GrammarLint, type GrammarOpen } from './mailview'
import { useAppStyles } from './ui'

const listeners = new Set<(state: GrammarOpen | null) => void>()
let state: GrammarOpen | null = null
let sheet = false

function kindLabel(kind: string) {
  if (kind === 'spelling') return 'Spelling'
  if (kind === 'style') return 'Style'
  return 'Grammar'
}

function choices(lint: GrammarLint) {
  return [
    ...lint.suggestions.map(text => ({ label: text || 'Delete', run: () => bridge()?.grammarHooks?.replace(text) })),
    { label: 'Ignore', run: () => bridge()?.grammarHooks?.ignore() },
    { label: 'Add to dictionary', run: () => bridge()?.grammarHooks?.add() },
  ]
}

export function openGrammar(next: GrammarOpen) {
  closeGrammar()
  state = next
  const body = document.getElementById('cBody'), controls = bridge()?.composerHooks
  if (matchMedia('(max-width: 760px)').matches && body && controls?.openMenu) {
    sheet = true
    const actions = choices(next.lint)
    // A sheet takes focus from the editor. Preserve numbered picks on a hardware keyboard.
    const pick = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey || !/^[1-5]$/.test(event.key)) return
      const index = Number(event.key) - 1
      if (index >= next.lint.suggestions.length) return
      event.preventDefault()
      event.stopPropagation()
      actions[index].run()
    }
    if (next.viaKeys) window.addEventListener('keydown', pick, true)
    controls.openMenu(body, actions, {
      title: kindLabel(next.lint.kind), foot: next.lint.message,
      onClose() {
        window.removeEventListener('keydown', pick, true)
        sheet = false
        state = null
      },
    })
    return
  }
  for (const fn of listeners) fn(next)
}

export function closeGrammar() {
  if (!state) return
  state = null
  if (sheet) bridge()?.composerHooks?.closeMenu?.()
  else for (const fn of listeners) fn(null)
}

export function grammarIsOpen() {
  return !!state
}

/** Keep focus in the editor for typing and keyboard picks. The portal escapes its scrollport. */
export function GrammarPopover({ container }: { container: HTMLElement | null }) {
  const [current, setCurrent] = useState(sheet ? null : state)
  const root = container?.getRootNode()
  useAppStyles(current && root instanceof ShadowRoot ? root : null)
  useEffect(() => {
    listeners.add(setCurrent)
    return () => { listeners.delete(setCurrent) }
  }, [])

  useEffect(() => {
    if (!current || !container) return
    const outside = (e: PointerEvent) => {
      if (!e.composedPath().includes(container)) closeGrammar()
    }
    const navigate = (e: KeyboardEvent) => {
      if (!current.viaKeys) return
      const rows = Array.from(container.querySelectorAll<HTMLButtonElement>('.grammar-menu button'))
      const index = rows.findIndex(row => row.matches(':focus'))
      // Once an arrow moved the focus here, the editor no longer hears Escape and the numbers.
      if (index >= 0 && !e.metaKey && !e.ctrlKey && !e.altKey && (e.key === 'Escape' || /^[1-5]$/.test(e.key))) {
        e.preventDefault()
        e.stopPropagation()
        if (e.key !== 'Escape') { if (+e.key <= current.lint.suggestions.length) rows[+e.key - 1].click(); return }
        closeGrammar()
        document.querySelector<HTMLElement>('#cBody')?.focus()
        return
      }
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
      const next = e.key === 'ArrowDown' ? index + 1 : (index < 0 ? -1 : index - 1)
      rows[(next + rows.length) % rows.length]?.focus()
      e.preventDefault()
      e.stopPropagation()
    }
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('keydown', navigate, true)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('keydown', navigate, true)
    }
  }, [current, container])

  if (!current) return null
  const { lint, x, y, width, height } = current
  const anchor = { getBoundingClientRect: () => new DOMRect(x, y - height, Math.max(width, 1), height) }
  return <ScopedPopover open container={container} anchor={anchor} className="grammar-menu">
    <div className="grammar-caption"><strong>{kindLabel(lint.kind)}</strong><p>{lint.message}</p></div>
    <div role="group" aria-label="Suggestions" onKeyDown={e => {
      if (e.key === 'Enter' || e.key === ' ') e.stopPropagation()
    }}>
      {choices(lint).map(({ label, run }, i) => (
        <button key={i} type="button" className="menu-item" onMouseDown={e => e.preventDefault()} onClick={run}>
          <span className="menu-text">{label}</span>
          {current.viaKeys && i < Math.min(5, lint.suggestions.length) && <kbd className="kbd">{i + 1}</kbd>}
        </button>
      ))}
    </div>
  </ScopedPopover>
}
