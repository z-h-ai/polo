import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, type ReactElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type {
  AppCatalogCacheEntry,
  CatalogApp,
} from '@polo-ai/shared/admin'
import { createProductSpaceContextKey } from '@/lib/product-space-storage'
import { __resetHomeHiddenAppsForTests, hideHomeApp } from '@/lib/home-app-hidden'
import { createHomeQuickAccessContextKey } from '@/lib/home-quick-access'
import { ProductSpaceProvider } from '@/context/ProductSpaceContext'

/**
 * POO-430 U4 — the home apps area's DEFAULT view (the icon strip) and the
 * in-home EXPANDED directory, isolated from the other HomePage suites:
 *
 * - Default view: the strip renders space apps first, then the「我的」group
 *   (device-local + space-saved rows behind the group label), names clamped
 *   to two lines, one stable testid per app (home-apps-strip-item-<appId>).
 * - Strip clicks reuse the established open actions (shared rows through the
 *   resolve-launch flow, device-local through TabShell openApp, space-saved
 *   through the member-app id resolve-launch RPC).
 * - 「全部应用」 expands the complete directory in place (toolbar/grid/我的
 *   应用 partition mount; the search term survives the collapse/expand
 *   round-trip); 「收起目录」 flips back.
 * - The honest strip-empty face replaces the merged vacuum in the default
 *   view for BOTH space kinds, and never renders while a directory banner is
 *   active.
 * - A personal strip carries ONLY the「我的」group.
 * - POO-430 U5: the directory loading tile and the load-failed retry tile
 *   are reachable in the DEFAULT view (above the strip, which stays out
 *   entirely — an unverified directory never reads as strip-empty), and the
 *   expanded grid keeps its pre-U4 faces when a failed directory is expanded
 *   over an existing myApps partition.
 * - Expanded-view regression: the publish/delete/uninstall confirm dialogs
 *   still open there (the confirm FLOWS stay covered by myapps-partition /
 *   round2).
 */

// Bun does not execute Vite import.meta.glob in the theme loader.
mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => undefined }))

// Register only when no window exists yet (shared bun test process): another
// test file may have registered Happy DOM first — see
// HomePage.real-hook-runtime-boundary.test.ts for the same pattern.
if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
HTMLElement.prototype.scrollIntoView ??= () => {}
setupI18n()

const toastErrorSpy = jest.fn()
const openApp = jest.fn()
const storePublish = jest.fn(() => ({ handoffId: 'test-handoff', context: {} }))
const resolveLaunchSpy = jest.fn()
const resolveLaunchRpcSpy = jest.fn()
const myAppsList = jest.fn()
const pmListProjects = jest.fn()

const ACCOUNT_ID = 'account-strip'
const ORG_ID = 'space-org-strip'
const PERSONAL_ID = 'space-personal-strip'
const WORKSPACE_ID = 'workspace-strip'
const R3_VERSION = 'poo196-client-enterprise-r3'
const MYAPPS_CONTRACT = 'poo205-contract-r1'

let appCatalogHook: any
let installedApps: Array<Record<string, unknown>> = []

mock.module('@/context/TabShellContext', () => ({
  useTabShell: () => ({
    installedApps,
    openApp,
    removeApp: async () => {},
  }),
}))

