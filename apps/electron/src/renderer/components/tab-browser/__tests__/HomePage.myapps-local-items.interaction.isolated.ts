import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, type ReactElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type { AppCatalogCacheEntry, CatalogApp } from '@polo-ai/shared/admin'
import { createProductSpaceContextKey } from '@/lib/product-space-storage'
import { ProductSpaceProvider } from '@/context/ProductSpaceContext'

/**
 * POO-340 — the merged「我的应用」grid: device-local apps (保存到本机) and
 * space-saved rows in ONE list, local items FIRST, each side carrying its own
 * marker (「仅本机」/ "On this device" vs "Saved to space"), the count badge
 * being the SUM, and the partition's visibility rule (signed in to a space OR
 * at least one device-local app). Open/remove go through the TabShell paths
 * the former standalone section used.
 */

// Bun does not execute Vite import.meta.glob in the theme loader.
mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => undefined }))

// Register only when no window exists yet (shared bun test process).
if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
HTMLElement.prototype.scrollIntoView ??= () => {}
setupI18n()

const openApp = jest.fn()
const removeApp = jest.fn(async () => {})
const myAppsList = jest.fn()
const pmListProjects = jest.fn()
const productSpaceListSkills = jest.fn()
const getSkills = jest.fn(async () => [])

const ACCOUNT_ID = 'account-local'
const ORG_ID = 'space-org-local'
const WORKSPACE_ID = 'workspace-local'
const MYAPPS_CONTRACT = 'poo205-contract-r1'

let appCatalogHook: any
let installedApps: Array<Record<string, unknown>> = []
// False ⇒ useOptionalAppShellContext() returns null ⇒ useMyApps has no
// workspace leg ⇒ scope null = the signed-out home.
let appShellAvailable = true

mock.module('@/context/TabShellContext', () => ({
  useTabShell: () => ({
    installedApps,
    openApp,
    removeApp,
  }),
}))

mock.module('@/hooks/useAppCatalog', () => ({
  useAppCatalog: () => appCatalogHook,
}))

mock.module('@/lib/product-space-app-launch-handoff', () => ({
  createProductSpaceLaunchHandoffStore: () => ({
    publish: jest.fn(() => ({ handoffId: 'test-handoff', context: {} })),
    take: jest.fn(() => null),
    onLaunch: () => () => {},
    commitContext: jest.fn(),
    dispose: jest.fn(),
  }),
}))

mock.module('@/context/AppShellContext', () => ({
  useOptionalAppShellContext: () => (appShellAvailable
    ? { activeWorkspaceId: WORKSPACE_ID, workspaces: [{ id: WORKSPACE_ID }] }
    : null),
  useActiveWorkspace: () => ({ id: WORKSPACE_ID }),
}))

mock.module('sonner', () => ({
  toast: {
    error: jest.fn(),
    success: jest.fn(),
  },
}))

const {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} = await import('@testing-library/react')
const { HomePage } = await import('../HomePage')
const { MemberCatalogProvider } = await import('@/context/MemberCatalogContext')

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
    creatorCircles: [],
  }
}

function enterpriseCatalogWith(
  apps: CatalogApp[],
  overrides: Partial<AppCatalogCacheEntry> = {},
): AppCatalogCacheEntry {
  return {
    accountId: ACCOUNT_ID,
    organizationId: ORG_ID,
    appConfigVersion: 'v1',
    authorizationStatus: 'authorized',
    apps,
    syncedAt: 1,
    ...overrides,
  }
}

function hookWithCatalog(catalog: AppCatalogCacheEntry | null) {
  return {
    ...signedOutCatalogHook(),
    productSpace: {
      accountId: catalog?.accountId ?? ACCOUNT_ID,
      activeProductSpaceId: catalog?.organizationId ?? ORG_ID,
      productSpaceContextKey: createProductSpaceContextKey(
        catalog?.accountId ?? ACCOUNT_ID,
        catalog?.organizationId ?? ORG_ID,
      ),
      contextVersion: 0,
      activeProductSpace: {
        id: catalog?.organizationId ?? ORG_ID,
        kind: 'enterprise',
        name: 'Local 组织',
      },
    },
    state: {
      ...signedOutCatalogHook().state,
      catalog,
      accessMode: 'online',
    },
    scopeKeyForApp: () => 'unused',
    uiIdentityKeyForApp: (target: CatalogApp) => JSON.stringify([
      'product-space-ui',
      catalog?.accountId ?? ACCOUNT_ID,
      catalog?.organizationId ?? ORG_ID,
      target.catalogEntryId ?? target.id,
      target.artifactInstanceId ?? null,
    ]),
  }
}

