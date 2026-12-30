/**
 * POO-265 U4a — Spec D1 row 1: the browser area's tab strip.
 *
 * One row of tabs (type icon + title + ×; the assistant tab carries the
 * 「助手」 badge button opening the take-over/hand-back/stop menu while the
 * assistant HOLDS the tab this round — see `agentControlEngaged`), a 「＋」
 * new-tab button, and the host-conditional row-end actions (POO-368 rule 02):
 * the sidebar keeps 「弹出」/「收起」, while the popout carrier renders ONLY
 * 「放回主窗口」 (PanelLeftClose, the `browser-area-return-to-sidebar` testid
 * that moved here from the nav row's trailing slot) next to the ＋.
 *
 * Width behavior (U4a r1 M5 + r2 R4/R5/R6 — measured, not budgeted): the
 * rendered widths of the tabs and of the row CONTAINER decide everything, in
 * three levels (Spec D7). Everything fits with full titles → labeled.
 * Otherwise an equal per-tab budget that still leaves a readable title sliver
 * (`TAB_TRUNCATED_MIN`) → truncated titled tabs. Only below that do tabs
 * collapse to icon-only (a constant rendered width, `TAB_ICON_MIN`). If even
 * the icon row does not fit, the tabs that fit stay rendered — as a contiguous
 * window of the order that ALWAYS contains the active tab (r2 R5) — and the
 * rest move into the 「∨」 overflow dropdown; in BOTH modes the 「∨」 appears
 * as soon as tabs overflow. Labeled widths are remembered per tab, so growing
 * the container back restores titles.
 *
 * Icon-only tabs (r2 R1/R2) render the type icon plus — while the assistant
 * holds the tab — a compact 「助手」 dot pinned to the tab's top-right corner
 * that opens the same badge menu as the labeled pill. There is NO × on an
 * icon-only tab: the 18px tab has no room for one and the old floating ×
 * covered the entire tab (clicking it meant closing). Closing goes through
 * ⌘W / the context menu (U7) or the labeled tab's ×.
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
 *
 * POO-585 (plan §1-⑤/⑥): titles flex (the `max-w-[120px]` cap is gone —
 * `computeStripLayout` is untouched: fits = natural width, cramped = the
 * equal per-tab budget); a FILE tab's hover title is the two-line
 * filename + location face (the project cache path never leaks — plan §1-⑥);
 * the sidebar's 「弹出」 icon is the picture-in-picture glyph; and file tabs
 * carry a RENDERER context menu — 复制路径 / 用默认应用打开 (real local files
 * only) → 关闭 {{title}} (the same closeTab path as the tab's ✕, Main's
 * confirm chain included). Web/app tabs keep their truncation-only titles and
 * no context menu.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { useSetAtom } from 'jotai'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { Bookmark, ChevronDown, FileText, Globe, Layout, PanelLeftClose, PanelRightClose, PictureInPicture2, Plus, X } from 'lucide-react'
import { SimpleDropdown, SimpleDropdownItem, usePlatform } from '@polo-ai/ui'
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from '@/components/ui/context-menu'
import { HeaderIconButton } from '@/components/ui/HeaderIconButton'
import { BROWSER_AREA_ROW_BASE_CLASSNAME, BROWSER_AREA_TRAILING_ICON_CLASSNAME, fileTabHoverTitle } from './browser-area-row-geometry'
import { fileTabPathFromUrl, isFileTabUnboundReference } from './file-tab-menu-items'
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
/**
 * Smallest per-tab budget that still counts as the MIDDLE fold level (r2 R6):
 * `px-1.5`×2 (12) + the size-3.5 icon (14) + two `gap-1`s (8) + the × (16) =
 * 50px of fixed chrome, plus a ≥40px readable title sliver. Below this budget
 * titles cannot stay readable and the tabs fold to icon-only.
 */
export const TAB_TRUNCATED_MIN = 90

export type TabStripSizeMode = 'labeled' | 'truncated' | 'icons'

export interface TabStripLayout {
  mode: TabStripSizeMode
  /** Per-tab width cap in `truncated` mode (px); undefined otherwise. */
  truncatedWidth?: number
  /** Tabs that stay rendered, in order. */
  visibleIds: string[]
  /**
   * Tabs moved into the 「∨」 dropdown. A SUFFIX of the order — except when
   * the active tab would otherwise be hidden (r2 R5): the strip then slides a
   * contiguous window over the order, and the overflow can straddle it.
   */
  overflowIds: string[]
}

