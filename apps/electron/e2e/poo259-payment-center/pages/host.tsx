/**
 * poo259-payment-center U7 host page: mounts the PRODUCTION renderer stack —
 * TabShellProvider + production TabShell (TopBar with the account menu /
 * payment entry / tab strip / nav controls + TabContent with
 * PaymentCenterView) — over the fixture electronAPI, mirroring
 * apps/electron/src/renderer/App.tsx's provider layering (poo221 recipe).
 *
 * The AppShell context wires POO-259 EXACTLY like App.tsx:
 *   openPaymentCenter  → store.set(openPaymentCenterTabAtom, { ...scope, title: i18n.t('topbar.account.payment') })
 *   onPaymentCenterLeft → handleRecheckBilling({ silent: true })
 * with the two harness mirrors RECORDING the calls (recheck is silent: no
 * toasts — same as the production silent path).
 *
 * BEFORE-tree compatibility (the SAME file builds against base 949e1b473):
 * `openPaymentCenterTabAtom` is resolved through a dynamic import that yields
 * null on the baseline (no atom there) — the baseline
 * useAdminPaymentHandoff never calls openPaymentCenter, so the browser flow
 * stays intact and the shell value's extra key is inert.
 *
 * The polo surface (renderPolo) is a harness fixture: none of the S01–S11
 * scenarios observe the assistant surface.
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

await setupI18n([initReactI18next])

const params = new URLSearchParams(window.location.search)
const initialTheme = (params.get('theme') ?? 'light') as 'light' | 'dark'
await i18n.changeLanguage(params.get('lang') ?? 'zh-Hans')
document.documentElement.lang = 'zh-CN'

const WORKSPACE_ID = 'ws-a'
const ACCOUNT_ID = 'fixture-account'
const PRODUCT_SPACE_ID = 'fixture-space'
const PAYMENT_TAB_ID = 'payment-center' // = shared PAYMENT_CENTER_TAB_ID (constant in the after tree)

const noop = () => {}
const noopAsync = async () => {}
const noopAsyncTrue = async () => true

/** Harness observation logs (read via __poo259.counts()). */
const openPaymentCenterCalls: unknown[] = []
const onPaymentCenterLeftCalls: number[] = []
const recheckBillingCalls: Array<{ silent: boolean; ts: number }> = []

/** The POO-259 open-or-focus atom, resolved WITHOUT a static import so this
 * file also builds against the baseline tree (where the atom does not exist). */
let paymentTabAtom: unknown = null
try {
  const mod = await import('@/atoms/tab-browser') as unknown as Record<string, unknown>
  paymentTabAtom = mod['openPaymentCenterTabAtom'] ?? null
} catch {
  paymentTabAtom = null
}

const harnessStore = createStore()

/** The committed space fixture: PERSONAL (the payment entry's
 * canOpenPayment gate passes for personal spaces — journey #1 role split). */
const fixtureSpaceContext = {
  accountId: ACCOUNT_ID,
  activeProductSpaceId: PRODUCT_SPACE_ID,
  activeProductSpace: {
    id: PRODUCT_SPACE_ID,
    kind: 'personal' as const,
    name: '我的空间',
    accessMode: 'active' as const,
    payer: { userId: ACCOUNT_ID, plan: 'pro' },
  },
  productSpaces: [
    {
      id: PRODUCT_SPACE_ID,
      kind: 'personal' as const,
      name: '我的空间',
      accessMode: 'active' as const,
      payer: { userId: ACCOUNT_ID, plan: 'pro' },
    },
  ],
  allProductSpaces: [
    {
      id: PRODUCT_SPACE_ID,
      kind: 'personal' as const,
      name: '我的空间',
      accessMode: 'active' as const,
      payer: { userId: ACCOUNT_ID, plan: 'pro' },
    },
  ],
  membershipListVerified: true,
  personalProductSpaceId: PRODUCT_SPACE_ID,
  productSpaceContextKey: `${ACCOUNT_ID}::${PRODUCT_SPACE_ID}::7`,
  contextVersion: 7,
  pendingSwitch: null,
  onSelectProductSpace: noop,
  onRecoverActiveProductSpace: noopAsyncTrue,
  onConfirmStopAndSwitch: noop,
  onRetryFailedStops: noop,
  onRetryTargetLoad: noop,
  onCancelSwitch: noop,
  onDismissTargetAccessLost: noop,
  onStopSwitchExecution: noop,
} as unknown as ProductSpaceContextValue

