/** Real App, useOnboarding and post-auth read transaction; Electron receipts and
 * ProductSpace bootstrap boundary are unit fixtures, never native evidence. */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, StrictMode } from 'react'
import { I18nextProvider } from 'react-i18next'
import { getDefaultStore } from 'jotai'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { activeTabIdAtom } from '@/atoms/tab-browser'
import { HOME_TAB_ID } from '../../shared/tab-browser-types'

if (typeof window === 'undefined') {
  GlobalRegistrator.register({
    settings: {
      navigator: {
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      },
    },
  })
}
setupI18n()

class DOMMatrixStub {
  a = 1; b = 0; c = 0; d = 1; e = 0; f = 0
  multiply = () => this
  static fromMatrix = () => new DOMMatrixStub()
}
;(globalThis as unknown as Record<string, unknown>).DOMMatrix = DOMMatrixStub
;(globalThis as unknown as Record<string, unknown>).Path2D = class Path2DStub {
  moveTo() {} lineTo() {} bezierCurveTo() {} quadraticCurveTo() {} arc() {}
  arcTo() {} rect() {} ellipse() {} closePath() {} addPath() {}
}
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({
  default: 'data:application/javascript,',
}))

const themeContextStub = {
  mode: 'light',
  colorTheme: 'default',
  font: 'system',
  setMode: () => {},
  setColorTheme: () => {},
  setFont: () => {},
  activeWorkspaceId: null,
  workspaceColorTheme: null,
  setWorkspaceColorTheme: () => {},
  resolvedMode: 'light',
  systemPreference: 'light',
  effectiveColorTheme: 'default',
  previewColorTheme: null,
  setPreviewColorTheme: () => {},
  effectiveColorThemeSource: 'app',
  themeResolvedFrom: 'fallback',
  themeLoadError: null,
  presetTheme: null,
  resolvedTheme: {},
  isDark: false,
  isScenic: false,
  shikiTheme: 'github-light',
  shikiConfig: {},
  loaded: true,
}
mock.module('@/context/ThemeContext', () => ({
  ThemeProvider: ({ children }: { children?: unknown }) => children ?? null,
  useTheme: () => themeContextStub,
  useOptionalTheme: () => themeContextStub,
}))
mock.module('@/hooks/useTheme', () => ({
  useTheme: () => ({
    theme: {},
    defaultTheme: {},
    shikiTheme: 'github-light',
    shikiConfig: {},
    presetTheme: null,
    isDark: false,
    isScenic: false,
  }),
}))

const FIXTURE_ACCOUNT_ID = 'auth-journey-unit-account'
const FIXTURE_SPACE_ID = 'personal-unit-space'
const singlePersonalSpace = {
  id: FIXTURE_SPACE_ID,
  kind: 'personal',
  name: '我的空间',
  role: 'member',
  accessMode: 'active',
}
const fixtureEnterpriseSpace = {
  id: 'enterprise-unit-space',
  kind: 'enterprise',
  enterpriseId: 'ent-unit',
  name: '星辰传媒',
  role: 'member',
  accessMode: 'active',
}
function resetProductSpaceFixture() {
  productSpaceState.productSpaces = [singlePersonalSpace]
  productSpaceState.allProductSpaces = [singlePersonalSpace]
  productSpaceState.activeProductSpaceId = FIXTURE_SPACE_ID
  productSpaceState.activeProductSpace = {
    id: FIXTURE_SPACE_ID,
    kind: 'personal',
    name: '我的空间',
  }
  productSpaceState.spaceSelectionSource = 'stored'
}
const productSpaceState = {
  accountId: FIXTURE_ACCOUNT_ID,
  flowState: 'ready',
  productSpaces: [singlePersonalSpace],
  allProductSpaces: [singlePersonalSpace],
  personalProductSpaceId: FIXTURE_SPACE_ID,
  activeProductSpace: {
    id: FIXTURE_SPACE_ID,
    kind: 'personal',
    name: '我的空间',
  },
  activeProductSpaceId: FIXTURE_SPACE_ID,
  productSpaceContextKey: `${FIXTURE_ACCOUNT_ID}|${FIXTURE_SPACE_ID}`,
  contextVersion: 1,
  pendingSwitch: null,
  unavailableSpaceIds: new Set<string>(),
  // POO-313: the bootstrap that committed the active space reported a valid
  // device memory ('stored') — multi-space logins with it go straight in.
  spaceSelectionSource: 'stored' as 'fresh' | 'memory-invalid' | 'stored',
  error: null,
  bootstrap: mock(async (_accountId: string): Promise<'ready' | 'error' | 'contract-blocked' | null> => 'ready'),
  refreshProductSpaces: async () => {},
  retryBootstrap: mock(async (): Promise<'ready' | 'error' | 'contract-blocked' | null> => 'ready'),
  requestSwitch: async () => {},
  confirmStopAndSwitch: async () => {},
  retryFailedStops: async () => {},
  retryTargetLoad: async () => {},
  cancelSwitch: async () => {},
  stopSwitchExecution: async () => {},
  dismissTargetAccessLost: () => {},
  // POO-313: logout/auth-failure teardown keeps the per-account space memory.
  resetAccountState: () => {},
  clearAccount: () => {},
  rollbackToOrigin: async () => false,
  enterContractBlocked: () => {},
}
mock.module('@/hooks/useProductSpaceContext', () => ({
  useProductSpaceContextState: () => productSpaceState,
}))

const FIXTURE_USER = {
  id: FIXTURE_ACCOUNT_ID,
  username: 'auth-unit',
  displayName: 'Authentication unit fixture',
}

const UNSUBSCRIBE = () => {}
let authenticated = false
let reauthListener: ((value: unknown) => void) | undefined

// POO-401: the login card offers the browser flow only; the fixture mints a
// deterministic flow whose first poll approves (the fake-admin contract).
const BROWSER_FLOW = {
  flowId: 'flow-unit-journey'.padEnd(43, 'a'),
  pollToken: 'poll-unit-journey'.padEnd(43, 'b'),
  authorizeUrl: 'https://unit.example/desktop-login/authorize?flow=unit',
  pollIntervalMs: 1000,
  expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
}
const BROWSER_POLL_USER = { ...FIXTURE_USER, role: 'admin', groupIds: [] }

