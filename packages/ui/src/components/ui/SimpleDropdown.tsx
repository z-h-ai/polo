import * as React from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import * as ReactDOM from 'react-dom'
import { cn } from '../../lib/utils'
import { useRegisterBodyLayer } from '../../context/body-layer-scope'

/**
 * SimpleDropdown - A lightweight dropdown menu without external dependencies
 *
 * Features:
 * - Click-outside detection
 * - Portal rendering for proper stacking
 * - Keyboard: Enter / Space / ArrowDown on the trigger OPEN the menu and move
 *   focus into the first item (U4a r1 M1 — the trigger wrapper listens for
 *   them); Escape closes and returns focus to the trigger; inside the menu
 *   ArrowUp/ArrowDown move both highlight and focus, Enter activates
 * - Position-aware (flips if near edge)
 */

/**
 * Actions live in a STABLE context value so an item's ref callbacks never
 * change identity — the highlight value rides a SECOND context. They used to
 * travel together: every highlight change re-created all item ref callbacks,
 * React detached and re-attached every ref, and the unregister pass reset the
 * highlight back to the first item — keyboard navigation could never leave
 * item #1 (U4a r1 M1).
 */
interface SimpleDropdownContextValue {
  close: () => void
  setHighlightedId: (id: string) => void
  setItemRef: (id: string, el: HTMLButtonElement | null) => void
}

const SimpleDropdownContext = React.createContext<SimpleDropdownContextValue | null>(null)

const SimpleDropdownHighlightContext = React.createContext<string | null>(null)

export interface SimpleDropdownItemProps {
  /** Click handler */
  onClick: (e?: React.MouseEvent) => void
  /** Item content */
  children: React.ReactNode
  /** Optional icon (rendered before label) */
  icon?: React.ReactNode
  /** Destructive variant - red text */
  variant?: 'default' | 'destructive'
  /** Additional className */
  className?: string
  /** Optional ref callback to access the underlying button */
  buttonRef?: (el: HTMLButtonElement | null) => void
  /** Optional hover callback */
  onMouseEnter?: (e: React.MouseEvent<HTMLButtonElement>) => void
}

export function SimpleDropdownItem({
  onClick,
  children,
  icon,
  variant = 'default',
  className,
  buttonRef,
  onMouseEnter,
}: SimpleDropdownItemProps) {
  const dropdownCtx = React.useContext(SimpleDropdownContext)
  const highlightedId = React.useContext(SimpleDropdownHighlightContext)
  const itemId = React.useId()

  const setCombinedRef = React.useCallback((el: HTMLButtonElement | null) => {
    buttonRef?.(el)
    dropdownCtx?.setItemRef(itemId, el)
  }, [buttonRef, dropdownCtx, itemId])

  const handleClick = React.useCallback((e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation()
    onClick(e)
    dropdownCtx?.close()
  }, [onClick, dropdownCtx])

  const handleMouseEnter = React.useCallback((e: React.MouseEvent<HTMLButtonElement>) => {
    dropdownCtx?.setHighlightedId(itemId)
    onMouseEnter?.(e)
  }, [dropdownCtx, itemId, onMouseEnter])

  const isHighlighted = highlightedId === itemId

  return (
    <button
      ref={setCombinedRef}
      type="button"
      data-simple-dropdown-item="true"
      onClick={handleClick}
      onMouseEnter={handleMouseEnter}
      onFocus={() => dropdownCtx?.setHighlightedId(itemId)}
      className={cn(
        'flex items-center gap-2 w-full px-2.5 py-1.5 text-left text-[14px] rounded-[4px]',
        'hover:bg-foreground/[0.05] focus:bg-foreground/[0.05] focus:outline-none',
        'transition-colors',
        isHighlighted && 'bg-foreground/[0.05]',
        variant === 'destructive' && 'text-destructive hover:text-destructive',
        className
      )}
    >
      {icon && (
        <span className="w-3.5 h-3.5 flex items-center justify-center shrink-0 [&>svg]:w-3.5 [&>svg]:h-3.5">
          {icon}
        </span>
      )}
      <span className="flex-1">{children}</span>
    </button>
  )
}

export interface SimpleDropdownProps {
  /** Trigger element */
  trigger: React.ReactNode
  /** Menu items */
  children: React.ReactNode
  /** Alignment relative to trigger */
  align?: 'start' | 'end'
  /** Additional className for the menu */
  className?: string
  /** Whether the dropdown is disabled */
  disabled?: boolean
  /** Callback when open state changes */
  onOpenChange?: (open: boolean) => void
  /** Enable built-in ArrowUp/ArrowDown/Enter keyboard navigation (default: true) */
  keyboardNavigation?: boolean
}

