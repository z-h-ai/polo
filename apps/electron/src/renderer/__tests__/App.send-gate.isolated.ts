/** POO-415 review (finding 3): the S3 send path — real App.handleSendMessage
 * driven through the real shell context. The card's rule 01 (account check
 * still gates the MODEL request) is pinned here: a DISABLED verdict (normal
 * return or disabled-shaped RPC rejection) never calls sendMessage and ends
 * the LOGIN SESSION through the shared auth-failure flow — the workbench and
 * its ProductSpaceProvider come down with the verdict (no root-error-boundary
 * crash from provider-less strict readers) and the login step opens carrying
 * the account-disabled copy; any other rejection or an offline-shaped answer
 * sends normally and keeps the bubble.
 *
 * POO-438: the check is ISSUED before the optimistic bubble (it used to run
 * serially between the bubble and the send). Honest scope (review): the
 * plain-text path between the issue and the delivery boundary runs
 * SYNCHRONOUS preparation only — the admin round trip still sits on the
 * click→delivery critical path, so there is no measurable parallel benefit;
 * the send-order semantics are unchanged and re-pinned here: the verdict
 * still gates delivery (check before send), so a disabled account's message
 * is never handed to the model, the bubble rollback and admin-login takeover
 * are unchanged, and the attachment path keeps its serial order. The cases
 * below pin: the validate RPC is issued BEFORE the optimistic bubble exists,
 * the bubble lands while the check is still in flight (the UI never freezes
 * behind it), and delivery stays gated on the verdict — with no second
 * account round trip.
 *
 * The ChatPage subtree is replaced by a shim (the established App.isolated
 * mock style): the shim reads onSendMessage off the REAL AppShellContext and
 * fires it on click, so everything above the page — the shell context value,
 * handleSendMessage, the session atoms, the admin validate RPC fixture — is
 * production code. Electron receipts are unit fixtures, never native
 * evidence. */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, StrictMode } from 'react'
import { I18nextProvider } from 'react-i18next'
import { getDefaultStore } from 'jotai'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { activeTabIdAtom } from '@/atoms/tab-browser'
import { sessionAtomFamily } from '@/atoms/sessions'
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

const FIXTURE_ACCOUNT_ID = 'send-gate-unit-account'
const FIXTURE_SPACE_ID = 'personal-unit-space'
const FIXTURE_WORKSPACE_ID = 'ws-send-gate-unit'
const FIXTURE_SESSION_ID = 'send-gate-unit-session'
const singlePersonalSpace = {
  id: FIXTURE_SPACE_ID,
  kind: 'personal',
  name: '我的空间',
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
  resetAccountState: () => {},
  clearAccount: () => {},
  rollbackToOrigin: async () => false,
  enterContractBlocked: () => {},
}
mock.module('@/hooks/useProductSpaceContext', () => ({
  useProductSpaceContextState: () => productSpaceState,
}))

// The disabled-verdict path clears the current user, which mounts the shell's
// create-project entry; the dialog is display-only here (it reads the space
// provider at a tree position the shell leaves unprovided in this surface)
// and is stubbed like the other App.isolated display subtrees.
mock.module('@/components/product-space/CreateProjectDialog', () => ({
  CreateProjectDialog: () => null,
}))

const FIXTURE_USER = {
  id: FIXTURE_ACCOUNT_ID,
  username: 'send-gate-unit',
  displayName: 'Send gate unit fixture',
}

const UNSUBSCRIBE = () => {}
let authenticated = true

const fixtureSession = () => ({
  id: FIXTURE_SESSION_ID,
  workspaceId: FIXTURE_WORKSPACE_ID,
  workspaceName: 'Unit workspace',
  name: 'Send gate fixture',
  productSpaceId: FIXTURE_SPACE_ID,
  accountId: FIXTURE_ACCOUNT_ID,
  lastMessageAt: 1_700_000_000_000,
  messages: [],
  isProcessing: false,
})

const fixtureConnection = {
  slug: 'send-gate-unit-connection',
  name: 'Unit connection',
  providerType: 'anthropic',
  authType: 'api_key',
  createdAt: 1,
  models: ['claude-unit'],
  defaultModel: 'claude-unit',
  isAuthenticated: true,
  isDefault: true,
}

