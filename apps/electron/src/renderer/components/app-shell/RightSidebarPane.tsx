/**
 * POO-265 U4b — the right sidebar pane renders the conversation's BROWSER
 * AREA: U4a's `BrowserAreaChrome` (tab strip + nav row) over U4a's
 * `BrowserAreaContent` (the embed slot), fed from the U2 mirror in
 * `atoms/browser-area.ts`. The pane keeps POO-135's shell — motion width,
 * drag sash, window-wide drag mask, per-conversation width memory (POO-341:
 * persisted to localStorage per conversation, restored on restart) — and the
 * legacy file-preview slot stays mounted until U8 converges it into file
 * tabs (Spec D14 webui fallback keeps it as the only preview surface).
 *
 * POO-265 U5: the canvas is an AREA TAB (`kind:'canvas'`) — the transition
 * period is over: no 「画布 | 浏览器」switch strip, no legacy canvas card,
 * no pop-out entry. The area renders whenever it has tabs (`collapsed` folds
 * the pane to zero width, `popout` is always null until U6); the canvas
 * tab's content is `CanvasPaneCard` in `BrowserAreaContent`'s canvas slot.
 *
 * The area's presentations are Main-owned: embedding / bounds / unembed are
 * driven by `BrowserAreaContent` (per ACTIVE tab), collapse by
 * `browserArea.setCollapsed`. Closing the last tab deletes the area (U2) and
 * the pane folds away. Terminating from a menu is retired (Spec D4) — the
 * old `useSidebarBrowserSync` / `onTerminate` chain is gone.
 *
 * POO-198 layering: the pane's guest surfaces are native views composited
 * above this window's DOM, so overlays painted over the pane (fullscreen
 * previews, scrims, dropdowns) would lose to them — useNativePaneOcclusion
 * has the ACTIVE tab's view leave the window while DOM covers the pane. The
 * root itself carries `z-panel`: same panel level as PanelStackContainer and
 * the global settings surface.
 */

import { MIN_CHAT_WIDTH } from "./right-pane-layout"
import * as React from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useAtom, useAtomValue, useStore } from 'jotai'
import { useTranslation } from 'react-i18next'
import { motion, useReducedMotion } from 'motion/react'
import { toast } from 'sonner'
import { dispatchGenUiAppPin, dispatchGenUiAppPublish } from '@polo-ai/ui/chat/GenUiAppCard'
import { createViewerChromeRegistry, ViewerChromeProvider, type ViewerChromeRegistry } from '@polo-ai/ui'
import type { BrowserAreaTabInfo } from '../../../shared/types'
import { cn } from '@/lib/utils'
import {
  PANEL_EDGE_INSET,
  PANEL_SASH_HIT_WIDTH,
  PANEL_SASH_HALF_HIT_WIDTH,
  PANEL_SASH_LINE_WIDTH,
} from './panel-constants'
import {
  CANVAS_PANE_MAX_RATIO,
  CANVAS_PANE_MIN_RATIO,
  canvasPaneRatioFromPointer,
  clampCanvasPaneRatio,
  canvasPaneWidthAtomFamily,
} from '@/atoms/canvas-pane'
import { CanvasPaneCard } from './CanvasPane'
import { KEYS, set as setStored } from '@/lib/local-storage'
import { activeElementPickingAtom } from '@/atoms/sidebar-browser'
import {
  rightPaneProjectOverlaySuspendAtom,
  rightPaneSuspendedAtom,
  rightPaneSurfaceFoldedAtom,
  rightPaneSurfaceHiddenSuspendAtom,
  resolveRightPaneReturnVisibility,
} from '@/atoms/right-pane-suspension'
import {
  activeTabOf,
  areaKey,
  browserAreaMirrorsAtom,
  displayTabs,
  resolveSessionArea,
} from '@/atoms/browser-area'
import { browserInstancesMapAtom } from '@/atoms/browser-pane'
import { activateTabAtom, openTabsAtom } from '@/atoms/tab-browser'
import { sessionMetaMapAtom } from '@/atoms/sessions'
import { useBrowserAreaSync } from '@/hooks/use-browser-area-sync'
import { useAreaViewViewerZoom } from '@/hooks/use-area-viewer-zoom'
import { useAreaFindBar } from '@/hooks/use-area-find-bar'
import { useNativePaneOcclusion } from '@/hooks/use-native-pane-occlusion'
import { BrowserAreaChrome } from '@/components/browser/BrowserAreaChrome'
import { BrowserAreaContent } from '@/components/browser/BrowserAreaContent'
import { BrowserFindBar } from '@/components/browser/BrowserFindBar'
import { useBrowserAreaFocusReporting } from '@/hooks/use-browser-area-focus'