mock.module('@/hooks/useAppCatalog', () => ({
  useAppCatalog: () => appCatalogHook,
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

mock.module('@/context/AppShellContext', () => ({
  AppShellProvider: ({ children }: { children?: unknown }) => children ?? null,
  useOptionalAppShellContext: () => ({ activeWorkspaceId: WORKSPACE_ID }),
  useActiveWorkspace: () => ({ id: WORKSPACE_ID }),
}))

mock.module('sonner', () => ({
  toast: {
    error: (...args: unknown[]) => toastErrorSpy(...args),
    success: jest.fn(),
  },
}))

const {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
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

function hookWithCatalog(
  catalog: AppCatalogCacheEntry,
  hookOverrides: Record<string, unknown> = {},
  stateOverrides: Record<string, unknown> = {},
) {
  return {
    ...signedOutCatalogHook(),
    productSpace: {
      accountId: catalog.accountId,
      activeProductSpaceId: catalog.organizationId,
      productSpaceContextKey: createProductSpaceContextKey(
        catalog.accountId,
        catalog.organizationId,
      ),
      contextVersion: 0,
      activeProductSpace: {
        id: catalog.organizationId,
        kind: 'enterprise',
        name: 'Strip 组织',
      },
    },
    state: {
      ...signedOutCatalogHook().state,
      catalog,
      accessMode: 'online',
      ...stateOverrides,
    },
    scopeKeyForApp: () => 'unused',
    uiIdentityKeyForApp: (target: CatalogApp) => JSON.stringify([
      'product-space-ui',
      catalog.accountId,
      catalog.organizationId,
      target.catalogEntryId ?? target.id,
      target.artifactInstanceId ?? null,
    ]),
    resolveLaunch: resolveLaunchSpy,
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
    organizationId: ORG_ID,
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

/** The H1 directory row identity (the testids/uninstall keys derive from
 * `getCatalogAppIdentityKey`, never the display name). */
const dirKeyFor = (app: CatalogApp) => JSON.stringify([
  'catalog-app-identity',
  ACCOUNT_ID,
  app.organizationId ?? ORG_ID,
  app.catalogEntryId ?? app.id,
  app.artifactInstanceId ?? null,
])

function myAppRow(appId: string, name: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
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
    createdAt: '2026-11-09T00:00:00.000Z',
    updatedAt: '2026-11-09T00:00:00.000Z',
    ...overrides,
  }
}

function enterpriseSpace() {
  return {
    id: ORG_ID,
    kind: 'enterprise',
    enterpriseId: `ent-${ORG_ID}`,
    name: 'Strip 组织',
    role: 'member',
    accessMode: 'active',
    payer: { kind: 'enterprise', enterpriseId: `ent-${ORG_ID}` },
  }
}

function personalSpace() {
  return {
    id: PERSONAL_ID,
    kind: 'personal',
    name: 'Strip 个人空间',
    accessMode: 'active',
    payer: { kind: 'account' },
  }
}

function homeTree(activeSpace: Record<string, unknown>): ReactElement {
  const value = {
    accountId: ACCOUNT_ID,
    activeProductSpaceId: activeSpace.id as string,
    activeProductSpace: activeSpace,
    productSpaces: [activeSpace],
    allProductSpaces: [activeSpace],
    personalProductSpaceId: PERSONAL_ID,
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

/** Document-order indexes of the FIRST node carrying each testid. */
function testidOrder(testids: string[]): number[] {
  const nodes = Array.from(document.querySelectorAll('[data-testid]'))
  return testids.map(id => {
    const index = nodes.findIndex(node => node.getAttribute('data-testid') === id)
    if (index < 0) throw new Error(`order assertion: element not found: ${id}`)
    return index
  })
}

function expectOrdered(indexes: number[]) {
  for (let i = 1; i < indexes.length; i += 1) {
    expect(indexes[i]).toBeGreaterThan(indexes[i - 1]!)
  }
}

/** POO-430 U4: flips the home into the expanded apps directory (the caller
 * guarantees some app exists so the「全部应用」link is present). */
async function expandAppsDirectory() {
  await waitFor(() => expect(screen.getByTestId('home-apps-open-all')).toBeTruthy())
  fireEvent.click(screen.getByTestId('home-apps-open-all'))
  await waitFor(() => expect(screen.getByTestId('home-all-apps-title')).toBeTruthy())
}

/** POO-430 Fix-A: a SIGNED-OUT home — the catalog hook holds NO productSpace
 * (the space catalog never arrived / no space joined), while the provider
 * value only keeps the harness shape. HomePage reads the committed space
 * through catalog.productSpace FIRST, so this is the dead-end (d) shape:
 * no space directory at all, but device-local apps still on the device. */
function signedOutHomeTree(): ReactElement {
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
  return createElement(ProductSpaceProvider, {
    value: value as never,
    children: createElement(
      I18nextProvider,
      { i18n },
      createElement(MemberCatalogProvider, null, createElement(HomePage)),
    ),
  }) as ReactElement
}

beforeEach(async () => {
  localStorage.clear()
  __resetHomeHiddenAppsForTests()
  toastErrorSpy.mockClear()
  openApp.mockClear()
  storePublish.mockClear()
  resolveLaunchSpy.mockReset()
  resolveLaunchRpcSpy.mockReset()
  myAppsList.mockReset()
  pmListProjects.mockReset()
  installedApps = []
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
  resolveLaunchSpy.mockImplementation(async (app: CatalogApp) => ({
    contractVersion: 1,
    productSpaceId: app.organizationId,
    catalogEntryId: app.catalogEntryId ?? app.id,
    resolvedAt: '2099-01-01T00:00:00.000Z',
    expiresAt: '2099-01-01T00:10:00.000Z',
    subject: {
      kind: 'artifact_instance',
      artifactType: 'app',
      artifactInstanceId: app.artifactInstanceId ?? `artifact-${app.id}`,
      versionId: 'version-1',
      version: '1.0.0',
    },
    payer: { kind: 'personal', accountId: ACCOUNT_ID },
    delivery: {
      kind: 'bundle',
      downloadUrl: 'https://fresh.example.com/app.zip',
      expiresAt: '2099-01-01T00:10:00.000Z',
      checksum: 'a'.repeat(64),
      sizeBytes: 1024,
    },
  }))
  resolveLaunchRpcSpy.mockImplementation(async (_organizationId: string, appId: string) => ({
    success: true as const,
    launch: {
      contractVersion: 1,
      productSpaceId: ORG_ID,
      catalogEntryId: appId,
      resolvedAt: '2099-01-01T00:00:00.000Z',
      expiresAt: '2099-01-01T00:10:00.000Z',
      subject: {
        kind: 'artifact_instance',
        artifactType: 'app',
        artifactInstanceId: `artifact-${appId}`,
        versionId: `version-${appId}`,
        version: '1.0.0',
      },
      payer: { kind: 'personal', accountId: ACCOUNT_ID },
      delivery: {
        kind: 'bundle',
        downloadUrl: 'https://fresh.example.com/member.zip',
        expiresAt: '2099-01-01T00:10:00.000Z',
        checksum: 'a'.repeat(64),
        sizeBytes: 1024,
      },
    },
  }))
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      openUrl: jest.fn(),
      pmListProjects: (...args: unknown[]) => pmListProjects(...(args as [])),
      pmListProductSpacesR3: async () => ({
        contractVersion: R3_VERSION,
        spaces: { contractVersion: '1', personalProductSpaceId: PERSONAL_ID, productSpaces: [] },
        enterpriseSummaries: [],
      }),
      myAppsList: (...args: unknown[]) => myAppsList(...(args as [])),
      productSpaceResolveLaunch: (...args: unknown[]) => resolveLaunchRpcSpy(...(args as [])),
    },
  })
  appCatalogHook = signedOutCatalogHook()
  await i18n.changeLanguage('en')
})

afterEach(cleanup)

describe('U4 默认视图：应用图标条', () => {
  it('strip 渲染契约：空间应用在前、「我的」分组（本机→空间保存行）在后，名称两行截断，testid 契约', async () => {
    installedApps = [{ id: 'gen-ui-app-strip-local', name: 'Local Canvas' }]
    myAppsList.mockImplementation(async (scope: { productSpaceId: string }) => ({
      contractVersion: MYAPPS_CONTRACT,
      productSpaceId: scope.productSpaceId,
      apps: [myAppRow('app-1', 'Saved App')],
    }))
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith([workApp('shared-1', 'Shared App', 0)]))
    render(homeTree(enterpriseSpace()))

    await waitFor(() => expect(screen.getByTestId('home-apps-strip-item-shared-1')).toBeTruthy())
    await waitFor(() => expect(screen.getByTestId('home-apps-strip-item-app-1')).toBeTruthy())

    // Header: title (long-standing home-apps-title marker) + hint + openAll.
    expect(screen.getByTestId('home-apps-title').textContent).toBe(i18n.t('home.apps.sectionTitle'))
    expect(screen.getByTestId('home-apps-strip').textContent).toContain(i18n.t('home.apps.sectionHint'))
    expect(screen.getByTestId('home-apps-open-all').textContent).toContain(i18n.t('home.apps.openAll'))

    // Order inside the strip: space app FIRST, then the「我的」group label
    // with the device-local row and the space-saved row behind it.
    const [spaceItem, mineLabel, localItem, savedItem] = testidOrder([
      'home-apps-strip-item-shared-1',
      'home-apps-strip-mine-label',
      'home-apps-strip-item-gen-ui-app-strip-local',
      'home-apps-strip-item-app-1',
    ])
    expect(spaceItem).toBeLessThan(mineLabel)
    expect(mineLabel).toBeLessThan(localItem)
    expect(localItem).toBeLessThan(savedItem)
    expect(screen.getByTestId('home-apps-strip-mine-label').textContent).toBe(i18n.t('home.apps.mineGroup'))

    // Name truncation contract: every strip label clamps to TWO lines.
    for (const testid of ['home-apps-strip-item-shared-1', 'home-apps-strip-item-gen-ui-app-strip-local', 'home-apps-strip-item-app-1']) {
      const label = screen.getByTestId(testid).querySelector('.line-clamp-2')
      expect(label).toBeTruthy()
    }

    // The default view keeps the directory surfaces out of the page.
    expect(screen.queryByTestId('home-directory-toolbar')).toBeNull()
    expect(screen.queryByTestId('home-directory-app')).toBeNull()
    expect(screen.queryByTestId('home-my-apps')).toBeNull()
  })

  it('点击图标=沿用既有打开动作：空间应用走 resolve-launch；本机走 openApp；空间保存行走 member-app id RPC', async () => {
    installedApps = [{ id: 'gen-ui-app-strip-local', name: 'Local Canvas' }]
    myAppsList.mockImplementation(async (scope: { productSpaceId: string }) => ({
      contractVersion: MYAPPS_CONTRACT,
      productSpaceId: scope.productSpaceId,
      apps: [myAppRow('app-1', 'Saved App')],
    }))
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith([workApp('shared-1', 'Shared App', 0)]))
    render(homeTree(enterpriseSpace()))
    await waitFor(() => expect(screen.getByTestId('home-apps-strip-item-shared-1')).toBeTruthy())

    // Shared row: the SAME trusted open flow as the grid card.
    fireEvent.click(screen.getByTestId('home-apps-strip-item-shared-1'))
    await waitFor(() => {
      expect(resolveLaunchSpy).toHaveBeenCalledWith(expect.objectContaining({ id: 'shared-1' }))
    })

    // Device-local row: the SAME TabShell path the merged grid uses.
    fireEvent.click(screen.getByTestId('home-apps-strip-item-gen-ui-app-strip-local'))
    await waitFor(() => {
      expect(openApp).toHaveBeenCalledWith(expect.objectContaining({ id: 'gen-ui-app-strip-local' }))
    })

    // Space-saved row: resolve-launch keyed on the member-app id DIRECTLY.
    fireEvent.click(screen.getByTestId('home-apps-strip-item-app-1'))
    await waitFor(() => {
      expect(resolveLaunchRpcSpy).toHaveBeenCalledWith(ORG_ID, 'app-1')
    })
  })

  it('openAll 展开完整目录（工具栏/网格/我的应用出现）；collapseAll 切回且搜索词保留', async () => {
    myAppsList.mockImplementation(async (scope: { productSpaceId: string }) => ({
      contractVersion: MYAPPS_CONTRACT,
      productSpaceId: scope.productSpaceId,
      apps: [myAppRow('app-1', 'Saved App')],
    }))
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith([workApp('shared-1', 'Shared App', 0)]))
    render(homeTree(enterpriseSpace()))
    await waitFor(() => expect(screen.getByTestId('home-apps-strip-item-shared-1')).toBeTruthy())

    await expandAppsDirectory()
    expect(screen.getByTestId('home-all-apps-title').textContent).toBe(i18n.t('home.allApps.title'))
    expect(screen.getByTestId('home-apps-collapse').textContent).toBe(i18n.t('home.apps.collapseAll'))
    expect(screen.getByTestId('home-directory-toolbar')).toBeTruthy()
    expect(screen.getByTestId('home-directory-app')).toBeTruthy()
    expect(screen.getByTestId('home-my-apps')).toBeTruthy()
    expect(screen.queryByTestId('home-apps-strip')).toBeNull()

    // Search in the expanded view, then collapse: the strip returns and the
    // directory surfaces leave WITH it.
    fireEvent.change(screen.getByTestId('home-directory-search'), { target: { value: 'zzz-none' } })
    await waitFor(() => expect(screen.getByTestId('home-directory-no-match')).toBeTruthy())
    fireEvent.click(screen.getByTestId('home-apps-collapse'))
    await waitFor(() => expect(screen.getByTestId('home-apps-strip-item-shared-1')).toBeTruthy())
    expect(screen.queryByTestId('home-directory-toolbar')).toBeNull()
    expect(screen.queryByTestId('home-directory-app')).toBeNull()

    // Re-expanding keeps the search term (collapse never resets the state).
    await expandAppsDirectory()
    expect((screen.getByTestId('home-directory-search') as HTMLInputElement).value).toBe('zzz-none')
  })

  it('stripEmpty：两类应用都空时显示（企业空间文案）', async () => {
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith([]))
    render(homeTree(enterpriseSpace()))
    const empty = await screen.findByTestId('home-apps-strip-empty')
    expect(empty.textContent).toBe(i18n.t('home.apps.stripEmpty'))
    // No strip content and no openAll while nothing exists.
    expect(screen.queryByTestId('home-apps-open-all')).toBeNull()
    expect(screen.queryByTestId('home-apps-strip-item-shared-1')).toBeNull()
  })

  it('stripEmpty：个人空间同 face', async () => {
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith([], { organizationId: PERSONAL_ID }))
    render(homeTree(personalSpace()))
    const empty = await screen.findByTestId('home-apps-strip-empty')
    expect(empty.textContent).toBe(i18n.t('home.apps.stripEmpty'))
    expect(screen.queryByTestId('home-apps-open-all')).toBeNull()
  })

  it('横幅激活时不渲染 stripEmpty：offline 横幅照常出现在图标条上方，缓存行仍入条', async () => {
    const app = workApp('offline-1', 'Offline App', 0)
    appCatalogHook = hookWithCatalog(
      enterpriseCatalogWith([app]),
      {},
      { accessMode: 'offline' },
    )
    render(homeTree(enterpriseSpace()))
    await waitFor(() => expect(screen.getByTestId('home-directory-offline-banner')).toBeTruthy())
    expect(screen.getByTestId('home-apps-strip-item-offline-1')).toBeTruthy()
    expect(screen.queryByTestId('home-apps-strip-empty')).toBeNull()
    // Banner sits ABOVE the strip.
    const [banner, strip] = testidOrder(['home-directory-offline-banner', 'home-apps-strip'])
    expect(banner).toBeLessThan(strip)
  })

  it('个人空间 strip 只有「我的」分组（空间应用组不渲染）', async () => {
    installedApps = [{ id: 'gen-ui-app-strip-local', name: 'Local Canvas' }]
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith([
      workApp('shared-1', 'Shared App', 0, {
        organizationId: PERSONAL_ID,
        catalogSources: [{ kind: 'polo', name: 'Polo' }],
      }),
    ], { organizationId: PERSONAL_ID }))
    render(homeTree(personalSpace()))
    await waitFor(() => expect(screen.getByTestId('home-apps-strip-item-gen-ui-app-strip-local')).toBeTruthy())
    expect(screen.getByTestId('home-apps-strip-mine-label')).toBeTruthy()
    expect(screen.queryByTestId('home-apps-strip-item-shared-1')).toBeNull()
    // The directory still exists →「全部应用」shows.
    expect(screen.getByTestId('home-apps-open-all')).toBeTruthy()
  })
})

