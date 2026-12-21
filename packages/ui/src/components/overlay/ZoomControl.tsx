/**
 * ZoomControl (POO-449 U4) — the merged viewer zoom control:
 * `[−] [适合宽度 ▾ / N% ▾] [+]`. The production header used to answer
 * 「怎么让内容大小合适」 with three separate controls (percent dropdown,
 * reset button, fit-width text button); this merges them into one. The
 * middle value opens a menu: fit-width, (fit-page when provided), then the
 * percent presets — clicking 100% is the reset, so there is no separate
 * reset button. Visual language follows the production ZoomControls
 * (`rounded-[6px] bg-background shadow-minimal`).
 *
 * Inline absolute-positioned menu, right-aligned, NOT portal'd and NOT
 * registered with the body-layer registry (same as the old ZoomDropdown —
 * it lives inside the header chrome that unmounts with its viewer).
 */

import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Check, ChevronDown, Minus, Plus } from 'lucide-react'
import { cn } from '../../lib/utils'

export type ZoomControlFit = 'width' | 'page' | null

export interface ZoomControlProps {
  /** Current effective scale (0..n). Rendered as a rounded percent. */
  scale: number
  /** Active fit mode — the middle label names it instead of showing N%. */
  fit: ZoomControlFit
  onZoomIn: () => void
  onZoomOut: () => void
  onFitWidth: () => void
  /** When omitted the menu carries no 「适合整页」 entry. */
  onFitPage?: () => void
  /** A preset click (incl. 100%) means: leave fit mode, use this scale. */
  onPreset: (percent: number) => void
  /** Percent presets offered in the menu (default 50..200 with 100). */
  presets?: readonly number[]
  /** −/+ disable bounds (scales clamped by the host). */
  minScale: number
  maxScale: number
  /**
   * Narrow containers (<340px): the middle label always shows the bare
   * 「N%」 (the fit names would otherwise clip the header).
   */
  compact?: boolean
  /**
   * Review P1-2 ②-1 (POO-449 复查): the narrowest header tier — the middle
   * menu button comes OUT entirely and the control is the bare −/+ step
   * pair (fit modes / presets are unreachable here; stepping still works).
   * Opt-in per host: PdfPagedViewer flips it under its 280px header floor.
   * Implies compact's width savings and more; other props stay as given.
   */
  mini?: boolean
  /** testid prefix (default 'viewer-zoom'; suffixed per element). */
  testId?: string
  className?: string
}

const DEFAULT_PRESETS: readonly number[] = [50, 75, 100, 125, 150, 200]

const STEP_BUTTON = cn(
  'flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center',
  'opacity-70 transition-opacity hover:opacity-100',
  'focus:outline-none focus-visible:ring-1 focus-visible:ring-ring',
  'disabled:cursor-not-allowed disabled:opacity-30'
)

function ZoomMenuItem({
  active,
  testId,
  onClick,
  children,
}: {
  active?: boolean
  testId?: string
  onClick?: () => void
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      role="menuitem"
      data-testid={testId}
      onClick={onClick}
      className={cn(
        'flex w-full cursor-pointer items-center gap-2 rounded-[4px] px-2.5 py-1.5 text-left text-[12px] whitespace-nowrap transition-colors hover:bg-foreground/[0.05]',
        'focus:outline-none focus-visible:bg-foreground/[0.05]',
        active && 'font-medium'
      )}
    >
      <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center">
        {active && <Check className="h-3.5 w-3.5" aria-hidden="true" />}
      </span>
      {children}
    </button>
  )
}

