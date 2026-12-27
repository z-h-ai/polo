import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, type ReactNode, type ReactElement } from 'react'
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
 * POO-538 — the home apps area's DEFAULT view (the icon strip) and the
 * in-home EXPANDED directory, isolated from the other HomePage suites:
 *
 * - Default view (D4): the strip caps at 9 rows TOTAL (the 常驻 residents —
 *   connector + POO-562 brain library — pinned FIRST in caller order, then
 *   the recently-used-first / name order; published own apps rank in the
 *   same run), no horizontal scroll, names clamped to two lines.
 *   Unpublished rows (device-local + space-saved) NEVER enter — they live
 *   in the 我做的应用 section below (D6). Unavailable rows are counted by
 *   the 「N 个应用已不可用 ›」 line instead (M11).
 * - Strip clicks reuse the established open actions (shared rows through
 *   the resolve-launch flow, the connector / brain library through TabShell
 *   openApp, own published rows through the member-app id resolve-launch
 *   RPC).
 * - 「全部应用」 expands the complete directory in place (S-07); the
 *   toolbar (search/source/sort) renders ONLY past 9 apps (S-03) and the
 *   collapse never resets the search/filter state.
 * - The honest strip-empty face replaces the merged vacuum in the default
 *   view, and never renders while a directory banner is active. POO-562 M4
 *   (S-09 contract change): the empty face keeps the TWO 常驻 builtin tiles
 *   below it — empty speaks for the space/own partitions only.
 * - The expanded grid carries the whole-card horizontal mid cards; a
 *   member's own published row carries the hover 「…」 (withdraw + delete,
 *   M15) and unavailable rows sit in the bottom single-column section with
 *   the 删除本机份 outlet (Q11-A rewording of the uninstall flow).
 * - POO-430 U5: the directory loading tile and the load-failed retry tile
 *   are reachable in the DEFAULT view (above the strip, which stays out
 *   entirely — an unverified directory never reads as strip-empty).
 * - POO-430 Fix-A: the escape hatches (all-hidden / rejected / myApps
 * -failed / signed-out with local rows) keep their doors.
 */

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

