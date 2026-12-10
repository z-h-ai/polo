/**
 * POO-304 file preview harness host page: the production surfaces the
 * scenarios exercise, mounted over the fixture IPC exactly like the POO-265
 * harness host:
 * - the conversation-header entry: production `PanelHeader` + `BrowserAreaEntry`;
 * - the right pane: production `RightSidebarPane` over the U4a area
 *   components + the file-tab contents (office viewers, project file tab,
 *   status faces), filled by the production mirror hook `useBrowserAreaSync`;
 * - the instance mirror (`useBrowserPaneEvents`) + the narrow-layout hook
 *   (`useBrowserAreaNarrowLayout` — TAB-04's popout driver);
 * - the conversation links go through the SHARED production openers
 *   (`lib/chat-link-routing`): `openLink` (URLs) and `openFileLink` (files);
 * - the FILE_FALLBACK consumer (production `useFileFallback` + the sandbox
 *   viewer `FilePreviewPane`) — LINK-03's fallback face;
 * - POO-304 (REF): the 「参考了」 row — production `ProjectReferencesRow`
 *   rendering the items the PRODUCTION parser `parseProjectRefs` extracts
 *   from a PC_REFS_V1 trailing line; the asset click callback mirrors
 *   ChatPage's `handlePreviewProjectAsset` line-for-line (ChatPage.tsx:984),
 *   so the openFile wire carries the ref exactly like production.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Provider, useAtomValue, useStore } from 'jotai'
import { setupI18n } from '@polo-ai/shared/i18n'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import { Toaster, toast } from 'sonner'
import { TooltipProvider, PlatformProvider } from '@polo-ai/ui'
import { ProjectReferencesRow } from '@polo-ai/ui/chat'
// The exports map has no './chat/project-refs' subpath — import the parser
// from THIS worktree's sources (same module the package re-exports).
import { parseProjectRefs } from '../../../../../packages/ui/src/components/chat/project-refs'
import '@/index.css'
import { PanelHeader } from '@/components/app-shell/PanelHeader'
import { ToolbarStatusSlot } from '@/components/app-shell/input/ToolbarStatusSlot'
import { RightSidebarPane } from '@/components/app-shell/RightSidebarPane'
import { BrowserAreaEntry } from '@/components/browser/BrowserAreaEntry'
import { useBrowserAreaSync } from '@/hooks/use-browser-area-sync'
import { useBrowserAreaNarrowLayout } from '@/hooks/use-browser-area-narrow-layout'
import { useBrowserPaneEvents } from '@/hooks/use-browser-pane-events'
import { agentControlOperating, browserAreaMirrorsAtom, resolveSessionArea } from '@/atoms/browser-area'
import { browserInstancesMapAtom } from '@/atoms/browser-pane'
import { rightPaneLayoutKey } from '@/atoms/canvas-pane'
import { createChatFileLinkOpener, createChatLinkOpener } from '@/lib/chat-link-routing'
import { useLinkInterceptor } from '@/hooks/useLinkInterceptor'
import { useFileFallback } from '@/hooks/use-file-fallback'
import { FilePreviewPane } from '@/components/app-shell/FilePreviewPane'
import { AppShellContext, type AppShellContextType } from '@/context/AppShellContext'

await setupI18n([initReactI18next])
await i18n.changeLanguage('zh-Hans')

const SESSION_ID = 'sess-p304'
const WORKSPACE = 'ws-p304'

declare global {
  interface Window {
    __poo304Workspace?: string
    __harness?: Record<string, unknown>
  }
}

const openChatLink = createChatLinkOpener({
  getSessionId: () => SESSION_ID,
  t: (key, options) => i18n.t(key, options),
})

/** POO-304 (REF): the fixture conversation's project scope — ChatPage reads
 * it from the session record; the host pins the fixture identity. */
const projectScope = { productSpaceId: 'ps-apollo-01', projectId: 'pj-apollo-screen' }

/** POO-304 (REF): the fixture tool message whose PC_REFS_V1 trailing line the
 * PRODUCTION parser turns into the row's items. The four assets cover every
 * REF scenario (bound / >50 MB confirm / >100 MB sparse + delayed spinner). */
