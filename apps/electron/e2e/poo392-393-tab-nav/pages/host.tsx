/**
 * POO-392/393 tab-nav harness host page: the REAL shell composition, one
 * level above poo368 — production `TabShell` (workbench bar + tab strip + tab
 * surfaces) whose polo surface is the production `AppShell` over a fixture
 * AppShell context and seeded session atoms, PLUS the production
 * `ClientPageProvider` route stack (the App-level N1 provider poo368 did not
 * need): home reactivation truncates the route stack, ⌘[ walks it, and the
 * home surface routes through the production ClientHomeRouter
 * (home/circles/circle-detail — the fixture circles pages render their honest
 * failure faces over the memberCircles failure bridge).
 *
 * Provider order mirrors App.tsx's ready branch (AppShellProvider >
 * ProductSpaceProvider > MemberCatalogProvider > ClientPageProvider >
 * TabShellProvider > TabShell > NavigationProvider > AppShell). The native
 * menu subscriptions (onMenuOpenSettings → toggle, onMenuKeyboardShortcuts →
 * shortcuts) mirror App.tsx's effect — this page IS the App stand-in.
 * Every business component under this page is production source; only the
 * account / transport / storage boundaries are isolated fixtures.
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
import { FocusProvider, useFocusContext } from '@/context/FocusContext'
import { EscapeInterruptProvider } from '@/context/EscapeInterruptContext'
import { DismissibleLayerProvider } from '@/context/DismissibleLayerContext'
import { ModalProvider } from '@/context/ModalContext'
import { ProductSpaceProvider, type ProductSpaceContextValue } from '@/context/ProductSpaceContext'
import { AppShellProvider, type AppShellContextType } from '@/context/AppShellContext'
import { MemberCatalogProvider } from '@/context/MemberCatalogContext'
import type { AppCatalogInstance } from '@/hooks/useAppCatalog'
import { TabShellProvider, useTabShell } from '@/context/TabShellContext'
import { ClientPageProvider, useOptionalClientPage, type ClientPageRoute } from '@/context/ClientPageContext'
import { TabShell } from '@/components/tab-browser/TabShell'
import { ActionRegistryProvider } from '@/actions'
import { replaceLoadedSessionAtom } from '@/atoms/sessions'
import {
  openProjectTabAtom,
  openTabsAtom,
  activeTabIdAtom,
  committedSpaceKindAtom,
  settingsTabSubpageAtom,
  lastNonSettingsTabIdAtom,
} from '@/atoms/tab-browser'
import {
  rightPaneSurfaceHiddenSuspendAtom,
  rightPaneProjectOverlaySuspendAtom,
  rightPaneSuspendedAtom,
  rightPaneSurfaceFoldedAtom,
} from '@/atoms/right-pane-suspension'
import { openGlobalSettings, navigate, routes, NAVIGATE_EVENT } from '@/lib/navigate'
import { DEFAULT_SETTINGS_SUBPAGE } from '../../../src/shared/settings-registry'
import { publishOpenProjectSkillsView } from '@/components/project-skills/project-skills-utils'
import { publishOpenProjectPromptsView } from '@/components/project-prompts/project-prompts-utils'
import { AppShell } from '@/components/app-shell/AppShell'
import {
  CURRENT_USER_ID,
  PRODUCT_SPACE_ID,
  PROJECT_ID,
  PROJECT_NAME,
  SESSION_PLAIN,
  SESSION_PROJECT,
  SESSION_PROCESSING,
  WORKSPACE_ID,
  productSpaceContextValue,
  sessionsById,
} from '../fixture-data'

await setupI18n([initReactI18next])

// Diagnostic lane: an uncaught render error kills the whole shell — surface
// the STACK (the console-message pipeline only carries the message).
window.addEventListener('error', (event) => {
  console.error('[poo392-host-error]', event.error?.stack ?? event.message)
})

const params = new URLSearchParams(window.location.search)
const initialLang = params.get('lang') ?? 'zh-Hans'
const initialTheme = (params.get('theme') ?? 'light') as 'light' | 'dark'
await i18n.changeLanguage(initialLang)
document.documentElement.lang = initialLang

/** OS-action records (PlatformProvider callbacks) — recorded, never executed. */
const osActions: Array<{ action: string; target: string; at: string }> = []

/** The physical key code the action registry's special-key bindings match
 * on (see registry.tsx matchesHotkey: `,`→Comma, `[`→BracketLeft, …). */
