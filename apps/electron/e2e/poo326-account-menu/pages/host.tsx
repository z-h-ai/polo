/**
 * poo326-account-menu U8 host page: mounts the PRODUCTION renderer stack —
 * TabShellProvider + production TabShell (TopBar with the account menu /
 * the THREE POO-326 console entries / tab strip + nav controls + TabContent
 * with EmbeddedAdminTabView) — over the fixture electronAPI, mirroring
 * apps/electron/src/renderer/App.tsx's provider layering (poo259 recipe).
 *
 * The AppShell context wires POO-326 EXACTLY like App.tsx:
 *   openAdminConsoleTab   → markAdminConsoleClickOrigin + store.set(openAdminConsoleTabAtom, …)
 *   refreshAdminEntries   → the REAL useAdminEntries controller (App owns it)
 *   onAdminConsoleLeft    → records + throttled entries refresh (the fixture
 *                           space context is static; the space-list read is a
 *                           recorded noop)
 *   onEnterpriseCreated   → the REAL useEnterpriseCreatedNotice toast with a
 *                           fixture name lookup and the fixture space switch
 * The committed space fixture is an ENTERPRISE OWNER (the enterprise-admin
 * gate needs owner/manager); the creator/create gates ride the adminEntries
 * payload served by the stub.
 *
 * The console event timeline (did-start-navigation / did-redirect-navigation
 * / did-navigate / overlay presence) is recorded host-side for the S04
 * login-never-painted assertion (plan U8 测法).
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Provider as JotaiProvider, createStore, useStore } from 'jotai'
import { Toaster } from 'sonner'
import { TooltipProvider } from '@polo-ai/ui'
import { setupI18n, i18n } from '@polo-ai/shared/i18n'
import { initReactI18next } from 'react-i18next'
import '@/index.css'
import { ThemeProvider, useTheme } from '@/context/ThemeContext'
import { ActionRegistryProvider } from '@/actions/registry'
import { FocusProvider } from '@/context/FocusContext'
import { DismissibleLayerProvider } from '@/context/DismissibleLayerContext'
import { ModalProvider } from '@/context/ModalContext'
import { ProductSpaceProvider, type ProductSpaceContextValue } from '@/context/ProductSpaceContext'
import { AppShellProvider, type AppShellContextType } from '@/context/AppShellContext'
import { TabShellProvider, useTabShell } from '@/context/TabShellContext'
import { MemberCatalogProvider } from '@/context/MemberCatalogContext'
import type { AppCatalogInstance } from '@/hooks/useAppCatalog'
import { TabShell } from '@/components/tab-browser/TabShell'
import { openAdminConsoleTabAtom, openPaymentCenterTabAtom } from '@/atoms/tab-browser'
import { useAdminEntries } from '@/hooks/useAdminEntries'
import { useEnterpriseCreatedNotice } from '@/hooks/useEnterpriseCreatedNotice'
import { markAdminConsoleClickOrigin } from '@/lib/admin-console-session'
import type { AdminConsoleTabKind } from '../../../shared/tab-browser-types'

await setupI18n([initReactI18next])

const params = new URLSearchParams(window.location.search)
const initialTheme = (params.get('theme') ?? 'light') as 'light' | 'dark'
await i18n.changeLanguage(params.get('lang') ?? 'zh-Hans')
document.documentElement.lang = 'zh-CN'

const WORKSPACE_ID = 'ws-a'
const ACCOUNT_ID = 'fixture-account'
const PRODUCT_SPACE_ID = 'fixture-space'
const ENTERPRISE_ID = 'org-fixture'

const noop = () => {}
const noopAsync = async () => {}

/** Harness observation logs (read via __poo326.counts()). */
const openConsoleCalls: Array<{ accountId: string; kind: AdminConsoleTabKind; ts: number }> = []
const onAdminConsoleLeftCalls: number[] = []
const refreshEntriesCalls: Array<{ force: boolean; ts: number }> = []
const switchSpaceCalls: string[] = []
const logoutCalls: number[] = []

