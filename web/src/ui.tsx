import { Button as BaseButton } from '@base-ui/react/button'
import { Dialog as BaseDialog } from '@base-ui/react/dialog'
import { Menu } from '@base-ui/react/menu'
import { cva, type VariantProps } from 'class-variance-authority'
import { cn } from 'cn'
import { useLayoutEffect, type ComponentProps, type ReactNode } from 'react'

const button = cva('inline-flex shrink-0 items-center justify-center gap-1 whitespace-nowrap font-medium select-none disabled:opacity-50', {
  variants: {
    variant: {
      default: 'bg-primary text-primary-foreground',
      outline: 'border border-border bg-input/30 hover:bg-accent',
      ghost: 'hover:bg-accent hover:text-accent-foreground',
    },
    size: {
      default: 'h-8 px-2.5 text-sm',
      xs: 'h-6 px-2 text-xs',
      'icon-sm': 'size-7 [&_svg]:size-4',
    },
  },
  defaultVariants: { variant: 'default', size: 'default' },
})

type ButtonProps = Omit<ComponentProps<typeof BaseButton>, 'className'> & VariantProps<typeof button> & { className?: string }

export function Button({ className, variant, size, ...props }: ButtonProps) {
  return <BaseButton data-slot="button" className={cn(button({ variant, size }), className)} {...props} />
}

export function Input({ className, ...props }: ComponentProps<'input'>) {
  return (
    <input
      data-slot="input"
      className={cn('h-8 w-full min-w-0 border border-input bg-input/30 px-2.5 text-sm placeholder:text-muted-foreground', className)}
      {...props}
    />
  )
}

/** Shadow boundaries block document selectors. Reuse the cached controls sheet, not a second button theme. */
export function useAppStyles(root: ShadowRoot | null) {
  useLayoutEffect(() => {
    const link = document.querySelector('link[rel="stylesheet"][href="app.css"]')
    if (!root || !link) return
    const sheet = link.cloneNode()
    root.prepend(sheet)
    return () => { root.removeChild(sheet) }
  }, [root])
}

export function Kbd({ className, ...props }: ComponentProps<'kbd'>) {
  return <kbd className={cn('inline-flex h-5 min-w-5 items-center justify-center px-1 text-muted-foreground', className)} {...props} />
}

export function EmptyState({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="py-6 text-center text-sm">
      <p className="font-medium">{title}</p>
      <p className="text-muted-foreground">{children}</p>
    </div>
  )
}

export function List(props: ComponentProps<'ul'>) {
  return <ul data-slot="list" {...props} />
}

export function ListRow({ className, interactive, ...props }: ComponentProps<'li'> & { interactive?: boolean }) {
  return (
    <li
      data-slot="list-row"
      className={cn('flex min-h-7 items-center gap-2 px-2 text-sm', interactive && 'cursor-pointer select-none hover:bg-accent', className)}
      {...props}
    />
  )
}

export function ListRowText({ primary }: { primary: ReactNode }) {
  return <span className="min-w-0 flex-1 truncate">{primary}</span>
}

export const Dialog = BaseDialog.Root
export const DialogPortal = BaseDialog.Portal
export const DialogDescription = BaseDialog.Description
export const MenuPortal = Menu.Portal

export function DialogOverlay() {
  return <BaseDialog.Backdrop data-slot="dialog-overlay" className="fixed inset-0 z-50 bg-overlay" />
}

export function DialogHeader({ children }: { children: ReactNode }) {
  return <div className="pr-10">{children}</div>
}

export function DialogTitle({ children }: { children: ReactNode }) {
  return <BaseDialog.Title data-slot="dialog-title" className="text-base font-medium">{children}</BaseDialog.Title>
}
