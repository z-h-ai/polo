/**
 * PanelStackContainer
 *
 * Horizontal layout container for ALL panels:
 * Sidebar → Navigator → Content Panel(s) with resize sashes.
 *
 * Content panels use CSS flex-grow with their proportions as weights:
 * - Each panel gets `flex: <proportion> 1 0px` with `min-width: PANEL_MIN_WIDTH`
 * - Flex distributes available space proportionally — panels fill the viewport
 * - When panels hit min-width, overflow-x: auto kicks in naturally
 *
 * Sidebar and Navigator are NOT part of the proportional layout —
 * they have their own fixed/user-resizable widths managed by AppShell.
 * They just reduce the available width for content panels and scroll with everything else.
 *
 * The right sidebar stays OUTSIDE this container.
 *
 * Compact mode (mobile / narrow window):
 * The flex layout is replaced with an absolute-positioned, transform-animated
 * stack — navigator and the focused content panel both stay mounted and slide
 * in/out via CompactPanelTransition. This produces an iOS UINavigationController
 * feel rather than a CSS reflow.
 */

import { useRef, useEffect, useMemo, useCallback } from 'react'
import { useAtomValue } from 'jotai'
import { motion, useReducedMotion } from 'motion/react'
import { cn } from '@/lib/utils'
import { panelStackAtom, focusedPanelIdAtom, focusedPanelRouteAtom } from '@/atoms/panel-stack'
import { parseRouteToNavigationState } from '../../../shared/route-parser'
import { isDetailNavState } from '@/lib/nav-helpers'
import { OVERLAY_SELECTORS } from '@/lib/overlay-detection'
import { useRegisterDismissibleLayer } from '@/context/DismissibleLayerContext'
import { PanelSlot } from './PanelSlot'
import { PanelResizeSash } from './PanelResizeSash'
import { CompactPanelTransition } from './CompactPanelTransition'
import {
  clampSessionListWidth,
  CATEGORY_NAV_OVERLAY_LAYER_ID,
  SESSION_LIST_OVERLAY_LAYER_ID,
} from './session-list-layout'
import {
  PANEL_GAP,
  PANEL_EDGE_INSET,
  PANEL_STACK_BOTTOM_GAP,
  PANEL_STACK_VERTICAL_OVERFLOW,
  RADIUS_EDGE,
  RADIUS_INNER,
} from './panel-constants'

/** Spring transition matching AppShell's sidebar/navigator animation */
const PANEL_SPRING = { type: 'spring' as const, stiffness: 600, damping: 49 }

/** Visual breathing room between the fixed compact TopBar and the first panel. */
const COMPACT_PANEL_TOP_GAP = 8

/**
 * Portal-rendered overlay content that must not read as an "outside click" on
 * the floating session list: the shared overlay list (dialogs, menus,
 * popovers, drawers, inline menus…) plus Radix's popper wrapper (the
 * positioning box around dropdown/menu/popover content) and the bare ARIA
 * menu/listbox roles that list-internal pickers use without a data-slot.
 */
const PORTAL_OVERLAY_SELECTOR = [
  ...OVERLAY_SELECTORS,
  '[role="menu"]',
  '[role="listbox"]',
  '[data-radix-popper-content-wrapper]',
].join(', ')

