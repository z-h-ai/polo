/**
 * POO-585 universal-editor harness host page (cloned from poo449-pane-view's,
 * itself cloned from poo368-sidebar-ux): the REAL shell composition —
 * production `TabShell` whose polo surface is the production `AppShell` over a
 * fixture AppShell context and seeded session atoms, in the same provider
 * order App.tsx's ready branch uses. Every business component under this page
 * is production source. Only the account / transport / storage boundaries are
 * isolated fixtures.
 *
 * U14 harness capabilities exposed on window.__harness (poo368/poo449 contract
 * kept, additions listed):
 * - language switching (setLang/lang/t);
 * - the body-layer probe bodyLayers() (harness-local implementation);
 * - activeElementInfo();
 * - POO-585: `editorSnapshot(path)` — the production fileEditorRegistry
 *   snapshot read DIRECTLY through the same module instance the file tab
 *   surface uses (single vite bundle — the import is the registry, not a
 *   stub); `fileEditorNodes()` — every element carrying a `data-file-editor-*`
 *   attribute (the SBH-HOLD-33 idle assertion); `fileEditorTestIds()` — every
 *   `[data-testid^="file-editor"]`;
 * - the send log records the TRAILING 8TH PARAMETER (interface C: the
 *   assembled fileEditSend) in addition to session+message.
 * Real keyboard/mouse injection is orchestrated MAIN-side via
 * ctx.host.webContents.sendInputEvent (scenarios/helpers.ts).
 */
