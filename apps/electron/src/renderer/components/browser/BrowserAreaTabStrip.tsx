/**
 * POO-265 U4a — Spec D1 row 1: the browser area's tab strip.
 *
 * One row of tabs (type icon + title + ×; the assistant tab carries the
 * 「助手」 badge button opening the take-over/hand-back/stop menu while the
 * assistant HOLDS the tab this round — see `agentControlEngaged`), a 「＋」
 * new-tab button, and the row-end 「弹出」/「收起」 actions (popout wiring is
 * U6 — the button and its callback exist from day one).
 *
 * Width behavior (U4a r1 M5 — measured, not budgeted): the rendered widths of
 * the tabs and of the row CONTAINER decide everything. Everything fits with
 * titles → labeled. Otherwise tabs collapse to icon-only (a constant rendered
 * width, `TAB_ICON_MIN`). If even the icon row does not fit, the tabs that
 * fit stay rendered (a prefix of the order) and the rest move into the 「∨」
 * overflow dropdown — in BOTH modes the 「∨」 appears as soon as tabs
 * overflow. Labeled widths are remembered per tab, so growing the container
 * back restores titles.
 *
 * Keyboard (U4a r1 M1): roving tabindex over the rendered tabs; ArrowLeft /
 * ArrowRight / Home / End move focus AND activate (browser convention, Plan
 * 「方向键切换」), Enter / Space activate the focused tab. Keys coming from
 * nested interactive controls (×, badge) are NOT tab-list keys — the native
 * button click happens. Closing a focused tab moves focus to its neighbor.
 *
 * Drag reorder is optimistic: pointer-down snapshots the visible order,
 * pointer-move previews reorderings locally (broadcasts cannot snap the row
 * back while the drag is live — see atoms/browser-area.ts), pointer-up sends
 * `onMoveTab` (a `null`/rejected result rolls the local order back) and keeps
 * the local order until Main's confirming broadcast. A drag that MOVED the tab
 * suppresses the click that follows the release (U4a r1 M6: dropping a
 * leftward drag must not activate the tab under the pointer).
 *
 * Closing an assistant tab confirms in MAIN (U2) — this component just calls
 * `closeTab`.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useSetAtom } from 'jotai'
import { useTranslation } from 'react-i18next'
import { ChevronDown, ExternalLink, FileText, Globe, Layout, PanelRightClose, Plus, X } from 'lucide-react'
import { SimpleDropdown, SimpleDropdownItem } from '@polo-ai/ui'
import { HeaderIconButton } from '@/components/ui/HeaderIconButton'
import { useRovingTabIndex } from '@/hooks/keyboard/useRovingTabIndex'
import {
  agentControlEngaged,
  agentControlOperating,
  beginBrowserAreaTabDragAtom,
  endBrowserAreaTabDragAtom,
  previewBrowserAreaTabDragAtom,
  type BrowserAreaAgentControl,
} from '@/atoms/browser-area'
import { cn } from '@/lib/utils'
import type { BrowserAreaTabInfo } from '../../../shared/types'

export type BrowserAreaTabStripHost = 'sidebar' | 'popout'

/**
 * Rendered width of an icon-only tab (px-0.5 ×2 + the size-3.5 type icon).
 * Icon-only tabs all share this constant width — it is what the overflow
 * arithmetic below is written against. Keep in sync with the tab classes.
 */
export const TAB_ICON_MIN = 18
/** Gap between tabs (`gap-1`) — also the gap before the 「∨」 button. */
export const TAB_STRIP_GAP = 4
/** Width kept for the 「∨」 button (w-6 + gap) when it renders. */
export const TAB_OVERFLOW_RESERVE = 28

export type TabStripSizeMode = 'labeled' | 'icons'

export interface TabStripLayout {
  mode: TabStripSizeMode
  /** Tabs that stay rendered, in order. */
  visibleIds: string[]
  /** Tabs moved into the 「∨」 dropdown — always a SUFFIX of the order. */
  overflowIds: string[]
}

