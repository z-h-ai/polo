/**
 * poo402-flat-panels harness host: mounts the PRODUCTION TabShell + AppShell
 * stack (TopBar / navigator column / ChatPage / FreeFormInput / the three
 * POO-402 flat panels are all production source) over the fixture electronAPI,
 * mirroring apps/electron/src/renderer/App.tsx layer by layer. Session data is
 * seeded through the production atoms (replaceLoadedSessionAtom) BEFORE the
 * shell mounts; fixture boundaries are the window manager / IPC / login state /
 * the AppShell context VALUE (callbacks no-op, data fixture) — the mounted
 * components are production. Copied from the poo398-left-sidebar harness host
 * (first-entry / flash-recorder extras dropped — not exercised by POO-402).
 *
 * POO-402 additions:
 *  - `craft-recent-working-dirs:ws-apollo` is seeded at MODULE evaluation so
 *    the `/` panel's 「最近的工作目录」 group has rows (FLAT-06).
 *  - The `__poo402` bridge exposes `openSession(id)` (production navigate
 *    channel) for the FLAT-15 non-project leg.
 */
import React, { useEffect, useMemo, useRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { Provider as JotaiProvider, createStore, useStore } from 'jotai'
import { Toaster } from 'sonner'
import { TooltipProvider } from '@polo-ai/ui'
import { setupI18n, i18n } from '@polo-ai/shared/i18n'
import { initReactI18next } from 'react-i18next'
import '@/index.css'
import { ThemeProvider } from '@/context/ThemeContext'
import { ActionRegistryProvider } from '@/actions/registry'
import { NavigationProvider } from '@/contexts/NavigationContext'
import { FocusProvider } from '@/context/FocusContext'
import { DismissibleLayerProvider } from '@/context/DismissibleLayerContext'
import { ModalProvider } from '@/context/ModalContext'
import { ProductSpaceProvider, type ProductSpaceContextValue } from '@/context/ProductSpaceContext'
import { AppShellProvider, useAppShellContext, type AppShellContextType } from '@/context/AppShellContext'
import { TabShellProvider, useTabShell } from '@/context/TabShellContext'
import { MemberCatalogProvider } from '@/context/MemberCatalogContext'
import { ClientPageProvider, clientPageScopeKey } from '@/context/ClientPageContext'
import type { AppCatalogInstance } from '@/hooks/useAppCatalog'
import { TabShell } from '@/components/tab-browser/TabShell'
import { AppShell } from '@/components/app-shell/AppShell'
import { replaceLoadedSessionAtom } from '@/atoms/sessions'
import { activeTabIdAtom, openProjectTabAtom } from '@/atoms/tab-browser'
import { navigate, routes } from '@/lib/navigate'
import {
  ACCOUNT_ID,
  PERSONAL_SPACE_ID,
  PRODUCT_SPACE_ID,
  SESSION_PROJECT,
  WORKSPACE_ID,
  personalSession,
  productSpaceContextValue,
  projectMainTab,
  projectSession,
  sessionsById,
} from '../fixture-data'

await setupI18n([initReactI18next])

const params = new URLSearchParams(window.location.search)
const initialLang = params.get('lang') ?? 'zh-Hans'
const initialTheme = (params.get('theme') ?? 'light') as 'light' | 'dark'
await i18n.changeLanguage(initialLang)
document.documentElement.lang = initialLang

// FLAT-06 premise: seed the recent working directories BEFORE React's first
// commit — module evaluation precedes any component read (same discipline as
// poo398's seedLayout). Key = lib/local-storage buildKey('recent-working-dirs',
// workspaceId). Two fixture paths keep the 最近的工作目录 group populated.
try {
  window.localStorage.setItem(
    'craft-recent-working-dirs:' + WORKSPACE_ID,
    JSON.stringify(['/tmp/apollo/platform', '/tmp/apollo/docs']),
  )
} catch { /* storage unavailable — FLAT-06 will report the gap */ }

const noop = () => {}
const noopAsync = async () => {}
const noopAsyncTrue = async () => true

/** One store, created at module scope: fixture sessions are seeded through the
 * production atom write path BEFORE the shell mounts (no "session missing"
 * flash), while mounted components keep using the ambient provider store. */
const harnessStore = createStore()
for (const session of Object.values(sessionsById)) {
  harnessStore.set(replaceLoadedSessionAtom, session)
}

/** Host-side control surface (assigned during render so it is always fresh —
 * the same pattern as poo196's poo196SpaceBridge). */
const poo402Bridge: Record<string, unknown> = {}
if (typeof window !== 'undefined') {
  ;(window as unknown as Record<string, unknown>).__poo402 = poo402Bridge
}

/** POO-402 fixture skill for the AppShell `skills` context field (the `@`
 * mention menu's personal tier — irrelevant to the flat panels but required by
 * the shell context shape). */
const HARNESS_SKILL = {
  slug: 'acceptance-checklist',
  metadata: {
    name: '验收清单',
    description: '生成一份验收要点清单',
  },
  content: '# 验收清单',
  path: '/fixture/skills/acceptance-checklist/SKILL.md',
  source: 'workspace' as const,
}

let firstSendSeq = 0

/** The fixture MemberCatalog instance (H3 injection contract — poo196 parity). */
function useFixtureCatalogStub(spaceContext: ProductSpaceContextValue): AppCatalogInstance {
  return useMemo(() => ({
    productSpace: spaceContext,
    state: {
      catalog: null,
      loading: true,
      refreshing: false,
      warningCode: null,
      errorCode: null,
      statusErrorCode: null,
      statusLoadingScopeKeys: {},
      statusErrorScopeKeys: {},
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
  }) as unknown as AppCatalogInstance, [spaceContext])
}

/** Creates a fresh project session the way App.handleCreateSession does. */
function createProjectSessionFixture(workspaceId: string, sessionId: string) {
  const created = {
    ...projectSession,
    id: sessionId,
    name: '新的项目会话',
    productSpaceId: PRODUCT_SPACE_ID,
    projectId: projectMainTab.projectId,
    workspaceId,
    preview: '',
    messages: [],
    messageCount: 0,
    createdAt: Date.now(),
    lastMessageAt: Date.now(),
    lastUsedAt: Date.now(),
  } as unknown as typeof projectSession
  harnessStore.set(replaceLoadedSessionAtom, created)
  return created
}

/** AppShell boundary host: owns the signed-in admin identity and the trusted
 * session callbacks (fixture mirrors of App.handleCreateSession/handleSend). */
function AppShellHost({ children }: { children: React.ReactNode }) {
  const shellValue = useMemo(() => ({
    workspaces: [{ id: WORKSPACE_ID, name: 'Apollo 项目空间', rootPath: '/tmp/apollo', isDefault: true }],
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
    skills: [HARNESS_SKILL],
    labels: [],
    sessionStatuses: [],
    enabledModes: ['safe', 'ask', 'allow-all'],
    sessionOptions: new Map(),
    onCreateSession: async (workspaceIdArg: string) => createProjectSessionFixture(workspaceIdArg, `sess-first-send-${++firstSendSeq}`),
    onCreateEditPopoverSession: async () => projectSession,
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
      userId: ACCOUNT_ID,
      username: 'fixture-lin',
      displayName: '林奕',
    },
    filePreviewVisible: false,
    filePreview: null,
  }) as unknown as AppShellContextType, [])
  return (
    <AppShellProvider value={shellValue}>
      {children}
    </AppShellProvider>
  )
}

/** The polo surface — the SAME subtree App.tsx renders inside TabShell. */
function PoloSurface() {
  const shellValue = useAppShellContext()
  return (
    <NavigationProvider
      workspaceId={WORKSPACE_ID}
      workspaceSlug={null}
      onSwitchWorkspaceBySlug={noopAsync}
      onCreateSession={async (workspaceId: string) => createProjectSessionFixture(workspaceId, `sess-first-send-nav-${++firstSendSeq}`)}
      onInputChange={noop}
      getDraft={() => ''}
      onAutoDeleteEmptySession={noop}
      isReady={true}
      isSessionsReady={true}
      remoteWorkspaceId={null}
      onApplySendFailure={noop}
      onCaptureSendAttempt={() => undefined}
      isSendBlocked={() => false}
      onApplySendBlocked={noop}
    >
      <div data-testid="polo-app-root" className="flex h-full min-h-0 flex-col text-foreground">
        <div className="flex-1 min-h-0">
          <AppShell
            contextValue={shellValue}
            defaultLayout={[20, 32, 48]}
            isFocusedMode={false}
          />
        </div>
      </div>
    </NavigationProvider>
  )
}

/** TabShell boundary bridge: waits for the keyed provider's hydration, then
 * opens the evidence project tab and focuses the evidence session through the
 * PRODUCTION navigate() channel. Exposes the session-jump hook the FLAT-15
 * non-project leg uses. */
function WorkbenchBridge() {
  const { isReady } = useTabShell()
  const store = useStore()
  const openedRef = useRef(false)
  useEffect(() => {
    if (!isReady || openedRef.current) return
    openedRef.current = true
    store.set(openProjectTabAtom, projectMainTab)
    navigate(routes.view.allSessions(SESSION_PROJECT))
  }, [isReady, store])
  Object.assign(poo402Bridge, {
    openSession: (sessionId: string) => {
      navigate(routes.view.allSessions(sessionId))
      return true
    },
    activeSessionProbe: () => {
      try {
        return harnessStore.get(activeTabIdAtom)
      } catch {
        return ''
      }
    },
  })
  return null
}

function Root() {
  const catalogStub = useFixtureCatalogStub(productSpaceContextValue as unknown as ProductSpaceContextValue)
  const spaceEpoch = 0
  const clientPageKey = clientPageScopeKey({ accountId: ACCOUNT_ID, productSpaceId: PRODUCT_SPACE_ID, epoch: spaceEpoch })
  return (
    <JotaiProvider store={harnessStore}>
      <ThemeProvider defaultMode={initialTheme} activeWorkspaceId={WORKSPACE_ID}>
        <TooltipProvider delayDuration={0}>
          <ActionRegistryProvider>
            <FocusProvider>
              <DismissibleLayerProvider>
                <ModalProvider>
                  <AppShellHost>
                    <ProductSpaceProvider value={productSpaceContextValue as unknown as ProductSpaceContextValue}>
                      <MemberCatalogProvider catalog={catalogStub}>
                        <ClientPageProvider
                          key={clientPageKey}
                          scope={{ accountId: ACCOUNT_ID, productSpaceId: PRODUCT_SPACE_ID, epoch: spaceEpoch }}
                        >
                          <TabShellProvider
                            key={`${ACCOUNT_ID}::${PRODUCT_SPACE_ID}::${spaceEpoch}`}
                            workspaceId={WORKSPACE_ID}
                            productSpaceScope={{ accountId: ACCOUNT_ID, productSpaceId: PRODUCT_SPACE_ID }}
                          >
                            <TabShell renderPolo={() => <PoloSurface />} />
                            <WorkbenchBridge />
                          </TabShellProvider>
                        </ClientPageProvider>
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

const reactRoot: Root = createRoot(document.getElementById('root')!)
reactRoot.render(<Root />)
