/**
 * POO-449 pane-view harness host page (cloned from poo368-sidebar-ux): the
 * REAL shell composition, one level above the three precedents — production
 * `TabShell` (the workbench bar + tab strip + tab surfaces) whose polo
 * surface is the production `AppShell` over a fixture AppShell context and
 * seeded session atoms, in the same provider order App.tsx's ready branch
 * uses (AppShellProvider > ProductSpaceProvider > MemberCatalogProvider >
 * TabShellProvider > TabShell > NavigationProvider > AppShell). Every
 * business component under this page is production source. Only the
 * account / transport / storage boundaries are isolated fixtures.
 *
 * U0 harness capabilities exposed on window.__harness:
 * - language switching (setLang/lang/t — the poo368 contract, unchanged);
 * - the body-layer probe bodyLayers() (Plan §9, harness-local
 *   implementation — the production registry module belongs to a later
 *   unit and is NOT imported here);
 * - activeElementInfo() for the ⌘1 focus-gating questions.
 * Real keyboard/mouse injection is orchestrated MAIN-side via
 * ctx.host.webContents.sendInputEvent (scenarios/helpers.ts).
 *
 * Fixture boundaries (same discipline as poo261/poo304): window manager /
 * IPC transport / login state / project store — NO production backend, no
 * fixture content installed into the product.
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
import {
  CURRENT_USER_ID,
  PRODUCT_SPACE_ID,
  PROJECT_ID,
  PROJECT_NAME,
  SESSION_PLAIN,
  SESSION_PROJECT,
  WORKSPACE_ID,
  productSpaceContextValue,
  sessionsById,
} from '../fixture-data'

await setupI18n([initReactI18next])

// Diagnostic lane: an uncaught render error kills the whole shell — surface
// the STACK (the console-message pipeline only carries the message).
window.addEventListener('error', (event) => {
  console.error('[poo368-host-error]', event.error?.stack ?? event.message)
})

const params = new URLSearchParams(window.location.search)
const initialLang = params.get('lang') ?? 'zh-Hans'
const initialTheme = (params.get('theme') ?? 'light') as 'light' | 'dark'
await i18n.changeLanguage(initialLang)
document.documentElement.lang = initialLang

/** OS-action records (PlatformProvider callbacks) — SX-11 asserts the
 * 「用默认应用打开」 handoff through these. */
const osActions: Array<{ action: string; target: string; at: string }> = []

const sendMessageLog: Array<{ sessionId: string; message: string }> = []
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

