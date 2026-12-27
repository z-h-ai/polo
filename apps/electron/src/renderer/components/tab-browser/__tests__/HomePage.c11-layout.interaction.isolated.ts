import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, type ReactElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type {
  AppCatalogCacheEntry,
  CatalogApp,
  DeniedAppCatalogSnapshot,
} from '@polo-ai/shared/admin'
import { createProductSpaceContextKey } from '@/lib/product-space-storage'
import { ProductSpaceProvider } from '@/context/ProductSpaceContext'

/**
 * POO-205 C11 (R15/R16) — the Home IA re-order, the partition-merged vacuum
 * and the manage-skills entry, isolated from the other HomePage suites:
 *
 * - IA order: projects → pinned canvas → Apps. POO-430 U4: the DEFAULT apps
 *   view is the icon strip (项目区 → 应用标题 → 图标条); the complete
 *   directory (title → toolbar → grid → My apps) expands in-home behind
 *   「全部应用」 and keeps the C11 order inside it — for BOTH space kinds.
 * - Empty-state merge: BOTH partitions verifiably empty → ONE vacuum face in
 *   the expanded directory (the default view speaks through the strip-empty
 *   face instead); partial vacua keep their own faces; a failing My apps
 *   read never merges.
 * - R16 (POO-245 HOME-UI-06): the manage-skills entry is HIDDEN by product
 *   decision — the header renders the title only; ProductSpaceSkillsDialog
 *   stays unmounted on the page.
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
const myAppsList = jest.fn()
const pmListProjects = jest.fn()
const productSpaceListSkills = jest.fn()
const getSkills = jest.fn(async () => [])

const ACCOUNT_ID = 'account-c11'
const ORG_ID = 'space-org-c11'
const PERSONAL_ID = 'space-personal-c11'
const WORKSPACE_ID = 'workspace-c11'
const R3_VERSION = 'poo196-client-enterprise-r3'
const MYAPPS_CONTRACT = 'poo205-contract-r1'

let appCatalogHook: any
let installedApps: Array<Record<string, unknown>> = []
/**
 * The AppShell surface is mocked so the dialog's useActiveWorkspace resolves
 * (a real provider is app-level). Since POO-205 C12 the 我的应用 partition
 * gates on the hook's COMMITTED scope — whose workspace leg comes from this
 * mock — so the shell value is ALWAYS present: without it `myApps.scope`
 * stays null and the partition (home-my-apps / home-myapp-card /
 * home-my-apps-empty) never mounts at all. The deliberate loading-not-merge
 * case keeps the same leg and simply never resolves `myAppsList`.
 */
let appShellAvailable = true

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
  useOptionalAppShellContext: () => (appShellAvailable
    ? { activeWorkspaceId: WORKSPACE_ID, workspaces: [{ id: WORKSPACE_ID }] }
    : null),
  useActiveWorkspace: () => ({ id: WORKSPACE_ID }),
}))

mock.module('sonner', () => ({
  toast: {
    error: (...args: unknown[]) => toastErrorSpy(...args),
    success: jest.fn(),
  },
}))

const {
  act,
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

function hookWithCatalog(
  catalog: AppCatalogCacheEntry | DeniedAppCatalogSnapshot,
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
        name: 'C11 组织',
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

/** One myapps:list row (C12: the partition renders the LIST rows directly —
 * each row IS a MyAppSummary, no catalog-row correlation anymore). */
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
    createdAt: '2026-11-09T00:00:00.000Z',
    updatedAt: '2026-11-09T00:00:00.000Z',
  }
}

/** A published member work as the Catalog carries it: a `self` source whose
 * catalogEntryId sits in the trusted memberCatalogEntryIds index — the
 * projection splits it out of the shared grid (it feeds the phase count and
 * the split-vacuum contract), while the partition's row renders from the
 * myapps:list wire. */
function memberDirectoryApp(): CatalogApp {
  return workApp('my-entry', '我的画布应用', 0, {
    catalogSources: [{ kind: 'self', name: 'self' }],
  })
}