import React, { useEffect, useMemo, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { Provider as JotaiProvider, createStore, useStore } from 'jotai'
import { Toaster } from 'sonner'
import { TooltipProvider, PlatformProvider } from '@polo-ai/ui'
import { setupI18n, i18n } from '@polo-ai/shared/i18n'
import { initReactI18next } from 'react-i18next'
import '@/index.css'
import { ThemeProvider, useTheme } from '@/context/ThemeContext'
import { NavigationProvider } from '@/contexts/NavigationContext'
import { FocusProvider } from '@/context/FocusContext'
import { EscapeInterruptProvider } from '@/context/EscapeInterruptContext'
import { DismissibleLayerProvider } from '@/context/DismissibleLayerContext'
import { ModalProvider } from '@/context/ModalContext'
import { ProductSpaceProvider, type ProductSpaceContextValue } from '@/context/ProductSpaceContext'
import { AppShellProvider, type AppShellContextType } from '@/context/AppShellContext'
import { MemberCatalogProvider } from '@/context/MemberCatalogContext'
import type { AppCatalogInstance } from '@/hooks/useAppCatalog'
import { TabShellProvider, useTabShell } from '@/context/TabShellContext'
import { TabShell } from '@/components/tab-browser/TabShell'
import { ActionRegistryProvider } from '@/actions'
import { replaceLoadedSessionAtom } from '@/atoms/sessions'
import { openProjectTabAtom, openTabsAtom, activeTabIdAtom, committedSpaceKindAtom } from '@/atoms/tab-browser'
import { getActiveProjectRaw } from '@/components/projects/projects-bus'
import { activeElementPickingAtom } from '@/atoms/sidebar-browser'
import { navigate, openGlobalSettings } from '@/lib/navigate'
import { routes } from '../../../src/shared/routes'
import { publishOpenProjectSkillsView } from '@/components/project-skills/project-skills-utils'
import { AppShell } from '@/components/app-shell/AppShell'
import * as fileEditorRegistry from '@/components/file-editor/fileEditorRegistry'
import * as markdownEditability from '@/components/file-editor/markdown-editability'
import {
  CURRENT_USER_ID,
  PRODUCT_SPACE_ID,
  PROJECT_ID,
  PROJECT_NAME,
  SESSION_PLAIN,
  SESSION_PROJECT,
  SESSION_PLAN_MODE,
  WORKSPACE_ID,
  productSpaceContextValue,
  sessionsById,
} from '../fixture-data'

await setupI18n([initReactI18next])

// Diagnostic lane: an uncaught render error kills the whole shell — surface
// the STACK (the console-message pipeline only carries the message).
window.addEventListener('error', (event) => {
  console.error('[poo585-host-error]', event.error?.stack ?? event.message)
})

const params = new URLSearchParams(window.location.search)
const initialLang = params.get('lang') ?? 'zh-Hans'
const initialTheme = (params.get('theme') ?? 'light') as 'light' | 'dark'
await i18n.changeLanguage(initialLang)
document.documentElement.lang = initialLang

/** OS-action records (PlatformProvider callbacks) — the reveal/open actions
 * land here as the poo449 osActions discipline. */
const osActions: Array<{ action: string; target: string; at: string }> = []

interface SendLogEntry {
  sessionId: string
  message: string
  /** Interface C: the assembled trailing 8th parameter (fileEdit target +
   * fileSelectionReferences), verbatim. */
  fileEditSend: unknown
  at: string
}
const sendMessageLog: Array<SendLogEntry> = []
const noop = () => {}
const noopAsync = async () => {}
const noopAsyncTrue = async () => true

/** One store, created at module scope so the fixture sessions are seeded
 * through the production atom write path BEFORE the shell mounts. */
const harnessStore = createStore()
for (const session of Object.values(sessionsById)) {
  harnessStore.set(replaceLoadedSessionAtom, session)
}
// The harness presents the committed enterprise space (project tab visible,
// Polo tab hidden — the production committed-space shape).
harnessStore.set(committedSpaceKindAtom, 'enterprise')

const spaceContext = productSpaceContextValue as unknown as ProductSpaceContextValue

/** The AppShell boundary: the trusted callbacks the shell's tree reads. ONE
 * memoized module-level object — App.tsx passes the same value to
 * AppShellProvider AND the AppShell prop, and this harness does the same. */
const shellValue = {
    workspaces: [{ id: WORKSPACE_ID, name: PROJECT_NAME, rootPath: '/tmp/apollo', isDefault: true }],
    activeWorkspaceId: WORKSPACE_ID,
    activeWorkspaceSlug: null,
    llmConnections: [],
    workspaceDefaultLlmConnection: undefined,
    chatAccessStatus: null,
    refreshLlmConnections: noopAsync,
    onRefreshWorkspaces: noopAsync,
    pendingPermissions: new Map(),
    pendingCredentials: new Map(),
    pendingQuestions: new Map(),
    // POO-567: the plan-mode request pill rides this context; the e2e host
    // never renders one, but the ChatPage hook reads the map unconditionally.
    pendingPlanModeRequests: new Map(),
    getDraft: () => '',
    getDraftAttachmentRefs: () => [],
    hydrateDraftAttachments: async () => [],
    enabledSources: [],
    skills: [],
    labels: [],
    sessionStatuses: [],
    enabledModes: ['safe', 'ask', 'allow-all'],
    sessionOptions: new Map(),
    // POO-567 chip badge calls this unconditionally in the AppShell tree —
    // the fixture must carry it or the host page crashes mid-run
    // (acceptance POO-564 car2 H1b: onClearActiveViewingSession uncaught
    // TypeError killed the renderer tree during SBH-HOLD-14-I18N).
    onClearActiveViewingSession: noop,
    onCreateSession: async () => sessionsById[SESSION_PROJECT],
    onCreateEditPopoverSession: async () => sessionsById[SESSION_PROJECT],
    onSendMessage: (sessionId: string, message: string, _a?: unknown, _b?: unknown, _c?: unknown, _d?: unknown, _e?: unknown, fileEditSend?: unknown) => {
      sendMessageLog.push({ sessionId, message, fileEditSend: fileEditSend ?? null, at: new Date().toISOString() })
    },
    onGetEditPopoverPendingQuestion: async () => null,
    onRenameSession: noop,
    onFlagSession: noop,
    onUnflagSession: noop,
    onArchiveSession: noop,
    onUnarchiveSession: noop,
    onMarkSessionRead: noop,
    onMarkSessionUnread: noop,
    onSetActiveViewingSession: noop,
    onSessionStatusChange: noop,
    onDeleteSession: noopAsyncTrue,
    onRespondToPermission: noop,
    onRespondToCredential: noop,
    onRespondToQuestion: noopAsync,
    onOpenFile: noop,
    onOpenUrl: noop,
    onSelectWorkspace: noopAsync,
    onOpenSettings: noop,
    onOpenKeyboardShortcuts: noop,
    onReset: noop,
    onSessionOptionsChange: noop,
    onGoalCommand: noop,
    onInputChange: noop,
    onAttachmentsChange: noop,
    onSessionSourcesChange: noop,
    onSessionLabelsChange: noop,
    isFocusedPanel: true,
    isCompactMode: false,
    currentAdminUser: {
      userId: CURRENT_USER_ID,
      username: 'fixture-lin',
      displayName: '林奕',
    },
  } as unknown as AppShellContextType

/** The AppShell boundary provider (same trusted value the AppShell prop gets). */
function ShellHost({ children }: { children: React.ReactNode }) {
  return <AppShellProvider value={shellValue}>{children}</AppShellProvider>
}

/** The fixture MemberCatalog instance (poo326 injection contract): a
 * never-loaded stub — the home surface renders its honest empty face. */
function useFixtureCatalogStub(): AppCatalogInstance {
  return useMemo(() => ({
    productSpace: spaceContext,
    state: {
      catalog: null, loading: true, refreshing: false, warningCode: null, errorCode: null,
      statusErrorCode: null, statusErrorScopeKeys: {}, statusLoadingScopeKeys: {}, statusError: null,
      accessMode: null, statuses: {}, installStates: {}, creatorCircles: [], host: null,
    },
    creatorCircles: [],
    sync: async () => {},
    getInstallState: () => null,
    scopeKeyForApp: () => 'fixture-catalog-scope',
    uninstallProductSpaceBundle: async () => {},
  }) as unknown as AppCatalogInstance, [])
}

/** Every element attribute this page carries that starts with
 * `data-file-editor-` — the SBH-HOLD-33 probe (idle file ⇒ zero rows). */
function fileEditorNodes(): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = []
  for (const el of Array.from(document.querySelectorAll('*'))) {
    for (const attr of Array.from(el.attributes)) {
      if (!attr.name.startsWith('data-file-editor-')) continue
      const r = el.getBoundingClientRect()
      out.push({
        attr: attr.name,
        value: attr.value,
        tag: el.tagName.toLowerCase(),
        testid: el.getAttribute('data-testid'),
        visible: r.width > 0 && r.height > 0,
        rect: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) },
      })
      break // one row per element is enough
    }
  }
  return out
}

