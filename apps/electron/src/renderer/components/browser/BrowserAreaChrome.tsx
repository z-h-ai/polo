/**
 * POO-265 U4a — the browser area's two-row header (Spec D1 / workbench v2
 * structure): `BrowserAreaTabStrip` + `BrowserAreaNavRow`, composed once so
 * the sidebar pane (U4b) and the standalone window (U6) render the SAME
 * chrome through the `host` prop — nothing here assumes it lives in the
 * sidebar.
 *
 * POO-585 (plan §1-①/②) — the tabbed-host side of the viewer chrome: the
 * carrier creates ONE context-scoped registry per area and hands it in as
 * `viewerChrome`. Chrome only MEASURES here: the row container's width is
 * published into the registry (`setWidth`) and re-fed through the pure layout
 * ladder (`computeViewerChromeLayout`) every time the width or the mounted
 * viewers' caps change — viewers publish caps themselves
 * (`useViewerChromeCapabilities`), the carriers never touch them. The
 * registry is undefined for hosts without a second-row contract… which in
 * practice is nobody: both carriers pass one, and the nav row degrades to the
 * legacy row when it is absent (the Provider around the content slot stays
 * the carriers' job — the outlet must live in the SAME registry the provider
 * publishes, without a module-level global).
 */

import { useCallback, useEffect, useMemo, useRef, type Ref } from 'react'
import { type ViewerChromeRegistry } from '@polo-ai/ui'
import { BrowserAreaTabStrip, type BrowserAreaTabStripHost } from './BrowserAreaTabStrip'
import { BrowserAreaNavRow, type BrowserAreaNavRowHandle, type BrowserAreaNavRowHost } from './BrowserAreaNavRow'
import { computeViewerChromeLayout } from './viewer-chrome-layout'
import { agentControlOperating, type BrowserAreaAgentControl } from '@/atoms/browser-area'
import type { BrowserAreaTabInfo } from '../../../shared/types'

export type BrowserAreaChromeHost = BrowserAreaTabStripHost | BrowserAreaNavRowHost

/**
 * POO-585 (plan §2.3) — the host side of the layout ladder: measure the chrome
 * (the rows' shared container width, §2.2's W before the px-1.5 insets) into
 * the registry and publish `computeViewerChromeLayout(width, caps)`. Width
 * changes arrive through the ResizeObserver; caps changes arrive through the
 * registry's own notifications (viewers publish via
 * `useViewerChromeCapabilities`), so the subscription re-walks the ladder on
 * every emission with the latest measured width. `setWidth` alone never
 * notifies (the host already knows), which is why both paths converge on one
 * explicit republish.
 *
 * B1 integration (review P3-b: setWidth has ONE writer): the HOST is the
 * single width source — the viewers' old supplementary setWidth feeds are
 * GONE (they duplicated this measurement with the wrong container). The
 * layout is always computed from THIS module's widthRef; any registry
 * emission (caps / layout / outlet / zoom / menu) and any resize re-asserts
 * host geometry before a layout is published. `registry.setWidth` stays part
 * of the API (the host is its only caller).
 */
function useViewerChromeRowLayout(registry: ViewerChromeRegistry | null | undefined): (node: HTMLDivElement | null) => void {
  const widthRef = useRef(0)
  const observerRef = useRef<ResizeObserver | null>(null)
  const republish = useCallback(() => {
    if (!registry) return
    registry.setWidth(widthRef.current)
    registry.setLayout(computeViewerChromeLayout(widthRef.current, registry.getCaps()))
  }, [registry])
  useEffect(() => {
    if (!registry) return
    return registry.subscribe(republish)
  }, [registry, republish])
  useEffect(() => () => {
    observerRef.current?.disconnect()
    observerRef.current = null
  }, [])
  return useCallback((node: HTMLDivElement | null) => {
    observerRef.current?.disconnect()
    observerRef.current = null
    if (!registry || !node) return
    widthRef.current = node.getBoundingClientRect().width || node.clientWidth || 0
    republish()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      widthRef.current = node.getBoundingClientRect().width || node.clientWidth || 0
      republish()
    })
    observer.observe(node)
    observerRef.current = observer
  }, [registry, republish])
}

