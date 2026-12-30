/**
 * POO-265 U6 — the standalone-window carrier entry (Spec D6 / decision G).
 *
 * Main's `BrowserAreaManager` opens one SYSTEM-STANDARD window (native title
 * bar, 1100×760 / min 480×360) per popped-out area, pointed at this entry with
 * `?sessionId=<bare sid>&workspaceId=<L>`. The window mounts the SAME chrome
 * and content the right pane hosts — U4a's `BrowserAreaChrome` /
 * `BrowserAreaContent` with `host: 'popout'` — fed from the same U2 mirror via
 * `useBrowserAreaSync` (the carrier is just another renderer of the one area).
 *
 * Embedding is Main-owned and host-agnostic: the content slot reports bounds
 * through `browserPane.embed`, and that handler resolves the host window from
 * the IPC sender — the carrier. Moving an area in or out of this window is the
 * existing detach/embed machinery on the SAME WebContents (Spec D6).
 *
 * The 「放回主窗口」 button (the tab strip's Row 1 end, POO-368 rule 02)
 * returns the area to the pane; the carrier window's own close button lands
 * on the same Main path (Spec D6: closing = the browser returns to the right
 * pane). Menu accelerators that
 * belong to the MAIN window (⌘N / ⌘, / ⌘/) are forwarded by Main — the carrier
 * never answers them itself (Plan decision G).
 *
 * Canvas tabs ride in this window from U5; POO-341 renders the ACTIVE app
 * tab's carrier card (`CanvasPaneCard` → `NativeCanvasSurface`) into
 * `BrowserAreaContent`'s canvas slot — its bounds report drives
 * `canvasPane.embed` with THIS window as the host, so Main's persistent
 * BrowserView view moves in (and back out on 「收回」/close).
 */

import React, { useCallback, useMemo } from 'react'
import ReactDOM from 'react-dom/client'
import { Provider, useAtomValue, useStore } from 'jotai'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { initReactI18next, useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { Toaster } from 'sonner'
import { createViewerChromeRegistry, PlatformProvider, TooltipProvider, ViewerChromeProvider, type PlatformActions, type ViewerChromeRegistry } from '@polo-ai/ui'
import { getFileManagerName } from './lib/platform'
import { BrowserAreaChrome } from './components/browser/BrowserAreaChrome'
import { BrowserAreaContent } from './components/browser/BrowserAreaContent'
import { BrowserFindBar } from './components/browser/BrowserFindBar'
import { CanvasPaneCard } from './components/app-shell/CanvasPane'
import { useBrowserAreaSync } from './hooks/use-browser-area-sync'
import { useAreaViewViewerZoom } from './hooks/use-area-viewer-zoom'
import { useBrowserPaneEvents } from './hooks/use-browser-pane-events'
import { useBrowserAreaFocusReporting } from './hooks/use-browser-area-focus'
import { useNativePaneOcclusion } from './hooks/use-native-pane-occlusion'
import {
  activeTabOf,
  agentControlOperating,
  areaKey,
  browserAreaMirrorsAtom,
  displayTabs,
  resolveSessionArea,
  type BrowserAreaMirror,
} from './atoms/browser-area'
import { browserInstancesMapAtom } from './atoms/browser-pane'
import { useAreaFindBar } from './hooks/use-area-find-bar'
import { activeElementPickingAtom } from './atoms/sidebar-browser'
// Self-hosted @font-face declarations (POO-414 R1) — before app styles.
import './fonts.css'
import './index.css'

// i18n before any React rendering — same explicit resolution as canvas-popout:
// the stored choice first (localStorage is shared per-origin with the main
// window in both dev and packaged builds), then the POO-41 product default.
setupI18n([initReactI18next])
const STORED_LANGUAGE_KEY = 'i18nextLng'
// eslint-disable-next-line polo-ai/no-localstorage -- i18next language cache key; also written by AppearanceSettingsPage on explicit change
const storedLanguage = window.localStorage.getItem(STORED_LANGUAGE_KEY)
void i18n.changeLanguage(storedLanguage ?? 'zh-Hans')

/** Keep the OS theme class in sync after first paint (system-mode changes). */
function useSyncThemeClass(): void {
  React.useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const apply = () => {
      let mode: string | null = null
      try {
        // eslint-disable-next-line polo-ai/no-localstorage -- same craft-theme payload ThemeContext persists
        const raw = window.localStorage.getItem('craft-theme')
        if (raw) {
          const stored = JSON.parse(raw)
          if (stored && typeof stored.mode === 'string') mode = stored.mode
        }
      } catch { /* fall through to system preference */ }
      const dark = mode === 'dark' || ((mode === null || mode === 'system') && mq.matches)
      document.documentElement.classList.toggle('dark', dark)
      document.documentElement.classList.toggle('light', !dark)
    }
    apply()
    mq.addEventListener('change', apply)
    return () => mq.removeEventListener('change', apply)
  }, [])
}

