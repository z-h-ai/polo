/** POO-392 fix2 (D1): the ⌘, (app.settings) shortcut is bidirectionally
 * self-consistent, asserted against the REAL AppShell mounted inside the real
 * App tree (replaces the old source-string pin in
 * app-shell/__tests__/AppShell.settings-shortcut.test.ts — the branch priority
 * is now exercised, not spell-checked):
 *
 * - Polo tab active + a settings route inside it (the assistant-scope
 *   hand-off produces those routes, not just stale pre-POO-392 entries):
 *   ⌘, does BOTH steps — handback (navigate allSessions, so no settings
 *   route lingers inside the Polo surface) AND the toggle entry (opens the
 *   settings tab).
 * - Settings tab active: ⌘, hands the previous tab back (复查 A3) and never
 *   fires the handback navigate.
 *
 * Harness model: App.narrow-home-route.isolated.ts — real App, only the
 * ProductSpace bootstrap STATE hook and the heavyweight environment are
 * fixtures; this file runs in its OWN bun process (--isolate). */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import { getDefaultStore } from 'jotai'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { activeTabIdAtom, openTabsAtom } from '@/atoms/tab-browser'
import { HOME_TAB_ID, POLO_TAB_ID, SETTINGS_TAB_ID } from '../../shared/tab-browser-types'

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
const FIXTURE_ACCOUNT_ID = 'acct-settings-shortcut-fixture'
const FIXTURE_SPACE_ID = 'personal-settings-shortcut'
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
  resetAccountState: () => {},
  clearAccount: () => {},
  rollbackToOrigin: async () => false,
  enterContractBlocked: () => {},
}
mock.module('@/hooks/useProductSpaceContext', () => ({
  useProductSpaceContextState: () => productSpaceState,
}))

// ─── Fail-fast electronAPI fixture (same shape as the R33 route probe) ──────
const FIXTURE_USER = {
  id: FIXTURE_ACCOUNT_ID,
  username: 'settings-shortcut-fixture',
  displayName: 'Settings Fixture',
}

const UNSUBSCRIBE = () => {}

const electronApiExplicit: Record<string, unknown> = {
  // POO-537 archive slice: the home mount probes the archived-list
  // channel (C-02) — a frozen r1 body keeps every archive entry
  // hidden; these journeys never archive, so the writes stay
  // fail-fast like the rest of the fixture.
  pmListArchivedProjects: async () => ({ contractVersion: 'poo205-contract-r1', projects: [] }),
  pmArchiveProject: async () => { throw new Error('electronAPI fixture: pmArchiveProject is not reachable in the settings-shortcut probe fixture') },
  pmRestoreProject: async () => { throw new Error('electronAPI fixture: pmRestoreProject is not reachable in the settings-shortcut probe fixture') },
  isDebugMode: async () => false,
  getWindowWorkspace: async () => 'ws-settings-shortcut-fixture',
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
    adminUrl: 'https://fixture.settings-shortcut.example',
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
  organizationList: async () => ({ success: true as const, organizations: [] }),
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
  getTheme: async () => 'light',
  getWorkspaces: async () => [],
  productSpaceGetCatalog: async () => ({
    success: false as const,
    errorCode: 'request_failed',
    message: 'catalog intentionally unavailable in the settings-shortcut probe',
  }),
  myAppsList: async () => ({
    contractVersion: 1 as const,
    productSpaceId: 'ps-settings-shortcut-probe',
    apps: [],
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
  getAutoCapitalisation: async () => false,
  getSendMessageKey: async () => 'enter',
  getSpellCheck: async () => false,
  getHomeDir: async () => '/',
  setDraft: async () => {},
  getAppTheme: async () => null,
  // The parked assistant-scope settings route ('settings/preferences') mounts
  // PreferencesPage, which reads/writes the preferences file on mount.
  readPreferences: async () => ({ content: '{}', exists: false, path: '/fixture/preferences.json' }),
  writePreferences: async () => ({ success: true }),
  // AppSettingsPage mounts the 问题反馈 availability probe (typeof-check); a
  // declared pair keeps the probe honest without opening the report dialog.
  supportPreviewReport: async () => ({ available: false as const }),
  supportSubmitReport: async () => { throw new Error('electronAPI fixture: supportSubmitReport is not reachable in the settings-shortcut probe') },
  supportDiagnosticsInfo: async () => null,
  getErrorReportingEnabled: async () => false,
  setErrorReportingEnabled: async () => {},
  // The settings TAB body (test 2) mounts the real AppSettingsPage, which
  // reads the keep-awake/network-proxy rows on mount.
  getKeepAwakeWhileRunning: async () => false,
  setKeepAwakeWhileRunning: async () => {},
  getNetworkProxySettings: async () => ({ mode: 'system' as const }),
  setNetworkProxySettings: async () => {},
  getUpdateInfo: async () => ({ available: false, latestVersion: null }),
  getDismissedUpdateVersion: async () => null,
  checkGitBash: async () => ({ platform: 'darwin', found: true, installed: true }),
  isChannelAvailable: () => true,
  getCredentialHealth: async () => ({ healthy: true, issues: [] }),
  backupAndResetCredentialStore: async () => ({ success: true, backups: [] }),
  inspectCredentialStore: async () => ({ status: 'ready' }),
  getWindowFocusState: async () => ({ focused: true }),
  refreshBadge: () => {},
  reportWorkbenchReady: async () => {},
  createSession: async () => { throw new Error('electronAPI fixture: createSession is not reachable under the settings-shortcut probe') },
  createEditPopoverSession: async () => { throw new Error('electronAPI fixture: createEditPopoverSession is not reachable') },
  sendMessage: async () => { throw new Error('electronAPI fixture: sendMessage is not reachable') },
  deleteSession: async () => {},
  showDeleteSessionConfirmation: async () => ({ confirmed: false }),
  storeAttachment: async () => ({ id: 'settings-shortcut-fixture-attachment' }),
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
      throw new Error(`electronAPI.localApps.${String(prop)} is not fixed by the settings-shortcut isolated fixture`)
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

Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: failFastElectronApi(),
})
Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 })
Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 })