const harnessStore = createStore()


/** The create-enterprise toast lives INSIDE TabShellProvider
 * (useEnterpriseCreatedNotice needs closeTab), while the AppShell value is
 * assembled ABOVE it — App.tsx owns both scopes at once, this harness
 * delegates through a ref that the inner wiring publishes on mount. */
const onEnterpriseCreatedImpl: { current: (enterpriseId: string) => void } = { current: () => {} }
/** The AppShellHost's unthrottled entries read, for the bridge's
 * clearEntriesThrottle (the entries hook lives ABOVE the TabShell scope). */
const refreshEntriesNowRef: { current: (() => void) | null } = { current: null }

/** The committed space fixture: an ENTERPRISE OWNER space (the admin entry's
 * owner/manager gate), listing the personal space too (AMN-16 shape). */
const ownerSpace = {
  id: PRODUCT_SPACE_ID,
  kind: 'enterprise' as const,
  enterpriseId: ENTERPRISE_ID,
  name: '甲企业',
  role: 'owner' as const,
  accessMode: 'active' as const,
  payer: { userId: ACCOUNT_ID, plan: 'pro' },
}
const personalSpace = {
  id: 'fixture-personal',
  kind: 'personal' as const,
  name: '我的空间',
  accessMode: 'active' as const,
  payer: { userId: ACCOUNT_ID, plan: 'pro' },
}
/** Creation-success name lookup: the stub's fresh ids resolve to a fixture
 * name; anything else resolves from the (fixture) space list. */
const createdNames = new Map<string, string>()

const fixtureSpaceContext = {
  accountId: ACCOUNT_ID,
  activeProductSpaceId: PRODUCT_SPACE_ID,
  activeProductSpace: ownerSpace,
  productSpaces: [personalSpace, ownerSpace],
  allProductSpaces: [personalSpace, ownerSpace],
  membershipListVerified: true,
  personalProductSpaceId: personalSpace.id,
  productSpaceContextKey: `${ACCOUNT_ID}::${PRODUCT_SPACE_ID}::7`,
  contextVersion: 7,
  pendingSwitch: null,
  onSelectProductSpace: (id: string) => { switchSpaceCalls.push(id) },
  onRequestSwitch: async () => {},
  onRecoverActiveProductSpace: async () => true,
  onConfirmStopAndSwitch: noop,
  onRetryFailedStops: noop,
  onRetryTargetLoad: noop,
  onCancelSwitch: noop,
  onDismissTargetAccessLost: noop,
  onStopSwitchExecution: noop,
} as unknown as ProductSpaceContextValue

/** AppShell host: fixture shell value whose POO-326 callbacks are wired
 * EXACTLY like App.tsx (the REAL entries hook, the REAL atom + click-origin
 * marker, the REAL creation toast). */