/** Fallback width-atom key when no conversation context exists. */
export const SIDEBAR_ONLY_WIDTH_KEY = 'sidebar-browser-only'
/** Keyboard nudge per ArrowLeft/ArrowRight on the sash — same as CanvasPane. */
const KEYBOARD_RATIO_STEP = 0.025
/**
 * One request id per save dispatch (the ⋯ menu's 「保存到本机」/「保存到空间」).
 * `crypto.randomUUID` where it exists; the timestamped fallback keeps the
 * prefix so a bridge log still names the dispatching flow.
 */
function createBridgeRequestId(prefix: 'pin' | 'publish'): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID()
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`
}
/** POO-341 (behavior 4): drag/keyboard width changes land in localStorage after this quiet period. */
const WIDTH_PERSIST_DEBOUNCE_MS = 300
const CANVAS_PANE_SPRING = { type: 'spring' as const, stiffness: 600, damping: 49 }
const CANVAS_PANE_REDUCED_TWEEN = { type: 'tween' as const, duration: 0.12 }

interface RightSidebarPaneProps {
  visible?: boolean
  /** Legacy file-preview slot — kept until U8 (Spec D14 webui fallback). */
  filePreviewVisible?: boolean
  filePreview?: React.ReactNode
  /** Width-atom key —「本地工作区 id + 会话 id」per Spec D1; the fallback when no session. */
  layoutKey: string
  /**
   * Rect of the shell flex row the pane's width ratio is measured against
   * (AppShell's shellRef) — dragging converts pointer x into a ratio of it.
   */
  getLayoutRect: () => DOMRect | null
  /**
   * POO-221 D8 + POO-398 复查 P2-3: conversation floor the pane must leave
   * room for via its max-width clamp. AppShell resolves it from space
   * (resolveRightPaneMinChatWidth): left columns + the GLOBAL 360px floor on
   * roomy widths (the pane may grow until the conversation keeps 360), or
   * left columns + the 560px yield trigger under pressure (the pane pins
   * against its 240 floor — 「收窄」). Defaults to the global MIN_CHAT_WIDTH.
   */
  minChatWidth?: number
  /**
   * POO-398 规则 06: the visible pane's minWidth floor — the yield chain's
   * 240px step on EVERY desktop width (was a <1280 clamp only). AppShell
   * passes RIGHT_PANE_MIN_WIDTH unconditionally.
   */
  minPaneWidth?: number
  currentSessionId: string | null
  activeWorkspaceId: string | null
  remoteWorkspaceId: string | null
}

export function RightSidebarPane({
  visible = true,
  filePreviewVisible = true,
  filePreview,
  layoutKey,
  getLayoutRect,
  minChatWidth = MIN_CHAT_WIDTH,
  minPaneWidth,
  currentSessionId,
  activeWorkspaceId,
  remoteWorkspaceId,
}: RightSidebarPaneProps) {
  const { t } = useTranslation()
  const [widthRatio, setWidthRatio] = useAtom(
    useMemo(() => canvasPaneWidthAtomFamily(layoutKey || SIDEBAR_ONLY_WIDTH_KEY), [layoutKey]),
  )
  const [isDragging, setIsDragging] = useState(false)
  const reduceMotion = useReducedMotion()

  // POO-341 (behavior 4): the width is PER CONVERSATION and survives
  // restarts — the width atom's initial value is restored from localStorage
  // (canvas-pane.ts), and every change (sash drag, keyboard nudge — both end
  // in setWidthRatio) debounce-writes the ratio back under the same key.
  // r2 (review Nit-3): this effect's cleanup must NOT flush — it re-runs on
  // EVERY ratio change, and during a sash drag that means one synchronous
  // localStorage write per mousemove (the debounce defeated). It only
  // (re)schedules; the pending snapshot waits out the quiet period.
  const pendingWidthWriteRef = useRef<{ key: string; ratio: number } | null>(null)
  useEffect(() => {
    const key = layoutKey || SIDEBAR_ONLY_WIDTH_KEY
    pendingWidthWriteRef.current = { key, ratio: widthRatio }
    const timer = window.setTimeout(() => {
      pendingWidthWriteRef.current = null
      setStored(KEYS.rightPaneLayout, widthRatio, key)
    }, WIDTH_PERSIST_DEBOUNCE_MS)
    return () => {
      window.clearTimeout(timer)
    }
  }, [widthRatio, layoutKey])
  // The flush points are exactly two: the conversation (layout-key) switch
  // and the unmount. Their cleanup FLUSHES instead of dropping: a fast
  // conversation switch (or unmount) must not discard the last width the
  // user dragged — the pending write lands under the key it was scheduled
  // for, synchronously.
  useEffect(() => {
    return () => {
      const pending = pendingWidthWriteRef.current
      if (pending) {
        pendingWidthWriteRef.current = null
        setStored(KEYS.rightPaneLayout, pending.ratio, pending.key)
      }
    }
  }, [layoutKey])

  // The conversation's browser area — Main's truth mirrored by the
  // AppShell-resident sync; these selectors are pure functions over it (U4a).
  const mirrors = useAtomValue(browserAreaMirrorsAtom)
  const mirror = useMemo(
    () => (currentSessionId ? resolveSessionArea(mirrors, currentSessionId, activeWorkspaceId, remoteWorkspaceId) : null),
    [mirrors, currentSessionId, activeWorkspaceId, remoteWorkspaceId],
  )
  const areaTabs = displayTabs(mirror)
  const activeTab = activeTabOf(mirror)
  const hasArea = !!mirror && mirror.info.tabs.length > 0

  // POO-585 (plan §1-①/②): the tabbed host owns ONE context-scoped viewer
  // chrome registry per area (never a module-level global — the main window
  // renders several surfaces at once and a global would teleport overlay
  // controls into this row). The nav row's outlet and the Provider around
  // BrowserAreaContent share it; the chrome measures the row width into it.
  // Re-keyed per area so a conversation switch starts the next area clean.
  const activeAreaKey = mirror ? areaKey(mirror.info.workspaceId, mirror.info.sessionId) : null
  const viewerChromeRegistry: ViewerChromeRegistry = useMemo(() => {
    // createViewerChromeRegistry() takes no arguments — the area key is the
    // RESET TRIGGER (a conversation switch starts the next area clean), a
    // dependency the linter cannot see; keep it referenced to say so.
    void activeAreaKey
    return createViewerChromeRegistry()
  }, [activeAreaKey])

  // Nav-row state rides the legacy browserPane instance mirror (loading /
  // history flags live on the instance, not on BrowserAreaInfo).
  const instanceMap = useAtomValue(browserInstancesMapAtom)
  const activeInstance = activeTab ? instanceMap.get(activeTab.id) ?? null : null

  const fileVisible = Boolean(filePreview && filePreviewVisible)
  const areaOpen = hasArea && !!mirror && !mirror.info.collapsed && mirror.info.popout === null
  // POO-368 U2: the surface sources fold the pane (visible=false) while the
  // user is away from the polo/project surface or inside a project sub-view;
  // the pane COMPONENT stays mounted (rule: 不卸载 RightSidebarPane) — width
  // 0 + hidden, state and width memory untouched, restore is same-frame.
  const folded = useAtomValue(rightPaneSurfaceFoldedAtom)
  // Rule 04: the fold is INSTANT (0ms, no spring) and the resume frame
  // re-expands WITHOUT an animation — a spring on either edge would read as
  // the 残留/折叠残影 the rule exists to kill. `instantFold` covers the
  // fold frames AND the resume render(s); the ref flips after commit, so the
  // marker LINGERS until the next arbitrary re-render (NOT strictly a single
  // frame — an animation edge in between would still be instant). Behavior
  // is unaffected either way (U2 验收 only asserts the marker's presence);
  // later width changes (sash drag, collapse) animate as before.
  const foldedRef = useRef(folded)
  const instantFold = folded || foldedRef.current
  useEffect(() => {
    foldedRef.current = folded
  }, [folded])
  const paneVisible = visible && (fileVisible || areaOpen) && !folded

  // The canvas is just one of the area's tabs now (U5) — the only content
  // precedence left is the legacy file-preview slot (U8 converges it).
  // `areaOpen` (not hasArea) so a COLLAPSED area never renders chrome or a
  // content slot even while the pane is kept alive by a file preview
  // (U4b review M6 shape, canvas branch removed with the canvas itself).
  const showArea = paneVisible && !fileVisible && areaOpen && !!mirror

  // Area actions. AppShell already subscribes the broadcasts at its
  // always-mounted layer; this second hook instance exists for the action
  // surface ONLY. Every broadcast writer in atoms/browser-area.ts is
  // idempotent (pure upserts / set-if-changed), so the double subscription
  // changes nothing about the mirror.
  //
  // POO-449 U3 (BUG-053): the find state + the ⌘F ROUTING live in the shared
  // hook — web tabs open the bar (现状), pptx bumps the viewer-find nonce,
  // every other kind ignores the nudge.
  const findBar = useAreaFindBar(activeTab)
  const { findOpen, findQuery, setFindQuery, findResult, closeFindBar, findNext } = findBar
  // POO-585 (plan §1-③): Main re-routes a zoom shortcut on a built-in-viewer
  // file tab to the zoom-requested nudge — resolve it against the ACTIVE tab
  // and step THIS area's registry (a 'none' target dies here).
  const handleZoomRequested = useAreaViewViewerZoom(viewerChromeRegistry, activeTab)
  const area = useBrowserAreaSync({
    currentSessionId,
    activeWorkspaceId,
    remoteWorkspaceId,
    // POO-265 U7 (decision J): area shortcuts from Main land here (⌘F / ⌘L on
    // any of the area's webContents).
    onFindRequested: findBar.handleFindRequested,
    onFocusAddressRequested: () => { navRowHandleRef.current?.focusAddress() },
    onZoomRequested: handleZoomRequested,
  })
  // U7 ⌘L: the nav row's `focusAddress` handle (U4a contract).
  const navRowHandleRef = useRef<import('@/components/browser/BrowserAreaNavRow').BrowserAreaNavRowHandle | null>(null)

  // The ambient jotai store (the <JotaiProvider> context store), NOT
  // getDefaultStore() — a default-store write lands in a different store and
  // the useAtomValue readers above would never see it (POO-135 r3).
  const store = useStore()

  // POO-196 R3 (D8) → POO-368 U2 multi-source: the content slot withdraws
  // while ANY suspension source is up (members drawer, surface hidden,
  // project sub-view overlay) — unmounting it runs its cleanup (unembed →
  // park; nothing is destroyed), and the remount on resume re-embeds at the
  // same bounds. The surface sources ALSO fold the pane body itself
  // (instant, derived above), the drawer keeps the layout as-is (现状).
  const suspended = useAtomValue(rightPaneSuspendedAtom)

  // --- element picking (Spec D2: web tabs only, never while the assistant
  // operates — BrowserAreaNavRow already disables the entry in both cases).
  const picking = useAtomValue(activeElementPickingAtom)
  const elementPicking = Boolean(activeTab && picking?.instanceId === activeTab.id)

  const handlePickElement = useCallback((tab: BrowserAreaTabInfo) => {
    const api = window.electronAPI?.browserPane
    if (!api?.setElementPicking || !mirror) return
    // resolvePickTargetSessionId equivalent: every tab of an area belongs to
    // the area's conversation, so the pick target IS the area's session.
    const targetSessionId = mirror.info.sessionId
    if (picking?.instanceId === tab.id) {
      store.set(activeElementPickingAtom, null)
      void api.setElementPicking(tab.id, false).catch(() => {})
      return
    }
    store.set(activeElementPickingAtom, {
      instanceId: tab.id,
      targetSessionId,
      originSessionId: currentSessionId ?? '',
    })
    void api.setElementPicking(tab.id, true, { targetSessionId }).catch(() => {
      store.set(activeElementPickingAtom, null)
      toast.error(t('browserPane.elementPicker.startFailed'))
    })
  }, [mirror, picking, store, currentSessionId, t])

  // Leaving the armed tab (switch, close, area gone) — or suspending the pane
  // (POO-368 U2 rule 04: 选取中切走 surface 时选取自动取消，回到项目不残留
  // armed 态) — disarms the picker; the page-side picking never silently
  // re-points or survives an invisible surface (POO-135 r1).
  const activeTabId = activeTab?.id ?? null
  useEffect(() => {
    const armed = store.get(activeElementPickingAtom)
    if (!armed) return
    if (!suspended && armed.instanceId === activeTabId) return
    store.set(activeElementPickingAtom, null)
    void window.electronAPI?.browserPane?.setElementPicking?.(armed.instanceId, false).catch(() => {})
  }, [activeTabId, suspended, store])

  // Sash drag: pointer x → ratio of the shell row — same contract as
  // CanvasPane (content-box basis; see the measurement comment there).
  const rootRef = React.useRef<HTMLDivElement | null>(null)
  // U7: 「焦点在区域」 reporting — the root carries tabIndex={-1} (below).
  useBrowserAreaFocusReporting({ sessionId: mirror?.info.sessionId ?? currentSessionId, rootRef, sync: area })
  const measureRowInset = useCallback(() => {
    const row = rootRef.current?.parentElement
    if (!row) return PANEL_EDGE_INSET
    const pad = Number.parseFloat(window.getComputedStyle(row).paddingRight)
    return Number.isFinite(pad) ? pad : PANEL_EDGE_INSET
  }, [])

  useEffect(() => {
    if (!isDragging) return
    document.body.style.userSelect = 'none'
    document.body.style.cursor = 'col-resize'
    const inset = measureRowInset()
    const startRect = getLayoutRect()
    const innerWidth = startRect ? Math.max(startRect.width - inset, 1) : 1
    const onMove = (event: MouseEvent) => {
      const rect = getLayoutRect()
      if (!rect) return
      setWidthRatio(canvasPaneRatioFromPointer(rect.right, inset, innerWidth, event.clientX))
    }
    const onUp = () => setIsDragging(false)
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    window.addEventListener('blur', onUp)
    window.addEventListener('pointercancel', onUp)
    return () => {
      document.body.style.userSelect = ''
      document.body.style.cursor = ''
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      window.removeEventListener('blur', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
  }, [getLayoutRect, isDragging, measureRowInset, setWidthRatio])

  const handleSashKeyDown = useCallback((event: React.KeyboardEvent) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    event.preventDefault()
    const step = event.key === 'ArrowRight' ? KEYBOARD_RATIO_STEP : -KEYBOARD_RATIO_STEP
    setWidthRatio(clampCanvasPaneRatio(widthRatio + step))
  }, [setWidthRatio, widthRatio])

  // U5 / POO-341: the app tab's ⋯ menu 「保存到本机」 reuses the card's flow
  // verbatim — dispatch the SAME `craft:pin-genui-app` event the inline card
  // dispatches; GenUiAppPinBridge runs audit (browserArea.pinCanvasTab) +
  // install + open.
  const handlePinCanvas = useCallback((tab: BrowserAreaTabInfo) => {
    if (!tab.app) return
    const requestId = createBridgeRequestId('pin')
    dispatchGenUiAppPin({
      requestId,
      sessionId: mirror?.info.sessionId ?? currentSessionId ?? '',
      appId: tab.app.appId,
      title: tab.app.title,
      indexPath: tab.app.indexPath,
      version: tab.app.version,
    })
  }, [mirror, currentSessionId])

  // POO-341: the ⋯ menu 「保存到空间」 reuses the card button's flow — the
  // SAME `craft:publish-genui-app` event; GenUiAppPublishBridge packages +
  // saves and toasts the outcome (a menu dispatch claims no result listener).
  // POO-539 (Q10-B): the dispatch now carries indexPath/version so the
  // unified save ALSO installs the offline-usable device-local entry — the
  // menu save behaves exactly like the card's save button.
  const handleSaveCanvasToSpace = useCallback((tab: BrowserAreaTabInfo) => {
    if (!tab.app) return
    const requestId = createBridgeRequestId('publish')
    dispatchGenUiAppPublish({
      requestId,
      sessionId: mirror?.info.sessionId ?? currentSessionId ?? '',
      appId: tab.app.appId,
      title: tab.app.title,
      indexPath: tab.app.indexPath,
      version: tab.app.version,
    })
  }, [mirror, currentSessionId])

  // POO-341: the ⋯ menu 「刷新」 reloads THIS app's carrier page ignoring
  // cache (guest back to its initial state). Main rejects when that app has
  // no live carrier (destroyed / never embedded) — the fallback re-embeds:
  // bumping the content key remounts the surface whose bounds report
  // re-creates the carrier fresh. Never a raw error.
  const [canvasEmbedNonce, setCanvasEmbedNonce] = useState(0)
  const handleRefreshCanvas = useCallback((tab: BrowserAreaTabInfo) => {
    if (!tab.app || !mirror) return
    window.electronAPI?.canvasPane?.reload(mirror.info.sessionId, tab.app).catch(() => {
      setCanvasEmbedNonce((nonce) => nonce + 1)
    })
  }, [mirror])

  // The pane's guest surfaces are native views above this window's DOM, so a
  // fullscreen overlay or a scrim painted over the pane would lose to them.
  // While DOM covers the pane the ACTIVE tab's view leaves the window
  // (POO-198; multi-tab hand-off — see the hook).
  useNativePaneOcclusion(rootRef, paneVisible, activeTab?.id ?? null)

  return (
    <motion.div
      ref={rootRef}
      // U7: the area ROOT is focusable (tabIndex=-1) so blank chrome counts as
      // 「焦点在区域」 — the reporting hook tracks focusin/focusout on it.
      tabIndex={-1}
      className="relative z-panel flex items-stretch shrink-0 outline-none"
      initial={{ width: '0%' }}
      animate={{ width: paneVisible ? `${widthRatio * 100}%` : '0%' }}
      style={{
        visibility: paneVisible ? undefined : 'hidden',
        overflow: paneVisible ? undefined : 'hidden',
        // POO-221 D8 + POO-398 复查 P2-3: clamp the pane so the conversation
        // keeps the floor AppShell resolved from space (minChatWidth) — the
        // global 360px on roomy widths, left columns + 560 (the yield
        // trigger, pane pinned at its 240 min) under pressure. The 240 pane
        // minimum is the rule-06 yield floor on every desktop width.
        maxWidth: paneVisible ? `calc(100% - ${minChatWidth}px)` : undefined,
        minWidth: paneVisible ? minPaneWidth : undefined,
      }}
      transition={
        isDragging
          ? { duration: 0 }
          : instantFold
            // POO-368 U2 (rule 04): fold AND the resume frame complete in the
            // same frame — no spring, no 270ms tween (the 残影 path).
            ? { duration: 0 }
            : reduceMotion
              ? CANVAS_PANE_REDUCED_TWEEN
              : CANVAS_PANE_SPRING
      }
      data-right-sidebar-pane="true"
      data-right-sidebar-instant-fold={instantFold || undefined}
    >
      {isDragging &&
        createPortal(
          <div
            className="fixed inset-0 z-panel cursor-col-resize"
            data-right-sidebar-drag-mask="true"
            // POO-449 U1: a BY-DESIGN body-level portal (mounts only under an
            // active pointer drag) — the audit's permanent allowlist, not a
            // registry layer.
            data-body-layer-persistent="true"
            aria-hidden="true"
          />,
          document.body,
        )}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={t('genui.app.canvasResize')}
        aria-valuenow={Math.round(widthRatio * 100)}
        aria-valuemin={Math.round(CANVAS_PANE_MIN_RATIO * 100)}
        aria-valuemax={Math.round(CANVAS_PANE_MAX_RATIO * 100)}
        tabIndex={0}
        onMouseDown={(e) => {
          e.preventDefault()
          const rect = getLayoutRect()
          if (rect) {
            const inset = measureRowInset()
            setWidthRatio(
              canvasPaneRatioFromPointer(rect.right, inset, Math.max(rect.width - inset, 1), e.clientX),
            )
          }
          setIsDragging(true)
        }}
        onKeyDown={handleSashKeyDown}
        className="absolute top-0 bottom-0 z-panel cursor-col-resize flex justify-center outline-none"
        style={{ left: -PANEL_SASH_HALF_HIT_WIDTH, width: PANEL_SASH_HIT_WIDTH }}
      >
        <div
          className={cn(
            'h-full rounded-full transition-colors',
            isDragging ? 'bg-accent' : 'bg-transparent hover:bg-accent/40',
          )}
          style={{ width: PANEL_SASH_LINE_WIDTH }}
        />
      </div>
      <div className="relative h-full w-full min-w-0 flex flex-col overflow-hidden rounded-lg border bg-background">
        {showArea && (
          <BrowserFindBar
            open={findOpen}
            query={findQuery}
            onQueryChange={setFindQuery}
            matchCount={findResult?.matches}
            activeMatch={findResult?.activeMatchOrdinal}
            host="sidebar"
            onNext={() => findNext(true)}
            onPrevious={() => findNext(false)}
            onClose={closeFindBar}
          />
        )}
        {filePreview && <div hidden={!filePreviewVisible} className="flex-1 min-h-0 h-full">{filePreview}</div>}
        {!(filePreview && filePreviewVisible) && showArea && mirror && (
          <>
            <BrowserAreaChrome
              host="sidebar"
              sessionId={mirror.info.sessionId}
              areaKey={areaKey(mirror.info.workspaceId, mirror.info.sessionId)}
              // POO-585 (plan §1-②): the area's registry — the chrome measures
              // the row into it and the nav row renders the outlet from it.
              viewerChrome={viewerChromeRegistry}
              tabs={areaTabs}
              activeTabId={mirror.info.activeTabId}
              activeTab={activeTab}
              agentControl={mirror.agentControl}
              flashingTabIds={mirror.flashingTabIds}
              loading={activeInstance?.isLoading ?? false}
              canGoBack={activeInstance?.canGoBack ?? false}
              canGoForward={activeInstance?.canGoForward ?? false}
              elementPicking={elementPicking}
              onActivateTab={(tabId) => void area.activateTab(mirror.info.sessionId, tabId)}
              onCloseTab={(tabId) => void area.closeTab(mirror.info.sessionId, tabId)}
              onOpenNewTab={() => void area.openNewTab(mirror.info.sessionId)}
              onPopOut={() => {
                // U6 (Spec D6 「弹出」): the whole area moves to its standalone
                // window — Main parks the tabs, the carrier re-embeds the
                // active one; user intent, so the carrier may focus.
                void area.popOut(mirror.info.sessionId, true)
              }}
              onCollapse={() => void area.setCollapsed(mirror.info.sessionId, true)}
              // U4a r1: return the request promise — the strip rolls the
              // optimistic order back when it resolves to null.
              onMoveTab={(tabId, toIndex) => area.moveTab(mirror.info.sessionId, tabId, toIndex)}
              onTakeOver={(sessionId) => void area.takeOver(sessionId)}
              onHandBack={(sessionId) => void area.handBack(sessionId)}
              onStopAgent={(sessionId) => void area.stop(sessionId)}
              onPickElement={handlePickElement}
              // U5 / POO-341: the app tab's ⋯ menu — 保存到本机 (Spec D10's
              // audit+install flow), 刷新 and 保存到空间; 「回到对话中显示」
              // rides onCloseTab (Main owns the AI-in-use confirmation).
              onPinCanvas={handlePinCanvas}
              onRefreshCanvas={handleRefreshCanvas}
              onSaveCanvasToSpace={handleSaveCanvasToSpace}
              navRowHandleRef={navRowHandleRef}
            />
            {!suspended && (
              // POO-585 (plan §1-②, review-scoped): the Provider wraps ONLY the
              // content slot — the viewers inside read the registry through
              // context (null → they keep their own headers); the chrome above
              // is OUT of scope on purpose (its outlet takes the registry by
              // prop), so the outlet and the portals provably share ONE
              // instance without any module-level global.
              <ViewerChromeProvider registry={viewerChromeRegistry}>
                <BrowserAreaContent
                  tab={activeTab}
                  sessionId={mirror.info.sessionId}
                  // POO-304 (U3): the pc* channels for the reference tab contents.
                  workspaceId={mirror.info.workspaceId}
                  // U4a r1 M3: Content decides the operating visual itself — only
                  // for `activeTab.role === 'agent'` and only while operating.
                  agentControl={mirror.agentControl}
                  host="sidebar"
                  // U5 / POO-341: the app tab's carrier slot — the same
                  // persistent BrowserView carrier as the pane era
                  // (canvasPane.embed). Keyed by TAB id (one per app): each app
                  // mounts its OWN host element, so switching between two app
                  // tabs cannot hit a same-bounds memo skip, and a switch (or a
                  // web tab in between) only UNEMBEDS the carrier — the guest
                  // keeps its page state for the next activation. The nonce
                  // remounts the surface when 「刷新」 has to fall back to a
                  // re-embed.
                  canvasContent={activeTab?.kind === 'canvas' && activeTab.app ? (
                    <CanvasPaneCard
                      key={`${activeTab.id}#${canvasEmbedNonce}`}
                      sessionId={mirror.info.sessionId}
                      app={activeTab.app}
                    />
                  ) : null}
                />
              </ViewerChromeProvider>
            )}
          </>
        )}
      </div>
    </motion.div>
  )
}