describe('POO-430 U5 — 默认视图：目录 loading/失败面可达（P4）', () => {
  it('目录 loading：显示 loading 瓦片，不渲染 strip 与 stripEmpty', async () => {
    appCatalogHook = hookWithCatalog(
      enterpriseCatalogWith([]),
      {},
      { catalog: null, loading: true },
    )
    render(homeTree(enterpriseSpace()))

    // The honest loading face is REACHABLE in the default view now (U4 kept
    // it in the expanded grid only).
    await waitFor(() => expect(screen.getByTestId('home-directory-loading')).toBeTruthy())
    // No strip at all (header included) and certainly no empty claim — a
    // loading directory must never read as 「还没有应用」.
    expect(screen.queryByTestId('home-apps-strip')).toBeNull()
    expect(screen.queryByTestId('home-apps-strip-empty')).toBeNull()
    expect(screen.queryByTestId('home-apps-open-all')).toBeNull()
  })

  it('目录失败（无缓存）：失败瓦片与重试可达，不渲染 strip 与 stripEmpty；重试走 catalog.sync(true)', async () => {
    const syncSpy = jest.fn(async () => {})
    appCatalogHook = hookWithCatalog(
      enterpriseCatalogWith([]),
      { sync: syncSpy },
      { catalog: null, loading: false, errorCode: 'request_failed' },
    )
    render(homeTree(enterpriseSpace()))

    const failed = await waitFor(() => screen.getByTestId('home-directory-load-failed'))
    expect(failed.textContent).toContain(i18n.t('homeApps.allApps.loadFailed'))
    // The retry button is reachable and drives the SAME explicit sync(true)
    // — a failure never auto-executes.
    const retry = within(failed).getByText(i18n.t('homeApps.actions.tryAgain'))
    fireEvent.click(retry)
    await waitFor(() => expect(syncSpy).toHaveBeenCalledWith(true))
    // No strip (no「全部应用」link over an unverified directory) and no
    // empty claim over a failure.
    expect(screen.queryByTestId('home-apps-strip')).toBeNull()
    expect(screen.queryByTestId('home-apps-strip-empty')).toBeNull()
  })

  it('展开视图回归：先展开再目录失败（模拟 scope 切换的 uncached 失败）时，失败瓦片仍在展开网格原位置', async () => {
    // Production-reachable path for an expanded grid face: the user expands
    // while healthy, then the directory degrades to an UNCACHED failure (the
    // scope-switch reset does exactly this: catalog→null + error). The
    // expanded grid keeps its pre-U4 load-failed tile in place.
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith([workApp('shared-1', 'Shared App', 0)]))
    const view = render(homeTree(enterpriseSpace()))
    await waitFor(() => expect(screen.getByTestId('home-apps-strip-item-shared-1')).toBeTruthy())
    await expandAppsDirectory()

    // The directory dies with NO cache while expanded.
    appCatalogHook = hookWithCatalog(
      enterpriseCatalogWith([]),
      {},
      { catalog: null, loading: false, errorCode: 'request_failed' },
    )
    // A FRESH element on rerender (React bails out on an identical element
    // object) so the swapped hook actually re-projects.
    view.rerender(homeTree(enterpriseSpace()))
    await waitFor(() => expect(screen.getByTestId('home-directory-load-failed')).toBeTruthy())
    // The expanded chrome around the face stays mounted.
    expect(screen.getByTestId('home-all-apps-title')).toBeTruthy()
  })
})