/** Exposes harness controls + production-state probes to the orchestrator. */
function HarnessBridge() {
  const store = useStore()
  const tabShell = useTabShell()
  const theme = useTheme()
  const [ready, setReady] = useState(false)

  useEffect(() => {
    const api = {
      ready: true,
      sessions: { project: SESSION_PROJECT, plain: SESSION_PLAIN, planMode: SESSION_PLAN_MODE },
      // ── TabShell actions (the REAL context functions the bar calls) ──
      activateHome: () => { tabShell.activateHome(); return true },
      activateTab: (tabId: string) => { tabShell.activateTab(tabId); return true },
      openTabs: () => tabShell.openTabs.map(t => ({ id: t.id, type: t.type, title: t.title, project: t.project ? { projectId: t.project.projectId, name: t.project.name } : null })),
      activeTabId: () => tabShell.activeTabId,
      activeTabType: () => tabShell.activeTab.type,
      openProjectTab: (project: { projectId: string; name: string }) => {
        store.set(openProjectTabAtom, {
          projectId: project.projectId,
          name: project.name,
          organizationProductSpaceId: PRODUCT_SPACE_ID,
          myRole: 'manager' as const,
        })
        return true
      },
      // ── navigation (the same lib the production SessionList uses) ──
      gotoSession: (sessionId: string) => { navigate(routes.view.allSessions(sessionId)); return true },
      gotoAllSessions: () => { navigate(routes.view.allSessions()); return true },
      clearStoredSessionSelection: () => {
        const keys: string[] = []
        for (let i = 0; i < window.localStorage.length; i++) {
          const k = window.localStorage.key(i)
          if (k && k.includes('lastSelectedSession')) keys.push(k)
        }
        for (const k of keys) window.localStorage.removeItem(k)
        return keys.length
      },
      openSkillsView: () => { publishOpenProjectSkillsView({ projectId: PROJECT_ID }); return true },
      openGlobalSettings: () => { openGlobalSettings(); return true },
      // ── store probes ──
      openTabIds: () => store.get(openTabsAtom).map(t => ({ id: t.id, type: t.type })),
      activeId: () => store.get(activeTabIdAtom),
      lang: () => i18n.resolvedLanguage ?? i18n.language,
      setLang: async (next: string) => {
        await i18n.changeLanguage(next)
        return true
      },
      setTheme: (mode: 'light' | 'dark') => theme.setMode(mode),
      theme: () => (theme.isDark ? 'dark' : 'light'),
      t: (key: string, opts?: Record<string, unknown>) => i18n.t(key, opts),
      sendMessageLog,
      // ── POO-585: the production registry, read through the SAME module
      // instance the file tab surface uses (single bundle — no stub). ──
      editorSnapshot: (path: string) => {
        const snap = fileEditorRegistry.getSnapshot(path)
        if (!snap) return null
        return {
          realPath: snap.realPath,
          hosted: snap.hosted,
          loaded: snap.loaded,
          loadError: snap.loadError,
          savePhase: snap.savePhase,
          failure: snap.failure,
          retryAttempt: snap.retryAttempt,
          savedFlashVisible: snap.savedFlashVisible,
          hasUnwrittenChanges: snap.hasUnwrittenChanges,
          changeSets: snap.changeSets.map(set => ({
            id: set.id,
            toolUseId: set.toolUseId,
            records: set.records.map(r => ({ id: r.id, before: r.before, after: r.after })),
            undoneIds: [...set.undoneIds],
          })),
          quietBadgeCount: snap.quietBadgeCount,
          queuedEvents: snap.queuedEvents.map(e => ({ type: e.type, status: (e as { status?: string }).status ?? null, path: (e as { path?: string }).path ?? null })),
          pendingInstruction: snap.pendingInstruction,
          conflict: snap.conflict,
        }
      },
      fileEditorNodes,
      fileEditorTestIds: () => Array.from(document.querySelectorAll('[data-testid]'))
        .map(el => el.getAttribute('data-testid') ?? '')
        .filter(id => id.startsWith('file-editor')),
      // ── DOM probes (poo261 contract) ──
      q: (selector: string) => Boolean(document.querySelector(selector)),
      count: (selector: string) => document.querySelectorAll(selector).length,
      text: () => document.body.innerText,
      toastText: () => {
        const region = document.querySelector('[data-sonner-toaster]')
        return region ? (region as HTMLElement).innerText : ''
      },
      toasts: () => Array.from(document.querySelectorAll('[data-sonner-toast]')).map(el => ({
        text: (el as HTMLElement).innerText,
      })),
      clickToastAction: () => {
        const action = document.querySelector('[data-sonner-toast] [data-button]') as HTMLButtonElement | null
          ?? document.querySelector('[data-sonner-toast] button:not([data-close-button])') as HTMLButtonElement | null
        action?.click()
        return Boolean(action)
      },
      click: (selector: string) => {
        const el = document.querySelector(selector) as HTMLElement | null
        if (!el) return false
        // Full trusted-shape pointer sequence: Radix triggers select on
        // pointerdown, Radix menu items on click; cover both.
        const rect = el.getBoundingClientRect()
        const base = {
          bubbles: true, cancelable: true, view: window,
          clientX: rect.x + rect.width / 2, clientY: rect.y + rect.height / 2, button: 0,
        }
        el.dispatchEvent(new PointerEvent('pointerdown', { ...base, pointerId: 1, isPrimary: true, pointerType: 'mouse' }))
        el.dispatchEvent(new MouseEvent('mousedown', base))
        el.dispatchEvent(new PointerEvent('pointerup', { ...base, pointerId: 1, isPrimary: true, pointerType: 'mouse' }))
        el.dispatchEvent(new MouseEvent('mouseup', base))
        el.click()
        return true
      },
      pressEscape: () => {
        const base = { bubbles: true, cancelable: true, view: window, key: 'Escape', code: 'Escape', keyCode: 27, which: 27 }
        document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', base))
        window.dispatchEvent(new KeyboardEvent('keydown', base))
        return true
      },
      /** Geometry probe: rect + computed styles of one element. */
      rect: (selector: string) => {
        const el = document.querySelector(selector) as HTMLElement | null
        if (!el) return null
        const r = el.getBoundingClientRect()
        const cs = window.getComputedStyle(el)
        return {
          x: Math.round(r.left), y: Math.round(r.top),
          width: Math.round(r.width), height: Math.round(r.height),
          visibility: cs.visibility, display: cs.display, opacity: cs.opacity,
          transitionProperty: cs.transitionProperty, transitionDuration: cs.transitionDuration,
          overflowY: cs.overflowY,
          scrollHeight: el instanceof HTMLElement ? el.scrollHeight : null,
          clientHeight: el instanceof HTMLElement ? el.clientHeight : null,
        }
      },
      /** Click the FIRST VISIBLE match (multiple instances stay mounted —
       * the hidden twins must not eat the click). */
      clickVisible: (selector: string) => {
        const nodes = Array.from(document.querySelectorAll(selector)) as HTMLElement[]
        const el = nodes.find(n => {
          const r = n.getBoundingClientRect()
          return r.width > 0 && r.height > 0 && n.offsetParent !== null
        }) ?? nodes[nodes.length - 1] ?? null
        if (!el) return false
        const rect = el.getBoundingClientRect()
        const base = {
          bubbles: true, cancelable: true, view: window,
          clientX: rect.x + rect.width / 2, clientY: rect.y + rect.height / 2, button: 0,
        }
        el.dispatchEvent(new PointerEvent('pointerdown', { ...base, pointerId: 1, isPrimary: true, pointerType: 'mouse' }))
        el.dispatchEvent(new MouseEvent('mousedown', base))
        el.dispatchEvent(new PointerEvent('pointerup', { ...base, pointerId: 1, isPrimary: true, pointerType: 'mouse' }))
        el.dispatchEvent(new MouseEvent('mouseup', base))
        el.click()
        return true
      },
      osActions: () => osActions.map(a => ({ ...a })),
      blurActive: () => {
        ;(document.activeElement as HTMLElement | null)?.blur()
        return true
      },
      ariaOf: (selector: string) => {
        const el = document.querySelector(selector) as HTMLElement | null
        if (!el) return null
        return {
          label: el.getAttribute('aria-label'),
          describedBy: el.getAttribute('aria-describedby'),
          ariaExpanded: el.getAttribute('aria-expanded'),
          ariaPressed: el.getAttribute('aria-pressed'),
          title: el.getAttribute('title'),
          disabled: (el as HTMLButtonElement).disabled ?? false,
          classes: el.className,
        }
      },
      /**
       * Body-layer probe — the page-evaluated residue audit (poo449's
       * harness-local implementation, unchanged).
       */
      bodyLayers: () => {
        const ALLOWED_TAGS = new Set(['script', 'style', 'link'])
        const out: Array<Record<string, unknown>> = []
        for (const node of Array.from(document.body.children)) {
          const el = node as HTMLElement
          const tag = el.tagName.toLowerCase()
          if (el.id === 'root') continue
          if (ALLOWED_TAGS.has(tag)) continue
          if (tag === 'vite-error-overlay') continue
          if (el.hasAttribute('data-sonner-toaster')) continue
          if (tag === 'section' && el.getAttribute('aria-live')) continue
          if (el.hasAttribute('data-body-layer-persistent')) continue
          const r = el.getBoundingClientRect()
          const cs = window.getComputedStyle(el)
          const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 120)
          const testid = el.getAttribute('data-testid')
          out.push({
            tag,
            id: el.id || null,
            className: String(el.className ?? '').slice(0, 200),
            testid: testid ?? null,
            role: el.getAttribute('role'),
            ariaLabel: el.getAttribute('aria-label'),
            dataState: el.getAttribute('data-state'),
            zIndex: cs.zIndex,
            position: cs.position,
            pointerEvents: cs.pointerEvents,
            rect: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) },
            text,
            visible: r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden',
          })
        }
        if (document.body.style.pointerEvents === 'none') {
          out.push({ tag: 'BODY', className: '', state: 'BODY_POINTER_EVENTS_NONE' })
        }
        return out
      },
      /** The document.activeElement chain (debug aid for focus questions). */
      activeElementInfo: () => {
        const el = document.activeElement as HTMLElement | null
        if (!el) return null
        return {
          tag: el.tagName.toLowerCase(),
          testid: el.getAttribute('data-testid'),
          type: (el as HTMLInputElement).type ?? null,
          classes: String(el.className ?? '').slice(0, 120),
          inDialog: Boolean(el.closest('[role="dialog"]')),
        }
      },
      reset: () => {
        sendMessageLog.length = 0
        return true
      },
      // 首跑修正: the fileEditorRegistry is a HOST-PAGE module singleton that
      // survives the area/instance destroy — a stale loaded entry made the
      // next scenario's editor mount skip the disk read and serve/写回 the
      // PREVIOUS scenario's document (SBH-HOLD-14 batch 实测：表格内容写进会议纪要).
      // The registry's own test seam drops entries, listeners and timers.
      registryReset: () => {
        fileEditorRegistry.__resetForTests()
        // 首跑修正: the paste-guard's per-file downgrade memory is ALSO a
        // module singleton — a SBH-HOLD-14 paste guard left 会议纪要.md permanently
        // degraded (source face only) for every later scenario.
        markdownEditability.__resetMarkdownDowngradesForTests()
        return true
      },
    }
    ;(window as unknown as Record<string, unknown>).__harness = api
    ;(window as unknown as Record<string, unknown>).__poo585 = api
    setReady(true)
  }, [store, tabShell, theme])

  return null
}