// ---------------------------------------------------------------------------
// POO-368 U2 (rule 02 C): the popout RETURN visibility — shell-level wiring.
// ---------------------------------------------------------------------------

export interface RightPaneReturnVisibilityOptions {
  currentSessionId: string | null
  activeWorkspaceId: string | null
  remoteWorkspaceId: string | null
  /** Shell navigation: select the returned area's conversation (「前往」 click). */
  navigateToSession: (sessionId: string) => void
  /** Activate the owning project's tab when it is open (「前往」 click). */
  activateProjectTab: (tabId: string) => void
  /** Expand the right pane for the returned area (undo a carried-collapse). */
  expandArea: (sessionId: string) => void
}

/**
 * Mounted ONCE at the AppShell layer (the pane itself is UNMOUNTED while its
 * area rides the standalone window, so it can never observe the
 * `popout → null` flip its own return produces).
 *
 * Main tears the carrier down identically wherever the user is — it has no
 * renderer-surface fact — so the branch lives here, on the mirror flip: at
 * that moment this process knows whether the polo/project surface is visible
 * (the suspension channel's surface sources) and whether the area's
 * conversation is the one on screen (resolveRightPaneReturnVisibility).
 * Owning → nothing: the existing presentation runs (pane re-embeds, focus
 * follows the user). Foreign (首页 / 别的项目 / 空间应用) → silent: the
 * suspension channel keeps the tabs parked, and the RESULT is made visible
 * with a toast —「已收回「项目名」的右侧栏」+ a 「前往」 action that
 * activates the owning project tab, selects the conversation and expands the
 * pane ONLY on the user's click (never a focus-stealing auto switch).
 *
 * The project name resolves through the area conversation's project context
 * (session meta projectId → the open project tab's payload). Unresolvable,
 * the toast falls back to the generic copy key
 * `browserArea.window.returnedToastFallback` (i18n keys landed in 33734e3e1).
 *
 * Two returns NEVER toast: an AUTO carrier's return (manual:false — the
 * narrow-window pop-out rides the session switch, so the flip fires on every
 * 会话切换 while narrow and must stay silent) and a return under a project
 * sub-view overlay (source C — the overlay is a view INSIDE the owning
 * project's surface, not a foreign one; the pane stays folded by source C
 * until the overlay closes, then the Q6 resume restores it).
 */
