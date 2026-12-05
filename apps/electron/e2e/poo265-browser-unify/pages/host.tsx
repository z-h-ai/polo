/**
 * POO-265 unified-browser harness host page (U4b): the production surfaces
 * BROWSER-01/03/04/05/12 exercise, mounted over the fixture IPC exactly like
 * poo159's fixture-adapter pattern:
 * - the conversation-header entry: production `PanelHeader` +
 *   `BrowserAreaEntry` (Spec D5 three states, mirror-driven);
 * - the input-toolbar slot: production `ToolbarStatusSlot` (BROWSER-03's scan
 *   scope — no entry while the right pane is empty);
 * - the right pane: production `RightSidebarPane` over the U4a area
 *   components + the U2 mirror (`useBrowserAreaSync` fills the atoms);
 * - the conversation links go through the desktop URL routing the same way
 *   App.tsx does: http(s) → `browserArea.openUrl` (never the legacy
 *   create/focus path — that retired with the old sidebar chain).
 * No canvas / file-preview surface (U5/U8 extend this page).
 */
import React, { useCallback, useEffect, useRef, useState } from 'react'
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
import {
  agentControlOperating,
  browserAreaMirrorsAtom,
  resolveSessionArea,
} from '@/atoms/browser-area'
import { AppShellContext, type AppShellContextType } from '@/context/AppShellContext'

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

/** Minimal AppShellContext for the production header/toolbar surfaces (the
 * components read only these members). */
const fixtureContext = {
  activeWorkspaceId: WORKSPACE,
  workspaces: [{ id: WORKSPACE, name: 'ws-a', remoteServer: null }],
  isCompactMode: false,
  isFramelessProjectTab: false,
} as unknown as AppShellContextType

function Harness() {
  const store = useStore()
  const [ready, setReady] = useState(false)
  const shellRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const mirrors = useAtomValue(browserAreaMirrorsAtom)
  const area = resolveSessionArea(mirrors, SESSION_ID, WORKSPACE, null)
  const hasArea = Boolean(area && area.info.tabs.length > 0)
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

  // D3/D8 switch target — the same registration AppShell does in production.
  useEffect(() => {
    void sync.setActiveSession(SESSION_ID)
  }, [sync])

  // The desktop chat-link path (App.tsx openUrl): http(s) → browserArea.openUrl.
  const openLink = useCallback((url: string): Promise<unknown> => {
    const api = window.electronAPI?.browserArea
    if (!api) return Promise.resolve()
    return api.openUrl({ sessionId: SESSION_ID, url })
  }, [])

  useEffect(() => {
    window.__harness = {
      ready: true,
      openLink,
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
        tabs: area?.info.tabs.map(tab => ({ id: tab.id, kind: tab.kind, role: tab.role, url: tab.url, title: tab.title })) ?? [],
        entry: {
          toggle: Boolean(document.querySelector('[data-testid="browser-area-entry-toggle"]')),
          popout: Boolean(document.querySelector('[data-testid="browser-area-entry-popout"]')),
        },
        // BROWSER-03: the input toolbar must carry NO browser entry while the
        // right pane is empty (ToolbarStatusSlot renders nothing then).
        toolbarButtons: document.querySelectorAll('[data-testid="input-toolbar-slot"] button').length,
      }),
    }
    setReady(true)
  }, [openLink, hasArea, area, isAutoCompact, shellWidth])

  const openFixture = (path: string) => (e: React.MouseEvent) => {
    e.preventDefault()
    void openLink(`${window.__poo265FixtureBase ?? ''}${path}`)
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
        void sync.setCollapsed(SESSION_ID, !area.info.collapsed)
      }}
      onReturn={() => {
        // U6 (Spec D5/D6): 「独立窗口中 · 收回」 — the area moves back to the pane.
        void sync.returnToSidebar(SESSION_ID)
      }}
      onFocusPopout={() => {
        // U6 (Spec D5 narrow chip): raise the carrier.
        void sync.focusPopout(SESSION_ID)
      }}
    />
  )

  return (
    <AppShellContext.Provider value={fixtureContext}>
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
          <RightSidebarPane
            layoutKey={`${WORKSPACE}:${SESSION_ID}`}
            canvasSessionId={SESSION_ID}
            canvasApp={null}
            getLayoutRect={() => shellRef.current?.getBoundingClientRect() ?? null}
            currentSessionId={SESSION_ID}
            activeWorkspaceId={WORKSPACE}
            remoteWorkspaceId={null}
          />
        </div>
        <aside data-testid="harness-store-state" style={{ display: 'none' }}>{JSON.stringify({ ready, hasArea })}</aside>
        <Toaster position="bottom-right" />
      </div>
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