// The Radix dropdown primitives are inert stand-ins (the established
// interaction-harness trick, same as HomePage.card-menu): menu items render
// in the DOM without portals; the item mock wires onSelect→onClick so clicks
// exercise the REAL handlers. Every named binding is provided statically —
// workbench-controls pulls the two Content primitives eagerly.
mock.module('@/components/ui/dropdown-menu', () => ({
  DropdownMenu: (props: { children?: ReactNode }) => props.children,
  DropdownMenuPortal: (props: { children?: ReactNode }) => props.children,
  DropdownMenuTrigger: (props: { children?: ReactNode }) => props.children,
  DropdownMenuContent: (props: { children?: ReactNode } & Record<string, unknown>) =>
    createElement('div', props, props.children),
  DropdownMenuGroup: (props: { children?: ReactNode }) => props.children,
  DropdownMenuLabel: (props: { children?: ReactNode } & Record<string, unknown>) =>
    createElement('div', props, props.children),
  DropdownMenuItem: (props: { children?: ReactNode } & Record<string, unknown>) =>
    createElement('div', props, props.children),
  DropdownMenuCheckboxItem: (props: { children?: ReactNode } & Record<string, unknown>) =>
    createElement('div', props, props.children),
  DropdownMenuRadioGroup: (props: { children?: ReactNode }) => props.children,
  DropdownMenuRadioItem: (props: { children?: ReactNode } & Record<string, unknown>) =>
    createElement('div', props, props.children),
  DropdownMenuSeparator: () => createElement('hr'),
  DropdownMenuShortcut: (props: { children?: ReactNode }) => createElement('span', null, props.children),
  DropdownMenuSub: (props: { children?: ReactNode }) => props.children,
  DropdownMenuSubTrigger: (props: { children?: ReactNode } & Record<string, unknown>) =>
    createElement('div', props, props.children),
  DropdownMenuSubContent: (props: { children?: ReactNode } & Record<string, unknown>) =>
    createElement('div', props, props.children),
}))
mock.module('@/components/ui/styled-dropdown', () => ({
  DropdownMenu: (props: { children?: ReactNode }) => props.children,
  DropdownMenuTrigger: (props: { children?: ReactNode }) => props.children,
  DropdownMenuSub: (props: { children?: ReactNode }) => props.children,
  DropdownMenuShortcut: (props: { children?: ReactNode }) => createElement('span', null, props.children),
  StyledDropdownMenuContent: (props: { children?: ReactNode; sideOffset?: number } & Record<string, unknown>) => {
    const { sideOffset: _sideOffset, ...rest } = props
    return createElement('div', rest, props.children)
  },
  StyledDropdownMenuItem: (props: { children?: ReactNode; onSelect?: () => void } & Record<string, unknown>) => {
    const { onSelect, ...rest } = props
    return createElement('button', { type: 'button', ...rest, onClick: onSelect }, props.children)
  },
  StyledDropdownMenuSeparator: () => createElement('hr'),
  StyledDropdownMenuSubTrigger: (props: { children?: ReactNode } & Record<string, unknown>) =>
    createElement('div', props, props.children),
  StyledDropdownMenuSubContent: (props: { children?: ReactNode } & Record<string, unknown>) =>
    createElement('div', props, props.children),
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

/** The H1 directory row identity (the testids/unavailable keys derive from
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

/** POO-538: flips the home into the expanded apps directory (the caller
 * guarantees some app exists so the「全部应用」link is present). */
async function expandAppsDirectory() {
  await waitFor(() => expect(screen.getByTestId('home-apps-open-all')).toBeTruthy())
  fireEvent.click(screen.getByTestId('home-apps-open-all'))
  await waitFor(() => expect(screen.getByTestId('home-all-apps-title')).toBeTruthy())
}

/** Installs an installed-local copy fact for one catalog app (the uninstall
 * outlet of the unavailable section reads it). */
function hookWithInstalledApp(catalog: AppCatalogCacheEntry, installed: CatalogApp) {
  return hookWithCatalog(catalog, {
    getInstallState: (target: CatalogApp) => target.id === installed.id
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

describe('POO-538 默认视图：应用图标行（D4）', () => {
  it('strip 契约：连接器固定第一、空间应用其后；未发布行（本机/未发布空间行）不进图标行而是「我做的应用」；无「我的」分组', async () => {
    installedApps = [{ id: 'gen-ui-app-strip-local', name: 'Local Canvas' }]
    myAppsList.mockImplementation(async (scope: { productSpaceId: string }) => ({
      contractVersion: MYAPPS_CONTRACT,
      productSpaceId: scope.productSpaceId,
      apps: [myAppRow('app-1', 'Saved App')],
    }))
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith([workApp('shared-1', 'Shared App', 0)]))
    render(homeTree(enterpriseSpace()))

    await waitFor(() => expect(screen.getByTestId('home-apps-strip-item-shared-1')).toBeTruthy())
    // The connector is the strip's FIRST item (D4: 连接器固定第一).
    const [connector, shared] = testidOrder([
      'home-apps-strip-item-connector',
      'home-apps-strip-item-shared-1',
    ])
    expect(connector).toBeLessThan(shared)

    // The unpublished rows never enter the strip: no「我的」group label and
    // no items for the device-local or the space-saved (unpublished) row.
    expect(screen.queryByTestId('home-apps-strip-mine-label')).toBeNull()
    expect(screen.queryByTestId('home-apps-strip-item-gen-ui-app-strip-local')).toBeNull()
    expect(screen.queryByTestId('home-apps-strip-item-app-1')).toBeNull()

    // They render as 我做的应用 cards below the strip instead (D6).
    await waitFor(() => expect(screen.getByTestId('home-myapp-card-app-1')).toBeTruthy())
    await waitFor(() => expect(screen.getByTestId('home-myapp-local-gen-ui-app-strip-local')).toBeTruthy())
    expect(screen.getByTestId('home-my-apps-title').textContent).toBe(i18n.t('home.mineApps.title'))
    expect(screen.getByTestId('home-my-apps-count').textContent).toBe('2')

    // Header: title alone (D4: 标题只留「应用」) + the openAll link.
    expect(screen.getByTestId('home-apps-title').textContent).toBe(i18n.t('home.apps.sectionTitle'))
    expect(screen.getByTestId('home-apps-open-all').textContent).toContain(i18n.t('home.apps.openAll'))

    // Name truncation contract: every strip label clamps to TWO lines.
    for (const testid of ['home-apps-strip-item-shared-1', 'home-apps-strip-item-connector']) {
      const label = screen.getByTestId(testid).querySelector('.line-clamp-2')
      expect(label).toBeTruthy()
    }

    // The default view keeps the expanded directory surfaces out of the page.
    expect(screen.queryByTestId('home-directory-toolbar')).toBeNull()
    expect(screen.queryByTestId('home-directory-app')).toBeNull()
  })

  it('strip 排序：常驻行恒在前 → 最近用过的在前 → 没用过的按名称（S-01/S-11；本机使用记录驱动）', async () => {
    const shared = enterpriseCatalogWith([
      workApp('alpha', 'Alpha App', 0),
      workApp('beta', 'Beta App', 1),
      workApp('gamma', 'Gamma App', 2),
    ])
    appCatalogHook = hookWithCatalog(shared)
    render(homeTree(enterpriseSpace()))
    await waitFor(() => expect(screen.getByTestId('home-apps-strip-item-alpha')).toBeTruthy())

    // No usage records yet (S-11): unused rows sort by NAME — the two
    // 常驻 residents pin first (caller order: connector, brain library),
    // then Alpha/Beta/Gamma.
    expectOrdered(testidOrder([
      'home-apps-strip-item-connector',
      'home-apps-strip-item-brain-library',
      'home-apps-strip-item-alpha',
      'home-apps-strip-item-beta',
      'home-apps-strip-item-gamma',
    ]))

    // Open Beta: the successful open records usage; a REMOUNT re-sorts with
    // Beta right after the residents (最近用过的在前) — but never ahead of
    // them (M3: 常驻行恒在前).
    fireEvent.click(screen.getByTestId('home-apps-strip-item-beta'))
    await waitFor(() => expect(resolveLaunchSpy).toHaveBeenCalled())
    cleanup()
    render(homeTree(enterpriseSpace()))
    await waitFor(() => expect(screen.getByTestId('home-apps-strip-item-beta')).toBeTruthy())
    expectOrdered(testidOrder([
      'home-apps-strip-item-connector',
      'home-apps-strip-item-brain-library',
      'home-apps-strip-item-beta',
      'home-apps-strip-item-alpha',
      'home-apps-strip-item-gamma',
    ]))
  })

  it('strip 上限 9：9 行=两常驻内置+7 应用，第 8 个应用不进图标行（不横向滚动），从「全部应用」进（S-01/M3）', async () => {
    const apps = Array.from({ length: 11 }, (_, i) => workApp(`app-${i}`, `App ${String(i).padStart(2, '0')}`, i))
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith(apps))
    render(homeTree(enterpriseSpace()))
    await waitFor(() => expect(screen.getByTestId('home-apps-strip-item-connector')).toBeTruthy())

    // 9 total = the two resident builtins + 7 catalog apps (M3: 常驻恒在,
    // the cap eats the USAGE rows first).
    expect(document.querySelectorAll('[data-testid="home-apps-strip"] [data-testid^="home-apps-strip-item-"]').length).toBe(9)
    expect(screen.getByTestId('home-apps-strip-item-connector')).toBeTruthy()
    expect(screen.getByTestId('home-apps-strip-item-brain-library')).toBeTruthy()
    for (let i = 0; i < 7; i += 1) {
      expect(screen.getByTestId(`home-apps-strip-item-app-${i}`)).toBeTruthy()
    }
    expect(screen.queryByTestId('home-apps-strip-item-app-7')).toBeNull()
    // The row never scrolls horizontally (D4) — no overflow container.
    const row = document.querySelector('[data-testid="home-apps-strip"] div')
    expect(row?.className).not.toContain('overflow-x-auto')
  })

  it('点击图标=沿用既有打开动作：连接器走 openApp；空间应用走 resolve-launch；已发布自制应用走 member-app id RPC', async () => {
    myAppsList.mockImplementation(async (scope: { productSpaceId: string }) => ({
      contractVersion: MYAPPS_CONTRACT,
      productSpaceId: scope.productSpaceId,
      apps: [myAppRow('app-1', 'Saved App', { publishedEntryId: 'entry-pub' })],
    }))
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith([workApp('shared-1', 'Shared App', 0)]))
    render(homeTree(enterpriseSpace()))
    await waitFor(() => expect(screen.getByTestId('home-apps-strip-item-shared-1')).toBeTruthy())
    await waitFor(() => expect(screen.getByTestId('home-apps-strip-item-app-1')).toBeTruthy())

    // Connector: the singleton market tab through TabShell.
    fireEvent.click(screen.getByTestId('home-apps-strip-item-connector'))
    await waitFor(() => expect(openApp).toHaveBeenCalled())

    // Shared row: the SAME trusted open flow as the grid card.
    fireEvent.click(screen.getByTestId('home-apps-strip-item-shared-1'))
    await waitFor(() => {
      expect(resolveLaunchSpy).toHaveBeenCalledWith(expect.objectContaining({ id: 'shared-1' }))
    })

    // Own PUBLISHED row rides the strip (N5-a) with the member-app id RPC.
    fireEvent.click(screen.getByTestId('home-apps-strip-item-app-1'))
    await waitFor(() => {
      expect(resolveLaunchRpcSpy).toHaveBeenCalledWith(ORG_ID, 'app-1')
    })
  })

  it('openAll 展开完整目录；collapse 切回且搜索词保留；≤9 无工具栏 / >9 有（S-03/S-04/S-07）', async () => {
    myAppsList.mockImplementation(async (scope: { productSpaceId: string }) => ({
      contractVersion: MYAPPS_CONTRACT,
      productSpaceId: scope.productSpaceId,
      apps: [myAppRow('app-1', 'Saved App', { publishedEntryId: 'entry-pub' })],
    }))
    const apps = Array.from({ length: 11 }, (_, i) => workApp(`app-${i}`, `App ${String(i).padStart(2, '0')}`, i))
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith(apps))
    render(homeTree(enterpriseSpace()))
    await waitFor(() => expect(screen.getByTestId('home-apps-strip-item-app-0')).toBeTruthy())

    await expandAppsDirectory()
    expect(screen.getByTestId('home-all-apps-title').textContent).toBe(i18n.t('home.allApps.title'))
    expect(screen.getByTestId('home-apps-collapse').textContent).toBe(i18n.t('home.apps.collapseAll'))
    // 12 apps (>9) → the toolbar renders (S-03)…
    expect(screen.getByTestId('home-directory-toolbar')).toBeTruthy()
    // …and the 我做的应用 section stays EMPTY-state hidden (M-04: no
    // unpublished rows; the published row lives in the list).
    expect(screen.queryByTestId('home-my-apps')).toBeNull()
    expect(screen.queryByTestId('home-apps-strip')).toBeNull()

    // Search in the expanded view, then collapse: the strip returns and the
    // directory surfaces leave WITH it (S-04 回路).
    fireEvent.change(screen.getByTestId('home-directory-search'), { target: { value: 'zzz-none' } })
    await waitFor(() => expect(screen.getByTestId('home-directory-no-match')).toBeTruthy())
    fireEvent.click(screen.getByTestId('home-apps-collapse'))
    await waitFor(() => expect(screen.getByTestId('home-apps-strip-item-app-0')).toBeTruthy())
    expect(screen.queryByTestId('home-directory-no-match')).toBeNull()

    // Re-expanding keeps the search term (collapse never resets the state).
    await expandAppsDirectory()
    expect((screen.getByTestId('home-directory-search') as HTMLInputElement).value).toBe('zzz-none')
  })

  it('>9 个应用时工具栏出现：搜索打名字/来源/排序变化清单（S-03/S-04）', async () => {
    const apps = Array.from({ length: 11 }, (_, i) => workApp(`app-${i}`, `App ${String(i).padStart(2, '0')}`, i))
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith(apps))
    render(homeTree(enterpriseSpace()))
    await expandAppsDirectory()
    const toolbar = await waitFor(() => screen.getByTestId('home-directory-toolbar'))
    expect(toolbar).toBeTruthy()

    // Search narrows the grid (name match).
    fireEvent.change(screen.getByTestId('home-directory-search'), { target: { value: 'App 03' } })
    await waitFor(() => expect(screen.getAllByTestId('home-directory-app')).toHaveLength(1))
    fireEvent.change(screen.getByTestId('home-directory-search'), { target: { value: '' } })
    await waitFor(() => expect(screen.getAllByTestId('home-directory-app')).toHaveLength(11))
    // The toolbar carries all three controls (search/source/sort).
    expect(screen.getByTestId('home-directory-source')).toBeTruthy()
    expect(screen.getByTestId('home-directory-sort')).toBeTruthy()
  })

  it('stripEmpty：两类应用都空时显示（企业空间文案），两常驻内置 tile 照常在、无「全部应用」链接（S-09/M4 契约变更）', async () => {
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith([]))
    render(homeTree(enterpriseSpace()))
    const empty = await screen.findByTestId('home-apps-strip-empty')
    expect(empty.textContent).toBe(i18n.t('home.apps.stripEmpty'))
    // M4 (POO-562 卡内备案): the empty claim speaks for the space/own
    // partitions only — the two resident builtin tiles stay open below it.
    expect(screen.getByTestId('home-apps-strip-item-connector')).toBeTruthy()
    expect(screen.getByTestId('home-apps-strip-item-brain-library')).toBeTruthy()
    expect(screen.queryByTestId('home-apps-strip-item-shared-1')).toBeNull()
    // No openAll while the directory holds nothing to expand into.
    expect(screen.queryByTestId('home-apps-open-all')).toBeNull()
    // M-04: no unpublished self-made apps → the section is gone entirely.
    expect(screen.queryByTestId('home-my-apps')).toBeNull()
  })

  it('空态下两常驻 tile 可点击：连接器/脑库各走 openApp 内置定义（M4 入口恒可达）', async () => {
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith([]))
    render(homeTree(enterpriseSpace()))
    await screen.findByTestId('home-apps-strip-empty')

    fireEvent.click(screen.getByTestId('home-apps-strip-item-brain-library'))
    await waitFor(() => expect(openApp).toHaveBeenCalledWith(expect.objectContaining({ id: 'brain-library' })))
    fireEvent.click(screen.getByTestId('home-apps-strip-item-connector'))
    await waitFor(() => expect(openApp).toHaveBeenCalledWith(expect.objectContaining({ id: 'connector' })))
  })

  it('stripEmpty：个人空间同 face（两常驻 tile 照常在）', async () => {
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith([], { organizationId: PERSONAL_ID }))
    render(homeTree(personalSpace()))
    const empty = await screen.findByTestId('home-apps-strip-empty')
    expect(empty.textContent).toBe(i18n.t('home.apps.stripEmpty'))
    expect(screen.getByTestId('home-apps-strip-item-connector')).toBeTruthy()
    expect(screen.getByTestId('home-apps-strip-item-brain-library')).toBeTruthy()
    expect(screen.queryByTestId('home-apps-open-all')).toBeNull()
  })

  it('横幅激活时不渲染 stripEmpty：offline 横幅照常出现在图标条上方，缓存行仍入条（禁用观感）', async () => {
    const app = workApp('offline-1', 'Offline App', 0)
    appCatalogHook = hookWithCatalog(
      enterpriseCatalogWith([app]),
      {},
      { accessMode: 'offline' },
    )
    render(homeTree(enterpriseSpace()))
    await waitFor(() => expect(screen.getByTestId('home-directory-offline-banner')).toBeTruthy())
    const item = screen.getByTestId('home-apps-strip-item-offline-1')
    expect(item.getAttribute('aria-disabled')).toBe('true')
    expect(item.getAttribute('title')).toBe(i18n.t('homeApps.organization.offlineWarning'))
    expect(screen.queryByTestId('home-apps-strip-empty')).toBeNull()
    // Banner sits ABOVE the strip.
    const [banner, strip] = testidOrder(['home-directory-offline-banner', 'home-apps-strip'])
    expect(banner).toBeLessThan(strip)
  })

  it('个人空间图标行照常摆打得开的应用（无「我的」分组），本地未发布行在「我做的应用」', async () => {
    installedApps = [{ id: 'gen-ui-app-strip-local', name: 'Local Canvas' }]
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith([
      workApp('shared-1', 'Shared App', 0, {
        organizationId: PERSONAL_ID,
        catalogSources: [{ kind: 'polo', name: 'Polo' }],
      }),
    ], { organizationId: PERSONAL_ID }))
    render(homeTree(personalSpace()))
    await waitFor(() => expect(screen.getByTestId('home-apps-strip-item-shared-1')).toBeTruthy())
    expect(screen.queryByTestId('home-apps-strip-mine-label')).toBeNull()
    expect(screen.queryByTestId('home-apps-strip-item-gen-ui-app-strip-local')).toBeNull()
    await waitFor(() => expect(screen.getByTestId('home-myapp-local-gen-ui-app-strip-local')).toBeTruthy())
    // The directory still exists →「全部应用」shows.
    expect(screen.getByTestId('home-apps-open-all')).toBeTruthy()
    // M-11: personal space mine cards carry NO publish button.
    expect(screen.queryByTestId('home-myapp-publish-gen-ui-app-strip-local')).toBeNull()
  })
})

