/**
 * poo268-skills-import harness host: mounts the PRODUCTION TabShell + AppShell
 * stack (TopBar / navigator column / ChatPage / FreeFormInput / RightSidebarPane
 * are all production source) over the fixture electronAPI, mirroring
 * apps/electron/src/renderer/App.tsx:4079–4230 layer by layer. Session data is
 * seeded through the production atoms (replaceLoadedSessionAtom) BEFORE the
 * shell mounts; fixture boundaries are the window manager / IPC / login state /
 * the AppShell context VALUE (callbacks no-op, data fixture) — the mounted
 * components are production.
 *
 * Same harness must run against the BASELINE tree (before) and the TASK tree
 * (after): driving goes through production keyboard shortcuts, existing
 * testids and runtime probes only — nothing that only exists post-change.
 *
 * PlatformProvider / ShikiThemeProvider / WindowCloseHandler / SplashScreen are
 * not mounted (none of the measured surfaces depend on them; see README).
 */
import React, { useEffect, useMemo, useRef, useState } from 'react'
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
import { openProjectTabAtom } from '@/atoms/tab-browser'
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
  projectTabB,
  projectTabC,
  sessionsById,
} from '../fixture-data'

await setupI18n([initReactI18next])

const params = new URLSearchParams(window.location.search)
const initialLang = params.get('lang') ?? 'zh-Hans'
const initialTheme = (params.get('theme') ?? 'light') as 'light' | 'dark'
await i18n.changeLanguage(initialLang)
document.documentElement.lang = initialLang

const noop = () => {}
const noopAsync = async () => {}
const noopAsyncTrue = async () => true

/** R-1 证据通道：composer 的 RAW 文本经 onInputChange（生产草稿同步通道）。 */
const inputChangeLog: string[] = []

/** One store, created at module scope: fixture sessions are seeded through the
 * production atom write path BEFORE the shell mounts (no "session missing"
 * flash), while mounted components keep using the ambient provider store. */
const harnessStore = createStore()
for (const session of Object.values(sessionsById)) {
  harnessStore.set(replaceLoadedSessionAtom, session)
}

/** Host-side control surface (assigned during render so it is always fresh —
 * the same pattern as poo196's poo196SpaceBridge). */
const poo268Bridge: Record<string, unknown> = {}
if (typeof window !== 'undefined') {
  ;(window as unknown as Record<string, unknown>).__poo268 = poo268Bridge
}

/** R-1 回归夹具：统一 @ 浮层里的技能行（生产 LoadedSkill 形状）。 */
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

/** The fixture MemberCatalog instance (H3 injection contract — poo196 parity):
 * the catalog is an IPC-derived data boundary, so the harness injects a
 * never-loaded instance; the app grid stays in its neutral loading face. */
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
  }) as unknown as AppCatalogInstance, [spaceContext])
}

/** right-pane-open 的夹具子树：空态即可，不崩、可量宽。RightSidebarPane 本身
 * 是生产源码，翻转的是它消费的生产 context 字段（filePreview 槽）。 */
const RIGHT_PANE_FIXTURE = (
  <div
    data-testid="poo221-right-pane-fixture"
    className="flex h-full min-h-0 flex-col items-center justify-center gap-2 bg-background p-4 text-sm text-muted-foreground"
  >
    <span className="text-[15px] font-medium text-foreground">布局评审 · 右栏</span>
    <span className="max-w-[280px] text-center text-xs leading-5">
      RightSidebarPane 为生产源码；此处子树为 harness 夹具（文件预览槽空态）。
    </span>
  </div>
)

/** Creates a fresh project session the way App.handleCreateSession does: the
 * session family is stamped through the production replaceLoadedSessionAtom
 * write path on the harness store. */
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

/** AppShell boundary host: owns the signed-in admin identity, the trusted
 * session callbacks (fixture mirrors of App.handleCreateSession/handleSend) and
 * the right-pane fixture slot. The RightSidebarPane itself is production —
 * `right-pane-open` flips the PRODUCTION context fields it consumes
 * (`filePreview`/`filePreviewVisible`, the same slot the real file preview
 * uses); only the pane's CHILD is a fixture subtree. */
function AppShellHost({ children }: { children: React.ReactNode }) {
  const [rightPaneOpen, setRightPaneOpen] = useState(false)
  Object.assign(poo268Bridge, {
    setRightPane: (open: boolean) => { setRightPaneOpen(open); return true },
  })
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
    onInputChange: (_sessionId: string, value: string) => { inputChangeLog.push(value) },
    onAttachmentsChange: noop,
    onSessionSourcesChange: noop,
    onSessionLabelsChange: noop,
    isFocusedPanel: true,
    isCompactMode: false,
    // D7 parity: the signed-in Admin identity (raw value, same as the real
    // admin status payload).
    currentAdminUser: {
      userId: ACCOUNT_ID,
      username: 'fixture-lin',
      displayName: '林奕',
    },
    filePreviewVisible: rightPaneOpen,
    filePreview: rightPaneOpen ? RIGHT_PANE_FIXTURE : null,
  }) as unknown as AppShellContextType, [rightPaneOpen])
  return (
    <AppShellProvider value={shellValue}>
      {children}
    </AppShellProvider>
  )
}

/** The polo surface — the SAME subtree App.tsx:4157–4230 renders inside
 * TabShell. Rendered under the host AppShellProvider so it can hand the LIVE
 * context value to AppShell (AppShell re-provides it merged, exactly like
 * production where App owns the single memoized value). Every callback is the
 * fixture mirror of the App-level handler. */
function PoloSurface() {
  const shellValue = useAppShellContext()
  return (
    <NavigationProvider
      workspaceId={WORKSPACE_ID}
      workspaceSlug={null}
      onSwitchWorkspaceBySlug={noopAsync}
      onCreateSession={async (workspaceId: string) => createProjectSessionFixture(workspaceId, `sess-first-send-nav-${++firstSendSeq}`)}
      onInputChange={(_sessionId: string, value: string) => { inputChangeLog.push(value) }}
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
 * opens the evidence project tab (POO-205 openProjectTabAtom) and focuses the
 * evidence session through the PRODUCTION navigate() channel. Also exposes the
 * tab-strip test hook for the three-tabs state. */
function WorkbenchBridge() {
  const { isReady } = useTabShell()
  const store = useStore()
  const openedRef = useRef(false)
  useEffect(() => {
    if (!isReady || openedRef.current) return
    openedRef.current = true
    // The evidence project tab hosts the assistant surface (enterprise space:
    // the Polo tab is not a surface). openProjectTabAtom opens-or-focuses.
    store.set(openProjectTabAtom, projectMainTab)
    // Session focus through the production navigate channel — the same event
    // the navigator list, TopBar notifications and deep links all use.
    navigate(routes.view.allSessions(SESSION_PROJECT))
  }, [isReady, store])
  Object.assign(poo268Bridge, {
    openTabs: () => {
      // three-tabs：追加两个项目 tab（open-or-focus，幂等），最后激活第三个。
      store.set(openProjectTabAtom, projectTabB)
      store.set(openProjectTabAtom, projectTabC)
      return true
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