const electronApiExplicit: Record<string, unknown> = {
  // POO-537 archive slice: the home mount probes the archived-list
  // channel (C-02) — a frozen r1 body keeps every archive entry
  // hidden; these journeys never archive, so the writes stay
  // fail-fast like the rest of the fixture.
  pmListArchivedProjects: async () => ({ contractVersion: 'poo205-contract-r1', projects: [] }),
  pmArchiveProject: async () => { throw new Error('electronAPI fixture: pmArchiveProject is not reachable in the authentication journey fixture') },
  pmRestoreProject: async () => { throw new Error('electronAPI fixture: pmRestoreProject is not reachable in the authentication journey fixture') },
  isDebugMode: async () => false,
  getWindowWorkspace: async () => 'ws-auth-unit',
  // Route read added in v0.17.0 (routeThroughProductSpace); the preload
  // fallback shape is `async () => null` — without it the fail-fast proxy
  // turns the route read into space-error before any screen can render.
  getWindowLaunchContext: async () => null,
  // POO-172 moved the App-level chat-link callback onto electronAPI.browserPane
  // (App.tsx useOpenBrowserLink). This suite never clicks a browser link; the
  // stub only has to exist so the fail-fast proxy lets App render.
  browserPane: {
    list: async () => [],
    onStateChanged: (_cb: unknown) => () => {},
    onRemoved: (_cb: unknown) => () => {},
    onElementPickerEvent: (_cb: unknown) => () => {},
    create: async () => 'inst-unit',
    navigate: async () => {},
    embed: async () => {},
    detachToPopup: async () => {},
    unembed: async () => {},
    focus: async () => {},
    destroy: async () => false,
    setElementPicking: async () => {},
    goBack: async () => {},
    goForward: async () => {},
    reload: async () => {},
  },
  // POO-265 U4b: AppShell mounts useBrowserAreaSync at the always-mounted
  // shell layer (area mirror + the D3/D8 set-active-session registration).
  // This suite never opens the browser area: list stays empty and the actions
  // AppShell fires on mount are no-ops. Deliberately NO `setControlSupported`
  // — its presence would start the take-over support probe, which reads
  // window.electronAPI.setBrowserControl (not fixed here); same decision-L
  // shape as the E2E harness preload.
  browserArea: {
    list: async () => [],
    setActiveSession: async () => {},
    onStateChanged: (_cb: unknown) => () => {},
    onRemoved: (_cb: unknown) => () => {},
    onFlashTab: (_cb: unknown) => () => {},
    onControlChanged: (_cb: unknown) => () => {},
  },
  // POO-161 canvas epoch: App releases retained canvas state per space-context
  // key; the suites never open a canvas pane.
  canvasPane: { release: async () => {} },
  // Chat-link teardown + tab-shell app list reads (POO-172/canvas batches).
  browserPaneDestroyAll: async () => {},
  getTabBrowserApps: async () => [],
  getSetupNeeds: async () => ({
    isFullyConfigured: authenticated, needsAdminLogin: !authenticated,
    needsCredentials: false, needsBillingConfig: false,
  }),
  // POO-516: the home 交底卡/建议卡 read their stores on mount. Deterministic
  // empty stores keep both cards hidden.
  getUserNoteEntries: async () => [],
  getFirstRunSuggestions: async () => [],
  adminGetStatus: async () => ({
    adminUrl: 'https://unit.example', loggedIn: authenticated,
    userId: authenticated ? FIXTURE_ACCOUNT_ID : undefined,
  }),
  adminValidate: async () => authenticated
    ? { loggedIn: true, user: FIXTURE_USER }
    : { loggedIn: false },
  // POO-415: the landing warm-up probe — deterministic no-op for the fail-fast
  // fixture (the mounted home/landing surface reads it on mount).
  adminPrefetchComputeSelection: async () => ({ prefetched: false, reason: 'no-scope' }),
  // POO-401: the desktop-login flow is the only login path — INIT mints the
  // fixture flow and the first POLL approves it (openUrl is stubbed below).
  adminGetAuthConfig: async () => ({ phoneAuthEnabled: false, browserLoginEnabled: true }),
  adminDesktopLoginInit: mock(async () => ({ success: true, ...BROWSER_FLOW })),
  adminDesktopLoginPoll: mock(async () => {
    authenticated = true
    return { success: true, status: 'ready', user: BROWSER_POLL_USER }
  }),
  productSpaceRevokeActiveContext: async () => ({ success: true }),
  // ClientHomeRouter mounts useCircleReturn; its B1 bridge probe reads these
  // properties off window.electronAPI. Declare the slice so the fail-fast
  // proxy does not treat the probe itself as unfixed production access.
  circleReturn: {
    getPending: async () => ({ status: 'none' }) as const,
    ack: async () => ({ status: 'not_found' }) as const,
    cancel: async () => ({ status: 'cancelled' }) as const,
  },
  onCircleReturnCandidate: () => UNSUBSCRIBE,
  adminLogout: async () => { authenticated = false; return { success: true } },
  clearClaudeOAuthState: async () => {},
  // POO-225: the login step's credential-store check touches these three
  // properties (health check, inspect probe, and the reset action the recovery
  // entry would invoke); a healthy store never shows the entry.
  getCredentialHealth: async () => ({ healthy: true, issues: [] }),
  backupAndResetCredentialStore: async () => ({ success: true, backups: [] }),
  inspectCredentialStore: async () => ({ status: 'ready' }),
  // POO-226: OnboardingWizard's report entry calls isReportProblemAvailable,
  // which typeof-probes these two properties on every wizard render; declaring
  // them satisfies the gate. This suite never opens the report dialog, so the
  // actions themselves stay unreachable.
  supportPreviewReport: async () => { throw new Error('electronAPI fixture: supportPreviewReport is not reachable in this authentication journey fixture') },
  supportSubmitReport: async () => { throw new Error('electronAPI fixture: supportSubmitReport is not reachable') },
  onAdminReauthRequired: (listener: (value: unknown) => void) => { reauthListener = listener; return () => { reauthListener = undefined } },
  adminSyncConnections: mock(async () => ({ success: true })),
  // POO-487 identity surface: the App-owned profile read, the legacy-name
  // migration's prefs I/O, and the profile-name step's PATCH ride these
  // channels on every mount. Deterministic no-op fixtures keep the fail-fast
  // proxy quiet; the suites that exercise their behavior own dedicated tests.
  adminGetMyProfile: async () => ({ success: false as const, errorCode: 'UNAUTHORIZED', message: 'identity fixture: profile read not reachable' }),
  adminUpdateMyProfile: async () => ({ success: false as const, errorCode: 'UNAUTHORIZED', message: 'identity fixture: profile write not reachable' }),
  adminUpdateMyEnterpriseMembershipName: async () => ({ success: false as const, errorCode: 'UNAUTHORIZED', message: 'identity fixture: membership name not reachable' }),
  adminFetchAvatarImage: async () => ({ success: false as const, errorCode: 'UNAUTHORIZED', message: 'identity fixture: avatar bytes not reachable' }),
  adminUploadMyAvatar: async () => ({ success: false as const, errorCode: 'UNAUTHORIZED', message: 'identity fixture: avatar upload not reachable' }),
  adminDeleteMyAvatar: async () => ({ success: false as const, errorCode: 'UNAUTHORIZED', message: 'identity fixture: avatar delete not reachable' }),
  readPreferences: async () => ({ content: '{}' }),
  writePreferences: async () => {},
  getRuntimeEnvironment: () => 'electron',
  getSources: async () => [],
  listStatuses: async () => [],
  listLabels: async () => [],
  listViews: async () => [],
  getSkills: async () => [],
  getUnreadSummary: async () => ({ totalUnreadSessions: 0, byWorkspace: {}, hasUnreadByWorkspace: {} }),
  // POO-467: the bell aggregate RPC + push — the TopBar bell consumes both on mount.
  getNotificationCenter: async () => ({ needs: [], fresh: [], seen: [], runningCount: 0 }),
  markNotificationsSeen: async () => ({ marked: [] }),
  // POO-468: the display-name registry push (reminder titles).
  registerDisplayNames: async () => {},
  onNotificationCenterChanged: (_cb: unknown) => () => {},
  // POO-468: the in-app nudge push (main → renderer).
  onNotificationNudge: (_cb: unknown) => () => {},
  getTheme: async () => 'light',
  getWorkspaces: async () => [{ id: 'ws-auth-unit', name: 'Unit workspace', rootPath: '/unit-read-only' }],
  productSpaceGetCatalog: async () => ({
    success: false as const,
    errorCode: 'request_failed',
    message: 'catalog intentionally unavailable in the authentication journey fixture',
  }),
  getHomeQuickAccess: async () => [],
  setHomeQuickAccess: async (_contextKey: unknown, apps: unknown[]) => apps,
  listSessions: async () => [],
  getSessions: async () => [],
  getSessionMessages: async () => [],
  getSessionPermissionModeState: async () => ({ mode: 'default' }),
  getSystemWarnings: async () => [],
  getTransportConnectionState: async () => ({ state: 'connected' }),
  getEditPopoverPendingQuestion: async () => null,
  getNotificationsEnabled: async () => true,
  listLlmConnectionsWithStatus: async () => [],
  getWorkspaceSettings: async () => ({}),
  getAllDrafts: async () => ({}),
  // POO-203: scenarios that reach Home mount FreeFormInput, whose
  // input-settings effect reads these on mount — deterministic values keep
  // the strict fixture from throwing inside the composer render (same
  // registrations as the space-select journey fixture; without them every
  // Home-reaching test in this suite crashed at the fail-fast proxy).
  getAutoCapitalisation: async () => false,
  getSendMessageKey: async () => 'enter',
  getSpellCheck: async () => false,
  getHomeDir: async () => '/',
  setDraft: async () => {},
  getAppTheme: async () => null,
  getUpdateInfo: async () => ({ available: false, latestVersion: null }),
  getDismissedUpdateVersion: async () => null,
  checkGitBash: async () => ({ platform: 'darwin', found: true, installed: true }),
  isChannelAvailable: () => true,
  getWindowFocusState: async () => ({ focused: true }),
  refreshBadge: () => {},
  // useWorkbenchReady awaits/.catches the receipt — must be promise-shaped.
  reportWorkbenchReady: async () => {},
  createSession: async () => { throw new Error('electronAPI fixture: createSession is not reachable in this authentication journey fixture') },
  createEditPopoverSession: async () => { throw new Error('electronAPI fixture: createEditPopoverSession is not reachable') },
  sendMessage: async () => { throw new Error('electronAPI fixture: sendMessage is not reachable') },
  deleteSession: async () => {},
  showDeleteSessionConfirmation: async () => ({ confirmed: false }),
  storeAttachment: async () => ({ id: 'auth-unit-attachment' }),
  readUserAttachment: async () => ({}),
  readFile: async () => '',
  readFileBinary: async () => new Uint8Array(),
  readFileDataUrl: async () => 'data:,',
  openFile: async () => {},
  openUrl: async () => {},
  openWorkspace: async () => {},
  showInFolder: async () => {},
  setTrafficLightsVisible: () => {},
  switchWorkspace: async () => {},
  reconnectTransport: async () => {},
  respondToPermission: async () => {},
  respondToCredential: async () => {},
  respondToQuestion: async () => {},
  debugLog: () => {},
  unwatchSessionFiles: async () => {},

  memberCircles: {
    list: async () => ({ success: true, circles: [] }),
    listMemberships: async () => ({ success: true, memberships: [] }),
    previewRenewal: async () => ({ success: false, errorCode: 'not_found', message: 'fixture' }),
    leave: async () => ({ success: false, errorCode: 'not_found', message: 'fixture' }),
    getOrder: async () => ({ success: false, errorCode: 'not_found', message: 'fixture' }),
    getCheckoutResult: async () => ({ success: false, errorCode: 'not_found', message: 'fixture' }),
    getUpdates: async () => ({ success: true, updates: { availability: 'upstream_pending', contractGap: 'G2' } }),
    getProfile: async () => ({ success: true, profile: { availability: 'upstream_pending', contractGap: 'G3' } }),
    getSupport: async () => ({ success: true, support: { availability: 'upstream_pending', contractGap: 'G4' } }),
  },
  // POO-391 settings wave (review-B R0): members the mounted real trees now
  // read — registered with deterministic results instead of the fail-fast
  // throw (FreeFormInput, useUiZoomLevel, notifications/appearance/about/
  // conversation/general settings pages, useUpdateChecker).
  getUiZoomLevel: async () => null,
  setUiZoomLevel: async () => {},
  getNotificationSoundEnabled: async () => true,
  setNotificationSoundEnabled: async () => {},
  getNotificationSupport: async () => true,
  getAutoUpdateEnabled: async () => true,
  setAutoUpdateEnabled: async () => {},
  downloadUpdate: async () => ({ available: false, latestVersion: null }),
  getLaunchAtLogin: async () => ({ supported: true, enabled: false }),
  setLaunchAtLogin: async () => {},
  resetSettingsDefaults: async () => {},
  getCapabilityGates: async () => ({ inline: false, canvas: false }),
}