/**
 * Pure width rule (U4a r1 M5 + r2 R4/R6 — measured widths in, layout out).
 *
 * `tabWidths` are the RENDERED labeled widths per tab id; `containerWidth` is
 * the tab-row width (already net of the row-end actions — and, in the
 * overflow state, net of the mounted 「∨」 too: the button renders OUTSIDE
 * the measured row element and the flex row shrinks when it mounts, so NO
 * fixed reserve is subtracted here; r2 R4 — subtracting one double-counted
 * the 「∨」 and hid two tabs).
 *
 * Icon-only tabs have the constant `TAB_ICON_MIN` width. As long as the
 * overflow stays a plain suffix, a drop index computed over the rendered
 * (visible) tabs is also the index into the full list — the convention
 * `reorderIds` and Main's `moveTab` consume; in the slid-window case (r2 R5)
 * `mapRenderedDropIndexToFull` translates it back.
 */
export function computeStripLayout(
  tabWidths: Array<{ id: string; width: number }>,
  containerWidth: number,
): TabStripLayout {
  const allIds = tabWidths.map((tab) => tab.id)
  // POO-265 real-bug #1: the judgment must be a FIXED POINT at any width —
  // the layout the strip renders at w changes the measured width itself (the
  // 「∨」 mounts and the flex row shrinks), so a verdict that flips between
  // w and the rendered width makes the measure→setState loop oscillate into
  // React #185. `containerWidth <= 0` therefore takes the SAME branch as an
  // extremely narrow row — the overflow branch below keeps ≥ 1 tab and its
  // 「∨」 mounted, so a zero-width row stays a zero-width row (stable). The
  // old early return ("0 → everything fits") unmounted the 「∨」, the row
  // recovered, re-overflowed… — the captured oscillation (rowWidth
  // 16.85 ↔ 0, 51 sync commits → #185 → root error boundary).
  if (tabWidths.length === 0) {
    return { mode: 'labeled', visibleIds: allIds, overflowIds: [] }
  }
  const gapTotal = (tabWidths.length - 1) * TAB_STRIP_GAP
  const labeledTotal = tabWidths.reduce((sum, tab) => sum + Math.max(tab.width, TAB_ICON_MIN), 0) + gapTotal
  if (labeledTotal <= containerWidth) {
    return { mode: 'labeled', visibleIds: allIds, overflowIds: [] }
  }
  // Middle level (r2 R6): full titles don't fit, but an equal per-tab budget
  // still leaves a readable title sliver → truncated titled tabs.
  const budget = Math.floor((containerWidth - gapTotal) / tabWidths.length)
  if (budget >= TAB_TRUNCATED_MIN) {
    return { mode: 'truncated', truncatedWidth: budget, visibleIds: allIds, overflowIds: [] }
  }
  const iconsTotal = tabWidths.length * TAB_ICON_MIN + gapTotal
  if (iconsTotal <= containerWidth) {
    return { mode: 'icons', visibleIds: allIds, overflowIds: [] }
  }
  // Overflow: fill greedily from the start; keep at least one tab rendered.
  const perTab = TAB_ICON_MIN + TAB_STRIP_GAP
  const visibleCount = Math.min(tabWidths.length, Math.max(1, Math.floor((containerWidth + TAB_STRIP_GAP) / perTab)))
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

/**
 * Translate a drop index counted over the RENDERED tabs into the index into
 * the FULL order (dragged tab excluded — what `reorderIds` and Main's
 * `moveTab` consume). Identity when the rendered set is the plain prefix
 * (suffix overflow, r1 M5); what makes the r2 R5 slid window safe: the
 * insertion lands before the rendered tab at that slot, whose FULL-order
 * position — adjusted for the dragged tab sitting before it — is the index.
 */
export function mapRenderedDropIndexToFull(order: string[], renderedIds: string[], draggingId: string, renderedCount: number): number {
  const rendered = renderedIds.filter((id) => id !== draggingId)
  if (rendered.length === 0) return 0
  const atEnd = renderedCount >= rendered.length
  const anchorId = rendered[Math.min(renderedCount, rendered.length - 1)]!
  let index = order.indexOf(anchorId)
  if (index === -1) return 0
  if (atEnd) index += 1
  const draggedIndex = order.indexOf(draggingId)
  if (draggedIndex !== -1 && draggedIndex < index) index -= 1
  return Math.max(0, index)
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
  /**
   * Sidebar-only row-end action (POO-368 rule 02: the popout strip renders no
   * 「弹出」 — the area IS in its standalone window). Optional so the popout
   * host passes nothing instead of a dead handler.
   */
  onPopOut?: () => void
  /** Sidebar-only row-end action (the popout returns through 「放回主窗口」). */
  onCollapse?: () => void
  /**
   * POO-368 rule 02 (Q2 + B): popout-only row-end action — 「放回主窗口」
   * (PanelLeftClose) replaces the old pop-out / collapse pair and the nav
   * row's trailing slot; same `browser-area-return-to-sidebar` testid,
   * returnToSidebar only (no setCollapsed — same as the window close).
   */
  onReturnToSidebar?: () => void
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

/** POO-304 (D4): fact-entry tabs get the Bookmark icon (界面题 6 — the tab carries an entry title + fact icon); other file tabs keep FileText. */
function tabIcon(tab: Pick<BrowserAreaTabInfo, 'kind' | 'file'>): typeof Globe {
  if (tab.kind === 'file-html') {
    if (tab.file?.state === 'entry') return Bookmark
    return FileText
  }
  if (tab.kind === 'canvas') return Layout
  return Globe
}

/**
 * POO-585 (plan §1-⑤) — the FILE tab pill's renderer CONTEXT MENU (Radix, the
 * app's context-menu family; the Main-side native template
 * `fileTabContextMenuItems` is a separate, untouched surface): 复制路径 ·
 * 用默认应用打开 → separator → 关闭 {{title}}, the same `onCloseTab(tab.id)`
 * the ✕ rides (assistant tabs confirm in Main). The copy mirrors the ⋯ menu's
 * path-copy (decoded path + `copied` toast).
 *
 * The path items share the `canActOnLocalFile` guard (review P1-1): NO
 * unbound reference (`polo-ref://…` would be copied verbatim) and NO fact
 * entry — a tab with neither path item renders 关闭 ONLY, without the
 * divider. A MISSING tab keeps 复制路径 (its clicked path still exists, plan
 * §1.7 menu table) but loses 用默认应用打开 (review P3-d: nothing to open).
 * Web / canvas tabs get no context menu (plan §1-⑤: 不加).
 */
function FileTabContextMenu({ tab, onCloseTab, children }: {
  tab: BrowserAreaTabInfo
  onCloseTab: (tabId: string) => void
  children: ReactElement
}) {
  const { t } = useTranslation()
  const platform = usePlatform()
  const path = fileTabPathFromUrl(tab.url)
  const canActOnLocalFile = !isFileTabUnboundReference(tab.url) && tab.file?.state !== 'entry'
  const canOpenWithDefaultApp = canActOnLocalFile && tab.file?.state !== 'missing'
  const copyPath = useCallback(() => {
    void navigator.clipboard?.writeText?.(path).then(() => {
      toast.success(t('browserArea.file.copied'))
    }).catch(() => {})
  }, [path, t])
  const openWithDefaultApp = useCallback(() => {
    platform.onOpenFileExternal?.(path)
  }, [platform, path])
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent>
        {canActOnLocalFile && (
          <ContextMenuItem
            data-testid="browser-area-tab-menu-copy-path"
            onClick={copyPath}
          >
            {t('browserArea.file.copyPath')}
          </ContextMenuItem>
        )}
        {canOpenWithDefaultApp && (
          <ContextMenuItem
            data-testid="browser-area-tab-menu-open-default-app"
            onClick={openWithDefaultApp}
          >
            {t('browserArea.file.openWithDefaultApp')}
          </ContextMenuItem>
        )}
        {canActOnLocalFile && <ContextMenuSeparator />}
        <ContextMenuItem
          data-testid="browser-area-tab-menu-close"
          onClick={() => onCloseTab(tab.id)}
        >
          <span className="flex items-center gap-2 min-w-0">
            {/* POO-585 review P3-e (design d12): the close item carries the ✕. */}
            <X className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="truncate">{t('browserArea.tabStrip.closeTab', { title: tab.title })}</span>
          </span>
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  )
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
  onReturnToSidebar,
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
      setRowWidth((prev) => {
        // A zero BEFORE the first real measurement is "no layout yet" (a
        // fully collapsed pane, a test DOM without geometry), not a measured
        // collapse — stay unmeasured so every tab keeps rendering until a
        // real width arrives. A zero AFTER a measurement is real: store it so
        // the layout's fixed-point zero-width verdict applies (see
        // computeStripLayout — real-bug #1).
        if (prev == null && width <= 0) return prev
        return prev != null && Math.abs(prev - width) < 0.5 ? prev : width
      })
      let changed = false
      const next = new Map(labeledWidths)
      for (const tab of tabs) {
        // The title span only renders in labeled/truncated mode. Truncated
        // caps the tab width — recording THAT would poison the labeled memory
        // (a wider container must restore the NATURAL titles, r2 R6).
        if (!titleRefs.current.has(tab.id)) continue
        if (layout && layout.mode !== 'labeled') continue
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
    // `null` = never measured ("nothing decided yet"); a MEASURED 0 must flow
    // into computeStripLayout — treating it as unmeasured rendered everything
    // labeled, unmounted the 「∨」, let the row recover and re-overflow: the
    // real-bug #1 oscillation (see computeStripLayout).
    if (rowWidth == null) return null
    const base = computeStripLayout(
      tabs.map((tab) => ({ id: tab.id, width: labeledWidths.get(tab.id) ?? TAB_ICON_MIN * 2 })),
      rowWidth,
    )
    // U4a r2 R5: an active tab parked in 「∨」 is invisible and inactivatable.
    // Slide a contiguous window of the order so the active tab stays rendered
    // (minimal deviation: the plain prefix whenever it already contains the
    // active tab). `mapRenderedDropIndexToFull` keeps the drag contract exact.
    const overflowSet = new Set(base.overflowIds)
    if (base.overflowIds.length > 0 && activeTabId && overflowSet.has(activeTabId)) {
      const capacity = base.visibleIds.length
      const activeIndex = tabs.findIndex((tab) => tab.id === activeTabId)
      if (activeIndex >= 0) {
        const start = Math.max(0, activeIndex - capacity + 1)
        const visible = tabs.slice(start, start + capacity).map((tab) => tab.id)
        const visibleSet = new Set(visible)
        return { ...base, visibleIds: visible, overflowIds: tabs.filter((tab) => !visibleSet.has(tab.id)).map((tab) => tab.id) }
      }
    }
    return base
  }, [tabs, labeledWidths, rowWidth, activeTabId])
  const iconOnly = layout?.mode === 'icons'
  const truncated = layout?.mode === 'truncated'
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
    /** FULL visible-order ids (may exceed the rendered window, r2 R5). */
    order: string[]
    /** Ids actually rendered in the row (a contiguous window in overflow). */
    renderedIds: string[]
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
    const renderedDrop = computeDropIndex(state.rects, event.clientX, state.tabId)
    const dropIndex = mapRenderedDropIndexToFull(state.order, state.renderedIds, state.tabId, renderedDrop)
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
    // Snapshot the FULL order plus the rendered window separately: in the r2
    // R5 window the two differ and the drop index must map between them.
    dragStateRef.current = {
      tabId,
      order: tabs.map((tab) => tab.id),
      renderedIds: visibleTabs.map((tab) => tab.id),
      rects,
      moved: false,
    }
    beginDrag({ key: areaKey, tabId })
    document.addEventListener('pointermove', handlePointerMoveRef.current)
    document.addEventListener('pointerup', handlePointerUpRef.current)
    document.addEventListener('pointercancel', handlePointerCancelRef.current)
  }, [tabs, visibleTabs, areaKey, beginDrag])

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

  const handleTabClick = (tabId: string, event: React.MouseEvent) => {
    if (suppressActivateRef.current) {
      suppressActivateRef.current = false
      // r2 R7: only a REAL user click (pointer detail ≥ 1) after a moved drag
      // is the dropped-activation risk — a programmatic `click()` (detail 0)
      // must not be swallowed by drag residue.
      if (event.detail > 0) return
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

  // U4a r2 R3: removals that do NOT go through the × (a broadcast removal
  // today, ⌘W in U7) leave `document.activeElement` on BODY. Track the
  // focused tab; when it disappears while focus fell back to the body / the
  // detached node, hand focus to the neighbor that took its slot (right
  // first, then left) — the same landing spot the × path picks.
  const focusedTabRef = useRef<{ id: string; index: number } | null>(null)
  useLayoutEffect(() => {
    const active = document.activeElement as HTMLElement | null
    const activeOnTab =
      !!active && active !== document.body && active.isConnected && active.hasAttribute('data-tab-id')
    if (activeOnTab) {
      const id = active!.getAttribute('data-tab-id')!
      focusedTabRef.current = { id, index: visibleTabs.findIndex((tab) => tab.id === id) }
      return
    }
    const prev = focusedTabRef.current
    if (!prev || prev.index < 0) return
    if (visibleTabs.some((tab) => tab.id === prev.id)) return
    const neighbor = visibleTabs[prev.index] ?? visibleTabs[prev.index - 1]
    if (!neighbor) return
    const el = tabRefs.current.get(neighbor.id)
    if (el) {
      el.focus()
      focusedTabRef.current = { id: neighbor.id, index: visibleTabs.findIndex((tab) => tab.id === neighbor.id) }
    }
  })

  return (
    <div
      className={`${BROWSER_AREA_ROW_BASE_CLASSNAME} border-b border-border bg-background/60`}
      data-testid="browser-area-tab-strip"
      data-host={host}
    >
      <div
        ref={rowRef}
        role="tablist"
        aria-orientation="horizontal"
        aria-label={t(host === 'popout' ? 'browserArea.tabStrip.labelPopout' : 'browserArea.tabStrip.label')}
        className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden"
        data-testid="browser-area-tab-row"
      >
        {visibleTabs.map((tab, tabIndex) => {
          const Icon = tabIcon(tab)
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
          const pill = (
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
                'group relative flex h-7 min-w-0 items-center gap-1 rounded-md shrink-0 touch-none',
                iconOnly ? 'px-0.5' : 'px-1.5',
                // Truncated tabs are capped to the equal budget; clip the
                // (shrunk) title instead of painting over the neighbor (r2 R6).
                truncated && 'overflow-hidden',
                'text-[12px] text-muted-foreground transition-colors',
                'focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
                isActive && 'bg-foreground/[0.06] text-foreground',
                !isActive && 'hover:bg-foreground/[0.03] hover:text-foreground/80',
                isFlashing && 'animate-pulse motion-reduce:animate-none text-foreground',
              )}
              style={truncated && layout?.truncatedWidth != null ? { width: layout.truncatedWidth } : undefined}
              onPointerDown={(event) => startPointerDrag(tab.id, event)}
              onClick={(event) => handleTabClick(tab.id, event)}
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
              title={tab.kind === 'file-html'
                ? // POO-585 (plan §1-⑥): file tabs ALWAYS carry the two-line
                  // filename + location face (the project cache path never
                  // leaks; entry/unbound = name only).
                  fileTabHoverTitle(tab, t)
                : (layout && layout.mode !== 'labeled' ? tab.title : undefined)}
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
                  className="truncate"
                >
                  {tab.title}
                </span>
              )}
              {isAgent && engaged && (
                <AgentBadge
                  compact={iconOnly}
                  operating={operating}
                  supported={supported}
                  mode={mode}
                  sessionId={sessionId}
                  onTakeOver={onTakeOver}
                  onHandBack={onHandBack}
                  onStopAgent={onStopAgent}
                />
              )}
              {/* r2 R1: icon-only tabs render NO ×. The old floating × was 16px
                  over an 18px tab — clicking the tab anywhere meant closing it.
                  Close goes through ⌘W / the context menu (U7) or the labeled
                  tab's ×. */}
              {!iconOnly && (
                <button
                  type="button"
                  className={cn(
                    'flex h-4 w-4 shrink-0 items-center justify-center rounded-sm',
                    'text-muted-foreground/60 hover:text-foreground hover:bg-foreground/[0.06]',
                    'focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
                    'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100',
                    isActive && 'opacity-100',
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
              )}
            </div>
          )
          // POO-585 (plan §1-⑤): file pills carry the renderer context menu
          // (复制路径 / 用默认应用打开 / 关闭); web / canvas pills render bare.
          return tab.kind === 'file-html' ? (
            <FileTabContextMenu key={tab.id} tab={tab} onCloseTab={onCloseTab}>
              {pill}
            </FileTabContextMenu>
          ) : pill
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
        className={BROWSER_AREA_TRAILING_ICON_CLASSNAME}
      />
      {/* POO-368 rule 02 (Q2+B): host-conditional row-end actions. The sidebar
          keeps the ＋ / 弹出 / 收起 trio (U1 review P2-3: each action button
          renders ONLY when its handler is wired — no dead button can leak);
          the popout window renders ONLY ＋ + 「放回主窗口」 (returnToSidebar —
          no pop-out of an already standalone area, no in-window collapse) and
          carries the `browser-area-return-to-sidebar` testid that moved here
          from the nav row's trailing slot. */}
      {host === 'popout' ? (
        onReturnToSidebar ? (
          <HeaderIconButton
            icon={<PanelLeftClose className="size-4" aria-hidden="true" />}
            tooltip={t('browserArea.window.return')}
            aria-label={t('browserArea.window.return')}
            data-testid="browser-area-return-to-sidebar"
            onClick={onReturnToSidebar}
            className={BROWSER_AREA_TRAILING_ICON_CLASSNAME}
          />
        ) : null
      ) : (
        <>
          {onPopOut && (
            <HeaderIconButton
              icon={<PictureInPicture2 className="size-3.5" aria-hidden="true" />}
              tooltip={t('browserArea.tabStrip.popOut')}
              aria-label={t('browserArea.tabStrip.popOut')}
              onClick={onPopOut}
              className={BROWSER_AREA_TRAILING_ICON_CLASSNAME}
            />
          )}
          {onCollapse && (
            <HeaderIconButton
              icon={<PanelRightClose className="size-4" aria-hidden="true" />}
              tooltip={t('browserArea.tabStrip.collapse')}
              aria-label={t('browserArea.tabStrip.collapse')}
              onClick={onCollapse}
              className={BROWSER_AREA_TRAILING_ICON_CLASSNAME}
            />
          )}
        </>
      )}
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
          className={BROWSER_AREA_TRAILING_ICON_CLASSNAME}
        />
      }
    >
      {tabs.map((tab) => {
        const Icon = tabIcon(tab)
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
// Labeled/truncated tabs render the pill; icon-only tabs render the COMPACT
// variant (r2 R2): a small dot pinned to the tab's top-right corner that
// opens the SAME menu, never covers the (spinning) type icon, and stays too
// small to eat the tab body's clicks.
// ---------------------------------------------------------------------------

interface AgentBadgeProps {
  operating: boolean
  supported: boolean
  mode: BrowserAreaAgentControl['mode']
  sessionId: string
  /** Icon-only tabs: the compact corner dot instead of the pill. */
  compact?: boolean
  onTakeOver: (sessionId: string) => void
  onHandBack: (sessionId: string) => void
  onStopAgent: (sessionId: string) => void
}

function AgentBadge({ operating, supported, mode, sessionId, compact = false, onTakeOver, onHandBack, onStopAgent }: AgentBadgeProps) {
  const { t } = useTranslation()
  const [menuOpen, setMenuOpen] = useState(false)
  const menuTitle = supported ? t('browserArea.tabStrip.agentBadgeMenu') : t('browserArea.menu.unsupported')
  return (
    <SimpleDropdown
      align="start"
      disabled={!supported}
      onOpenChange={setMenuOpen}
      trigger={
        compact ? (
          <button
            type="button"
            disabled={!supported}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-label={menuTitle}
            data-testid={`browser-area-agent-badge-${sessionId}`}
            data-variant="dot"
            title={menuTitle}
            className={cn(
              // 6px in the tab's top-right corner: the 14px icon is vertically
              // centered (y 7–21 in the 28px tab), the dot sits at y 0–6 — no
              // overlap, so the operating spin stays fully visible.
              'absolute right-0 top-0 z-10 size-1.5 rounded-full',
              'bg-primary ring-1 ring-background',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
              'disabled:pointer-events-none disabled:opacity-40',
            )}
          />
        ) : (
          <button
            type="button"
            disabled={!supported}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            data-testid={`browser-area-agent-badge-${sessionId}`}
            data-variant="pill"
            title={menuTitle}
            className={cn(
              'flex h-4 shrink-0 items-center gap-0.5 rounded-sm px-1',
              'text-[11px] font-medium leading-none',
              'bg-primary/15 text-primary hover:bg-primary/25',
              'focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
              'disabled:pointer-events-none disabled:opacity-40',
              operating && 'bg-primary text-primary-foreground hover:bg-primary',
            )}
          >
            {t('browserArea.tabStrip.agentBadge')}
          </button>
        )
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
