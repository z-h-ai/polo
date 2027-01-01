/**
 * POO-260 U-C11 — the home memory tile's display gate and open action,
 * isolated from the other HomePage suites (harness mirrors
 * HomePage.apps-strip.interaction.isolated.ts):
 *
 * - 运营未配置或未登录（memoryVisibility.visible=false / undefined）→ the
 *   memory strip tile and mid card DO NOT render (MEM-03 fail closed).
 * - visible:true → the memory tile rides the strip's SECOND slot (after the
 *   connector — workbench r2 落位), and the expanded grid carries the mid
 *   card; clicking opens the singleton memory tab (openMemoryTabAtom).
 * - The gate does NOT read the per-space switch: the manage page stays
 *   reachable in the frozen state (MEM-29).
 */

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
 * - Default view (D4): the strip caps at 9 rows TOTAL (the 常驻 resident —
 *   the connector (POO-582 retired the second resident) — pinned FIRST, then
 *   the recently-used-first / name order; published own apps rank in the
 *   same run), no horizontal scroll, names clamped to two lines.
 *   Unpublished rows (device-local + space-saved) NEVER enter — they live
 *   in the 我做的应用 section below (D6). Unavailable rows are counted by
 *   the 「N 个应用已不可用 ›」 line instead (M11).
 * - Strip clicks reuse the established open actions (shared rows through
 *   the resolve-launch flow, the connector through TabShell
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


// ── POO-260 U-C11 — the memory tile gate ─────────────────────────────────

// The visibility fact the renderer reads (a LOCAL_ONLY RPC to Main-owned
// storage). Each test scripts the outcome via window.electronAPI — the REAL
// visibility hook (useMemoryManageVisibility) reads it on mount.
let memoryVisibilityScript: boolean | undefined = undefined
const memoryVisibilityCalls = { count: 0 }

describe('U-C11 首页「记忆」卡显示门（运营未配置或未登录不渲染）', () => {
  beforeEach(() => {
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        memoryVisibility: async () => {
          memoryVisibilityCalls.count += 1
          // 批 3 复查 m④：undefined 脚本＝桥/取数真失败路径——promise 拒绝，
          // 门保持 undefined（此前折成 visible:false，从没走过 undefined 面）。
          if (memoryVisibilityScript === undefined) {
            return await Promise.reject(new Error('bridge not ready'))
          }
          return { visible: memoryVisibilityScript === true }
        },
      },
    })
    memoryVisibilityScript = undefined
    memoryVisibilityCalls.count = 0
  })

  afterEach(() => {
    cleanup()
    localStorage.clear()
  })

  it('visible=false（运营未配置/未登录）→ 条带与网格都无记忆卡', async () => {
    memoryVisibilityScript = false
    const catalog = enterpriseCatalogWith([
      workApp('app-a', '工作台 A', 0),
    ])
    appCatalogHook = hookWithCatalog(catalog)
    render(homeTree(enterpriseSpace()))
    await waitFor(() => expect(screen.getByTestId('home-apps-strip-item-connector')).toBeTruthy())
    // 记忆卡不渲染（fail closed）。
    expect(screen.queryByTestId('home-apps-strip-item-memory')).toBeNull()
    await expandAppsDirectory()
    expect(screen.queryByTestId('home-directory-app-memory')).toBeNull()
  })

  it('visible 未取到（取数拒绝→atom 保持 undefined）→ 门内入口不渲染（fail closed）', async () => {
    memoryVisibilityScript = undefined
    const catalog = enterpriseCatalogWith([workApp('app-a', '工作台 A', 0)])
    appCatalogHook = hookWithCatalog(catalog)
    render(homeTree(enterpriseSpace()))
    await waitFor(() => expect(screen.getByTestId('home-apps-strip-item-connector')).toBeTruthy())
    // 拒绝已被吞（桥失败不反噬页面），门保持 undefined → 记忆卡不渲染。
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(screen.queryByTestId('home-apps-strip-item-memory')).toBeNull()
    // 且确实走了一次真取数（不是折成 false 的假路径）。
    expect(memoryVisibilityCalls.count).toBeGreaterThan(0)
  })

  it('visible=true → 记忆 tile 落条带第二槽位（连接器之后）；网格中卡在连接器卡之后', async () => {
    memoryVisibilityScript = true
    const catalog = enterpriseCatalogWith([workApp('app-a', '工作台 A', 0)])
    appCatalogHook = hookWithCatalog(catalog)
    render(homeTree(enterpriseSpace()))
    await waitFor(() => expect(screen.getByTestId('home-apps-strip-item-memory')).toBeTruthy())
    // 条带顺序：连接器 → 记忆 → 目录条目（workbench r2 条带第二槽位）。
    expectOrdered(testidOrder([
      'home-apps-strip-item-connector',
      'home-apps-strip-item-memory',
      'home-apps-strip-item-app-a',
    ]))
    // 点击条带记忆 tile → 单例记忆 tab 打开（openMemoryTabAtom）。展开网格
    // 之前点（展开后条带收起）。
    fireEvent.click(screen.getByTestId('home-apps-strip-item-memory'))
    const { getDefaultStore } = await import('jotai')
    const { activeTabIdAtom, openTabsAtom } = await import('@/atoms/tab-browser')
    const store = getDefaultStore() as unknown as {
      get: (atom: unknown) => unknown
    }
    expect(store.get(activeTabIdAtom)).toBe('memory')
    const tabs = store.get(openTabsAtom) as Array<{ id: string }>
    expect(tabs.filter(tab => tab.id === 'memory')).toHaveLength(1)

    // 展开网格：记忆中卡落在连接器卡之后（目录行共用泛用 testid——按节点
    // 顺序断言；getAllByTestId 返回文档序，取目录行首节点）。
    await expandAppsDirectory()
    expect(screen.getByTestId('home-directory-app-memory')).toBeTruthy()
    const nodes = Array.from(document.querySelectorAll('[data-testid]'))
      .map(node => node.getAttribute('data-testid'))
    const connectorIndex = nodes.indexOf('home-directory-app-connector')
    const memoryIndex = nodes.indexOf('home-directory-app-memory')
    const directoryIndexes = nodes
      .map((value, index) => (value === 'home-directory-app' ? index : -1))
      .filter(index => index >= 0)
    expect(memoryIndex).toBeGreaterThan(connectorIndex)
    expect(directoryIndexes.length).toBeGreaterThan(0)
    expect(directoryIndexes[0]).toBeGreaterThan(memoryIndex)
  })
})
