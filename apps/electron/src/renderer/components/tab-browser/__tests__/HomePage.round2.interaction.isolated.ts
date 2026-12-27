import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createContext, createElement, useContext, type ReactElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type {
  AppCatalogCacheEntry,
  CatalogApp,
  DeniedAppCatalogSnapshot,
} from '@polo-ai/shared/admin'
import { createLocalAppScopeKey } from '@polo-ai/shared/protocol'
import {
  BUILTIN_APP_DEFINITIONS,
  type AppDefinition,
} from '../../../../shared/tab-browser-types'
import { createProductSpaceContextKey } from '@/lib/product-space-storage'
import { ProductSpaceProvider } from '@/context/ProductSpaceContext'

// Bun does not execute Vite import.meta.glob in the theme loader.
mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => undefined }))

// POO-486 merge: HomePage → FirstRunSetupDialog → ConnectCard imports
// ConnectorBrandIcon, which imports brand image assets directly. Under bun
// test the loader pick for them is unstable (sometimes the file loader,
// sometimes transpile-as-JS — the jpg fails with "Expected \";\"", the svgs
// with "Legacy HTML comments not implemented yet"). Pin every asset the
// component imports before the component graph is imported.
mock.module('@/assets/messaging-icons/feishu-app-icon.jpg', () => ({
  default: 'data:image/jpeg;base64,',
}))
for (const svgSpec of [
  '@/assets/messaging-icons/dingtalk.svg',
  '@/assets/messaging-icons/wecom.svg',
  '@/assets/messaging-icons/wechat.svg',
]) {
  mock.module(svgSpec, () => ({ default: 'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22/%3E' }))
}


// Register only when no window exists yet (shared bun test process): another
// test file may have registered Happy DOM first — see
// HomePage.real-hook-runtime-boundary.test.ts for the same pattern.
if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
HTMLElement.prototype.scrollIntoView ??= () => {}
setupI18n()

const toastErrorSpy = jest.fn()
const toastSuccessSpy = jest.fn()
const openApp = jest.fn()
const storePublish = jest.fn((_live: unknown, _lease: number, accountId: string, launch: unknown) => ({
  handoffId: 'test-handoff',
  context: { accountId, launch },
}))
// Launch/deep-link paths in the page tree still surface through electronAPI
// (pre-existing failures unrelated to this file's assertions use it too).
const openUrl = jest.fn()
let appCatalogHook: any
let installedApps = [...BUILTIN_APP_DEFINITIONS]

function signedOutCatalogHook() {
  return {
    productSpace: null,
    state: {
      catalog: null,
      loading: false,
      refreshing: false,
      warningCode: null,
      errorCode: null,
      statusErrorCode: null,
      statusErrorScopeKeys: {},
      statusLoadingScopeKeys: {},
      accessMode: null,
      statuses: {},
      creatorCircles: [],
      host: null,
      installStates: {},
    },
    sync: async () => {},
    install: async () => {},
    start: async () => ({
      appId: 'unused',
      version: '1.0.0',
      url: 'http://127.0.0.1:1',
      port: 1,
    }),
    stop: async () => {},
    uninstall: async () => {},
    cancelInstall: async () => {},
    getLogs: async () => '',
    resolveLaunch: async () => {
      throw new Error('resolveLaunch behavior not configured')
    },
    resolveRemoteUrl: async () => 'https://trusted.example.com',
    getInstallState: () => undefined,
    installProductSpaceBundle: async () => {},
    uninstallProductSpaceBundle: async () => {},
    scopeKeyForApp: () => 'unused',
    refreshRuntimeStatuses: async () => {},
    refreshProductSpaceInstallStates: async () => {},
    // The REAL useAppCatalog returns the circles surface at the TOP level
    // (mirroring state.creatorCircles); HomeSpaceContext consumes it from
    // there.
    creatorCircles: [],
  }
}

appCatalogHook = signedOutCatalogHook()

mock.module('@/context/TabShellContext', () => ({
  useTabShell: () => ({
    installedApps,
    openApp,
    removeApp: async () => {},
  }),
}))

// POO-205 C12: the 我的应用 partition gates on the hook's COMMITTED scope —
// whose workspace leg comes from AppShellContext (useMyApps reads
// useOptionalAppShellContext). The provider is app-level in production; the
// isolated mount gets a minimal shell value (same fixture pattern as
// HomePage.myapps-partition.test.ts) so the partition can mount.
mock.module('@/context/AppShellContext', () => ({
  AppShellProvider: ({ children }: { children?: unknown }) => children ?? null,
  useOptionalAppShellContext: () => ({ activeWorkspaceId: 'workspace-round2' }),
  useAppShellContext: () => ({ activeWorkspaceId: 'workspace-round2' }),
  // POO-486 merge: EditPopover (in HomePage's graph) imports this named
  // export now; null = uncommitted space, the popover stays enabled.
  useActiveWorkspace: () => null,
}))

// Per-tree hook override: lets one test mount HomePages on DIFFERENT
// contexts simultaneously without the module-global leaking between them.
const hookOverrideContext = createContext<any>(null)
mock.module('@/hooks/useAppCatalog', () => ({
  useAppCatalog: () => useContext(hookOverrideContext) ?? appCatalogHook,
}))

mock.module('@/lib/product-space-app-launch-handoff', () => ({
  createProductSpaceLaunchHandoffStore: () => ({
    publish: storePublish,
    take: jest.fn(() => null),
    onLaunch: () => () => {},
    commitContext: jest.fn(),
    dispose: jest.fn(),
  }),
}))

mock.module('sonner', () => ({
  toast: {
    error: (...args: unknown[]) => toastErrorSpy(...args),
    success: (...args: unknown[]) => toastSuccessSpy(...args),
  },
}))

const {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} = await import('@testing-library/react')
const { formatBytes, HomePage } = await import('../HomePage')
const { loadHomeAppUsage, __resetHomeAppUsageForTests } = await import('@/lib/home-app-usage')
const { loadHomeHiddenApps, hideHomeApp, __resetHomeHiddenAppsForTests } = await import('@/lib/home-app-hidden')
const { createHomeQuickAccessContextKey } = await import('@/lib/home-quick-access')
const { MemberCatalogProvider } = await import('@/context/MemberCatalogContext')
const { markAppCatalogAccessDenied } = await import('@polo-ai/shared/admin/authorization-failure')
const {
  catalogStateMessage,
  homeAppOperationErrorText,
} = await import('@/lib/home-app-errors')

beforeEach(async () => {
  localStorage.clear()
  toastErrorSpy.mockClear()
  toastSuccessSpy.mockClear()
  openApp.mockClear()
  storePublish.mockClear()
  openUrl.mockReset()
  appCatalogHook = signedOutCatalogHook()
  installedApps = [...BUILTIN_APP_DEFINITIONS]
  __resetHomeAppUsageForTests()
  __resetHomeHiddenAppsForTests()
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      openUrl,
    },
  })
  await i18n.changeLanguage('en')
})

afterEach(() => {
  cleanup()
})

