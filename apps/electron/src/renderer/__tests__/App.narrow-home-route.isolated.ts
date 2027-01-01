import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import { getDefaultStore } from 'jotai'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { activeTabIdAtom, openAppTabAtom } from '@/atoms/tab-browser'
import { HOME_TAB_ID, POLO_TAB_ID } from '../../shared/tab-browser-types'

// Register only when no window exists yet, and pin a macOS userAgent —
// shared-process pattern from TopBar.registry-poller.test.ts: happy-dom
// defaults to a Windows UA, which would flip isWindows/PATH_SEP in
// @/lib/platform. This file runs in its OWN bun process (scripts/
// run-isolated-tests.sh), so no other test file shares these globals.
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

// ─── Runner-environment polyfills (bun runner lacks these browser globals) ──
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

// Vite-hosted theme singleton (`import.meta.glob` — unavailable under the
// plain bun runner). App only consumes the resolved light theme.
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

// ─── Logged-in ProductSpace bootstrap state (authoritative boundary value) ──
// ONLY the ProductSpace bootstrap STATE hook is replaced so
// `MaybeProductSpaceProvider` receives a complete authoritative context.
// HomePage, TabShell, TabBar, the active-tab atom, `useNarrowViewport`, and
// App's guard decision all stay production-real.
const FIXTURE_ACCOUNT_ID = 'acct-r33-fixture'
const FIXTURE_SPACE_ID = 'organization-a'
const productSpaceState = {
  accountId: FIXTURE_ACCOUNT_ID,
  flowState: 'ready',
  productSpaces: [{
    id: FIXTURE_SPACE_ID,
    kind: 'personal',
    name: '我的空间',
    role: 'member',
    accessMode: 'active',
  }],
  allProductSpaces: [{
    id: FIXTURE_SPACE_ID,
    kind: 'personal',
    name: '我的空间',
    role: 'member',
    accessMode: 'active',
  }],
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
  error: null,
  bootstrap: async () => 'ready' as const,
  refreshProductSpaces: async () => {},
  retryBootstrap: async () => 'ready' as const,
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

// ─── Fail-fast electronAPI fixture ───────────────────────────────────────────
// Every property the real App graph touches at import/bootstrap/render time
// under the narrow-Home route is enumerated with a deterministic result. ANY
// unknown property access throws immediately (no catch-all undefined), so a
// production regression surfaces as a loud fixture failure.
const FIXTURE_USER = {
  id: FIXTURE_ACCOUNT_ID,
  username: 'r33-fixture',
  displayName: 'R33 Fixture',
}

const UNSUBSCRIBE = () => {}

const electronApiExplicit: Record<string, unknown> = {
  // POO-537 archive slice: the home mount probes the archived-list
  // channel (C-02) — a frozen r1 body keeps every archive entry
  // hidden; these journeys never archive, so the writes stay
  // fail-fast like the rest of the fixture.
  pmListArchivedProjects: async () => ({ contractVersion: 'poo205-contract-r1', projects: [] }),
  pmArchiveProject: async () => { throw new Error('electronAPI fixture: pmArchiveProject is not reachable in the narrow-Home route fixture') },
  pmRestoreProject: async () => { throw new Error('electronAPI fixture: pmRestoreProject is not reachable in the narrow-Home route fixture') },
  // Startup / lifecycle
  isDebugMode: async () => false,
  getWindowWorkspace: async () => 'ws-r33-fixture',
  // Route read (routeThroughProductSpace) before the space bootstrap; the
  // preload fallback shape is `async () => null` — no launch context in the
  // R33 route probe.
  getWindowLaunchContext: async () => null,
  getSetupNeeds: async () => ({
    isFullyConfigured: true,
    needsAdminLogin: false,
    needsProvider: false,
    hasProvider: true,
    missingRequirements: [],
  }),
  // POO-516: the home 交底卡/建议卡 read their stores on mount. Deterministic
  // empty stores keep both cards hidden.
  getUserNoteEntries: async () => [],
  getFirstRunSuggestions: async () => [],
  adminGetStatus: async () => ({
    adminUrl: 'https://fixture.r33.example',
    loggedIn: true,
    userId: FIXTURE_USER.id,
    username: FIXTURE_USER.username,
    displayName: FIXTURE_USER.displayName,
  }),
  adminValidate: async () => ({ loggedIn: true, user: FIXTURE_USER }),
  // POO-415: the landing warm-up probe — deterministic no-op for the fail-fast
  // fixture (the mounted home/landing surface reads it on mount).
  adminPrefetchComputeSelection: async () => ({ prefetched: false, reason: 'no-scope' }),
  adminSyncConnections: async () => ({ success: true }),
  // Creator publish bridge target read (mounted Home surface); the probe never
  // publishes, so the deterministic empty list is the fail-closed answer.
  organizationList: async () => ({ success: true as const, organizations: [] }),
  // Runtime info used at import time by workbench modules.
  getRuntimeEnvironment: () => 'electron',
  getSources: async () => [],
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
  // Theme
  getTheme: async () => 'light',
  // Workspaces
  getWorkspaces: async () => [],
  // Home surface: real useAppCatalog mounts; the fail-closed catalog response
  // keeps the launcher section (error tile beside the app grid) without
  // fixture coupling — the narrow-Home route/layout is the target.
  productSpaceGetCatalog: async () => ({
    success: false as const,
    errorCode: 'request_failed',
    message: 'catalog intentionally unavailable in the R33 route probe',
  }),
  // POO-205 我的应用 (useMyApps): the list degrades to an honest empty face.
  myAppsList: async () => ({
    contractVersion: 1 as const,
    productSpaceId: 'ps-r33-probe',
    apps: [],
  }),
  getHomeQuickAccess: async () => [],
  setHomeQuickAccess: async (_contextKey: unknown, apps: unknown[]) => apps,
  // Sessions / LLM / drafts / notifications — loaded when app becomes ready.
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
  // POO-313: scenarios that reach Home mount FreeFormInput, whose
  // input-settings effect reads these on mount — deterministic values keep
  // the strict fixture from throwing inside the composer render (same
  // registrations as the auth-success-journey fixture).
  getAutoCapitalisation: async () => false,
  getSendMessageKey: async () => 'enter',
  getSpellCheck: async () => false,
  getHomeDir: async () => '/',
  setDraft: async () => {},
  getAppTheme: async () => null,
  // Update check: no update available.
  getUpdateInfo: async () => ({ available: false, latestVersion: null }),
  getDismissedUpdateVersion: async () => null,
  // Onboarding surface: darwin needs no git-bash onboarding step.
  checkGitBash: async () => ({ platform: 'darwin', found: true, installed: true }),
  // GUI notification channel probe (useNotifications, render-time).
  isChannelAvailable: () => true,
  // POO-225: the login step's credential-store check touches these three
  // properties (health check, inspect probe, and the reset action the recovery
  // entry would invoke); a healthy store never shows the entry.
  getCredentialHealth: async () => ({ healthy: true, issues: [] }),
  backupAndResetCredentialStore: async () => ({ success: true, backups: [] }),
  inspectCredentialStore: async () => ({ status: 'ready' }),
  // Window focus probe (notification suppression, render-time).
  getWindowFocusState: async () => ({ focused: true }),
  // Dock/taskbar badge refresh (render-time registration path).
  refreshBadge: () => {},
  // Workbench-ready telemetry (useWorkbenchReady chains .catch — must return
  // a promise, not void).
  reportWorkbenchReady: async () => {},
  // Session/file operations that must never run in this probe — invoked only
  // by explicit user actions that cannot happen here; fail fast if reached.
  createSession: async () => { throw new Error('electronAPI fixture: createSession is not reachable under the narrow-Home route') },
  createEditPopoverSession: async () => { throw new Error('electronAPI fixture: createEditPopoverSession is not reachable') },
  sendMessage: async () => { throw new Error('electronAPI fixture: sendMessage is not reachable') },
  deleteSession: async () => {},
  showDeleteSessionConfirmation: async () => ({ confirmed: false }),
  storeAttachment: async () => ({ id: 'r33-fixture-attachment' }),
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
  adminLogout: async () => {},
  debugLog: () => {},
  unwatchSessionFiles: async () => {},

  // POO-100 (C9) fixture declaration: the home branch now mounts the C2
  // member-circle resource provider, whose trusted bridge access is
  // `window.electronAPI.memberCircles`. This fixture does not exercise
  // circle reads; the deterministic empty-receipt bridge keeps the
  // fail-closed fixture complete without changing what it verifies.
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
  // POO-172 moved the App-level chat-link callback onto electronAPI.browserPane
  // (App.tsx useOpenBrowserLink); POO-161 canvas epoch releases retained canvas
  // state per space-context key. These guard scenarios never open a browser or
  // canvas pane — the stubs only exist so the fail-fast proxy lets App render.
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
  // These guard scenarios never open the browser area: list stays empty and
  // the actions AppShell fires on mount are no-ops. Deliberately NO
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
  canvasPane: { release: async () => {} },
  browserPaneDestroyAll: async () => {},
  getTabBrowserApps: async () => [],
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

// Known event subscriptions: each returns its unsubscribe function.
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
      throw new Error(`electronAPI.localApps.${String(prop)} is not fixed by the R33 isolated fixture`)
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

// Controllable narrow-viewport matchMedia: the production transition out of
// the guarded route is the window resize (the frozen guard's own escape).
type MediaQueryListener = (event: { matches: boolean }) => void
const narrowQueryListeners = new Set<MediaQueryListener>()
let narrowViewportActive = true

function installMatchMedia(): void {
  window.matchMedia = ((query: string) => {
    const mql = {
      // Dynamic getter: `useNarrowViewport` re-reads `matches` when the
      // resize listener fires, so the value must track the CURRENT viewport.
      get matches() {
        return narrowViewportActive && query.includes('max-width: 640')
      },
      media: query,
      onchange: null,
      addEventListener: (_: string, listener: MediaQueryListener) => { narrowQueryListeners.add(listener) },
      removeEventListener: (_: string, listener: MediaQueryListener) => { narrowQueryListeners.delete(listener) },
      addListener: (listener: MediaQueryListener) => { narrowQueryListeners.add(listener) },
      removeListener: (listener: MediaQueryListener) => { narrowQueryListeners.delete(listener) },
      dispatchEvent: () => false,
    }
    return mql
  }) as unknown as typeof window.matchMedia
}

/** Production transition: the OS-level window resize across the 640px line. */
function resizeViewport(width: number): void {
  narrowViewportActive = width <= 640
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width })
  for (const listener of narrowQueryListeners) {
    listener({ matches: narrowViewportActive })
  }
}

Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: failFastElectronApi(),
})
Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 })
Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 })
installMatchMedia()

