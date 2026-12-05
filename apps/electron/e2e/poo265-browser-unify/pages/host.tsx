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
import { useBrowserPaneEvents } from '@/hooks/use-browser-pane-events'
import {
  agentControlOperating,
  browserAreaMirrorsAtom,
  resolveSessionArea,
} from '@/atoms/browser-area'
import { browserInstancesMapAtom } from '@/atoms/browser-pane'
import { rightPaneLayoutKey } from '@/atoms/canvas-pane'
import { createChatLinkOpener } from '@/lib/chat-link-routing'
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

// r1 M5: the conversation links use the SAME production opener App.tsx
// mounts (desktop split + the `browserArea.openUrl.failed` toast). The host
// has a single fixture conversation and no legacy surface.
const openChatLink = createChatLinkOpener({
  getSessionId: () => SESSION_ID,
  t: (key, options) => i18n.t(key, options),
})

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
  const mirrorInstances = useAtomValue(browserInstancesMapAtom)
  const area = resolveSessionArea(mirrors, SESSION_ID, WORKSPACE, null)
  const hasArea = Boolean(area && area.info.tabs.length > 0)
  // AppShell's derived facts, replicated for the mount rule: the pane mounts
  // while the area has tabs (popout aside — the standalone window owns it,
  // U6) and `visible` is the OPEN fact (collapsed folds the pane to zero).
  const areaOpen = hasArea && !area?.info.collapsed && !area?.info.popout
  const paneMounted = hasArea && !area?.info.popout
  const sync = useBrowserAreaSync({ currentSessionId: SESSION_ID, activeWorkspaceId: WORKSPACE, remoteWorkspaceId: null })

  // r1 m6: the surviving browserPane event surface — fills the instance
  // mirror (nav row loading / back / forward) exactly like the always-mounted
  // AppShell layer does.
  useBrowserPaneEvents({
    currentSessionId: SESSION_ID,
    activeWorkspaceId: WORKSPACE,
    remoteWorkspaceId: null,
    onSelectSession: () => {},
  })

  // D3/D8 switch target — the same registration AppShell does in production.
  useEffect(() => {
    void sync.setActiveSession(SESSION_ID)
  }, [sync])

  useEffect(() => {
    window.__harness = {
      ready: true,
      openLink: (url: string) => openChatLink(url),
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
        activeTabId: area?.info.activeTabId ?? null,
        tabs: area?.info.tabs.map(tab => ({ id: tab.id, kind: tab.kind, role: tab.role, url: tab.url, title: tab.title })) ?? [],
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
        // buttons — a fresh page has back+forward disabled by the mirror).
        navRow: (() => {
          const row = document.querySelector('[data-testid="browser-area-nav-row"]')
          if (!row) return null
          const buttons = Array.from(row.querySelectorAll('button')) as HTMLButtonElement[]
          return { buttons: buttons.length, disabled: buttons.filter(b => b.disabled).length }
        })(),
      }),
    }
    setReady(true)
  }, [openChatLink, hasArea, area, mirrorInstances])

  const openFixture = (path: string) => (e: React.MouseEvent) => {
    e.preventDefault()
    void openChatLink(`${window.__poo265FixtureBase ?? ''}${path}`)
  }

  const entry = (
    <BrowserAreaEntry
      hasArea={hasArea}
      collapsed={area?.info.collapsed ?? false}
      popout={area?.info.popout ?? null}
      agentControlActive={agentControlOperating(area?.agentControl)}
      narrow={false}
      onToggle={() => {
        if (!area) return
        void sync.setCollapsed(SESSION_ID, !area.info.collapsed)
      }}
      onReturn={() => { /* U6 wires returnToSidebar */ }}
      onFocusPopout={() => { /* U6 wires focusPopout */ }}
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
          {paneMounted && (
            <RightSidebarPane
              layoutKey={rightPaneLayoutKey(WORKSPACE, SESSION_ID)}
              canvasSessionId={SESSION_ID}
              canvasApp={null}
              getLayoutRect={() => shellRef.current?.getBoundingClientRect() ?? null}
              currentSessionId={SESSION_ID}
              activeWorkspaceId={WORKSPACE}
              remoteWorkspaceId={null}
              visible={areaOpen}
            />
          )}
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