interface PanelStackContainerProps {
  sidebarSlot: React.ReactNode
  sidebarWidth: number
  /**
   * POO-434 U3 (Q16-A): the classification sidebar (S1) floats as an overlay
   * instead of its yielded column — the navigator itself stays a COLUMN here
   * (the session-list overlay form keeps the main switch in restore mode and
   * never reaches this). AppShell derives the flag from the space decision;
   * the column slot then renders nothing and the sidebar mounts in the
   * floating layer below, exactly once.
   */
  sidebarAsOverlay?: boolean
  /** Whether that overlay is currently open (animated in place, never unmounted while in overlay mode). */
  sidebarOverlayOpen?: boolean
  /** Pixel width of the floating sidebar overlay (AppShell passes sidebarWidth). */
  sidebarOverlayWidth?: number
  /** Outside pointerdown / Esc (via the dismissible-layer bridge) closes the overlay. */
  onSidebarOverlayClose?: () => void
  navigatorSlot: React.ReactNode
  navigatorWidth: number
  isSidebarAndNavigatorHidden: boolean
  /**
   * POO-253 v2: when non-empty, renders a full-cover layer over the CONTENT
   * PANEL AREA only (sidebar and navigator stay visible; the chat panel
   * underneath stays mounted). Both the desktop and the compact branches
   * honor it; the panel-stack atom is untouched.
   */
  contentOverlay?: React.ReactNode
  /**
   * POO-253 v2 (render-review R4-1): COMPACT only — while the skills view is
   * open with nothing selected (overlay 'hidden'), the navigator list is the
   * foreground even if a chat/detail route is focused; without this the
   * 「返回技能列表」 would land on the chat that sat under the skills view.
   */
  forceNavigatorVisible?: boolean
  isRightSidebarVisible?: boolean
  /** Compact mode: single-panel, list/content toggle (mobile or narrow window) */
  isCompact?: boolean
  isResizing?: boolean
  /** POO-249 PROJ-UI-09: collapsed or small-desktop auto — the session list floats as an overlay instead of occupying a column. */
  navigatorAsOverlay?: boolean
  /** Whether that overlay is currently open (animated in place, never unmounted while in overlay mode). */
  navigatorOverlayOpen?: boolean
  /** Pixel width of the floating session list (AppShell passes sessionListWidth). */
  navigatorOverlayWidth?: number
  /** Visual preview indicator while dragging the session list sash below the collapse threshold. */
  navigatorCollapsePreview?: boolean
  /** Outside pointerdown / Esc (via the dismissible-layer bridge) closes the overlay. */
  onNavigatorOverlayClose?: () => void
  /** Debounced hover trigger callbacks for left-edge hover zone and floating overlay. */
  onNavigatorHoverEnter?: () => void
  onNavigatorHoverLeave?: () => void
  /**
   * POO-398 规则 05/07 (LSB-10): right-drag from the floating overlay's edge
   * ONLY adjusts the overlay width — the ≥40px restore-to-column semantics
   * are retired. Called live on mousemove and once more on mouseup.
   */
  onNavigatorOverlayWidthChange?: (width: number) => void
  /** Mouseup at the end of an overlay width drag (persist point for AppShell). */
  onNavigatorOverlayResizeEnd?: () => void
  /** Notifies AppShell while the user is actively dragging the floating overlay's right edge. */
  onNavigatorOverlayDraggingChange?: (dragging: boolean) => void
}