interface CarrierPayload {
  sessionId: string
  workspaceId: string | null
}

/** Parse `?sessionId=…&workspaceId=…` (search string injectable for the entry test). */
export function parseCarrierPayload(search: string = window.location.search): CarrierPayload | null {
  const params = new URLSearchParams(search)
  const sessionId = params.get('sessionId')
  if (!sessionId) return null
  const workspaceId = params.get('workspaceId')
  return { sessionId, workspaceId: workspaceId && workspaceId.length > 0 ? workspaceId : null }
}

/**
 * The same pick-element toggle the right pane mounts (RightSidebarPane): arm
 * via `activeElementPickingAtom` + `browserPane.setElementPicking` with the
 * area's conversation as the pick target; clicking again disarms.
 */
function usePickElement(mirror: BrowserAreaMirror | null): (tabId: string) => void {
  const { t } = useTranslation()
  const store = useStore()
  return useCallback((tabId: string) => {
    const api = window.electronAPI?.browserPane
    if (!api?.setElementPicking || !mirror) return
    const targetSessionId = mirror.info.sessionId
    const armed = store.get(activeElementPickingAtom)
    if (armed?.instanceId === tabId) {
      store.set(activeElementPickingAtom, null)
      void api.setElementPicking(tabId, false).catch(() => {})
      return
    }
    store.set(activeElementPickingAtom, {
      instanceId: tabId,
      targetSessionId,
      originSessionId: mirror.info.sessionId,
    })
    void api.setElementPicking(tabId, true, { targetSessionId }).catch(() => {
      store.set(activeElementPickingAtom, null)
      toast.error(t('browserPane.elementPicker.startFailed'))
    })
  }, [mirror, store, t])
}

