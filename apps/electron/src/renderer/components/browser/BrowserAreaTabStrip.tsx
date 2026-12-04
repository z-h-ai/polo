/**
 * POO-265 U4a — Spec D1 row 1: the browser area's tab strip.
 *
 * One row of tabs (type icon + title + ×; the assistant tab carries the
 * 「助手」 badge button opening the take-over/hand-back/stop menu), a 「＋」
 * new-tab button, and the row-end 「弹出」/「收起」 actions (popout wiring is
 * U6 — the button and its callback exist from day one).
 *
 * Width behavior (Plan review item, judged on the ROW CONTAINER width):
 * below `TAB_LABEL_MIN` per-tab budget every tab collapses to icon-only and
 * the 「∨」 overflow dropdown appears listing every tab by title (activatable
 * from the dropdown). 240px container with 5 tabs ⇒ all icon-only + 「∨」.
 *
 * Drag reorder is optimistic: pointer-down snapshots the visible order,
 * pointer-move previews reorderings locally (broadcasts cannot snap the row
 * back while the drag is live — see atoms/browser-area.ts), pointer-up sends
 * `onMoveTab` and keeps the local order until Main's confirming broadcast.
 *
 * The assistant tab's 「助手」 badge is a DOM button (Plan decision E
 * accessibility): readable name, `aria-expanded` menu, keyboard reachable;
 * the menu drives the same `sessions:browserControl` RPC as the native
 * overlay capsule (take over / stop; while taken over or stopped: hand back).
 * Closing an assistant tab confirms in MAIN (U2) — this component just calls
 * `closeTab`.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { useSetAtom } from 'jotai'
import { useTranslation } from 'react-i18next'
import { ChevronDown, ExternalLink, FileText, Globe, Layout, PanelRightClose, Plus, X } from 'lucide-react'
import { SimpleDropdown, SimpleDropdownItem } from '@polo-ai/ui'
import { HeaderIconButton } from '@/components/ui/HeaderIconButton'
import { useRovingTabIndex } from '@/hooks/keyboard/useRovingTabIndex'
import {
  agentControlEngaged,
  beginBrowserAreaTabDragAtom,
  endBrowserAreaTabDragAtom,
  previewBrowserAreaTabDragAtom,
  type BrowserAreaAgentControl,
} from '@/atoms/browser-area'
import { cn } from '@/lib/utils'
import type { BrowserAreaTabInfo } from '../../../shared/types'

export type BrowserAreaTabStripHost = 'sidebar' | 'popout'

/** Width kept for the row-end actions (＋ + 弹出 + 收起 + gaps). */
export const TAB_STRIP_OPS_RESERVE = 96
/** Per-tab budget below which tabs collapse to icon-only (and 「∨」 appears). */
export const TAB_LABEL_MIN = 88
/** Per-tab budget below which even icon-only tabs overflow the row (still icons + 「∨」). */
export const TAB_ICON_MIN = 24

export type TabStripSizeMode = 'labeled' | 'icons'

/**
 * Pure width rule (Plan: judged on the tab-row CONTAINER width).
 * 240px container, 5 tabs → (240 − 96) / 5 = 28.8 ≥ 24 → all icons + dropdown.
 */