export interface BrowserAreaChromeProps {
  /** 'sidebar' (right pane) | 'popout' (U6 standalone window). */
  host: BrowserAreaChromeHost
  /** The conversation the area belongs to. */
  sessionId: string
  /** Compound `(workspaceId, sessionId)` key scoping the optimistic drag atoms. */
  areaKey: string
  /**
   * POO-585 (plan §1-②): the area's context-scoped viewer chrome registry —
   * created by the carrier per area key, shared by the nav row's outlet and
   * the Provider around `BrowserAreaContent`. Absent → the rows render the
   * legacy (pre-two-row) shapes.
   */
  viewerChrome?: ViewerChromeRegistry | null
  tabs: BrowserAreaTabInfo[]
  /** ACTIVE TAB truth: U2's `BrowserAreaInfo.activeTabId` (never the pane stream). */
  activeTabId: string | null
  /** The active tab object (drives the nav row's address bar / actions). */
  activeTab?: BrowserAreaTabInfo | null
  /** Assistant browser-control state (badge menu, spin, graying). */
  agentControl?: BrowserAreaAgentControl
  /** FLASH_TAB marks (Spec D8 flash-without-switch). */
  flashingTabIds?: string[]
  /** Nav-row state — callers feed it from the browserPane instance mirror. */
  loading?: boolean
  canGoBack?: boolean
  canGoForward?: boolean
  elementPicking?: boolean
  /** U7's ⌘L: a handle ref forwarded to the nav row (`focusAddress`). */
  navRowHandleRef?: Ref<BrowserAreaNavRowHandle>

  // tab strip callbacks
  onActivateTab: (tabId: string) => void
  onCloseTab: (tabId: string) => void
  onOpenNewTab: () => void
  /**
   * Sidebar-only (POO-368 rule 02): the popout strip renders no 「弹出」.
   * U1 review P2-3: the strip renders the button ONLY when this handler is
   * wired — an unwired host gets no dead button.
   */
  onPopOut?: () => void
  /**
   * Sidebar-only (POO-368 rule 02): the popout strip renders no 「收起」.
   * U1 review P2-3: the strip renders the button ONLY when this handler is
   * wired — an unwired host gets no dead button.
   */
  onCollapse?: () => void
  onMoveTab: (tabId: string, toIndex: number) => void
  // assistant control (sessions:browserControl via the sync hook)
  onTakeOver: (sessionId: string) => void
  onHandBack: (sessionId: string) => void
  onStopAgent: (sessionId: string) => void
  // nav row callbacks (defaults live in BrowserAreaNavRow)
  onGoBack?: (tab: BrowserAreaTabInfo) => void
  onGoForward?: (tab: BrowserAreaTabInfo) => void
  onReload?: (tab: BrowserAreaTabInfo) => void
  onStopLoading?: (tab: BrowserAreaTabInfo) => void
  onNavigate?: (tab: BrowserAreaTabInfo, url: string) => Promise<void> | void
  onPickElement?: (tab: BrowserAreaTabInfo) => void
  /**
   * POO-368 rule 02 (Q2 + B): the standalone window's 「放回主窗口」 button,
   * rendered at the TAB STRIP's Row 1 end (PanelLeftClose, testid
   * `browser-area-return-to-sidebar` preserved) — it replaced the old pop-out
   * / collapse pair and the nav row's trailing slot. Fires returnToSidebar
   * ONLY (no setCollapsed — same as the window close). Only the carrier
   * passes it; the sidebar keeps the area inside itself and renders nothing.
   */
  onReturnToSidebar?: () => void
  /** POO-341 menu 「保存到本机」: the save-to-device audit+install flow. */
  onPinCanvas?: (tab: BrowserAreaTabInfo) => void
  /** POO-341 menu 「刷新」: reload this app's carrier page. */
  onRefreshCanvas?: (tab: BrowserAreaTabInfo) => void
  /** POO-341 menu 「保存到空间」: the save-into-my-apps flow. */
  onSaveCanvasToSpace?: (tab: BrowserAreaTabInfo) => void
}