/**
 * Pure width rule (U4a r1 M5 — measured widths in, layout out).
 *
 * `tabWidths` are the RENDERED labeled widths per tab id; `containerWidth` is
 * the tab-row width (already net of the row-end actions). Icon-only tabs have
 * the constant `TAB_ICON_MIN` width. Overflow is only ever a suffix, so a
 * drop index computed over the rendered (visible) tabs is also the index into
 * the full list — the convention `reorderIds` and Main's `moveTab` consume.
 */
export function computeStripLayout(
  tabWidths: Array<{ id: string; width: number }>,
  containerWidth: number,
  reserve: number = TAB_OVERFLOW_RESERVE,
): TabStripLayout {
  const allIds = tabWidths.map((tab) => tab.id)
  if (tabWidths.length === 0 || containerWidth <= 0) {
    return { mode: 'labeled', visibleIds: allIds, overflowIds: [] }
  }
  const gapTotal = (tabWidths.length - 1) * TAB_STRIP_GAP
  const labeledTotal = tabWidths.reduce((sum, tab) => sum + Math.max(tab.width, TAB_ICON_MIN), 0) + gapTotal
  if (labeledTotal <= containerWidth) {
    return { mode: 'labeled', visibleIds: allIds, overflowIds: [] }
  }
  const iconsTotal = tabWidths.length * TAB_ICON_MIN + gapTotal
  if (iconsTotal <= containerWidth) {
    return { mode: 'icons', visibleIds: allIds, overflowIds: [] }
  }
  // Overflow: fill greedily from the start; keep at least one tab rendered.
  const usable = Math.max(containerWidth - reserve, TAB_ICON_MIN)
  const perTab = TAB_ICON_MIN + TAB_STRIP_GAP
  const visibleCount = Math.min(tabWidths.length, Math.max(1, Math.floor((usable + TAB_STRIP_GAP) / perTab)))
  return {
    mode: 'icons',
    visibleIds: allIds.slice(0, visibleCount),
    overflowIds: allIds.slice(visibleCount),
  }
}

/**
 * Insertion index for a pointer at `x` over the cached tab rects — the index
 * INTO THE LIST WITHOUT the dragged tab (the convention `reorderIds` and
 * Main's `moveTab` consume): count the other tabs whose midpoint sits left of
 * the pointer.
 */
export function computeDropIndex(rects: Array<{ id: string; left: number; width: number }>, x: number, draggingId: string): number {
  let index = 0
  for (const rect of rects) {
    if (rect.id !== draggingId && rect.left + rect.width / 2 <= x) index += 1
  }
  return index
}

/** Move `id` to `toIndex` in an id list (clamped); other ids keep their order. */
export function reorderIds(order: string[], id: string, toIndex: number): string[] {
  const from = order.indexOf(id)
  if (from === -1) return order
  const next = order.filter((existing) => existing !== id)
  const clamped = Math.max(0, Math.min(toIndex, next.length))
  next.splice(clamped, 0, id)
  return next
}

export interface BrowserAreaTabStripProps {
  tabs: BrowserAreaTabInfo[]
  activeTabId: string | null
  /** The conversation the area belongs to (take-over / stop RPC target). */
  sessionId: string
  /** Compound `(workspaceId, sessionId)` key scoping the optimistic drag atoms. */
  areaKey: string
  /** Assistant browser-control state (badge menu + spin); absent = idle/unsupported. */
  agentControl?: BrowserAreaAgentControl
  /** Tab flash marks from `browserArea.FLASH_TAB` (Spec D8); respect reduced motion. */
  flashingTabIds?: string[]
  /** Which host renders the strip — the sidebar pane or the U6 standalone window. */
  host?: BrowserAreaTabStripHost
  onActivateTab: (tabId: string) => void
  /** Assistant tabs confirm in Main; this just sends the request. */
  onCloseTab: (tabId: string) => void
  onOpenNewTab: () => void
  /** U6 wires the standalone-window hand-off; rendered + invoked from day one. */
  onPopOut: () => void
  onCollapse: () => void
  /**
   * Drop handler — the optimistic local order is already applied. MAY return a
   * promise: a `null` resolution (rejected move, U4a r1 m1) rolls the local
   * order back.
   */
  onMoveTab: (tabId: string, toIndex: number) => void | Promise<unknown> | null
  onTakeOver: (sessionId: string) => void
  onHandBack: (sessionId: string) => void
  onStopAgent: (sessionId: string) => void
}