function AppShellHost({ children }: { children: React.ReactNode }) {
  const store = useStore()
  // POO-326 review 阻塞4 parity: the entries hook is bound to the account —
  // the login-ready read is the hook's own account-change forced read.
  const { entries: adminEntries, refreshIfStale, refreshNow } = useAdminEntries('u-fixture-lin')
  refreshEntriesNowRef.current = refreshNow

  const openAdminConsoleTab = useCallback((scope: { accountId: string; kind: AdminConsoleTabKind }) => {
    openConsoleCalls.push({ ...scope, ts: Date.now() })
    // App.tsx wiring: the click origin marker + the singleton tab atom.
    markAdminConsoleClickOrigin(scope.accountId, scope.kind)
    const titleKey = scope.kind === 'creator-center'
      ? 'topbar.account.creatorCenter'
      : scope.kind === 'create-enterprise'
        ? 'productSpace.switcher.createEnterprise'
        : 'topbar.account.enterpriseAdmin'
    store.set(openAdminConsoleTabAtom, { accountId: scope.accountId, kind: scope.kind, title: i18n.t(titleKey) })
  }, [store])

  const refreshAdminEntries = useCallback((options?: { force?: boolean }) => {
    refreshEntriesCalls.push({ force: Boolean(options?.force), ts: Date.now() })
    if (options?.force) refreshNow()
    else refreshIfStale()
  }, [refreshIfStale, refreshNow])

  const onAdminConsoleLeft = useCallback(() => {
    onAdminConsoleLeftCalls.push(Date.now())
    // The real handler also refreshes the space list (throttled, silent);
    // the fixture space context is static, so this harness records only.
  }, [])

  // App.tsx parity: the hook's account binding owns the login-ready read
  // (阻塞4) — no separate effect here.

  const onEnterpriseCreated = useCallback((enterpriseId: string) => {
    refreshEntriesCalls.push({ force: true, ts: Date.now() })
    refreshNow()
    onEnterpriseCreatedImpl.current(enterpriseId)
  }, [refreshNow])

  const shellValue = useMemo(() => ({
    workspaces: [{ id: WORKSPACE_ID, name: 'Fixture 工作区', rootPath: '/tmp/poo326-fixture', isDefault: true }],
    activeWorkspaceId: WORKSPACE_ID,
    activeWorkspaceSlug: null,
    llmConnections: [],
    workspaceDefaultLlmConnection: undefined,
    chatAccessStatus: null,
    refreshLlmConnections: noopAsync,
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
    onCreateSession: noopAsync,
    onCreateEditPopoverSession: async () => null,
    onSendMessage: noop,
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
    onDeleteSession: async () => true,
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
      userId: 'u-fixture-lin',
      username: 'fixture-lin',
      displayName: '林奕',
    },
    onAdminLogout: async () => {
      logoutCalls.push(Date.now())
      // The real flow ends with the account teardown + console revocation
      // scheduled after it (main/index.ts:1148); the harness mirrors the
      // revoke through the orchestrator control.
      const bridge = (window as unknown as { poo326Bridge?: { control: (m: string) => Promise<unknown> } }).poo326Bridge
      if (bridge) await bridge.control('logout-revoke')
    },
    // POO-326 wiring (App.tsx U7):
    openAdminConsoleTab,
    onAdminConsoleLeft,
    adminEntries,
    refreshAdminEntries,
    onEnterpriseCreated,
  }) as unknown as AppShellContextType, [openAdminConsoleTab, onAdminConsoleLeft, adminEntries, refreshAdminEntries, onEnterpriseCreated])

  return (
    <AppShellProvider value={shellValue}>
      {children}
    </AppShellProvider>
  )
}

/** Fixture polo surface — never observed by the scenarios. */
function FixturePoloSurface() {
  return (
    <div className="flex h-full items-center justify-center text-sm text-muted-foreground" data-testid="poo326-polo-fixture">
      poo326 fixture assistant surface
    </div>
  )
}

/** Tab-shell bridge: production context handles + harness counters for the
 * orchestrator. */
interface Poo326Bridge {
  ready: boolean
  shellReady?: boolean
  navControls: () => { canGoBack: boolean; canGoForward: boolean; isLoading: boolean } | null
  reloadActiveTab: () => boolean
  closeConsoleTab: (kind: AdminConsoleTabKind) => boolean
  counts: () => {
    open: number
    left: number
    refreshEntries: number
    forcedRefreshEntries: number
    switches: number
    /** The recorded 切换过去 targets: the matched space's own ProductSpace id
     * when the fresh enterprise has a fixture entry, else the enterprise id
     * (r2 review 建议6: production-isomorphic creation chain). */
    switchTargets: string[]
    logouts: number
  }
  activeTabId: () => string
  openTabs: () => Array<{ id: string; type: string; title: string; isLoading: boolean }>
  consoleEvents: () => Array<{ event: string; url: string; overlay: boolean; ts: number }>
  markCreatedName: (enterpriseId: string, name: string) => void
  clearEntriesThrottle: () => void
}