const sendCalls: Array<{ sessionId: string; message: string; hasAttachments: boolean }> = []
let adminValidateCalls = 0
let menuNewChatListener: (() => void) | undefined
/** Staged by each test for the SEND-path verdict; the boot validate keeps the
 * default answer. Read through the default fixture because the fail-fast
 * proxy hands out a COPY of electronApiExplicit. */
let sendPathValidateOverride: (() => Promise<unknown>) | null = null
/** Ordering evidence across the send path: 'validate' / 'store' / 'send' in
 * the order the production code issued them. */
const gateEvents: string[] = []

const fixtureStagedAttachment = {
  type: 'text' as const,
  path: '',
  name: 'unit-notes.txt',
  mimeType: 'text/plain',
  base64: Buffer.from('unit attachment bytes').toString('base64'),
  size: 21,
}

const electronApiExplicit: Record<string, unknown> = {
  // POO-537 archive slice: the home mount probes the archived-list
  // channel (C-02) — a frozen r1 body keeps every archive entry
  // hidden; these journeys never archive, so the writes stay
  // fail-fast like the rest of the fixture.
  pmListArchivedProjects: async () => ({ contractVersion: 'poo205-contract-r1', projects: [] }),
  pmArchiveProject: async () => { throw new Error('electronAPI fixture: pmArchiveProject is not reachable in the send-gate fixture') },
  pmRestoreProject: async () => { throw new Error('electronAPI fixture: pmRestoreProject is not reachable in the send-gate fixture') },
  isDebugMode: async () => false,
  getWindowWorkspace: async () => FIXTURE_WORKSPACE_ID,
  getWindowLaunchContext: async () => null,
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
  browserArea: {
    list: async () => [],
    setActiveSession: async () => {},
    onStateChanged: (_cb: unknown) => () => {},
    onRemoved: (_cb: unknown) => () => {},
    onFlashTab: (_cb: unknown) => () => {},
    onControlChanged: (_cb: unknown) => () => {},
  },
  canvasPane: { release: async () => {} },
  browserPaneDestroyAll: async () => {},
  getTabBrowserApps: async () => [],
  getSetupNeeds: async () => ({
    isFullyConfigured: true, needsAdminLogin: false,
    needsCredentials: false, needsBillingConfig: false,
  }),
  // POO-516: the home 交底卡/建议卡 read their stores on mount. Deterministic
  // empty stores keep both cards hidden (the send-gate suite never opens them).
  getUserNoteEntries: async () => [],
  getFirstRunSuggestions: async () => [],
  adminGetStatus: async () => ({
    adminUrl: 'https://unit.example', loggedIn: authenticated,
    userId: authenticated ? FIXTURE_ACCOUNT_ID : undefined,
  }),
  // The pre-send account check rides this channel. Tests stage the send-path
  // verdict through sendPathValidateOverride; the default answers a healthy
  // session (the boot gate keeps its own healthy answer).
  adminValidate: async () => {
    adminValidateCalls += 1
    gateEvents.push('validate')
    if (sendPathValidateOverride) return sendPathValidateOverride()
    return authenticated
      ? { loggedIn: true, user: FIXTURE_USER }
      : { loggedIn: false }
  },
  adminGetAuthConfig: async () => ({ phoneAuthEnabled: false, browserLoginEnabled: true }),
  productSpaceRevokeActiveContext: async () => ({ success: true }),
  circleReturn: {
    getPending: async () => ({ status: 'none' }) as const,
    ack: async () => ({ status: 'not_found' }) as const,
    cancel: async () => ({ status: 'cancelled' }) as const,
  },
  onCircleReturnCandidate: () => UNSUBSCRIBE,
  // POO-487 identity surface: App reads the profile projection on every
  // signed-in mount (best-effort). The deterministic failure keeps this
  // suite's receipt-fallback render path and the fail-fast proxy quiet.
  adminGetMyProfile: async () => ({ success: false as const, errorCode: 'UNAUTHORIZED', message: 'identity fixture: profile read not reachable' }),
  adminLogout: async () => { authenticated = false; return { success: true } },
  clearClaudeOAuthState: async () => {},
  // typeof-probed by the mounted report entry (never opened here).
  supportPreviewReport: async () => { throw new Error('electronAPI fixture: supportPreviewReport is not reachable in the send-gate fixture') },
  supportSubmitReport: async () => { throw new Error('electronAPI fixture: supportSubmitReport is not reachable') },
  getCredentialHealth: async () => ({ healthy: true, issues: [] }),
  backupAndResetCredentialStore: async () => ({ success: true, backups: [] }),
  inspectCredentialStore: async () => ({ status: 'ready' }),
  onAdminReauthRequired: () => UNSUBSCRIBE,
  // Captured so the test can fire the native-menu "new chat" path — the
  // trusted creation route that ends on the session view.
  onMenuNewChat: (listener: () => void) => {
    menuNewChatListener = listener
    return UNSUBSCRIBE
  },
  adminSyncConnections: async () => ({ success: true }),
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
  getWorkspaces: async () => [{ id: FIXTURE_WORKSPACE_ID, name: 'Unit workspace', rootPath: '/unit-read-only' }],
  productSpaceGetCatalog: async () => ({
    success: false as const,
    errorCode: 'request_failed',
    message: 'catalog intentionally unavailable in the send-gate fixture',
  }),
  getHomeQuickAccess: async () => [],
  setHomeQuickAccess: async (_contextKey: unknown, apps: unknown[]) => apps,
  listSessions: async () => [fixtureSession()],
  getSessions: async () => [fixtureSession()],
  getSessionMessages: async () => ({ ...fixtureSession(), messages: [] }),
  getSessionPermissionModeState: async () => ({ mode: 'default' }),
  getSystemWarnings: async () => [],
  getTransportConnectionState: async () => ({ state: 'connected' }),
  getEditPopoverPendingQuestion: async () => null,
  getNotificationsEnabled: async () => true,
  listLlmConnectionsWithStatus: async () => [fixtureConnection],
  getWorkspaceSettings: async () => ({}),
  getAllDrafts: async () => ({}),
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
  reportWorkbenchReady: async () => {},
  createSession: async () => fixtureSession(),
  createEditPopoverSession: async () => { throw new Error('electronAPI fixture: createEditPopoverSession is not reachable') },
  sendMessage: async (sessionId: string, message: string, attachments?: unknown[]) => {
    gateEvents.push('send')
    sendCalls.push({ sessionId, message, hasAttachments: Array.isArray(attachments) && attachments.length > 0 })
  },
  sessionCommand: async () => ({ ok: true }),
  deleteSession: async () => {},
  showDeleteSessionConfirmation: async () => ({ confirmed: false }),
  storeAttachment: async (_sessionId: string, attachment: { name?: string; mimeType?: string; size?: number }) => {
    gateEvents.push('store')
    return {
      id: 'send-gate-unit-attachment',
      name: attachment.name,
      mimeType: attachment.mimeType,
      size: attachment.size,
      storedPath: '/session/attachments/unit-notes.txt',
    }
  },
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
}