beforeEach(() => {
  // Start EVERY scenario from the stale non-Home tab route: the fixture must
  // prove production initialization reaches narrow Home from here WITHOUT a
  // test-side reset back to Home.
  getDefaultStore().set(activeTabIdAtom, POLO_TAB_ID)
  narrowViewportActive = true
  installMatchMedia()
  return i18n.changeLanguage('en')
})

afterEach(() => {
  cleanup()
  getDefaultStore().set(activeTabIdAtom, HOME_TAB_ID)
})

const {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} = await import('@testing-library/react')

// App.tsx uses a DEFAULT export.
const { default: App } = await import('../App')

function renderApp(): void {
  render(createElement(I18nextProvider, { i18n }, createElement(App)))
}

function assertGuardMounted(): void {
  expect(screen.getByTestId('window-width-guard')).toBeTruthy()
  // The guard REPLACES every work surface at 390x844 (the frozen POO-41
  // authoritative mobile result): the Home launcher, the workbench, and any
  // webview layer are unmounted — absent, not merely CSS-hidden.
  expect(screen.queryByTestId('home-quick-access-section')).toBeNull()
  expect(screen.queryByTestId('home-quick-entry-polo')).toBeNull()
  expect(screen.queryByTestId('home-app-hub')).toBeNull()
  expect(screen.queryByTestId('polo-app-root')).toBeNull()
  expect(document.querySelector('webview')).toBeNull()
  // Since POO-159 the file preview renders as the ImagePreviewOverlay inside
  // the right sidebar pane (header title = full path) — assert the REAL
  // surface is absent, not a retired testid.
  expect(screen.queryByTitle('/a/secret.png')).toBeNull()
  expect(document.body.innerHTML.includes('file-preview')).toBe(false)
}

