/**
 * poo398-left-sidebar harness host: mounts the PRODUCTION TabShell + AppShell
 * stack (TopBar / navigator column / ChatPage / FreeFormInput / RightSidebarPane
 * are all production source) over the fixture electronAPI, mirroring
 * apps/electron/src/renderer/App.tsx:4079–4230 layer by layer. Session data is
 * seeded through the production atoms (replaceLoadedSessionAtom) BEFORE the
 * shell mounts; fixture boundaries are the window manager / IPC / login state /
 * the AppShell context VALUE (callbacks no-op, data fixture) — the mounted
 * components are production. Copied from the poo221-chat-layout harness host.
 *
 * POO-398 addition: `?seedLayout=<mode>` writes
 * `craft-session-list-layout-mode` into localStorage at MODULE evaluation —
 * before React's first commit, before any component reads the persisted
 * layout mode. LSB-09 uses `?seedLayout=pinned` to simulate the legacy
 * upgrade user (the retired 'pinned' value must normalize to the
 * space-derived form on read, rule 05).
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

// POO-398 (LSB-09): seed the persisted layout mode BEFORE any component can
// read it — module evaluation precedes React's first commit. The seed lands
// as the RAW storage string (JSON-encoded, exactly what the app writes).
const seedLayout = params.get('seedLayout')
if (seedLayout) {
  try {
    window.localStorage.setItem('craft-session-list-layout-mode', JSON.stringify(seedLayout))
  } catch { /* storage unavailable — the scenario will report the gap */ }
}

const noop = () => {}
const noopAsync = async () => {}
const noopAsyncTrue = async () => true

/** POO-240 U5: first-entry loads carry ?entry=<scenario> — the first-entry
 * flow runs FROM the Home tab, so (a) the auto-open stands down for those
 * loads and (b) NO sessions are seeded: a first-entry enterprise member has
 * no conversations yet, and seeding sessions would feed the initial-route
 * auto-selection (NavigationContext's initial restore navigate(allSessions)
 * picks the most recent session and pulls its project tab in), which would
 * yank the entry evidence off the home surface. Legacy loads keep the exact
 * seeding + auto-open behavior. */
const FIRST_ENTRY_MODE = params.get('entry') !== null

/** POO-240 U5 (B.4): the entry-process recorder — seeded at MODULE evaluation
 * (before React's first commit, before hydration) so no face is missed. The
 * MutationObserver itself is attached by the main-process dom-ready injector
 * (FLASH_OBSERVER_INSTALL — idempotent); this pre-seed only guarantees the
 * record exists and the active-tab timeline runs from t=0: TabShell stamps
 * `data-active-tab` on the root from the active tab type, and the sampler
 * logs every transition with the synced URL, which is what "整个进入过程"
 * evidence needs. */