const KNOWN_ON = new Set([
  'onAdminReauthRequired', 'onAppThemeChange', 'onAutomationsChanged', 'onBadgeDraw',
  'onBadgeDrawWindows', 'onCloseRequested', 'onConnectorsChanged', 'onCopilotDeviceCode', 'onCreatorSkillProgress',
  'onDeepLinkNavigate', 'onDefaultPermissionsChanged', 'onInsightProgress', 'onInputSettingsChange', 'onLabelsChanged', 'onLlmConnectionsChanged',
  'onMenuCloseTab', 'onMenuKeyboardShortcuts', 'onMenuNewChat', 'onMenuNewWindowFailed', 'onMenuOpenSettings',
  'onMenuToggleSessionList', 'onMenuToggleSidebar', 'onMessagingBindingChanged', 'onMessagingPendingChanged',
  'onMessagingPlatformStatus', 'onNotificationNavigate', 'onReconnected', 'onSessionEvent',
  'onSessionFilesChanged', 'onSkillsChanged', 'onSourcesChanged', 'onStatusesChanged',
  'onSystemThemeChange', 'onThemePreferencesChange', 'onTransferProgress',
  // POO-670 C3: the external-access overlay host + directory bridge subscribe at
  // AppShell mount — registered listeners so the fail-fast proxy passes them.
  'onExtAccessPairRequested', 'onExtAccessPairResolved', 'onExtAccessConfirmRequested',
  'onExtAccessConfirmResolved', 'onExtAccessChanged', 'onProjectMembersChanged',
  'onTransportConnectionStateChanged', 'onUiZoomChange', 'onUnreadSummaryChanged', 'onUpdateAvailable',
  'onUpdateDownloadProgress', 'onWhatsAppEvent', 'onWindowFocusChange', 'onWorkspaceThemeChange',
])