function workApp(id: string, name: string, index: number): CatalogApp {
  return {
    id,
    catalogEntryId: id,
    artifactInstanceId: `artifact-${id}`,
    organizationId: ORG_ID,
    name,
    description: `${name} description`,
    deliveryMode: 'remote_url',
    remoteUrl: `https://${id}.example.com`,
    sortOrder: index,
    availability: 'available',
    catalogSources: [{ kind: 'enterprise_import', name: `${name} Source` }],
  }
}

/** One myapps:list row (the partition renders the LIST rows directly). */
function myAppRow(appId: string, name: string): Record<string, unknown> {
  return {
    appId,
    name,
    description: `${name} description`,
    ownerAccountId: ACCOUNT_ID,
    runtime: 'static',
    publishedEntryId: null,
    publishedAt: null,
    version: '1.0.0',
    sizeBytes: 1024,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  }
}

function enterpriseSpace() {
  return {
    id: ORG_ID,
    kind: 'enterprise',
    enterpriseId: `ent-${ORG_ID}`,
    name: 'Local 组织',
    role: 'member',
    accessMode: 'active',
    payer: { kind: 'enterprise', enterpriseId: `ent-${ORG_ID}` },
  }
}

function homeTree(activeSpace: Record<string, unknown>): ReactElement {
  const value = {
    accountId: ACCOUNT_ID,
    activeProductSpaceId: activeSpace.id as string,
    activeProductSpace: activeSpace,
    productSpaces: [activeSpace],
    allProductSpaces: [activeSpace],
    personalProductSpaceId: activeSpace.id as string,
    productSpaceContextKey: createProductSpaceContextKey(ACCOUNT_ID, activeSpace.id as string),
    contextVersion: 1,
    pendingSwitch: null,
    onSelectProductSpace: () => {},
    onRequestSwitch: async () => {},
    onOpenCreateProject: () => {},
    onConfirmStopAndSwitch: () => {},
    onRetryFailedStops: () => {},
    onRetryTargetLoad: () => {},
    onCancelSwitch: () => {},
    onDismissTargetAccessLost: () => {},
    onStopSwitchExecution: () => {},
  }
  // HomePage reads the committed space through BOTH the provider and the
  // mocked MemberCatalog hook — mirror the provider value there too.
  appCatalogHook.productSpace = value
  return createElement(ProductSpaceProvider, {
    value: value as never,
    children: createElement(
      I18nextProvider,
      { i18n },
      createElement(MemberCatalogProvider, null, createElement(HomePage)),
    ),
  }) as ReactElement
}

/** A signed-out home: the provider value carries NO committed space at all
 * (null-space — activeProductSpace and the space kind are null), mirroring
 * the shape a device can have before any space is joined, while a
 * device-local app still exists on it. */
function nullSpaceHomeTree(): ReactElement {
  const value = {
    accountId: ACCOUNT_ID,
    activeProductSpaceId: null,
    activeProductSpace: null,
    productSpaces: [],
    allProductSpaces: [],
    personalProductSpaceId: null,
    productSpaceContextKey: null,
    contextVersion: 1,
    pendingSwitch: null,
    onSelectProductSpace: () => {},
    onRequestSwitch: async () => {},
    onOpenCreateProject: () => {},
    onConfirmStopAndSwitch: () => {},
    onRetryFailedStops: () => {},
    onRetryTargetLoad: () => {},
    onCancelSwitch: () => {},
    onDismissTargetAccessLost: () => {},
    onStopSwitchExecution: () => {},
  }
  // HomePage reads the committed space through BOTH the provider and the
  // mocked MemberCatalog hook — mirror the provider value there too.
  appCatalogHook.productSpace = value
  return createElement(ProductSpaceProvider, {
    value: value as never,
    children: createElement(
      I18nextProvider,
      { i18n },
      createElement(MemberCatalogProvider, null, createElement(HomePage)),
    ),
  }) as ReactElement
}