/** The AppShell boundary: the trusted callbacks the shell's tree reads. The
 * shape mirrors poo261's harness shell (ChatPage proven) plus the AppShell
 * extra fields (workspace actions / options maps). ONE memoized module-level
 * object — App.tsx passes the same value to AppShellProvider AND the AppShell
 * prop, and this harness does the same. */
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
    // POO-565 made this REQUIRED on AppShellContextType (usePendingPlanModeRequest
    // reads it unguarded) — the fixture predates the field and crashed the host
    // page at ChatPage mount (crash predates POO-585; suite unblock only).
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
    onCreateSession: async () => sessionsById[SESSION_PROJECT],
    onCreateEditPopoverSession: async () => sessionsById[SESSION_PROJECT],
    onSendMessage: (sessionId: string, message: string) => {
      sendMessageLog.push({ sessionId, message })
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
    // ⌘1's home switch clears the viewing session (context callback) — the
    // fixture predates the field and the REPRO-P1 zero-residue leg died on the
    // resulting host-page TypeError (fixture drift predates POO-585;
    // poo368's twin fixture already stubs it).
    onClearActiveViewingSession: noop,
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

/** Exposes harness controls + production-state probes to the orchestrator.
 * Mounted INSIDE TabShellProvider (tab actions) and INSIDE NavigationProvider
 * scope is NOT required — navigation goes through lib/navigate's window
 * event, exactly like every production call site. */
function HarnessBridge() {
  const store = useStore()
  const tabShell = useTabShell()
  const theme = useTheme()
  const [ready, setReady] = useState(false)

  useEffect(() => {
    const api = {
      ready: true,
      sessions: { project: SESSION_PROJECT, plain: SESSION_PLAIN },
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
      /** SX-13: the project LANDING — allSessions with no details + the
       * explicit empty-state intent (the production 新建会话 entry's option),
       * which keeps the auto-select effect out and leaves details=null. */
      gotoLanding: () => { navigate(routes.view.allSessions(), { projectEmptyIntent: true }); return true },
      /** SX-13: clear the project-scoped last-selected-session (the state a
       * brand-new project has before its first landing). */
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
      /** A pointer-down/up/move DRAG on an element without click — SX-10's
       * 「拖选不触发」: the production rows treat a drag as text selection. */
      dragOn: (selector: string) => {
        const el = document.querySelector(selector) as HTMLElement | null
        if (!el) return false
        const rect = el.getBoundingClientRect()
        const startX = rect.x + rect.width / 2, startY = rect.y + rect.height / 2
        const base = { bubbles: true, cancelable: true, view: window, button: 0 }
        el.dispatchEvent(new PointerEvent('pointerdown', { ...base, clientX: startX, clientY: startY, pointerId: 1, isPrimary: true, pointerType: 'mouse' }))
        el.dispatchEvent(new MouseEvent('mousedown', { ...base, clientX: startX, clientY: startY }))
        for (const step of [4, 12, 24]) {
          el.dispatchEvent(new PointerEvent('pointermove', { ...base, clientX: startX + step, clientY: startY, pointerId: 1, isPrimary: true, pointerType: 'mouse' }))
          el.dispatchEvent(new MouseEvent('mousemove', { ...base, clientX: startX + step, clientY: startY }))
        }
        el.dispatchEvent(new PointerEvent('pointerup', { ...base, clientX: startX + 30, clientY: startY, pointerId: 1, isPrimary: true, pointerType: 'mouse' }))
        el.dispatchEvent(new MouseEvent('mouseup', { ...base, clientX: startX + 30, clientY: startY }))
        // A drag NEVER ends in click — deliberately no el.click().
        return true
      },
      pressEnterOn: (selector: string) => {
        const el = document.querySelector(selector) as HTMLElement | null
        if (!el) return false
        el.focus()
        const base = { bubbles: true, cancelable: true, view: window, key: 'Enter', code: 'Enter', keyCode: 13, which: 13 }
        el.dispatchEvent(new KeyboardEvent('keydown', base))
        el.dispatchEvent(new KeyboardEvent('keyup', base))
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
        }
      },
      hover: (selector: string) => {
        const el = document.querySelector(selector) as HTMLElement | null
        if (!el) return false
        const rect = el.getBoundingClientRect()
        const base = { bubbles: true, cancelable: true, view: window, clientX: rect.x + rect.width / 2, clientY: rect.y + rect.height / 2 }
        el.dispatchEvent(new MouseEvent('mouseover', base))
        el.dispatchEvent(new MouseEvent('mouseenter', base))
        el.dispatchEvent(new PointerEvent('pointerover', { ...base, pointerId: 1, isPrimary: true, pointerType: 'mouse' }))
        return true
      },
      /** Force any pending Radix tooltip open state to settle (settle timer). */
      /** Form input value setter for <input> elements (the native value
       * setter + input event — plain assignment does not update React). */
      setInputValue: (selector: string, value: string) => {
        const el = document.querySelector(selector) as HTMLInputElement | null
        if (!el) return false
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set
        setter?.call(el, value)
        el.dispatchEvent(new Event('input', { bubbles: true }))
        return true
      },
      /** The armed-picking atom (diagnostic + assertion probe): the pane's
       * armed state lives in the jotai store; the DOM mirrors it. */
      pickingState: () => store.get(activeElementPickingAtom),
      osActionCount: () => osActions.length,
      activeProject: () => {
        const raw = getActiveProjectRaw()
        return raw ? { projectId: raw.projectId, name: raw.name } : null
      },
      /** Click the FIRST VISIBLE match (multiple ProjectFileLibrary instances
       * stay mounted — the hidden ChatPage one must not eat the click). */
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
        const label = el.getAttribute('aria-label')
        const describedBy = el.getAttribute('aria-describedby')
        const described = describedBy
          ? Array.from(document.querySelectorAll(describedBy.split(' ').map(id => `#${id}`).join(','))).map(n => n.textContent ?? '').join(' ')
          : null
        return {
          label,
          describedBy,
          described,
          ariaExpanded: el.getAttribute('aria-expanded'),
          ariaPressed: el.getAttribute('aria-pressed'),
          title: el.getAttribute('title'),
          disabled: (el as HTMLButtonElement).disabled ?? false,
          classes: el.className,
        }
      },
      /** Element geometry by testid (SX-01 same-geometry assertion). */
      boxOf: (selector: string) => {
        const el = document.querySelector(selector) as HTMLElement | null
        if (!el) return null
        const r = el.getBoundingClientRect()
        return { width: Math.round(r.width), height: Math.round(r.height) }
      },
      svgClassOf: (selector: string) => {
        const svg = document.querySelector(`${selector} svg`) ?? document.querySelector(selector)
        return svg ? svg.getAttribute('class') : null
      },
      /**
       * U0 body-layer probe — the page-evaluated form of the Plan §9
       * findLeftoverBodyLayers audit. Deliberately a HARNESS-LOCAL
       * implementation: the production body-layer-registry / audit module is
       * a LATER unit's deliverable and must not be imported (or stubbed)
       * from a U0 harness.
       *
       * Scans the DIRECT element children of document.body and reports every
       * node outside the allowlist: #root, SCRIPT/STYLE/LINK/TEMPLATE,
       * vite-error-overlay, [data-sonner-toaster], section[aria-live],
       * [data-body-layer-persistent]. Attached signal: when the Radix modal
       * contract left body.style.pointerEvents === 'none', a
       * BODY_POINTER_EVENTS_NONE row is appended (Plan §U1 semantics).
       * Review P3-5: the allowlist is now EXACTLY the renderer audit's
       * (body-layer-audit.ts) — TEMPLATE absorbed from the poo368 probe.
       */
      bodyLayers: () => {
        const ALLOWED_TAGS = new Set(['script', 'style', 'link', 'template'])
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
    }
    ;(window as unknown as Record<string, unknown>).__harness = api
    ;(window as unknown as Record<string, unknown>).__poo449 = api
    setReady(true)
  }, [store, tabShell, theme])

  return null
}

/** The one route table this harness drives (shared/routes — allSessions). */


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
                                  <div data-testid="poo368-polo-root" className="flex h-full min-h-0 flex-col text-foreground">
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
