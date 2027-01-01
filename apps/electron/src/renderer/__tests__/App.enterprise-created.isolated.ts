/** Real-App creation chain (POO-326 review 阻塞1): the create-enterprise tab
 * reports the URL's second segment — an `Enterprise.id`, a value DISJOINT from
 * the ProductSpace.id. The E2E harness feeds the toast's name through a
 * control endpoint (bypassing production), so THIS suite drives the real
 * App.tsx chain: onEnterpriseCreated → forced space-list read → name resolved
 * by `space.kind === 'enterprise' && space.enterpriseId === enterpriseId` →
 * toast →「切换过去」→ requestSwitch receives the matched space's OWN
 * `space.id`. Electron receipts and the ProductSpace hook boundary are unit
 * fixtures; the callbacks under test are App's own wiring. */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, StrictMode, useEffect, useReducer } from 'react'
import { I18nextProvider } from 'react-i18next'
import { getDefaultStore } from 'jotai'
import { Toaster } from 'sonner'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { activeTabIdAtom } from '@/atoms/tab-browser'
import { HOME_TAB_ID } from '../../shared/tab-browser-types'
import { resetProductSpaceStorageMemoryForTests } from '@/lib/product-space-storage'
import type { AppShellContextType } from '@/context/AppShellContext'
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

const FIXTURE_ACCOUNT_ID = 'created-unit-account'
const PERSONAL_ID = 'personal-unit-space'
const OWNER_SPACE_ID = 'owned-unit-space'
const OWNER_ENTERPRISE_ID = 'ent-owned'
const NEW_SPACE_ID = 'created-unit-space'
const NEW_ENTERPRISE_ID = 'ent-brand-new'

const personalSpace = {
  id: PERSONAL_ID, kind: 'personal', name: '我的空间', accessMode: 'active',
} as unknown as ProductSpaceSummary
const ownerSpace = {
  id: OWNER_SPACE_ID, kind: 'enterprise', enterpriseId: OWNER_ENTERPRISE_ID, name: '星辰传媒',
  role: 'owner', accessMode: 'active',
  payer: { kind: 'enterprise', enterpriseId: OWNER_ENTERPRISE_ID },
} as unknown as ProductSpaceSummary
/** The space the forced read lands WITH — ProductSpace.id and Enterprise.id
 * are different values on purpose (the review's whole point). */
const createdSpace = {
  id: NEW_SPACE_ID, kind: 'enterprise', enterpriseId: NEW_ENTERPRISE_ID, name: '新星辰传媒',
  role: 'owner', accessMode: 'active',
  payer: { kind: 'enterprise', enterpriseId: NEW_ENTERPRISE_ID },
} as unknown as ProductSpaceSummary