function homeTree(hookOverride?: any) {
  // H3 mount contract: the App-level MemberCatalogProvider owns the single
  // catalog instance and HomePage consumes it through useMemberCatalog. The
  // provider here runs its OWN-instance branch over the SAME mocked
  // useAppCatalog hook, so the page consumes the catalog exactly the way
  // production does.
  const hookInstance = hookOverride ?? appCatalogHook
  const ps = hookInstance.productSpace
  const value = {
    accountId: ps?.accountId ?? 'account-a',
    activeProductSpaceId: ps?.activeProductSpaceId ?? 'organization-a',
    activeProductSpace: ps?.activeProductSpace
      ?? { id: 'organization-a', kind: 'enterprise', name: 'Organization A' },
    productSpaces: [],
    allProductSpaces: [],
    personalProductSpaceId: ps?.activeProductSpaceId ?? 'organization-a',
    productSpaceContextKey: ps?.productSpaceContextKey ?? 'account-a|organization-a',
    contextVersion: 7,
    pendingSwitch: null,
    onSelectProductSpace: () => {},
    onConfirmStopAndSwitch: () => {},
    onRetryFailedStops: () => {},
    onRetryTargetLoad: () => {},
    onCancelSwitch: () => {},
    onDismissTargetAccessLost: () => {},
    onStopSwitchExecution: () => {},
  }
  const tree = createElement(ProductSpaceProvider, {
    value: value as never,
    children: createElement(
      I18nextProvider,
      { i18n },
      createElement(MemberCatalogProvider, null, createElement(HomePage)),
    ),
  })
  if (!hookOverride) return tree
  return createElement(hookOverrideContext.Provider, { value: hookOverride }, tree)
}

let homeRerender: (tree: ReactElement) => void = () => {}
function renderHome() {
  const view = render(homeTree())
  homeRerender = tree => view.rerender(tree)
  return view
}
function viewRerender() {
  homeRerender(homeTree())
}

// ── POO-430 U4 mount posture ────────────────────────────────────────────────
// The complete directory (toolbar, grid, hide/restore, faces, partition)
// renders inside the EXPANDED apps view. Most suites below expand right
// after mount; scenarios whose directory holds NO app at all (vacuums,
// uncached failure, full rejection) can never grow the「全部应用」link —
// they seed a temporary device-local app to expand with and then restore
// the BUILTIN list (the expansion is component state and survives the swap).

const EXPAND_SEED_APP: AppDefinition = {
  id: 'gen-ui-app-expand-seed',
  name: 'Expand Seed',
  url: 'https://expand-seed.example',
  type: 'webapp',
  createdAt: 1,
  order: 0,
}

async function expandAppsDirectory() {
  await waitFor(() => expect(screen.getByTestId('home-apps-open-all')).toBeTruthy())
  fireEvent.click(screen.getByTestId('home-apps-open-all'))
  await waitFor(() => expect(screen.getByTestId('home-all-apps-title')).toBeTruthy())
}

/** Mounts Home with a seeded strip app (over a committed but EMPTY catalog),
 * expands, then swaps in `scenario` (restoring the BUILTIN installedApps
 * unless told to keep the seed). */
async function renderExpandedForScenario(
  scenario: () => void,
  options: { keepSeed?: boolean } = {},
) {
  installedApps = [{ ...EXPAND_SEED_APP }]
  appCatalogHook = hookWithCatalog(enterpriseCatalogWith([]))
  const view = renderHome()
  await expandAppsDirectory()
  act(() => {
    installedApps = options.keepSeed ? [{ ...EXPAND_SEED_APP }] : [...BUILTIN_APP_DEFINITIONS]
    scenario()
    viewRerender()
  })
  return view
}

function enterpriseCatalogWith(
  apps: CatalogApp[],
  overrides: Partial<AppCatalogCacheEntry> = {},
): AppCatalogCacheEntry {
  return {
    accountId: 'account-a',
    organizationId: 'organization-a',
    appConfigVersion: 'v1',
    authorizationStatus: 'authorized',
    apps,
    syncedAt: 1,
    ...overrides,
  }
}

function resolvedLaunch(app: CatalogApp, url = 'https://fresh.example.com') {
  return {
    contractVersion: 1,
    productSpaceId: app.organizationId,
    catalogEntryId: app.catalogEntryId ?? app.id,
    resolvedAt: '2099-01-01T00:00:00.000Z',
    expiresAt: '2099-01-01T00:10:00.000Z',
    subject: {
      kind: 'artifact_instance' as const,
      artifactType: 'app' as const,
      artifactInstanceId: app.artifactInstanceId ?? `artifact-${app.id}`,
      versionId: app.catalogVersion?.versionId ?? 'version-1',
      version: app.catalogVersion?.version ?? '1.0.0',
    },
    payer: { kind: 'personal' as const, accountId: 'account-a' },
    delivery: { kind: 'web_url' as const, url, launchToken: 'launch-token-value' },
  }
}

function resolvedBundleLaunch(app: CatalogApp) {
  const base = resolvedLaunch(app)
  return {
    ...base,
    delivery: {
      kind: 'bundle' as const,
      downloadUrl: 'https://fresh.example.com/app.zip',
      expiresAt: base.expiresAt,
      checksum: 'a'.repeat(64),
      sizeBytes: 1_024,
    },
  }
}

const uiKeyFor = (app: CatalogApp) => JSON.stringify([
  'product-space-ui',
  'account-a',
  app.organizationId ?? 'organization-a',
  app.catalogEntryId ?? app.id,
  app.artifactInstanceId ?? null,
])

/**
 * The DIRECTORY row identity comes from the H1 projection
 * (`getCatalogAppIdentityKey`), NOT the mock hook's uiIdentityKeyForApp —
 * the two tuples are intentionally distinct layers.
 */
const dirKeyFor = (app: CatalogApp) => JSON.stringify([
  'catalog-app-identity',
  'account-a',
  app.organizationId ?? 'organization-a',
  app.catalogEntryId ?? app.id,
  app.artifactInstanceId ?? null,
])

function hookWithCatalog(
  catalog: AppCatalogCacheEntry | DeniedAppCatalogSnapshot,
  hookOverrides: Record<string, unknown> = {},
  stateOverrides: Record<string, unknown> = {},
) {
  const scopeKeyForApp = (target: CatalogApp) => createLocalAppScopeKey({
    kind: 'catalog',
    accountId: catalog.accountId,
    organizationId: catalog.organizationId,
    catalogAppId: target.id,
  })
  // Mirrors the production uiIdentityKeyForApp format.
  const uiIdentityKeyForApp = (target: CatalogApp) => JSON.stringify([
    'product-space-ui',
    catalog.accountId,
    catalog.organizationId,
    target.catalogEntryId ?? target.id,
    target.artifactInstanceId ?? null,
  ])
  return {
    ...signedOutCatalogHook(),
    productSpace: {
      accountId: catalog.accountId,
      activeProductSpaceId: catalog.organizationId,
      productSpaceContextKey: createProductSpaceContextKey(
        catalog.accountId,
        catalog.organizationId,
      ),
      // Monotonic lease used by the enterprise-workflow re-verification;
      // defaults to a stable value, tests override to simulate transitions.
      contextVersion: 0,
      activeProductSpace: {
        id: catalog.organizationId,
        kind: 'enterprise',
        name: 'Organization A',
      },
    },
    state: {
      ...signedOutCatalogHook().state,
      catalog,
      accessMode: 'online',
      ...stateOverrides,
    },
    scopeKeyForApp,
    uiIdentityKeyForApp,
    ...hookOverrides,
  }
}