const KNOWN_ON = new Set([
  'onAdminReauthRequired', 'onAppThemeChange', 'onAutomationsChanged', 'onBadgeDraw',
  'onBadgeDrawWindows', 'onCloseRequested', 'onConnectorsChanged', 'onCopilotDeviceCode', 'onCreatorSkillProgress',
  'onDeepLinkNavigate', 'onDefaultPermissionsChanged', 'onInsightProgress', 'onLabelsChanged', 'onLlmConnectionsChanged',
  'onMenuCloseTab', 'onMenuKeyboardShortcuts', 'onMenuNewChat', 'onMenuNewWindowFailed', 'onMenuOpenSettings',
  'onMenuToggleSessionList', 'onMenuToggleSidebar', 'onMessagingBindingChanged', 'onMessagingPendingChanged',
  'onMessagingPlatformStatus', 'onNotificationNavigate', 'onReconnected', 'onSessionEvent',
  'onSessionFilesChanged', 'onSkillsChanged', 'onSourcesChanged', 'onStatusesChanged',
  'onSystemThemeChange', 'onThemePreferencesChange', 'onTransferProgress',
  // POO-670 C3: the external-access overlay host + directory bridge subscribe at
  // AppShell mount — registered listeners so the fail-fast proxy passes them.
  'onExtAccessPairRequested', 'onExtAccessPairResolved', 'onExtAccessConfirmRequested',
  'onExtAccessConfirmResolved', 'onExtAccessChanged', 'onProjectMembersChanged',
  'onTransportConnectionStateChanged', 'onUnreadSummaryChanged', 'onUpdateAvailable',
  'onUpdateDownloadProgress', 'onWhatsAppEvent', 'onWindowFocusChange', 'onWorkspaceThemeChange',
])