const REFS_TOOL_MESSAGE = {
  // parseProjectRefs only trusts COMPLETED tool messages (type/role 'tool').
  role: 'tool',
  type: 'tool',
  status: 'completed',
  toolName: 'project_context_search',
  content: '已检索项目文件。\nPC_REFS_V1 {"items":['
    + '{"kind":"asset","id":"as-p304-doc","version":3,"name":"设计文档.docx","layer":"fact","via":"search"},'
    + '{"kind":"asset","id":"as-p304-big","version":2,"name":"超大包.docx","layer":"material","via":"search"},'
    + '{"kind":"asset","id":"as-p304-huge","version":1,"name":"超大镜像.docx","layer":"material","via":"search"},'
    + '{"kind":"asset","id":"as-p304-slow","version":1,"name":"慢速文档.docx","layer":"fact","via":"search"}]}',
}
const refItems = parseProjectRefs([REFS_TOOL_MESSAGE])

/** POO-304 (U3/D12): mirrors ChatPage's `handlePreviewProjectAsset`
 * (ChatPage.tsx:984) line-for-line — the item carries refVersion + title and
 * the pinned fixture scope rides productSpaceId/projectId. */
function previewProjectAsset(assetId: string, item?: { version?: number | null; name?: string }): boolean {
  void window.electronAPI?.browserArea?.openFile?.({
    sessionId: SESSION_ID,
    ref: {
      type: 'project-file',
      id: assetId,
      ...(item?.version != null ? { version: item.version, refVersion: item.version } : { version: null }),
      ...(projectScope ? { productSpaceId: projectScope.productSpaceId, projectId: projectScope.projectId } : {}),
    },
    ...(item?.name ? { title: item.name } : {}),
  })?.catch((error) => {
    console.error('Failed to open the project file preview tab:', error)
  })
  return true
}

/** OS-action records (PlatformProvider callbacks) — TEXT-01 asserts the
 * 「用默认应用打开」 handoff through this; every action ALSO forwards to the
 * electron stub so the MAIN-side recorder sees it. */
const osActions: Array<{ action: string; target: string; at: string }> = []

/** FILE_FALLBACK broadcasts recorded for scenario assertions. */
const fileFallbacks: Array<Record<string, unknown>> = []

/** TEXT-01: a MutationObserver flags ANY `office-preview` appearance while
 * the text-version gate is expected — "never appeared" becomes a whole-run
 * fact, not a sampling artifact. */
let officePreviewSeenFlag = false
function armOfficePreviewWatch(): void {
  officePreviewSeenFlag = Boolean(document.querySelector('[data-testid="office-preview"]'))
  const observer = new MutationObserver(() => {
    if (document.querySelector('[data-testid="office-preview"]')) officePreviewSeenFlag = true
  })
  observer.observe(document.body, { subtree: true, childList: true })
}