export function BrowserAreaChrome({
  host,
  sessionId,
  areaKey,
  viewerChrome,
  tabs,
  activeTabId,
  activeTab,
  agentControl,
  flashingTabIds,
  loading,
  canGoBack,
  canGoForward,
  elementPicking,
  navRowHandleRef,
  onActivateTab,
  onCloseTab,
  onOpenNewTab,
  onPopOut,
  onCollapse,
  onMoveTab,
  onTakeOver,
  onHandBack,
  onStopAgent,
  onGoBack,
  onGoForward,
  onReload,
  onStopLoading,
  onNavigate,
  onPickElement,
  onReturnToSidebar,
  onPinCanvas,
  onRefreshCanvas,
  onSaveCanvasToSpace,
}: BrowserAreaChromeProps) {
  const activeTabResolved = activeTab ?? tabs.find((tab) => tab.id === activeTabId) ?? null
  // POO-585: the row-width → registry measurement (no-op without a registry).
  const attachChrome = useViewerChromeRowLayout(viewerChrome)
  // Spec D8 graying (U4a r1 M3): the nav row grays only while the assistant is
  // OPERATING and the ACTIVE tab is the assistant's own tab — a user's web /
  // file tab in the same conversation is never grayed.
  const agentControlActive = useMemo(
    () => !!agentControlOperating(agentControl) && activeTabResolved?.role === 'agent',
    [agentControl, activeTabResolved],
  )

  const handleGoBack = useCallback((tab: BrowserAreaTabInfo) => onGoBack?.(tab), [onGoBack])
  const handleGoForward = useCallback((tab: BrowserAreaTabInfo) => onGoForward?.(tab), [onGoForward])
  const handleReload = useCallback((tab: BrowserAreaTabInfo) => onReload?.(tab), [onReload])
  const handleStopLoading = useCallback((tab: BrowserAreaTabInfo) => onStopLoading?.(tab), [onStopLoading])
  const handleNavigate = useCallback(
    (tab: BrowserAreaTabInfo, url: string) => onNavigate?.(tab, url),
    [onNavigate],
  )
  const handlePickElement = useCallback((tab: BrowserAreaTabInfo) => onPickElement?.(tab), [onPickElement])
  const handlePinCanvas = useCallback((tab: BrowserAreaTabInfo) => onPinCanvas?.(tab), [onPinCanvas])
  const handleRefreshCanvas = useCallback((tab: BrowserAreaTabInfo) => onRefreshCanvas?.(tab), [onRefreshCanvas])
  const handleSaveCanvasToSpace = useCallback((tab: BrowserAreaTabInfo) => onSaveCanvasToSpace?.(tab), [onSaveCanvasToSpace])
  // POO-341 menu 「回到对话中显示」: closing THIS tab rides the SAME close
  // path as the tab strip's ✕ button — Main owns the 「AI 正在使用」
  // confirmation — and the inline card becomes the host again.
  const handleBackToChat = useCallback((tab: BrowserAreaTabInfo) => onCloseTab(tab.id), [onCloseTab])

  return (
    <div ref={attachChrome} data-testid="browser-area-chrome" data-host={host}>
      <BrowserAreaTabStrip
        tabs={tabs}
        activeTabId={activeTabId}
        sessionId={sessionId}
        areaKey={areaKey}
        agentControl={agentControl}
        flashingTabIds={flashingTabIds}
        host={host}
        onActivateTab={onActivateTab}
        onCloseTab={onCloseTab}
        onOpenNewTab={onOpenNewTab}
        onPopOut={onPopOut}
        onCollapse={onCollapse}
        // POO-368 rule 02: the popout Row 1 end = ＋ + 「放回主窗口」 (the
        // return button moved here from the nav row's trailing slot).
        onReturnToSidebar={onReturnToSidebar}
        onMoveTab={onMoveTab}
        onTakeOver={onTakeOver}
        onHandBack={onHandBack}
        onStopAgent={onStopAgent}
      />
      <BrowserAreaNavRow
        ref={navRowHandleRef}
        tab={activeTabResolved}
        sessionId={sessionId}
        viewerChrome={viewerChrome}
        loading={loading}
        canGoBack={canGoBack}
        canGoForward={canGoForward}
        agentControlActive={agentControlActive}
        host={host}
        elementPicking={elementPicking}
        onGoBack={onGoBack ? handleGoBack : undefined}
        onGoForward={onGoForward ? handleGoForward : undefined}
        onReload={onReload ? handleReload : undefined}
        onStopLoading={onStopLoading ? handleStopLoading : undefined}
        onNavigate={onNavigate ? handleNavigate : undefined}
        onPickElement={onPickElement ? handlePickElement : undefined}
        onPinCanvas={onPinCanvas ? handlePinCanvas : undefined}
        onRefreshCanvas={onRefreshCanvas ? handleRefreshCanvas : undefined}
        onSaveCanvasToSpace={onSaveCanvasToSpace ? handleSaveCanvasToSpace : undefined}
        onBackToChat={handleBackToChat}
      />
    </div>
  )
}