function workApp(
  id: string,
  name: string,
  index: number,
  overrides: Partial<CatalogApp> = {},
): CatalogApp {
  return {
    id,
    catalogEntryId: id,
    artifactInstanceId: `artifact-${id}`,
    organizationId: 'organization-a',
    name,
    description: `${name} description`,
    deliveryMode: 'remote_url',
    remoteUrl: `https://${id}.example.com`,
    sortOrder: index,
    availability: 'available',
    catalogSources: [{ kind: 'enterprise_import', name: `${name} Source` }],
    ...overrides,
  }
}

/**
 * One directory card by its stable UI identity. The shared mid card renders
 * data-testid="home-directory-app" plus data-identity-key — the identity
 * tuple is never folded into the test id.
 */
function directoryCard(identityKey: string): HTMLElement {
  const card = screen.getAllByTestId('home-directory-app')
    .find(candidate => candidate.getAttribute('data-identity-key') === identityKey)
  if (!card) {
    throw new Error(`directory card not found for identity: ${identityKey}`)
  }
  return card
}

/** Document-order indexes of the FIRST node carrying each testid. */
function testidOrderOf(testids: string[]): number[] {
  const nodes = Array.from(document.querySelectorAll('[data-testid]'))
  return testids.map(id => {
    const index = nodes.findIndex(node => node.getAttribute('data-testid') === id)
    if (index < 0) throw new Error(`order assertion: element not found: ${id}`)
    return index
  })
}

/** The unavailable-section outlet of one directory row (page-level UI). */
function unavailableOutletButton(identityKey: string): HTMLElement {
  const button = document.querySelector(`[data-testid="home-apps-unavailable-remove-${CSS.escape(identityKey)}"]`)
  if (!button) {
    throw new Error(`unavailable outlet not found for identity: ${identityKey}`)
  }
  return button as HTMLElement
}