function codeForKey(key: string): string | undefined {
  if (/^[a-zA-Z]$/.test(key)) return `Key${key.toUpperCase()}`
  if (/^[0-9]$/.test(key)) return `Digit${key}`
  switch (key) {
    case ',': return 'Comma'
    case '.': return 'Period'
    case '[': return 'BracketLeft'
    case ']': return 'BracketRight'
    case '/': return 'Slash'
    case '=': return 'Equal'
    case '-': return 'Minus'
    case 'Escape': return 'Escape'
    case 'Enter': return 'Enter'
    case 'Tab': return 'Tab'
    case 'ArrowLeft': return 'ArrowLeft'
    case 'ArrowRight': return 'ArrowRight'
    default: return undefined
  }
}

const sendMessageLog: Array<{ sessionId: string; message: string }> = []
const createSessionLog: Array<{ at: string }> = []
const navigateLog: Array<{ route: string; at: string }> = []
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
// Polo tab hidden — the production committed-space shape). TabShellProvider's
// bridge re-publishes the same kind from the ProductSpaceProvider value.
harnessStore.set(committedSpaceKindAtom, 'enterprise')

const spaceContext = productSpaceContextValue as unknown as ProductSpaceContextValue

/** The AppShell boundary: the trusted callbacks the shell's tree reads. The
 * shape mirrors poo368's proven shell value, with the POO-392 settings
 * entries wired EXACTLY like App.tsx does (account menu 设置 → open intent on
 * the app category; ⌘,/menu → toggle; shortcuts → shortcuts category). ONE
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
    getDraft: () => '',
    getDraftAttachmentRefs: () => [],
    hydrateDraftAttachments: async () => [],
    enabledSources: [],
    skills: [],
    labels: [],
    sessionStatuses: [],
    enabledModes: ['safe', 'ask', 'allow-all'],
    sessionOptions: new Map(),
    onCreateSession: async () => {
      createSessionLog.push({ at: new Date().toISOString() })
      return sessionsById[SESSION_PROJECT]
    },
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
    onClearActiveViewingSession: noop,
    onSessionStatusChange: noop,
    onDeleteSession: noopAsyncTrue,
    onRespondToPermission: noop,
    onRespondToCredential: noop,
    onRespondToQuestion: noopAsync,
    onOpenFile: noop,
    onOpenUrl: noop,
    onSelectWorkspace: noopAsync,
    // POO-392: the settings entries ride the App.tsx wiring verbatim.
    onOpenSettings: () => { openGlobalSettings(DEFAULT_SETTINGS_SUBPAGE) },
    onOpenSettingsToggle: () => { openGlobalSettings(null, 'toggle') },
    onOpenKeyboardShortcuts: () => { openGlobalSettings('shortcuts') },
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
 * Mounted INSIDE TabShellProvider (tab actions), INSIDE FocusProvider (zone
 * probe) and reads the ClientPage route stack through the optional reader. */