export function SimpleDropdown({
  trigger,
  children,
  align = 'end',
  className,
  disabled = false,
  onOpenChange,
  keyboardNavigation = true,
}: SimpleDropdownProps) {
  const [isOpen, setIsOpen] = useState(false)
  const [highlightedId, setHighlightedId] = useState<string | null>(null)

  // Notify parent of open state changes
  const setIsOpenWithCallback = useCallback((open: boolean | ((prev: boolean) => boolean)) => {
    setIsOpen(prev => {
      const newValue = typeof open === 'function' ? open(prev) : open
      if (newValue !== prev) {
        onOpenChange?.(newValue)
      }
      return newValue
    })
  }, [onOpenChange])

  const [position, setPosition] = useState<{ top: number; left: number } | null>(null)
  const triggerRef = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)

  // Item registry (supports nested SimpleDropdownItem usage)
  const itemRefs = useRef(new Map<string, HTMLButtonElement>())
  const itemOrder = useRef<string[]>([])

  const getNavigableIds = useCallback(() => {
    return itemOrder.current.filter((id) => itemRefs.current.has(id))
  }, [])

  // Deliberately NOT dependent on highlightedId (functional updates only) —
  // a changing setItemRef identity would detach/reattach every item's ref on
  // each highlight change and reset keyboard navigation to item #1.
  const setItemRef = useCallback((id: string, el: HTMLButtonElement | null) => {
    if (el) {
      itemRefs.current.set(id, el)
      if (!itemOrder.current.includes(id)) itemOrder.current.push(id)
      setHighlightedId(prev => prev ?? id)
      return
    }

    itemRefs.current.delete(id)
    itemOrder.current = itemOrder.current.filter(existingId => existingId !== id)

    setHighlightedId((prev) => {
      if (prev !== id) return prev
      const nextIds = getNavigableIds()
      return nextIds[0] ?? null
    })
  }, [getNavigableIds])

  // Single copy of the open-position math (r2 R9: it used to live in three
  // places — toggle, keyboard-open, resize-update — and could drift).
  const computeMenuPosition = useCallback(() => {
    if (!triggerRef.current) return null
    const rect = triggerRef.current.getBoundingClientRect()
    const menuWidth = 160 // Approximate menu width
    let left = align === 'end' ? rect.right - menuWidth : rect.left
    const top = rect.bottom + 4
    // Keep menu within viewport
    if (left < 8) left = 8
    if (left + menuWidth > window.innerWidth - 8) {
      left = window.innerWidth - menuWidth - 8
    }
    return { top, left }
  }, [align])

  const updatePosition = useCallback(() => {
    const next = computeMenuPosition()
    if (next) setPosition(next)
  }, [computeMenuPosition])

  const handleToggle = useCallback((e: React.MouseEvent) => {
    e.stopPropagation()
    if (disabled) return

    if (!isOpen) {
      // Calculate position before opening to prevent animation from wrong position
      const next = computeMenuPosition()
      if (next) setPosition(next)
      // The Space branch armed a keyboard open and lets the native click
      // drive the toggle (r2 R9): consume the arm HERE, on the click it
      // belongs to — not on whatever click happens to come next.
      if (pendingSpaceOpenRef.current) {
        pendingSpaceOpenRef.current = false
        keyboardOpenRef.current = true
      }
    }
    setIsOpenWithCallback(prev => !prev)
  }, [disabled, isOpen, computeMenuPosition, setIsOpenWithCallback])

  const handleClose = useCallback(() => {
    setIsOpenWithCallback(false)
  }, [setIsOpenWithCallback])

  // POO-449 U1: the open menu is ONE owner-dismissable body layer — when the
  // polo surface deactivates, the owner closes it through this registration
  // (the same handleClose the click-outside/Esc paths run). Outside the polo
  // scope provider this is a null-scope registration the owner never touches.
  useRegisterBodyLayer(isOpen, handleClose, 'SimpleDropdown')

  /** The trigger element the keyboard opened the menu from (focus returns there on Esc). */
  const focusTrigger = useCallback(() => {
    const wrapper = triggerRef.current
    if (!wrapper) return
    const target = wrapper.querySelector<HTMLElement>('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')
    ;(target ?? wrapper).focus?.()
  }, [])

  // Whether the menu was opened from the keyboard (vs a pointer) — only a
  // keyboard opening moves focus into the first item.
  const keyboardOpenRef = useRef(false)
  // Armed by the Space branch (r2 R9): the native click consumes it. Used to
  // leak straight into `keyboardOpenRef` — if the click never came (no native
  // button under the trigger), the stale flag made a LATER pointer open steal
  // focus into the first item. Cleared by any pointerdown on the trigger, by
  // the other keyboard openers, and on every close.
  const pendingSpaceOpenRef = useRef(false)

  const openFromKeyboard = useCallback(() => {
    if (disabled) return
    if (!isOpen) {
      const next = computeMenuPosition()
      if (next) setPosition(next)
    }
    keyboardOpenRef.current = true
    setIsOpenWithCallback(true)
  }, [disabled, isOpen, computeMenuPosition, setIsOpenWithCallback])

  const handleTriggerKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (disabled) return
    // `'Space'` is what Chromium's sendInputEvent emits for the spacebar —
    // real keyboards produce `' '`; accept both.
    const isSpace = e.key === ' ' || e.key === 'Space'
    if (!isOpen && (e.key === 'Enter' || e.key === 'ArrowDown')) {
      // Prevent the native button click so the toggle doesn't fire twice.
      e.preventDefault()
      e.stopPropagation()
      pendingSpaceOpenRef.current = false
      openFromKeyboard()
      return
    }
    if (!isOpen && isSpace) {
      // Space can NOT be keep-prevented the same way: Chromium still fires the
      // activation click from the keypress's char event, so preventing the
      // keydown double-toggles (open on keydown, closed on that click).
      // Arm the pending flag instead and let the single native click drive the
      // toggle (handleToggle consumes it) — the focus-into-first-item behavior
      // is preserved without leaking the arm into unrelated later opens.
      pendingSpaceOpenRef.current = true
      e.stopPropagation()
    }
  }, [disabled, isOpen, openFromKeyboard])

  // Update position when opening (for edge cases like window resize)
  useEffect(() => {
    if (isOpen) {
      updatePosition()
    }
  }, [isOpen, updatePosition])

  // Reset keyboard highlight when menu opens; a KEYBOARD opening moves focus
  // into the first item (U4a r1 M1).
  useEffect(() => {
    if (!isOpen) {
      // r2 R9: no stale Space arm survives a close — a later pointer open
      // must never inherit it.
      pendingSpaceOpenRef.current = false
      setHighlightedId(null)
      itemRefs.current.clear()
      itemOrder.current = []
      return
    }

    setHighlightedId((prev) => {
      if (prev) return prev
      const ids = getNavigableIds()
      return ids[0] ?? null
    })

    if (keyboardOpenRef.current) {
      keyboardOpenRef.current = false
      const first = getNavigableIds()[0]
      if (first) itemRefs.current.get(first)?.focus()
    }
  }, [isOpen, getNavigableIds])

  // Keep highlighted item visible when navigating by keyboard.
  useEffect(() => {
    if (!isOpen || !highlightedId) return
    itemRefs.current.get(highlightedId)?.scrollIntoView({ block: 'nearest' })
  }, [isOpen, highlightedId])

  // Click outside detection + keyboard nav
  useEffect(() => {
    if (!isOpen) return

    const handleClickOutside = (e: MouseEvent) => {
      if (
        menuRef.current &&
        !menuRef.current.contains(e.target as Node) &&
        triggerRef.current &&
        !triggerRef.current.contains(e.target as Node)
      ) {
        handleClose()
      }
    }

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        handleClose()
        // U4a r1 M1: the trigger keeps its keyboard authority — close and hand
        // focus back to it.
        focusTrigger()
        return
      }

      if (!menuRef.current) return
      const target = e.target as Node | null
      if (!target || !menuRef.current.contains(target)) return

      if (!keyboardNavigation) return

      const navigableIds = getNavigableIds()
      if (navigableIds.length === 0) return

      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        const currentIndex = highlightedId ? navigableIds.indexOf(highlightedId) : -1
        const delta = e.key === 'ArrowDown' ? 1 : -1
        const nextIndex = currentIndex < 0
          ? 0
          : (currentIndex + delta + navigableIds.length) % navigableIds.length
        const nextId = navigableIds[nextIndex] ?? null
        setHighlightedId(nextId)
        // Focus follows the highlight once focus lives inside the menu.
        if (nextId) itemRefs.current.get(nextId)?.focus()
        return
      }

      if (e.key === 'Enter') {
        if (!highlightedId) return
        e.preventDefault()
        itemRefs.current.get(highlightedId)?.click()
      }
    }

    document.addEventListener('mousedown', handleClickOutside)
    document.addEventListener('keydown', handleKeyDown, true)

    return () => {
      document.removeEventListener('mousedown', handleClickOutside)
      document.removeEventListener('keydown', handleKeyDown, true)
    }
  }, [isOpen, handleClose, focusTrigger, getNavigableIds, highlightedId, keyboardNavigation])

  // Stable across highlight changes — see the context docs above.
  const contextValue = useMemo<SimpleDropdownContextValue>(() => ({
    close: handleClose,
    setHighlightedId,
    setItemRef,
  }), [handleClose, setHighlightedId, setItemRef])

  return (
    <>
      <div
        ref={triggerRef}
        onClick={handleToggle}
        onKeyDown={handleTriggerKeyDown}
        // r2 R9: a real pointer press voids a pending Space arm — the ensuing
        // click opens as a POINTER open (no focus-into-first-item).
        onPointerDown={() => { pendingSpaceOpenRef.current = false }}
        className={cn('inline-flex', disabled && 'opacity-50 pointer-events-none')}
      >
        {trigger}
      </div>

      {isOpen && position && ReactDOM.createPortal(
        <SimpleDropdownContext.Provider value={contextValue}>
          <SimpleDropdownHighlightContext.Provider value={highlightedId}>
          <div
            ref={menuRef}
            className={cn(
              'fixed z-50 min-w-[140px] p-1',
              'bg-background rounded-[8px] shadow-strong border border-border/50',
              'animate-in fade-in-0 zoom-in-95 duration-100',
              className
            )}
            style={{ top: position.top, left: position.left }}
          >
            {children}
          </div>
          </SimpleDropdownHighlightContext.Provider>
        </SimpleDropdownContext.Provider>,
        document.body
      )}
    </>
  )
}
