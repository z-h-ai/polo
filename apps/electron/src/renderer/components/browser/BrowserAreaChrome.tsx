/**
 * POO-265 U4a — the browser area's two-row header (Spec D1 / workbench v2
 * structure): `BrowserAreaTabStrip` + `BrowserAreaNavRow`, composed once so
 * the sidebar pane (U4b) and the standalone window (U6) render the SAME
 * chrome through the `host` prop — nothing here assumes it lives in the
 * sidebar.
 */

import { useCallback, useMemo, type Ref } from 'react'
import { useTranslation } from 'react-i18next'
import { PanelLeftClose } from 'lucide-react'
import { BrowserAreaTabStrip, type BrowserAreaTabStripHost } from './BrowserAreaTabStrip'
import { BrowserAreaNavRow, type BrowserAreaNavRowHandle, type BrowserAreaNavRowHost } from './BrowserAreaNavRow'
import { agentControlOperating, type BrowserAreaAgentControl } from '@/atoms/browser-area'
import { cn } from '@/lib/utils'
import type { BrowserAreaTabInfo } from '../../../shared/types'

export type BrowserAreaChromeHost = BrowserAreaTabStripHost | BrowserAreaNavRowHost

export interface BrowserAreaChromeProps {
  /** 'sidebar' (right pane) | 'popout' (U6 standalone window). */
  host: BrowserAreaChromeHost
  /** The conversation the area belongs to. */
  sessionId: string
  /** Compound `(workspaceId, sessionId)` key scoping the optimistic drag atoms. */
  areaKey: string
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
  onPopOut: () => void
  onCollapse: () => void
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
   * U6 (Spec D6): the standalone window's 「收回右栏」 button, rendered at the
   * nav row's right end. Only the carrier passes it — the sidebar keeps the
   * area inside itself and renders nothing here.
   */
  onReturnToSidebar?: () => void
  /** U5: the canvas tab's ⋯ menu 「固定到标签页」 (the pin audit+install flow). */
  onPinCanvas?: (tab: BrowserAreaTabInfo) => void
}

export function BrowserAreaChrome({
  host,
  sessionId,
  areaKey,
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
}: BrowserAreaChromeProps) {
  const { t } = useTranslation()
  const activeTabResolved = activeTab ?? tabs.find((tab) => tab.id === activeTabId) ?? null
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

  const returnToSidebarSlot = onReturnToSidebar ? (
    <button
      type="button"
      aria-label={t('browserArea.window.return')}
      title={t('browserArea.window.return')}
      data-testid="browser-area-return-to-sidebar"
      onClick={onReturnToSidebar}
      className={cn(
        'ml-auto flex h-7 w-7 shrink-0 items-center justify-center rounded-[6px]',
        'text-muted-foreground transition-colors',
        'hover:bg-foreground/[0.04] hover:text-foreground',
        'focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
      )}
    >
      <PanelLeftClose className="size-4" aria-hidden="true" />
    </button>
  ) : undefined

  return (
    <div data-testid="browser-area-chrome" data-host={host}>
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
        onMoveTab={onMoveTab}
        onTakeOver={onTakeOver}
        onHandBack={onHandBack}
        onStopAgent={onStopAgent}
      />
      <BrowserAreaNavRow
        ref={navRowHandleRef}
        tab={activeTabResolved}
        sessionId={sessionId}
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
        trailingSlot={returnToSidebarSlot}
        onPinCanvas={onPinCanvas ? handlePinCanvas : undefined}
      />
    </div>
  )
}