const poo221FlashRecord = {
  appeared: false,
  firstAt: null as number | null,
  count: 0,
  installedAt: Date.now(),
  readyStateAtInstall: document.readyState,
  activeTabTimeline: [] as Array<{ at: number; tab: string | null; tabId: string; url: string }>,
  /** Every activeTabIdAtom WRITE (subscription = exact, no sampling gap),
   * each tagged with the CONSTANT write-site label `via: 'activeTabIdAtom
   * write'` — the subscription sees every write, but the label does not
   * differentiate sites; the timeline ORDER identifies which code path moved
   * the active tab during the entry. */
  tabIdWrites: [] as Array<{ at: number; tabId: string; via: string }>,
}
if (typeof window !== 'undefined') {
  ;(window as unknown as Record<string, unknown>).__poo221Flash = poo221FlashRecord
  const sample = () => {
    const tab = document.documentElement.getAttribute('data-active-tab')
    // The ATOM truth (the harness store IS the app's provider store) — the
    // DOM marker only appears post-hydration, the atom flips the instant the
    // tab model changes.
    let tabId = ''
    try {
      tabId = harnessStore.get(activeTabIdAtom)
    } catch { /* pre-store sample */ }
    const last = poo221FlashRecord.activeTabTimeline[poo221FlashRecord.activeTabTimeline.length - 1]
    if (last === undefined || last.tab !== tab || last.tabId !== tabId) {
      poo221FlashRecord.activeTabTimeline.push({ at: Date.now() - poo221FlashRecord.installedAt, tab, tabId, url: location.search })
    }
  }
  try {
    // Runs after module evaluation completes (TDZ-safe): subscribe to EVERY
    // activeTabId write; each record carries the constant write-site label
    // (`via: 'activeTabIdAtom write'`), not a stack frame.
    setTimeout(() => {
      harnessStore.sub(activeTabIdAtom, () => {
        poo221FlashRecord.tabIdWrites.push({
          at: Date.now() - poo221FlashRecord.installedAt,
          tabId: harnessStore.get(activeTabIdAtom),
          via: 'activeTabIdAtom write',
        })
        sample()
      })
    }, 0)
  } catch { /* subscription is diagnostic-only */ }
  sample()
  const sampler = setInterval(() => {
    sample()
    if (Date.now() - poo221FlashRecord.installedAt > 10_000) clearInterval(sampler)
  }, 40)
  void sampler
}

/** R-1 证据通道：composer 的 RAW 文本经 onInputChange（生产草稿同步通道）。 */
const inputChangeLog: string[] = []

/** One store, created at module scope: fixture sessions are seeded through the
 * production atom write path BEFORE the shell mounts (no "session missing"
 * flash), while mounted components keep using the ambient provider store.
 * First-entry loads skip the seeding (see FIRST_ENTRY_MODE above). */
const harnessStore = createStore()
if (!FIRST_ENTRY_MODE) {
  for (const session of Object.values(sessionsById)) {
    harnessStore.set(replaceLoadedSessionAtom, session)
  }
}

/** Host-side control surface (assigned during render so it is always fresh —
 * the same pattern as poo196's poo196SpaceBridge). */
const poo221Bridge: Record<string, unknown> = {}
if (typeof window !== 'undefined') {
  ;(window as unknown as Record<string, unknown>).__poo221 = poo221Bridge
}
/** POO-240 U5: the entry-decision atom + its store, exposed AFTER module eval
 * (TDZ) so the first-entry probe can read the Plan-named 「判定中」 state.
 * The atom module exists only on POO-240 trees — import.meta.glob matches
 * NOTHING on the baseline tree (a static import would break the baseline
 * build), so the probe reads entryAtom=null there. */
let defaultProjectEntryStateAtomRef: unknown = null
try {
  const entryAtomModules = import.meta.glob('../../../src/renderer/atoms/default-project-entry.ts', { eager: true }) as Record<string, { defaultProjectEntryStateAtom?: unknown }>
  defaultProjectEntryStateAtomRef = Object.values(entryAtomModules)[0]?.defaultProjectEntryStateAtom ?? null
} catch { /* baseline tree: no such module */ }
if (typeof window !== 'undefined') {
  setTimeout(() => {
    poo221Bridge.store = harnessStore
    poo221Bridge.defaultProjectEntryStateAtom = defaultProjectEntryStateAtomRef
  }, 0)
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
  Object.assign(poo221Bridge, {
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
    if (!isReady || openedRef.current || FIRST_ENTRY_MODE) return
    openedRef.current = true
    // The evidence project tab hosts the assistant surface (enterprise space:
    // the Polo tab is not a surface). openProjectTabAtom opens-or-focuses.
    store.set(openProjectTabAtom, projectMainTab)
    // Session focus through the production navigate channel — the same event
    // the navigator list, TopBar notifications and deep links all use.
    navigate(routes.view.allSessions(SESSION_PROJECT))
  }, [isReady, store])
  Object.assign(poo221Bridge, {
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
