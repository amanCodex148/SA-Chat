import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { MoreVertical } from 'lucide-react'

export type OverflowMenuItem = {
  id: string
  label: string
  icon: ReactNode
  danger?: boolean
  disabled?: boolean
  dividerBefore?: boolean
  onSelect: () => void
}

type OverflowMenuProps = {
  triggerLabel: string
  menuLabel: string
  triggerClassName?: string
  items: OverflowMenuItem[]
  disabled?: boolean
}

export function OverflowMenu({
  triggerLabel,
  menuLabel,
  triggerClassName = '',
  items,
  disabled = false,
}: OverflowMenuProps) {
  const triggerId = useId()
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const [open, setOpen] = useState(false)
  const [position, setPosition] = useState<{ left: number; top: number }>({ left: 12, top: 12 })

  const closeMenu = useCallback((restoreFocus = false) => {
    setOpen(false)
    if (restoreFocus) {
      window.requestAnimationFrame(() => triggerRef.current?.focus())
    }
  }, [])

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current
    if (!trigger) return
    const rect = trigger.getBoundingClientRect()
    const menuWidth = menuRef.current?.offsetWidth || 216
    const separatorCount = items.filter((item) => item.dividerBefore).length
    const menuHeight = menuRef.current?.offsetHeight || Math.max(48, items.length * 42 + separatorCount * 9 + 12)
    const margin = 12
    const left = Math.max(margin, Math.min(rect.right - menuWidth, window.innerWidth - menuWidth - margin))
    const fitsBelow = rect.bottom + 6 + menuHeight <= window.innerHeight - margin
    const top = fitsBelow
      ? Math.max(margin, rect.bottom + 6)
      : Math.max(margin, rect.top - menuHeight - 6)
    setPosition({ left, top })
  }, [items])

  useLayoutEffect(() => {
    if (!open) return
    updatePosition()
    const raf = window.requestAnimationFrame(() => {
      updatePosition()
      menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus()
    })
    return () => window.cancelAnimationFrame(raf)
  }, [open, updatePosition])

  useEffect(() => {
    if (!open) return
    const onResizeOrScroll = () => updatePosition()
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        closeMenu(true)
      }
    }
    window.addEventListener('resize', onResizeOrScroll)
    window.addEventListener('scroll', onResizeOrScroll, true)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('resize', onResizeOrScroll)
      window.removeEventListener('scroll', onResizeOrScroll, true)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [open, updatePosition, closeMenu])

  const handleMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const buttons = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [])
    if (!buttons.length) return
    const currentIndex = buttons.indexOf(document.activeElement as HTMLButtonElement)
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      buttons[(currentIndex + 1 + buttons.length) % buttons.length]?.focus()
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      buttons[(currentIndex - 1 + buttons.length) % buttons.length]?.focus()
    } else if (event.key === 'Home') {
      event.preventDefault()
      buttons[0]?.focus()
    } else if (event.key === 'End') {
      event.preventDefault()
      buttons[buttons.length - 1]?.focus()
    } else if (event.key === 'Tab') {
      closeMenu(false)
    }
  }

  return (
    <>
      <button
        ref={triggerRef}
        id={triggerId}
        type="button"
        className={`overflow-menu-trigger ${triggerClassName}`.trim()}
        aria-label={triggerLabel}
        title={triggerLabel}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={(event) => {
          event.stopPropagation()
          setOpen((current) => !current)
        }}
      >
        <MoreVertical size={18}/>
      </button>
      {open && createPortal(
        <div
          className="overflow-menu-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            event.preventDefault()
            event.stopPropagation()
            closeMenu(true)
          }}
        >
          <div
            ref={menuRef}
            className="overflow-menu-popover"
            role="menu"
            aria-label={menuLabel}
            aria-labelledby={triggerId}
            style={{ left: position.left, top: position.top }}
            onMouseDown={(event) => event.stopPropagation()}
            onClick={(event) => event.stopPropagation()}
            onKeyDown={handleMenuKeyDown}
          >
            {items.map((item) => (
              <Fragment key={item.id}>
                {item.dividerBefore && <div className="overflow-menu-separator" role="separator" />}
                <button
                  type="button"
                  role="menuitem"
                  className={`overflow-menu-item ${item.danger ? 'is-danger' : ''}`}
                  disabled={item.disabled}
                  onClick={(event) => {
                    event.stopPropagation()
                    closeMenu(false)
                    item.onSelect()
                  }}
                >
                  <span className="overflow-menu-icon" aria-hidden="true">{item.icon}</span>
                  <span>{item.label}</span>
                </button>
              </Fragment>
            ))}
          </div>
        </div>,
        document.body,
      )}
    </>
  )
}