function enterpriseSpace() {
  return {
    id: ORG_ID,
    kind: 'enterprise',
    enterpriseId: `ent-${ORG_ID}`,
    name: 'C11 组织',
    role: 'member',
    accessMode: 'active',
    payer: { kind: 'enterprise', enterpriseId: `ent-${ORG_ID}` },
  }
}

function personalSpace() {
  return {
    id: PERSONAL_ID,
    kind: 'personal',
    name: '我的个人空间',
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

/**
 * POO-430 U4: the complete directory (toolbar/grid/我的应用/merged faces)
 * renders only in the EXPANDED apps view. Expansion needs the「全部应用」
 * link, which exists only while the directory holds ANY app — the helpers
 * below seed a temporary app to expand with, then (optionally) install the
 * scenario under test by swapping the hook; the expansion is component
 * state and survives the swap.
 */

/** Renders and expands the apps directory in place (seeded strip app). */
async function renderExpandedHome(space: Record<string, unknown> = enterpriseSpace()) {
  installedApps = [{ id: 'gen-ui-app-expand-seed', name: 'Expand Seed' }]
  // POO-430 U5: the strip (and its「全部应用」link) only renders over a
  // HEALTHY directory — loading/failed now paint the shared phase face
  // instead. Seed a VERIFIED-EMPTY catalog OF THE MOUNTING SPACE so the
  // directory is healthy at mount (the U4-era stub never syncs and reads as
  // an endless loading); the scenario under test swaps the hook afterwards.
  appCatalogHook = hookWithCatalog(enterpriseCatalogWith([], {
    organizationId: (space as { id: string }).id,
  }))
  const view = render(homeTree(space))
  await waitFor(() => expect(screen.getByTestId('home-apps-open-all')).toBeTruthy())
  fireEvent.click(screen.getByTestId('home-apps-open-all'))
  await waitFor(() => expect(screen.getByTestId('home-all-apps-title')).toBeTruthy())
  return view
}

beforeEach(async () => {
  localStorage.clear()
  toastErrorSpy.mockClear()
  openApp.mockClear()
  storePublish.mockClear()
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
        contractVersion: R3_VERSION,
        spaces: { contractVersion: '1', personalProductSpaceId: PERSONAL_ID, productSpaces: [] },
        enterpriseSummaries: [],
      }),
      myAppsList: (...args: unknown[]) => myAppsList(...(args as [])),
      productSpaceListSkills: (...args: unknown[]) => productSpaceListSkills(...(args as [])),
      getSkills: (...args: unknown[]) => getSkills(...(args as [])),
    },
  })
  appCatalogHook = signedOutCatalogHook()
  await i18n.changeLanguage('en')
})

afterEach(cleanup)

