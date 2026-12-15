/**
 * POO-265 unified-browser harness host page (U4b, r1 m6 update): the
 * production surfaces BROWSER-01/03/04/05/12 exercise, mounted over the
 * fixture IPC exactly like poo159's fixture-adapter pattern:
 * - the conversation-header entry: production `PanelHeader` +
 *   `BrowserAreaEntry` (Spec D5 three states, mirror-driven);
 * - the input-toolbar slot: production `ToolbarStatusSlot` (BROWSER-03's scan
 *   scope — no entry while the right pane is empty);
 * - the right pane: production `RightSidebarPane` over the U4a area
 *   components + the U2 mirror (`useBrowserAreaSync` fills the atoms),
 *   mounted under the AppShell mount rule (area present, not popped out) with
 *   `visible` = the area-open fact — replicating AppShell instead of an
 *   always-mounted pane;
 * - the surviving browserPane event surface (`useBrowserPaneEvents`) fills
 *   the INSTANCE mirror, so the nav row's loading / back / forward are driven
 *   by real broadcasts and BROWSER-03's toolbar assertion is no longer
 *   vacuous (U5 adds the canvas bridge to this page);
 * - the conversation links go through the SHARED production chat-link opener
 *   (lib/chat-link-routing, r1 M5) — the same desktop split App.tsx mounts,
 *   not a hand-copied `openUrl` call.
 * - U5: the canvas bridges — `GenUiCanvasBridge` (open/close/focus →
 *   `browserArea.openCanvasTab` / `closeTab`) and `GenUiAppPinBridge` over a
 *   RECORDING TabShell stub (BROWSER-09 asserts the pin flow was REACHED,
 *   never installed).
 * No full file-preview slot; U8 r2 adds the FILE_FALLBACK consumer's sandbox
 * viewer (production useLinkInterceptor + FilePreviewPane) over the shared
 * hooks/use-file-fallback consumer.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Provider, useAtomValue, useStore } from 'jotai'
import { setupI18n } from '@polo-ai/shared/i18n'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import { Toaster, toast } from 'sonner'
import { TooltipProvider, PlatformProvider } from '@polo-ai/ui'
import '@/index.css'
import { PanelHeader } from '@/components/app-shell/PanelHeader'
import { ToolbarStatusSlot } from '@/components/app-shell/input/ToolbarStatusSlot'
import { RightSidebarPane } from '@/components/app-shell/RightSidebarPane'
import { BrowserAreaEntry } from '@/components/browser/BrowserAreaEntry'
import { useBrowserAreaSync } from '@/hooks/use-browser-area-sync'
import { useBrowserAreaNarrowLayout } from '@/hooks/use-browser-area-narrow-layout'
import { useBrowserPaneEvents } from '@/hooks/use-browser-pane-events'
import {
  agentControlOperating,
  browserAreaMirrorsAtom,
  resolveSessionArea,
} from '@/atoms/browser-area'
import { browserInstancesMapAtom } from '@/atoms/browser-pane'
import { rightPaneLayoutKey } from '@/atoms/canvas-pane'
import { GENUI_PINNED_APP_ID_PREFIX } from '../../../src/shared/types'
import { createChatFileLinkOpener, createChatLinkOpener } from '@/lib/chat-link-routing'
import { useLinkInterceptor } from '@/hooks/useLinkInterceptor'
import { useFileFallback } from '@/hooks/use-file-fallback'
import { FilePreviewPane } from '@/components/app-shell/FilePreviewPane'
import { AppShellContext, type AppShellContextType } from '@/context/AppShellContext'
import { TabShellContext } from '@/context/TabShellContext'
import { GenUiCanvasBridge } from '@/components/tab-browser/GenUiCanvasBridge'
import { GenUiAppPinBridge } from '@/components/tab-browser/GenUiAppPinBridge'
import {
  GENUI_APP_CANVAS_OPEN_EVENT,
  type GenUiAppCanvasOpenRequest,
} from '@polo-ai/ui/chat/GenUiAppCard'
import { browserAreaCanvasTabId } from '@polo-ai/shared/protocol'

await setupI18n([initReactI18next])
await i18n.changeLanguage('zh-Hans')

const SESSION_ID = 'sess-a'
const WORKSPACE = 'ws-a'

declare global {
  interface Window {
    __poo265FixtureBase?: string
    /** U5: fixture workspace root injected by main (the canvas bundle path derives from it). */
    __poo265Workspace?: string
    __harness?: Record<string, unknown>
    // window.electronAPI is already declared as ElectronAPI by the production
    // types (apps/electron/src/shared/types.ts) — redeclaring it here with a
    // loose shape breaks that global augmentation.
  }
}

