/** Real App login journey through the space-select gate (POO-124 SCENE-1/2/4/5/6).
 * Electron receipts and the ProductSpace hook boundary are unit fixtures, never
 * native evidence; the device-local space ledger is the real storage module. */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, StrictMode, useEffect, useReducer } from 'react'
import { I18nextProvider } from 'react-i18next'
import { getDefaultStore } from 'jotai'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { activeTabIdAtom } from '@/atoms/tab-browser'
import { HOME_TAB_ID } from '../../shared/tab-browser-types'
import { resetProductSpaceStorageMemoryForTests } from '@/lib/product-space-storage'
import type { ProductSpaceSummary } from '@polo-ai/shared/product-spaces'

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

// bun test has no Vite svg loader: the App import chain (ProviderSelectStep,
// lib/provider-icons, MessagingPlatformIcon, PoloAiAppIcon) imports .svg
// assets directly, so bun parses them as JSX and fails with "Expected JSX
// element name but found "?"". Register a data-URL stub for every svg module
// specifier before App is imported (POO-333 组B).
const SVG_DATA_URL = 'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22/%3E'
for (const svgSpec of [
  '@/assets/polo_ai_logo_c.svg',
  '@/assets/messaging-icons/telegram.svg',
  '@/assets/messaging-icons/whatsapp.svg',
  '@/assets/messaging-icons/lark.svg',
  // POO-486 merge: ConnectorBrandIcon (home 首启对话框 → ConnectCard) adds
  // these three; the same unstable-loader race as the jpg stub below hit
  // dingtalk.svg once ("Legacy HTML comments not implemented yet").
  '@/assets/messaging-icons/dingtalk.svg',
  '@/assets/messaging-icons/wecom.svg',
  '@/assets/messaging-icons/wechat.svg',
  '@/assets/provider-icons/aws.svg',
  '@/assets/provider-icons/azure.svg',
  '@/assets/provider-icons/claude.svg',
  '@/assets/provider-icons/copilot.svg',
  '@/assets/provider-icons/google.svg',
  '@/assets/provider-icons/huggingface.svg',
  '@/assets/provider-icons/kimi.svg',
  '@/assets/provider-icons/minimax.svg',
  '@/assets/provider-icons/mistral.svg',
  '@/assets/provider-icons/ollama.svg',
  '@/assets/provider-icons/openai.svg',
  '@/assets/provider-icons/openrouter.svg',
  '@/assets/provider-icons/pi.svg',
  '@/assets/provider-icons/vercel.svg',
]) {
  mock.module(svgSpec, () => ({ default: SVG_DATA_URL }))
}
// TopBar/AppIcon import the app icon as a RELATIVE png asset (bun has no
// loader for that either); the specifier below resolves from this test to the
// same absolute file both importers mean (POO-333 组B).
mock.module('../../../resources/icon.png', () => ({
  default: 'data:image/png;base64,',
}))
// POO-486 merge: ConnectorBrandIcon imports the feishu app icon as a .jpg
// asset; under bun test the loader pick is unstable (sometimes the file
// loader, sometimes transpile-as-JS → "Expected \";\""). Pin it like the
// svg/png stubs above.
mock.module('@/assets/messaging-icons/feishu-app-icon.jpg', () => ({
  default: 'data:image/jpeg;base64,',
}))

const themeContextStub = {
  mode: 'light', colorTheme: 'default', font: 'system',
  setMode: () => {}, setColorTheme: () => {}, setFont: () => {},
  activeWorkspaceId: null, workspaceColorTheme: null, setWorkspaceColorTheme: () => {},
  resolvedMode: 'light', systemPreference: 'light', effectiveColorTheme: 'default',
  previewColorTheme: null, setPreviewColorTheme: () => {}, effectiveColorThemeSource: 'app',
  themeLoadError: null, presetTheme: null, resolvedTheme: {}, isDark: false,
  isScenic: false, shikiTheme: 'github-light', shikiConfig: {}, loaded: true,
}
mock.module('@/context/ThemeContext', () => ({
  ThemeProvider: ({ children }: { children?: unknown }) => children ?? null,
  useTheme: () => themeContextStub,
  useOptionalTheme: () => themeContextStub,
}))
mock.module('@/hooks/useTheme', () => ({
  useTheme: () => ({
    theme: {}, defaultTheme: {}, shikiTheme: 'github-light', shikiConfig: {},
    presetTheme: null, isDark: false, isScenic: false,
  }),
}))

const FIXTURE_ACCOUNT_ID = 'space-select-unit-account'
const PERSONAL_ID = 'personal-unit-space'
const ENTERPRISE_ID = 'enterprise-unit-space'
const SECOND_ENTERPRISE_ID = 'enterprise-unit-space-2'
const RESTRICTED_ENTERPRISE_ID = 'enterprise-unit-space-restricted'

const personalSpace = {
  id: PERSONAL_ID, kind: 'personal', name: '我的空间', accessMode: 'active',
} as unknown as ProductSpaceSummary
const enterpriseSpace = {
  id: ENTERPRISE_ID, kind: 'enterprise', enterpriseId: 'ent-1', name: '星辰传媒',
  role: 'member', accessMode: 'active',
  payer: { kind: 'enterprise', enterpriseId: 'ent-1' },
} as unknown as ProductSpaceSummary
const secondEnterpriseSpace = {
  id: SECOND_ENTERPRISE_ID, kind: 'enterprise', enterpriseId: 'ent-2', name: '蓝湖设计',
  role: 'manager', accessMode: 'active',
  payer: { kind: 'enterprise', enterpriseId: 'ent-2' },
} as unknown as ProductSpaceSummary
const restrictedEnterpriseSpace = {
  id: RESTRICTED_ENTERPRISE_ID, kind: 'enterprise', enterpriseId: 'ent-3', name: '恒岳法务',
  role: 'member', accessMode: 'read_only', restrictionCode: 'billing_restricted',
  payer: { kind: 'enterprise', enterpriseId: 'ent-3' },
} as unknown as ProductSpaceSummary

