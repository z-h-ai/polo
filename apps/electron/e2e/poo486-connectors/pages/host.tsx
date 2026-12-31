/**
 * poo486-connectors journey host page: mounts the PRODUCTION renderer stack —
 * TabShellProvider + production TabShell (TopBar + tab strip + TabContent)
 * — over the fixture electronAPI, mirroring App.tsx's provider layering with
 * the poo259 recipe.
 *
 * The connector market entry is driven through the PRODUCTION open path: the
 * harness bridge calls `useTabShell().openApp(CONNECTOR_APP_DEFINITION)` —
 * the exact function the home launcher hands `openAppTabAtom`, whose
 * CONNECTOR_APP_ID delegation is the U0 production entry into
 * `openConnectorTabAtom` → TabContent → lazy ConnectorMarketView. No fixture
 * rendering shortcut: the market page, the cards and the modals are all the
 * production components talking the production connectors:* RPC family.
 *
 * The polo surface (renderPolo) is a harness fixture: no scenario observes it.
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Provider as JotaiProvider, createStore, useStore } from 'jotai'
import { Toaster } from 'sonner'
import { TooltipProvider } from '@polo-ai/ui'
import { setupI18n, i18n } from '@polo-ai/shared/i18n'
import { initReactI18next } from 'react-i18next'
import {
  getToolConnectorPackage,
  LISTED_TOOL_CONNECTOR_PACKAGES,
  TOOL_CONNECTOR_PACKAGES,
  type ToolConnectorPackage,
} from '@polo-ai/shared/connectors'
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
// The REAL builtin definition (same module the home launcher resolves).
import { CONNECTOR_APP_DEFINITION } from '../../../src/shared/tab-browser-types'

await setupI18n([initReactI18next])

const params = new URLSearchParams(window.location.search)
const initialTheme = (params.get('theme') ?? 'light') as 'light' | 'dark'
await i18n.changeLanguage(params.get('lang') ?? 'zh-Hans')
document.documentElement.lang = 'zh-CN'

const WORKSPACE_ID = 'ws-a'
const ACCOUNT_ID = 'fixture-account'
const PRODUCT_SPACE_ID = 'fixture-space'
const CONNECTOR_TAB_ID = CONNECTOR_APP_DEFINITION.id // = shared CONNECTOR_TAB_ID

const noop = () => {}
const noopAsync = async () => {}
const noopAsyncTrue = async () => true

const harnessStore = createStore()

/* ── POO-638 card C — harness-only listing seed (评审修订 1 / X3 配套) ──
 * Every tool seat ships probe:pending, so the 应用连接 section starts EMPTY
 * and the TC scenarios would have nothing to drive. Here — in the HARNESS
 * renderer module space only — FOUR seats flip to probe 'verified' and the
 * LISTED const (frozen empty at module init) is rebuilt, mirroring card A's
 * filter over the now-flipped declarations:
 *   tianyancha  http + apikey, official   → the wizard success/failure path
 *   github      http + oauth,  official   → the oauth waiting/chain-failure path
 *   weread      stdio + apikey, third-party → the chatComingSoon + sourceNote card
 *   kdocs       http + none,   official   → POO-635 TC06: the REAL mcp-center.wps.cn
 *                                          open endpoint (auth:none 直连, no wizard
 *                                          fields — the harness flips the probe ONLY;
 *                                          the connect itself rides the production
 *                                          validateMcpConnection against the REAL host).
 * NEVER done in production: the shared consistency test still pins every
 * seat at probe:pending, and card E's acceptance flow owns the real flips. */
const POO486_VERIFIED_SEATS = ['tianyancha', 'github', 'weread', 'kdocs'] as const
for (const seatId of POO486_VERIFIED_SEATS) {
  const seat = getToolConnectorPackage(seatId)
  if (seat) (seat.probe as { status: string }).status = 'verified'
}
{
  const listed = LISTED_TOOL_CONNECTOR_PACKAGES as unknown as ToolConnectorPackage[]
  listed.splice(0, listed.length, ...TOOL_CONNECTOR_PACKAGES.filter(pkg => pkg.probe.status === 'verified'))
}

/** The committed space fixture: PERSONAL (the market is scope-gated to a
 * committed space through ProductSpaceContext, journey discipline = poo259). */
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

/** AppShell host: fixture shell value (poo259 shape). The POO-259 callbacks
 * are noop here — no payment scenario runs in this harness; the shape must
 * exist because the mounted production surfaces read the context. */
function AppShellHost({ children }: { children: React.ReactNode }) {
  const shellValue = useMemo(() => ({
    workspaces: [{ id: WORKSPACE_ID, name: 'Fixture 工作区', rootPath: '/tmp/poo486-fixture', isDefault: true }],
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
    // POO-259 wiring — noop mirrors here (no payment scenarios in poo486).
    openPaymentCenter: noop,
    onPaymentCenterLeft: noop,
  }) as unknown as AppShellContextType, [])

  return (
    <AppShellProvider value={shellValue}>
      {children}
    </AppShellProvider>
  )
}

/** Fixture polo surface (renderPolo) — never observed by the scenarios. */
function FixturePoloSurface() {
  return (
    <div className="flex h-full items-center justify-center text-sm text-muted-foreground" data-testid="poo486-polo-fixture">
      poo486 fixture assistant surface
    </div>
  )
}

/** Tab-shell bridge: exposes the production handles the orchestrator drives
 * (the connector market entry through the REAL openAppTab path) and reads
 * (openTabs / activeTabId). */
interface Poo486Bridge {
  ready: boolean
  openTabs: () => Array<{ id: string; type: string; title: string; active: boolean }>
  activeTabId: () => string
  openConnectorApp: () => boolean
}

declare global {
  interface Window {
    __poo486: Poo486Bridge
    poo486Bridge?: { launch: () => Promise<Record<string, unknown>>; control: (method: string, args?: unknown) => Promise<unknown> }
  }
}

function WorkbenchBridge() {
  const { isReady, openApp, openTabs, activeTabId } = useTabShell()
  const [, setTick] = useState(0)
  // Re-publish the bridge whenever the tab strip changes (openTabs identity).
  useEffect(() => { setTick(t => t + 1) }, [openTabs, activeTabId])

  useEffect(() => {
    window.__poo486 = {
      ready: true,
      openTabs: () => openTabs.map(t => ({ id: t.id, type: t.type, title: t.title, active: t.id === activeTabId })),
      activeTabId: () => activeTabId,
      openConnectorApp: () => {
        // The PRODUCTION entry: openAppTabAtom sees CONNECTOR_APP_ID and
        // delegates to the singleton openConnectorTabAtom (U0 wiring).
        openApp(CONNECTOR_APP_DEFINITION)
        return true
      },
    }
    window.__poo486.ready = isReady
  }, [isReady, openApp, openTabs, activeTabId])

  return null
}

/** The fixture MemberCatalog instance (poo221/poo196/poo259 injection
 * contract): a never-loaded stub — the home surface stays in its neutral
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