declare global {
  interface Window {
    __poo326: Poo326Bridge
    poo326Bridge?: { launch: () => Promise<Record<string, unknown>>; control: (method: string, args?: unknown) => Promise<unknown> }
  }
}

/** Host-side console navigation timeline: every webview added to the document
 * (the production tab machinery mounts them) records navigation events plus
 * whether the admin overlay covered it. */
const consoleTimeline: Array<{ event: string; url: string; overlay: boolean; ts: number }> = []
function recordConsoleEvent(event: string, element: Element) {
  const rawUrl = (element as unknown as { getURL?: () => string }).getURL?.()
  ?? (element as unknown as { src?: string }).src ?? ''
  let url = ''
  try { url = new URL(rawUrl, 'http://stub.invalid').pathname + new URL(rawUrl, 'http://stub.invalid').search } catch { url = String(rawUrl).slice(0, 80) }
  const overlay = Boolean(document.querySelector('[data-testid="admin-console-overlay"]'))
  consoleTimeline.push({ event, url, overlay, ts: Date.now() })
}
function watchWebviews() {
  const attach = (element: Element) => {
    for (const event of ['did-start-navigation', 'did-redirect-navigation', 'did-navigate', 'did-navigate-in-page']) {
      element.addEventListener(event, () => recordConsoleEvent(event, element))
    }
  }
  for (const element of document.querySelectorAll('webview')) attach(element)
  const observer = new MutationObserver(mutations => {
    for (const mutation of mutations) {
      for (const node of mutation.addedNodes) {
        if (node instanceof Element && node.tagName === 'WEBVIEW') attach(node)
      }
    }
  })
  observer.observe(document.body, { childList: true, subtree: true })
}

function WorkbenchBridge() {
  const { isReady, activeWebAppNavigation, closeTab, openTabs, activeTabId } = useTabShell()
  const theme = useTheme()
  const [, setTick] = useState(0)
  useEffect(() => { setTick(t => t + 1) }, [openTabs, activeTabId, activeWebAppNavigation])
  useEffect(() => { watchWebviews() }, [])

  // The inner half of the U7 wiring (inside TabShellProvider): the REAL
  // creation toast, isomorphic with App.tsx's r1 阻塞1 fix — the reported id
  // is an ENTERPRISE id, so the name lookup matches
  // `kind === 'enterprise' && enterpriseId` (NOT the ProductSpace id), and
  // the switch rides the matched space's OWN space id. The createdNames map
  // stands in for the fresh list read: the stub's dynamic ids
  // (org-stub-<n>) have no static fixture entry, and for those the recorder
  // notes the enterprise id itself (there is no ProductSpace id to know).
  const { showEnterpriseCreatedToast } = useEnterpriseCreatedNotice()
  useEffect(() => {
    onEnterpriseCreatedImpl.current = (enterpriseId: string) => {
      const space = (fixtureSpaceContext.productSpaces as Array<{ id: string; kind: string; enterpriseId?: string; name: string }>)
        .find(s => s.kind === 'enterprise' && s.enterpriseId === enterpriseId)
      const name = createdNames.get(enterpriseId) ?? space?.name
      if (!name) return
      showEnterpriseCreatedToast({ id: enterpriseId, name }, () => {
        switchSpaceCalls.push(space?.id ?? enterpriseId)
      })
    }
  }, [showEnterpriseCreatedToast])

  useEffect(() => {
    window.__poo326 = {
      ready: true,
      navControls: () => activeWebAppNavigation
        ? {
            canGoBack: activeWebAppNavigation.canGoBack,
            canGoForward: activeWebAppNavigation.canGoForward,
            isLoading: activeWebAppNavigation.isLoading,
          }
        : null,
      reloadActiveTab: () => {
        if (!activeWebAppNavigation) return false
        activeWebAppNavigation.reloadOrStop()
        return true
      },
      closeConsoleTab: (kind: AdminConsoleTabKind) => {
        const id = kind === 'creator-center' ? 'admin-console-creator'
          : kind === 'create-enterprise' ? 'admin-console-create-enterprise' : 'admin-console-enterprise'
        if (!openTabs.some(t => t.id === id)) return false
        closeTab(id)
        return true
      },
      counts: () => ({
        open: openConsoleCalls.length,
        left: onAdminConsoleLeftCalls.length,
        refreshEntries: refreshEntriesCalls.length,
        forcedRefreshEntries: refreshEntriesCalls.filter(c => c.force).length,
        switches: switchSpaceCalls.length,
        switchTargets: [...switchSpaceCalls],
        logouts: logoutCalls.length,
      }),
      activeTabId: () => activeTabId,
      openTabs: () => openTabs.map(t => ({ id: t.id, type: t.type, title: t.title, isLoading: Boolean(t.isLoading) })),
      consoleEvents: () => [...consoleTimeline],
      markCreatedName: (enterpriseId: string, name: string) => { createdNames.set(enterpriseId, name) },
      // Test-only throttle bypass for the entries hook: the orchestrator runs
      // several scenarios inside one 60s window and the gates must re-read.
      clearEntriesThrottle: () => { refreshEntriesNowRef.current?.() },
    }
    window.__poo326.ready = isReady
  }, [isReady, activeWebAppNavigation, closeTab, openTabs, activeTabId, theme])
  return null
}