describe('HomePage complete directory (POO-70 H3)', () => {
  it('POO-205 Catalog v2: renders no built-in cards — no Polo assistant, no knowledge base', async () => {
    // U4: the partition is expanded-view content — the seeded strip app makes
    //「全部应用」exist, then the scenario restores the empty directory.
    await renderExpandedForScenario(() => {
      appCatalogHook = hookWithCatalog(enterpriseCatalogWith([]))
    })

    expect(screen.getByTestId('home-all-apps-title')).toBeTruthy()
    expect(screen.queryByTestId('home-quick-entry-polo')).toBeNull()
    expect(screen.queryByTestId('home-quick-entry-knowledge-base')).toBeNull()
    // POO-538 (M-04): the 我做的应用 section renders only with content or a
    // phase face — the myapps RPC is unavailable in this harness (no rows, no
    // error face), so the section is absent entirely.
    expect(screen.queryByTestId('home-my-apps')).toBeNull()
    expect(openApp).not.toHaveBeenCalled()
  })

  it('P70-HOME-01: renders the COMPLETE authorized directory with no pinning — more than five work Apps and same-named works all get their own card', async () => {
    // No persisted home configuration exists anywhere anymore: every
    // authorized App of the space is displayed, beyond the old five-slot cap,
    // and two works sharing a NAME stay distinct rows (identity, not name).
    const apps = [
      workApp('dir-1', 'Alpha App', 0),
      workApp('dir-2', 'Alpha App', 1, { artifactInstanceId: 'artifact-other' }),
      workApp('dir-3', 'Beta App', 2),
      workApp('dir-4', 'Gamma App', 3),
      workApp('dir-5', 'Delta App', 4),
      workApp('dir-6', 'Epsilon App', 5),
      workApp('dir-7', 'Zeta App', 6),
    ]
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith(apps))

    renderHome()
    await expandAppsDirectory()
    await waitFor(() => {
      expect(screen.getAllByTestId('home-directory-app')).toHaveLength(7)
    })

    // Same name, two identities: both render.
    expect(screen.getAllByText('Alpha App')).toHaveLength(2)
    // Names order unused works; equal names retain their distinct identities.
    const identities = screen.getAllByTestId('home-directory-app')
      .map(card => card.getAttribute('data-identity-key'))
    expect(identities).toEqual([0, 1, 2, 4, 5, 3, 6].map(index => dirKeyFor(apps[index]!)))
    // The retired quick-access surface is gone from the page.
    expect(screen.queryByTestId('home-all-apps-open')).toBeNull()
    expect(screen.queryByTestId('home-manage-quick-access')).toBeNull()
  })

  it('P70-HOME-01: search narrows the directory and the explicit clear restores it (toolbar >9, POO-538)', async () => {
    const apps = [
      workApp('search-1', 'Report Builder', 0),
      workApp('search-2', 'Contract Review', 1),
      ...Array.from({ length: 9 }, (_, i) => workApp(`search-fill-${i}`, `Filler App ${i}`, i + 2)),
    ]
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith(apps))
    renderHome()
    await expandAppsDirectory()
    await waitFor(() => {
      expect(screen.getAllByTestId('home-directory-app')).toHaveLength(11)
    })

    fireEvent.change(screen.getByTestId('home-directory-search'), {
      target: { value: 'contract' },
    })
    await waitFor(() => {
      expect(screen.getAllByTestId('home-directory-app')).toHaveLength(1)
    })
    expect(screen.getByText('Contract Review')).toBeTruthy()
    expect(screen.queryByText('Report Builder')).toBeNull()

    // The filter vacuum is its own state with the explicit clear action.
    fireEvent.change(screen.getByTestId('home-directory-search'), {
      target: { value: 'zzz-nothing' },
    })
    await waitFor(() => {
      expect(screen.getByTestId('home-directory-no-match')).toBeTruthy()
    })
    expect(screen.queryAllByTestId('home-directory-app')).toHaveLength(0)
    fireEvent.click(within(screen.getByTestId('home-directory-no-match')).getByText('Clear filters'))
    await waitFor(() => {
      expect(screen.getAllByTestId('home-directory-app')).toHaveLength(11)
    })
    expect((screen.getByTestId('home-directory-search') as HTMLInputElement).value).toBe('')
  })

  it('P70-HOME-01: source filter offers exactly the directory sources and narrows by them (toolbar >9, POO-538)', async () => {
    const apps = [
      workApp('src-1', 'Growth App', 0),
      workApp('src-2', 'Design App', 1, {
        catalogSources: [{ kind: 'enterprise_import', name: 'Design Circle' }],
      }),
      workApp('src-3', 'Studio App', 2, {
        catalogSources: [{ kind: 'enterprise_import', name: 'Organization A' }],
      }),
      ...Array.from({ length: 9 }, (_, i) => workApp(`src-fill-${i}`, `Filler App ${i}`, i + 3)),
    ]
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith(apps))
    renderHome()
    await expandAppsDirectory()
    await waitFor(() => {
      expect(screen.getAllByTestId('home-directory-app')).toHaveLength(12)
    })

    const sourceSelect = screen.getByTestId('home-directory-source')
    fireEvent.keyDown(sourceSelect, { key: 'Enter' })
    const list = await screen.findByRole('listbox')
    const options = Array.from(list.querySelectorAll<HTMLElement>('[role=option]')).map(option => option.dataset.value)
    // POO-205 Catalog v2: no built-in source anymore — catalog-derived sources only.
    expect(options).toContain('all')
    expect(options).toContain('catalog:Growth App Source')
    expect(options).toContain('catalog:Design Circle')
    expect(options).toContain('catalog:Organization A')

    fireEvent.click(screen.getByRole('option', { name: 'Design Circle' }))
    await waitFor(() => {
      expect(screen.getAllByTestId('home-directory-app')).toHaveLength(1)
    })
    expect(screen.getByText('Design App')).toBeTruthy()
  })

  it('P70-HOME-01: recent sort refreshes on return and unused works sort by name (POO-538: comparator shared with the strip)', async () => {
    const apps = [
      workApp('sort-a', 'Charlie App', 0),
      workApp('sort-b', 'alpha App', 1),
      workApp('sort-c', 'Bravo App', 2),
    ]
    const resolveLaunch = jest.fn(async () => resolvedLaunch(apps[2]!))
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith(apps), { resolveLaunch })
    const visit = renderHome()
    await expandAppsDirectory()
    await waitFor(() => {
      expect(screen.getAllByTestId('home-directory-app')).toHaveLength(3)
    })

    // Default (recent) WITHOUT any history: stable name fallback.
    expect(screen.getAllByTestId('home-directory-app').map(card => card.textContent))
      .toEqual([
        expect.stringContaining('alpha App'),
        expect.stringContaining('Bravo App'),
        expect.stringContaining('Charlie App'),
      ])

    // A successful open records use but keeps cards still during this visit.
    fireEvent.click(directoryCard(dirKeyFor(apps[2]!)))
    await waitFor(() => {
      expect(storePublish).toHaveBeenCalled()
    })
    expect(screen.getAllByTestId('home-directory-app')[0]?.textContent).toContain('alpha App')
    visit.unmount()
    renderHome()
    // The REMOUNT lands on the strip (S-07) — the strip shares the same
    // order discipline (D4: one comparator): Bravo first after the connector.
    await waitFor(() => {
      const [connector, bravo] = testidOrderOf([
        'home-apps-strip-item-connector',
        'home-apps-strip-item-sort-c',
      ])
      if (!(connector < bravo)) throw new Error('recent re-rank pending')
    })
    // U4: expand again before reading the grid.
    await expandAppsDirectory()
    await waitFor(() => {
      const cards = screen.getAllByTestId('home-directory-app')
      if (!cards[0]?.textContent?.includes('Bravo App')) {
        throw new Error('recent re-rank pending')
      }
    })

    // The usage record is bound to the ProductSpace context key and
    // persisted for the NEXT session's sort.
    // The usage key derives from the MOCK hook's productSpaceContextKey —
    // the same tuple format createHomeQuickAccessContextKey wraps.
    const contextKey = `v1:${
      createProductSpaceContextKey('account-a', 'organization-a')
    }`
    const records = loadHomeAppUsage(contextKey)
    expect(records.get(dirKeyFor(apps[2]!))?.openCount).toBe(1)
  })

  it('P70-HOME-02: the personal home shows the circles entry and the enterprise home never mixes it in', async () => {
    // Enterprise (default harness space kind): no circles entry.
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith([]))
    const enterpriseView = renderHome()
    await act(async () => {})
    expect(screen.queryByTestId('home-circles-link')).toBeNull()
    enterpriseView.unmount()

    // Personal: the circles entry renders and navigates the client-page
    // route (asserted with a probe provider in complete-directory tests —
    // here without the provider it falls back to the local circles card
    // instead of a silent no-op).
    const personalHook = hookWithCatalog(enterpriseCatalogWith([]))
    personalHook.productSpace.activeProductSpace = {
      id: 'organization-a',
      kind: 'personal',
      name: 'My Space',
    }
    appCatalogHook = personalHook
    renderHome()
    await act(async () => {})
    const circles = screen.getByTestId('home-circles-link')
    fireEvent.click(circles)
    await waitFor(() => {
      expect(screen.getByTestId('home-space-context')).toBeTruthy()
    })
  })

  it('P70-HOME-03: keeps the app region visible while the current Catalog is loading or failed, retry stays explicit', async () => {
    // POO-430 U5 supersedes the U4 posture: the loading/retry faces are the
    // SHARED directoryPhaseFace and render DIRECTLY in the default view —
    // over an unverified directory the strip (header and「全部应用」included)
    // stays out entirely, so the honest face itself is the app region's
    // alive proof. No seed app and no expansion needed anymore.
    appCatalogHook = hookWithCatalog(
      enterpriseCatalogWith([]),
      {},
      { catalog: null, loading: true },
    )
    const loading = renderHome()
    await waitFor(() => expect(screen.getByTestId('home-directory-loading')).toBeTruthy())
    // Loading is never painted as an empty claim nor as a strip header.
    expect(screen.queryByTestId('home-apps-strip')).toBeNull()
    expect(screen.queryByTestId('home-apps-strip-empty')).toBeNull()
    loading.unmount()

    const sync = jest.fn(async () => {})
    appCatalogHook = hookWithCatalog(
      enterpriseCatalogWith([]),
      { sync },
      { catalog: null, loading: false, errorCode: 'NETWORK_ERROR' },
    )
    renderHome()
    await waitFor(() => expect(screen.getByTestId('home-directory-load-failed')).toBeTruthy())
    expect(screen.queryByTestId('home-apps-strip')).toBeNull()
    expect(screen.queryByTestId('home-apps-strip-empty')).toBeNull()
    expect(screen.getByText('Could not load the Apps of this space')).toBeTruthy()

    // The retry is a click, never an auto-execution.
    expect(sync).not.toHaveBeenCalled()
    fireEvent.click(within(screen.getByTestId('home-directory-load-failed')).getByText('Try again'))
    expect(sync).toHaveBeenCalledWith(true)
  })

  it('P70-HOME-03: an honest personal vacuum and an explicit enterprise no-distribution vacuum', async () => {
    // U4: the vacuum faces live in the expanded directory; the seeded strip
    // app grows the「全部应用」link over an app-less directory.
    installedApps = [{ ...EXPAND_SEED_APP }]
    const personalHook = hookWithCatalog(enterpriseCatalogWith([]))
    personalHook.productSpace.activeProductSpace = {
      id: 'organization-a',
      kind: 'personal',
      name: 'My Space',
    }
    appCatalogHook = personalHook
    const personalView = renderHome()
    await expandAppsDirectory()
    expect(screen.getByTestId('home-directory-empty-personal')).toBeTruthy()
    expect(screen.queryByTestId('home-directory-empty-enterprise')).toBeNull()
    personalView.unmount()

    // Enterprise vacuum: "not distributed yet" — never the personal copy.
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith([]))
    const enterpriseView = renderHome()
    await expandAppsDirectory()
    expect(screen.getByTestId('home-directory-empty-enterprise')).toBeTruthy()
    expect(screen.queryByTestId('home-directory-empty-personal')).toBeNull()
    enterpriseView.unmount()
  })

  it('P70-HOME-03: a fully-rejected directory is NOT a vacuum — the rejection feedback shows with an explicit retry', async () => {
    // All rows refused consumer-side: a PERSONAL space whose only entry
    // carries an enterprise_import source (space-kind mismatch) is refused
    // wholesale — the entries stay empty while the rejection is recorded.
    // U4: the rejection face renders in the expanded directory (seeded link).
    const refusedApp = workApp('rej-1', 'Refused App', 0, {
      catalogSources: [{ kind: 'enterprise_import', name: 'Foreign Org' }],
    })
    const personalHook = hookWithCatalog(enterpriseCatalogWith([refusedApp]))
    personalHook.productSpace.activeProductSpace = {
      id: 'organization-a',
      kind: 'personal',
      name: 'My Space',
    }
    appCatalogHook = personalHook
    installedApps = [{ ...EXPAND_SEED_APP }]
    renderHome()
    await expandAppsDirectory()
    expect(screen.getByTestId('home-directory-rejected')).toBeTruthy()
    expect(screen.queryByTestId('home-directory-empty-personal')).toBeNull()
    expect(screen.queryByTestId('home-directory-empty-enterprise')).toBeNull()
    expect(screen.queryByText('Refused App')).toBeNull()
  })

  it('P70-HOME-03: offline keeps the cached rows visible but NOTHING launchable, with the offline banner', async () => {
    const app = workApp('offline-1', 'Offline App', 0)
    const resolveLaunch = jest.fn(async () => resolvedLaunch(app))
    appCatalogHook = hookWithCatalog(
      enterpriseCatalogWith([app]),
      { resolveLaunch },
      { accessMode: 'offline' },
    )
    renderHome()
    // U4: the cached row renders in the expanded directory (the strip also
    // lists it in the default view).
    await expandAppsDirectory()
    await waitFor(() => {
      expect(screen.getByTestId('home-directory-offline-banner')).toBeTruthy()
    })
    // The cached row stays visible (facts preserved)...
    expect(screen.getByText('Offline App')).toBeTruthy()
    // ...but opening it fails closed BEFORE any launch authority is asked.
    fireEvent.click(directoryCard(dirKeyFor(app)))
    await waitFor(() => {
      expect(toastErrorSpy).toHaveBeenCalled()
    })
    expect(resolveLaunch).not.toHaveBeenCalled()
    expect(storePublish).not.toHaveBeenCalled()
    expect(openApp).not.toHaveBeenCalled()
  })

  it('P70-HOME-03: a failed REFRESH keeps the cached directory visible under an explicit stale banner, with opens fail-closed and explicit retry', async () => {
    // Regression guard (review P1-1): a NON-denied refresh failure keeps
    // state.catalog and sets errorCode — phase 'error' OVER a retained
    // cache. The directory must never silently blank: the cached rows stay
    // visible (never launchable), the stale banner explains the state, and
    // the retry is an explicit click.
    const app = workApp('stale-1', 'Stale App', 0)
    const resolveLaunch = jest.fn(async () => resolvedLaunch(app))
    const sync = jest.fn(async () => {})
    appCatalogHook = hookWithCatalog(
      enterpriseCatalogWith([app]),
      { resolveLaunch, sync },
      { errorCode: 'NETWORK_ERROR' },
    )
    renderHome()
    // U4: the retained rows render in the expanded directory.
    await expandAppsDirectory()
    await waitFor(() => {
      expect(screen.getByTestId('home-directory-stale-banner')).toBeTruthy()
    })
    // The cached directory is STILL rendered...
    expect(screen.getByText('Stale App')).toBeTruthy()
    expect(screen.getAllByTestId('home-directory-app')).toHaveLength(1)
    // ...but opening a cached row fails closed BEFORE any launch authority.
    fireEvent.click(directoryCard(dirKeyFor(app)))
    await waitFor(() => {
      expect(toastErrorSpy).toHaveBeenCalled()
    })
    expect(resolveLaunch).not.toHaveBeenCalled()
    expect(storePublish).not.toHaveBeenCalled()
    expect(openApp).not.toHaveBeenCalled()
    // The retry is a click, never an auto-execution.
    expect(sync).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId('home-directory-stale-retry'))
    expect(sync).toHaveBeenCalledWith(true)
  })

  it('R39/R41: the dedicated wrapper owns viewport-bounded scrolling and rows below the fold stay reachable in the full directory', async () => {
    // More than a viewport of directory rows: every row renders inside the
    // home-app-hub, the dedicated PARENT wrapper is the viewport-bounded
    // scroll owner (h-full min-h-0 overflow-y-auto), and the hub region
    // itself stays content-sized.
    const apps = [
      workApp('scroll-1', 'Scroll App A', 0),
      workApp('scroll-2', 'Scroll App B', 1),
      workApp('scroll-3', 'Scroll App C', 2),
      workApp('scroll-4', 'Scroll App D', 3),
      workApp('scroll-5', 'Scroll App E', 4),
      workApp('scroll-6', 'Scroll App F', 5),
      workApp('scroll-7', 'Scroll App G', 6),
    ]
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith(apps))
    renderHome()
    await expandAppsDirectory()
    await waitFor(() => {
      expect(screen.getAllByTestId('home-directory-app')).toHaveLength(7)
    })

    const hub = screen.getByTestId('home-app-hub')
    const scrollOwner = hub.parentElement
    if (!scrollOwner) {
      throw new Error('dedicated scroll-owner wrapper is missing: home-app-hub has no parent element in the committed tree')
    }
    expect(scrollOwner.className).toContain('h-full')
    expect(scrollOwner.className).toContain('min-h-0')
    expect(scrollOwner.className).toContain('overflow-y-auto')
    expect(hub.className).not.toContain('h-full')

    // Every row — including the LAST, below any realistic fold — renders
    // inside the hub.
    expect(screen.getByText('Scroll App G')).toBeTruthy()
  })

  it('F082: searching a work App narrows the grid and the explicit clear restores it (toolbar >9, POO-538)', async () => {
    const app = workApp('f082-report', 'Report Builder', 0)
    const apps = [app, ...Array.from({ length: 10 }, (_, i) => workApp(`f082-fill-${i}`, `Filler App ${i}`, i + 1))]
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith(apps))
    renderHome()
    await expandAppsDirectory()
    await waitFor(() => expect(screen.getAllByTestId('home-directory-app')).toHaveLength(11))
    const search = screen.getByTestId('home-directory-search')
    fireEvent.change(search, { target: { value: 'Report Builder' } })
    expect(screen.getAllByTestId('home-directory-app')).toHaveLength(1)
    fireEvent.change(search, { target: { value: 'no-such-application-f082' } })
    expect(screen.getByTestId('home-directory-no-match')).toBeTruthy()
    expect(screen.queryAllByTestId('home-directory-app')).toHaveLength(0)
    fireEvent.change(search, { target: { value: '' } })
    expect(screen.getAllByTestId('home-directory-app')).toHaveLength(11)
  })

  it('F082: a literal source named all selects that source without activating the all-sources sentinel (toolbar >9)', async () => {
    const app = workApp('f082-all-source', 'Literal All App', 0, { catalogSources: [{ kind: 'enterprise_import', name: 'all' }] })
    const otherApp = workApp('f082-other-source', 'Other Source App', 1)
    const apps = [app, otherApp, ...Array.from({ length: 9 }, (_, i) => workApp(`f082-sfill-${i}`, `Filler App ${i}`, i + 2))]
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith(apps))
    renderHome()
    await expandAppsDirectory()
    await waitFor(() => expect(screen.getAllByTestId('home-directory-app')).toHaveLength(11))
    const source = screen.getByTestId('home-directory-source')
    await chooseOption(source, 'catalog:all')
    expect(screen.getAllByTestId('home-directory-app')).toHaveLength(1)
    expect(screen.getByText('Literal All App')).toBeTruthy()
    expect(screen.queryByText('Other Source App') === null).toBe(true)
    await chooseOption(source, 'all')
    expect(screen.getAllByTestId('home-directory-app')).toHaveLength(11)
  })

  it('P70-HOME-01 保留本机隐藏恢复: a pre-seeded hidden work sits in the restore section, restore brings it back, and the preference is device-local per context', async () => {
    // POO-538 (Q11-A): the per-card hide CONTROL is gone from the action
    // model (open / publish·withdraw / delete only) — a preference seeded by
    // an earlier version still renders its restore surface. Seed A hidden
    // through the SAME lib the old control wrote.
    const appA = workApp('hide-a', 'Hideable App A', 0)
    const appB = workApp('hide-b', 'Hideable App B', 1)
    hideHomeApp(
      createHomeQuickAccessContextKey(createProductSpaceContextKey('account-a', 'organization-a')),
      dirKeyFor(appA),
    )
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith([appA, appB]))
    renderHome()
    await expandAppsDirectory()
    await waitFor(() => {
      expect(screen.getAllByTestId('home-directory-app')).toHaveLength(1)
    })
    expect(screen.getByText('Hideable App B')).toBeTruthy()

    // The hidden section lists A by name (with its restore action); A has no
    // grid card anymore (the grid holds exactly B, asserted above).
    const item = screen.getByTestId(`home-directory-hidden-item-${dirKeyFor(appA)}`)
    expect(within(item).getByText('Hideable App A')).toBeTruthy()

    // Restore: back into the grid, section gone.
    fireEvent.click(screen.getByTestId(`home-directory-hidden-restore-${dirKeyFor(appA)}`))
    await waitFor(() => {
      expect(screen.getAllByTestId('home-directory-app')).toHaveLength(2)
    })
    expect(screen.queryByTestId('home-directory-hidden-section')).toBeNull()

    // The preference is device-local, bounded to the SAME account+space
    // context; restoring cleared it.
    const contextKey = `v1:${
      createProductSpaceContextKey('account-a', 'organization-a')
    }`
    expect(loadHomeHiddenApps(contextKey).size).toBe(0)
  })

  it('P70-HOME-03: a denied snapshot hides its refused rows behind the restricted banner with no open/install capability', async () => {
    const app = workApp('denied-1', 'Denied App', 0)
    const deniedSnapshot = markAppCatalogAccessDenied(enterpriseCatalogWith([app]))
    expect(deniedSnapshot.apps[0]).toMatchObject({
      catalogEntryId: 'denied-1',
      availability: 'unavailable',
    })
    const resolveLaunch = jest.fn(async () => resolvedLaunch(app))
    appCatalogHook = {
      ...hookWithCatalog(deniedSnapshot as unknown as AppCatalogCacheEntry),
      state: {
        ...signedOutCatalogHook().state,
        catalog: deniedSnapshot as unknown as AppCatalogCacheEntry,
        accessMode: 'denied' as const,
        errorCode: 'FORBIDDEN',
      },
      resolveLaunch,
    }
    renderHome()

    await waitFor(() => {
      expect(screen.getByTestId('home-restricted-banner')).toBeTruthy()
    })
    // H1 projection semantics: the denied tombstone STRIPS catalogSources,
    // so the consumer-side projection refuses those rows fail-closed — the
    // restricted banner explains the state and NO cached row renders as a
    // pseudo-launchable card.
    expect(screen.queryByText('Denied App')).toBeNull()
    expect(screen.queryAllByTestId('home-directory-app')).toHaveLength(0)
    expect(resolveLaunch).not.toHaveBeenCalled()
    expect(storePublish).not.toHaveBeenCalled()
    expect(openApp).not.toHaveBeenCalled()
    expect(screen.queryByTestId(/^home-directory-uninstall-/)).toBeNull()
  })

  it('opens directory Apps through the authorized catalog flow and publishes the resolved launch', async () => {
    const app = workApp('open-1', 'Open App', 0)
    const resolveLaunch = jest.fn(async () => resolvedLaunch(app))
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith([app]), { resolveLaunch })

    renderHome()
    await expandAppsDirectory()
    fireEvent.click(directoryCard(dirKeyFor(app)))

    await waitFor(() => {
      expect(resolveLaunch).toHaveBeenCalledWith(app)
      expect(storePublish).toHaveBeenCalledWith(
        { accountId: 'account-a', productSpaceId: 'organization-a' },
        7,
        'account-a',
        resolvedLaunch(app),
      )
    })
    expect(openApp).not.toHaveBeenCalled()
  })

  it('prepares a resolved bundle through the direct install step and publishes the re-resolved launch', async () => {
    // POO-237: opening an uninstalled bundle App installs INSIDE the open —
    // no confirmation dialog, no second click. The single card click runs
    // resolve #1 (open grant), resolve #2 (install authorization), resolve
    // #3 (the fresh post-install grant) — and the PUBLISHED launch is the
    // LAST one, never a locally fabricated grant.
    const app = workApp('bundle-1', 'Bundle App', 0, { deliveryMode: 'resolve_launch' })
    delete (app as Partial<CatalogApp>).remoteUrl
    const launch = resolvedBundleLaunch(app)
    // Each resolve returns a DISTINCT grant (resolveId tags it) so the publish
    // assertion can tell WHICH resolve was published — it must be the LAST
    // (post-install, #3) one, never an earlier or locally fabricated grant
    // (POO-333 审查修复 P3-2).
    const resolveLaunch = jest.fn()
      .mockResolvedValueOnce({ ...launch, resolveId: 1 })
      .mockResolvedValueOnce({ ...launch, resolveId: 2 })
      .mockResolvedValue({ ...launch, resolveId: 3 })
    const installProductSpaceBundle = jest.fn(async () => {})
    appCatalogHook = hookWithCatalog(
      enterpriseCatalogWith([app]),
      { resolveLaunch, installProductSpaceBundle },
    )

    renderHome()
    await expandAppsDirectory()
    fireEvent.click(directoryCard(dirKeyFor(app)))

    await waitFor(() => {
      expect(installProductSpaceBundle).toHaveBeenCalledWith(app)
      expect(resolveLaunch).toHaveBeenCalledTimes(3)
      expect(storePublish).toHaveBeenCalledWith(
        { accountId: 'account-a', productSpaceId: 'organization-a' },
        7,
        'account-a',
        { ...launch, resolveId: 3 },
      )
    })
    // The install step completes with its success feedback; nothing
    // navigates — the launch goes through the sealed handoff only.
    expect(toastSuccessSpy).toHaveBeenCalledWith('Bundle App is ready to open')
    expect(openApp).not.toHaveBeenCalled()
  })

  it('keeps a withdrawn tombstone visible and non-launchable, with the uninstall entry while installed locally', async () => {
    const live = workApp('tomb-live', 'Live App', 1)
    const installedTombstone = workApp('tomb-gone', 'Removed App', 0, {
      availability: 'withdrawn',
    })
    const uninstallProductSpaceBundle = jest.fn(async () => {})
    const resolveLaunch = jest.fn(async () => resolvedLaunch(live))
    appCatalogHook = hookWithCatalog(
      enterpriseCatalogWith([live, installedTombstone]),
      {
        resolveLaunch,
        uninstallProductSpaceBundle,
        getInstallState: (target: CatalogApp) => target.id === 'tomb-gone'
          ? {
              app: {
                accountId: 'account-a',
                productSpaceId: 'organization-a',
                catalogRevision: 'rev-1',
                catalogEntryId: installedTombstone.catalogEntryId!,
                artifactInstanceId: installedTombstone.artifactInstanceId!,
                versionId: installedTombstone.catalogVersion?.versionId ?? 'version-1',
                version: installedTombstone.catalogVersion?.version ?? '1.0.0',
              },
              state: 'installed' as const,
              currentVersion: '1.0.0',
            }
          : undefined,
      },
    )

    renderHome()
    // POO-538 (D5/S-05): the tombstone is NOT launchable → it leaves the
    // grid for the bottom single-column section (the strip counts it in the
    // 「已不可用」 line).
    await expandAppsDirectory()
    await waitFor(() => {
      expect(screen.getByTestId('home-apps-unavailable-section')).toBeTruthy()
    })
    expect(screen.getByText('Removed App')).toBeTruthy()
    expect(screen.getByText('Live App')).toBeTruthy()
    // The grid holds ONLY the launchable row (the tombstone left it).
    expect(screen.getAllByTestId('home-directory-app')).toHaveLength(1)

    // The tombstone section row names the reason and — the retained local
    // installation — carries the 「删除本机份」 outlet (Q11-A: the retired
    // 卸载 wording never renders).
    expect(screen.getByTestId(`home-apps-unavailable-reason-${dirKeyFor(installedTombstone)}`).textContent)
      .toBe('Authorization for this App has ended or distribution has stopped.')
    const outlet = screen.getByTestId(`home-apps-unavailable-remove-${dirKeyFor(installedTombstone)}`)
    expect(outlet.textContent).toBe('Remove this device\'s copy')

    // The outlet opens the REWORDED confirm dialog (same underlying
    // uninstall-with-keep-data flow), and confirming runs it.
    fireEvent.click(outlet)
    await waitFor(() => {
      expect(screen.getByText('Remove Removed App from this device?')).toBeTruthy()
    })
    const dialog = screen.getByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove this device\'s copy' }))
    await waitFor(() => {
      expect(uninstallProductSpaceBundle).toHaveBeenCalledWith(installedTombstone, true)
    })
    expect(resolveLaunch).not.toHaveBeenCalled()
    expect(storePublish).not.toHaveBeenCalled()
    expect(openApp).not.toHaveBeenCalled()
    expect(toastErrorSpy).not.toHaveBeenCalled()
  })

  it('hides the toolbar, circles entry and workspace entries when no ProductSpace context exists', async () => {
    renderHome()
    await act(async () => {})

    expect(screen.queryByTestId('home-directory-toolbar')).toBeNull()
    expect(screen.queryByTestId('home-circles-link')).toBeNull()
    expect(screen.queryByTestId('home-all-apps-open')).toBeNull()
    expect(screen.queryByTestId('home-manage-quick-access')).toBeNull()
  })

  it('POO-70 visual review R1 F2: a work whose LAST circle source was lost renders UNAVAILABLE (disabled open + reason), dual-source rows stay normal', async () => {
    // Personal space: the leave/revocation projection lives in creator circles.
    const onlyCircleApp = workApp('only-circle-app', '乙独占看板', 0, {
      catalogSources: [{ kind: 'creator_circle', circleId: 'circle-b', name: '乙圈' }],
    })
    const dualSourceApp = workApp('dual-source-app', '双源样例', 1, {
      catalogSources: [
        { kind: 'creator_circle', circleId: 'circle-b', name: '乙圈' },
        { kind: 'polo', name: 'Polo' },
      ],
    })
    const personalHook = hookWithCatalog(enterpriseCatalogWith([onlyCircleApp, dualSourceApp]))
    personalHook.productSpace.activeProductSpace = {
      id: 'organization-a',
      kind: 'personal',
      name: 'My Space',
    }
    appCatalogHook = personalHook
    // U4: a personal strip carries ONLY the「我的」group (no space apps), and
    // this scenario has none — the seeded device-local app grows the
    //「全部应用」link so the expanded directory can mount; the tile is
    // irrelevant to the lost/dual-source assertions below.
    installedApps = [{ ...EXPAND_SEED_APP }]

    // C2 relations: circle-b is LEFT (expired) — its authorization is lost.
    const { MemberCircleResourceProvider } = await import('@/context/MemberCircleResourceContext')
    const circlesResource = {
      circles: [{
        membershipId: 'ms-b',
        status: 'expired',
        billingKind: 'paid',
        modeTransitionEndsAt: null,
        currentPeriodEnd: '2026-10-25T00:00:00.000Z',
        joinSource: 'share_link',
        joinedAt: '2026-09-01T00:00:00.000Z',
        circle: {
          circleId: 'circle-b',
          name: '乙圈',
          purpose: '',
          status: 'active',
          ownerUserId: '00000000-0000-4000-8000-0000000000aa',
        },
        entitlements: [],
      }],
      memberships: [],
    }
    const view = render(createElement(
      ProductSpaceProvider,
      {
        value: {
          accountId: 'account-a',
          activeProductSpaceId: 'organization-a',
          activeProductSpace: personalHook.productSpace.activeProductSpace,
          productSpaces: [],
          allProductSpaces: [],
          personalProductSpaceId: 'organization-a',
          productSpaceContextKey: 'account-a|organization-a',
          contextVersion: 7,
          pendingSwitch: null,
        } as never,
        children: createElement(
          I18nextProvider,
          { i18n },
          createElement(
            MemberCatalogProvider,
            null,
            createElement(MemberCircleResourceProvider, {
              resource: circlesResource as never,
              children: createElement(HomePage),
            }),
          ),
        ),
      },
    ))

    // U4: the row renders in the expanded directory — expand first via the
    // seeded「全部应用」link.
    await expandAppsDirectory()
    await waitFor(() => {
      expect(screen.getByText('乙独占看板')).toBeTruthy()
    })
    // POO-538 (D5/S-05): the lost-source row is NOT launchable → it renders
    // in the bottom single-column section with its specific reason, never as
    // a pseudo-launchable grid card.
    expect(screen.getByTestId(`home-apps-unavailable-reason-${dirKeyFor(onlyCircleApp)}`).textContent)
      .toBe('Authorization was withdrawn. Rejoin the circle to restore it.')
    // The dual-source row keeps a NORMAL, openable card — the ONLY grid card
    // (the connector rides its own test id).
    expect(screen.getAllByTestId('home-directory-app')).toHaveLength(1)
    const dualCard = directoryCard(dirKeyFor(dualSourceApp))
    expect(dualCard.getAttribute('aria-disabled')).toBeNull()
    view.unmount()
  })
})

