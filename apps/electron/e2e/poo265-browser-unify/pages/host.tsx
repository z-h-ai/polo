/**
 * POO-265 unified-browser harness host page: renders TODAY's right sidebar
 * (production RightSidebarPane) with production styles over the fixture IPC,
 * plus a minimal conversation area — a column of clickable links (each goes
 * through the production open-browser-link path, i.e. create + focus → Main
 * OPEN_REQUESTED → useSidebarBrowserSync embeds) and an input box. No
 * canvas / file-preview surface yet; later units (U4b, U5, U6…) extend this
 * page alongside their scenarios.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Provider, useAtomValue, useSetAtom, useStore } from 'jotai'
import { setupI18n } from '@polo-ai/shared/i18n'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import { Toaster, toast } from 'sonner'
import { TooltipProvider, PlatformProvider } from '@polo-ai/ui'
import '@/index.css'
import {
  rightPaneTabAtom,
  sidebarBrowserInstanceIdAtom,
  sidebarBrowserOpenAtom,
} from '@/atoms/sidebar-browser'
import { useSidebarBrowserSync } from '@/hooks/use-sidebar-browser-sync'
import { openBrowserLink } from '@/lib/open-browser-link'
import { RightSidebarPane } from '@/components/app-shell/RightSidebarPane'

await setupI18n([initReactI18next])
await i18n.changeLanguage('zh-Hans')

const SESSION_ID = 'sess-a'
const WORKSPACE = 'ws-a'

declare global {
  interface Window {
    __poo265FixtureBase?: string
    __harness?: Record<string, unknown>
    // window.electronAPI is already declared as ElectronAPI by the production
    // types (apps/electron/src/shared/types.ts) — redeclaring it here with a
    // loose shape breaks that global augmentation.
  }
}

function Harness() {
  const store = useStore()
  const openSlot = useSetAtom(sidebarBrowserOpenAtom)
  const sidebarOpen = useAtomValue(sidebarBrowserOpenAtom)
  const instanceId = useAtomValue(sidebarBrowserInstanceIdAtom)
  const tab = useAtomValue(rightPaneTabAtom)
  const [ready, setReady] = useState(false)
  const shellRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const onSelectSession = useCallback((_sessionId: string) => {}, [])

  // Production chat-link open path (open-browser-link): create + focus →
  // Main OPEN_REQUESTED → the sync hook below embeds into the right pane.
  // m1: returns the promise so scenarios can await it and surface errors —
  // a void return made `await openLink(...)` resolve before anything happened.
  const openLink = useCallback((url: string): Promise<void> => {
    const api = window.electronAPI?.browserPane
    if (!api) return Promise.resolve()
    return openBrowserLink(api, url, { sessionId: SESSION_ID, isScopeCurrent: () => true })
  }, [])

  // The production sidebar sync: owns OPEN_REQUESTED / state / removed /
  // picker / download reactions for the right pane.
  useSidebarBrowserSync({
    onBrowserPresented: () => {},
    currentSessionId: SESSION_ID,
    activeWorkspaceId: WORKSPACE,
    remoteWorkspaceId: null,
    onSelectSession,
  })

  useEffect(() => {
    const api = window.electronAPI!.browserPane
    window.__harness = {
      ready: true,
      openLink,
      hide: () => openSlot(false),
      show: () => openSlot(true),
      // m4/N4: scenario isolation — reset the host-page atoms, the
      // conversation input and any lingering toasts to their defaults between
      // scenarios (Main calls this after destroyAll). Done in place instead of
      // reloading the page: a reload would drop window globals the harness
      // set (__poo265FixtureBase) and briefly tear down __harness itself.
      reset: () => {
        store.set(sidebarBrowserOpenAtom, false)
        store.set(sidebarBrowserInstanceIdAtom, null)
        store.set(rightPaneTabAtom, 'canvas')
        if (inputRef.current) inputRef.current.value = ''
        toast.dismiss()
      },
      destroyBrowser: (id: string) => api.destroy(id),
      state: () => ({
        open: store.get(sidebarBrowserOpenAtom),
        instanceId: store.get(sidebarBrowserInstanceIdAtom),
        tab: store.get(rightPaneTabAtom),
      }),
    }
    setReady(true)
  }, [openSlot, store, openLink])

  const openFixture = (path: string) => (e: React.MouseEvent) => {
    e.preventDefault()
    openLink(`${window.__poo265FixtureBase ?? ''}${path}`)
  }

  return (
    <div style={{ height: '100vh', display: 'flex', flexDirection: 'column' }}>
      <header style={{ height: 48, display: 'flex', alignItems: 'center', padding: '0 16px', borderBottom: '1px solid var(--border)' }}>
        <span style={{ color: 'var(--muted-foreground)' }}>POO-265 unified browser harness · {WORKSPACE} / {SESSION_ID}</span>
      </header>
      <div ref={shellRef} style={{ flex: 1, minHeight: 0, display: 'flex' }}>
        <main style={{ flex: 1, minWidth: 0, padding: 24, display: 'flex', flexDirection: 'column', gap: 16 }}>
          <h1 style={{ fontSize: 20 }}>会话对话区（夹具）</h1>
          <p style={{ color: 'var(--muted-foreground)' }}>点下面的链接会走生产 open-browser-link → OPEN_REQUESTED 路径打开网页标签。</p>
          <div data-testid="conversation-links" style={{ display: 'flex', flexDirection: 'column', gap: 8, alignItems: 'flex-start' }}>
            <a href="#" data-testid="link-browser" onClick={openFixture('/links.html')}>打开网页夹具：多链接页</a>
            <a href="#" data-testid="link-local-html" onClick={openFixture('/local-html/index.html')}>打开本地 HTML：首页</a>
            <a href="#" data-testid="link-form" onClick={openFixture('/form.html')}>打开表单页</a>
          </div>
          <input
            ref={inputRef}
            data-testid="conversation-input"
            placeholder="输入框（夹具）"
            style={{ maxWidth: 420, padding: '8px 12px', borderRadius: 8, border: '1px solid var(--border)', background: 'transparent', color: 'var(--foreground)' }}
          />
        </main>
        <RightSidebarPane
          layoutKey="sidebar-browser-only"
          visible={sidebarOpen}
          filePreviewVisible={false}
          filePreview={null}
          canvasSessionId={SESSION_ID}
          canvasApp={null}
          getLayoutRect={() => shellRef.current?.getBoundingClientRect() ?? null}
          currentSessionId={SESSION_ID}
          activeWorkspaceId={WORKSPACE}
          remoteWorkspaceId={null}
          onSelectSession={onSelectSession}
          onTerminate={async () => {}}
        />
        <aside style={{ width: 0, overflow: 'hidden' }} data-testid="sidebar-open-state">{String(ready && sidebarOpen)}</aside>
      </div>
      <aside data-testid="harness-store-state" style={{ display: 'none' }}>{JSON.stringify({ ready, sidebarOpen, instanceId, tab })}</aside>
      <Toaster position="bottom-right" />
    </div>
  )
}

createRoot(document.getElementById('root')!).render(
  <Provider>
    <TooltipProvider>
      <PlatformProvider actions={{ onOpenFileExternal: () => {}, onRevealInFinder: () => {} }}><Harness /></PlatformProvider>
    </TooltipProvider>
  </Provider>,
)