async function assertHomeRestored(): Promise<void> {
  expect(screen.getByTestId('home-quick-access-section')).toBeTruthy()
  // POO-205 Catalog v2: the fixed Polo card is retired from Home. POO-430
  // U5: the app region's restored-surface marker is the SHARED load-failed
  // face — this fixture's fail-closed catalog keeps the directory
  // unverified, and over an unverified directory the strip stays out, so
  // the honest face itself proves the region is back (the pre-U5 title
  // marker only ever rode a verified directory). Await it: the failure
  // resolves asynchronously and the loading tile may paint first.
  await waitFor(() => {
    if (!screen.getByTestId('home-directory-load-failed')) throw new Error('app region face missing')
  })
  expect(screen.queryByTestId('window-width-guard')).toBeNull()
}

describe('App × frozen narrow-window guard at 390x844 (Review R38 restores the POO-41 contract)', () => {
  it('renders the frozen WindowWidthGuard for EVERY route at 390x844 while the stale non-Home tab route hydrates behind it', async () => {
    // The ambient atom STARTS at POLO_TAB_ID (stale). Production hydration
    // (TabShellProvider re-activates Home) still runs — behind the guard —
    // but NO work surface may mount at the frozen mobile width.
    renderApp()
    await waitFor(
      () => {
        if (!screen.getByTestId('window-width-guard')) throw new Error('frozen guard missing at 390x844')
      },
      { timeout: 20_000 },
    )
    assertGuardMounted()
  }, 60_000)

  it('restores the production Home surface when the window widens past 640px, and re-narrowing fails closed to the guard again', async () => {
    renderApp()
    await waitFor(
      () => {
        if (!screen.getByTestId('window-width-guard')) throw new Error('frozen guard missing at 390x844')
      },
      { timeout: 20_000 },
    )
    assertGuardMounted()

    // The frozen guard's own escape is the OS-level window resize across the
    // 640px line: at 641px+ the production Home surface comes back through
    // the real matchMedia resize path (hydration already re-activated Home).
    await act(async () => {
      resizeViewport(1000)
    })
    await waitFor(
      () => {
        if (!screen.getByTestId('home-quick-access-section')) throw new Error('Home surface missing after widening')
      },
      { timeout: 10_000 },
    )
    await assertHomeRestored()

    // H3/POO-91 collapsed the old All-Apps entry into the home directory
    // (the home IS the complete directory now), so the route matrix walks
    // the guard round-trip on the HOME route itself before the Polo route.
    await act(async () => {
      resizeViewport(390)
    })
    await waitFor(
      () => {
        if (!screen.getByTestId('window-width-guard')) throw new Error('guard missing after re-narrowing')
      },
      { timeout: 10_000 },
    )
    assertGuardMounted()

    // Back to 641px+: the production Home surface returns. The launcher VIEW
    // state itself resets on the guarded remount (the Home component
    // unmounted under the guard), which is the production remount behavior.
    await act(async () => {
      resizeViewport(1000)
    })
    await waitFor(
      () => {
        if (!screen.getByTestId('home-quick-access-section')) throw new Error('Home surface missing after re-widening')
      },
      { timeout: 10_000 },
    )
    expect(screen.queryByTestId('window-width-guard')).toBeNull()

    // ROUTE: Polo workbench — entered through the production tab write path
    // (TabShellContext.openApp → openAppTabAtom, the same production write
    // the R33 review accepted).
    await act(async () => {
      getDefaultStore().set(activeTabIdAtom, POLO_TAB_ID)
    })
    await waitFor(
      () => {
        if (!screen.getByTestId('polo-app-root')) throw new Error('workbench missing for Polo route')
      },
      { timeout: 10_000 },
    )
    await act(async () => {
      resizeViewport(390)
    })
    await waitFor(
      () => {
        if (!screen.getByTestId('window-width-guard')) throw new Error('guard missing over Polo route after re-narrowing')
      },
      { timeout: 10_000 },
    )
    assertGuardMounted()

    // Back to 641px+: the Polo workbench hydrates again.
    await act(async () => {
      resizeViewport(1000)
    })
    await waitFor(
      () => {
        if (!screen.getByTestId('polo-app-root')) throw new Error('workbench missing after re-widening')
      },
      { timeout: 10_000 },
    )

    // ROUTE: webapp — entered through the production openApp write path.
    await act(async () => {
      getDefaultStore().set(openAppTabAtom, {
        id: 'webapp-route-fixture',
        name: 'Route WebApp',
        url: 'https://webapp-route.example.com',
        type: 'webapp' as const,
        createdAt: 1,
        order: 99,
      })
    })
    await waitFor(
      () => {
        if (document.documentElement.dataset.activeTab !== 'webapp') throw new Error('webapp route not active')
      },
      { timeout: 10_000 },
    )
    await act(async () => {
      resizeViewport(390)
    })
    await waitFor(
      () => {
        if (!screen.getByTestId('window-width-guard')) throw new Error('guard missing over webapp route after re-narrowing')
      },
      { timeout: 10_000 },
    )
    assertGuardMounted()
  }, 60_000)
})