/** Document-order indexes of the FIRST node carrying each testid. */
function testidOrder(testids: string[]): number[] {
  const nodes = Array.from(document.querySelectorAll('[data-testid]'))
  return testids.map(id => {
    const index = nodes.findIndex(node => node.getAttribute('data-testid') === id)
    if (index < 0) throw new Error(`order assertion: element not found: ${id}`)
    return index
  })
}

/**
 * POO-430 U4: the merged 我的应用 grid renders inside the EXPANDED apps
 * directory — expand through the strip's「全部应用」link (it exists whenever
 * the strip holds any app; the seeded device-local tile makes it exist in
 * every scenario below).
 */
async function expandAppsDirectory() {
  await waitFor(() => expect(screen.getByTestId('home-apps-open-all')).toBeTruthy())
  fireEvent.click(screen.getByTestId('home-apps-open-all'))
  await waitFor(() => expect(screen.getByTestId('home-all-apps-title')).toBeTruthy())
}

beforeEach(async () => {
  localStorage.clear()
  openApp.mockClear()
  removeApp.mockClear()
  myAppsList.mockReset()
  pmListProjects.mockReset()
  productSpaceListSkills.mockReset()
  getSkills.mockClear()
  installedApps = []
  appShellAvailable = true
  myAppsList.mockImplementation(async (scope: { productSpaceId: string }) => ({
    contractVersion: MYAPPS_CONTRACT,
    productSpaceId: scope.productSpaceId,
    apps: [],
  }))
  pmListProjects.mockImplementation(async () => ({
    contractVersion: MYAPPS_CONTRACT,
    organizationEnterpriseId: `ent-${ORG_ID}`,
    projects: [],
  }))
  productSpaceListSkills.mockImplementation(async () => ({
    success: true,
    contractVersion: 1,
    productSpaceId: ORG_ID,
    entries: [],
    withdrawnEntries: [],
    accessMode: 'active',
  }))
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      openUrl: jest.fn(),
      pmListProjects: (...args: unknown[]) => pmListProjects(...(args as [])),
      pmListProductSpacesR3: async () => ({
        contractVersion: 'poo196-client-enterprise-r3',
        spaces: { contractVersion: '1', personalProductSpaceId: ORG_ID, productSpaces: [] },
        enterpriseSummaries: [],
      }),
      myAppsList: (...args: unknown[]) => myAppsList(...(args as [])),
      productSpaceListSkills: (...args: unknown[]) => productSpaceListSkills(...(args as [])),
      getSkills: (...args: unknown[]) => getSkills(...(args as [])),
    },
  })
  appCatalogHook = hookWithCatalog(enterpriseCatalogWith([workApp('shared-1', 'Shared App', 0)]))
  await i18n.changeLanguage('en')
})

afterEach(cleanup)

const LOCAL_APP = { id: 'gen-ui-app-local-1', name: 'Weather', url: 'https://app.example', type: 'webapp', createdAt: 1, order: 0 }