describe('C11 IA 顺序 (R15 × POO-430 U4)', () => {
  it('enterprise 默认视图: 项目区 < 应用标题 < 图标行 + 我做的应用；展开后: 应用标题 < 共享网格 < 我做的应用（≤9 无工具栏；本机卡在网格首位，POO-538）', async () => {
    installedApps = [{ id: 'gen-ui-app-c11', name: 'C11 画布' }]
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith([workApp('shared-1', 'Shared App', 0)]))
    const view = render(homeTree(enterpriseSpace()))
    await waitFor(() => expect(screen.getByTestId('home-apps-strip-item-shared-1')).toBeTruthy())
    // Default view: the strip + the 我做的应用 section (the device-local
    // unpublished card) — the directory surfaces stay expanded-view content.
    expectOrdered(testidOrder([
      'home-projects',
      'home-apps-title',
      'home-apps-strip-item-connector',
      'home-apps-strip-item-shared-1',
      'home-my-apps',
    ]))
    expect(screen.queryByTestId('home-directory-toolbar')).toBeNull()
    expect(screen.queryByTestId('home-directory-app')).toBeNull()

    // Expand (全部应用): the complete directory keeps the C11 order — with
    // ≤9 apps NO toolbar renders (S-03).
    fireEvent.click(screen.getByTestId('home-apps-open-all'))
    await waitFor(() => expect(screen.getByTestId('home-directory-app')).toBeTruthy())
    expectOrdered(testidOrder([
      'home-projects',
      'home-all-apps-title',
      'home-directory-app',
      'home-my-apps',
    ]))
    // 「我做的应用」在共享网格之后（C11 顺序保留）。
    const [gridRow, myApps] = testidOrder([
      'home-directory-app',
      'home-my-apps',
    ])
    expect(gridRow).toBeLessThan(myApps)
    // POO-340: the device-local card renders INSIDE the 我做的应用 grid —
    // a DESCENDANT of the grid, not merely present somewhere on the page.
    const localCard = screen.getByTestId('home-myapp-local-gen-ui-app-c11')
    expect(localCard).toBeTruthy()
    expect(localCard.closest('[data-testid="home-myapp-grid"]')).toBeTruthy()
    // Collapsing back to the strip keeps the default view (and the expanded
    // surfaces leave with it).
    fireEvent.click(screen.getByTestId('home-apps-collapse'))
    await waitFor(() => expect(screen.getByTestId('home-apps-strip-item-shared-1')).toBeTruthy())
    expect(screen.queryByTestId('home-directory-toolbar')).toBeNull()
    expect(view).toBeTruthy()
  })

  it('personal (POO-269 D12) 默认视图: hero < 项目区 < 应用标题 < 图标行（连接器+打得开的空间应用）；本机行在「我做的应用」；展开后 hero < 项目区 < 应用标题 < 共享网格 < 我做的应用（POO-538）', async () => {
    installedApps = [{ id: 'gen-ui-app-c11', name: 'C11 画布' }]
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith([
      // The row must carry the PERSONAL space id — a row addressed to another
      // space is refused wholesale (foreign_space_scope) and renders nothing.
      workApp('shared-1', 'Shared App', 0, {
        organizationId: PERSONAL_ID,
        catalogSources: [{ kind: 'polo', name: 'Polo' }],
      }),
    ], { organizationId: PERSONAL_ID }))
    render(homeTree(personalSpace()))
    await waitFor(() => expect(screen.getByTestId('home-apps-strip-item-shared-1')).toBeTruthy())
    // POO-269 UI-2b (D12, Q1 定案 A): the personal home renders the projects
    // section too. POO-538 (D4): the strip carries the LAUNCHABLE rows — the
    // connector first, then the space row; the device-local (unpublished)
    // row lives in 我做的应用 below (Q10-B).
    expect(screen.getByTestId('home-projects')).toBeTruthy()
    expectOrdered(testidOrder([
      'home-quick-access-section',
      'home-projects',
      'home-apps-title',
      'home-apps-strip-item-connector',
      'home-apps-strip-item-shared-1',
    ]))
    expect(screen.queryByTestId('home-apps-strip-item-gen-ui-app-c11')).toBeNull()
    expect(screen.queryByTestId('home-apps-strip-mine-label')).toBeNull()

    fireEvent.click(screen.getByTestId('home-apps-open-all'))
    await waitFor(() => expect(screen.getByTestId('home-directory-app')).toBeTruthy())
    expectOrdered(testidOrder([
      'home-quick-access-section',
      'home-projects',
      'home-all-apps-title',
      'home-directory-app',
      'home-my-apps',
    ]))
    // POO-340 (review 2f, mirror of the enterprise case): the device-local
    // card renders INSIDE the 我做的应用 grid.
    const localCard = screen.getByTestId('home-myapp-local-gen-ui-app-c11')
    expect(localCard).toBeTruthy()
    expect(localCard.closest('[data-testid="home-myapp-grid"]')).toBeTruthy()
  })

  it('我做的应用卡渲染在共享网格之后（展开视图：网格行 → myapp 卡；≤9 无工具栏）', async () => {
    // C12 (R14): the section's rows come from the myapps:list wire — the
    // catalog holds only the shared row, the list supplies the member row.
    myAppsList.mockImplementation(async (scope: { productSpaceId: string }) => ({
      contractVersion: MYAPPS_CONTRACT,
      productSpaceId: scope.productSpaceId,
      apps: [myAppRow('my-app-1', '我的画布应用')],
    }))
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith([
      workApp('shared-1', 'Shared App', 0),
    ]))
    render(homeTree(enterpriseSpace()))
    await waitFor(() => expect(screen.getByTestId('home-apps-open-all')).toBeTruthy())
    fireEvent.click(screen.getByTestId('home-apps-open-all'))
    await waitFor(() => expect(screen.getByTestId('home-myapp-card-my-app-1')).toBeTruthy())
    expectOrdered(testidOrder([
      'home-all-apps-title',
      'home-directory-app',
      'home-my-apps-title',
      'home-myapp-card-my-app-1',
    ]))
  })
})