describe('HomePage A→B ProductSpace isolation (R39)', () => {
  it('A→B ProductSpace transition: the first committed target Home layout exposes no prior-scope Apps, sources, or Skill metadata', async () => {
    const appA = workApp('ctx-a-app', 'Scope A App', 0)
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith([appA]))
    const view = renderHome()
    // POO-538: the cards carry name + description only (the source line is
    // gone from the mid card) — the DESCRIPTION is the scope observable.
    await expandAppsDirectory()
    await waitFor(() => expect(screen.getByText('Scope A App')).toBeTruthy())
    expect(screen.getByTestId('home-app-hub').textContent).toContain('Scope A App description')

    // A→B: the committed ProductSpace context transitions to a different
    // account + ProductSpace (a different owner epoch).
    const appB: CatalogApp = {
      id: 'ctx-b-app',
      organizationId: 'organization-b',
      name: 'Scope B App',
      description: 'Scope B description',
      deliveryMode: 'remote_url',
      remoteUrl: 'https://b.example.com',
      sortOrder: 0,
      availability: 'available',
      catalogSources: [{ kind: 'enterprise_import', name: 'Scope B Source' }],
    }
    const catalogB = {
      ...enterpriseCatalogWith([appB]),
      accountId: 'account-b',
      organizationId: 'organization-b',
    }
    const hookB = hookWithCatalog(catalogB)
    act(() => {
      // Stable root: mutate ONLY the hook value; the rendered root shape is
      // untouched, so React updates the SAME mounted tree instead of
      // remounting.
      appCatalogHook = hookB
      viewRerender()
    })

    // FIRST committed target Home layout: no prior-scope App identity,
    // sources, or Skill metadata may appear, and no built-in card either
    // (POO-205 Catalog v2 removed them from the home).
    const hub = screen.getByTestId('home-app-hub')
    const firstCommitText = hub.textContent ?? ''
    expect(firstCommitText).not.toContain('Scope A App')
    expect(firstCommitText).not.toContain('Scope A Source')
    expect(firstCommitText).not.toContain('Skill 已启用')
    expect(firstCommitText).not.toContain('skills enabled')
    expect(screen.queryByTestId('home-quick-entry-polo')).toBeNull()

    // Context B's own data lands afterwards: the hydrated B state carries B
    // identity only.
    await waitFor(() => expect(screen.getByText('Scope B App')).toBeTruthy())
    const hydratedText = screen.getByTestId('home-app-hub').textContent ?? ''
    expect(hydratedText).toContain('Scope B description')
    expect(hydratedText).not.toContain('Scope A App')
    expect(hydratedText).not.toContain('Scope A description')
    view.unmount()
  })

  it('usage records never cross the ProductSpace context: A usage is invisible to B and back', async () => {
    const appA = workApp('usage-a', 'Usage A App', 0)
    const appB: CatalogApp = {
      ...workApp('usage-b', 'Usage B App', 0),
      organizationId: 'organization-b',
    }
    const resolveLaunch = jest.fn(async () => resolvedLaunch(appA))
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith([appA]), { resolveLaunch })
    const view = renderHome()
    await expandAppsDirectory()
    await waitFor(() => expect(screen.getByText('Usage A App')).toBeTruthy())

    // Open A's app: the record lands in A's context store only.
    fireEvent.click(directoryCard(dirKeyFor(appA)))
    await waitFor(() => expect(storePublish).toHaveBeenCalled())

    const keyA = `v1:${createProductSpaceContextKey('account-a', 'organization-a')}`
    expect(loadHomeAppUsage(keyA).size).toBe(1)

    // Switch to B (different organization): no A record may leak into B.
    const catalogB = {
      ...enterpriseCatalogWith([appB]),
      organizationId: 'organization-b',
    }
    appCatalogHook = hookWithCatalog(catalogB)
    act(() => { viewRerender() })
    await waitFor(() => expect(screen.getByText('Usage B App')).toBeTruthy())

    const keyB = `v1:${createProductSpaceContextKey('account-a', 'organization-b')}`
    expect(loadHomeAppUsage(keyB).size).toBe(0)

    // Back to A: A's record is still A's only.
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith([appA]))
    act(() => { viewRerender() })
    await waitFor(() => expect(screen.getByText('Usage A App')).toBeTruthy())
    expect(loadHomeAppUsage(keyB).size).toBe(0)
    expect(loadHomeAppUsage(keyA).size).toBe(1)
    view.unmount()
  })
})


