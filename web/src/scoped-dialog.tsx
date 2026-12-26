import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
  MenuPortal,
  Button,
} from './ui'
import { Dialog as DialogPrimitive } from '@base-ui/react/dialog'
import { Menu as MenuPrimitive } from '@base-ui/react/menu'
import { Popover as PopoverPrimitive } from '@base-ui/react/popover'
import { cn } from 'cn'
import { XIcon } from 'lucide-react'
import type { ReactNode } from 'react'

// Pass the shadow root's container to each portal. A portal on document.body
// would land outside the scoped stylesheet.
const DIALOG_CONTENT =
  'fixed top-1/2 left-1/2 z-50 grid w-full max-w-[calc(100%-2rem)] grid-cols-[minmax(0,1fr)] max-h-[calc(var(--vvh,100dvh)-2rem-env(safe-area-inset-top)-env(safe-area-inset-bottom))] overflow-y-auto -translate-x-1/2 -translate-y-1/2 gap-4 rounded-xl bg-popover p-4 text-sm text-popover-foreground ring-1 ring-foreground/10 duration-100 outline-none sm:max-w-sm data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95'

const MENU_CONTENT =
  'z-50 max-h-(--available-height) min-w-32 origin-(--transform-origin) overflow-x-hidden overflow-y-auto rounded-lg bg-popover p-1 text-popover-foreground shadow-md ring-1 ring-foreground/10 outline-none data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95'

const POPOVER_CONTENT =
  'z-50 flex w-72 origin-(--transform-origin) flex-col gap-2.5 rounded-lg bg-popover p-2.5 text-sm text-popover-foreground shadow-md ring-1 ring-foreground/10 outline-hidden duration-100 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95'

export function ScopedDialog({
  open,
  onOpenChange,
  container,
  title,
  description,
  children,
  className,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  container: HTMLElement | null
  title: string
  description?: string
  children: ReactNode
  className?: string
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPortal container={container}>
        <DialogOverlay />
        <DialogPrimitive.Popup
          data-slot="dialog-content"
          className={cn(DIALOG_CONTENT, 'sm:max-w-lg', className)}
          initialFocus={false}
        >
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            {description ? <DialogDescription className="sr-only">{description}</DialogDescription> : null}
          </DialogHeader>
          {children}
          <DialogPrimitive.Close
            data-slot="dialog-close"
            render={<Button variant="ghost" className="absolute top-2 right-2" size="icon-sm" />}
          >
            <XIcon />
            <span className="sr-only">Close</span>
          </DialogPrimitive.Close>
        </DialogPrimitive.Popup>
      </DialogPortal>
    </Dialog>
  )
}

/** Menu popup kept in the shadow root. Not on the mail screen yet; the proof opens it. */
export function ScopedMenu({
  open,
  container,
  children,
}: {
  open: boolean
  container: HTMLElement | null
  children: ReactNode
}) {
  return (
    <MenuPrimitive.Root open={open}>
      <MenuPortal container={container}>
        <MenuPrimitive.Positioner className="isolate z-50 outline-none" align="start" side="bottom" sideOffset={4}>
          <MenuPrimitive.Popup data-slot="menu-content" className={MENU_CONTENT}>
            {children}
          </MenuPrimitive.Popup>
        </MenuPrimitive.Positioner>
      </MenuPortal>
    </MenuPrimitive.Root>
  )
}

type PopoverAnchor = Element | { getBoundingClientRect: () => DOMRect } | null

/** Popover popup kept in the shadow root. The proof opens it with no anchor. */
export function ScopedPopover({
  open,
  container,
  children,
  anchor,
  className,
}: {
  open: boolean
  container: HTMLElement | null
  children: ReactNode
  /** Range rect, or omitted (the proof). */
  anchor?: PopoverAnchor
  className?: string
}) {
  return (
    <PopoverPrimitive.Root open={open}>
      <PopoverPrimitive.Portal container={container}>
        <PopoverPrimitive.Positioner
          className="isolate z-50"
          align="start"
          side="bottom"
          sideOffset={6}
          anchor={anchor ?? undefined}
        >
          <PopoverPrimitive.Popup
            data-slot="popover-content"
            className={cn(POPOVER_CONTENT, 'pointer-events-auto w-64', className)}
            initialFocus={false}
          >
            {children}
          </PopoverPrimitive.Popup>
        </PopoverPrimitive.Positioner>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  )
}