/** AppShell host: fixture shell value whose POO-259 callbacks are wired
 * EXACTLY like App.tsx (store.set(openPaymentCenterTabAtom, …) and
 * handleRecheckBilling({ silent: true })) with the harness mirrors recording. */
function AppShellHost({ children }: { children: React.ReactNode }) {
  const store = useStore()
  const openPaymentCenter = useCallback((scope: { accountId: string; productSpaceId: string; workspaceId: string }) => {
    openPaymentCenterCalls.push({ ...scope, ts: Date.now() })
    // App.tsx:2883-2885 — verbatim wiring (atom resolved dynamically for the
    // baseline tree; without the atom this host simply cannot open the tab,
    // which is the exact before-mode expectation).
    if (!paymentTabAtom) return
    store.set(paymentTabAtom as never, { ...scope, title: i18n.t('topbar.account.payment') })
  }, [store])
  const handleRecheckBilling = useCallback(async (options?: { silent?: boolean }) => {
    // App.tsx:2821-2869 harness mirror: the silent path records and resolves
    // (no toasts — the production silent branch skips them too).
    recheckBillingCalls.push({ silent: Boolean(options?.silent), ts: Date.now() })
  }, [])
  // App.tsx:2892-2894 — verbatim shape (wrapped arrow, options object passed).
  const onPaymentCenterLeft = useCallback(() => {
    onPaymentCenterLeftCalls.push(Date.now())
    void handleRecheckBilling({ silent: true })
  }, [handleRecheckBilling])

  const shellValue = useMemo(() => ({
    workspaces: [{ id: WORKSPACE_ID, name: 'Fixture 工作区', rootPath: '/tmp/poo259-fixture', isDefault: true }],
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
      userId: 'u-fixture-lin',
      username: 'fixture-lin',
      displayName: '林奕',
    },
    // POO-259 wiring (App.tsx:3588-3589 / 3654-3655):
    openPaymentCenter,
    onPaymentCenterLeft,
  }) as unknown as AppShellContextType, [openPaymentCenter, onPaymentCenterLeft])

  return (
    <AppShellProvider value={shellValue}>
      {children}
    </AppShellProvider>
  )
}

/** Fixture polo surface (renderPolo) — never observed by the scenarios. */
function FixturePoloSurface() {
  return (
    <div className="flex h-full items-center justify-center text-sm text-muted-foreground" data-testid="poo259-polo-fixture">
      poo259 fixture assistant surface
    </div>
  )
}

/** Tab-shell bridge: exposes the production context handles (nav controls,
 * close/reload drivers) and the harness counters to the orchestrator. */
interface Poo259Bridge {
  ready: boolean
  shellReady?: boolean
  navControls: () => { canGoBack: boolean; canGoForward: boolean; isLoading: boolean } | null
  reloadPaymentTab: () => boolean
  closePaymentTab: () => boolean
  setTheme: (mode: 'light' | 'dark') => boolean
  theme: () => 'light' | 'dark'
  counts: () => { open: number; left: number; recheck: number }
  activeTabId: () => string
  openTabs: () => Array<{ id: string; type: string; title: string; favicon: string | null; isLoading: boolean }>
  revokePaymentCenter: () => Promise<unknown>
  expirePartitionCookie: () => Promise<unknown>
  attachProbe: (partition: string, src: string) => Promise<Record<string, unknown>>
}

declare global {
  interface Window {
    __poo259: Poo259Bridge
    poo259Bridge?: { launch: () => Promise<Record<string, unknown>>; control: (method: string, args?: unknown) => Promise<unknown> }
  }
}