describe('POO-430 Fix-B（审查修复）— strip 不可用观感 + 「我的」首字母一致', () => {
  it('blocked 应用条目带 aria-disabled=true、title=现有不可用原因文案与禁用观感；点击仍走现有 toast 门（不 launch）', async () => {
    // availability 'unavailable' → the directory row launchBlocked (the same
    // lib/home-app-directory fact the expanded grid's reason line reads).
    const blocked = workApp('blocked-strip-1', 'Blocked App', 0, { availability: 'unavailable' })
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith([blocked]))
    render(homeTree(enterpriseSpace()))
    await waitFor(() => expect(screen.getByTestId('home-apps-strip-item-blocked-strip-1')).toBeTruthy())

    const item = screen.getByTestId('home-apps-strip-item-blocked-strip-1')
    expect(item.getAttribute('aria-disabled')).toBe('true')
    expect(item.getAttribute('title')).toBe(i18n.t('homeApps.errors.unavailable'))
    expect(item.className).toContain('opacity-60')
    expect(item.className).toContain('cursor-default')

    // The click path is UNCHANGED: the open handler's gate still toasts and
    // never launches (no resolve-launch call).
    fireEvent.click(item)
    await waitFor(() => expect(toastErrorSpy).toHaveBeenCalledTimes(1))
    expect(resolveLaunchSpy).not.toHaveBeenCalled()
  })

  it('非 ready 相位：空间行与空间保存行同样禁用观感（title=offline 文案），本机行不受相位约束（POO-340 承诺）', async () => {
    const app = workApp('offline-strip-2', 'Offline App', 0)
    myAppsList.mockImplementation(async (scope: { productSpaceId: string }) => ({
      contractVersion: MYAPPS_CONTRACT,
      productSpaceId: scope.productSpaceId,
      apps: [myAppRow('app-offline-strip', 'Saved App')],
    }))
    installedApps = [{ id: 'gen-ui-app-local-phase', name: 'Local Canvas' }]
    appCatalogHook = hookWithCatalog(
      enterpriseCatalogWith([app]),
      {},
      { accessMode: 'offline' },
    )
    render(homeTree(enterpriseSpace()))
    await waitFor(() => expect(screen.getByTestId('home-directory-offline-banner')).toBeTruthy())

    const offlineTitle = i18n.t('homeApps.organization.offlineWarning')
    const spaceItem = screen.getByTestId('home-apps-strip-item-offline-strip-2')
    expect(spaceItem.getAttribute('aria-disabled')).toBe('true')
    expect(spaceItem.getAttribute('title')).toBe(offlineTitle)
    // The space-saved row loads asynchronously (myapps:list) — wait for it.
    await waitFor(() => expect(screen.getByTestId('home-apps-strip-item-app-offline-strip')).toBeTruthy())
    const savedItem = screen.getByTestId('home-apps-strip-item-app-offline-strip')
    expect(savedItem.getAttribute('aria-disabled')).toBe('true')
    expect(savedItem.getAttribute('title')).toBe(offlineTitle)
    // The device-local row stays plainly openable: a device fact independent
    // of the space catalog (the POO-340 signed-out promise).
    const localItem = screen.getByTestId('home-apps-strip-item-gen-ui-app-local-phase')
    expect(localItem.getAttribute('aria-disabled')).toBeNull()
    expect(localItem.getAttribute('title')).toBeNull()

    fireEvent.click(spaceItem)
    await waitFor(() => expect(toastErrorSpy).toHaveBeenCalledTimes(1))
  })

  it('「我的」分组首字母走共享 tileInitialForName 规则（小写拉丁名得到大写 tile）', async () => {
    myAppsList.mockImplementation(async (scope: { productSpaceId: string }) => ({
      contractVersion: MYAPPS_CONTRACT,
      productSpaceId: scope.productSpaceId,
      apps: [myAppRow('app-lower', 'notes app')],
    }))
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith([]))
    render(homeTree(enterpriseSpace()))
    await waitFor(() => expect(screen.getByTestId('home-apps-strip-item-app-lower')).toBeTruthy())
    // The strip item's tile: the accent-soft span wrapping the letter span.
    const letter = screen.getByTestId('home-apps-strip-item-app-lower')
      .querySelector('.text-\\[17px\\]')
    expect(letter?.textContent).toBe('N')
  })
})