/** Mutable fixture the mocked hook snapshots per render. */
const productSpaceState = {
  accountId: FIXTURE_ACCOUNT_ID,
  flowState: 'ready',
  productSpaces: [personalSpace] as ProductSpaceSummary[],
  allProductSpaces: [personalSpace] as ProductSpaceSummary[],
  personalProductSpaceId: PERSONAL_ID,
  activeProductSpace: { id: PERSONAL_ID, kind: 'personal', name: '我的空间' },
  activeProductSpaceId: PERSONAL_ID as string | null,
  productSpaceContextKey: `${FIXTURE_ACCOUNT_ID}|${PERSONAL_ID}`,
  contextVersion: 1,
  pendingSwitch: null as unknown,
  unavailableSpaceIds: new Set<string>(),
  spaceSelectionSource: 'fresh' as 'fresh' | 'memory-invalid' | 'stored',
  error: null,
  bootstrap: mock(async (): Promise<'ready' | 'error' | 'contract-blocked' | null> => 'ready'),
  refreshProductSpaces: async () => {},
  retryBootstrap: mock(async (): Promise<'ready' | 'error' | 'contract-blocked' | null> => 'ready'),
  requestSwitch: mock(async (_targetId: string) => {}),
  confirmStopAndSwitch: mock(async () => {}),
  retryFailedStops: async () => {},
  retryTargetLoad: async () => {},
  cancelSwitch: async () => {},
  stopSwitchExecution: async () => {},
  dismissTargetAccessLost: () => {},
  // POO-313: logout/auth-failure teardown keeps the per-account space
  // memory; only the fixture hook exposes the split primitives here.
  resetAccountState: mock(() => {}),
  clearAccount: mock(() => {}),
  rollbackToOrigin: async () => false,
  enterContractBlocked: () => {},
}

/** Fixture mutation → hook re-render, mirroring how the real hook's own
 * setState drives the next render after refreshProductSpaces. */
const FIXTURE_STATE_EVENT = 'fixture:product-space-state-updated'

mock.module('@/hooks/useProductSpaceContext', () => ({
  useProductSpaceContextState: () => {
    const [, bump] = useReducer((count: number) => count + 1, 0)
    useEffect(() => {
      const onFixtureChange = () => bump()
      window.addEventListener(FIXTURE_STATE_EVENT, onFixtureChange)
      return () => window.removeEventListener(FIXTURE_STATE_EVENT, onFixtureChange)
    }, [])
    return { ...productSpaceState }
  },
}))

/** Reset-app probe: App wires the REAL executeReset into
 * ResetConfirmationDialog as onConfirm. The presentational dialog (random
 * math answer) is stubbed so the test invokes the production callback
 * directly — registered before App is imported below. */
let executeResetProbe: (() => void) | null = null
mock.module('@/components/ResetConfirmationDialog', () => ({
  ResetConfirmationDialog: ({ onConfirm }: { onConfirm: () => void }) => {
    executeResetProbe = onConfirm
    return null
  },
}))

const FIXTURE_USER = {
  id: FIXTURE_ACCOUNT_ID,
  username: 'space-select-unit',
  displayName: '王晓蕴',
}

/** Publish a fixture mutation the way the real hook publishes its own state
 * updates: the mocked hook re-snapshots on the next render this triggers. */
function fixtureStateMutated() {
  window.dispatchEvent(new Event(FIXTURE_STATE_EVENT))
}

const UNSUBSCRIBE = () => {}
let authenticated = false
let reauthListener: ((value: unknown) => void) | undefined