/** Exported for the isolated entry test (CarrierRoot resolves the payload from the query). */
export function AreaWindow({ payload }: { payload: CarrierPayload }): React.ReactElement {
  const { t } = useTranslation()
  useSyncThemeClass()
  const mirrors = useAtomValue(browserAreaMirrorsAtom)
  const instanceMap = useAtomValue(browserInstancesMapAtom)
  const picking = useAtomValue(activeElementPickingAtom)
  // U7 (decision J): inside the standalone window EVERYTHING counts as
  // 「焦点在区域」 — ⌘W closes the ACTIVE tab, ⌘F/⌘L land on this renderer.
  const rootRef = React.useRef<HTMLDivElement | null>(null)
  const navRowHandleRef = React.useRef<import('./components/browser/BrowserAreaNavRow').BrowserAreaNavRowHandle | null>(null)
  // The mirror resolves BEFORE the area sync now: the active tab feeds the
  // find hook (pure selectors over the atom mirror — safe to hoist).
  const mirror = resolveSessionArea(mirrors, payload.sessionId, payload.workspaceId, null)
  const tabs = displayTabs(mirror)
  const activeTab = activeTabOf(mirror)
  // POO-449 U3 (BUG-053): the find state + the ⌘F ROUTING live in the shared
  // hook — web tabs open the bar (现状), pptx bumps the viewer-find nonce,
  // every other kind ignores the nudge.
  const findBar = useAreaFindBar(activeTab)
  const { findOpen, findQuery, setFindQuery, findResult, closeFindBar, findNext } = findBar
  // POO-585 (plan §1-①/②): the carrier is the SECOND tabbed host — one
  // context-scoped registry per area, shared by the nav row's outlet (via the
  // chrome prop) and the Provider around the content slot; the same hook
  // resolves the zoom nudge against the active tab into it.
  const carrierAreaKey = mirror ? areaKey(mirror.info.workspaceId, mirror.info.sessionId) : `carrier:${payload.sessionId}`
  const viewerChromeRegistry: ViewerChromeRegistry = useMemo(() => {
    // The area key is the RESET TRIGGER (the carrier binds to one conversation,
    // but the guard keeps the same shape as the pane) — a dependency the
    // factory's zero-arg signature hides from the linter.
    void carrierAreaKey
    return createViewerChromeRegistry()
  }, [carrierAreaKey])
  const handleZoomRequested = useAreaViewViewerZoom(viewerChromeRegistry, activeTab)
  const sync = useBrowserAreaSync({
    currentSessionId: payload.sessionId,
    activeWorkspaceId: payload.workspaceId,
    remoteWorkspaceId: null,
    onFindRequested: findBar.handleFindRequested,
    onFocusAddressRequested: () => { navRowHandleRef.current?.focusAddress() },
    onZoomRequested: handleZoomRequested,
  })
  // The instance mirror (nav-row loading / history flags) + the surviving
  // browserPane event surface. The carrier never switches conversations, so
  // the pick-lands-elsewhere switch is a no-op here.
  useBrowserPaneEvents({
    currentSessionId: payload.sessionId,
    activeWorkspaceId: payload.workspaceId,
    remoteWorkspaceId: null,
    onSelectSession: () => { /* the carrier is bound to its one conversation */ },
  })

  const activeInstance = activeTab ? instanceMap.get(activeTab.id) ?? null : null
  const elementPicking = Boolean(activeTab && picking?.instanceId === activeTab.id)
  const pickElement = usePickElement(mirror)
  const sessionId = mirror?.info.sessionId ?? payload.sessionId

  // U7: the whole carrier is the area root.
  useBrowserAreaFocusReporting({ sessionId: mirror?.info.sessionId ?? payload.sessionId, rootRef, sync })

  // r2 (review Medium-1): this window hosts the SAME native views the right
  // pane does — the active app tab's persistent carrier (canvasPane.embed
  // mounts it INTO this window) and, before POO-341, embedded web tabs. A
  // native view always composites above window DOM (see the hook's header),
  // and body-portaled surfaces — the ⋯ menu (SimpleDropdown), toasts,
  // tooltips — land exactly over the content area. Without an occlusion
  // report the view never yields, so the ⋯ menu's 「回到对话中显示」painted
  // UNDER it and the menu looked dead. Main resolves both occlusion channels
  // by the SENDING window (handlers/canvas.ts `findHost(ctx.webContentsId)` /
  // handlers/browser.ts `resolveHostWindow`), so the carrier reports for
  // itself — the same wiring RightSidebarPane mounts in the pane.
  //
  // r2 review Medium-A: paneVisible is `Boolean(mirror)`, NOT a constant —
  // the carrier's FIRST frame is the empty card (the area mirror arrives via
  // the async `list()` in use-browser-area-sync), so the ref'd root element
  // does not exist yet and the hook's mount effect would find
  // `rootRef.current === null` and arm NOTHING (its deps are stable — it
  // never re-runs on its own; only the active-surface switch forces one
  // scan). Flipping the boolean when the mirror lands re-runs the effect
  // AFTER the commit that rendered the root, so the observers arm then. The
  // value is a boolean primitive, so identity churn of the mirror object
  // across broadcasts cannot re-arm it either.
  useNativePaneOcclusion(rootRef, Boolean(mirror), activeTab?.id ?? null)

  if (!mirror) {
    return (
      <div
        className="flex h-screen w-screen items-center justify-center bg-background text-[13px] text-muted-foreground/60"
        data-testid="browser-area-window-empty"
      >
        {t('browserArea.content.empty')}
      </div>
    )
  }

  return (
    <div ref={rootRef} tabIndex={-1} className="flex h-screen w-screen flex-col bg-background outline-none" data-testid="browser-area-window">
      <BrowserAreaChrome
        host="popout"
        sessionId={sessionId}
        areaKey={areaKey(mirror.info.workspaceId, mirror.info.sessionId)}
        // POO-585 (plan §1-②): the carrier's registry — same wiring as the
        // right pane (chrome measures the row, the nav row renders the outlet).
        viewerChrome={viewerChromeRegistry}
        tabs={tabs}
        activeTabId={mirror.info.activeTabId}
        activeTab={activeTab}
        agentControl={mirror.agentControl}
        flashingTabIds={mirror.flashingTabIds}
        loading={activeInstance?.isLoading ?? false}
        canGoBack={activeInstance?.canGoBack ?? false}
        canGoForward={activeInstance?.canGoForward ?? false}
        elementPicking={elementPicking}
        onActivateTab={(tabId) => void sync.activateTab(sessionId, tabId)}
        onCloseTab={(tabId) => void sync.closeTab(sessionId, tabId)}
        onOpenNewTab={() => void sync.openNewTab(sessionId)}
        // POO-368 rule 02: the popout strip's Row 1 end renders ONLY ＋ +
        // 「放回主窗口」 — the return below replaces the old dead onPopOut
        // and the return+collapse 「收起」 wiring (returnToSidebar ONLY, no
        // setCollapsed — same as the window close).
        onReturnToSidebar={() => void sync.returnToSidebar(sessionId)}
        // U4a r1: return the request promise — the strip rolls the optimistic
        // order back when it resolves to null.
        onMoveTab={(tabId, toIndex) => sync.moveTab(sessionId, tabId, toIndex)}
        onTakeOver={(sid) => void sync.takeOver(sid)}
        onHandBack={(sid) => void sync.handBack(sid)}
        onStopAgent={(sid) => void sync.stop(sid)}
        onPickElement={(tab) => pickElement(tab.id)}
        navRowHandleRef={navRowHandleRef}
      />
      <div className="relative flex min-h-0 flex-1 flex-col">
        <BrowserFindBar
          open={findOpen}
          query={findQuery}
          onQueryChange={setFindQuery}
          matchCount={findResult?.matches}
          activeMatch={findResult?.activeMatchOrdinal}
          host="popout"
          onNext={() => findNext(true)}
          onPrevious={() => findNext(false)}
          onClose={closeFindBar}
        />
        {/* POO-585 (plan §1-②): the Provider wraps ONLY the content slot — the
            carrier's chrome above is out of scope (its outlet takes the
            registry by prop), so outlet and portals provably share ONE
            instance without any module-level global. */}
        <ViewerChromeProvider registry={viewerChromeRegistry}>
          <BrowserAreaContent
            tab={activeTab}
            sessionId={sessionId}
            // POO-304 (U3): the pc* channels for the reference tab contents —
            // the carrier's own `?workspaceId=` param.
            workspaceId={mirror.info.workspaceId ?? payload.workspaceId}
            agentControl={mirror.agentControl}
            host="popout"
            // POO-341: the ACTIVE APP TAB's carrier slot — the same persistent
            // BrowserView carrier the sidebar renders (canvasPane.embed), keyed
            // by TAB id: each app mounts its OWN host element, so a switch
            // between two app tabs only unembeds the outgoing carrier (its
            // cleanup names its own appId) and the guest keeps its page state
            // for the next activation. Main's `assertOwner` accepts the
            // registered area popout window and `mountToHost` re-points the
            // entry's host at THIS window, so the bounds report below moves the
            // existing native view in here; 「收回」/close goes back through
            // `carrierWentAway` + the pane's own re-embed. No 「刷新」 nonce —
            // the popout ⋯ menu carries no refresh item.
            canvasContent={activeTab?.kind === 'canvas' && activeTab.app ? (
              <CanvasPaneCard
                key={activeTab.id}
                sessionId={sessionId}
                app={activeTab.app}
              />
            ) : null}
          />
        </ViewerChromeProvider>
      </div>
    </div>
  )
}