function Root() {
  const catalogStub = useFixtureCatalogStub()
  return (
    <JotaiProvider store={harnessStore}>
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
      <ThemeProvider defaultMode={initialTheme} activeWorkspaceId={WORKSPACE_ID}>
        <TooltipProvider delayDuration={0}>
          <ActionRegistryProvider>
            <FocusProvider>
              <DismissibleLayerProvider>
                <ModalProvider>
                  <EscapeInterruptProvider>
                    <ShellHost>
                      <ProductSpaceProvider value={spaceContext}>
                        <MemberCatalogProvider catalog={catalogStub}>
                          <TabShellProvider
                            workspaceId={WORKSPACE_ID}
                            productSpaceScope={{ accountId: CURRENT_USER_ID, productSpaceId: PRODUCT_SPACE_ID }}
                          >
                            <TabShell
                              renderPolo={() => (
                                <NavigationProvider
                                  workspaceId={WORKSPACE_ID}
                                  workspaceSlug={null}
                                  onCreateSession={async () => sessionsById[SESSION_PROJECT]}
                                  onInputChange={() => {}}
                                  getDraft={() => ''}
                                >
                                  <div data-testid="poo585-polo-root" className="flex h-full min-h-0 flex-col text-foreground">
                                    <AppShell contextValue={shellValue} defaultLayout={[20, 32, 48]} />
                                  </div>
                                </NavigationProvider>
                              )}
                            />
                            <HarnessBridge />
                          </TabShellProvider>
                        </MemberCatalogProvider>
                      </ProductSpaceProvider>
                    </ShellHost>
                    <Toaster position="bottom-right" visibleToasts={4} />
                  </EscapeInterruptProvider>
                </ModalProvider>
              </DismissibleLayerProvider>
            </FocusProvider>
          </ActionRegistryProvider>
        </TooltipProvider>
      </ThemeProvider>
      </PlatformProvider>
    </JotaiProvider>
  )
}

const reactRoot: Root = createRoot(document.getElementById('root')!)
reactRoot.render(<Root />)