// Desktop viewport: every media query reports non-matching (the R33 harness
// installs a controllable matchMedia because it needs the NARROW branch; this
// file needs the plain desktop branch, and the plain bun runner lacks a
// functional matchMedia entirely).
window.matchMedia = ((query: string) => ({
  matches: false,
  media: query,
  onchange: null,
  addEventListener: () => {},
  removeEventListener: () => {},
  addListener: () => {},
  removeListener: () => {},
  dispatchEvent: () => false,
})) as unknown as typeof window.matchMedia

beforeEach(() => {
  getDefaultStore().set(activeTabIdAtom, HOME_TAB_ID)
  return i18n.changeLanguage('en')
})

afterEach(() => {
  cleanup()
  getDefaultStore().set(activeTabIdAtom, HOME_TAB_ID)
  getDefaultStore().set(openTabsAtom, [])
})

const {
  act,
  cleanup,
  render,
  screen,
  waitFor,
} = await import('@testing-library/react')

const { default: App } = await import('../App')
const { NAVIGATE_EVENT, GLOBAL_SETTINGS_EVENT, navigate } = await import('@/lib/navigate')

function renderApp(): void {
  render(createElement(I18nextProvider, { i18n }, createElement(App)))
}

/** Enters the Polo workbench through the production tab write path and then
 * parks a settings route inside it (the same navigate() the assistant-scope
 * hand-off fires). */
async function enterPoloWithSettingsRoute(): Promise<void> {
  renderApp()
  // Hydration gate FIRST: TabShellProvider's async hydrate() re-activates
  // Home when it settles, so a POLO write issued before it lands gets
  // overwritten (the atom-write race — mountShell in the tab harnesses waits
  // for the topbar for the same reason).
  await screen.findByTestId('app-topbar', {}, { timeout: 20_000 })
  await act(async () => {
    getDefaultStore().set(activeTabIdAtom, POLO_TAB_ID)
  })
  await waitFor(
    () => {
      if (!screen.getByTestId('polo-app-root')) throw new Error('workbench missing for Polo route')
    },
    { timeout: 20_000 },
  )
  await act(async () => {
    navigate('settings/preferences')
  })
  // The NAVIGATE_EVENT is dispatched synchronously and the registry's
  // app.settings handler is re-registered on every AppShell render — once
  // act() settles, the registered handler closes over the parked settings
  // route. (PreferencesPage mounts its form in the background; its file read
  // is a declared fixture stub.)
}

function fireCommaShortcut(): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key: ',',
    code: 'Comma',
    metaKey: true,
    ctrlKey: false,
    shiftKey: false,
    bubbles: true,
    cancelable: true,
  })
  window.dispatchEvent(event)
  return event
}