function failFastElectronApi(): unknown {
  const localApps = new Proxy({}, {
    get(_target, prop: string | symbol) {
      if (prop === 'getHostInfo') {
        return async () => ({ platform: 'darwin', arch: 'arm64' })
      }
      throw new Error(`electronAPI.localApps.${String(prop)} is not fixed by the authentication journey fixture`)
    },
  })
  const base: Record<string, unknown> = { ...electronApiExplicit, localApps }
  return new Proxy(base, {
    get(target, prop: string | symbol) {
      if (typeof prop === 'symbol') {
        throw new Error(`electronAPI fixture: symbol access ${String(prop)} is not fixed`)
      }
      if (prop in target) return target[prop]
      if (KNOWN_ON.has(prop)) return () => UNSUBSCRIBE
      // 随车夹具补账（他线 192c9e49f 生产访问 takeWorkspacesRecoveryNotice，基线沙箱实测既有失败）：确定性 null
      if (prop === 'takeWorkspacesRecoveryNotice') return async () => null
      // POO-678 夹具补账（POO-260 U-C11 首页记忆卡显示门生产访问 memoryVisibility）：确定性 false＝tile 不渲染，套件中性。
      if (prop === 'memoryVisibility') return async () => ({ visible: false })
      throw new Error(`electronAPI fixture: unknown property "${prop}" — add it with a deterministic result or fix the production access`)
    },
    has(_target, prop: string | symbol) {
      return typeof prop === 'string' && (prop in electronApiExplicit || KNOWN_ON.has(prop))
    },
  })
}

Object.defineProperty(window, 'electronAPI', { configurable: true, value: failFastElectronApi() })
Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 })
window.matchMedia = ((query: string) => ({ matches: false, media: query, onchange: null,
  addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true,
})) as typeof window.matchMedia
const { act, cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const { default: App } = await import('../App')
const defaultStatus = electronApiExplicit.adminGetStatus
const defaultWorkspaces = electronApiExplicit.getWorkspaces
const defaultSetupNeeds = electronApiExplicit.getSetupNeeds
beforeEach(async () => {
  authenticated = false
  electronApiExplicit.adminGetStatus = defaultStatus
  electronApiExplicit.getWorkspaces = defaultWorkspaces
  electronApiExplicit.getSetupNeeds = defaultSetupNeeds
  resetProductSpaceFixture()
  productSpaceState.bootstrap.mockReset()
  productSpaceState.bootstrap.mockImplementation(async () => 'ready')
  productSpaceState.retryBootstrap.mockReset()
  productSpaceState.retryBootstrap.mockImplementation(async () => 'ready')
  ;(electronApiExplicit.adminDesktopLoginInit as ReturnType<typeof mock>).mockClear()
  ;(electronApiExplicit.adminDesktopLoginPoll as ReturnType<typeof mock>).mockClear()
  ;(electronApiExplicit.adminSyncConnections as ReturnType<typeof mock>).mockReset()
  ;(electronApiExplicit.adminSyncConnections as ReturnType<typeof mock>).mockImplementation(async () => ({ success: true }))
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: failFastElectronApi() })
  getDefaultStore().set(activeTabIdAtom, HOME_TAB_ID)
  await i18n.changeLanguage('en')
})
afterEach(() => cleanup())
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}
function renderApp() {
  render(createElement(StrictMode, null, createElement(I18nextProvider, { i18n }, createElement(App))))
}
/** POO-401: the login card's single action — click and wait for the flow's
 * approving poll receipt (~1s cadence floor); each test then waits for its own
 * outcome screen (preparation / error / contract gate). */