function tabIcon(kind: BrowserAreaTabInfo['kind']): typeof Globe {
  if (kind === 'file-html') return FileText
  if (kind === 'canvas') return Layout
  return Globe
}

export function BrowserAreaTabStrip({
  tabs,
  activeTabId,
  sessionId,
  areaKey,
  agentControl,
  flashingTabIds = [],
  host = 'sidebar',
  onActivateTab,
  onCloseTab,
  onOpenNewTab,
  onPopOut,
  onCollapse,
  onMoveTab,
  onTakeOver,
  onHandBack,
  onStopAgent,
}: BrowserAreaTabStripProps) {
  const { t } = useTranslation()
  const beginDrag = useSetAtom(beginBrowserAreaTabDragAtom)
  const previewDrag = useSetAtom(previewBrowserAreaTabDragAtom)
  const endDrag = useSetAtom(endBrowserAreaTabDragAtom)

  const rowRef = useRef<HTMLDivElement>(null)
  const tabRefs = useRef(new Map<string, HTMLElement>())
  const titleRefs = useRef(new Map<string, HTMLElement>())
  // Last measured LABELED width per tab (title span rendered). Icon-only
  // renders never update it, so a wider container restores titles.
  const [labeledWidths, setLabeledWidths] = useState<Map<string, number>>(new Map())
  const [rowWidth, setRowWidth] = useState<number | null>(null)

  const measureRef = useRef<() => void>(() => {})
  useLayoutEffect(() => {
    const measure = () => {
      const row = rowRef.current
      if (!row) return
      const width = row.getBoundingClientRect().width || row.clientWidth || 0
      setRowWidth((prev) => (prev != null && Math.abs(prev - width) < 0.5 ? prev : width))
      let changed = false
      const next = new Map(labeledWidths)
      for (const tab of tabs) {
        // The title span only renders in labeled mode — that is exactly the
        // width the labeled-fit decision must compare against.
        if (!titleRefs.current.has(tab.id)) continue
        const w = tabRefs.current.get(tab.id)?.getBoundingClientRect().width ?? 0
        if (w > 0 && next.get(tab.id) !== w) {
          next.set(tab.id, w)
          changed = true
        }
      }
      if (changed) setLabeledWidths(next)
    }
    measureRef.current = measure
    measure()
  })

  useEffect(() => {
    if (typeof ResizeObserver === 'undefined' || !rowRef.current) return
    const observer = new ResizeObserver(() => measureRef.current())
    observer.observe(rowRef.current)
    return () => observer.disconnect()
  }, [])

  const layout = useMemo(() => {
    if (!rowWidth) return null
    return computeStripLayout(
      tabs.map((tab) => ({ id: tab.id, width: labeledWidths.get(tab.id) ?? TAB_ICON_MIN * 2 })),
      rowWidth,
    )
  }, [tabs, labeledWidths, rowWidth])
  const iconOnly = layout?.mode === 'icons'
  const visibleTabs = useMemo(() => {
    if (!layout) return tabs
    const visible = new Set(layout.visibleIds)
    return tabs.filter((tab) => visible.has(tab.id))
  }, [tabs, layout])
  const overflowTabs = useMemo(() => {
    if (!layout) return []
    const overflow = new Set(layout.overflowIds)
    return tabs.filter((tab) => overflow.has(tab.id))
  }, [tabs, layout])

  // U4a r1 M4: operating drives the "operating" visuals (spin + badge
  // highlight); engaged (= operating or taken over) drives badge visibility.
  const operating = agentControlOperating(agentControl)
  const engaged = agentControlEngaged(agentControl)
  const supported = agentControl?.supported ?? false
  const mode = agentControl?.mode ?? 'none'

  const roving = useRovingTabIndex({
    items: visibleTabs,
    getId: (tab) => tab.id,
    orientation: 'horizontal',
    // Browser convention: moving focus with the arrows activates the tab.
    onNavigate: (tab) => onActivateTab(tab.id),
    onActivate: (tab) => onActivateTab(tab.id),
  })

  // --- optimistic drag reorder -------------------------------------------------
  // Handlers live behind a ref so the document listeners are added/removed by
  // the SAME function identity regardless of which render started the drag.

  const dragStateRef = useRef<{
    tabId: string
    order: string[]
    rects: Array<{ id: string; left: number; width: number }>
    moved: boolean
  } | null>(null)
  // U4a r1 M6: a release that MOVED a tab must not let the ensuing click
  // activate the tab now sitting under the pointer.
  const suppressActivateRef = useRef(false)

  const dragCallbacksRef = useRef({ previewDrag, endDrag, onMoveTab, areaKey })
  dragCallbacksRef.current = { previewDrag, endDrag, onMoveTab, areaKey }

  function handlePointerMove(event: PointerEvent) {
    const state = dragStateRef.current
    if (!state) return
    const dropIndex = computeDropIndex(state.rects, event.clientX, state.tabId)
    const next = reorderIds(state.order, state.tabId, dropIndex)
    if (next.join('\u0000') === state.order.join('\u0000')) return
    state.order = next
    state.moved = true
    dragCallbacksRef.current.previewDrag({ key: dragCallbacksRef.current.areaKey, order: next })
  }

  function handlePointerUp() {
    finishPointerDrag(true)
  }

  function handlePointerCancel() {
    finishPointerDrag(false)
  }

  function finishPointerDrag(commit: boolean) {
    document.removeEventListener('pointermove', handlePointerMoveRef.current)
    document.removeEventListener('pointerup', handlePointerUpRef.current)
    document.removeEventListener('pointercancel', handlePointerCancelRef.current)
    const state = dragStateRef.current
    dragStateRef.current = null
    if (!state) return
    const { endDrag: end, onMoveTab: move, areaKey: key } = dragCallbacksRef.current
    if (commit && state.moved) {
      const toIndex = state.order.indexOf(state.tabId)
      end({ key, commit: { tabId: state.tabId, toIndex } })
      suppressActivateRef.current = true
      // A rejected move resolves `null` (every IPC error is swallowed into
      // `null` by the sync hook, U4a r1 m1) — roll the local order back.
      const result = move(state.tabId, toIndex)
      if (result && typeof (result as Promise<unknown>).then === 'function') {
        void (result as Promise<unknown>).then((value) => {
          if (value === null) end({ key, commit: null })
        }, () => end({ key, commit: null }))
      }
    } else {
      end({ key, commit: null })
    }
  }

  const handlePointerMoveRef = useRef(handlePointerMove)
  const handlePointerUpRef = useRef(handlePointerUp)
  const handlePointerCancelRef = useRef(handlePointerCancel)
  handlePointerMoveRef.current = handlePointerMove
  handlePointerUpRef.current = handlePointerUp
  handlePointerCancelRef.current = handlePointerCancel

  const startPointerDrag = useCallback((tabId: string, event: React.PointerEvent) => {
    if (event.button !== 0) return
    // × and the badge are buttons inside the tab — never drag handles.
    if ((event.target as HTMLElement).closest('button')) return
    if (visibleTabs.length < 2) return
    event.preventDefault()
    suppressActivateRef.current = false
    // Keep receiving pointer events when the pointer leaves the tab/row (m8).
    try {
      (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId)
    } catch {
      // A stale pointer id — the document listeners below still work.
    }
    const rects: Array<{ id: string; left: number; width: number }> = []
    for (const tab of visibleTabs) {
      const el = tabRefs.current.get(tab.id)
      const rect = el?.getBoundingClientRect()
      rects.push({ id: tab.id, left: rect?.left ?? 0, width: rect?.width ?? 0 })
    }
    dragStateRef.current = { tabId, order: visibleTabs.map((tab) => tab.id), rects, moved: false }
    beginDrag({ key: areaKey, tabId })
    document.addEventListener('pointermove', handlePointerMoveRef.current)
    document.addEventListener('pointerup', handlePointerUpRef.current)
    document.addEventListener('pointercancel', handlePointerCancelRef.current)
  }, [visibleTabs, areaKey, beginDrag])

  // Unmount mid-drag: end the drag and drop any local order (m8).
  useEffect(() => () => finishPointerDrag(false), [])

  const flashing = new Set(flashingTabIds)

  /** A key event originating INSIDE a nested interactive control (×, badge). */
  const isNestedInteractive = (event: React.KeyboardEvent) => {
    const target = event.target as HTMLElement
    return target !== event.currentTarget && !!target.closest('button, a, input, select, textarea, [role="menuitem"]')
  }

  /** Enter / Space activation (roving uses `' '`; Chromium's sendInputEvent produces `'Space'`). */
  const isTabActivationKey = (key: string) => key === 'Enter' || key === ' ' || key === 'Space'

  const handleTabClick = (tabId: string) => {
    if (suppressActivateRef.current) {
      suppressActivateRef.current = false
      return
    }
    onActivateTab(tabId)
  }

  /** Close from the ×: land focus on the neighboring tab (U4a r1 M1-④). */
  const closeTabWithFocus = (tabId: string) => {
    const index = visibleTabs.findIndex((tab) => tab.id === tabId)
    const neighbor = visibleTabs[index + 1] ?? visibleTabs[index - 1]
    onCloseTab(tabId)
    if (neighbor && neighbor.id !== tabId) tabRefs.current.get(neighbor.id)?.focus()
  }

  return (
    <div
      className="flex h-9 items-center gap-1 border-b border-border bg-background/60 px-1.5"
      data-testid="browser-area-tab-strip"
      data-host={host}
    >
      <div
        ref={rowRef}
        role="tablist"
        aria-orientation="horizontal"
        aria-label={t('browserArea.tabStrip.label')}
        className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden"
        data-testid="browser-area-tab-row"
      >
        {visibleTabs.map((tab, tabIndex) => {
          const Icon = tabIcon(tab.kind)
          const isAgent = tab.role === 'agent'
          const isActive = tab.id === activeTabId
          const isFlashing = flashing.has(tab.id)
          // Keep BOTH registrations: the roving tabindex ref (focus) and the
          // drag-rect ref (pointer geometry during a reorder).
          const { ref: rovingRef, ...rovingProps } = roving.getItemProps(tab, tabIndex)
          const combinedRef = (el: HTMLElement | null) => {
            rovingRef(el)
            if (el) tabRefs.current.set(tab.id, el)
            else tabRefs.current.delete(tab.id)
          }
          return (
            <div
              key={tab.id}
              {...rovingProps}
              ref={combinedRef}
              role="tab"
              aria-selected={isActive}
              data-tab-id={tab.id}
              data-testid={`browser-area-tab-${tab.id}`}
              data-flashing={isFlashing || undefined}
              className={cn(
                'group relative flex h-7 min-w-0 items-center gap-1 rounded-[6px] shrink-0 touch-none',
                iconOnly ? 'px-0.5' : 'px-1.5',
                'text-[12px] text-muted-foreground transition-colors',
                'focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
                isActive && 'bg-foreground/[0.06] text-foreground',
                !isActive && 'hover:bg-foreground/[0.03] hover:text-foreground/80',
                isFlashing && 'animate-pulse motion-reduce:animate-none text-foreground',
              )}
              onPointerDown={(event) => startPointerDrag(tab.id, event)}
              onClick={() => handleTabClick(tab.id)}
              onKeyDown={(event) => {
                // Keys from nested controls (×, badge) are theirs — Enter /
                // Space must reach the native click (U4a r1 M1-②).
                if (isNestedInteractive(event)) return
                // Activate the tab the key LANDS ON, not `items[activeIndex]`
                // — programmatic focus (close-focus-neighbor, roving focus
                // moves) may not have emitted a focus event yet, so the roving
                // index can trail the actually focused tab.
                if (isTabActivationKey(event.key)) {
                  event.preventDefault()
                  event.stopPropagation()
                  onActivateTab(tab.id)
                  return
                }
                // Navigation keys: the roving handler now navigates FROM the
                // pressed item (originIndex), so a trailing focus sync cannot
                // misroute the first arrow key.
                rovingProps.onKeyDown(event)
              }}
              title={iconOnly ? tab.title : undefined}
            >
              <Icon
                className={cn(
                  'size-3.5 shrink-0',
                  isAgent && operating && 'animate-spin motion-reduce:animate-none text-primary',
                )}
                aria-hidden="true"
              />
              {!iconOnly && (
                <span
                  ref={(el) => {
                    if (el) titleRefs.current.set(tab.id, el)
                    else titleRefs.current.delete(tab.id)
                  }}
                  className="truncate max-w-[120px]"
                >
                  {tab.title}
                </span>
              )}
              {isAgent && engaged && !iconOnly && (
                <AgentBadge
                  operating={operating}
                  supported={supported}
                  mode={mode}
                  sessionId={sessionId}
                  onTakeOver={onTakeOver}
                  onHandBack={onHandBack}
                  onStopAgent={onStopAgent}
                />
              )}
              <button
                type="button"
                className={cn(
                  'flex h-4 w-4 shrink-0 items-center justify-center rounded-[4px]',
                  'text-muted-foreground/60 hover:text-foreground hover:bg-foreground/[0.06]',
                  'focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
                  'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100',
                  isActive && 'opacity-100',
                  // Icon-only tabs have no room for the × in the layout — it
                  // overlays the icon on hover/focus instead (Chrome's pinned
                  // tabs do the same). Keyboard close still works (⌘W, U7).
                  iconOnly && 'absolute right-0 top-1/2 -translate-y-1/2 bg-background/80',
                )}
                aria-label={t('browserArea.tabStrip.closeTab', { title: tab.title })}
                onClick={(event) => {
                  event.stopPropagation()
                  closeTabWithFocus(tab.id)
                }}
                onPointerDown={(event) => event.stopPropagation()}
              >
                <X className="size-3" aria-hidden="true" />
              </button>
            </div>
          )
        })}
      </div>

      {overflowTabs.length > 0 && (
        <OverflowMenu
          tabs={overflowTabs}
          activeTabId={activeTabId}
          onActivateTab={onActivateTab}
        />
      )}

      <HeaderIconButton
        icon={<Plus className="size-4" aria-hidden="true" />}
        tooltip={t('browserArea.tabStrip.newTab')}
        aria-label={t('browserArea.tabStrip.newTab')}
        onClick={onOpenNewTab}
        className="h-7 w-6"
      />
      <HeaderIconButton
        icon={<ExternalLink className="size-3.5" aria-hidden="true" />}
        tooltip={t('browserArea.tabStrip.popOut')}
        aria-label={t('browserArea.tabStrip.popOut')}
        onClick={onPopOut}
        className="h-7 w-6"
      />
      <HeaderIconButton
        icon={<PanelRightClose className="size-4" aria-hidden="true" />}
        tooltip={t('browserArea.tabStrip.collapse')}
        aria-label={t('browserArea.tabStrip.collapse')}
        onClick={onCollapse}
        className="h-7 w-6"
      />
    </div>
  )
}