describe('POO-538 — 不可用应用（M11/S-02/S-05）', () => {
  it('打不开的应用不进图标行；「N 个应用已不可用 ›」计数一致；点它展开并跳到单列区', async () => {
    const blocked1 = workApp('blocked-1', 'Blocked One', 0, { availability: 'unavailable' })
    const blocked2 = workApp('blocked-2', 'Blocked Two', 1, { availability: 'unavailable' })
    const ok = workApp('ok-1', 'Ok App', 2)
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith([blocked1, blocked2, ok]))
    render(homeTree(enterpriseSpace()))
    await waitFor(() => expect(screen.getByTestId('home-apps-strip-item-ok-1')).toBeTruthy())

    // Blocked rows never enter the strip.
    expect(screen.queryByTestId('home-apps-strip-item-blocked-1')).toBeNull()
    expect(screen.queryByTestId('home-apps-strip-item-blocked-2')).toBeNull()

    // The honest count line (S-02: N 与实际数量一致).
    const link = screen.getByTestId('home-apps-unavailable-link')
    expect(link.textContent).toContain('2')

    // Click: expands the list and scrolls to the single-column section.
    fireEvent.click(link)
    await waitFor(() => expect(screen.getByTestId('home-all-apps-title')).toBeTruthy())
    const section = await waitFor(() => screen.getByTestId('home-apps-unavailable-section'))
    expect(section).toBeTruthy()
    expect(screen.getAllByTestId(/^home-apps-unavailable-item-/).length).toBe(2)
    // The grid holds ONLY launchable rows (+ the connector).
    expect(screen.getAllByTestId('home-directory-app')).toHaveLength(1)
    expect(screen.queryByTestId('home-directory-app-blocked')).toBeNull()
  })

  it('单列区每行写原因；本机装过的出路是「删除本机份」并走确认框（Q11-A 用词）；未装过的没有出路按钮', async () => {
    const installed = workApp('uninst-1', 'Installed But Blocked', 0, { availability: 'unavailable' })
    const ghost = workApp('ghost-1', 'Never Installed Blocked', 1, { availability: 'unavailable' })
    appCatalogHook = hookWithInstalledApp(
      enterpriseCatalogWith([installed, ghost]),
      installed,
    )
    render(homeTree(enterpriseSpace()))
    const link = await waitFor(() => screen.getByTestId('home-apps-unavailable-link'))
    fireEvent.click(link)
    const section = await waitFor(() => screen.getByTestId('home-apps-unavailable-section'))

    // Reasons render per row.
    const reason = screen.getByTestId(`home-apps-unavailable-reason-${dirKeyFor(installed)}`)
    expect(reason.textContent).toBe(i18n.t('homeApps.errors.unavailable'))

    // ONLY the locally-installed row carries the outlet (Q11-A: no 卸载/移除
    // words — the outlet is 「删除本机份」).
    const outlet = screen.getByTestId(`home-apps-unavailable-remove-${dirKeyFor(installed)}`)
    expect(outlet.textContent).toBe(i18n.t('home.apps.removeLocalCopy'))
    expect(screen.queryByTestId(`home-apps-unavailable-remove-${dirKeyFor(ghost)}`)).toBeNull()

    // The outlet opens the REWORDED confirm dialog; cancel stages nothing.
    fireEvent.click(outlet)
    const dialog = await waitFor(() => {
      const node = screen.getByRole('dialog')
      if (!node) throw new Error('local-copy dialog pending')
      return node
    })
    expect(dialog.textContent).toContain(i18n.t('home.apps.localCopy.title', { name: 'Installed But Blocked' }))
    expect(dialog.textContent).not.toContain(i18n.t('homeApps.actions.uninstall'))
    fireEvent.click(within(dialog).getByText(i18n.t('common.cancel')))
    await waitFor(() => {
      if (screen.queryByRole('dialog')) throw new Error('dialog not closed')
    })
  })
})