const electronApiExplicit: Record<string, unknown> = {
  // POO-537 archive slice: the home mount probes the archived-list
  // channel (C-02) — a frozen r1 body keeps every archive entry
  // hidden; these journeys never archive, so the writes stay
  // fail-fast like the rest of the fixture.
  pmListArchivedProjects: async () => ({ contractVersion: 'poo205-contract-r1', projects: [] }),
  pmArchiveProject: async () => { throw new Error('electronAPI fixture: pmArchiveProject is not reachable in the space-select journey fixture') },
  pmRestoreProject: async () => { throw new Error('electronAPI fixture: pmRestoreProject is not reachable in the space-select journey fixture') },
  isDebugMode: async () => false,
  getWindowWorkspace: async () => 'ws-space-select-unit',
  // Route read added in v0.17.0 (routeThroughProductSpace); the preload
  // fallback shape is `async () => null` — without it the fail-fast proxy
  // turns the route read into space-error before any screen can render.
  getWindowLaunchContext: async () => null,
  // POO-172 moved the App-level chat-link callback onto electronAPI.browserPane
  // (App.tsx useOpenBrowserLink). These suites never click a browser link; the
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
  // These suites never open the browser area: list stays empty and the
  // actions AppShell fires on mount are no-ops. Deliberately NO
  // `setControlSupported` — its presence would start the take-over support
  // probe, which reads window.electronAPI.setBrowserControl (not fixed here);
  // same decision-L shape as the E2E harness preload.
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
  adminGetAuthConfig: async () => ({ phoneAuthEnabled: false }),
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
  // POO-487 identity surface: App reads the profile projection on every
  // signed-in mount (best-effort). The deterministic failure keeps this
  // suite's receipt-fallback render path and the fail-fast proxy quiet.
  adminGetMyProfile: async () => ({ success: false as const, errorCode: 'UNAUTHORIZED', message: 'identity fixture: profile read not reachable' }),
  adminLogout: async () => { authenticated = false; return { success: true } },
  // executeReset (reset-app confirm) runs the full logout RPC before the
  // clearAccount teardown — a separate channel from the space-select logout
  // (adminLogout) above.
  logout: async () => ({ success: true }),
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
  supportPreviewReport: async () => { throw new Error('electronAPI fixture: supportPreviewReport is not reachable in this space-select journey fixture') },
  supportSubmitReport: async () => { throw new Error('electronAPI fixture: supportSubmitReport is not reachable') },
  onAdminReauthRequired: (listener: (value: unknown) => void) => { reauthListener = listener; return () => { reauthListener = undefined } },
  adminSyncConnections: mock(async () => ({ success: true })),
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
  getWorkspaces: async () => [{ id: 'ws-space-select-unit', name: 'Unit workspace', rootPath: '/unit-read-only' }],
  productSpaceGetCatalog: async () => ({
    success: false as const,
    errorCode: 'request_failed',
    message: 'catalog intentionally unavailable in the space-select journey fixture',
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
  listLlmConnectionsWithStatus: mock(async () => []),
  getWorkspaceSettings: mock(async () => ({})),
  getAllDrafts: async () => ({}),
  setDraft: async () => {},
  getAppTheme: async () => null,
  // POO-203: scenarios that reach Home mount FreeFormInput, whose input-settings
  // effect reads these on mount — deterministic values keep the strict fixture
  // from throwing inside the composer render (same registrations as the
  // FreeFormInput.submit-gate / server-directory-browser fixtures).
  getAutoCapitalisation: async () => false,
  getSendMessageKey: async () => 'enter',
  getSpellCheck: async () => false,
  getHomeDir: async () => '/',
  getUpdateInfo: async () => ({ available: false, latestVersion: null }),
  getDismissedUpdateVersion: async () => null,
  checkGitBash: async () => ({ platform: 'darwin', found: true, installed: true }),
  isChannelAvailable: () => true,
  getWindowFocusState: async () => ({ focused: true }),
  refreshBadge: () => {},
  // useWorkbenchReady awaits/.catches the receipt — must be promise-shaped.
  reportWorkbenchReady: async () => {},
  createSession: async () => { throw new Error('electronAPI fixture: createSession is not reachable in this space-select journey fixture') },
  createEditPopoverSession: async () => { throw new Error('electronAPI fixture: createEditPopoverSession is not reachable') },
  sendMessage: async () => { throw new Error('electronAPI fixture: sendMessage is not reachable') },
  deleteSession: async () => {},
  showDeleteSessionConfirmation: async () => ({ confirmed: false }),
  storeAttachment: async () => ({ id: 'space-select-unit-attachment' }),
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
      throw new Error(`electronAPI.localApps.${String(prop)} is not fixed by the space-select journey fixture`)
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

let rerenderApp: (() => void) | null = null

function renderAppTree() {
  const tree = createElement(StrictMode, null, createElement(I18nextProvider, { i18n }, createElement(App)))
  const { rerender } = render(tree)
  rerenderApp = () => rerender(tree)
}

beforeEach(async () => {
  authenticated = false
  resetProductSpaceStorageMemoryForTests()
  productSpaceState.productSpaces = [personalSpace]
  productSpaceState.allProductSpaces = [personalSpace]
  productSpaceState.activeProductSpaceId = PERSONAL_ID
  productSpaceState.activeProductSpace = { id: PERSONAL_ID, kind: 'personal', name: '我的空间' }
  productSpaceState.pendingSwitch = null
  productSpaceState.spaceSelectionSource = 'fresh'
  productSpaceState.resetAccountState.mockClear()
  productSpaceState.clearAccount.mockClear()
  productSpaceState.bootstrap.mockReset()
  productSpaceState.bootstrap.mockImplementation(async () => 'ready')
  productSpaceState.requestSwitch.mockReset()
  productSpaceState.requestSwitch.mockImplementation(async () => {})
  productSpaceState.confirmStopAndSwitch.mockReset()
  productSpaceState.confirmStopAndSwitch.mockImplementation(async () => {})
  ;(electronApiExplicit.adminSyncConnections as ReturnType<typeof mock>).mockReset()
  ;(electronApiExplicit.adminSyncConnections as ReturnType<typeof mock>).mockImplementation(async () => ({ success: true }))
  ;(electronApiExplicit.listLlmConnectionsWithStatus as ReturnType<typeof mock>).mockReset()
  ;(electronApiExplicit.listLlmConnectionsWithStatus as ReturnType<typeof mock>).mockImplementation(async () => [])
  ;(electronApiExplicit.getWorkspaceSettings as ReturnType<typeof mock>).mockReset()
  ;(electronApiExplicit.getWorkspaceSettings as ReturnType<typeof mock>).mockImplementation(async () => ({}))
  rerenderApp = null
  executeResetProbe = null
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: failFastElectronApi() })
  getDefaultStore().set(activeTabIdAtom, HOME_TAB_ID)
  await i18n.changeLanguage('zh-Hans')
})

afterEach(() => {
  rerenderApp = null
  cleanup()
  resetProductSpaceStorageMemoryForTests()
})

function assertHome() {
  expect(screen.getByTestId('home-quick-access-section')).toBeTruthy()
  expect(screen.queryByTestId('product-space-select-screen')).toBeNull()
}

function selectItems() {
  return screen.getAllByTestId('product-space-select-item')
}

/** Wire the fixture switch transaction the way the REAL hook behaves with
 * zero active executions: requestSwitch itself runs prepare → (empty) stop →
 * commit and resolves only after the target is committed. The setTimeout gap
 * preserves the real IPC-shaped window between the click and the first
 * pendingSwitch publish — a router that reads committed state too early
 * (the POO-124 review race) fails inside this window. */
function armSwitchTransaction() {
  productSpaceState.requestSwitch.mockImplementation(async (targetId: string) => {
    productSpaceState.pendingSwitch = { targetId, phase: 'target-loading', executions: [], statuses: {}, errorCode: null }
    fixtureStateMutated()
    await new Promise(resolve => setTimeout(resolve, 0))
    productSpaceState.pendingSwitch = null
    productSpaceState.activeProductSpaceId = targetId
    const targetSpace = productSpaceState.productSpaces.find(space => space.id === targetId)
    if (targetSpace) productSpaceState.activeProductSpace = { id: targetSpace.id, kind: targetSpace.kind, name: targetSpace.name }
    fixtureStateMutated()
  })
}

/** Stored-memory fixture: the bootstrap committed the account's last-used
 * space into active and says so ('stored'). POO-313 (revised D-PC-15): this
 * state goes DIRECTLY into the shell — the gate only ever sees it when the
 * memory is unusable, so gate scenarios arm armMemoryInvalidGate instead. */
function armStoredEnterpriseGate() {
  productSpaceState.spaceSelectionSource = 'stored'
  productSpaceState.productSpaces = [personalSpace, enterpriseSpace]
  productSpaceState.allProductSpaces = [personalSpace, enterpriseSpace]
  productSpaceState.activeProductSpaceId = ENTERPRISE_ID
  productSpaceState.activeProductSpace = {
    id: ENTERPRISE_ID, kind: 'enterprise', name: '星辰传媒', accessMode: 'active',
  } as unknown as typeof productSpaceState.activeProductSpace
}

/** Unusable-memory fixture (POO-313): a stored id existed but bootstrap
 * found it unavailable; with a stored id the bootstrap target falls to the
 * personal space (see useProductSpaceContext.ts:661-673), not the
 * recommended enterprise — the gate must confirm once
 * (source 'memory-invalid'). */
function armMemoryInvalidGate() {
  productSpaceState.spaceSelectionSource = 'memory-invalid'
  productSpaceState.productSpaces = [personalSpace, enterpriseSpace]
  productSpaceState.allProductSpaces = [personalSpace, enterpriseSpace]
  productSpaceState.activeProductSpaceId = ENTERPRISE_ID
  productSpaceState.activeProductSpace = {
    id: ENTERPRISE_ID, kind: 'enterprise', name: '星辰传媒', accessMode: 'active',
  } as unknown as typeof productSpaceState.activeProductSpace
}

/** POO-144: publish the commit event exactly the way the real hook's
 * publishCommittedSelection does after every committed selection. */
function publishSpaceCommitted(productSpaceId: string) {
  window.dispatchEvent(new CustomEvent('polo:product-space-changed', {
    detail: {
      accountId: FIXTURE_ACCOUNT_ID,
      productSpaceId,
      contextKey: `${FIXTURE_ACCOUNT_ID}|${productSpaceId}`,
    },
  }))
}

describe('登录后空间选择（space-select 门禁）× 真实 App', () => {
  it('SCENE-2/4：单空间账号登录直通 Home，不出现选择页', async () => {
    authenticated = true
    renderAppTree()
    await waitFor(() => expect(screen.getByTestId('home-quick-access-section')).toBeTruthy())
    expect(screen.queryByTestId('product-space-select-screen')).toBeNull()
    expect(productSpaceState.bootstrap).toHaveBeenCalledTimes(1)
  })

  it('POO-313：多空间账号本机记忆有效（stored）时直达上次使用的空间进入 Home，不出选择页、零切换事务', async () => {
    authenticated = true
    armStoredEnterpriseGate()
    armSwitchTransaction()
    renderAppTree()
    await waitFor(() => expect(screen.getByTestId('home-quick-access-section')).toBeTruthy())
    expect(screen.queryByTestId('product-space-select-screen')).toBeNull()
    expect(productSpaceState.requestSwitch).not.toHaveBeenCalled()
    expect(productSpaceState.confirmStopAndSwitch).not.toHaveBeenCalled()
  })

  it('POO-313：记忆失效（memory-invalid）的多空间登录停在选择页，确认 bootstrap 已提交的空间零切换事务直达 Home', async () => {
    authenticated = true
    armMemoryInvalidGate()
    renderAppTree()
    await waitFor(() => expect(screen.getByTestId('product-space-select-screen')).toBeTruthy())
    expect(screen.queryByTestId('home-quick-access-section')).toBeNull()
    // bootstrap 的替代空间默认选中且置顶
    const rows = selectItems()
    expect(rows[0]!.getAttribute('data-space-id')).toBe(ENTERPRISE_ID)
    expect(rows[0]!.getAttribute('data-active')).toBe('true')
    expect(screen.getByTestId('product-space-select-confirm').textContent).toBe('进入「星辰传媒」')
    // 账号身份与退出登录（M4/S1）
    expect(screen.getByTestId('product-space-select-account').textContent).toContain('王晓蕴')
    expect(screen.getByTestId('product-space-select-logout').textContent).toBe('退出登录')
    await act(async () => { fireEvent.click(screen.getByTestId('product-space-select-confirm')) })
    await waitFor(() => expect(screen.getByTestId('home-quick-access-section')).toBeTruthy())
    expect(productSpaceState.requestSwitch).not.toHaveBeenCalled()
    expect(productSpaceState.confirmStopAndSwitch).not.toHaveBeenCalled()
  })

  it('SCENE-1：确认不同空间恰走一次切换事务，提交后进入 Home', async () => {
    authenticated = true
    armMemoryInvalidGate()
    armSwitchTransaction()
    renderAppTree()
    await waitFor(() => expect(screen.getByTestId('product-space-select-screen')).toBeTruthy())
    fireEvent.click(selectItems().find(row => row.getAttribute('data-space-id') === PERSONAL_ID)!)
    expect(screen.getByTestId('product-space-select-confirm').textContent).toBe('进入「我的空间」')
    await act(async () => {
      fireEvent.click(screen.getByTestId('product-space-select-confirm'))
      // requestSwitch 的完成晚于点击（IPC 形状）：完成路由只认 settled 之后
      // 的已提交状态，不得在 pendingSwitch 出现前抢跑清掉目标。
      await new Promise(resolve => setTimeout(resolve, 5))
    })
    expect(productSpaceState.requestSwitch).toHaveBeenCalledTimes(1)
    expect(productSpaceState.requestSwitch).toHaveBeenCalledWith(PERSONAL_ID)
    await waitFor(() => expect(screen.getByTestId('home-quick-access-section')).toBeTruthy())
  })

  it('活跃 executions 时切换对话框覆盖选择页：对话框内确认后才提交进入 Home', async () => {
    authenticated = true
    // POO-203 后，选择页带推荐标记且 active 停在个人空间的真实状态是
    // memory-invalid（首登 fresh 已直达企业）。
    productSpaceState.spaceSelectionSource = 'memory-invalid'
    productSpaceState.productSpaces = [personalSpace, enterpriseSpace]
    productSpaceState.allProductSpaces = [personalSpace, enterpriseSpace]
    productSpaceState.activeProductSpaceId = PERSONAL_ID
    productSpaceState.activeProductSpace = { id: PERSONAL_ID, kind: 'personal', name: '我的空间' }
    // 有活跃任务：requestSwitch 停在 confirm 相位，等待对话框内的显式终止确认
    productSpaceState.requestSwitch.mockImplementation(async (targetId: string) => {
      productSpaceState.pendingSwitch = {
        targetId,
        phase: 'confirm',
        executions: [{ executionId: 'exec-1', name: '正在运行的任务', status: 'running' }],
        statuses: { 'exec-1': 'running' },
        errorCode: null,
      }
      fixtureStateMutated()
    })
    productSpaceState.confirmStopAndSwitch.mockImplementation(async () => {
      const target = productSpaceState.pendingSwitch as { targetId: string } | null
      productSpaceState.pendingSwitch = null
      if (target) {
        productSpaceState.activeProductSpaceId = target.targetId
        const targetSpace = productSpaceState.productSpaces.find(space => space.id === target.targetId)
        if (targetSpace) productSpaceState.activeProductSpace = { id: targetSpace.id, kind: targetSpace.kind, name: targetSpace.name }
      }
      fixtureStateMutated()
    })
    renderAppTree()
    await waitFor(() => expect(screen.getByTestId('product-space-select-screen')).toBeTruthy())
    // 首登推荐默认企业：一键确认进入企业空间
    expect(screen.getByTestId('product-space-select-recommended-tag')).toBeTruthy()
    await act(async () => {
      fireEvent.click(screen.getByTestId('product-space-select-confirm'))
      await Promise.resolve()
    })
    // 对话框渲染在门禁之上（space-select 分支在 ProductSpace provider 内）
    await waitFor(() => expect(screen.getByTestId('product-space-switch-dialog')).toBeTruthy())
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '终止全部并切换' }))
      await Promise.resolve()
    })
    await waitFor(() => expect(screen.getByTestId('home-quick-access-section')).toBeTruthy())
    expect(productSpaceState.confirmStopAndSwitch).toHaveBeenCalledTimes(1)
  })

  it('POO-203：首登无本地记忆时 bootstrap 已提交首个 active 企业，登录直达 Home 不出选择页、零切换事务', async () => {
    authenticated = true
    // 模拟 POO-203 bootstrap 的首登提交结果：fresh（本机无记忆）且首个
    // active 企业已提交为 active——App 路由必须跳过选择页。
    productSpaceState.spaceSelectionSource = 'fresh'
    productSpaceState.productSpaces = [personalSpace, enterpriseSpace]
    productSpaceState.allProductSpaces = [personalSpace, enterpriseSpace]
    productSpaceState.activeProductSpaceId = ENTERPRISE_ID
    // 完整 summary 形状（含 accessMode）：App 的直达判定只认 active 企业
    productSpaceState.activeProductSpace = {
      id: ENTERPRISE_ID, kind: 'enterprise', name: '星辰传媒', accessMode: 'active',
    } as unknown as typeof productSpaceState.activeProductSpace
    armSwitchTransaction()
    renderAppTree()
    await waitFor(() => expect(screen.getByTestId('home-quick-access-section')).toBeTruthy())
    expect(screen.queryByTestId('product-space-select-screen')).toBeNull()
    expect(productSpaceState.requestSwitch).not.toHaveBeenCalled()
    expect(productSpaceState.confirmStopAndSwitch).not.toHaveBeenCalled()
  })

  it('POO-203：首登无 active 企业（仅受限企业）仍停在选择页，默认个人空间不自动进受限空间', async () => {
    authenticated = true
    productSpaceState.spaceSelectionSource = 'fresh'
    productSpaceState.productSpaces = [personalSpace, restrictedEnterpriseSpace]
    productSpaceState.allProductSpaces = [personalSpace, restrictedEnterpriseSpace]
    productSpaceState.activeProductSpaceId = PERSONAL_ID
    productSpaceState.activeProductSpace = { id: PERSONAL_ID, kind: 'personal', name: '我的空间' }
    armSwitchTransaction()
    renderAppTree()
    await waitFor(() => expect(screen.getByTestId('product-space-select-screen')).toBeTruthy())
    // 没有 active 企业就没有推荐标记
    expect(screen.queryByTestId('product-space-select-recommended-tag')).toBeNull()
    await act(async () => {
      fireEvent.click(screen.getByTestId('product-space-select-confirm'))
      await new Promise(resolve => setTimeout(resolve, 5))
    })
    // 默认选中个人空间（bootstrap 已提交）：确认后零切换事务进入
    expect(productSpaceState.requestSwitch).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.getByTestId('home-quick-access-section')).toBeTruthy())
  })

  it('记忆失效（memory-invalid）时选择页推荐企业置顶、带推荐标记并默认选中，确认走切换事务进入企业空间', async () => {
    authenticated = true
    productSpaceState.spaceSelectionSource = 'memory-invalid'
    productSpaceState.productSpaces = [personalSpace, enterpriseSpace]
    productSpaceState.allProductSpaces = [personalSpace, enterpriseSpace]
    productSpaceState.activeProductSpaceId = PERSONAL_ID
    productSpaceState.activeProductSpace = { id: PERSONAL_ID, kind: 'personal', name: '我的空间' }
    armSwitchTransaction()
    renderAppTree()
    await waitFor(() => expect(screen.getByTestId('product-space-select-screen')).toBeTruthy())
    expect(screen.getByText('上次使用的空间当前不可用，已为你推荐可进入的空间。')).toBeTruthy()
    const rows = selectItems()
    expect(rows[0]!.getAttribute('data-space-id')).toBe(ENTERPRISE_ID)
    expect(rows[0]!.getAttribute('data-active')).toBe('true')
    expect(screen.getByTestId('product-space-select-recommended-tag').textContent).toBe('推荐')
    await act(async () => {
      fireEvent.click(screen.getByTestId('product-space-select-confirm'))
      await new Promise(resolve => setTimeout(resolve, 5))
    })
    expect(productSpaceState.requestSwitch).toHaveBeenCalledTimes(1)
    expect(productSpaceState.requestSwitch).toHaveBeenCalledWith(ENTERPRISE_ID)
    await waitFor(() => expect(screen.getByTestId('home-quick-access-section')).toBeTruthy())
  })

  it('SCENE-6/S3：受限企业照常入列带「受限」，选中显示受限说明且确认不被 active 校验拦截', async () => {
    authenticated = true
    armMemoryInvalidGate()
    productSpaceState.productSpaces = [personalSpace, enterpriseSpace, restrictedEnterpriseSpace]
    productSpaceState.allProductSpaces = [personalSpace, enterpriseSpace, restrictedEnterpriseSpace]
    armSwitchTransaction()
    renderAppTree()
    await waitFor(() => expect(screen.getByTestId('product-space-select-screen')).toBeTruthy())
    const restrictedRow = selectItems().find(row => row.getAttribute('data-space-id') === RESTRICTED_ENTERPRISE_ID)
    expect(restrictedRow!.getAttribute('data-restricted')).toBe('true')
    expect(restrictedRow!.textContent).toContain('受限')
    expect(screen.queryByTestId('product-space-select-restricted-note')).toBeNull()
    fireEvent.click(restrictedRow!)
    const note = screen.getByTestId('product-space-select-restricted-note')
    expect(note.textContent).toContain('「恒岳法务」当前受限')
    expect(note.textContent).toContain('不会被自动恢复为默认空间')
    await act(async () => {
      fireEvent.click(screen.getByTestId('product-space-select-confirm'))
      await new Promise(resolve => setTimeout(resolve, 5))
    })
    expect(productSpaceState.requestSwitch).toHaveBeenCalledWith(RESTRICTED_ENTERPRISE_ID)
    await waitFor(() => expect(screen.getByTestId('home-quick-access-section')).toBeTruthy())
  })

  it('M7/A5：确认瞬间目标已从列表移除时不发起切换事务，停留选择页可重选', async () => {
    authenticated = true
    armMemoryInvalidGate()
    renderAppTree()
    await waitFor(() => expect(screen.getByTestId('product-space-select-screen')).toBeTruthy())
    fireEvent.click(selectItems().find(row => row.getAttribute('data-space-id') === PERSONAL_ID)!)
    // 目标失权并在选择页停留期间被刷新移除（新列表已提交）
    productSpaceState.productSpaces = [enterpriseSpace]
    productSpaceState.allProductSpaces = [enterpriseSpace]
    await act(async () => { fixtureStateMutated() })
    await waitFor(() => expect(screen.queryAllByTestId('product-space-select-item')
      .some(row => row.getAttribute('data-space-id') === PERSONAL_ID)).toBe(false))
    // 已不在授权列表内的目标不得发起切换事务
    await act(async () => {
      fireEvent.click(screen.getByTestId('product-space-select-confirm'))
      await Promise.resolve()
    })
    expect(productSpaceState.requestSwitch).not.toHaveBeenCalled()
    expect(screen.getByTestId('product-space-select-screen')).toBeTruthy()
    expect(screen.queryByTestId('home-quick-access-section')).toBeNull()
  })

  it('S1：选择页退出登录复用现有登出语义，回到登录页且不进入任何空间', async () => {
    authenticated = true
    armMemoryInvalidGate()
    renderAppTree()
    await waitFor(() => expect(screen.getByTestId('product-space-select-screen')).toBeTruthy())
    await act(async () => { fireEvent.click(screen.getByTestId('product-space-select-logout')) })
    await waitFor(() => expect(screen.getByTestId('admin-browser-login-start')).toBeTruthy())
    // POO-313：登出走保记忆的 teardown（resetAccountState），不清空间记忆
    expect(productSpaceState.resetAccountState).toHaveBeenCalledTimes(1)
    expect(productSpaceState.clearAccount).not.toHaveBeenCalled()
    expect(authenticated).toBe(false)
    expect(screen.queryByTestId('home-quick-access-section')).toBeNull()
  })

  it('POO-313：管理员鉴权失败（handleAdminAuthFailure）走保记忆的 teardown（resetAccountState），不清空间记忆', async () => {
    authenticated = true
    armMemoryInvalidGate()
    renderAppTree()
    await waitFor(() => expect(screen.getByTestId('product-space-select-screen')).toBeTruthy())
    // 生产接线：onAdminReauthRequired 订阅直达 handleAdminAuthFailure（同 epoch 用例的触发方式）。
    await act(async () => { reauthListener?.({ loggedIn: false, errorCode: 'TOKEN_EXPIRED' }) })
    await waitFor(() => expect(screen.getByTestId('admin-browser-login-start')).toBeTruthy())
    // 与登出同一条保记忆 teardown：会话结束、记忆保留，clearAccount 不参与。
    expect(productSpaceState.resetAccountState).toHaveBeenCalledTimes(1)
    expect(productSpaceState.resetAccountState).toHaveBeenCalledWith(FIXTURE_ACCOUNT_ID)
    expect(productSpaceState.clearAccount).not.toHaveBeenCalled()
    expect(screen.queryByTestId('home-quick-access-section')).toBeNull()
  })

  it('POO-415：确定的 ACCOUNT_DISABLED 判定同样走 handleAdminAuthFailure 的会话结束流程，登录页携带禁用文案', async () => {
    authenticated = true
    armMemoryInvalidGate()
    renderAppTree()
    await waitFor(() => expect(screen.getByTestId('product-space-select-screen')).toBeTruthy())
    // 生产接线：onAdminReauthRequired 订阅直达 handleAdminAuthFailure（同 epoch 用例的触发方式）。
    await act(async () => { reauthListener?.({ loggedIn: false, errorCode: 'ACCOUNT_DISABLED' }) })
    await waitFor(() => expect(screen.getByTestId('admin-browser-login-start')).toBeTruthy())
    // POO-314 review F1 的文案路径：登录步骤打开时带上禁用文案（处理办法是联系
    // 管理员），而不是空白报错。
    expect(screen.getByRole('alert').textContent).toContain(i18n.t('onboarding.adminLogin.accountDisabled'))
    // 与 TOKEN_EXPIRED 同一条保记忆 teardown：会话结束、记忆保留，clearAccount 不参与。
    expect(productSpaceState.resetAccountState).toHaveBeenCalledTimes(1)
    expect(productSpaceState.resetAccountState).toHaveBeenCalledWith(FIXTURE_ACCOUNT_ID)
    expect(productSpaceState.clearAccount).not.toHaveBeenCalled()
    expect(screen.queryByTestId('home-quick-access-section')).toBeNull()
  })

  it('POO-313：重置应用（executeReset）走真正的 clearAccount，同时清空间记忆', async () => {
    authenticated = true
    armStoredEnterpriseGate()
    renderAppTree()
    await waitFor(() => expect(screen.getByTestId('home-quick-access-section')).toBeTruthy())
    // 重置确认对话框的 onConfirm 就是 App 的真实 executeReset（探针捕获）。
    expect(executeResetProbe).toBeTruthy()
    await act(async () => { executeResetProbe!() })
    // 重置回到 onboarding 初始向导（executeReset 置 needsAdminLogin:false，不出登录表单）。
    await waitFor(() => expect(screen.getByTestId('onboarding-wizard')).toBeTruthy())
    // 重置必须真正遗忘：clearAccount（设备账本 + 已验证上下文），不走保记忆的 resetAccountState。
    expect(productSpaceState.clearAccount).toHaveBeenCalledTimes(1)
    expect(productSpaceState.clearAccount).toHaveBeenCalledWith(FIXTURE_ACCOUNT_ID)
    expect(productSpaceState.resetAccountState).not.toHaveBeenCalled()
    expect(screen.queryByTestId('home-quick-access-section')).toBeNull()
  })

  it('epoch：选择页停留期间会话过期时，后续晚到的空间结果不得落地（回到登录页）', async () => {
    authenticated = true
    armMemoryInvalidGate()
    armSwitchTransaction()
    renderAppTree()
    await waitFor(() => expect(screen.getByTestId('product-space-select-screen')).toBeTruthy())
    fireEvent.click(selectItems().find(row => row.getAttribute('data-space-id') === PERSONAL_ID)!)
    // 事务仍在飞行中（setTimeout 缺口内）会话过期
    await act(async () => {
      fireEvent.click(screen.getByTestId('product-space-select-confirm'))
      await Promise.resolve()
    })
    expect(productSpaceState.requestSwitch).toHaveBeenCalledTimes(1)
    await act(async () => { reauthListener?.({ loggedIn: false, errorCode: 'TOKEN_EXPIRED' }) })
    await waitFor(() => expect(screen.getByTestId('admin-browser-login-start')).toBeTruthy())
    // 晚到的事务完成（fixture 提交 active + 清 pending）不得把过期会话送进 Home
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
    expect(screen.queryByTestId('home-quick-access-section')).toBeNull()
    expect(screen.queryByTestId('product-space-select-screen')).toBeNull()
  })

  // ---- POO-144：空间提交 → scoped AI 配置同步状态机 ----

  it('POO-144：空间提交事件触发 scoped 同步，成功后显式刷新连接列表（不等广播）', async () => {
    authenticated = true
    renderAppTree()
    await waitFor(() => expect(screen.getByTestId('home-quick-access-section')).toBeTruthy())
    const sync = electronApiExplicit.adminSyncConnections as ReturnType<typeof mock>
    const refresh = electronApiExplicit.listLlmConnectionsWithStatus as ReturnType<typeof mock>
    sync.mockClear()
    refresh.mockClear()
    await act(async () => { publishSpaceCommitted(ENTERPRISE_ID) })
    expect(sync).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('POO-144：同步失败不刷新不假成功，重试（同一入口）成功后恢复显式刷新', async () => {
    authenticated = true
    const sync = electronApiExplicit.adminSyncConnections as ReturnType<typeof mock>
    const refresh = electronApiExplicit.listLlmConnectionsWithStatus as ReturnType<typeof mock>
    sync.mockImplementation(async () => ({ success: false, errorCode: 'SYNC_FAILED', status: 500 }))
    renderAppTree()
    await waitFor(() => expect(screen.getByTestId('home-quick-access-section')).toBeTruthy())
    sync.mockClear()
    refresh.mockClear()
    await act(async () => { publishSpaceCommitted(ENTERPRISE_ID) })
    expect(sync).toHaveBeenCalledTimes(1)
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)) })
    // 失败回执不触发连接列表刷新（failed 态等待用户重试）
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByTestId('home-quick-access-section')).toBeTruthy()
    // 用户点击「重试」与提交事件走同一条 runScopedAiConfigSync 路径
    sync.mockImplementation(async () => ({ success: true }))
    await act(async () => { publishSpaceCommitted(ENTERPRISE_ID) })
    expect(sync).toHaveBeenCalledTimes(2)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('POO-144：快速切换后旧空间的晚到 auth 失败回执不得把新会话打回登录页', async () => {
    authenticated = true
    renderAppTree()
    await waitFor(() => expect(screen.getByTestId('home-quick-access-section')).toBeTruthy())
    const sync = electronApiExplicit.adminSyncConnections as ReturnType<typeof mock>
    const refresh = electronApiExplicit.listLlmConnectionsWithStatus as ReturnType<typeof mock>
    sync.mockClear()
    refresh.mockClear()
    let releaseStale: (value: unknown) => void = () => {}
    const staleReceipt = new Promise(resolve => { releaseStale = resolve })
    sync.mockImplementationOnce(() => staleReceipt)
    sync.mockImplementation(async () => ({ success: true }))
    // A 空间同步在飞；B 空间快速提交并完成
    await act(async () => { publishSpaceCommitted(ENTERPRISE_ID) })
    await act(async () => { publishSpaceCommitted(SECOND_ENTERPRISE_ID) })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    // 旧空间 A 的同步以 auth 失败晚到：epoch 已过期，回执必须整包丢弃
    await act(async () => {
      releaseStale({ success: false, loggedIn: false, errorCode: 'TOKEN_EXPIRED' })
      await staleReceipt
    })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
    expect(screen.getByTestId('home-quick-access-section')).toBeTruthy()
    expect(screen.queryByTestId('admin-browser-login-start')).toBeNull()
    // 丢弃的回执不得再触发连接列表刷新
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('POO-144 r1：刷新（list RPC）在飞期间切空间，旧空间的连接刷新被 epoch 守卫整包丢弃', async () => {
    authenticated = true
    renderAppTree()
    await waitFor(() => expect(screen.getByTestId('home-quick-access-section')).toBeTruthy())
    const sync = electronApiExplicit.adminSyncConnections as ReturnType<typeof mock>
    const refresh = electronApiExplicit.listLlmConnectionsWithStatus as ReturnType<typeof mock>
    const settings = electronApiExplicit.getWorkspaceSettings as ReturnType<typeof mock>
    sync.mockClear()
    refresh.mockClear()
    settings.mockClear()
    let releaseListA: (value: unknown) => void = () => {}
    const listAInFlight = new Promise(resolve => { releaseListA = resolve })
    let releaseSyncB: (value: unknown) => void = () => {}
    const syncBInFlight = new Promise(resolve => { releaseSyncB = resolve })
    // A：同步回执成功 → 显式刷新的 list RPC 挂起；B：同步回执挂起
    sync.mockImplementationOnce(async () => ({ success: true }))
    refresh.mockImplementationOnce(() => listAInFlight)
    sync.mockImplementationOnce(() => syncBInFlight)
    refresh.mockImplementation(async () => [{ slug: 'conn-space-b' }])
    await act(async () => { publishSpaceCommitted(ENTERPRISE_ID) })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)) })
    expect(refresh).toHaveBeenCalledTimes(1)
    // A 的 list RPC 仍在飞时提交 B：sync epoch 自增 + 列表标 stale
    await act(async () => { publishSpaceCommitted(SECOND_ENTERPRISE_ID) })
    // A 的列表晚到：guard 复查发现 epoch 已换代，整包丢弃——不落 state，
    // 也不得继续查 workspace 默认（guard 的直接下游 RPC 证据）
    await act(async () => {
      releaseListA([{ slug: 'conn-space-a' }])
      await listAInFlight
    })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)) })
    expect(settings).not.toHaveBeenCalled()
    // B 的回执成功：B 自己的刷新链完整走完（list → settings → idle）
    await act(async () => {
      releaseSyncB({ success: true })
      await syncBInFlight
    })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(settings).toHaveBeenCalledTimes(1))
    expect(screen.getByTestId('home-quick-access-section')).toBeTruthy()
  })

  it('POO-144 r1：同账号切到未配置空间且同步失败时停等（旧列表不得续命），重试成功才恢复刷新', async () => {
    authenticated = true
    // 启动加载先落地一份非空的旧空间列表 —— 切换事务完成前它不得再作为
    // 目标空间的可用依据（fix r1：commit 事件先标 stale 再触发 scoped 同步）
    const refresh = electronApiExplicit.listLlmConnectionsWithStatus as ReturnType<typeof mock>
    const sync = electronApiExplicit.adminSyncConnections as ReturnType<typeof mock>
    refresh.mockImplementation(async () => [{ slug: 'conn-space-a', name: 'A 空间模型', isDefault: true }])
    renderAppTree()
    await waitFor(() => expect(screen.getByTestId('home-quick-access-section')).toBeTruthy())
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
    refresh.mockClear()
    sync.mockClear()
    // 切到未配置空间 B：同步失败 → failed 停等，不刷新、不假成功
    sync.mockImplementation(async () => ({ success: false, errorCode: 'SYNC_FAILED', status: 500 }))
    refresh.mockImplementation(async () => [])
    await act(async () => { publishSpaceCommitted(SECOND_ENTERPRISE_ID) })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)) })
    expect(sync).toHaveBeenCalledTimes(1)
    expect(refresh).not.toHaveBeenCalled()
    // 同一入口重试成功后才恢复显式刷新
    sync.mockImplementation(async () => ({ success: true }))
    await act(async () => { publishSpaceCommitted(SECOND_ENTERPRISE_ID) })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(screen.getByTestId('home-quick-access-section')).toBeTruthy()
  })

  it('POO-144：会话失效（登出/换号）后旧同步的晚到成功回执不得再落地刷新', async () => {
    authenticated = true
    renderAppTree()
    await waitFor(() => expect(screen.getByTestId('home-quick-access-section')).toBeTruthy())
    const sync = electronApiExplicit.adminSyncConnections as ReturnType<typeof mock>
    const refresh = electronApiExplicit.listLlmConnectionsWithStatus as ReturnType<typeof mock>
    sync.mockClear()
    refresh.mockClear()
    let releaseStale: (value: unknown) => void = () => {}
    const staleReceipt = new Promise(resolve => { releaseStale = resolve })
    sync.mockImplementationOnce(() => staleReceipt)
    await act(async () => { publishSpaceCommitted(ENTERPRISE_ID) })
    // 同步在飞时会话失效（auth 失败 → resetAccountScopedClientState）
    await act(async () => { reauthListener?.({ loggedIn: false, errorCode: 'TOKEN_EXPIRED' }) })
    await waitFor(() => expect(screen.getByTestId('admin-browser-login-start')).toBeTruthy())
    await act(async () => {
      releaseStale({ success: true })
      await staleReceipt
    })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
    // 成功回执属于已结束的会话：不得刷新列表、不得改变登录页状态
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByTestId('admin-browser-login-start')).toBeTruthy()
  })

  it('POO-144 r2：异账号的空间提交事件被忽略，不触发 scoped 同步（同通道匹配事件对照可触发）', async () => {
    authenticated = true
    renderAppTree()
    await waitFor(() => expect(screen.getByTestId('home-quick-access-section')).toBeTruthy())
    const sync = electronApiExplicit.adminSyncConnections as ReturnType<typeof mock>
    const refresh = electronApiExplicit.listLlmConnectionsWithStatus as ReturnType<typeof mock>
    sync.mockClear()
    refresh.mockClear()
    // 非当前账号（currentAdminUser.userId = FIXTURE_ACCOUNT_ID）的 commit 事件：
    // handler 的清列表与 scoped 同步在同一同步块里，事件被整包忽略 —— sync 与
    // refresh 计数不变即「不触发、不清列表」的直接行为证据。
    await act(async () => {
      window.dispatchEvent(new CustomEvent('polo:product-space-changed', {
        detail: {
          accountId: 'account-other-than-current',
          productSpaceId: ENTERPRISE_ID,
          contextKey: 'account-other-than-current|ent-unit',
        },
      }))
    })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)) })
    expect(sync).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    // 同一事件通道的对照：匹配当前账号的事件照常触发 —— 排除「事件未送达」假阳性
    await act(async () => { publishSpaceCommitted(ENTERPRISE_ID) })
    expect(sync).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('POO-144 r2：accountId 匹配当前账号或缺失时照常触发 scoped 同步（不误杀）', async () => {
    authenticated = true
    renderAppTree()
    await waitFor(() => expect(screen.getByTestId('home-quick-access-section')).toBeTruthy())
    const sync = electronApiExplicit.adminSyncConnections as ReturnType<typeof mock>
    const refresh = electronApiExplicit.listLlmConnectionsWithStatus as ReturnType<typeof mock>
    sync.mockClear()
    refresh.mockClear()
    // accountId 缺失的 publish 形状：防御规则只拦「非空且不匹配」，空值放行
    await act(async () => {
      window.dispatchEvent(new CustomEvent('polo:product-space-changed', {
        detail: { productSpaceId: ENTERPRISE_ID },
      }))
    })
    expect(sync).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    // accountId 匹配当前账号：正常触发
    sync.mockClear()
    refresh.mockClear()
    await act(async () => { publishSpaceCommitted(ENTERPRISE_ID) })
    expect(sync).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })
})