describe('HomePage 我的应用 × POO-340 merged local items', () => {
  it('local items and space rows share one grid: local FIRST, count is the SUM, markers differ', async () => {
    installedApps = [{ id: 'web-side', name: 'Sideloaded', url: 'https://web.example', type: 'webapp', createdAt: 1, order: 0 }, { ...LOCAL_APP }]
    myAppsList.mockImplementation(async (scope: { productSpaceId: string }) => ({
      contractVersion: MYAPPS_CONTRACT,
      productSpaceId: scope.productSpaceId,
      apps: [myAppRow('app-1', 'Report')],
    }))
    render(homeTree(enterpriseSpace()))
    await expandAppsDirectory()
    await waitFor(() => expect(screen.getByTestId('home-myapp-local-gen-ui-app-local-1')).toBeTruthy())
    await waitFor(() => expect(screen.getByTestId('home-myapp-card')).toBeTruthy())

    // One grid, local tile BEFORE the space row (DOM order).
    const [localTile, spaceRow] = testidOrder([
      'home-myapp-local-gen-ui-app-local-1',
      'home-myapp-card',
    ])
    expect(localTile).toBeLessThan(spaceRow)

    // ONE list (review 2a): the local tile and the space row share the SAME
    // home-myapp-grid ancestor — the merged grid is one container.
    const gridAncestorOf = (testid: string): Element | null =>
      screen.getByTestId(testid).closest('[data-testid="home-myapp-grid"]')
    const localGrid = gridAncestorOf('home-myapp-local-gen-ui-app-local-1')
    expect(localGrid).toBeTruthy()
    expect(localGrid).toBe(gridAncestorOf('home-myapp-card'))

    // Count badge = device-local items + space rows (sideloaded webapps stay
    // out — the gen-ui-app- prefix is the only local shape). The badge's
    // exact text is pinned through its own test id (review item 3).
    expect(screen.getByTestId('home-my-apps-count').textContent).toBe('2')

    // Markers: the local tile reads 仅本机 (On this device), the space row
    // carries BOTH the saved-to-space marker and the publish state.
    expect(screen.getByTestId('home-myapp-local-gen-ui-app-local-1').textContent).toContain('On this device')
    expect(screen.getByTestId('home-myapp-badge-saved-app-1')).toBeTruthy()
    expect(screen.getByTestId('home-myapp-card').textContent).toContain('Saved to space')
    expect(screen.getByTestId('home-myapp-badge-app-1').textContent).not.toContain('Saved to space')
  })

  it('open and remove delegate to the TabShell paths (openApp / removeApp)', async () => {
    installedApps = [{ ...LOCAL_APP }]
    render(homeTree(enterpriseSpace()))
    await expandAppsDirectory()
    await waitFor(() => expect(screen.getByTestId('home-myapp-local-gen-ui-app-local-1')).toBeTruthy())

    fireEvent.click(screen.getByTestId('home-myapp-local-open-gen-ui-app-local-1'))
    expect(openApp).toHaveBeenCalledTimes(1)
    expect(openApp).toHaveBeenCalledWith(expect.objectContaining({ id: 'gen-ui-app-local-1' }))

    // POO-434 裁定 B: the local open button keeps the hairline shadow token
    // and hovers as a subtle accent wash — no translate lift, no hover shadow.
    const openClass = screen.getByTestId('home-myapp-local-open-gen-ui-app-local-1').className
    expect(openClass).toContain('shadow-minimal')
    expect(openClass).toContain('hover:bg-accent/90')
    expect(openClass).not.toContain('-translate-y')
    expect(openClass).not.toContain('hover:shadow')

    fireEvent.click(screen.getByTestId('home-myapp-local-remove-gen-ui-app-local-1'))
    expect(removeApp).toHaveBeenCalledTimes(1)
    expect(removeApp).toHaveBeenCalledWith('gen-ui-app-local-1')
  })

  it('signed-out home with a device-local app: the partition renders with ONLY the local tile, the personal subtitle, and no RPC', async () => {
    // No workspace leg AND a null-space provider value ⇒ myapps scope null
    // (signed out); the device-local app alone keeps the partition alive.
    appShellAvailable = false
    installedApps = [{ ...LOCAL_APP }]
    render(nullSpaceHomeTree())
    await expandAppsDirectory()
    await waitFor(() => expect(screen.getByTestId('home-myapp-local-gen-ui-app-local-1')).toBeTruthy())

    expect(screen.getByTestId('home-my-apps')).toBeTruthy()
    expect(screen.getByTestId('home-my-apps-count').textContent).toBe('1')
    expect(screen.queryByTestId('home-myapp-card')).toBeNull()
    // A local tile is real content — the partition's own vacuum is suppressed.
    expect(screen.queryByTestId('home-my-apps-empty')).toBeNull()
    // No space kind ⇒ the subtitle reads the PERSONAL key (there is no space
    // to publish into). POO-340 re-review: the EN enterprise subtitle BEGINS
    // with the same sentence, so a section-level `toContain` cannot fail —
    // the subtitle element's text must EQUAL the personal key exactly, and
    // the publish clause carried only by the enterprise copy stays absent.
    expect(screen.getByText(i18n.t('poo205.myApps.subtitlePersonal')).textContent).toBe(
      i18n.t('poo205.myApps.subtitlePersonal'),
    )
    expect(screen.getByTestId('home-my-apps').textContent).not.toContain('Once published')
    // Scope discipline: a signed-out home never issues myapps:list.
    expect(myAppsList).not.toHaveBeenCalled()
  })

  it('signed-out home without device-local apps: the partition stays hidden', async () => {
    appShellAvailable = false
    installedApps = []
    render(homeTree(enterpriseSpace()))
    // Give the page a tick to settle its phases.
    await waitFor(() => expect(screen.getByTestId('home-app-hub')).toBeTruthy())
    expect(screen.queryByTestId('home-my-apps')).toBeNull()
    // U4: the partition is expanded-view content — even inside the expanded
    // directory (the shared row makes「全部应用」exist) a signed-out home
    // with no device-local apps keeps it hidden.
    await expandAppsDirectory()
    expect(screen.queryByTestId('home-my-apps')).toBeNull()
  })

  it('space list FAILS with a device-local app: the tile still renders and opens, the failure face + retry show', async () => {
    installedApps = [{ ...LOCAL_APP }]
    myAppsList.mockImplementation(async () => {
      throw new Error('myapps_service_unavailable')
    })
    render(homeTree(enterpriseSpace()))
    await expandAppsDirectory()
    // The device-local tile SURVIVES the space list's failure (review 2b)…
    await waitFor(() => expect(screen.getByTestId('home-myapp-local-gen-ui-app-local-1')).toBeTruthy())
    await waitFor(() => expect(screen.getByTestId('home-my-apps-error')).toBeTruthy())
    expect(screen.getByTestId('home-my-apps-retry')).toBeTruthy()

    // POO-340 re-review: with tiles visible only the SPACE part failed — the
    // after-grid face reads the space-rows key, never the whole-partition
    // copy, and the badge still counts the ONE device-local tile.
    expect(screen.getByTestId('home-my-apps-error').textContent).not.toContain(
      i18n.t('poo205.myApps.loadFailed'),
    )
    expect(screen.getByText(i18n.t('poo205.myApps.spaceRowsLoadFailed')).textContent).toBe(
      i18n.t('poo205.myApps.spaceRowsLoadFailed'),
    )
    expect(screen.getByTestId('home-my-apps-count').textContent).toBe('1')

    // …and the failure face sits AFTER the merged grid in DOM order (the
    // tiles above stay visible while the space part fails; re-review item 4).
    const grid = screen.getByTestId('home-myapp-grid')
    const errorPanel = screen.getByTestId('home-my-apps-error')
    expect(grid.compareDocumentPosition(errorPanel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    // …and stays openable while the space part shows its failure face.
    fireEvent.click(screen.getByTestId('home-myapp-local-open-gen-ui-app-local-1'))
    expect(openApp).toHaveBeenCalledTimes(1)
    expect(openApp).toHaveBeenCalledWith(expect.objectContaining({ id: 'gen-ui-app-local-1' }))

    // Retry still works in the merged layout: it re-issues myapps:list.
    const callsAfterFailure = myAppsList.mock.calls.length
    fireEvent.click(screen.getByTestId('home-my-apps-retry'))
    await waitFor(() => expect(myAppsList.mock.calls.length).toBeGreaterThan(callsAfterFailure))
  })

  it('space list PENDING with a device-local app: the tile still renders beside the loading face', async () => {
    installedApps = [{ ...LOCAL_APP }]
    myAppsList.mockImplementation(() => new Promise(() => {}))
    render(homeTree(enterpriseSpace()))
    await expandAppsDirectory()
    await waitFor(() => expect(screen.getByTestId('home-myapp-local-gen-ui-app-local-1')).toBeTruthy())
    // The loading face belongs to the space rows; the tile renders WITH it,
    // never hidden behind it (review 2c).
    expect(screen.getByTestId('home-my-apps-loading')).toBeTruthy()

    // POO-340 re-review (item 4): the badge counts the device-local tile only
    // while the space list is pending, and the loading face renders AFTER the
    // merged grid in DOM order — the tile stays visible, not behind the face.
    expect(screen.getByTestId('home-my-apps-count').textContent).toBe('1')
    const grid = screen.getByTestId('home-myapp-grid')
    const loadingPanel = screen.getByTestId('home-my-apps-loading')
    expect(grid.compareDocumentPosition(loadingPanel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })
})