async function browserLogin() {
  await waitFor(() => expect(screen.getByTestId('admin-browser-login-start')).toBeTruthy())
  const start = screen.getByTestId('admin-browser-login-start') as HTMLButtonElement
  expect(start.disabled).toBe(false)
  await act(async () => { fireEvent.click(start) })
  await waitFor(() => expect(authenticated).toBe(true), { timeout: 5_000 })
}
// 888754170 made the preparation screen's escape hatch a deliberate two-step:
// the leaf reads "Cancel and sign out" and asks before firing (the
// product-space-cancel-confirm dialog); the sign-out happens only on confirm.
async function cancelPreparation() {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Cancel and sign out' })) })
  await screen.findByTestId('product-space-cancel-confirm')
  await act(async () => { fireEvent.click(screen.getByTestId('confirm-dialog-action')) })
}
function assertNotReady() {
  expect(screen.queryByTestId('onboarding-complete-finish')).toBeNull()
  expect(screen.queryByText(i18n.t('onboarding.completion.allSet'))).toBeNull()
  expect(screen.queryByTestId('home-quick-access-section')).toBeNull()
}
async function assertHome() {
  await waitFor(() => expect(screen.getByTestId('home-quick-access-section')).toBeTruthy())
  expect(screen.queryByTestId('onboarding-complete-finish')).toBeNull()
}