describe('⌘, (app.settings) bidirectional self-consistency (POO-392 fix2 D1, real AppShell mount)', () => {
  it('Polo active + settings route inside it: ⌘, hands the route back AND opens the settings tab — no settings route lingers', async () => {
    await enterPoloWithSettingsRoute()

    const navigateRoutes: unknown[] = []
    const settingsEvents: Array<{ subpage?: unknown; intent?: string }> = []
    const onNavigate = (event: Event) => {
      navigateRoutes.push((event as CustomEvent<{ route?: unknown }>).detail?.route)
    }
    const onSettings = (event: Event) => {
      settingsEvents.push((event as CustomEvent<{ subpage?: unknown; intent?: string }>).detail ?? {})
    }
    window.addEventListener(NAVIGATE_EVENT, onNavigate)
    window.addEventListener(GLOBAL_SETTINGS_EVENT, onSettings)

    try {
      await act(async () => {
        fireCommaShortcut()
      })

      // Step 1 — handback: the Polo surface's route system is sent back to
      // allSessions, so the settings route does not survive inside it.
      expect(navigateRoutes).toContain('allSessions')
      // Step 2 — the toggle entry ran with its toggle intent…
      expect(settingsEvents).toEqual([{ subpage: null, intent: 'toggle' }])
      // …and the user LANDED on the settings tab (TabShell consumed the
      // toggle event with no settings tab yet → opens it).
      expect(getDefaultStore().get(activeTabIdAtom)).toBe(SETTINGS_TAB_ID)
      expect(getDefaultStore().get(openTabsAtom).some(tab => tab.id === SETTINGS_TAB_ID)).toBe(true)
    } finally {
      window.removeEventListener(NAVIGATE_EVENT, onNavigate)
      window.removeEventListener(GLOBAL_SETTINGS_EVENT, onSettings)
    }
  }, 60_000)

  it('settings tab active: ⌘, hands the previous tab back and never fires the Polo-route handback (复查 A3)', async () => {
    await enterPoloWithSettingsRoute()

    // Open the settings tab (the production open intent) — the toggle memory
    // now holds the Polo tab.
    await act(async () => {
      window.dispatchEvent(new CustomEvent(GLOBAL_SETTINGS_EVENT, { detail: { subpage: null, intent: 'open' } }))
    })
    await waitFor(() => expect(getDefaultStore().get(activeTabIdAtom)).toBe(SETTINGS_TAB_ID))

    const navigateRoutes: unknown[] = []
    const settingsEvents: Array<{ subpage?: unknown; intent?: string }> = []
    const onNavigate = (event: Event) => {
      navigateRoutes.push((event as CustomEvent<{ route?: unknown }>).detail?.route)
    }
    const onSettings = (event: Event) => {
      settingsEvents.push((event as CustomEvent<{ subpage?: unknown; intent?: string }>).detail ?? {})
    }
    window.addEventListener(NAVIGATE_EVENT, onNavigate)
    window.addEventListener(GLOBAL_SETTINGS_EVENT, onSettings)

    try {
      await act(async () => {
        fireCommaShortcut()
      })

      // The toggle branch wins BEFORE the handback: no navigate() at all…
      expect(navigateRoutes).toEqual([])
      // …exactly one toggle event, and focus LEFT the settings tab.
      expect(settingsEvents).toEqual([{ subpage: null, intent: 'toggle' }])
      expect(getDefaultStore().get(activeTabIdAtom)).not.toBe(SETTINGS_TAB_ID)
      // The settings tab itself stays open in the strip.
      expect(getDefaultStore().get(openTabsAtom).some(tab => tab.id === SETTINGS_TAB_ID)).toBe(true)
      // With this fixture's personal committed space the assistant tab is
      // retired (POO-205 C4 guard), so the remembered non-settings tab — and
      // the handback target — is Home. A POLO-active harness cannot exist
      // under a committed space; test 1 exercises the route-linger shape
      // through the mounted (hidden) Polo surface instead.
      expect(getDefaultStore().get(activeTabIdAtom)).toBe(HOME_TAB_ID)
    } finally {
      window.removeEventListener(NAVIGATE_EVENT, onNavigate)
      window.removeEventListener(GLOBAL_SETTINGS_EVENT, onSettings)
    }
  }, 60_000)
})