describe('POO-538 展开视图：横向中卡与自己发布的卡（D5/S-06/M15）', () => {
  it('自己的已发布卡悬停「…」含撤回发布+删除应用；别人的卡没有「…」；整卡点开', async () => {
    myAppsList.mockImplementation(async (scope: { productSpaceId: string }) => ({
      contractVersion: MYAPPS_CONTRACT,
      productSpaceId: scope.productSpaceId,
      apps: [
        myAppRow('app-own', 'My Own Published', { publishedEntryId: 'entry-own' }),
      ],
    }))
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith([workApp('shared-1', 'Shared App', 0)]))
    render(homeTree(enterpriseSpace()))
    await expandAppsDirectory()
    const ownCard = await waitFor(() => screen.getByTestId('home-directory-own-app-own'))
    // The own card opens through the member-app id RPC (whole-card open).
    fireEvent.click(ownCard)
    await waitFor(() => expect(resolveLaunchRpcSpy).toHaveBeenCalledWith(ORG_ID, 'app-own'))

    // The menu trigger exists on the OWN card only.
    expect(screen.getByTestId('home-directory-own-menu-app-own')).toBeTruthy()
    expect(screen.queryByTestId('home-directory-own-menu-shared-1')).toBeNull()

    // Menu items: withdraw (one-click) + delete (staged confirm).
    fireEvent.click(screen.getByTestId('home-directory-own-menu-app-own'))
    const withdrawItem = await waitFor(() => screen.getByTestId('home-directory-own-withdraw-app-own'))
    fireEvent.click(withdrawItem)
    await waitFor(() => expect(resolveLaunchRpcSpy).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByTestId('home-directory-own-menu-app-own'))
    const deleteItem = await waitFor(() => screen.getByTestId('home-directory-own-delete-app-own'))
    fireEvent.click(deleteItem)
    await waitFor(() => expect(screen.getByTestId('home-myapp-delete-confirm-title')).toBeTruthy())
    fireEvent.click(screen.getByTestId('home-myapp-delete-confirm-cancel'))
    await waitFor(() => {
      if (screen.queryByTestId('home-myapp-delete-confirm-title')) throw new Error('dialog not closed')
    })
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

describe('POO-538 — 我做的应用卡片与确认对话框（D6/M-01/M-02）', () => {
  it('未发布行渲染为横向中卡（无打开按钮、无未发布标），整卡点开走 member-app id RPC', async () => {
    myAppsList.mockImplementation(async (scope: { productSpaceId: string }) => ({
      contractVersion: MYAPPS_CONTRACT,
      productSpaceId: scope.productSpaceId,
      apps: [myAppRow('app-2', 'Canvas Two')],
    }))
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith([workApp('shared-1', 'Shared App', 0)]))
    render(homeTree(enterpriseSpace()))
    const card = await waitFor(() => screen.getByTestId('home-myapp-card-app-2'))
    // M-01: the retired per-row buttons are gone.
    expect(screen.queryByTestId('home-myapp-open-app-2')).toBeNull()
    expect(screen.queryByTestId('home-myapp-badge-app-2')).toBeNull()
    expect(screen.queryByTestId('home-myapp-delete-app-2')).toBeNull()
    // Whole-card open.
    fireEvent.click(card)
    await waitFor(() => expect(resolveLaunchRpcSpy).toHaveBeenCalledWith(ORG_ID, 'app-2'))
  })

  it('发布确认对话框从卡片按钮开（取消不落地）；删除走「…」菜单 + 确认（M-02）', async () => {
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
    await waitFor(() => expect(screen.getByTestId('home-myapp-card-app-2')).toBeTruthy())
    // The published row left the section (it lives in the strip/list now).
    expect(screen.queryByTestId('home-myapp-card-app-1')).toBeNull()
    expect(screen.getByTestId('home-my-apps-count').textContent).toBe('1')

    // Publish confirm: staged on the card action, dismissed without RPC.
    fireEvent.click(screen.getByTestId('home-myapp-publish-app-2'))
    expect(screen.getByTestId('home-myapp-publish-confirm-title').textContent).toContain('Canvas Two')
    fireEvent.click(screen.getByTestId('home-myapp-publish-confirm-cancel'))
    await waitFor(() => {
      if (screen.queryByTestId('home-myapp-publish-confirm-title')) throw new Error('dialog not closed')
    })

    // Delete: the hover menu holds ONLY the delete entry; confirm opens the
    // dialog (unpublished copy: 之后无法再打开), cancel stages nothing.
    fireEvent.click(screen.getByTestId('home-myapp-menu-app-2'))
    const deleteItem = await waitFor(() => screen.getByTestId('home-myapp-menu-delete-app-2'))
    expect(deleteItem.textContent).toBe(i18n.t('poo205.myApps.deleteConfirmAction'))
    fireEvent.click(deleteItem)
    expect(screen.getByTestId('home-myapp-delete-confirm-title').textContent).toContain('Canvas Two')
    const body = screen.getByTestId('home-myapp-delete-confirm-body')
    expect(body.textContent).toBe(i18n.t('poo205.myApps.deleteConfirmBody'))
    fireEvent.click(screen.getByTestId('home-myapp-delete-confirm-cancel'))
    await waitFor(() => {
      if (screen.queryByTestId('home-myapp-delete-confirm-title')) throw new Error('dialog not closed')
    })
  })

  it('本机行「…」菜单同样只有删除，确认后走 TabShell removeApp（Q10-B 按未发布处理）', async () => {
    installedApps = [{ id: 'gen-ui-app-del', name: 'Local Canvas' }]
    appCatalogHook = hookWithCatalog(enterpriseCatalogWith([workApp('shared-1', 'Shared App', 0)]))
    render(homeTree(enterpriseSpace()))
    await waitFor(() => expect(screen.getByTestId('home-myapp-local-gen-ui-app-del')).toBeTruthy())

    fireEvent.click(screen.getByTestId('home-myapp-menu-local-gen-ui-app-del'))
    const deleteItem = await waitFor(() => screen.getByTestId('home-myapp-menu-delete-local-gen-ui-app-del'))
    fireEvent.click(deleteItem)
    expect(screen.getByTestId('home-myapp-delete-confirm-title').textContent).toContain('Local Canvas')
    fireEvent.click(screen.getByTestId('home-myapp-delete-confirm-cancel'))
    await waitFor(() => {
      if (screen.queryByTestId('home-myapp-delete-confirm-title')) throw new Error('dialog not closed')
    })
    // (The confirm action itself routes through TabShell removeApp — covered
    // by the myapps-local-items suite's interaction pass.)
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

    // The expanded view carries the section's own error face + retry.
    const errorFace = await waitFor(() => screen.getByTestId('home-my-apps-error'))
    expect(errorFace.textContent).toContain(i18n.t('poo205.myApps.loadFailed'))
    const listCallsBefore = myAppsList.mock.calls.length
    fireEvent.click(within(errorFace).getByText(i18n.t('homeApps.actions.tryAgain')))
    await waitFor(() => expect(myAppsList.mock.calls.length).toBeGreaterThan(listCallsBefore))
  })

  it('(d) signed-out（productSpace=null）+ 本机应用 → 「我做的应用」区块保留本机行、点击可打开', async () => {
    installedApps = [{ id: 'gen-ui-app-signout', name: 'Signed Out Canvas' }]
    appCatalogHook = signedOutCatalogHook()
    render(signedOutHomeTree())
    await waitFor(() => expect(screen.getByTestId('home-apps-title')).toBeTruthy())

    // The 我做的应用 section is alive WITHOUT any space catalog: the
    // device-local row keeps its re-open entry (the POO-340 promise).
    expect(screen.getByTestId('home-myapp-local-gen-ui-app-signout')).toBeTruthy()
    expect(screen.getByTestId('home-apps-open-all')).toBeTruthy()
    expect(screen.queryByTestId('home-apps-strip-empty')).toBeNull()

    // The row opens through the SAME TabShell path.
    fireEvent.click(screen.getByTestId('home-myapp-local-gen-ui-app-signout'))
    await waitFor(() => {
      expect(openApp).toHaveBeenCalledWith(expect.objectContaining({ id: 'gen-ui-app-signout' }))
    })
  })
})
