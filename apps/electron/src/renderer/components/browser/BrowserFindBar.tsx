/**
 * POO-265 U4a — the ⌘F find bar DOM shell (Spec D12 entry, U7 wires
 * `findInPage` behind the callbacks). Input, previous/next, match counter and
 * an Esc-to-close contract; host-agnostic so the U6 standalone window renders
 * the same shell.
 */

import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronDown, ChevronUp, X } from 'lucide-react'
import { cn } from '@/lib/utils'

export type BrowserFindBarHost = 'sidebar' | 'popout'

export interface BrowserFindBarProps {
  /** Rendered only while open (the caller owns the ⌘F wiring, U7). */
  open: boolean
  /**
   * The query. The bar is CONTROLLED ONLY — `query` and `onQueryChange` must
   * always be passed TOGETHER (U4a r1 m5: there is no usable uncontrolled
   * mode; the input mirrors `query ?? ''` and swallows edits when the handler
   * is missing).
   */
  query?: string
  onQueryChange?: (query: string) => void
  /** Total matches (U7's findInPage result); shown once a query exists. */
  matchCount?: number
  /** 1-based active match index. */
  activeMatch?: number
  host?: BrowserFindBarHost
  onNext?: () => void
  onPrevious?: () => void
  /** Esc on the input and the × button both land here. */
  onClose: () => void
}

export function BrowserFindBar({
  open,
  query,
  onQueryChange,
  matchCount,
  activeMatch,
  host = 'sidebar',
  onNext,
  onPrevious,
  onClose,
}: BrowserFindBarProps) {
  const { t } = useTranslation()
  const inputRef = useRef<HTMLInputElement>(null)

  // Opening the bar focuses the input; Esc closes from the input.
  useEffect(() => {
    if (open) inputRef.current?.focus()
  }, [open])

  if (!open) return null

  const hasCounts = typeof matchCount === 'number' && !!query

  return (
    <div
      data-testid="browser-area-find-bar"
      data-host={host}
      role="search"
      className={cn(
        'absolute right-2 top-2 z-10 flex h-8 items-center gap-1 rounded-[8px]',
        'border border-border bg-background/95 px-1.5 shadow-minimal backdrop-blur',
      )}
    >
      <input
        ref={inputRef}
        type="text"
        value={query ?? ''}
        onChange={(event) => onQueryChange?.(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.stopPropagation()
            onClose()
            return
          }
          if (event.key === 'Enter') {
            event.preventDefault()
            if (event.shiftKey) onPrevious?.()
            else onNext?.()
          }
        }}
        placeholder={t('browserArea.find.placeholder')}
        aria-label={t('browserArea.find.placeholder')}
        className="h-6 w-40 rounded-[6px] bg-transparent px-1.5 text-[12px] text-foreground/80 outline-none placeholder:text-muted-foreground/60"
        data-testid="browser-area-find-input"
      />
      {hasCounts && (
        <span className="shrink-0 px-1 text-[11px] tabular-nums text-muted-foreground/70" data-testid="browser-area-find-count">
          {t('browserArea.find.matches', { active: activeMatch ?? 0, count: matchCount })}
        </span>
      )}
      <button
        type="button"
        aria-label={t('browserArea.find.previous')}
        className="flex h-6 w-6 items-center justify-center rounded-[4px] text-muted-foreground/70 hover:text-foreground hover:bg-foreground/[0.05] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-40"
        disabled={!hasCounts}
        onClick={() => onPrevious?.()}
      >
        <ChevronUp className="size-3.5" aria-hidden="true" />
      </button>
      <button
        type="button"
        aria-label={t('browserArea.find.next')}
        className="flex h-6 w-6 items-center justify-center rounded-[4px] text-muted-foreground/70 hover:text-foreground hover:bg-foreground/[0.05] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-40"
        disabled={!hasCounts}
        onClick={() => onNext?.()}
      >
        <ChevronDown className="size-3.5" aria-hidden="true" />
      </button>
      <button
        type="button"
        aria-label={t('browserArea.find.close')}
        className="flex h-6 w-6 items-center justify-center rounded-[4px] text-muted-foreground/70 hover:text-foreground hover:bg-foreground/[0.05] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        onClick={onClose}
      >
        <X className="size-3.5" aria-hidden="true" />
      </button>
    </div>
  )
}