/** Mutable fixture the mocked hook snapshots per render. */
const productSpaceState = {
  accountId: FIXTURE_ACCOUNT_ID,
  flowState: 'ready',
  productSpaces: [personalSpace, ownerSpace] as ProductSpaceSummary[],
  allProductSpaces: [personalSpace, ownerSpace] as ProductSpaceSummary[],
  personalProductSpaceId: PERSONAL_ID,
  activeProductSpace: ownerSpace,
  activeProductSpaceId: OWNER_SPACE_ID as string | null,
  productSpaceContextKey: `${FIXTURE_ACCOUNT_ID}|${OWNER_SPACE_ID}`,
  contextVersion: 1,
  pendingSwitch: null as unknown,
  unavailableSpaceIds: new Set<string>(),
  spaceSelectionSource: 'fresh' as 'fresh' | 'memory-invalid' | 'stored',
  error: null,
  bootstrap: mock(async (): Promise<'ready' | 'error' | 'contract-blocked' | null> => 'ready'),
  refreshProductSpaces: async () => {},
  refreshProductSpacesIfStale: mock(async (_options?: { force?: boolean }): Promise<ProductSpaceSummary[] | null> => null),
  retryBootstrap: mock(async (): Promise<'ready' | 'error' | 'contract-blocked' | null> => 'ready'),
  requestSwitch: mock(async (_targetId: string) => {}),
  confirmStopAndSwitch: mock(async () => {}),
  retryFailedStops: async () => {},
  retryTargetLoad: async () => {},
  cancelSwitch: async () => {},
  stopSwitchExecution: async () => {},
  dismissTargetAccessLost: () => {},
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

function fixtureStateMutated() {
  window.dispatchEvent(new Event(FIXTURE_STATE_EVENT))
}

// ── AppShell capture: the REAL context object with a capturing provider, so
// the test can invoke the REAL App-built callbacks (onEnterpriseCreated) —
// the chain under test is App's own wiring, not a harness imitation. ──
const realAppShell = await import('@/context/AppShellContext')
let capturedShellValue: AppShellContextType | null = null
mock.module('@/context/AppShellContext', () => {
  const RealContext = realAppShell.AppShellContext
  return {
    AppShellContext: RealContext,
    AppShellProvider: ({ value, children }: { value: AppShellContextType; children?: unknown }) => {
      capturedShellValue = value
      return createElement(RealContext.Provider, { value }, children as never)
    },
    useOptionalAppShellContext: realAppShell.useOptionalAppShellContext,
    useAppShellContext: realAppShell.useAppShellContext,
    useSession: realAppShell.useSession,
    useActiveWorkspace: realAppShell.useActiveWorkspace,
  }
})

const UNSUBSCRIBE = () => {}
let authenticated = true

const FIXTURE_USER = {
  id: FIXTURE_ACCOUNT_ID,
  username: 'created-unit',
  displayName: '林奕',
}

const electronApiExplicit: Record<string, unknown> = {
  // POO-537 archive slice: the home mount probes the archived-list
  // channel (C-02) — a frozen r1 body keeps every archive entry
  // hidden; these journeys never archive, so the writes stay
  // fail-fast like the rest of the fixture.
  pmListArchivedProjects: async () => ({ contractVersion: 'poo205-contract-r1', projects: [] }),
  pmArchiveProject: async () => { throw new Error('pmArchiveProject is not reachable in the enterprise-created journey fixture') },
  pmRestoreProject: async () => { throw new Error('pmRestoreProject is not reachable in the enterprise-created journey fixture') },
  isDebugMode: async () => false,
  getWindowWorkspace: async () => 'ws-created-unit',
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
  adminListEntries: mock(async () => ({
    success: true as const,
    enterprise: { visible: true, entry: `/enterprise/${OWNER_ENTERPRISE_ID}/members`, canCreate: false },
    creator: { visible: false, entry: '/creator-workbench/login' },
  })),
  // POO-487 identity surface: App reads the profile projection on every
  // signed-in mount (best-effort). The deterministic failure keeps this
  // suite's receipt-fallback render path and the fail-fast proxy quiet.
  adminGetMyProfile: async () => ({ success: false as const, errorCode: 'UNAUTHORIZED', message: 'identity fixture: profile read not reachable' }),
  adminLogout: async () => { authenticated = false; return { success: true } },
  logout: async () => ({ success: true }),
  productSpaceRevokeActiveContext: async () => ({ success: true }),
  // The relogin screen's support-availability probe only typeof-checks these
  // (components/support/availability.ts) — they are never CALLED in this
  // journey, so the bodies stay fail-fast like the rest of the fixture.
  supportPreviewReport: async () => { throw new Error('supportPreviewReport is not reachable in the enterprise-created journey fixture') },
  supportSubmitReport: async () => { throw new Error('supportSubmitReport is not reachable in the enterprise-created journey fixture') },
  supportDiagnosticsInfo: async () => { throw new Error('supportDiagnosticsInfo is not reachable in the enterprise-created journey fixture') },
  getErrorReportingEnabled: async () => false,
  setErrorReportingEnabled: async () => {},
  circleReturn: {
    getPending: async () => ({ status: 'none' }) as const,
    ack: async () => ({ status: 'not_found' }) as const,
    cancel: async () => ({ status: 'cancelled' }) as const,
  },
  onCircleReturnCandidate: () => UNSUBSCRIBE,
  getCredentialHealth: async () => ({ healthy: true, issues: [] }),
  backupAndResetCredentialStore: async () => ({ success: true, backups: [] }),
  inspectCredentialStore: async () => ({ status: 'ready' }),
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
  getWorkspaces: async () => [{ id: 'ws-created-unit', name: 'Unit workspace', rootPath: '/unit-read-only' }],
  productSpaceGetCatalog: async () => ({
    success: false as const,
    errorCode: 'request_failed',
    message: 'catalog intentionally unavailable in the enterprise-created journey fixture',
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
  reportWorkbenchReady: async () => {},
  createSession: async () => { throw new Error('electronAPI fixture: createSession is not reachable in this enterprise-created journey fixture') },
  createEditPopoverSession: async () => { throw new Error('electronAPI fixture: createEditPopoverSession is not reachable') },
  sendMessage: async () => { throw new Error('electronAPI fixture: sendMessage is not reachable') },
  deleteSession: async () => {},
  showDeleteSessionConfirmation: async () => ({ confirmed: false }),
  storeAttachment: async () => ({ id: 'created-unit-attachment' }),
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
      throw new Error(`electronAPI.localApps.${String(prop)} is not fixed by the enterprise-created journey fixture`)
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
const { act, cleanup, render, screen, waitFor } = await import('@testing-library/react')
const { default: App } = await import('../App')

function renderAppTree() {
  const tree = createElement(
    StrictMode,
    null,
    createElement(I18nextProvider, { i18n },
      createElement(App),
      // The production toast corner mounts at the renderer ENTRY (main.tsx),
      // outside App — the harness reproduces it so the sonner DOM assertions
      // observe what a real session observes.
      createElement(Toaster, { position: 'top-right' })),
  )
  render(tree)
}

beforeEach(async () => {
  authenticated = true
  resetProductSpaceStorageMemoryForTests()
  productSpaceState.productSpaces = [personalSpace, ownerSpace]
  productSpaceState.allProductSpaces = [personalSpace, ownerSpace]
  productSpaceState.activeProductSpaceId = OWNER_SPACE_ID
  productSpaceState.activeProductSpace = ownerSpace
  productSpaceState.pendingSwitch = null
  productSpaceState.spaceSelectionSource = 'fresh'
  productSpaceState.bootstrap.mockReset()
  productSpaceState.bootstrap.mockImplementation(async () => 'ready')
  productSpaceState.requestSwitch.mockReset()
  productSpaceState.requestSwitch.mockImplementation(async () => {})
  productSpaceState.refreshProductSpacesIfStale.mockReset()
  productSpaceState.refreshProductSpacesIfStale.mockImplementation(async () => null)
  ;(electronApiExplicit.adminListEntries as ReturnType<typeof mock>).mockClear()
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: failFastElectronApi() })
  getDefaultStore().set(activeTabIdAtom, HOME_TAB_ID)
  await i18n.changeLanguage('zh-Hans')
  capturedShellValue = null
})

afterEach(() => {
  cleanup()
  resetProductSpaceStorageMemoryForTests()
})

async function bootToHome() {
  renderAppTree()
  await waitFor(() => expect(screen.getByTestId('home-quick-access-section')).toBeTruthy())
  expect(capturedShellValue).toBeTruthy()
  expect(capturedShellValue!.onEnterpriseCreated).toBeTypeOf('function')
}

/** Arms the fixture's "fresh read" the way the real hook behaves after a
 * creation: the list lands WITH the new space, and the answer is returned. */
function armFreshReadWithCreatedSpace() {
  const forcedReads: Array<boolean | undefined> = []
  productSpaceState.refreshProductSpacesIfStale.mockImplementation(async (options?: { force?: boolean }) => {
    forcedReads.push(options?.force)
    productSpaceState.productSpaces = [personalSpace, ownerSpace, createdSpace]
    productSpaceState.allProductSpaces = [personalSpace, ownerSpace, createdSpace]
    fixtureStateMutated()
    return [personalSpace, ownerSpace, createdSpace]
  })
  return forcedReads
}

describe('real-App creation chain (POO-326 阻塞1: Enterprise.id ≠ ProductSpace.id)', () => {
  it('resolves the name by ENTERPRISE id, toasts, and switches with the matched space id', async () => {
    await bootToHome()
    const forcedReads = armFreshReadWithCreatedSpace()
    const requestSwitch = productSpaceState.requestSwitch

    await act(async () => { await capturedShellValue!.onEnterpriseCreated!(NEW_ENTERPRISE_ID) })

    // Rule 08: the space read is FORCED (interval bypassed) exactly once.
    expect(forcedReads).toEqual([true])
    // The toast carries the name resolved from the FRESH list.
    await waitFor(() => expect(document.querySelector('[data-sonner-toast]')).toBeTruthy())
    const toastText = document.querySelector('[data-sonner-toast]')!.textContent ?? ''
    expect(toastText).toContain('已创建企业')
    expect(toastText).toContain('新星辰传媒')
    expect(toastText).toContain('切换过去')
    // Entries were re-read too (creation forces the admin-entries read).
    expect(electronApiExplicit.adminListEntries).toHaveBeenCalled()

    //「切换过去」→ requestSwitch receives the ProductSpace.id ('created-unit-
    // space'), NEVER the reported Enterprise.id ('ent-brand-new'). The
    // pre-fix wiring failed BOTH halves here (no name match, enterprise id
    // handed to requestSwitch).
    await act(async () => {
      const actionButton = document.querySelector('[data-sonner-toast] button')
      expect(actionButton).toBeTruthy()
      ;(actionButton as HTMLElement).click()
    })
    await waitFor(() => expect(requestSwitch).toHaveBeenCalledTimes(1))
    expect(requestSwitch.mock.calls[0]![0]).toBe(NEW_SPACE_ID)
  })

  it('an unresolvable enterprise id stays silent (决定 4: no name → no toast)', async () => {
    await bootToHome()
    armFreshReadWithCreatedSpace()
    await act(async () => { await capturedShellValue!.onEnterpriseCreated!('ent-never-existed') })
    await new Promise(resolve => setTimeout(resolve, 300))
    expect(document.querySelector('[data-sonner-toast]')).toBeNull()
    expect(productSpaceState.requestSwitch).not.toHaveBeenCalled()
  })

  it('the space id handed to requestSwitch is the space whose ENTERPRISE id matched — not the first space', async () => {
    await bootToHome()
    armFreshReadWithCreatedSpace()
    await act(async () => { await capturedShellValue!.onEnterpriseCreated!(NEW_ENTERPRISE_ID) })
    await waitFor(() => expect(document.querySelector('[data-sonner-toast]')).toBeTruthy())
    await act(async () => {
      ;(document.querySelector('[data-sonner-toast] button') as HTMLElement).click()
    })
    await waitFor(() => expect(productSpaceState.requestSwitch).toHaveBeenCalledTimes(1))
    const switched = productSpaceState.requestSwitch.mock.calls[0]![0] as string
    expect(switched).not.toBe(OWNER_SPACE_ID)
    expect(switched).not.toBe(NEW_ENTERPRISE_ID)
    expect(switched).toBe(NEW_SPACE_ID)
  })
})

// ── r2 review 建议7: the App-level rejection-memory clear rides the identity
// change (裁决1). The single-account client's only in-lifetime non-null
// transition is the identity → null one (auth failure / logout) — that is
// the「登出全清」half; the「换账号清出账账号」half is the same clear being
// account-scoped, so a stale key of ANOTHER account survives it. ──
describe('App rejection-memory clear on identity change (裁决1, r2 建议7)', () => {
  it('logout clears EVERY remembered refusal of the signed-out account, and only that account', async () => {
    const { adminConsoleRejectionMemory } = await import('@/lib/admin-console-session')
    await bootToHome()
    adminConsoleRejectionMemory().markRejected(FIXTURE_ACCOUNT_ID, 'enterprise-console')
    adminConsoleRejectionMemory().markRejected(FIXTURE_ACCOUNT_ID, 'create-enterprise')
    // A stale key of a DIFFERENT account (never producible while signed in,
    // but the scoped-clear contract says it must survive the logout clear).
    adminConsoleRejectionMemory().markRejected('account-other', 'creator-center')
    expect(adminConsoleRejectionMemory().isRejected(FIXTURE_ACCOUNT_ID, 'enterprise-console')).toBe(true)

    await act(async () => { await capturedShellValue!.onAdminLogout!() })

    // The identity effect (adminUserId → null) cleared the OUTGOING account:
    // both kinds gone — the memory holds nothing of the signed-out account.
    expect(adminConsoleRejectionMemory().isRejected(FIXTURE_ACCOUNT_ID, 'enterprise-console')).toBe(false)
    expect(adminConsoleRejectionMemory().isRejected(FIXTURE_ACCOUNT_ID, 'create-enterprise')).toBe(false)
    // ...and only the outgoing account: the other account's key survives.
    expect(adminConsoleRejectionMemory().isRejected('account-other', 'creator-center')).toBe(true)
  })
})