describe('authenticated onboarding × real App initialization', () => {
  it('cold status read failure has retry/logout, and retry initializes without another authentication', async () => {
    authenticated = true
    let fail = true
    electronApiExplicit.adminGetStatus = async () => {
      if (fail) throw new Error('unit secure-storage status read unavailable')
      return (defaultStatus as () => Promise<unknown>)()
    }
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: failFastElectronApi() })
    renderApp()
    await waitFor(() => expect(screen.getByTestId('product-space-error-screen')).toBeTruthy())
    expect(screen.queryByTestId('admin-browser-login-start')).toBeNull()
    expect(productSpaceState.bootstrap).not.toHaveBeenCalled()
    fail = false
    const retry = screen.getByTestId('product-space-error-retry')
    await act(async () => { fireEvent.click(retry); fireEvent.click(retry) })
    await assertHome()
    expect(productSpaceState.bootstrap).toHaveBeenCalledTimes(1)
    expect(electronApiExplicit.adminDesktopLoginPoll).not.toHaveBeenCalled()
    expect(electronApiExplicit.adminDesktopLoginInit).not.toHaveBeenCalled()
  })

  it('logout from a cold read error returns to definitive unauthenticated onboarding without auth writes', async () => {
    authenticated = true
    electronApiExplicit.adminGetStatus = async () => { throw new Error('unit cold read unavailable') }
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: failFastElectronApi() })
    renderApp()
    await waitFor(() => expect(screen.getByTestId('product-space-error-screen')).toBeTruthy())
    await act(async () => { fireEvent.click(screen.getByTestId('product-space-error-logout')) })
    await waitFor(() => expect(screen.getByTestId('admin-browser-login-start')).toBeTruthy())
    expect(authenticated).toBe(false)
    expect(productSpaceState.bootstrap).not.toHaveBeenCalled()
    expect(electronApiExplicit.adminDesktopLoginPoll).not.toHaveBeenCalled()
  })

  it('a legal authenticated cold boot goes directly through ProductSpace to Home', async () => {
    authenticated = true
    renderApp()
    await assertHome()
    expect(productSpaceState.bootstrap).toHaveBeenCalledTimes(1)
    expect(electronApiExplicit.adminDesktopLoginPoll).not.toHaveBeenCalled()
    // POO-415: a configured local store never blocks the gate on a connection
    // sync — the sync happens only on the validate handler's version change
    // and on space commits.
    expect(electronApiExplicit.adminSyncConnections).not.toHaveBeenCalled()
  })

  it('POO-313: relaunch with stored memory enters the last-used space directly (multi-space, no select gate)', async () => {
    authenticated = true
    // A relaunching multi-space account: the persisted memory was validated
    // by bootstrap ('stored') and its space committed as active.
    productSpaceState.spaceSelectionSource = 'stored'
    productSpaceState.productSpaces = [singlePersonalSpace, fixtureEnterpriseSpace]
    productSpaceState.allProductSpaces = [singlePersonalSpace, fixtureEnterpriseSpace]
    productSpaceState.activeProductSpaceId = fixtureEnterpriseSpace.id
    // Full summary shape (accessMode included): the direct-entry check only
    // auto-enters an ACTIVE enterprise.
    productSpaceState.activeProductSpace = {
      id: fixtureEnterpriseSpace.id,
      kind: 'enterprise',
      name: '星辰传媒',
      accessMode: 'active',
    } as unknown as typeof productSpaceState.activeProductSpace
    renderApp()
    await assertHome()
    expect(screen.queryByTestId('product-space-select-screen')).toBeNull()
    expect(productSpaceState.bootstrap).toHaveBeenCalledTimes(1)
  })

  it('POO-144: bootstrap recovery of the last space publishes the commit and runs the scoped sync on top of the gate self-heal sync', async () => {
    authenticated = true
    // POO-415: the startup gate only syncs when the local snapshot has no
    // usable connection (the self-heal path). Present exactly that shape so
    // the gate's own sync is in flight alongside the POO-144 scoped sync —
    // the healthy-store path with NO startup sync is covered by the direct
    // cold-boot test above.
    electronApiExplicit.getSetupNeeds = async () => ({
      isFullyConfigured: false, needsAdminLogin: false,
      needsCredentials: false, needsBillingConfig: false,
    })
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: failFastElectronApi() })
    // The real hook commits the recovered selection through
    // publishCommittedSelection, which dispatches this exact event — mirror it
    // inside the bootstrap fixture so the App-level subscription sees the
    // cold-start recovery the same way it sees a switch commit.
    productSpaceState.bootstrap.mockImplementation(async () => {
      window.dispatchEvent(new CustomEvent('polo:product-space-changed', {
        detail: {
          accountId: FIXTURE_ACCOUNT_ID,
          productSpaceId: FIXTURE_SPACE_ID,
          contextKey: `${FIXTURE_ACCOUNT_ID}|${FIXTURE_SPACE_ID}`,
        },
      }))
      return 'ready'
    })
    renderApp()
    await assertHome()
    // The gate self-heal sync (no usable local connection) + the scoped sync
    // for the recovered space — the second call is the POO-144 subscription
    // firing.
    expect(electronApiExplicit.adminSyncConnections).toHaveBeenCalledTimes(2)
  })

  it('expiry during cold status read rejects its late authenticated receipt', async () => {
    authenticated = true
    const status = deferred<unknown>()
    const read = mock(() => status.promise)
    electronApiExplicit.adminGetStatus = read
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: failFastElectronApi() })
    renderApp()
    await waitFor(() => expect(read).toHaveBeenCalled())
    await act(async () => { reauthListener?.({ loggedIn: false, errorCode: 'TOKEN_EXPIRED' }) })
    await waitFor(() => expect(screen.getByTestId('admin-browser-login-start')).toBeTruthy())
    await act(async () => { status.resolve({ adminUrl: 'https://unit.example', loggedIn: true, userId: FIXTURE_ACCOUNT_ID }); await status.promise })
    expect(productSpaceState.bootstrap).not.toHaveBeenCalled()
    expect(screen.getByTestId('admin-browser-login-start')).toBeTruthy()
  })

  it('browser-login success immediately shows pending through status and space reads, then Home without a finish click', async () => {
    const status = deferred<{ loggedIn: boolean; userId: string }>()
    electronApiExplicit.adminGetStatus = () => authenticated ? status.promise : (defaultStatus as () => Promise<unknown>)()
    const space = deferred<'ready'>()
    productSpaceState.bootstrap.mockImplementation(() => space.promise)
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: failFastElectronApi() })
    renderApp()
    await browserLogin()
    await waitFor(() => expect(screen.getByTestId('product-space-preparation-screen')).toBeTruthy())
    assertNotReady()
    expect(productSpaceState.bootstrap).not.toHaveBeenCalled()
    await act(async () => { status.resolve({ loggedIn: true, userId: FIXTURE_ACCOUNT_ID }); await status.promise })
    expect(productSpaceState.bootstrap).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.getByTestId('product-space-preparation-screen')).toBeTruthy())
    assertNotReady()
    await act(async () => { space.resolve('ready'); await space.promise })
    await assertHome()
    expect(electronApiExplicit.adminDesktopLoginInit).toHaveBeenCalledTimes(1)
    expect(electronApiExplicit.adminDesktopLoginPoll).toHaveBeenCalledTimes(1)
  })

  it('POO-401: browser-login success reaches a real read failure and the explicit space retry without repeating the flow', async () => {
    productSpaceState.bootstrap.mockImplementation(async () => 'error')
    renderApp()
    await browserLogin()
    await waitFor(() => expect(screen.getByTestId('product-space-error-screen')).toBeTruthy())
    assertNotReady()
    await act(async () => { fireEvent.click(screen.getByTestId('product-space-error-retry')) })
    await assertHome()
    expect(productSpaceState.bootstrap).toHaveBeenCalledTimes(1)
    expect(productSpaceState.retryBootstrap).toHaveBeenCalledTimes(1)
    // One flow, one approving poll — the retry re-reads spaces, never re-authenticates.
    expect(electronApiExplicit.adminDesktopLoginInit).toHaveBeenCalledTimes(1)
    expect(electronApiExplicit.adminDesktopLoginPoll).toHaveBeenCalledTimes(1)
  })

  it('contract denial stays on the upgrade gate instead of claiming ready', async () => {
    productSpaceState.bootstrap.mockImplementation(async () => 'contract-blocked')
    renderApp()
    await browserLogin()
    await waitFor(() => expect(screen.getByTestId('product-space-contract-gate')).toBeTruthy())
    assertNotReady()
    expect(productSpaceState.bootstrap).toHaveBeenCalledTimes(1)
  })

  it('status-read failure stays recoverable and retries reads without another login', async () => {
    let fail = true
    electronApiExplicit.adminGetStatus = async () => {
      if (authenticated && fail) throw new Error('unit status read unavailable')
      return (defaultStatus as () => Promise<unknown>)()
    }
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: failFastElectronApi() })
    renderApp()
    await browserLogin()
    await waitFor(() => expect(screen.getByTestId('product-space-error-screen')).toBeTruthy())
    assertNotReady()
    expect(productSpaceState.bootstrap).not.toHaveBeenCalled()
    fail = false
    await act(async () => { fireEvent.click(screen.getByTestId('product-space-error-retry')); fireEvent.click(screen.getByTestId('product-space-error-retry')) })
    await assertHome()
    expect(electronApiExplicit.adminDesktopLoginInit).toHaveBeenCalledTimes(1)
    expect(electronApiExplicit.adminDesktopLoginPoll).toHaveBeenCalledTimes(1)
    expect(productSpaceState.bootstrap).toHaveBeenCalledTimes(1)
  })

  for (const status of [{ loggedIn: false }, { loggedIn: true, userId: 'different-account' }]) {
    it(`unverified session ${JSON.stringify(status)} fails closed to login, never a local workspace`, async () => {
      electronApiExplicit.adminGetStatus = async () => authenticated
        ? status
        : (defaultStatus as () => Promise<unknown>)()
      Object.defineProperty(window, 'electronAPI', { configurable: true, value: failFastElectronApi() })
      renderApp()
      await browserLogin()
      await waitFor(() => expect(screen.getByTestId('admin-browser-login-start')).toBeTruthy())
      assertNotReady()
      expect(productSpaceState.bootstrap).not.toHaveBeenCalled()
    })
  }

  // POO-487 review B2: the ask-name step must be reachable through the REAL
  // App wiring. The fixture's cold boot is exactly the 「本启动无会话」 shape —
  // adminGetStatus carries the admin URL and adminValidate answers a bare
  // not-signed-in (no error code) — so the plain no-session bootstrap branch
  // is the only thing that can open the step. No allowIdentityStep injection.
  it('POO-487 review B2: fresh no-session boot routes a nameless login into the ask-name step through real wiring', async () => {
    // The approving poll returns a NAMELESS account: the deferred-completion
    // branch in finishAdminAuthentication shows 「怎么称呼你」 ONLY when the
    // App-level allowance is actually on.
    ;(electronApiExplicit.adminDesktopLoginPoll as ReturnType<typeof mock>).mockImplementationOnce(async () => {
      authenticated = true
      return { success: true, status: 'ready', user: { ...BROWSER_POLL_USER, displayName: null } }
    })
    renderApp()
    // Cold boot with a configured admin URL and no session opens the wizard at
    // the login step — without any failure copy (this is a fresh bootstrap,
    // not an expiry/kick re-entry).
    await waitFor(() => expect(screen.getByTestId('admin-browser-login-start')).toBeTruthy())
    await browserLogin()
    // The nameless account lands on the ask-name step and NOTHING else runs:
    // the completion is deferred until the step submits or skips.
    await waitFor(() => expect(screen.getByTestId('onboarding-name-input')).toBeTruthy())
    assertNotReady()
    expect(productSpaceState.bootstrap).not.toHaveBeenCalled()
    // And the kick/expiry re-entry stays closed: an auth-failure verdict still
    // resets the allowance (enterAdminLogin), so the same wizard re-entered via
    // an expired session can NEVER show the name step again.
    await act(async () => { reauthListener?.({ loggedIn: false, errorCode: 'TOKEN_EXPIRED' }) })
    await waitFor(() => expect(screen.getByTestId('admin-browser-login-start')).toBeTruthy())
    expect(screen.queryByTestId('onboarding-name-input')).toBeNull()
  })

  // POO-487 review C1 (renderer half): the one-shot legacy-name migration's
  // PATCH is fenced to the account session that started it. Account A's PATCH
  // in flight while the session ends (kick) and account B signs in must NEVER
  // write A's receipt into B's myProfile / user receipt — the topbar keeps
  // showing B's own name.
  it('POO-487 review C1: a superseded account late name-PATCH receipt never lands on the next account', async () => {
    const defaultValidate = electronApiExplicit.adminValidate
    const defaultPoll = electronApiExplicit.adminDesktopLoginPoll
    const defaultReadPreferences = electronApiExplicit.readPreferences
    const defaultUpdateProfile = electronApiExplicit.adminUpdateMyProfile
    const defaultStatus = electronApiExplicit.adminGetStatus
    try {
      // Every validated receipt carries the SIGNED-IN account's identity; the
      // fixture switches accounts via the poll approvals below.
      let signedInUser: { id: string; username: string; displayName: string | null } = {
        id: 'identity-a-account', username: 'identity-a', displayName: null,
      }
      electronApiExplicit.adminValidate = async () => authenticated
        ? {
            loggedIn: true,
            user: {
              id: signedInUser.id, username: signedInUser.username,
              displayName: signedInUser.displayName, role: 'admin', groupIds: [],
            },
          }
        : { loggedIn: false }
      // refreshAdminUser reads the STATUS receipt (not validate) — it must
      // report the SIGNED-IN account, or the completion fence drops the intent.
      electronApiExplicit.adminGetStatus = async () => ({
        adminUrl: 'https://unit.example',
        loggedIn: authenticated,
        userId: authenticated ? signedInUser.id : undefined,
        username: authenticated ? signedInUser.username : undefined,
        displayName: authenticated ? signedInUser.displayName : undefined,
      })
      // A carries a legacy prefs.name whose server name is still empty → the
      // App-owned migration PATCHes it (deferred below); B already has a name.
      electronApiExplicit.readPreferences = async () => ({ content: JSON.stringify({ name: '阿甲' }) })
      const patch = deferred<unknown>()
      electronApiExplicit.adminUpdateMyProfile = mock(async () => patch.promise)
      // First approving poll = account A (nameless → the ask-name step shows,
      // skip continues); second = account B (named → straight completion).
      const approvals = [
        { id: 'identity-a-account', username: 'identity-a', displayName: null },
        { id: 'identity-b-account', username: 'identity-b', displayName: '乙乙' },
      ]
      electronApiExplicit.adminDesktopLoginPoll = mock(async () => {
        const user = approvals.shift()
          ?? { id: 'identity-b-account', username: 'identity-b', displayName: '乙乙' }
        signedInUser = user
        authenticated = true
        return { success: true, status: 'ready', user: { ...user, role: 'admin', groupIds: [] } }
      }) as unknown as typeof electronApiExplicit.adminDesktopLoginPoll
      Object.defineProperty(window, 'electronAPI', { configurable: true, value: failFastElectronApi() })

      renderApp()
      await browserLogin()
      // A is nameless: the real wiring lands on the ask-name step (see the B2
      // test); skip it so A's completion runs and the migration PATCH starts.
      await waitFor(() => expect(screen.getByTestId('onboarding-name-input')).toBeTruthy())
      await act(async () => { fireEvent.click(screen.getByTestId('onboarding-name-skip')) })
      // A's migration PATCH starts (legacy name + empty server name).
      const patchMock = electronApiExplicit.adminUpdateMyProfile as ReturnType<typeof mock>
      await waitFor(() => expect(patchMock.mock.calls.length).toBe(1), { timeout: 5_000 })
      // A lands on Home; the completion chain can take a few seconds.
      await waitFor(() => expect(screen.getByTestId('home-quick-access-section')).toBeTruthy(), { timeout: 10_000 })

      // The session ends while the PATCH is in flight, then B signs in.
      // Expiry (not revocation): the remedy flow reopens the login card —
      // the fence semantics under test (epoch bump + account exit) are identical.
      await act(async () => { reauthListener?.({ loggedIn: false, errorCode: 'TOKEN_EXPIRED' }) })
      await waitFor(() => expect(screen.getByTestId('admin-browser-login-start')).toBeTruthy())
      await browserLogin()
      await waitFor(() => expect(screen.getByTestId('home-quick-access-section')).toBeTruthy(), { timeout: 10_000 })

      // NOW account A's late PATCH receipt resolves with A's new name.
      await act(async () => {
        patch.resolve({ success: true, profile: { displayName: '阿甲', avatarUrl: null, phoneMasked: null, spaces: [] } })
        await patch.promise
      })
      // B's own receipt still owns the topbar avatar: the initial is B's
      // 「乙」, never A's 「阿」. (Unfenced, the late receipt would overwrite
      // the user receipt's displayName and the glyph would flip.)
      const topbarAvatar = screen.getByTestId('topbar-account').querySelector('[data-testid="user-avatar"]')
      expect(topbarAvatar?.textContent).not.toContain('阿')
      // And the PATCH ran exactly once — for A's migration, never re-run by B.
      expect((electronApiExplicit.adminUpdateMyProfile as ReturnType<typeof mock>).mock.calls.length).toBe(1)
    } finally {
      electronApiExplicit.adminValidate = defaultValidate
      electronApiExplicit.adminDesktopLoginPoll = defaultPoll
      electronApiExplicit.readPreferences = defaultReadPreferences
      electronApiExplicit.adminUpdateMyProfile = defaultUpdateProfile
      electronApiExplicit.adminGetStatus = defaultStatus
    }
  }, 20_000)

  it('workspace-read failure cannot be treated as an empty workspace or ready; retry keeps the verified login', async () => {
    let fail = true
    electronApiExplicit.getWorkspaces = async () => {
      if (fail) throw new Error('unit workspace read unavailable')
      return (defaultWorkspaces as () => Promise<unknown>)()
    }
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: failFastElectronApi() })
    renderApp()
    await browserLogin()
    await waitFor(() => expect(screen.getByTestId('product-space-error-screen')).toBeTruthy())
    assertNotReady()
    expect(productSpaceState.bootstrap).not.toHaveBeenCalled()
    fail = false
    await act(async () => { fireEvent.click(screen.getByTestId('product-space-error-retry')) })
    await assertHome()
    expect(electronApiExplicit.adminDesktopLoginInit).toHaveBeenCalledTimes(1)
    expect(electronApiExplicit.adminDesktopLoginPoll).toHaveBeenCalledTimes(1)
    expect(productSpaceState.bootstrap).toHaveBeenCalledTimes(1)
  })

  it('a cancelled space bootstrap cannot replace newer same-account Home with its late contract failure', async () => {
    const staleSpace = deferred<'contract-blocked'>()
    productSpaceState.bootstrap.mockImplementationOnce(() => staleSpace.promise)
    renderApp()
    await browserLogin()
    await waitFor(() => expect(screen.getByTestId('product-space-preparation-screen')).toBeTruthy())
    await cancelPreparation()
    await browserLogin()
    await assertHome()
    await act(async () => { staleSpace.resolve('contract-blocked'); await staleSpace.promise })
    expect(productSpaceState.bootstrap).toHaveBeenCalledTimes(2)
    expect(screen.queryByTestId('product-space-contract-gate')).toBeNull()
    await assertHome()
  })


  it('session expiry while workspace reads wait cancels the completion before any space route', async () => {
    const workspaces = deferred<unknown[]>()
    electronApiExplicit.getWorkspaces = () => workspaces.promise
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: failFastElectronApi() })
    renderApp()
    await browserLogin()
    await waitFor(() => expect(screen.getByTestId('product-space-preparation-screen')).toBeTruthy())
    await act(async () => { reauthListener?.({ loggedIn: false, errorCode: 'TOKEN_EXPIRED' }) })
    await waitFor(() => expect(screen.getByTestId('admin-browser-login-start')).toBeTruthy())
    await act(async () => { workspaces.resolve([{ id: 'stale-workspace' }]); await workspaces.promise })
    expect(productSpaceState.bootstrap).not.toHaveBeenCalled()
    assertNotReady()
  })

  it('cancelling pending preparation rejects late same-account receipts after a new login (ABA)', async () => {
    const oldStatus = deferred<{ loggedIn: boolean; userId: string }>()
    let firstRead = true
    electronApiExplicit.adminGetStatus = async () => {
      if (authenticated && firstRead) { firstRead = false; return oldStatus.promise }
      return (defaultStatus as () => Promise<unknown>)()
    }
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: failFastElectronApi() })
    renderApp()
    await browserLogin()
    await waitFor(() => expect(screen.getByTestId('product-space-preparation-screen')).toBeTruthy())
    await cancelPreparation()
    await browserLogin()
    await assertHome()
    await act(async () => { oldStatus.resolve({ loggedIn: true, userId: FIXTURE_ACCOUNT_ID }); await oldStatus.promise })
    expect(productSpaceState.bootstrap).toHaveBeenCalledTimes(1)
    expect(electronApiExplicit.adminDesktopLoginInit).toHaveBeenCalledTimes(2)
    expect(electronApiExplicit.adminDesktopLoginPoll).toHaveBeenCalledTimes(2)
    await assertHome()
  })
})