// r1 M5: the conversation links use the SAME production opener App.tsx
// mounts (desktop split + the `browserArea.openUrl.failed` toast). The host
// has a single fixture conversation and no legacy surface.
const openChatLink = createChatLinkOpener({
  getSessionId: () => SESSION_ID,
  t: (key, options) => i18n.t(key, options),
})

/** U8b: FILE_FALLBACK broadcasts recorded for scenario assertions. */
const fileFallbacks: Array<Record<string, unknown>> = []

/** Minimal AppShellContext for the production header/toolbar surfaces (the
 * components read only these members). */
const fixtureContext = {
  activeWorkspaceId: WORKSPACE,
  workspaces: [{ id: WORKSPACE, name: 'ws-a', remoteServer: null }],
  isCompactMode: false,
  isFramelessProjectTab: false,
} as unknown as AppShellContextType

/** U5 fixture canvas app — must match main.ts's laid-out bundle exactly; the
 * workspace root is injected by main after the page loads, so read it lazily. */
const CANVAS_APP = () => ({
  appId: 'poo265-canvas',
  title: 'POO265 画布夹具',
  indexPath: `${window.__poo265Workspace ?? ''}/genui-apps/poo265-canvas/index.html`,
  version: 1,
})

/** U5: the pin-flow recordings (install leg) — BROWSER-09 asserts the flow
 * was REACHED (audit + install), never actually installed. */
const pinCalls: Array<Record<string, unknown>> = []
/** integ fix: the pin bridge hands TabShell a production AppDefinition whose
 * id is `${GENUI_PINNED_APP_ID_PREFIX}<appId>` (there is no `appId` field) —
 * the old stub read `app.appId` and recorded `undefined`, so BROWSER-09's
 * install-leg assertion could never match. Derive the appId the way
 * production names pinned apps (GenUiAppPinBridge's pinnedAppIdsOf). */
const pinnedAppIdOf = (id: string) =>
  id.startsWith(GENUI_PINNED_APP_ID_PREFIX) ? id.slice(GENUI_PINNED_APP_ID_PREFIX.length) : id
const tabShellStub = {
  installedApps: [],
  openTabs: [],
  activeTab: null,
  activeTabId: '',
  isReady: true,
  activeWebAppNavigation: null,
  webAppPartition: null,
  activateHome: () => {},
  openApp: (app: { id: string }) => { pinCalls.push({ leg: 'openApp', appId: pinnedAppIdOf(app.id), at: new Date().toISOString() }) },
  installApp: async (app: { id: string }) => { pinCalls.push({ leg: 'installApp', appId: pinnedAppIdOf(app.id), at: new Date().toISOString() }) },
  removeApp: async (appId: string) => { pinCalls.push({ leg: 'removeApp', appId, at: new Date().toISOString() }) },
} as never