/** Exported for the isolated entry test; the bootstrap below only runs in the real window. */
export function CarrierRoot(): React.ReactElement {
  const payload = parseCarrierPayload()
  if (!payload) {
    return (
      <div
        className="flex h-screen w-screen items-center justify-center bg-background text-[13px] text-muted-foreground/60"
        data-testid="browser-area-window-invalid"
      >
        browser-area: missing sessionId
      </div>
    )
  }
  return <AreaWindow payload={payload} />
}

/**
 * U6U7-r1 seam gap 2 (fixed U9): the file tab's OS actions in the ⋯ menu /
 * FileTabContent ride `usePlatform()` (`onOpenFileExternal` / 
 * `onRevealInFinder`) — the standalone window is its own React root, so it
 * must mount its own `PlatformProvider` (the main window wires the same two
 * bridges through App's platformActions). The carrier's bootstrap preload
 * exposes the full electronAPI, so the actions map straight onto it — no new
 * bridge. Exported for the entry test.
 */
export function carrierPlatformActions(): PlatformActions {
  return {
    // F9 (final review): failures are no longer silent — the main window's
    // same paths toast on rejection (App.tsx platformActions: `toast.failedTo
    // OpenFile` / `toast.failedToReveal`), so the carrier does too with the
    // SAME copy keys. `i18n.t` because this factory runs OUTSIDE React (the
    // module-level instance the entry sets up at import time); the Toaster is
    // mounted in the carrier bootstrap.
    onOpenFileExternal: (path: string) => {
      // eslint-disable-next-line craft-links/no-direct-file-open -- this IS the carrier window's platform bridge — the context provider (App.tsx's counterpart in this standalone React root), not a consumer; there is no link interceptor here to route through (U6U7-r1/U9 design, see the doc block above).
      void window.electronAPI?.openFile(path).catch((error) => {
        // POO-304 (D1): error.message (English main-process prose) never
        // reaches the interface — one localized line, details in the log.
        console.error('File open rejected:', error)
        toast.error(i18n.t('toast.failedToOpenFile'), { description: i18n.t('chat.unknownError') })
      })
    },
    onRevealInFinder: (path: string) => {
      void window.electronAPI?.showInFolder(path).catch((error) => {
        // POO-304 修复批 P1-4 (复查): localized copy only — error.message
        // (main-process English prose) goes to the console, not the toast.
        console.error('Failed to show in folder:', error)
        toast.error(i18n.t('toast.failedToReveal', { fileManager: getFileManagerName() }), { description: i18n.t('chat.unknownError') })
      })
    },
    fileManagerName: getFileManagerName(),
  }
}