describe('C11 空态合并 (R15 × POO-430 U4)', () => {
  it('两类应用都空 → 默认视图 stripEmpty；展开视图中只渲染一个合并空态（企业文案），我的应用空态被抑制', async () => {
    const view = await renderExpandedHome()
    // Swap the scenario in: BOTH partitions verifiably empty (the seed strip
    // app leaves with the installedApps reset).
    act(() => {
      installedApps = []
      appCatalogHook = hookWithCatalog(enterpriseCatalogWith([]))
      view.rerender(homeTree(enterpriseSpace()))
    })
    // Expanded: the merged face keeps the merged copy.
    const face = await screen.findByTestId('home-directory-empty-enterprise')
    expect(face.textContent).toContain('and you have not saved any apps of your own')
    // 合并前的共享目录专属文案不得作为该空态出现。
    expect(face.textContent).not.toContain('They will appear here once an admin distributes them.')
    expect(screen.queryByTestId('home-my-apps-empty')).toBeNull()
    expect(screen.queryByTestId('home-directory-shared-empty')).toBeNull()
    // Collapse back (the link is gone now — the directory holds no app; the
    // collapse link itself stays): the strip-empty face speaks for BOTH
    // partitions in the default view.
    fireEvent.click(screen.getByTestId('home-apps-collapse'))
    await waitFor(() => expect(screen.getByTestId('home-apps-strip-empty')).toBeTruthy())
    expect(screen.queryByTestId('home-directory-empty-enterprise')).toBeNull()
  })

  it('POO-340 (review 2d): 本机应用在场时合并空态绝不渲染 — 共享目录空、零空间行、一个本机应用', async () => {
    // bothPartitionsEmpty must be FALSE while a device-local card exists: the
    // section has real rows, so the merged vacuum text stays ABSENT (the
    // directory face degrades to its pre-merge copy) and the card renders in
    // 我做的应用. POO-538: the strip carries the connector only (the
    // unpublished row lives in the section, not the strip).
    installedApps = [{ id: 'gen-ui-app-c11', name: 'C11 画布' }]
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith([]))
    render(homeTree(enterpriseSpace()))
    await waitFor(() => expect(screen.getByTestId('home-apps-strip-item-connector')).toBeTruthy())
    expect(screen.queryByTestId('home-apps-strip-empty')).toBeNull()
    fireEvent.click(screen.getByTestId('home-apps-open-all'))
    const face = await screen.findByTestId('home-directory-empty-enterprise')
    expect(face.textContent).not.toContain('and you have not saved any apps of your own')
    expect(face.textContent).toContain('They will appear here once an admin distributes them.')
    expect(screen.getByTestId('home-myapp-local-gen-ui-app-c11')).toBeTruthy()
    expect(screen.queryByTestId('home-my-apps-empty')).toBeNull()
  })

  it('个人空间合并空态保留个人 face 与合并后的个人文案', async () => {
    const view = await renderExpandedHome(personalSpace())
    act(() => {
      installedApps = []
      appCatalogHook = hookWithCatalog(enterpriseCatalogWith([], { organizationId: PERSONAL_ID }))
      view.rerender(homeTree(personalSpace()))
    })
    const face = await screen.findByTestId('home-directory-empty-personal')
    // POO-538: the merged personal copy drops the retired per-card action
    // names (Q4-A removed the two-step save) — ask AI, save, it shows here.
    expect(face.textContent).toContain(
      'ask the AI to build one in a conversation — it shows up here once saved',
    )
    expect(screen.queryByTestId('home-my-apps-empty')).toBeNull()
    expect(screen.queryByTestId('home-directory-empty-enterprise')).toBeNull()
  })

  it('仅共享目录为空而我的应用有行：共享空态 face + 我做的应用卡，不合并', async () => {
    // C12 state shape: the section's ROW renders from the myapps:list wire,
    // while the published member Catalog entry (split by the trusted
    // memberCatalogEntryIds index) keeps the projection phase at 'ready' —
    // a space holding only member rows is READY, so the shared grid shows
    // its own split vacuum instead of the merged page vacuum.
    myAppsList.mockImplementation(async (scope: { productSpaceId: string }) => ({
      contractVersion: MYAPPS_CONTRACT,
      productSpaceId: scope.productSpaceId,
      apps: [myAppRow('my-app-1', '我的画布应用')],
    }))
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith([
      memberDirectoryApp(),
    ]), {}, { memberCatalogEntryIds: { 'my-entry': {} } })
    render(homeTree(enterpriseSpace()))
    await waitFor(() => expect(screen.getByTestId('home-apps-open-all')).toBeTruthy())
    fireEvent.click(screen.getByTestId('home-apps-open-all'))
    await waitFor(() => expect(screen.getByTestId('home-myapp-card-my-app-1')).toBeTruthy())
    expect(screen.getByTestId('home-directory-shared-empty')).toBeTruthy()
    expect(screen.queryByTestId('home-directory-empty-enterprise')).toBeNull()
    expect(screen.queryByTestId('home-my-apps-empty')).toBeNull()
  })

  it('仅我的应用为空而共享网格有行：区块整体不出现（M-04），页面无我的应用空态', async () => {
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith([workApp('shared-1', 'Shared App', 0)]))
    render(homeTree(enterpriseSpace()))
    await waitFor(() => expect(screen.getByTestId('home-apps-open-all')).toBeTruthy())
    fireEvent.click(screen.getByTestId('home-apps-open-all'))
    await waitFor(() => expect(screen.getByTestId('home-directory-app')).toBeTruthy())
    // POO-538 (M-04): an empty section never renders — no header, no face.
    expect(screen.queryByTestId('home-my-apps')).toBeNull()
    expect(screen.queryByTestId('home-my-apps-empty')).toBeNull()
    expect(screen.queryByTestId('home-directory-empty-enterprise')).toBeNull()
    expect(screen.queryByTestId('home-directory-shared-empty')).toBeNull()
  })

  it('我的应用读取未完成绝不参与合并：分区自己的 loading face + 共享空态保留合并前文案', async () => {
    // A never-resolving myapps wire keeps the partition verifiably
    // NOT-empty-proof (loading=true → myAppsReady=false — the same branch
    // the error face takes), so the shared vacuum must keep the PRE-merge
    // copy while the section shows its own loading face. U4: the scenario
    // mounts expanded (seeded strip app swapped for the empty catalog).
    myAppsList.mockImplementation(() => new Promise(() => {}))
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith([workApp('expand-seed', 'Expand Seed', 0)]))
    const view = render(homeTree(enterpriseSpace()))
    await waitFor(() => expect(screen.getByTestId('home-apps-open-all')).toBeTruthy())
    fireEvent.click(screen.getByTestId('home-apps-open-all'))
    await waitFor(() => expect(screen.getByTestId('home-all-apps-title')).toBeTruthy())
    act(() => {
      appCatalogHook = hookWithCatalog(enterpriseCatalogWith([]))
      view.rerender(homeTree(enterpriseSpace()))
    })
    await screen.findByTestId('home-my-apps-loading')
    const face = screen.getByTestId('home-directory-empty-enterprise')
    expect(face.textContent).toContain('They will appear here once an admin distributes them.')
    expect(face.textContent).not.toContain('and you have not saved any apps of your own')
    expect(screen.queryByTestId('home-my-apps-empty')).toBeNull()
  })
})