function failFastElectronApi(): unknown {
  const localApps = new Proxy({}, {
    get(_target, prop: string | symbol) {
      if (prop === 'getHostInfo') {
        return async () => ({ platform: 'darwin', arch: 'arm64' })
      }
      throw new Error(`electronAPI.localApps.${String(prop)} is not fixed by the send-gate fixture`)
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

// The session route's page subtree is replaced by a shim that reads the REAL
// shell context — the send click drives the production handleSendMessage.
mock.module('@/pages', () => ({
  ChatPage: () => {
    const shell = useAppShellContext()
    return createElement('div', null,
      createElement('button', {
        type: 'button',
        'data-testid': 'send-gate-shim-send',
        onClick: () => shell.onSendMessage(FIXTURE_SESSION_ID, 'hello gate'),
      }, 'send'),
      createElement('button', {
        type: 'button',
        'data-testid': 'send-gate-shim-send-attachment',
        onClick: () => shell.onSendMessage(FIXTURE_SESSION_ID, 'hello gate', [fixtureStagedAttachment]),
      }, 'send-attachment'),
    )
  },
  SourceInfoPage: () => null,
  SettingsNavigator: () => null,
  AppSettingsPage: () => null,
  AccountSecuritySettingsPage: () => null,
  AppearanceSettingsPage: () => null,
  InputSettingsPage: () => null,
  WorkspaceSettingsPage: () => null,
  PermissionsSettingsPage: () => null,
  LabelsSettingsPage: () => null,
  ShortcutsPage: () => null,
  PreferencesPage: () => null,
}))

const { act, cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const { useAppShellContext } = await import('@/context/AppShellContext')
const { navigate, routes } = await import('@/lib/navigate')
// The real space-context module, captured BEFORE the mock below replaces the
// registry entry: the provider stays real, only the strict read learns to
// fall back when the shell re-renders provider-less (the disabled-verdict
// path clears the current user, which drops the provider — production
// surface, harness stand-ins read the fixture scope instead of crashing).
const realProductSpaceContext = await import('@/context/ProductSpaceContext')
mock.module('@/context/ProductSpaceContext', () => ({
  ...realProductSpaceContext,
  useProductSpaceContext: () => {
    const value = realProductSpaceContext.useOptionalProductSpaceContext()
    if (value) return value
    return productSpaceState as unknown as import('@/context/ProductSpaceContext').ProductSpaceContextValue
  },
  useProductSpaceAppLaunchHandoff: () => ({
    publish: (_publisherAccountId: string, _launch: unknown) => {
      throw new Error('send-gate fixture: launch handoff publish is not reachable')
    },
    take: () => null,
    onLaunch: () => () => {},
  }),
}))
const { default: App } = await import('../App')

beforeEach(async () => {
  authenticated = true
  sendCalls.length = 0
  adminValidateCalls = 0
  gateEvents.length = 0
  sendPathValidateOverride = null
  menuNewChatListener = undefined
  resetProductSpaceFixture()
  productSpaceState.bootstrap.mockReset()
  productSpaceState.bootstrap.mockImplementation(async () => 'ready')
  productSpaceState.retryBootstrap.mockReset()
  productSpaceState.retryBootstrap.mockImplementation(async () => 'ready')
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: failFastElectronApi() })
  getDefaultStore().set(activeTabIdAtom, HOME_TAB_ID)
  await i18n.changeLanguage('en')
})
afterEach(() => cleanup())

function renderApp() {
  render(createElement(StrictMode, null, createElement(I18nextProvider, { i18n }, createElement(App))))
}

function sessionState(): { messages: unknown[]; isProcessing: boolean; lastMessageAt?: number } {
  const state = getDefaultStore().get(sessionAtomFamily(FIXTURE_SESSION_ID))
  if (!state) throw new Error('session atom is not registered — the fixture session never mounted')
  return state as { messages: unknown[]; isProcessing: boolean; lastMessageAt?: number }
}

/** Boot the authenticated shell with the fixture session in the list, then
 * navigate to its route — the shimmed page mounts and exposes the send that
 * drives the production handleSendMessage. */
async function mountToSessionShim() {
  renderApp()
  await waitFor(() => expect(screen.getByTestId('home-quick-access-section')).toBeTruthy())
  await act(async () => { navigate(routes.view.allSessions(FIXTURE_SESSION_ID)) })
  await waitFor(() => expect(screen.getByTestId('send-gate-shim-send')).toBeTruthy())
  expect(sessionState().messages).toHaveLength(0)
  // The startup gate consumed its own validate round trip; the counters below
  // measure the SEND path only.
  adminValidateCalls = 0
  sendCalls.length = 0
  gateEvents.length = 0
}

describe('POO-415 S3: the pre-send account gate around the optimistic send', () => {
  // POO-415 fix2: a DISABLED verdict IS the end of the login session. The
  // shared auth-failure flow tears the workbench down (so the provider-less
  // strict readers never crash into the root error boundary) and opens the
  // login step carrying the accountDisabled copy. The account teardown also
  // empties the session table — the optimistic bubble cannot reappear
  // anywhere — and the model request is never issued.
  async function expectDisabledLoginTakeover() {
    await waitFor(() => expect(screen.getByTestId('admin-browser-login-start')).toBeTruthy())
    expect(screen.getByRole('alert').textContent).toContain(i18n.t('onboarding.adminLogin.accountDisabled'))
    expect(screen.queryByText(i18n.t('errors.crash.title'))).toBeNull()
    expect(getDefaultStore().get(sessionAtomFamily(FIXTURE_SESSION_ID))).toBeNull()
    expect(sendCalls).toHaveLength(0)
  }

  it('a DISABLED verdict (normal return) ends the login session: login takeover with the disabled copy, no crash, never calls sendMessage', async () => {
    await mountToSessionShim()
    sendPathValidateOverride = async () => ({ loggedIn: false, errorCode: 'ACCOUNT_DISABLED' })

    await act(async () => { fireEvent.click(screen.getByTestId('send-gate-shim-send')) })
    await waitFor(() => expect(adminValidateCalls).toBe(1))

    await expectDisabledLoginTakeover()
  })

  it('a DISABLED-shaped RPC rejection ends the login session the same way and never calls sendMessage', async () => {
    await mountToSessionShim()
    sendPathValidateOverride = async () => {
      throw Object.assign(new Error('Account disabled by the administrator'), { errorCode: 'ACCOUNT_DISABLED' })
    }

    await act(async () => { fireEvent.click(screen.getByTestId('send-gate-shim-send')) })
    await waitFor(() => expect(adminValidateCalls).toBe(1))

    await expectDisabledLoginTakeover()
  })

  it('a NON-disabled rejection sends normally: the bubble is kept and sendMessage fires', async () => {
    await mountToSessionShim()
    sendPathValidateOverride = async () => {
      throw new Error('admin temporarily unreachable (offline shape)')
    }

    await act(async () => { fireEvent.click(screen.getByTestId('send-gate-shim-send')) })
    await waitFor(() => expect(sendCalls).toHaveLength(1))

    expect(adminValidateCalls).toBe(1)
    expect(sendCalls[0]).toMatchObject({ sessionId: FIXTURE_SESSION_ID, message: 'hello gate' })
    const state = sessionState()
    expect(state.messages.some(message => (message as { content?: string })?.content === 'hello gate')).toBe(true)
  })

  it('an attachment send checks the account BEFORE any byte is stored — a disabled verdict stores nothing and ends the login session', async () => {
    await mountToSessionShim()
    sendPathValidateOverride = async () => ({ loggedIn: false, errorCode: 'ACCOUNT_DISABLED' })

    await act(async () => { fireEvent.click(screen.getByTestId('send-gate-shim-send-attachment')) })
    await waitFor(() => expect(adminValidateCalls).toBe(1))

    // Review round 2 (finding 4c): the baseline order is check → store. The
    // disabled verdict returns before the store step, so no file reaches the
    // session folder, no warning bubble is appended, and the model request is
    // never fired.
    expect(gateEvents).toEqual(['validate'])
    await expectDisabledLoginTakeover()
  })

  it('a healthy attachment send validates exactly once, stores, and delivers the stored attachment', async () => {
    await mountToSessionShim()

    await act(async () => { fireEvent.click(screen.getByTestId('send-gate-shim-send-attachment')) })
    await waitFor(() => expect(sendCalls).toHaveLength(1))

    // Exactly ONE account round trip for the whole send — the attachment
    // path's pre-store check means the post-optimistic check must be skipped.
    expect(gateEvents).toEqual(['validate', 'store', 'send'])
    expect(adminValidateCalls).toBe(1)
    expect(sendCalls[0]).toMatchObject({ sessionId: FIXTURE_SESSION_ID, message: 'hello gate', hasAttachments: true })
    const state = sessionState()
    expect(state.messages.some(message => (message as { content?: string })?.content === 'hello gate')).toBe(true)
  })

  it('a blocked MID-STREAM append under a disabled verdict also ends in the login takeover and never calls sendMessage', async () => {
    await mountToSessionShim()
    // The previous turn is still streaming when the append fires.
    const previousTurnMessage = { id: 'assistant-1', role: 'assistant' as const, content: 'still streaming', timestamp: 1 }
    getDefaultStore().set(sessionAtomFamily(FIXTURE_SESSION_ID), {
      ...fixtureSession(),
      messages: [previousTurnMessage],
      isProcessing: true,
    })
    sendPathValidateOverride = async () => ({ loggedIn: false, errorCode: 'ACCOUNT_DISABLED' })

    await act(async () => { fireEvent.click(screen.getByTestId('send-gate-shim-send')) })
    await waitFor(() => expect(adminValidateCalls).toBe(1))

    // POO-415 fix2: the disabled teardown empties the session table (disabled
    // = session end), so the per-turn rollback contract (previous turn keeps
    // running, list timestamp restored) is superseded by the account surface
    // going away wholesale — no send, no crash, login takeover.
    await expectDisabledLoginTakeover()
    expect(getDefaultStore().get(sessionAtomFamily(FIXTURE_SESSION_ID))).toBeNull()
  })

  // POO-438: the issue-order contract. The validate RPC must be ISSUED
  // before the optimistic bubble exists (everything until the delivery
  // boundary is synchronous preparation — no parallel-benefit claim), the
  // bubble must land while the check is unresolved (the UI never freezes
  // behind the round trip), and delivery must stay gated on the verdict in
  // both directions.
  describe('POO-438: the plain-text check is issued before the send preparation lands', () => {
    interface DeferredValidate {
      promise: Promise<unknown>
      resolve: (value: unknown) => void
    }

    function deferredValidate(): DeferredValidate {
      let resolve!: (value: unknown) => void
      const promise = new Promise<unknown>(res => { resolve = res })
      return { promise, resolve }
    }

    it('the validate RPC is issued BEFORE the optimistic bubble exists, and the bubble lands while the check is in flight', async () => {
      await mountToSessionShim()
      const gate = deferredValidate()
      // Boxed so the closure assignment stays visible to the assertions
      // (a plain `let` would be control-flow-narrowed to null).
      const bubbleCountAtValidateIssue: { value: number | null } = { value: null }
      sendPathValidateOverride = async () => {
        // Read synchronously at ISSUE time: under the old serial order the
        // bubble was already on screen here; issuing before the bubble must
        // find the pre-send state.
        bubbleCountAtValidateIssue.value = sessionState().messages.length
        return gate.promise
      }

      await act(async () => { fireEvent.click(screen.getByTestId('send-gate-shim-send')) })
      // The click handler runs synchronously up to the verdict await: the
      // check is in flight and the bubble is up while the deferred is still
      // pending — the UI did not freeze behind the round trip.
      expect(adminValidateCalls).toBe(1)
      expect(bubbleCountAtValidateIssue.value).toBe(0)
      expect(sessionState().messages.some(message => (message as { content?: string })?.content === 'hello gate')).toBe(true)
      expect(sendCalls).toHaveLength(0)

      await act(async () => { gate.resolve({ loggedIn: true, user: FIXTURE_USER }) })
      await waitFor(() => expect(sendCalls).toHaveLength(1))
      // Exactly one account round trip for the whole send.
      expect(adminValidateCalls).toBe(1)
      expect(sessionState().messages.some(message => (message as { content?: string })?.content === 'hello gate')).toBe(true)
    })

    it('a disabled verdict that lands while the bubble is on screen still rolls the bubble back and enters the login takeover without a send', async () => {
      await mountToSessionShim()
      const gate = deferredValidate()
      sendPathValidateOverride = () => gate.promise

      await act(async () => { fireEvent.click(screen.getByTestId('send-gate-shim-send')) })
      // The optimistic bubble is on screen while the check is unresolved.
      expect(sessionState().messages.some(message => (message as { content?: string })?.content === 'hello gate')).toBe(true)
      expect(sendCalls).toHaveLength(0)

      await act(async () => { gate.resolve({ loggedIn: false, errorCode: 'ACCOUNT_DISABLED' }) })
      await expectDisabledLoginTakeover()
    })
  })
})