// ---------------------------------------------------------------------------
// F3 (final review): the carrier is its OWN React root — the main window's
// root is wrapped in an error boundary (main.tsx: RootErrorBoundary, POO-420),
// this one had no boundary at all, so a render throw in the shared chrome /
// file viewer blanked the standalone window with no fallback and no log. A
// lightweight local boundary (same shape as
// components/app-shell/input/InputErrorBoundary, minus error reporting — the
// carrier must not pull the reporting facade in) shows a readable card
// instead; the tabs stay alive in Main, so closing the window returns the
// area to the right pane (Spec D6), which the copy says.
// ---------------------------------------------------------------------------

interface CarrierErrorBoundaryState {
  hasError: boolean
}

/** Exported for the isolated entry test (child throw → fallback card). */
export class CarrierErrorBoundary extends React.Component<{ children: React.ReactNode }, CarrierErrorBoundaryState> {
  state: CarrierErrorBoundaryState = { hasError: false }

  static getDerivedStateFromError(): CarrierErrorBoundaryState {
    return { hasError: true }
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error('[browser-area] carrier window crashed:', error, info.componentStack)
  }

  render() {
    if (this.state.hasError) return <CarrierErrorFallback />
    return this.props.children
  }
}

function CarrierErrorFallback(): React.ReactElement {
  const { t } = useTranslation()
  return (
    <div
      className="flex h-screen w-screen items-center justify-center bg-background px-6"
      data-testid="browser-area-window-crashed"
    >
      <div className="max-w-md text-center">
        <p className="text-sm font-medium text-foreground">{t('browserArea.carrierCrashed.title')}</p>
        <p className="mt-2 text-xs leading-5 text-muted-foreground">{t('browserArea.carrierCrashed.description')}</p>
      </div>
    </div>
  )
}

// Bootstrap only when mounted as a real entry (the isolated entry test imports
// the module for its exports; happy-dom has no #root container).
const container = document.getElementById('root')
if (container) {
  ReactDOM.createRoot(container).render(
    // F3: the boundary sits OUTSIDE the providers so even a provider-level
    // crash lands on the readable fallback (it needs only the module-level
    // i18n instance, no React context).
    <CarrierErrorBoundary>
      {/* TooltipProvider: the U4a chrome's icon buttons use @polo-ai/ui Tooltips,
          which throw outside a provider (the production app root mounts one in
          App.tsx — the carrier is its own root and mounts its own).
          PlatformProvider: the file tab's OS actions (open with default app /
          reveal in the file manager) read usePlatform() — without a provider they
          silently no-op in this window (U6U7-r1 seam gap 2). */}
      <TooltipProvider delayDuration={0}>
        <PlatformProvider actions={carrierPlatformActions()}>
          <Provider>
            <CarrierRoot />
            <Toaster position="bottom-right" />
          </Provider>
        </PlatformProvider>
      </TooltipProvider>
    </CarrierErrorBoundary>,
  )
}
