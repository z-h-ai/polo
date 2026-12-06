/**
 * product-closure U11/U12 host page — adapted to the POO-265 area renderer
 * (U9): useSidebarBrowserSync and rightPaneTabAtom were retired by U4b, and
 * the U11 download toast moved into `useBrowserPaneEvents` (the surviving
 * production surface), so the fixture mounts that instead. RightSidebarPane
 * no longer hosts a legacy-instance slot (the area replaced it), and no U11/
 * U12 check reads the pane, so the fixture drops it. The legacy
 * `browserPane.create/embed/destroyAll` helpers stay — the legacy instance
 * chain is deliberately untouched by POO-265 (decision M).
 */
import React, { useCallback, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Provider, useAtomValue, useSetAtom, useStore } from 'jotai'
import { Toaster } from 'sonner'
import { setupI18n } from '@polo-ai/shared/i18n'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import { TooltipProvider } from '@polo-ai/ui'
import '@/index.css'
import {
  sidebarBrowserInstanceIdAtom,
  sidebarBrowserOpenAtom,
} from '@/atoms/sidebar-browser'
import { useBrowserPaneEvents } from '@/hooks/use-browser-pane-events'

await setupI18n([initReactI18next])
await i18n.changeLanguage('zh-Hans')

const SESSION_ID = 'sess-a'
const WORKSPACE = 'ws-a'

function Harness() {
  const store = useStore()
  const openSlot = useSetAtom(sidebarBrowserOpenAtom)
  const sidebarOpen = useAtomValue(sidebarBrowserOpenAtom)
  const [ready, setReady] = useState(false)
  const onSelectSession = useCallback((_sessionId: string) => {}, [])
  useBrowserPaneEvents({
    currentSessionId: SESSION_ID,
    activeWorkspaceId: WORKSPACE,
    remoteWorkspaceId: null,
    onSelectSession,
  })

  useEffect(() => {
    const w = window as unknown as Record<string, unknown>
    w.__pc = {
      ready: true,
      open: () => ({
        open: store.get(sidebarBrowserOpenAtom),
        instanceId: store.get(sidebarBrowserInstanceIdAtom),
      }),
      openBrowser: async () => {
        const api = (window as unknown as { electronAPI: { browserPane: Record<string, (...a: unknown[]) => Promise<unknown>> } }).electronAPI.browserPane
        const id = (await api.create({ show: false, bindToSessionId: SESSION_ID })) as string
        store.set(sidebarBrowserInstanceIdAtom, id)
        store.set(sidebarBrowserOpenAtom, true)
        await api.embed(id)
        return id
      },
      destroyAll: async () => {
        await (window as unknown as { electronAPI: { browserPaneDestroyAll: () => Promise<void> } }).electronAPI.browserPaneDestroyAll()
      },
    }
    setReady(true)
  }, [openSlot, store])

  return (
    <div style={{ height: '100vh', display: 'flex', flexDirection: 'column' }}>
      <header style={{ height: 48, display: 'flex', alignItems: 'center', padding: '0 16px', borderBottom: '1px solid var(--border)' }}>
        <span data-testid="pc-open-state">{String(ready && sidebarOpen)}</span>
        <span style={{ marginLeft: 12, color: 'var(--muted-foreground)' }}>product-closure harness · ws-a / sess-a</span>
      </header>
      <div style={{ flex: 1, minHeight: 0, display: 'flex' }}>
        <main style={{ flex: 1, minWidth: 0, padding: 24 }}>
          <h1>会话工作区</h1>
          <p>下载 toast 与登出销毁钉子的宿主页面。</p>
        </main>
      </div>
      <Toaster position="bottom-right" visibleToasts={4} />
    </div>
  )
}

createRoot(document.getElementById('root')!).render(
  <Provider>
    <TooltipProvider>
      <Harness />
    </TooltipProvider>
  </Provider>,
)