describe('U4 展开视图回归：确认对话框', () => {
  it('发布/删除确认对话框在展开态可开（取消不落地）', async () => {
    myAppsList.mockImplementation(async (scope: { productSpaceId: string }) => ({
      contractVersion: MYAPPS_CONTRACT,
      productSpaceId: scope.productSpaceId,
      apps: [
        myAppRow('app-1', 'Canvas One', { publishedEntryId: 'catalog-entry-pub' }),
        myAppRow('app-2', 'Canvas Two'),
      ],
    }))
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith([workApp('shared-1', 'Shared App', 0)]))
    render(homeTree(enterpriseSpace()))
    await expandAppsDirectory()
    await waitFor(() => expect(screen.getAllByTestId('home-myapp-card')).toHaveLength(2))

    // Publish confirm: staged on the row action, dismissed without RPC.
    fireEvent.click(screen.getByTestId('home-myapp-publish-app-2'))
    expect(screen.getByTestId('home-myapp-publish-confirm-title').textContent).toContain('Canvas Two')
    fireEvent.click(screen.getByTestId('home-myapp-publish-confirm-cancel'))
    await waitFor(() => {
      if (screen.queryByTestId('home-myapp-publish-confirm-title')) throw new Error('dialog not closed')
    })

    // Delete confirm: same expanded-view posture.
    fireEvent.click(screen.getByTestId('home-myapp-delete-app-2'))
    expect(screen.getByTestId('home-myapp-delete-confirm-title').textContent).toContain('Canvas Two')
    fireEvent.click(screen.getByTestId('home-myapp-delete-confirm-cancel'))
    await waitFor(() => {
      if (screen.queryByTestId('home-myapp-delete-confirm-title')) throw new Error('dialog not closed')
    })
  })

  it('卸载确认对话框在展开态可开（已安装的目录行携带卸载入口）', async () => {
    const installed = workApp('uninstall-1', 'Installed App', 0)
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith([installed]), {
      getInstallState: (target: CatalogApp) => target.id === 'uninstall-1'
        ? {
            app: {
              accountId: ACCOUNT_ID,
              productSpaceId: ORG_ID,
              catalogRevision: 'rev-1',
              catalogEntryId: installed.catalogEntryId!,
              artifactInstanceId: installed.artifactInstanceId!,
              versionId: 'version-1',
              version: '1.0.0',
            },
            state: 'installed' as const,
            currentVersion: '1.0.0',
          }
        : undefined,
    })
    render(homeTree(enterpriseSpace()))
    await expandAppsDirectory()
    await waitFor(() => expect(screen.getByTestId('home-directory-app')).toBeTruthy())
    fireEvent.click(screen.getByTestId(`home-directory-uninstall-${dirKeyFor(installed)}`))
    const dialog = await waitFor(() => {
      const node = screen.getByRole('dialog')
      if (!node) throw new Error('uninstall dialog pending')
      return node
    })
    expect(dialog.textContent).toContain(i18n.t('homeApps.uninstall.title', { name: 'Installed App' }))
    // Cancel stages nothing.
    fireEvent.click(within(dialog).getByText(i18n.t('common.cancel')))
    await waitFor(() => {
      if (screen.queryByRole('dialog')) throw new Error('dialog not closed')
    })
  })
})