function WorkbenchBridge() {
  const { isReady, activeWebAppNavigation, closeTab, openTabs, activeTabId } = useTabShell()
  const theme = useTheme()
  const [, setTick] = useState(0)
  // Re-publish the bridge whenever the tab strip changes (openTabs identity).
  useEffect(() => { setTick(t => t + 1) }, [openTabs, activeTabId, activeWebAppNavigation])

  useEffect(() => {
    window.__poo259 = {
      ready: true,
      navControls: () => activeWebAppNavigation
        ? {
            canGoBack: activeWebAppNavigation.canGoBack,
            canGoForward: activeWebAppNavigation.canGoForward,
            isLoading: activeWebAppNavigation.isLoading,
          }
        : null,
      reloadPaymentTab: () => {
        if (!activeWebAppNavigation) return false
        activeWebAppNavigation.reloadOrStop()
        return true
      },
      closePaymentTab: () => {
        if (!openTabs.some(t => t.id === PAYMENT_TAB_ID)) return false
        closeTab(PAYMENT_TAB_ID)
        return true
      },
      setTheme: (mode: 'light' | 'dark') => { theme.setMode(mode); return true },
      theme: () => (theme.isDark ? 'dark' : 'light'),
      counts: () => ({
        open: openPaymentCenterCalls.length,
        left: onPaymentCenterLeftCalls.length,
        recheck: recheckBillingCalls.length,
      }),
      activeTabId: () => activeTabId,
      openTabs: () => openTabs.map(t => ({ id: t.id, type: t.type, title: t.title, favicon: t.favicon ?? null, isLoading: Boolean(t.isLoading) })),
      revokePaymentCenter: async () => {
        const bridge = (window as unknown as { poo259Bridge?: { control: (m: string) => Promise<unknown> } }).poo259Bridge
        if (!bridge) return { ok: false }
        return bridge.control('revoke-payment-center')
      },
      expirePartitionCookie: async () => {
        const bridge = (window as unknown as { poo259Bridge?: { control: (m: string) => Promise<unknown> } }).poo259Bridge
        if (!bridge) return { removed: 0 }
        return bridge.control('expire-partition-cookie')
      },
      /** S07 hostile attach probe: mounts a <webview> with the requested
       * partition/src OUTSIDE the production tab machinery and reports whether
       * the gate let it attach (did-attach / getWebContentsId). */
      attachProbe: (partition: string, src: string) => new Promise(resolve => {
        const holder = document.getElementById('poo259-probe-holder')
        if (!holder) { resolve({ attachedId: null, error: 'no holder' }); return }
        const el = document.createElement('webview')
        el.setAttribute('partition', partition)
        el.setAttribute('src', src)
        el.setAttribute('webpreferences', 'contextIsolation=yes,nodeIntegration=no,sandbox=yes')
        let attachedId: number | null = null
        let attachError: string | null = null
        el.addEventListener('did-attach', () => {
          try { attachedId = (el as unknown as { getWebContentsId(): number }).getWebContentsId() } catch (e) { attachError = String(e) }
        })
        holder.appendChild(el)
        window.setTimeout(() => {
          if (attachedId === null) {
            try { attachedId = (el as unknown as { getWebContentsId(): number }).getWebContentsId() } catch { /* never attached */ }
          }
          const result = { attachedId, attachError, partition, srcHost: new URL(src).host, srcPath: new URL(src).pathname }
          el.remove()
          resolve(result)
        }, 1500)
      }),
    }
    window.__poo259.ready = isReady
  }, [isReady, activeWebAppNavigation, closeTab, openTabs, activeTabId, theme])

  return null
}

/** The fixture MemberCatalog instance (poo221/poo196 injection contract): a
 * never-loaded stub — the home surface's app grid stays in its neutral
 * loading face and the catalog stays a fixture boundary. */
function useFixtureCatalogStub(): AppCatalogInstance {
  return useMemo(() => ({
    productSpace: fixtureSpaceContext,
    state: {
      catalog: null,
      loading: true,
      refreshing: false,
      warningCode: null,
      errorCode: null,
      statusErrorCode: null,
      statusErrorScopeKeys: {},
      statusLoadingScopeKeys: {},
      accessMode: null,
      statuses: {},
      installStates: {},
      creatorCircles: [],
      host: null,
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
                  <Toaster position="bottom-right" visibleToasts={4} />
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