export function PanelStackContainer({
  sidebarSlot,
  sidebarWidth,
  sidebarAsOverlay = false,
  sidebarOverlayOpen = false,
  sidebarOverlayWidth,
  onSidebarOverlayClose,
  navigatorSlot,
  navigatorWidth,
  isSidebarAndNavigatorHidden,
  contentOverlay,
  forceNavigatorVisible = false,
  isRightSidebarVisible,
  isCompact = false,
  isResizing,
  navigatorAsOverlay = false,
  navigatorOverlayOpen = false,
  navigatorOverlayWidth,
  navigatorCollapsePreview = false,
  onNavigatorOverlayClose,
  onNavigatorHoverEnter,
  onNavigatorHoverLeave,
  onNavigatorOverlayWidthChange,
  onNavigatorOverlayResizeEnd,
  onNavigatorOverlayDraggingChange,
}: PanelStackContainerProps) {
  const panelStack = useAtomValue(panelStackAtom)
  const focusedPanelId = useAtomValue(focusedPanelIdAtom)
  const focusedRoute = useAtomValue(focusedPanelRouteAtom)
  // 复查 P3: the hover handle's inline opacity fade only transitions when
  // motion is allowed (reduced-motion users get the instant flip).
  const reduceMotion = useReducedMotion()

  const contentPanels = panelStack

  // Compact mode: drill-in is "detail focused", not just "session selected".
  // For sessions: a session is selected. For settings: a subpage is selected.
  // For sources/skills/automations: a detail entity is selected.
  // POO-253 v2: an active contentOverlay (skills detail/review/empty) counts
  // as focused content too — the compact detail region slides in to host it.
  // POO-253 v2 (render-review R4-1): `forceNavigatorVisible` pulls the
  // navigator back to the foreground even while a chat/detail route is
  // focused — the skills view in compact with NOTHING selected (overlay
  // 'hidden') IS the navigator, and 返回技能列表 must land on the LIST,
  // not on the chat that happened to sit under the skills view.
  const isContentOverlayActive = contentOverlay != null && contentOverlay !== false
  // POO-393 U1: the POO-268 frameless stoplight wrapper around the overlay is
  // retired — the permanent TopBar owns the macOS traffic lights again, so
  // the skills/prompts overlay top bars never sit in the lights' lane (the
  // focused-window path inside MainContentPanel is untouched).
  const contentOverlayNode = isContentOverlayActive ? contentOverlay : null
  const focusedNavState = focusedRoute ? parseRouteToNavigationState(focusedRoute) : null
  const isDetailFocused = isDetailNavState(focusedNavState)
  const hasSelectedContent = (isCompact && isDetailFocused && !forceNavigatorVisible) || isContentOverlayActive

  // POO-253 v2 (render-review R1-12): while the skills overlay covers the
  // CONTENT PANEL AREA, the chat panels underneath stay mounted — they must
  // also leave the Tab order and the a11y tree (same `inert` contract as the
  // closed floating session list, FX4 N1). A `display: contents` wrapper keeps
  // the flex layout untouched while carrying the attribute.
  // POO-253 v2 (render-review R3-4/N3): `isCompact` is a dependency — crossing
  // the 768px boundary swaps the wrapper ELEMENT (compact ⇄ desktop branch),
  // so the attribute must be re-applied to the new wrapper.
  const coveredPanelsRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    const el = coveredPanelsRef.current
    if (!el) return
    if (isContentOverlayActive) el.setAttribute('inert', '')
    else el.removeAttribute('inert')
  }, [isContentOverlayActive, isCompact])

  // POO-253 v2 (render-review R3-5/N4): opening the overlay moves focus INTO
  // it (its first interactive control — the detail/empty 返回对话, the review
  // 返回技能列表); closing hands focus back to the element that held it, so
  // keyboard/AT users are never stranded on the (now inert) covered panels.
  // POO-253 v2 (render-review R4-4): `isCompact` is a dependency — crossing
  // the 768px boundary rebuilds the overlay ELEMENT (the branch swaps), so
  // focus moves back inside the new element; the ORIGINAL restore target is
  // preserved (a body activeElement at that moment is just the dropped focus
  // of the unmounted overlay, never the real holder).
  const contentOverlayRef = useRef<HTMLDivElement | null>(null)
  const contentOverlayPreviousFocusRef = useRef<HTMLElement | null>(null)
  useEffect(() => {
    if (isContentOverlayActive) {
      const current = document.activeElement instanceof HTMLElement ? document.activeElement : null
      if (current && current !== document.body) {
        contentOverlayPreviousFocusRef.current = current
      }
      const firstControl = contentOverlayRef.current?.querySelector<HTMLElement>(
        'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
      )
      firstControl?.focus()
    } else {
      contentOverlayPreviousFocusRef.current?.focus?.()
      contentOverlayPreviousFocusRef.current = null
    }
  }, [isContentOverlayActive, isCompact])

  const visiblePanels = isCompact
    ? contentPanels.filter(e => e.id === focusedPanelId).slice(0, 1)
    : contentPanels

  const scrollRef = useRef<HTMLDivElement>(null)
  const prevCountRef = useRef(contentPanels.length)

  const hasSidebar = sidebarWidth > 0
  // Desktop: navigator is shown when AppShell asks for it. Compact: navigator
  // is always mounted (transform-hidden when detail-focused) so the slide can
  // animate both slots in lockstep.
  const hasNavigator = isCompact ? navigatorWidth > 0 : navigatorWidth > 0
  const isMultiPanel = visiblePanels.length > 1
  const isLeftEdge = !hasSidebar && !hasNavigator

  // Auto-scroll to newly pushed content panel (desktop multi-panel only).
  // Compact mode is single-panel so there's nothing to scroll into view.
  useEffect(() => {
    if (contentPanels.length > prevCountRef.current && scrollRef.current && !isCompact) {
      requestAnimationFrame(() => {
        scrollRef.current?.scrollTo({
          left: scrollRef.current.scrollWidth,
          behavior: 'smooth',
        })
      })
    }
    prevCountRef.current = contentPanels.length
  }, [contentPanels.length, isCompact])

  const transition = (isResizing || isCompact) ? { duration: 0 } : PANEL_SPRING

  // === POO-221 D7: floating session list (small desktop) ===
  const overlayRef = useRef<HTMLDivElement | null>(null)

  // === POO-434 U3 (Q16-A): floating category navigation overlay (yield band) ===
  // Same container/Esc/outside-click/inert contract as the session overlay
  // above; the two overlays are mutually exclusive by derivation (the category
  // overlay only exists while the navigator is a COLUMN).
  const sidebarOverlayRef = useRef<HTMLDivElement | null>(null)

  // FX4 (N1) mirror: the closed overlay stays mounted for its exit animation,
  // so it must leave the Tab order and the a11y tree explicitly.
  useEffect(() => {
    const el = sidebarOverlayRef.current
    if (!el) return
    if (sidebarAsOverlay && !sidebarOverlayOpen) el.setAttribute('inert', '')
    else el.removeAttribute('inert')
  }, [sidebarAsOverlay, sidebarOverlayOpen])

  // Outside pointerdown closes the overlay — capture phase, the SAME shared
  // portal-overlay exclusion list as the session overlay (menus, dialogs,
  // popovers opened FROM the sidebar are interacting WITH it, not clicking
  // away).
  useEffect(() => {
    if (!sidebarAsOverlay || !sidebarOverlayOpen) return
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target
      if (sidebarOverlayRef.current?.contains(target as Node)) return
      if (target instanceof Element && target.closest(PORTAL_OVERLAY_SELECTOR)) return
      onSidebarOverlayClose?.()
    }
    document.addEventListener('pointerdown', handlePointerDown, true)
    return () => document.removeEventListener('pointerdown', handlePointerDown, true)
  }, [sidebarAsOverlay, sidebarOverlayOpen, onSidebarOverlayClose])

  // Esc closes the overlay through the shared dismissible-layer bridge.
  const sidebarOverlayDismissibleLayer = useMemo(
    () => (sidebarAsOverlay && sidebarOverlayOpen
      ? { id: CATEGORY_NAV_OVERLAY_LAYER_ID, type: 'custom' as const, isOpen: true, close: () => onSidebarOverlayClose?.() }
      : null),
    [sidebarAsOverlay, sidebarOverlayOpen, onSidebarOverlayClose],
  )
  useRegisterDismissibleLayer(sidebarOverlayDismissibleLayer)

  // POO-434 复审 S1 + 第二轮复查（中）: activating a category NAVIGATION ROW
  // inside the floating overlay is a navigation — the transient overlay
  // collapses right away (it stays mounted, so the sidebar keeps its state
  // behind the slide-out). The capture rides the overlay container (armed
  // only while open, same shape as the outside-pointerdown effect) but the
  // close is limited to the rows themselves: a button inside LeftSidebar's
  // [role="navigation"] landmark. Blank areas, section headers and the
  // account-menu trigger (which lives OUTSIDE that landmark — closing on it
  // would leave its portal menu opening over an inert trigger) keep the
  // overlay open; expand chevrons ([data-no-dnd="true"]) toggle in place;
  // portal content opened FROM the sidebar renders outside this DOM and
  // never hits this.
  const handleSidebarOverlayItemClick = useCallback((event: React.MouseEvent) => {
    if (!sidebarOverlayOpen) return
    const target = event.target as Element | null
    if (!target?.closest?.('[role="navigation"] button')) return
    if (target.closest('[data-no-dnd="true"]')) return
    onSidebarOverlayClose?.()
  }, [sidebarOverlayOpen, onSidebarOverlayClose])

  // FX4 (N1): the closed overlay keeps `visibility: visible` for its exit
  // animation, so it must leave the Tab order and the a11y tree explicitly —
  // same contract as GoalStrip's collapsed panel. `inert` lifts on open, before
  // AppShell's deferred navigator focus (350ms) lands.
  useEffect(() => {
    const el = overlayRef.current
    if (!el) return
    if (navigatorAsOverlay && !navigatorOverlayOpen) el.setAttribute('inert', '')
    else el.removeAttribute('inert')
  }, [navigatorAsOverlay, navigatorOverlayOpen])

  // Outside pointerdown closes the overlay. Capture phase so list-internal
  // scroll/drag gestures that begin outside cannot double-fire first.
  // FX3 (P2-8) / FX4 (N5): overlay content (menus, dialogs, popovers,
  // listboxes…) renders in a BODY-level portal — outside the overlay's DOM — so
  // interacting with it must not count as an outside click. The list is the
  // shared one from overlay-detection (plus Radix's popper wrapper), not a fork.
  useEffect(() => {
    if (!navigatorAsOverlay || !navigatorOverlayOpen) return
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target
      if (overlayRef.current?.contains(target as Node)) return
      if (target instanceof Element && target.closest(PORTAL_OVERLAY_SELECTOR)) return
      onNavigatorOverlayClose?.()
    }
    document.addEventListener('pointerdown', handlePointerDown, true)
    return () => document.removeEventListener('pointerdown', handlePointerDown, true)
  }, [navigatorAsOverlay, navigatorOverlayOpen, onNavigatorOverlayClose])

  // Esc closes the overlay through the shared dismissible-layer bridge: the
  // App-level DismissibleLayerProvider listens for Escape on the window (bubble
  // phase) and closes the top open layer, while the action registry (capture
  // phase) yields because AppShell's Esc actions check hasOpenOverlay().
  const overlayDismissibleLayer = useMemo(
    () => (navigatorAsOverlay && navigatorOverlayOpen
      ? { id: SESSION_LIST_OVERLAY_LAYER_ID, type: 'custom' as const, isOpen: true, close: () => onNavigatorOverlayClose?.() }
      : null),
    [navigatorAsOverlay, navigatorOverlayOpen, onNavigatorOverlayClose],
  )
  useRegisterDismissibleLayer(overlayDismissibleLayer)

  // POO-398 规则 05/07 (LSB-10): right-drag from the floating overlay's edge
  // ONLY adjusts the overlay width (live, clamped) and persists on mouseup —
  // no restore/pin side effects anymore.
  const overlayDragCleanupRef = useRef<(() => void) | null>(null)
  useEffect(() => () => {
    overlayDragCleanupRef.current?.()
  }, [])
  useEffect(() => {
    if (!navigatorAsOverlay) {
      overlayDragCleanupRef.current?.()
    }
  }, [navigatorAsOverlay])

  const handleOverlayResizeMouseDown = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault()
    overlayDragCleanupRef.current?.()
    const startX = e.clientX
    onNavigatorOverlayDraggingChange?.(true)
    onNavigatorHoverEnter?.()

    let finished = false
    const finishDrag = () => {
      if (finished) return
      finished = true
      window.removeEventListener('mousemove', handleMouseMove)
      window.removeEventListener('mouseup', handleMouseUp)
      window.removeEventListener('blur', handleBlur)
      overlayDragCleanupRef.current = null
      // 复查 P3: every drag END persists the width through the resize-end
      // hook — mouseup, window blur, and the unmount/overlay-close cleanup
      // (overlayDragCleanupRef) all funnel through finishDrag, so the last
      // pointer-set width always lands in storage exactly once.
      onNavigatorOverlayResizeEnd?.()
      onNavigatorOverlayDraggingChange?.(false)
    }

    const computeOverlayWidth = (clientX: number) => {
      const overlayLeft = overlayRef.current?.getBoundingClientRect().left ?? PANEL_EDGE_INSET
      return clampSessionListWidth(clientX - overlayLeft)
    }

    const handleMouseMove = (ev: MouseEvent) => {
      // Width follows the pointer live; no threshold, no restore.
      if (ev.clientX !== startX) {
        onNavigatorOverlayWidthChange?.(computeOverlayWidth(ev.clientX))
      }
    }

    const handleMouseUp = (ev: MouseEvent) => {
      if (ev.clientX !== startX) {
        onNavigatorOverlayWidthChange?.(computeOverlayWidth(ev.clientX))
      }
      finishDrag()
    }

    const handleBlur = () => {
      // Window lost focus mid-drag: persist what the pointer last set.
      finishDrag()
    }

    window.addEventListener('mousemove', handleMouseMove)
    window.addEventListener('mouseup', handleMouseUp)
    window.addEventListener('blur', handleBlur)
    overlayDragCleanupRef.current = finishDrag
  }, [onNavigatorOverlayDraggingChange, onNavigatorHoverEnter, onNavigatorOverlayWidthChange, onNavigatorOverlayResizeEnd])

  // === COMPACT BRANCH ===
  // Single-panel layout with iOS-style slide between navigator and detail.
  // Both stay in the DOM; CompactPanelTransition transforms whichever should be
  // off-screen. Sidebar is hidden by AppShell in compact mode (sidebarWidth = 0).
  if (isCompact) {
    const focusedEntry = visiblePanels[0]
    return (
      <div
        ref={scrollRef}
        data-mobile-menu-root="true"
        className="flex-1 min-w-0 relative panel-scroll @container/shell"
        style={{
          paddingBlock: PANEL_STACK_VERTICAL_OVERFLOW,
          marginBlock: -PANEL_STACK_VERTICAL_OVERFLOW,
          marginBottom: -6,
          paddingBottom: 6,
          '--compact-panel-stack-top': `${PANEL_STACK_VERTICAL_OVERFLOW + COMPACT_PANEL_TOP_GAP}px`,
        } as React.CSSProperties}
      >
        {/* Navigator slot — full width, slides left to -30% when detail focused. */}
        {hasNavigator && (
          <CompactPanelTransition role="navigator" isDetailActive={hasSelectedContent}>
            <div
              data-panel-role="navigator"
              data-compact-navigator="true"
              className={cn(
                'h-full w-full overflow-hidden relative',
                // POO-105：会话导航列表面在材质作用域内取列表面（94% 表面）。
                'bg-background shadow-middle client-material-list',
              )}
              style={{
                // Compact mode runs flush to the viewport floor — no rounded bottom.
                // POO-393 U1: the frameless flush-top override is retired with
                // the frameless workspace (the TopBar is permanent again).
                borderTopLeftRadius: RADIUS_INNER,
                borderBottomLeftRadius: 0,
                borderTopRightRadius: RADIUS_INNER,
                borderBottomRightRadius: 0,
              }}
            >
              {navigatorSlot}
            </div>
          </CompactPanelTransition>
        )}

        {/* Content slot — full width, slides in from the right when detail focused. */}
        {focusedEntry ? (
          <CompactPanelTransition role="detail" isDetailActive={hasSelectedContent}>
            <div className="relative h-full w-full flex">
              <div ref={coveredPanelsRef} style={{ display: 'contents' }}>
                <PanelSlot
                  key={focusedEntry.id}
                  entry={focusedEntry}
                  isOnly={true}
                  isFocusedPanel={true}
                  isSidebarAndNavigatorHidden={isSidebarAndNavigatorHidden}
                  isAtLeftEdge={isLeftEdge}
                  isAtRightEdge={!isRightSidebarVisible}
                  proportion={focusedEntry.proportion}
                  isCompact={true}
                />
              </div>
              {/* POO-253 v2: skills detail/review/empty overlay — the chat
                  panel stays mounted underneath (never unmounted). */}
              {isContentOverlayActive && (
                <div
                  ref={contentOverlayRef}
                  data-testid="panel-content-overlay"
                  className="absolute inset-0 z-panel overflow-hidden bg-background"
                >
                  {contentOverlayNode}
                </div>
              )}
            </div>
          </CompactPanelTransition>
        ) : isContentOverlayActive ? (
          // No focused panel (edge case): host the overlay directly.
          <div
            ref={contentOverlayRef}
            data-testid="panel-content-overlay"
            className="absolute inset-0 z-panel overflow-hidden bg-background"
          >
            {contentOverlayNode}
          </div>
        ) : null}
      </div>
    )
  }

  // === DESKTOP BRANCH ===
  // Same flex-row layout as before; behavior is unchanged.
  return (
    <div
      ref={scrollRef}
      data-mobile-menu-root="true"
      className="flex-1 min-w-0 flex relative z-panel panel-scroll @container/shell"
      style={{
        overflowX: 'auto',
        overflowY: 'hidden',
        paddingBlock: PANEL_STACK_VERTICAL_OVERFLOW,
        marginBlock: -PANEL_STACK_VERTICAL_OVERFLOW,
        marginBottom: -PANEL_STACK_BOTTOM_GAP,
        paddingBottom: PANEL_STACK_BOTTOM_GAP,
        paddingRight: 8,
        marginRight: -8,
      }}
    >
      <motion.div
        className="flex h-full"
        initial={false}
        animate={{ paddingLeft: !hasSidebar ? PANEL_EDGE_INSET : 0 }}
        transition={transition}
        style={{ gap: PANEL_GAP, flexGrow: 1, minWidth: 0 }}
      >
        {/* === SIDEBAR SLOT === */}
        <motion.div
          data-panel-role="sidebar"
          data-sidebar-open={hasSidebar ? 'true' : undefined}
          initial={false}
          animate={{
            width: hasSidebar ? sidebarWidth : 0,
            marginRight: hasSidebar ? 0 : -PANEL_GAP,
            opacity: hasSidebar ? 1 : 0,
          }}
          transition={transition}
          className="h-full relative shrink-0"
          style={{ overflowX: 'clip', overflowY: 'visible' }}
        >
          <div className="h-full" style={{ width: sidebarWidth }}>
            {/* POO-434 U3 (Q16-A): in overlay mode the slot renders only in the
                floating layer below — never two mounted sidebar instances. */}
            {sidebarAsOverlay ? null : sidebarSlot}
          </div>
        </motion.div>

        {/* === NAVIGATOR SLOT === */}
        <motion.div
          data-panel-role="navigator"
          // POO-221 D7: marks the DESKTOP session-list column for the material
          // scope rule in index.css (the compact branch and the POO-392
          // settings tab's own navigator carry the role without this
          // attribute).
          // POO-221 R7: only while the column actually shows — the collapsed
          // column (width 0) must drop the marker or the border-box 1px
          // border-right keeps a residual navigator width (measured 1px).
          data-session-list-column={hasNavigator ? 'true' : undefined}
          data-collapse-preview={hasNavigator && navigatorCollapsePreview ? 'true' : undefined}
          initial={false}
          animate={{
            width: hasNavigator ? navigatorWidth : 0,
            marginRight: hasNavigator ? 0 : -PANEL_GAP,
            opacity: hasNavigator ? (navigatorCollapsePreview ? 0.45 : 1) : 0,
          }}
          transition={transition}
          className={cn(
            'h-full overflow-hidden relative shrink-0 z-[2]',
            // POO-105：会话导航列表面在材质作用域内取列表面（94% 表面）。
            'bg-background shadow-middle client-material-list',
          )}
          style={{
            borderTopLeftRadius: RADIUS_INNER,
            borderBottomLeftRadius: !hasSidebar ? RADIUS_EDGE : RADIUS_INNER,
            borderTopRightRadius: RADIUS_INNER,
            borderBottomRightRadius: RADIUS_INNER,
          }}
        >
          {/* POO-221 D7: in overlay mode the slot renders only in the floating
              layer below (AppShell passes navigatorWidth 0 to collapse this
              column) — never two mounted session-list instances. */}
          <div className="h-full" style={{ width: navigatorWidth }}>
            {navigatorAsOverlay ? null : navigatorSlot}
          </div>
        </motion.div>

        {/* === CONTENT PANELS WITH SASHES === */}
        <div className="relative flex h-full min-w-0 flex-1">
          <div ref={coveredPanelsRef} style={{ display: 'contents' }}>
            {visiblePanels.length === 0 ? (
              <div className="flex-1 flex items-center justify-center" />
            ) : (
              visiblePanels.map((entry, index) => (
                <PanelSlot
                  key={entry.id}
                  entry={entry}
                  isOnly={visiblePanels.length === 1}
                  isFocusedPanel={isMultiPanel ? entry.id === focusedPanelId : true}
                  isSidebarAndNavigatorHidden={isSidebarAndNavigatorHidden}
                  isAtLeftEdge={index === 0 && isLeftEdge}
                  isAtRightEdge={index === visiblePanels.length - 1 && !isRightSidebarVisible}
                  proportion={entry.proportion}
                  isCompact={false}
                  sash={index > 0 ? (
                    <PanelResizeSash
                      leftIndex={index - 1}
                      rightIndex={index}
                    />
                  ) : undefined}
                />
              ))
            )}
          </div>
          {/* POO-253 v2: skills detail/review/empty overlay — covers the
              CONTENT PANEL AREA only (sidebar + navigator stay visible) and
              the chat panels stay mounted underneath. */}
          {isContentOverlayActive && (
            <div
              ref={contentOverlayRef}
              data-testid="panel-content-overlay"
              className="absolute inset-0 z-panel overflow-hidden bg-background"
            >
              {contentOverlayNode}
            </div>
          )}
        </div>
      </motion.div>

      {/* === POO-434 U3 (Q16-A): FLOATING CATEGORY NAVIGATION OVERLAY ===
          The yield band's main-switch surface: the navigator is a COLUMN and
          the space derivation hosts no sidebar column, so the classification
          sidebar (sidebarSlot) mounts here instead — same container geometry,
          slide-in animation, outside-pointerdown close, Esc bridge and closed
          inert contract as the session overlay above. It summons by the main
          switch only (no left-edge hover zone) and writes no preference.
          sidebarRef / data-focus-zone stay on the slot's own wrapper inside. */}
      {sidebarAsOverlay && (
        <motion.div
          ref={sidebarOverlayRef}
          data-category-nav-overlay="true"
          data-testid="category-nav-overlay"
          data-state={sidebarOverlayOpen ? 'open' : 'closed'}
          aria-hidden={sidebarOverlayOpen ? undefined : true}
          onClickCapture={handleSidebarOverlayItemClick}
          className="absolute z-[3] overflow-hidden bg-background shadow-panel-focused client-material-list"
          initial={false}
          animate={{ x: sidebarOverlayOpen ? 0 : '-100%', opacity: sidebarOverlayOpen ? 1 : 0 }}
          transition={transition}
          style={{
            // .shadow-* utilities in this repo ship `position: relative` (for their :before layer) and would override the `absolute` class — pin it inline.
            position: 'absolute',
            top: PANEL_STACK_VERTICAL_OVERFLOW,
            bottom: PANEL_STACK_BOTTOM_GAP,
            left: PANEL_EDGE_INSET,
            width: sidebarOverlayWidth,
            visibility: 'visible',
            pointerEvents: sidebarOverlayOpen ? 'auto' : 'none',
            borderTopLeftRadius: RADIUS_INNER,
            borderBottomLeftRadius: RADIUS_EDGE,
            borderTopRightRadius: RADIUS_INNER,
            borderBottomRightRadius: RADIUS_EDGE,
          }}
        >
          <div className="h-full" style={{ width: sidebarOverlayWidth }}>{sidebarSlot}</div>
        </motion.div>
      )}

      {/* === POO-221 D7: FLOATING SESSION LIST OVERLAY ===
          Space-derived overlay mode (POO-398 规则 04: collapsed mode, or 'auto'
          where the available space demotes the column): the navigator mounts
          here instead of the column above and slides in from the left. It
          stays mounted (data-state open/closed) so the list keeps its
          internal state across open/close animations.
          FX3 (P3): the overlay must NOT carry data-session-list-column — the
          light flat-surface rule keys on it and would square the overlay's
          rounded corners and add a column divider line. No visibility flip
          either: the closed state hides purely through x:-100% + opacity:0
          (the root's overflowX: auto never scrolls for negative overflow)
          and stays click-transparent via pointerEvents:none. Top aligns with
          the panel band (below the TopBar), not the container's padding box;
          FX4 (N7): so does the floor — `bottom` sits on the band's bottom
          edge (the root reserves PANEL_STACK_BOTTOM_GAP below it), not 6px
          lower where the root's overflowY would clip the drop shadow.
          FX4 (N1): the closed layer is `inert` + aria-hidden (effect above). */}
      {navigatorAsOverlay && (
        <>
          {/* POO-249 PROJ-UI-09: left-edge transparent hover trigger (12px closed;
              narrows to PANEL_EDGE_INSET=6px while open to bridge the x=0..6 gutter
              left of the overlay without covering x>=6 or creating a dead-gap loop).
              Starts at top: 42px to stay clear of macOS traffic lights (y=17..29).
              Closed uses z-panel so scenic themes (where .shadow-middle elevates
              PanelSlot to z-panel) keep the full 12px trigger; open drops to z-[2]
              to sit strictly below the overlay (z-[3]) across the 6px left gutter
              with zero overlap over the panel (x >= 6). */}
          <div
            data-testid="session-list-hover-zone"
            className={navigatorOverlayOpen ? 'z-[2]' : 'z-panel'}
            style={{
              position: 'absolute',
              left: 0,
              top: 42,
              bottom: 0,
              width: navigatorOverlayOpen ? PANEL_EDGE_INSET : 12,
              pointerEvents: 'auto',
            }}
            onMouseEnter={onNavigatorHoverEnter}
            onMouseLeave={onNavigatorHoverLeave}
          />
          {/* POO-398 规则 03 (Q3-B / LSB-07): the left-edge hover strip is
              ALWAYS visible as a 3px handle (accent/40) so the summon affordance
              is discoverable while the overlay is closed; it hides (opacity 0,
              click-transparent) while the overlay is open. Same traffic-light
              clearance (top: 42) and no z-index of its own — it paints below
              the z-[3] overlay in DOM order. */}
          <div
            aria-hidden
            data-testid="session-list-hover-handle"
            className="rounded-full bg-accent/40"
            style={{
              position: 'absolute',
              left: 0,
              top: 42,
              bottom: 0,
              width: 3,
              opacity: navigatorOverlayOpen ? 0 : 1,
              pointerEvents: 'none',
              transition: reduceMotion ? undefined : 'opacity 150ms ease-out',
            }}
          />
          <motion.div
            ref={overlayRef}
            data-session-list-overlay="true"
            data-state={navigatorOverlayOpen ? 'open' : 'closed'}
            aria-hidden={navigatorOverlayOpen ? undefined : true}
            className="absolute z-[3] overflow-hidden shadow-panel-focused client-material-list"
            initial={false}
            animate={{ x: navigatorOverlayOpen ? 0 : '-100%', opacity: navigatorOverlayOpen ? 1 : 0 }}
            transition={transition}
            onMouseEnter={onNavigatorHoverEnter}
            onMouseLeave={onNavigatorHoverLeave}
            style={{
              // .shadow-* utilities in this repo ship `position: relative` (for their :before layer) and would override the `absolute` class — pin it inline.
              position: 'absolute',
              top: PANEL_STACK_VERTICAL_OVERFLOW,
              bottom: PANEL_STACK_BOTTOM_GAP,
              left: PANEL_EDGE_INSET,
              width: navigatorOverlayWidth,
              visibility: 'visible',
              pointerEvents: navigatorOverlayOpen ? 'auto' : 'none',
              borderTopLeftRadius: RADIUS_INNER,
              borderBottomLeftRadius: RADIUS_EDGE,
              borderTopRightRadius: RADIUS_INNER,
              borderBottomRightRadius: RADIUS_EDGE,
            }}
          >
            <div className="h-full" style={{ width: navigatorOverlayWidth }}>{navigatorSlot}</div>
            {/* POO-398 规则 05/07 (LSB-10): right-edge drag handle — adjusts the overlay width ONLY (no restore/pin side effects). */}
            <div
              data-testid="session-list-overlay-resize-handle"
              className="cursor-col-resize z-panel"
              style={{
                position: 'absolute',
                top: 0,
                right: 0,
                bottom: 0,
                width: 8,
              }}
              onMouseDown={handleOverlayResizeMouseDown}
            />
          </motion.div>
        </>
      )}
    </div>
  )
}