function Harness() {
  const store = useStore()
  const [ready, setReady] = useState(false)
  const shellRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const mirrors = useAtomValue(browserAreaMirrorsAtom)
  const mirrorInstances = useAtomValue(browserInstancesMapAtom)
  const area = resolveSessionArea(mirrors, SESSION_ID, WORKSPACE, null)
  const hasArea = Boolean(area && area.info.tabs.length > 0)
  // AppShell's derived facts, replicated for the mount rule: the pane mounts
  // while the area has tabs (popout aside — the standalone window owns it,
  // U6) and `visible` is the OPEN fact (collapsed folds the pane to zero).
  const areaOpen = hasArea && !area?.info.collapsed && !area?.info.popout
  const paneMounted = hasArea && !area?.info.popout
  const sync = useBrowserAreaSync({ currentSessionId: SESSION_ID, activeWorkspaceId: WORKSPACE, remoteWorkspaceId: null })

  // U6 / BROWSER-08: the narrow-layout signal is the shell CONTAINER width,
  // measured the same way AppShell measures its shell (AppShell's
  // useContainerWidth). Resizing the fixture window below 768px flips this,
  // which drives the PRODUCTION follow hook below.
  const [shellWidth, setShellWidth] = useState(0)
  useEffect(() => {
    const el = shellRef.current
    if (!el) return
    const measure = () => setShellWidth(el.clientWidth)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    window.addEventListener('resize', measure)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [])
  const isAutoCompact = shellWidth > 0 && shellWidth < 768
  useBrowserAreaNarrowLayout({
    isAutoCompact,
    currentSessionId: SESSION_ID,
    activeWorkspaceId: WORKSPACE,
    remoteWorkspaceId: null,
    sync,
  })
  // r1 m6: the surviving browserPane event surface — fills the instance
  // mirror (nav row loading / back / forward) exactly like the always-mounted
  // AppShell layer does.
  useBrowserPaneEvents({
    currentSessionId: SESSION_ID,
    activeWorkspaceId: WORKSPACE,
    remoteWorkspaceId: null,
    onSelectSession: () => {},
  })

  // U8 r2 (review B-M3): the sandbox-viewer surface — the production
  // useLinkInterceptor + FilePreviewPane, exactly what App mounts, so a
  // FILE_FALLBACK opened viewer is the REAL product surface.
  const linkInterceptor = useLinkInterceptor({
    openFileExternal: async (path) => { await window.electronAPI.openFile(path) },
    openUrl: async (url) => { await window.electronAPI.openUrl(url) },
    showInFolder: async () => {},
    readFile: (path) => window.electronAPI.readFile(path),
    readFileDataUrl: (path) => window.electronAPI.readFileDataUrl(path),
    readFileBinary: (path) => window.electronAPI.readFileBinary(path),
    sessionId: () => SESSION_ID,
  })
  // U8 r2 (review B-M3): the SHARED production FILE_FALLBACK consumer — the
  // same hook App's always-mounted layer mounts (sensitive → toast only;
  // outside-scope → sandbox viewer + toast; missing / invalid-path → the
  // viewer's error face). The recording listener below stays for
  // `window.__harness.fileFallbacks()`.
  useFileFallback({
    sessionId: SESSION_ID,
    activeWorkspaceId: WORKSPACE,
    remoteWorkspaceId: null,
    openInSandboxViewer: linkInterceptor.handleOpenFile,
    t: (key, options) => i18n.t(key, options),
  })
  // U8 r2: the conversation FILE-link path uses the SAME shared combination
  // App mounts (opened ends the flow; a 'preview' outcome runs the caller's
  // preview path = the interceptor's sandbox viewer).
  const openChatFileLink = useMemo(() => createChatFileLinkOpener({
    getSessionId: () => SESSION_ID,
    onPreview: (path) => linkInterceptor.handleOpenFile(path),
  }), [linkInterceptor])

  // D3/D8 switch target — the same registration AppShell does in production.
  useEffect(() => {
    void sync.setActiveSession(SESSION_ID)
  }, [sync])

  // U8b: record the sandbox-viewer fallback broadcasts (production channel).
  useEffect(() => {
    const off = window.electronAPI.browserArea.onFileFallback((payload: unknown) => {
      fileFallbacks.push({ ...(payload as Record<string, unknown>), at: new Date().toISOString() })
    })
    return off
  }, [])

  useEffect(() => {
    window.__harness = {
      ready: true,
      // U9 (BROWSER-13): switch the host page's i18n (the Main-side language
      // rides electronAPI.changeLanguage — the scenario calls both).
      setLanguage: (lang: string) => { void i18n.changeLanguage(lang) },
      openLink: (url: string) => openChatLink(url),
      // U8b: the conversation FILE-link path (shared chat-link file split) —
      // resolves 'opened' (a file tab shows the file) or 'preview' (fallback).
      openFileLink: (path: string) => openChatFileLink(path),
      fileFallbacks: () => fileFallbacks.map(f => ({ ...f })),
      // U8 r2 (review B-M3): the PRODUCT fallback consumer's surfaces, read
      // live from the DOM — the sandbox viewer the consumer opened and the
      // sonner toasts it raised (scenario asserts these, not the recording).
      // Toast matching resolves the product i18n string in the page (the
      // host runs zh-Hans) so the check is language-neutral.
      sandboxViewer: () => {
        const toasts = Array.from(document.querySelectorAll('[data-sonner-toast]')).map(el => el.textContent ?? '')
        const toastMatch = (key: string) => toasts.some(text => text.includes(String(i18n.t(key))))
        return {
          present: Boolean(document.querySelector('[data-testid="file-preview-pane"]')),
          toasts,
          outsideScopeToast: toastMatch('browserArea.fileFallback.outsideScope'),
          sensitiveToast: toastMatch('browserArea.fileFallback.sensitive'),
        }
      },
      closeSandboxViewer: () => { linkInterceptor.closePreview(); return true },
      // U5 (BROWSER-09): the assistant-generation path — the SAME CustomEvent
      // GenUiAppCard's canvas entry dispatches, so the bridge route under
      // test is exactly the production one.
      openCanvas: () => {
        const detail: GenUiAppCanvasOpenRequest = { sessionId: SESSION_ID, ...CANVAS_APP() }
        window.dispatchEvent(new CustomEvent(GENUI_APP_CANVAS_OPEN_EVENT, { detail }))
        return true
      },
      // U9: the bridge's `craft:close-genui-canvas` listener is gone (no
      // product dispatcher after U7 — U5 review Minor 4). Cleanup drives the
      // production RPC the listener used to call, same closeTab path.
      // POO-341: the tab id is per app now (`canvas:<sessionId>:<appId>`).
      closeCanvas: () => {
        void window.electronAPI?.browserArea?.closeTab({ sessionId: SESSION_ID, tabId: browserAreaCanvasTabId(SESSION_ID, CANVAS_APP().appId) }).catch(() => {})
        return true
      },
      canvasDom: () => ({
        // The old 「画布 | 浏览器」switch strip must be gone (Spec D10).
        switchStrip: Boolean(document.querySelector('[data-testid="right-pane-tabs"]')),
        slot: Boolean(document.querySelector('[data-testid="browser-area-content-canvas"]')),
        carrier: Boolean(document.querySelector('[data-testid="native-canvas-surface"]')),
        address: document.querySelector('[data-testid="browser-area-address-readonly"]')?.textContent ?? null,
        version: document.querySelector('[data-testid="browser-area-canvas-version"]')?.textContent ?? null,
        menu: Boolean(document.querySelector('[data-testid="browser-area-canvas-menu"]')),
        // POO-341: the four ⋯ menu items, by test id.
        menuItems: ['refresh', 'save-device', 'save-space', 'back-to-chat'].map((suffix) =>
          Boolean(document.querySelector(`[data-testid="browser-area-canvas-menu-${suffix}"]`)),
        ),
        // POO-341 r2: any canvas ⋯ menu item OUTSIDE the four known entries —
        // the menu must have NO fifth item. (The trigger carries
        // `browser-area-canvas-menu` without the trailing dash, so the prefix
        // match below sees items only.)
        menuExtras: Array.from(document.querySelectorAll('[data-testid^="browser-area-canvas-menu-"]'))
          .map((el) => el.getAttribute('data-testid') ?? '')
          .filter((id) => ![
            'browser-area-canvas-menu-refresh',
            'browser-area-canvas-menu-save-device',
            'browser-area-canvas-menu-save-space',
            'browser-area-canvas-menu-back-to-chat',
          ].includes(id)),
      }),
      pinCalls: () => pinCalls.map(c => ({ ...c })),
      // Spec D5: collapse / expand through the PRODUCTION entry button.
      clickEntry: () => {
        const button = (document.querySelector('[data-testid="browser-area-entry-toggle"]') ??
          document.querySelector('[data-testid="browser-area-entry-popout"]')) as HTMLButtonElement | null
        button?.click()
        return Boolean(button)
      },
      entryPresent: () => Boolean(document.querySelector('[data-testid="browser-area-entry-toggle"]') || document.querySelector('[data-testid="browser-area-entry-popout"]')),
      // POO-198 regression aid: paint an opaque DOM overlay over the whole
      // window so the pane's probe points hit it.
      coverPane: (on: boolean) => {
        let cover = document.getElementById('poo265-pane-cover') as HTMLDivElement | null
        if (on && !cover) {
          cover = document.createElement('div')
          cover.id = 'poo265-pane-cover'
          cover.style.cssText = 'position:fixed;inset:0;z-index:9999;background:rgb(250,250,251);'
          document.body.appendChild(cover)
        } else if (!on && cover) {
          cover.remove()
        }
        return true
      },
      // m4/N4: scenario isolation — clear the conversation input and any
      // lingering toasts between scenarios (the area mirror clears itself via
      // the REMOVED broadcasts that follow Main's destroyAll).
      reset: () => {
        if (inputRef.current) inputRef.current.value = ''
        toast.dismiss()
        fileFallbacks.length = 0
        const cover = document.getElementById('poo265-pane-cover')
        if (cover) cover.remove()
      },
      state: () => ({
        hasArea,
        collapsed: area?.info.collapsed ?? null,
        popout: area?.info.popout ?? null,
        // U6 / BROWSER-08: the narrow-layout signal (shell container width).
        compact: isAutoCompact,
        shellWidth,
        activeTabId: area?.info.activeTabId ?? null,
        tabs: area?.info.tabs.map(tab => ({ id: tab.id, kind: tab.kind, role: tab.role, url: tab.url, title: tab.title, app: tab.app ?? null })) ?? [],
        entry: {
          toggle: Boolean(document.querySelector('[data-testid="browser-area-entry-toggle"]')),
          popout: Boolean(document.querySelector('[data-testid="browser-area-entry-popout"]')),
          // The Spec D5 pressed fact (BROWSER-04's name now asserts it).
          pressed: document.querySelector('[data-testid="browser-area-entry-toggle"]')?.getAttribute('aria-pressed') === 'true',
        },
        // BROWSER-03: the input toolbar must carry NO browser entry while the
        // right pane is empty (ToolbarStatusSlot renders nothing then).
        toolbarButtons: document.querySelectorAll('[data-testid="input-toolbar-slot"] button').length,
        // r1 m6: the INSTANCE mirror is LIVE here (useBrowserPaneEvents) —
        // assertions that the toolbar stays empty while it is non-empty are
        // real routing assertions, not vacuous ones.
        mirrorInstances: mirrorInstances.size,
        // The nav row's control state (language-neutral: counts of disabled
        // buttons, plus the mirror-driven states of the FIRST TWO buttons —
        // BrowserControls composes back / forward as the row's first two
        // buttons (packages/ui BrowserControls.tsx: back, forward, reload,
        // [input], trailing content), so per-control states are readable by
        // position without assuming a language).
        navRow: (() => {
          const row = document.querySelector('[data-testid="browser-area-nav-row"]')
          if (!row) return null
          const buttons = Array.from(row.querySelectorAll('button')) as HTMLButtonElement[]
          return {
            buttons: buttons.length,
            disabled: buttons.filter(b => b.disabled).length,
            backDisabled: buttons[0]?.disabled ?? null,
            forwardDisabled: buttons[1]?.disabled ?? null,
          }
        })(),
      }),
    }
    setReady(true)
  }, [openChatLink, openChatFileLink, hasArea, area, mirrorInstances, isAutoCompact, shellWidth])

  const openFixture = (path: string) => (e: React.MouseEvent) => {
    e.preventDefault()
    void openChatLink(`${window.__poo265FixtureBase ?? ''}${path}`)
  }

  // U8b: a conversation FILE link — the workspace-local fixture file through
  // the shared file split (browserArea.openFile), same as the product's
  // markdown file links.
  const openWorkspaceFile = (relative: string) => (e: React.MouseEvent) => {
    e.preventDefault()
    void openChatFileLink(`${window.__poo265Workspace ?? ''}/${relative}`)
  }

  const entry = (
    <BrowserAreaEntry
      hasArea={hasArea}
      collapsed={area?.info.collapsed ?? false}
      popout={area ? area.info.popout != null : null}
      agentControlActive={agentControlOperating(area?.agentControl)}
      narrow={isAutoCompact}
      onToggle={() => {
        if (!area) return
        // r1 (review M2): mirrors AppShell — NARROW expands by popping the
        // area out MANUALLY (there is no pane to expand into), collapse cleared.
        if (isAutoCompact) {
          void sync.setCollapsed(SESSION_ID, false)
          void sync.popOut(SESSION_ID, true)
          return
        }
        void sync.setCollapsed(SESSION_ID, !area.info.collapsed)
      }}
      onReturn={() => {
        // U6 (Spec D5/D6): 「在独立窗口中 · 放回主窗口」 — the area moves back to the pane.
        void sync.returnToSidebar(SESSION_ID)
      }}
      onFocusPopout={() => {
        // r1 (review M2): narrow chip = MANUAL pop-out (an AUTO carrier
        // upgrades + focuses; widening will not return it) — same as AppShell.
        if (isAutoCompact) {
          void sync.setCollapsed(SESSION_ID, false)
          void sync.popOut(SESSION_ID, true)
          return
        }
        void sync.focusPopout(SESSION_ID)
      }}
    />
  )

  return (
    <AppShellContext.Provider value={fixtureContext}>
      <TabShellContext.Provider value={tabShellStub}>
      {/* U5: the canvas + pin bridges run under the recording TabShell stub. */}
      <GenUiCanvasBridge onPresented={() => {}} />
      <GenUiAppPinBridge />
      <div style={{ height: '100vh', display: 'flex', flexDirection: 'column' }}>
        <PanelHeader
          title="POO-265 夹具会话"
          rightSidebarButton={entry}
          paddingLeft="16px"
        />
        <div ref={shellRef} style={{ flex: 1, minHeight: 0, display: 'flex' }}>
          <main style={{ flex: 1, minWidth: 0, padding: 24, display: 'flex', flexDirection: 'column', gap: 16 }}>
            <h1 style={{ fontSize: 20 }}>会话对话区（夹具）</h1>
            <p style={{ color: 'var(--muted-foreground)' }}>点下面的链接会走 browserArea.openUrl 打开当前对话的网页标签。</p>
            <div data-testid="conversation-links" style={{ display: 'flex', flexDirection: 'column', gap: 8, alignItems: 'flex-start' }}>
              <a href="#" data-testid="link-browser" onClick={openFixture('/links.html')}>打开网页夹具：多链接页</a>
              <a href="#" data-testid="link-form" onClick={openFixture('/form.html')}>打开表单页</a>
              <a href="#" data-testid="link-find" onClick={openFixture('/find.html')}>打开可查找页</a>
              <a href="#" data-testid="link-occlusion" onClick={openFixture('/occlusion.html')}>打开遮挡页</a>
              <a href="#" data-testid="link-file-index" onClick={openWorkspaceFile('fixtures/local-html/index.html')}>打开文件：本地夹具首页（文件链接）</a>
              <a href="#" data-testid="link-file-page-a" onClick={openWorkspaceFile('fixtures/local-html/page-a.html')}>打开文件：page-a（文件链接）</a>
            </div>
            <div style={{ position: 'relative', maxWidth: 420, height: 40 }} data-testid="input-toolbar-slot">
              <ToolbarStatusSlot showEscapeOverlay={false} showEscHint={false} sessionId={SESSION_ID} />
              <input
                ref={inputRef}
                data-testid="conversation-input"
                placeholder="输入框（夹具）"
                style={{ width: '100%', height: '100%', padding: '8px 12px', borderRadius: 8, border: '1px solid var(--border)', background: 'transparent', color: 'var(--foreground)' }}
              />
            </div>
          </main>
          {paneMounted && (
            <RightSidebarPane
              layoutKey={rightPaneLayoutKey(WORKSPACE, SESSION_ID)}
              getLayoutRect={() => shellRef.current?.getBoundingClientRect() ?? null}
              currentSessionId={SESSION_ID}
              activeWorkspaceId={WORKSPACE}
              remoteWorkspaceId={null}
              visible={areaOpen}
            />
          )}
        </div>
        <aside data-testid="harness-store-state" style={{ display: 'none' }}>{JSON.stringify({ ready, hasArea })}</aside>
        {/* U8 r2 (review B-M3): the sandbox viewer the shared FILE_FALLBACK
            consumer opens into — the production FilePreviewPane. */}
        {linkInterceptor.previewState && (
          <div data-testid="harness-sandbox-viewer" style={{ position: 'fixed', inset: 0, zIndex: 9998, background: 'var(--background, #fff)' }}>
            <FilePreviewPane
              key={linkInterceptor.previewState.filePath}
              state={linkInterceptor.previewState}
              onClose={linkInterceptor.hidePreview}
              onRetry={() => linkInterceptor.handleOpenFile(linkInterceptor.previewState!.filePath)}
              loadDataUrl={linkInterceptor.readFileDataUrl}
              loadPdfData={linkInterceptor.readFileBinary}
              isDark={false}
            />
          </div>
        )}
        <Toaster position="bottom-right" />
      </div>
      </TabShellContext.Provider>
    </AppShellContext.Provider>
  )
}

createRoot(document.getElementById('root')!).render(
  <Provider>
    <TooltipProvider>
      <PlatformProvider actions={{ onOpenFileExternal: () => {}, onRevealInFinder: () => {} }}><Harness /></PlatformProvider>
    </TooltipProvider>
  </Provider>,
)