describe('POO-430 Fix-A（审查修复）— 默认视图四条死路的出口', () => {
  it('(a) 全部应用被本机隐藏 →「全部应用」链接仍在，展开见恢复区且可恢复', async () => {
    const app = workApp('hidden-1', 'Hidden App', 0)
    // The device preference is seeded BEFORE the mount (the same context key
    // the page derives from the committed space).
    hideHomeApp(
      createHomeQuickAccessContextKey(createProductSpaceContextKey(ACCOUNT_ID, ORG_ID)),
      dirKeyFor(app),
    )
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith([app]))
    render(homeTree(enterpriseSpace()))
    await waitFor(() => expect(screen.getByTestId('home-apps-title')).toBeTruthy())

    // The strip itself is empty (every row hidden), the honest strip-empty
    // claim does NOT fire (the directory is ready, not verified-empty) — but
    // the door to the restore section STAYS.
    expect(screen.queryByTestId('home-apps-strip-item-hidden-1')).toBeNull()
    expect(screen.queryByTestId('home-apps-strip-empty')).toBeNull()
    const openAll = await waitFor(() => screen.getByTestId('home-apps-open-all'))
    fireEvent.click(openAll)

    // The expanded view carries the in-page restore section.
    const hiddenSection = await waitFor(() => screen.getByTestId('home-directory-hidden-section'))
    expect(hiddenSection.textContent).toContain('Hidden App')
    const restore = screen.getByTestId(`home-directory-hidden-restore-${dirKeyFor(app)}`)
    fireEvent.click(restore)
    // Restored → the row is back in the grid (the preference write re-derives).
    await waitFor(() => expect(screen.getByTestId('home-directory-app')).toBeTruthy())
    expect(screen.queryByTestId('home-directory-hidden-section')).toBeNull()
  })

  it('(b) 目录被整体拒绝（rejected）→ 链接在，展开见拒绝面 + 重试走 sync(true)', async () => {
    // Every catalog row fails its source proof → the projection drops all
    // rows (phase 'empty' + rejections) — the H1 reviewer contract's
    // "rejected, NOT a vacuum" shape.
    const syncSpy = jest.fn(async () => {})
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith([
      workApp('rejected-1', 'Rejected App', 0, { catalogSources: [] }),
    ]), { sync: syncSpy })
    render(homeTree(enterpriseSpace()))
    await waitFor(() => expect(screen.getByTestId('home-apps-title')).toBeTruthy())

    // No strip content, no strip-empty claim (a rejected directory never
    // reads as verified-empty), but the link to the rejected face exists.
    expect(screen.queryByTestId('home-apps-strip-empty')).toBeNull()
    expect(screen.queryByTestId('home-apps-strip-item-rejected-1')).toBeNull()
    const openAll = await waitFor(() => screen.getByTestId('home-apps-open-all'))
    fireEvent.click(openAll)

    const rejected = await waitFor(() => screen.getByTestId('home-directory-rejected'))
    expect(rejected.textContent).toContain(i18n.t('poo70.h3.home.rejectedTitle'))
    expect(syncSpy).not.toHaveBeenCalled()
    fireEvent.click(within(rejected).getByText(i18n.t('homeApps.actions.tryAgain')))
    await waitFor(() => expect(syncSpy).toHaveBeenCalledWith(true))
  })

  it('(c) 空目录 + 我的应用加载失败 → 链接在，展开见 myApps 错误面 + 重试', async () => {
    myAppsList.mockImplementation(async () => {
      throw new Error('myapps_service_unavailable')
    })
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith([]))
    render(homeTree(enterpriseSpace()))
    await waitFor(() => expect(screen.getByTestId('home-apps-title')).toBeTruthy())

    // The directory is verifiably empty but the 我的应用 load FAILED — no
    // strip-empty claim over a failed partition, and the door stays open.
    await waitFor(() => expect(screen.getByTestId('home-apps-open-all')).toBeTruthy())
    expect(screen.queryByTestId('home-apps-strip-empty')).toBeNull()
    fireEvent.click(screen.getByTestId('home-apps-open-all'))

    // The expanded view carries the partition's own error face + retry.
    const errorFace = await waitFor(() => screen.getByTestId('home-my-apps-error'))
    expect(errorFace.textContent).toContain(i18n.t('poo205.myApps.loadFailed'))
    const listCallsBefore = myAppsList.mock.calls.length
    fireEvent.click(within(errorFace).getByText(i18n.t('homeApps.actions.tryAgain')))
    await waitFor(() => expect(myAppsList.mock.calls.length).toBeGreaterThan(listCallsBefore))
  })

  it('(d) signed-out（productSpace=null）+ 本机应用 → strip 渲染「我的」分组、点击可打开', async () => {
    installedApps = [{ id: 'gen-ui-app-signout', name: 'Signed Out Canvas' }]
    appCatalogHook = signedOutCatalogHook()
    render(signedOutHomeTree())
    await waitFor(() => expect(screen.getByTestId('home-apps-title')).toBeTruthy())

    // The strip is alive WITHOUT any space catalog: the「我的」group carries
    // the device-local row (the POO-340 promise — signed-out homes keep
    // their local re-open entry); the space group is naturally empty.
    expect(screen.getByTestId('home-apps-strip-mine-label').textContent).toBe(i18n.t('home.apps.mineGroup'))
    expect(screen.getByTestId('home-apps-strip-item-gen-ui-app-signout')).toBeTruthy()
    expect(screen.getByTestId('home-apps-open-all')).toBeTruthy()
    expect(screen.queryByTestId('home-apps-strip-empty')).toBeNull()

    // The row opens through the SAME TabShell path.
    fireEvent.click(screen.getByTestId('home-apps-strip-item-gen-ui-app-signout'))
    await waitFor(() => {
      expect(openApp).toHaveBeenCalledWith(expect.objectContaining({ id: 'gen-ui-app-signout' }))
    })
  })
})