export function ZoomControl({
  scale,
  fit,
  onZoomIn,
  onZoomOut,
  onFitWidth,
  onFitPage,
  onPreset,
  presets = DEFAULT_PRESETS,
  minScale,
  maxScale,
  compact = false,
  mini = false,
  testId = 'viewer-zoom',
  className,
}: ZoomControlProps) {
  const { t } = useTranslation()
  const [menuOpen, setMenuOpen] = React.useState(false)
  const menuAreaRef = React.useRef<HTMLDivElement | null>(null)
  const percent = Math.round(scale * 100)

  const closeMenu = React.useCallback(() => setMenuOpen(false), [])

  // Outside mousedown + Escape close the inline menu. Escape must not ALSO
  // reach the overlay chrome behind it (same stop as the old ZoomDropdown).
  React.useEffect(() => {
    if (!menuOpen) return
    const handleMouseDown = (event: MouseEvent) => {
      if (menuAreaRef.current && !menuAreaRef.current.contains(event.target as Node)) {
        setMenuOpen(false)
      }
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        setMenuOpen(false)
      }
    }
    document.addEventListener('mousedown', handleMouseDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handleMouseDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [menuOpen])

  const middleLabel =
    compact || fit === null
      ? `${percent}%`
      : fit === 'width'
        ? t('overlay.fitWidth')
        : t('viewer.zoomFitPage')
  const activePreset = fit === null ? presets.find((preset) => preset === percent) : undefined

  const fireAndClose = (action: () => void) => () => {
    action()
    closeMenu()
  }

  return (
    <div
      className={cn('flex shrink-0 items-center gap-px rounded-[6px] bg-background shadow-minimal', className)}
      data-testid={testId}
    >
      <button
        type="button"
        aria-label={t('viewer.zoomOut')}
        title={t('viewer.zoomOut')}
        disabled={scale <= minScale}
        onClick={onZoomOut}
        data-testid={`${testId}-out`}
        className={cn(STEP_BUTTON, 'rounded-l-[6px]')}
      >
        <Minus className="h-3.5 w-3.5" aria-hidden="true" />
      </button>

      {/* Review P1-2 ②-1: mini tier — no middle menu button, bare −/+ only
          (the menu's outside-mousedown effect simply never arms). */}
      {!mini && (
      <div ref={menuAreaRef} className="relative">
        <button
          type="button"
          aria-label={t('viewer.zoomOptions')}
          title={t('viewer.zoomOptions')}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          onClick={() => setMenuOpen((open) => !open)}
          data-testid={`${testId}-menu-toggle`}
          // Review P1-2: compact REALLY narrows the middle button (≈56px, bare
          // 「N%」) — the label-only compact left the 84px min in place and
          // clipped narrow headers anyway.
          className={cn(
            'flex h-7 cursor-pointer items-center justify-center gap-1 whitespace-nowrap px-2 text-[12px] tabular-nums transition-colors hover:bg-foreground/[0.05] focus:outline-none focus-visible:ring-1 focus-visible:ring-ring',
            compact ? 'min-w-[56px]' : 'min-w-[84px]',
          )}
        >
          <span className={compact ? 'min-w-[1.5rem]' : undefined}>{middleLabel}</span>
          <ChevronDown className="h-3 w-3 text-muted-foreground" aria-hidden="true" />
        </button>
        {menuOpen && (
          <div
            role="menu"
            aria-label={t('viewer.zoomOptions')}
            data-testid={`${testId}-menu`}
            className="absolute right-0 top-full z-30 mt-1 min-w-[156px] rounded-[8px] border border-border/50 bg-background p-1 shadow-strong"
          >
            <ZoomMenuItem
              active={fit === 'width'}
              testId={`${testId}-fit-width`}
              onClick={fireAndClose(onFitWidth)}
            >
              {t('overlay.fitWidth')}
            </ZoomMenuItem>
            {onFitPage && (
              <ZoomMenuItem
                active={fit === 'page'}
                testId={`${testId}-fit-page`}
                onClick={fireAndClose(onFitPage)}
              >
                {t('viewer.zoomFitPage')}
              </ZoomMenuItem>
            )}
            <div className="my-1 h-px bg-foreground/5" role="presentation" />
            {presets.map((preset) => (
              <ZoomMenuItem
                key={preset}
                active={activePreset === preset}
                testId={`${testId}-preset-${preset}`}
                onClick={fireAndClose(() => onPreset(preset))}
              >
                {preset}%
              </ZoomMenuItem>
            ))}
          </div>
        )}
      </div>
      )}

      <button
        type="button"
        aria-label={t('viewer.zoomIn')}
        title={t('viewer.zoomIn')}
        disabled={scale >= maxScale}
        onClick={onZoomIn}
        data-testid={`${testId}-in`}
        className={cn(STEP_BUTTON, 'rounded-r-[6px]')}
      >
        <Plus className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
    </div>
  )
}
