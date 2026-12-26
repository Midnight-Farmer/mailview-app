import { createRoot, type Root } from 'react-dom/client'
import { useEffect, useState, type ReactNode } from 'react'
import css from './styles.css?inline'
import { Composer } from './composer'
import { GrammarPopover, closeGrammar, grammarIsOpen, openGrammar } from './grammar-popover'
import { Palette } from './palette'
import { ScopedMenu, ScopedPopover } from './scoped-dialog'
import { bridge } from './mailview'

const HOST_ID = 'mv-react'

let open = false
let closing = false
const listeners = new Set<(open: boolean) => void>()

function emit() {
  for (const fn of listeners) fn(open)
}

/** True while the palette should eat mail shortcuts, including the key that closed it. */
export function paletteOpen(): boolean {
  return open || closing
}

export function setPaletteOpen(next: boolean) {
  if (next) {
    closing = false
    open = true
    const host = document.getElementById(HOST_ID)
    if (host) host.style.pointerEvents = 'auto'
    emit()
    return
  }
  if (!open && !closing) return
  open = false
  closing = true
  emit()
  // Stay "open" for mail shortcuts until this key event has finished bubbling.
  queueMicrotask(() => {
    closing = false
    const host = document.getElementById(HOST_ID)
    if (host) host.style.pointerEvents = 'none'
  })
}

function togglePalette() {
  setPaletteOpen(!paletteOpen())
}

function Screen() {
  const [isOpen, setOpen] = useState(paletteOpen())
  const [night, setNight] = useState(() => bridge()?.isNight() ?? true)
  const [portal, setPortal] = useState<HTMLElement | null>(null)
  const proof = new URLSearchParams(location.search).has('mv-proof')

  useEffect(() => {
    listeners.add(setOpen)
    return () => {
      listeners.delete(setOpen)
    }
  }, [])
  useEffect(() => bridge()?.onTheme(setNight), [])

  return (
    <div data-theme={night ? 'dark' : 'light'} className="font-sans text-foreground antialiased">
      {/* Portals mount here, under the theme, so token variables apply and styles stay in the shadow root. */}
      <div
        id="mv-portal"
        ref={node => {
          if (node) setPortal(node)
        }}
      />
      {portal ? (
        <>
          <Palette open={isOpen} container={portal} onOpenChange={setPaletteOpen} />
          <GrammarPopover container={portal} />
          {proof ? (
            <>
              <ScopedMenu open container={portal}>
                <div className="px-2 py-1 text-sm">Menu portal</div>
              </ScopedMenu>
              <ScopedPopover open container={portal}>
                <div className="text-sm">Popover portal</div>
              </ScopedPopover>
            </>
          ) : null}
        </>
      ) : null}
    </div>
  )
}

function mountShadow(host: HTMLElement, mountId: string, node: ReactNode) {
  if (host.shadowRoot) return
  const shadow = host.attachShadow({ mode: 'open' })
  const style = document.createElement('style')
  style.textContent = css
  const mountPoint = document.createElement('div')
  mountPoint.id = mountId
  shadow.append(style, mountPoint)
  const root: Root = createRoot(mountPoint)
  root.render(node)
}

function mount() {
  const host = document.getElementById(HOST_ID)
  if (host && !host.shadowRoot) {
    host.style.pointerEvents = 'none'
    mountShadow(host, 'mv-ui', <Screen />)
  }
  const composer = document.getElementById('composer')
  if (composer) mountShadow(composer, 'mv-composer-root', <Composer />)
}

function installBridge() {
  const ui = (window.mailview = window.mailview || {
    commands: () => [],
    isNight: () => document.documentElement.dataset.theme !== 'light',
    onTheme: fn => {
      fn(document.documentElement.dataset.theme !== 'light')
      return () => {}
    },
  })
  ui.togglePalette = togglePalette
  ui.paletteOpen = paletteOpen
  ui.closePalette = () => setPaletteOpen(false)
  ui.grammar = {
    open: openGrammar,
    close: closeGrammar,
    isOpen: grammarIsOpen,
  }
}

installBridge()
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', mount, { once: true })
} else {
  mount()
}