describe('HomePage copy and formatting', () => {
  it('maps operation and catalog codes through the active non-English locale', async () => {
    await i18n.changeLanguage('zh-Hans')
    const secret = 'backend stack detail must stay hidden'

    expect(homeAppOperationErrorText(
      i18n.t.bind(i18n),
      { code: 'START_FAILED', message: secret },
      'open',
    )).toBe('无法打开应用。')
    expect(homeAppOperationErrorText(
      i18n.t.bind(i18n),
      { code: 'UNINSTALL_FAILED', message: secret },
      'uninstall',
    )).toBe('无法卸载应用。')
    expect(homeAppOperationErrorText(
      i18n.t.bind(i18n),
      { code: 'RELEASE_CHANGED', message: secret },
      'install',
    )).toBe('应用发布版本已变更，请确认更新后的版本再安装。')
    expect(catalogStateMessage(
      i18n.t.bind(i18n),
      'NETWORK_ERROR',
      'warning',
    )).toContain('离线')
    expect(catalogStateMessage(
      i18n.t.bind(i18n),
      'INVALID_SEMVER',
      'warning',
    )).not.toContain(secret)
    // Space-aware failure copy: personal spaces never read as "organization".
    expect(homeAppOperationErrorText(
      i18n.t.bind(i18n),
      { code: 'NOT_AUTHORIZED', message: secret },
      'open',
      'personal',
    )).toBe('此应用的授权已结束')
    expect(homeAppOperationErrorText(
      i18n.t.bind(i18n),
      { code: 'NOT_AUTHORIZED', message: secret },
      'open',
      'enterprise',
    )).toBe('此应用的授权已结束或已停止分发。')
    expect(catalogStateMessage(
      i18n.t.bind(i18n),
      'NETWORK_ERROR',
      'error',
      'personal',
    )).toBe('Polo 无法连接服务器，暂时无法加载当前空间的应用。')
    expect(catalogStateMessage(
      i18n.t.bind(i18n),
      'NETWORK_ERROR',
      'error',
      'enterprise',
    )).toBe('Polo 无法连接服务器，暂时无法加载组织应用。')
    expect(catalogStateMessage(
      i18n.t.bind(i18n),
      'MEMBERSHIP_REMOVED',
      'error',
      'personal',
    )).toBe('你已无法访问此空间的应用')
  })

  it('formats install sizes through locale unit keys', async () => {
    await i18n.changeLanguage('en')
    expect(formatBytes(i18n.t.bind(i18n), 512)).toBe('512 B')
    expect(formatBytes(i18n.t.bind(i18n), 1024 ** 3)).toBe('1.0 GB')

    await i18n.changeLanguage('zh-Hans')
    expect(formatBytes(i18n.t.bind(i18n), 512)).toBe('512 字节')
    expect(formatBytes(i18n.t.bind(i18n), 1024 ** 2)).toBe('1.0 MB')

    await i18n.changeLanguage('de')
    expect(formatBytes(i18n.t.bind(i18n), 1)).toBe('1 Byte')
  })
})

async function chooseOption(trigger: HTMLElement, value: string) {
  fireEvent.keyDown(trigger, { key: 'Enter' })
  const list = await screen.findByRole('listbox')
  const option = Array.from(list.querySelectorAll<HTMLElement>('[role="option"]')).find(item => item.dataset.value === value)
  if (!option) throw new Error(`Missing option: ${value}`)
  fireEvent.click(option)
}