/** The fixture MemberCatalog instance (poo221/poo196/poo259 injection
 * contract): a never-loaded stub. */
function useFixtureCatalogStub(): AppCatalogInstance {
  return useMemo(() => ({
    productSpace: fixtureSpaceContext,
    state: {
      catalog: null, loading: true, refreshing: false, warningCode: null, errorCode: null,
      statusErrorCode: null, statusErrorScopeKeys: {}, statusLoadingScopeKeys: {},
      accessMode: null, statuses: {}, installStates: {}, creatorCircles: [], host: null,
    },
    creatorCircles: [],
    sync: async () => {},
    getInstallState: () => null,
    scopeKeyForApp: () => 'fixture-catalog-scope',
    uninstallProductSpaceBundle: async () => {},
  }) as unknown as AppCatalogInstance, [])
}

function Root() {
  const catalogStub = useFixtureCatalogStub()
  return (
    <JotaiProvider store={harnessStore}>
      <ThemeProvider defaultMode={initialTheme} activeWorkspaceId={WORKSPACE_ID}>
        <TooltipProvider delayDuration={0}>
          <ActionRegistryProvider>
            <FocusProvider>
              <DismissibleLayerProvider>
                <ModalProvider>
                  <AppShellHost>
                    <ProductSpaceProvider value={fixtureSpaceContext}>
                      <MemberCatalogProvider catalog={catalogStub}>
                        <TabShellProvider
                          workspaceId={WORKSPACE_ID}
                          productSpaceScope={{ accountId: ACCOUNT_ID, productSpaceId: PRODUCT_SPACE_ID }}
                        >
                          <TabShell renderPolo={() => <FixturePoloSurface />} />
                          <WorkbenchBridge />
                        </TabShellProvider>
                      </MemberCatalogProvider>
                    </ProductSpaceProvider>
                  </AppShellHost>
                  {/* The production toast corner (rule 07: 右上角、带关闭按钮). */}
                  <Toaster position="top-right" visibleToasts={4} />
                </ModalProvider>
              </DismissibleLayerProvider>
            </FocusProvider>
          </ActionRegistryProvider>
        </TooltipProvider>
      </ThemeProvider>
    </JotaiProvider>
  )
}

const rootEl = document.getElementById('root')
if (rootEl) createRoot(rootEl).render(<Root />)