/** Minimal AppShellContext for the production header/toolbar surfaces. */
const fixtureContext = {
  activeWorkspaceId: WORKSPACE,
  workspaces: [{ id: WORKSPACE, name: 'ws-p304', remoteServer: null }],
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
  const areaOpen = hasArea && !area?.info.collapsed && !area?.info.popout
  const paneMounted = hasArea && !area?.info.popout
  const sync = useBrowserAreaSync({ currentSessionId: SESSION_ID, activeWorkspaceId: WORKSPACE, remoteWorkspaceId: null })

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
  useBrowserPaneEvents({
    currentSessionId: SESSION_ID,
    activeWorkspaceId: WORKSPACE,
    remoteWorkspaceId: null,
    onSelectSession: () => {},
  })

  // The sandbox-viewer surface — the production useLinkInterceptor +
  // FilePreviewPane, exactly what App mounts for the FILE_FALLBACK consumer.
  const linkInterceptor = useLinkInterceptor({
    openFileExternal: async (path) => { await window.electronAPI.openFile(path) },
    openUrl: async (url) => { await window.electronAPI.openUrl(url) },
    showInFolder: async () => {},
    readFile: (path) => window.electronAPI.readFile(path),
    readFileDataUrl: (path) => window.electronAPI.readFileDataUrl(path),
    readFileBinary: (path) => window.electronAPI.readFileBinary(path),
    sessionId: () => SESSION_ID,
  })
  useFileFallback({
    sessionId: SESSION_ID,
    activeWorkspaceId: WORKSPACE,
    remoteWorkspaceId: null,
    openInSandboxViewer: linkInterceptor.handleOpenFile,
    t: (key, options) => i18n.t(key, options),
  })
  const openChatFileLink = useMemo(() => createChatFileLinkOpener({
    getSessionId: () => SESSION_ID,
    onPreview: (path) => linkInterceptor.handleOpenFile(path),
  }), [linkInterceptor])

  useEffect(() => {
    void sync.setActiveSession(SESSION_ID)
  }, [sync])

  useEffect(() => {
    const off = window.electronAPI.browserArea.onFileFallback((payload: unknown) => {
      fileFallbacks.push({ ...(payload as Record<string, unknown>), at: new Date().toISOString() })
    })
    return off
  }, [])

  useEffect(() => {
    armOfficePreviewWatch()

    /** Collect the file-tab viewer's assertion facts (the ACTIVE tab's DOM). */
    const fileDom = () => {
      const viewer = document.querySelector('[data-testid="browser-area-content-file"]')
      const testids = viewer
        ? Array.from(viewer.querySelectorAll('[data-testid]')).map(el => el.getAttribute('data-testid') ?? '')
        : []
      const textOf = (id: string) => document.querySelector(`[data-testid="${id}"]`)?.textContent ?? null
      const confirm = document.querySelector('[data-testid="browser-area-file-large-confirm"]')
      return {
        viewerPresent: Boolean(viewer),
        testids: [...new Set(testids)],
        noPreviewText: textOf('browser-area-file-no-preview'),
        downloadingText: textOf('browser-area-file-project-downloading'),
        tooLarge: testids.includes('browser-area-file-too-large') || testids.includes('browser-area-file-project-too-large'),
        imageUnsupported: testids.includes('browser-area-file-image-unsupported'),
        sourceOnly: testids.includes('browser-area-file-source-only'),
        largeConfirmPresent: Boolean(confirm),
        largeConfirmText: confirm?.textContent ?? null,
      }
    }

    const tabStripDom = () => {
      const strip = document.querySelector('[data-testid="browser-area-tab-strip"]')
      const buttons = strip ? Array.from(strip.querySelectorAll('button')) : []
      return {
        tabs: buttons.map((b, index) => ({
          id: b.getAttribute('data-tab-id') ?? b.getAttribute('data-testid') ?? String(index),
          title: (b.textContent ?? '').trim(),
          active: b.getAttribute('aria-pressed') === 'true' || b.getAttribute('data-active') === 'true' || b.classList.contains('bg-background'),
        })),
        contentFilePresent: Boolean(document.querySelector('[data-testid="browser-area-content-file"]')),
      }
    }

    /** SEC: hijack alert/window.open, then dispatch REAL click / mouseover
     * events at EVERY rendered anchor in the office content root (the
     * untrusted surface). Returns the spy counters. */
    const secDispatch = (kind: 'click' | 'mouseover') => {
      const root = document.querySelector('[data-testid="office-preview-content"]')
        ?? document.querySelector('[data-testid="office-preview-scroll"]')
      const links = root ? Array.from(root.querySelectorAll('a[href]')) as HTMLAnchorElement[] : []
      const realAlert = window.alert
      const realOpen = window.open
      let alerts = 0
      let windowOpens = 0
      window.alert = () => { alerts += 1 }
      window.open = (() => { windowOpens += 1; return null }) as typeof window.open
      let dispatchedCount = 0
      try {
        const dispatchTargets: Element[] = links.length > 0 ? links : (root ? [root] : [])
        for (const el of dispatchTargets) {
          const rect = el.getBoundingClientRect()
          const base = { bubbles: true, cancelable: true, view: window, clientX: rect.x + 1, clientY: rect.y + 1 }
          if (kind === 'click') el.dispatchEvent(new MouseEvent('click', { ...base, button: 0 }))
          else el.dispatchEvent(new MouseEvent('mouseover', base))
        }
        dispatchedCount = dispatchTargets.length
      } finally {
        window.alert = realAlert
        window.open = realOpen
      }
      const hrefs = links.map(a => a.getAttribute('href') ?? '')
      return {
        dispatched: dispatchedCount,
        linksSeen: links.length,
        javascriptLinks: hrefs.filter(href => href.trim().toLowerCase().startsWith('javascript:')).length,
        locationAfter: window.location.href,
        alerts,
        windowOpens,
      }
    }

    const clickLargeConfirm = (confirm: boolean) => {
      const selector = confirm ? '[data-testid="confirm-dialog-action"]' : '[data-testid="confirm-dialog-cancel"]'
      const button = document.querySelector(selector) as HTMLButtonElement | null
      button?.click()
      return Boolean(button)
    }

    window.__harness = {
      ready: true,
      openLink: (url: string) => openChatLink(url),
      openFileLink: (path: string) => openChatFileLink(path),
      openFile: (input: Record<string, unknown>) => window.electronAPI.browserArea.openFile({ sessionId: SESSION_ID, ...input }),
      osActionCount: () => osActions.length,
      fileFallbacks: () => fileFallbacks.map(f => ({ ...f })),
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
      pcRefsRowPresent: () => Boolean(document.querySelector('[data-testid="pc-refs-row"]')),
      expandPcRefs: () => {
        // Idempotent: the row's `expanded` state lives in the component, so a
        // second scenario's blind click would COLLAPSE it. Click only when
        // not already expanded.
        const toggle = document.querySelector('[data-testid="pc-refs-toggle"]') as HTMLButtonElement | null
        if (!toggle) return false
        if (toggle.getAttribute('aria-expanded') !== 'true') toggle.click()
        return true
      },
      clickPcRefItem: (assetId: string) => {
        const item = document.querySelector(`[data-testid="pc-refs-item-asset-${assetId}"]`) as HTMLButtonElement | null
        item?.click()
        return Boolean(item)
      },
      clickLargeConfirm,
      watchOfficePreview: () => { armOfficePreviewWatch(); return true },
      officePreviewSeen: () => officePreviewSeenFlag,
      officeDom: () => {
        const preview = document.querySelector('[data-testid="office-preview"]')
        if (!preview) return null
        const pending = Boolean(document.querySelector('[data-testid="office-preview-pending"]'))
        // The header is OfficePreview's FIRST child (FullscreenOverlayBaseHeader
        // → PreviewHeader renders a plain div).
        const header = preview.firstElementChild as HTMLElement | null
        const titles = header ? Array.from(header.querySelectorAll('button[title]')).map(b => b.getAttribute('title') ?? '') : []
        const headerText = header ? (header.textContent ?? '') : ''
        const textVersion = document.querySelector('[data-testid="office-text-version"]')
        return {
          present: true,
          kind: preview.getAttribute('data-office-kind'),
          pending,
          content: {
            docx: document.querySelectorAll('[data-testid="office-docx-content"]').length,
            xlsx: document.querySelectorAll('[data-testid="office-xlsx-content"]').length,
            pptx: document.querySelectorAll('[data-testid="office-pptx-content"]').length,
            sheetTabs: document.querySelector('[data-testid="office-xlsx-sheet-tabs"]')
              ? document.querySelectorAll('[data-testid="office-xlsx-sheet-tabs"] button').length
              : null,
          },
          header: { titles, text: headerText },
          textVersion: textVersion
            ? {
                notice: Boolean(document.querySelector('[data-testid="office-text-version-notice"]')),
                openExternal: Boolean(document.querySelector('[data-testid="office-text-version-open-external"]')),
                bodyChars: (document.querySelector('[data-testid="office-text-version-body"]')?.textContent ?? '').length,
              }
            : null,
        }
      },
      fileDom,
      tabStripDom,
      secDispatch,
      clickEntry: () => {
        const button = (document.querySelector('[data-testid="browser-area-entry-toggle"]')
          ?? document.querySelector('[data-testid="browser-area-entry-popout"]')) as HTMLButtonElement | null
        button?.click()
        return Boolean(button)
      },
      entryPresent: () => Boolean(document.querySelector('[data-testid="browser-area-entry-toggle"]') || document.querySelector('[data-testid="browser-area-entry-popout"]')),
      coverPane: (on: boolean) => {
        let cover = document.getElementById('poo304-pane-cover') as HTMLDivElement | null
        if (on && !cover) {
          cover = document.createElement('div')
          cover.id = 'poo304-pane-cover'
          cover.style.cssText = 'position:fixed;inset:0;z-index:9999;background:rgb(250,250,251);'
          document.body.appendChild(cover)
        } else if (!on && cover) {
          cover.remove()
        }
        return true
      },
      reset: () => {
        if (inputRef.current) inputRef.current.value = ''
        toast.dismiss()
        fileFallbacks.length = 0
        osActions.length = 0
        officePreviewSeenFlag = Boolean(document.querySelector('[data-testid="office-preview"]'))
        const cover = document.getElementById('poo304-pane-cover')
        if (cover) cover.remove()
        return true
      },
      state: () => ({
        hasArea,
        collapsed: area?.info.collapsed ?? null,
        popout: area?.info.popout ?? null,
        compact: isAutoCompact,
        shellWidth,
        activeTabId: area?.info.activeTabId ?? null,
        tabs: area?.info.tabs.map(tab => ({
          id: tab.id,
          kind: tab.kind,
          role: tab.role,
          url: tab.url,
          title: tab.title,
          file: tab.file ? JSON.parse(JSON.stringify(tab.file)) : null,
          sizeBytes: tab.sizeBytes ?? null,
        })) ?? [],
        entry: {
          toggle: Boolean(document.querySelector('[data-testid="browser-area-entry-toggle"]')),
          popout: Boolean(document.querySelector('[data-testid="browser-area-entry-popout"]')),
          pressed: document.querySelector('[data-testid="browser-area-entry-toggle"]')?.getAttribute('aria-pressed') === 'true',
        },
        toolbarButtons: document.querySelectorAll('[data-testid="input-toolbar-slot"] button').length,
        mirrorInstances: mirrorInstances.size,
      }),
    }
    setReady(true)
  }, [openChatLink, openChatFileLink, hasArea, area, mirrorInstances, isAutoCompact, shellWidth])

  const openWorkspaceFixture = (name: string) => (e: React.MouseEvent) => {
    e.preventDefault()
    void openChatFileLink(`${window.__poo304Workspace ?? ''}/fixtures/${name}`)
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
        if (isAutoCompact) {
          void sync.setCollapsed(SESSION_ID, false)
          void sync.popOut(SESSION_ID, true)
          return
        }
        void sync.setCollapsed(SESSION_ID, !area.info.collapsed)
      }}
      onReturn={() => {
        void sync.returnToSidebar(SESSION_ID)
      }}
      onFocusPopout={() => {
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
      <div style={{ height: '100vh', display: 'flex', flexDirection: 'column' }}>
        <PanelHeader
          title="POO-304 夹具会话"
          rightSidebarButton={entry}
          paddingLeft="16px"
        />
        <div ref={shellRef} style={{ flex: 1, minHeight: 0, display: 'flex' }}>
          <main style={{ flex: 1, minWidth: 0, padding: 24, display: 'flex', flexDirection: 'column', gap: 16 }}>
            <h1 style={{ fontSize: 20 }}>会话对话区（夹具）</h1>
            <p style={{ color: 'var(--muted-foreground)' }}>生产链路：文件链接走 browserArea.openFile；参考行走 openFile ref。</p>
            {/* POO-304 (REF): the PRODUCTION 「参考了」 row over the PRODUCTION
                parser output; the click callback mirrors ChatPage. */}
            <div data-testid="conversation-refs">
              <ProjectReferencesRow
                items={refItems.items}
                onOpenAsset={(assetId, item) => { previewProjectAsset(assetId, item) }}
              />
            </div>
            <div data-testid="conversation-links" style={{ display: 'flex', flexDirection: 'column', gap: 8, alignItems: 'flex-start' }}>
              <a href="#" data-testid="link-docx" onClick={openWorkspaceFixture('probe-docx.docx')}>打开文件：probe-docx（文件链接）</a>
              <a href="#" data-testid="link-cmd" onClick={openWorkspaceFixture('安装脚本.cmd')}>打开文件：安装脚本.cmd（文件链接）</a>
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
    </AppShellContext.Provider>
  )
}

createRoot(document.getElementById('root')!).render(
  <Provider>
    <TooltipProvider>
      <PlatformProvider
        actions={{
          onOpenFileExternal: (path: string) => {
            osActions.push({ action: 'onOpenFileExternal', target: path, at: new Date().toISOString() })
            void window.electronAPI.openFile(path)
          },
          onRevealInFinder: (path: string) => {
            osActions.push({ action: 'onRevealInFinder', target: path, at: new Date().toISOString() })
            void window.electronAPI.showInFolder(path)
          },
        }}
      >
        <Harness />
      </PlatformProvider>
    </TooltipProvider>
  </Provider>,
)