export function useRightPaneReturnVisibility(options: RightPaneReturnVisibilityOptions): void {
  const { t } = useTranslation()
  const mirrors = useAtomValue(browserAreaMirrorsAtom)
  // The ambient provider store (POO-135 r3) — read fresh inside the diff so
  // callbacks never act on stale suspension/sessions facts.
  const store = useStore()
  const optionsRef = useRef(options)
  optionsRef.current = options

  // Last seen popout state per area key — `{ poppedOut, manual }` from the
  // PRE-flip mirror (the manual fact is gone once the carrier is torn down,
  // so it must be captured BEFORE the flip). The FIRST sighting of an area is
  // baseline only (a shell mount mid-popout must not toast for a return that
  // happened before it existed).
  const prevPopoutByAreaRef = useRef<Map<string, { poppedOut: boolean; manual: boolean }>>(new Map())

  useEffect(() => {
    const prev = prevPopoutByAreaRef.current
    const next = new Map<string, { poppedOut: boolean; manual: boolean }>()
    for (const [key, mirror] of mirrors) {
      const popout = mirror.info.popout
      const poppedOut = popout !== null
      next.set(key, { poppedOut, manual: popout?.manual ?? false })
      const prevState = prev.get(key)
      if (prevState === undefined) continue
      if (!(prevState.poppedOut && !poppedOut)) continue
      // An area emptied by its own teardown (session destroyed → carrier
      // died with it) is not a 「收回」 — nothing remains to travel to.
      if (mirror.info.tabs.length === 0) continue
      // P1 (U2 复查): only a MANUAL pop-out's return may toast. An AUTO
      // carrier (narrow window) is returned automatically with the session
      // switch — its flip fires on every 会话切换 while narrow and must stay
      // silent, or the user gets 「已收回」 toasts for windows they never
      // popped out.
      if (!prevState.manual) continue
      const areaSessionId = mirror.info.sessionId
      const decision = resolveRightPaneReturnVisibility({
        poloSurfaceVisible: !store.get(rightPaneSurfaceHiddenSuspendAtom),
        // POO-392: source C is AppShell's overlays alone — the former
        // TabShell-level global-settings face retired into the settings tab,
        // whose hidden body rides the surface-hidden source above.
        projectOverlayOpen: store.get(rightPaneProjectOverlaySuspendAtom),
        selectedSessionId: optionsRef.current.currentSessionId,
        areaSessionId,
      })
      if (decision === 'owning') continue
      // Foreign surface: silent teardown + make the result visible.
      const meta = store.get(sessionMetaMapAtom).get(areaSessionId)
      const owningTab = meta?.projectId
        ? store.get(openTabsAtom).find((tab) => tab.type === 'project' && tab.project?.projectId === meta.projectId)
        : undefined
      const projectName = owningTab?.project?.name
      const go = () => {
        // 「前往」: the user's explicit click — only NOW may we switch.
        if (owningTab) optionsRef.current.activateProjectTab(owningTab.id)
        optionsRef.current.navigateToSession(areaSessionId)
        optionsRef.current.expandArea(areaSessionId)
      }
      toast.info(
        projectName
          ? t('browserArea.window.returnedToast', { project: projectName })
          : // Fallback key landed with U1's i18n batch (33734e3e1): generic
            // copy without a project name.
            t('browserArea.window.returnedToastFallback'),
        { action: { label: t('browserArea.window.returnedGo'), onClick: go } },
      )
    }
    prevPopoutByAreaRef.current = next
  }, [mirrors, store, t])
}