export function computeTabStripMode(containerWidth: number, tabCount: number): TabStripSizeMode {
  if (tabCount <= 0) return 'labeled'
  const budget = (containerWidth - TAB_STRIP_OPS_RESERVE) / tabCount
  return budget < TAB_LABEL_MIN ? 'icons' : 'labeled'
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
  /** Drop handler — the optimistic local order is already applied. */
  onMoveTab: (tabId: string, toIndex: number) => void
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
  const [rowWidth, setRowWidth] = useState<number | null>(null)

  useEffect(() => {
    const el = rowRef.current
    if (!el) return
    const measure = () => setRowWidth(el.getBoundingClientRect().width || el.clientWidth || null)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [tabs.length])

  const sizeMode: TabStripSizeMode = rowWidth == null ? 'labeled' : computeTabStripMode(rowWidth, tabs.length)
  const iconOnly = sizeMode === 'icons'

  const engaged = agentControlEngaged(agentControl)
  const supported = agentControl?.supported ?? false
  const mode = agentControl?.mode ?? 'none'

  const roving = useRovingTabIndex({
    items: tabs,
    getId: (tab) => tab.id,
    orientation: 'horizontal',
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
      move(state.tabId, toIndex)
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
    if (tabs.length < 2) return
    event.preventDefault()
    const rects: Array<{ id: string; left: number; width: number }> = []
    for (const tab of tabs) {
      const el = tabRefs.current.get(tab.id)
      const rect = el?.getBoundingClientRect()
      rects.push({ id: tab.id, left: rect?.left ?? 0, width: rect?.width ?? 0 })
    }
    dragStateRef.current = { tabId, order: tabs.map((tab) => tab.id), rects, moved: false }
    beginDrag({ key: areaKey, tabId })
    document.addEventListener('pointermove', handlePointerMoveRef.current)
    document.addEventListener('pointerup', handlePointerUpRef.current)
    document.addEventListener('pointercancel', handlePointerCancelRef.current)
  }, [tabs, areaKey, beginDrag])

  useEffect(() => () => {
    document.removeEventListener('pointermove', handlePointerMoveRef.current)
    document.removeEventListener('pointerup', handlePointerUpRef.current)
    document.removeEventListener('pointercancel', handlePointerCancelRef.current)
  }, [])

  const flashing = new Set(flashingTabIds)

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
        {tabs.map((tab, index) => {
          const Icon = tabIcon(tab.kind)
          const isAgent = tab.role === 'agent'
          const isActive = tab.id === activeTabId
          const agentEngaged = isAgent && engaged
          const isFlashing = flashing.has(tab.id)
          // Keep BOTH registrations: the roving tabindex ref (focus) and the
          // drag-rect ref (pointer geometry during a reorder).
          const { ref: rovingRef, ...rovingProps } = roving.getItemProps(tab, index)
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
                'group flex h-7 min-w-0 items-center gap-1 rounded-[6px] px-1.5 shrink-0',
                'text-[12px] text-muted-foreground transition-colors',
                'focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
                isActive && 'bg-foreground/[0.06] text-foreground',
                !isActive && 'hover:bg-foreground/[0.03] hover:text-foreground/80',
                isFlashing && 'animate-pulse motion-reduce:animate-none text-foreground',
              )}
              onPointerDown={(event) => startPointerDrag(tab.id, event)}
              onClick={() => onActivateTab(tab.id)}
              title={iconOnly ? tab.title : undefined}
            >
              <Icon
                className={cn(
                  'size-3.5 shrink-0',
                  agentEngaged && 'animate-spin motion-reduce:animate-none text-primary',
                )}
                aria-hidden="true"
              />
              {!iconOnly && (
                <span className="truncate max-w-[120px]">{tab.title}</span>
              )}
              {isAgent && (
                <AgentBadge
                  engaged={agentEngaged}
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
                  'ml-auto flex h-4 w-4 shrink-0 items-center justify-center rounded-[4px]',
                  'text-muted-foreground/60 hover:text-foreground hover:bg-foreground/[0.06]',
                  'focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
                  'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100',
                  isActive && 'opacity-100',
                )}
                aria-label={t('browserArea.tabStrip.closeTab', { title: tab.title })}
                onClick={(event) => {
                  event.stopPropagation()
                  onCloseTab(tab.id)
                }}
                onPointerDown={(event) => event.stopPropagation()}
              >
                <X className="size-3" aria-hidden="true" />
              </button>
            </div>
          )
        })}
      </div>

      {iconOnly && tabs.length > 0 && (
        <OverflowMenu
          tabs={tabs}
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
        tooltip={t('browserPane.sidebar.detach')}
        aria-label={t('browserPane.sidebar.detach')}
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
// mode 'none' → take over + stop; taken_over / stopped → hand back.
// ---------------------------------------------------------------------------

interface AgentBadgeProps {
  engaged: boolean
  supported: boolean
  mode: BrowserAreaAgentControl['mode']
  sessionId: string
  onTakeOver: (sessionId: string) => void
  onHandBack: (sessionId: string) => void
  onStopAgent: (sessionId: string) => void
}

function AgentBadge({ engaged, supported, mode, sessionId, onTakeOver, onHandBack, onStopAgent }: AgentBadgeProps) {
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
            'text-[10px] font-medium leading-none',
            'bg-primary/15 text-primary hover:bg-primary/25',
            'focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
            'disabled:pointer-events-none disabled:opacity-40',
            engaged && 'bg-primary text-primary-foreground hover:bg-primary',
          )}
        >
          {t('browserArea.tabStrip.agentBadge')}
        </button>
      }
    >
      {mode === 'none' ? (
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