// ---------------------------------------------------------------------------
// 「∨」 overflow — every tab by title, activatable from the dropdown.
// ---------------------------------------------------------------------------

function OverflowMenu({ tabs, activeTabId, onActivateTab }: {
  tabs: BrowserAreaTabInfo[]
  activeTabId: string | null
  onActivateTab: (tabId: string) => void
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  return (
    <SimpleDropdown
      align="start"
      onOpenChange={setOpen}
      trigger={
        <HeaderIconButton
          icon={<ChevronDown className="size-4" aria-hidden="true" />}
          aria-label={t('browserArea.tabStrip.overflow')}
          aria-haspopup="menu"
          aria-expanded={open}
          className="h-7 w-6"
        />
      }
    >
      {tabs.map((tab) => {
        const Icon = tabIcon(tab.kind)
        return (
          <SimpleDropdownItem
            key={tab.id}
            onClick={() => onActivateTab(tab.id)}
          >
            <span className="flex items-center gap-2 min-w-0">
              <Icon className="size-3.5 shrink-0" aria-hidden="true" />
              <span className="truncate">{tab.title}</span>
              {tab.id === activeTabId && <span aria-hidden="true">✓</span>}
            </span>
          </SimpleDropdownItem>
        )
      })}
    </SimpleDropdown>
  )
}

// ---------------------------------------------------------------------------
// The 「助手」 badge — a DOM button (Plan decision E a11y), not a decoration.
// Visible ONLY while the assistant holds the tab this round (operating or
// taken over — U4a r1 M4); operating → take over + stop, taken over → hand
// back; a stopped round or an idle session shows nothing (Spec D8).
// ---------------------------------------------------------------------------

interface AgentBadgeProps {
  operating: boolean
  supported: boolean
  mode: BrowserAreaAgentControl['mode']
  sessionId: string
  onTakeOver: (sessionId: string) => void
  onHandBack: (sessionId: string) => void
  onStopAgent: (sessionId: string) => void
}

function AgentBadge({ operating, supported, mode, sessionId, onTakeOver, onHandBack, onStopAgent }: AgentBadgeProps) {
  const { t } = useTranslation()
  const [menuOpen, setMenuOpen] = useState(false)
  return (
    <SimpleDropdown
      align="start"
      disabled={!supported}
      onOpenChange={setMenuOpen}
      trigger={
        <button
          type="button"
          disabled={!supported}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          data-testid={`browser-area-agent-badge-${sessionId}`}
          title={supported ? t('browserArea.tabStrip.agentBadgeMenu') : t('browserArea.menu.unsupported')}
          className={cn(
            'flex h-4 shrink-0 items-center gap-0.5 rounded-[4px] px-1',
            'text-[11px] font-medium leading-none',
            'bg-primary/15 text-primary hover:bg-primary/25',
            'focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
            'disabled:pointer-events-none disabled:opacity-40',
            operating && 'bg-primary text-primary-foreground hover:bg-primary',
          )}
        >
          {t('browserArea.tabStrip.agentBadge')}
        </button>
      }
    >
      {operating ? (
        <>
          <SimpleDropdownItem onClick={() => onTakeOver(sessionId)}>
            {t('browserArea.menu.takeOver')}
          </SimpleDropdownItem>
          <SimpleDropdownItem variant="destructive" onClick={() => onStopAgent(sessionId)}>
            {t('browserArea.menu.stop')}
          </SimpleDropdownItem>
        </>
      ) : (
        <SimpleDropdownItem onClick={() => onHandBack(sessionId)}>
          {t('browserArea.menu.handBack')}
        </SimpleDropdownItem>
      )}
    </SimpleDropdown>
  )
}