describe('C11 R16 管理技能入口', () => {
  it('POO-245: 企业首页不再渲染管理技能入口（应用标题保留，对话框不挂载）', async () => {
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith([]))
    render(homeTree(enterpriseSpace()))
    // HOME-UI-06: the entry is gone; the「应用」header row survives.
    await screen.findByTestId('home-apps-title')
    expect(screen.queryByTestId('home-apps-manage-skills')).toBeNull()
    expect(screen.queryByText('Manage skills')).toBeNull()
    // The dialog never mounts — no open-time wire call, no skill copy.
    expect(screen.queryByText('No skills are available in this space.')).toBeNull()
    expect(productSpaceListSkills.mock.calls).toHaveLength(0)
  })

  it('个人首页不显示管理技能入口（R16 语境是企业首页）', async () => {
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith([], { organizationId: PERSONAL_ID }))
    render(homeTree(personalSpace()))
    await screen.findByTestId('home-apps-title')
    expect(screen.queryByTestId('home-apps-manage-skills')).toBeNull()
  })

  it('无已提交空间时 strip 行渲染两内置 tile（连接器+脑库）（POO-486/POO-562 常驻入口）', async () => {
    // Signed-out MemberCatalog hook (productSpace null): the page still needs
    // the ProductSpaceProvider mount (the launch-handoff hook requires it).
    // POO-486: the connector tile lives at the strip's head UNCONDITIONALLY —
    // the builtin's open door no longer dies with the committed space — so
    // the apps section (title + row) renders with ONLY the connector tile
    // (no space entries, no mine group); the manage-skills entry stays
    // absent.
    appCatalogHook = signedOutCatalogHook()
    const value = {
      accountId: ACCOUNT_ID,
      activeProductSpaceId: ORG_ID,
      activeProductSpace: enterpriseSpace(),
      productSpaces: [],
      allProductSpaces: [],
      personalProductSpaceId: PERSONAL_ID,
      productSpaceContextKey: createProductSpaceContextKey(ACCOUNT_ID, ORG_ID),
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
    render(createElement(
      ProductSpaceProvider,
      { value: value as never, children: createElement(
        I18nextProvider,
        { i18n },
        createElement(MemberCatalogProvider, null, createElement(HomePage)),
      ) },
    ))
    await waitFor(() => expect(screen.getByTestId('home-app-hub')).toBeTruthy())
    expect(screen.getByTestId('home-apps-title')).toBeTruthy()
    expect(screen.queryByTestId('home-apps-manage-skills')).toBeNull()
    // The row renders with ONLY the two 常驻 builtin tiles (POO-486 connector
    // at the strip head + POO-562 brain library; no space apps without a
    // committed space).
    const stripItems = screen.queryAllByTestId(/^home-apps-strip-item-/)
    expect(stripItems).toHaveLength(2)
    expect(stripItems[0].getAttribute('data-testid')).toBe('home-apps-strip-item-connector')
    expect(stripItems[1].getAttribute('data-testid')).toBe('home-apps-strip-item-brain-library')
  })
})