function HarnessBridge() {
  const store = useStore()
  const tabShell = useTabShell()
  const focus = useFocusContext()
  const clientPage = useOptionalClientPage()
  const theme = useTheme()
  const [ready, setReady] = useState(false)

  useEffect(() => {
    // Navigate-event recorder: the same window event every production call
    // site dispatches through lib/navigate (⌘T's action/new-session, session
    // selection, settings hand-offs).
    const recordNavigate = (event: Event) => {
      const route = (event as CustomEvent<{ route?: unknown }>).detail?.route
      navigateLog.push({ route: typeof route === 'string' ? route : String(route), at: new Date().toISOString() })
    }
    window.addEventListener(NAVIGATE_EVENT, recordNavigate)
    // Native menu subscriptions — the App.tsx wiring verbatim (this page is
    // the App stand-in; the orchestrator emits the `stub:*` channels).
    const unsubSettings = window.electronAPI.onMenuOpenSettings(() => {
      openGlobalSettings(null, 'toggle')
    })
    const unsubShortcuts = window.electronAPI.onMenuKeyboardShortcuts(() => {
      openGlobalSettings('shortcuts')
    })

    const api = {
      ready: true,
      sessions: { project: SESSION_PROJECT, plain: SESSION_PLAIN, processing: SESSION_PROCESSING },
      // ── TabShell actions (the REAL context functions the bar calls) ──
      activateHome: () => { tabShell.activateHome(); return true },
      activateTab: (tabId: string) => { tabShell.activateTab(tabId); return true },
      reactivateTab: (tabId: string) => { tabShell.reactivateTab(tabId); return true },
      closeTab: (tabId: string) => { tabShell.closeTab(tabId); return true },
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
      // ── atom probes (the process-global tab model the context derives from) ──
      openTabIdsRaw: () => store.get(openTabsAtom).map(t => ({ id: t.id, type: t.type })),
      settingsSubpage: () => store.get(settingsTabSubpageAtom),
      /** Reset the settings category to the default (scenario-reset hygiene;
       * the same write TabShellProvider's hydrate performs per scope). */
      resetSettingsSubpage: () => {
        store.set(settingsTabSubpageAtom, DEFAULT_SETTINGS_SUBPAGE)
        return true
      },
      lastNonSettingsTabId: () => store.get(lastNonSettingsTabIdAtom),
      committedKind: () => store.get(committedSpaceKindAtom),
      rightPaneSuspended: () => store.get(rightPaneSuspendedAtom),
      rightPaneSurfaceFolded: () => store.get(rightPaneSurfaceFoldedAtom),
      rightPaneSurfaceHiddenSource: () => store.get(rightPaneSurfaceHiddenSuspendAtom),
      rightPaneOverlaySource: () => store.get(rightPaneProjectOverlaySuspendAtom),
      // ── ClientPage route stack (the N1 provider the App mounts) ──
      clientPageRoute: () => clientPage?.route ?? null,
      clientPageCanGoBack: () => clientPage?.canGoBack ?? false,
      clientPageNavigate: (route: ClientPageRoute) => { clientPage?.navigate(route); return true },
      clientPageBack: () => { clientPage?.back(); return true },
      // ── navigation (the same lib the production call sites use) ──
      gotoSession: (sessionId: string) => { navigate(routes.view.allSessions(sessionId)); return true },
      gotoAllSessions: () => { navigate(routes.view.allSessions()); return true },
      navigateRoute: (route: string) => { navigate(route as never); return true },
      openGlobalSettings: (subpage?: string | null, intent?: 'open' | 'toggle') => {
        openGlobalSettings(subpage === undefined ? null : (subpage as never), intent ?? 'open')
        return true
      },
      openSkillsView: () => { publishOpenProjectSkillsView({ projectId: PROJECT_ID }); return true },
      openPromptsView: () => { publishOpenProjectPromptsView({ projectId: PROJECT_ID }); return true },
      // ── keyboard (window-dispatched keydown: the registry's capture
      // listener and TabShell's bubble listener both receive it). `code` is
      // derived from the key — the action registry matches special keys
      // (` `,`[`,`]`,… bindings) by their PHYSICAL code, so a code-less
      // synthetic event would silently never fire them. ──
      pressKey: (spec: { key: string; meta?: boolean; ctrl?: boolean; shift?: boolean; alt?: boolean }) => {
        const base: KeyboardEventInit & { bubbles: boolean; cancelable: boolean } = {
          key: spec.key,
          code: codeForKey(spec.key),
          metaKey: spec.meta === true,
          ctrlKey: spec.ctrl === true,
          shiftKey: spec.shift === true,
          altKey: spec.alt === true,
          bubbles: true,
          cancelable: true,
        }
        window.dispatchEvent(new KeyboardEvent('keydown', base))
        window.dispatchEvent(new KeyboardEvent('keyup', base))
        return true
      },
      pressEscape: () => {
        const base = { bubbles: true, cancelable: true, view: window, key: 'Escape', code: 'Escape', keyCode: 27, which: 27 }
        document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', base))
        window.dispatchEvent(new KeyboardEvent('keydown', base))
        return true
      },
      /** Poll for the selector's reappearance and snapshot the GHOST in the
      * act: element count, ancestor testids, and the current skills-view
      * siblings — the diagnostic for a closed view that re-renders its
      * detail page. */
      ghostWatch: (selector: string, ms: number) => new Promise<unknown>((resolve) => {
        const end = Date.now() + ms
        const ticks: Array<Record<string, unknown>> = []
        const tick = () => {
          const nodes = Array.from(document.querySelectorAll(selector)) as HTMLElement[]
          ticks.push({
            at: Date.now(),
            count: nodes.length,
            chains: nodes.map(n => {
              const chain: Array<string> = []
              let cur: HTMLElement | null = n
              for (let i = 0; i < 5 && cur; i++) {
                chain.push(`${cur.tagName.toLowerCase()}${cur.getAttribute('data-testid') ? '#' + cur.getAttribute('data-testid') : ''}`)
                cur = cur.parentElement
              }
              return chain.join(' < ')
            }),
            siblings: {
              listPanel: Boolean(document.querySelector('[data-testid="project-skills-list-panel"]')),
              emptyBack: Boolean(document.querySelector('[data-testid="project-skills-empty-back"]')),
              chatInput: Boolean(document.querySelector('[data-testid="chat-input"]')),
            },
          })
          if (nodes.length > 0 || Date.now() >= end) {
            resolve({ ticks, doneAt: Date.now(), sawGhost: nodes.length > 0 })
            return
          }
          setTimeout(tick, 120)
        }
        tick()
      }),
      /** The hasOpenOverlay() inputs (overlay-detection.ts's selector list +
      * the dismissible-layer bridge top layer) — the diagnostic face for the
      * registry's Esc action gates. */
      overlayProbe: () => {
        const selectors = [
          '[data-slot="dialog-content"]', '[role="dialog"]', '[role="alertdialog"]',
          '[data-slot="drawer-content"]', '[data-slot="dropdown-menu-content"]',
          '[data-slot="context-menu-content"]', '[data-slot="popover-content"]',
          '[data-slot="select-content"]', '[data-inline-menu]',
          '[data-ca-island-dialog="true"][data-state="open"]',
        ]
        const hits = selectors
          .map(sel => ({ sel, el: document.querySelector(sel) }))
          .filter((h): h is { sel: string; el: Element } => h.el !== null)
          .map(h => ({
            selector: h.sel,
            testid: h.el.getAttribute('data-testid'),
            snippet: (h.el.outerHTML ?? '').slice(0, 150),
          }))
        const bridge = ((globalThis as unknown as Record<string, { hasOpenLayers?: () => boolean; getTopLayer?: () => { id: string; type: string } | null } | null>).__poloAiDismissibleLayerBridge__) ?? null
        return {
          hits,
          hasOpenLayers: bridge ? bridge.hasOpenLayers?.() ?? false : false,
          topLayer: bridge?.getTopLayer?.() ?? null,
        }
      },
      /** Focus the selector's first focusable descendant (or itself) and
      * dispatch Escape there — the path Radix overlays reliably answer when
      * the window-level dispatch misses the layer's document listener. */
      pressEscapeOn: (selector: string) => {
        const root = document.querySelector(selector)
        const target = (root?.querySelector('input, textarea, [tabindex], button') as HTMLElement | null) ?? (root as HTMLElement | null)
        if (!target) return false
        target.focus()
        const base = { bubbles: true, cancelable: true, view: window, key: 'Escape', code: 'Escape', keyCode: 27, which: 27 }
        target.dispatchEvent(new KeyboardEvent('keydown', base))
        window.dispatchEvent(new KeyboardEvent('keydown', base))
        return true
      },
      /** Dismiss Radix menu/popover layers: Escape + a trusted-shape
       * pointer-down OUTSIDE every layer (Radix's onPointerDownOutside
       * path). Answers whether any [role="menu"] content survived. */
      dismissMenus: () => {
        const base = {
          bubbles: true, cancelable: true, view: window,
          clientX: 2, clientY: window.innerHeight - 2, button: 0, buttons: 1,
        }
        document.body.dispatchEvent(new PointerEvent('pointerdown', { ...base, pointerId: 1, isPrimary: true, pointerType: 'mouse' }))
        document.body.dispatchEvent(new MouseEvent('mousedown', base))
        document.body.dispatchEvent(new PointerEvent('pointerup', { ...base, pointerId: 1, isPrimary: true, pointerType: 'mouse' }))
        document.body.dispatchEvent(new MouseEvent('mouseup', base))
        const esc = { bubbles: true, cancelable: true, view: window, key: 'Escape', code: 'Escape', keyCode: 27, which: 27 }
        document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', esc))
        window.dispatchEvent(new KeyboardEvent('keydown', esc))
        return document.querySelectorAll('[role="menu"]').length === 0
      },
      // ── focus zone probe (the registry's ⌃1/⌃2/⌃3 actions land here) ──
      focusZone: () => focus.currentZone,
      // ── logs ──
      navigateLog: () => navigateLog.map(e => ({ ...e })),
      createSessionLog: () => createSessionLog.map(e => ({ ...e })),
      sendMessageLog,
      osActions: () => osActions.map(a => ({ ...a })),
      osActionCount: () => osActions.length,
      // ── DOM probes (poo261/poo368 contract) ──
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
      /** Click the FIRST VISIBLE match (multiple mounted copies stay alive —
       * the hidden ones must not eat the click). */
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
      /** Click the first visible button under `containerSelector` whose
       * trimmed innerText equals or contains `text` (the sidebar rows carry
       * no testids — production copy IS the selector). */
      clickByText: (containerSelector: string, text: string) => {
        const container = document.querySelector(containerSelector)
        if (!container) return false
        const nodes = Array.from(container.querySelectorAll('button, [role="button"], [role="menuitem"]')) as HTMLElement[]
        const el = nodes.find(n => {
          const t = (n.textContent ?? '').trim()
          const r = n.getBoundingClientRect()
          return (t === text || t.includes(text)) && r.width > 0 && r.height > 0 && n.offsetParent !== null
        })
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
      /** A pointer-down/up/move DRAG on an element without click. */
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
      /** Form input setter for <input> AND <textarea> (the native prototype
       * value setter + input event — plain assignment does not update React). */
      setInputValue: (selector: string, value: string) => {
        const el = document.querySelector(selector) as HTMLInputElement | HTMLTextAreaElement | null
        if (!el) return false
        const proto = el instanceof HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
        setter?.call(el, value)
        el.dispatchEvent(new Event('input', { bubbles: true }))
        return true
      },
      inputValue: (selector: string) => {
        const el = document.querySelector(selector) as HTMLInputElement | HTMLTextAreaElement | null
        return el ? el.value : null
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
      boxOf: (selector: string) => {
        const el = document.querySelector(selector) as HTMLElement | null
        if (!el) return null
        const r = el.getBoundingClientRect()
        return { width: Math.round(r.width), height: Math.round(r.height) }
      },
      ariaOf: (selector: string) => {
        const el = document.querySelector(selector) as HTMLElement | null
        if (!el) return null
        return {
          label: el.getAttribute('aria-label'),
          ariaExpanded: el.getAttribute('aria-expanded'),
          ariaPressed: el.getAttribute('aria-pressed'),
          ariaChecked: el.getAttribute('aria-checked'),
          ariaCurrent: el.getAttribute('aria-current'),
          title: el.getAttribute('title'),
          disabled: (el as HTMLButtonElement).disabled ?? false,
        }
      },
      activeElementInfo: () => {
        const el = document.activeElement as HTMLElement | null
        if (!el) return null
        return {
          tag: el.tagName.toLowerCase(),
          testid: el.getAttribute('data-testid'),
          ariaLabel: el.getAttribute('aria-label'),
          inTopbar: Boolean(el.closest('[data-testid="app-topbar"]')),
          inSidebar: Boolean(el.closest('[data-testid="app-topbar"]') === null && el.closest('aside, [data-panel-role="navigator"]')),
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
      blurActive: () => {
        ;(document.activeElement as HTMLElement | null)?.blur()
        return true
      },
      lang: () => i18n.resolvedLanguage ?? i18n.language,
      setLang: async (next: string) => {
        await i18n.changeLanguage(next)
        return true
      },
      setTheme: (mode: 'light' | 'dark') => theme.setMode(mode),
      theme: () => (theme.isDark ? 'dark' : 'light'),
      t: (key: string, opts?: Record<string, unknown>) => i18n.t(key, opts),
      reset: () => {
        sendMessageLog.length = 0
        navigateLog.length = 0
        createSessionLog.length = 0
        return true
      },
    }
    ;(window as unknown as Record<string, unknown>).__harness = api
    ;(window as unknown as Record<string, unknown>).__poo392 = api
    setReady(true)
    return () => {
      window.removeEventListener(NAVIGATE_EVENT, recordNavigate)
      unsubSettings()
      unsubShortcuts()
    }
  }, [store, tabShell, theme, focus, clientPage])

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
                          {/* N1 (App.tsx order): the ClientPage route stack sits
                          INSIDE the space boundary and OUTSIDE TabShell. */}
                          <ClientPageProvider
                            scope={{
                              accountId: CURRENT_USER_ID,
                              productSpaceId: PRODUCT_SPACE_ID,
                              epoch: 1,
                            }}
                          >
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
                                    <div data-testid="poo392-polo-root" className="flex h-full min-h-0 flex-col text-foreground">
                                      <AppShell contextValue={shellValue} defaultLayout={[20, 32, 48]} />
                                    </div>
                                  </NavigationProvider>
                                )}
                              />
                              <HarnessBridge />
                            </TabShellProvider>
                          </ClientPageProvider>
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