describe('C11 设计系统统一', () => {
  it('创建项目按钮对齐 client-workbench 主按钮规格（POO-430 U2 升至 min-h-38 / text-14；第 2 批起随规格收刻度为 rounded-lg）', async () => {
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith([]))
    render(homeTree(enterpriseSpace()))
    const create = await screen.findByTestId('home-project-create')
    expect(create.className).toContain('min-h-[38px]')
    expect(create.className).toContain('text-[14px]')
    expect(create.className).toContain('rounded-lg')
  })

  it('POO-245 HOME-UI-01: 创建项目按钮是 inline-flex 布局（图标与文字同行、垂直居中）', async () => {
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith([]))
    render(homeTree(enterpriseSpace()))
    const create = await screen.findByTestId('home-project-create')
    // preflight 的 svg{display:block} 会把 + 图标顶到上一行；布局腿必须由
    // 按钮自己的类名补上（共享常量 clientWorkbenchPrimaryClassName 不带它）。
    expect(create.className).toContain('inline-flex')
    expect(create.className).toContain('items-center')
    expect(create.className).toContain('justify-center')
    // 图标与文字仍在同一按钮内（「+」不顶到文案上一行）。
    const plus = create.querySelector('svg')
    expect(plus).toBeTruthy()
    expect(create.textContent).toContain(i18n.t('home.projects.create'))
  })
})
