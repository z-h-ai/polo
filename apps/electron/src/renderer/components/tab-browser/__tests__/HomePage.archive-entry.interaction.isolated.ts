import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, useState, type ReactElement, type ReactNode } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { encodeRpcErrorCodeInMessage } from '../../../../shared/rpc-error-bridge'
import { createProductSpaceContextKey } from '@/lib/product-space-storage'
import {
  __resetProjectDirectoryCacheForTests,
  __resetProjectVisitsForTests,
  readProjectDirectoryCache,
  type ProjectDirectoryEntry,
} from '@/lib/project-directory'
import { __resetProjectArchiveCapabilityForTests } from '@/lib/project-archive'
import { publishProjectUpdated, setActiveProject } from '@/components/projects/projects-bus'
import { ProductSpaceProvider } from '@/context/ProductSpaceContext'
import { ClientPageProvider, useClientPage, type ClientPageContextValue } from '@/context/ClientPageContext'
const { AppShellProvider: ShellProvider } = await import('@/context/AppShellContext')

/**
 * POO-586 — the archive FINDABILITY flows on the home region (the locked
 * plan's items 2/3/4/6/7/5) with the review fixes: the always-on
 * 「全部 N 个 ›」flip lives in HomePage.projects.interaction.isolated.ts;
 * THIS suite owns
 *
 * - the archived-matches search pointer's NEW condition (archived ≥ 1 match,
 *   even when active matches exist) and its carried-filter entry into the
 *   已归档项目 page;
 * - the all-archived empty face's THREE states (settled ok / read in flight
 *   with the shared loading skeleton — review S3/S4 — / read failed) on the
 *   shared home-project-empty container;
 * - the archive toast's slot split (查看 action / 取消 cancel / 8s stay) and
 *   its 查看 jump (activateHome + route push);
 * - the 取消归档 failure copy through the SHARED lib helper (review P0-1:
 *   the coded-403 fork lives in unarchiveFailureCopy — HomePage's toast
 *   cancel path and the TopBar badge's own executor speak the same copy);
 * - the back label deriving from the ROUTE STACK (review S1): a toast
 *   「查看」 fired after the HomePage unmounted still relabels the link
 *   truthfully on the fresh remount;
 * - the filter-clearing exits.
 *
 * (The badge intent channel is GONE — the TopBar executes its own restore;
 * that surface's behavior is covered by
 * TopBar.archived-badge.interaction.isolated.ts.)
 *
 * The archive wire seam is the REAL lib over a mocked bridge, so the
 * tri-state read (`ok` / `not-served` / `failed`) and the capability cache
 * are exercised for real.
 */

// Bun does not execute Vite import.meta.glob in the theme loader.
mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => undefined }))

// POO-486 merge asset pins (same discipline as HomePage.projects.interaction).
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

// Plain-DOM menu stand-ins (the established interaction-harness trick — the
// content is always "open", items are real buttons; clicks exercise the REAL
// handlers). Every named binding is provided statically.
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

if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
HTMLElement.prototype.scrollIntoView ??= () => {}
setupI18n()

const toastSuccessSpy = jest.fn()
const toastErrorSpy = jest.fn()
const openApp = jest.fn()
const activateHomeSpy = jest.fn()
const enterProjectLightweightSpy = jest.fn(async (..._args: unknown[]): Promise<unknown> => null)

let appCatalogHook: any
let installedAppsForTest: Array<Record<string, unknown>> = []
// The wire directory the mocked pm:listProjects answers with (mutable inside
// a test to simulate a restore landing between reads).
let wireProjects: Array<Record<string, unknown>> = []
const pmListProjectsSpy = jest.fn(async () => ({
  contractVersion: 'poo205-contract-r1',
  organizationEnterpriseId: ORG_ENTERPRISE_ID,
  projects: wireProjects,
}))
// The wire archived-list answer per test (row objects on the r4 shape; a
// function override wins — used for the never-settling / failing reads).
let archivedWireAnswer: unknown = { contractVersion: 'poo205-contract-r4', projects: [] }
const pmListArchivedSpy = jest.fn(async (..._args: unknown[]): Promise<unknown> => archivedWireAnswer)
const pmRestoreProjectSpy = jest.fn(async (..._args: unknown[]): Promise<unknown> => ({}))
const pmArchiveProjectSpy = jest.fn(async (..._args: unknown[]): Promise<unknown> => ({}))

mock.module('@/context/TabShellContext', () => ({
  useTabShell: () => ({
    installedApps: installedAppsForTest,
    openApp,
    removeApp: async () => {},
    isReady: true,
    activateHome: activateHomeSpy,
  }),
  useOptionalTabShell: () => ({
    installedApps: installedAppsForTest,
    openApp,
    removeApp: async () => {},
    isReady: true,
    activateHome: activateHomeSpy,
  }),
}))

const { createContext } = await import('react')
mock.module('@/contexts/NavigationContext', () => ({
  NavigationContext: createContext<unknown>(null),
  useNavigation: () => {
    throw new Error('not used here')
  },
}))

mock.module('@/hooks/useAppCatalog', () => ({
  useAppCatalog: () => appCatalogHook,
}))

mock.module('sonner', () => ({
  toast: {
    error: (...args: unknown[]) => toastErrorSpy(...args),
    success: (...args: unknown[]) => toastSuccessSpy(...args),
  },
}))

const realEnterProject = await import('@/components/projects/enter-project')
mock.module('@/components/projects/enter-project', () => ({
  ...realEnterProject,
  enterProjectLightweight: (accountId: string, project: Record<string, unknown>, store?: unknown) =>
    enterProjectLightweightSpy(accountId, project, store),
}))

const { act, cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const { HomePage } = await import('../HomePage')
const { MemberCatalogProvider } = await import('@/context/MemberCatalogContext')

beforeEach(async () => {
  localStorage.clear()
  toastSuccessSpy.mockClear()
  toastErrorSpy.mockClear()
  openApp.mockClear()
  activateHomeSpy.mockClear()
  toggleHomePageVisibility = null
  enterProjectLightweightSpy.mockReset()
  enterProjectLightweightSpy.mockImplementation(async (..._args: unknown[]): Promise<unknown> => null)
  pmListProjectsSpy.mockClear()
  // mockReset (not mockClear): a test-installed implementation (the
  // never-settling pending read) must never leak into the next test.
  pmListArchivedSpy.mockReset()
  pmListArchivedSpy.mockImplementation(async () => archivedWireAnswer)
  pmRestoreProjectSpy.mockClear()
  pmArchiveProjectSpy.mockClear()
  // The REAL lib's per-scope C-02 verdict cache — every test starts clean.
  __resetProjectArchiveCapabilityForTests()
  installedAppsForTest = []
  wireProjects = []
  archivedWireAnswer = { contractVersion: 'poo205-contract-r4', projects: [] }
  appCatalogHook = {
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
    start: async () => ({ appId: 'unused', version: '1.0.0', url: 'http://127.0.0.1:1', port: 1 }),
    stop: async () => {},
    uninstall: async () => {},
    cancelInstall: async () => {},
    getLogs: async () => '',
    resolveLaunch: async () => { throw new Error('not used here') },
    resolveRemoteUrl: async () => 'https://trusted.example.com',
    getInstallState: () => undefined,
    installProductSpaceBundle: async () => {},
    uninstallProductSpaceBundle: async () => {},
    scopeKeyForApp: () => 'unused',
    refreshRuntimeStatuses: async () => {},
    refreshProductSpaceInstallStates: async () => {},
    creatorCircles: [],
  }
  __resetProjectVisitsForTests()
  __resetProjectDirectoryCacheForTests()
  setActiveProject(null)
  ;(window as any).electronAPI = {
    ...((window as any).electronAPI ?? {}),
    pmListProjects: (...args: unknown[]) => pmListProjectsSpy(...(args as [])),
    pmListArchivedProjects: (...args: unknown[]) => pmListArchivedSpy(...(args as [])),
    pmRestoreProject: (...args: unknown[]) => pmRestoreProjectSpy(...(args as [])),
    pmArchiveProject: (...args: unknown[]) => pmArchiveProjectSpy(...(args as [])),
    pmListProductSpacesR3: async () => ({
      contractVersion: R3_VERSION,
      spaces: { contractVersion: '1', personalProductSpaceId: PERSONAL_ID, productSpaces: [] },
      enterpriseSummaries: [],
    }),
    pmEnsureDefaultProject: async () => ({
      outcome: 'none',
      reason: 'marked',
      targetProjectId: null,
    }),
    myAppsList: async (scope: { productSpaceId: string }) => ({
      contractVersion: 'poo205-contract-r1',
      productSpaceId: scope.productSpaceId,
      apps: [],
    }),
  }
  await i18n.changeLanguage('zh-Hans')
})

afterEach(() => {
  setActiveProject(null)
  cleanup()
})

const ACCOUNT_ID = 'account-archive-entry'
const PERSONAL_ID = 'space-personal'
const CURRENT_ORG_ID = 'space-org-current'
const ORG_ENTERPRISE_ID = 'ent-org-current'
const R3_VERSION = 'poo196-client-enterprise-r3'

function enterpriseSpace(id: string, name: string) {
  return {
    id,
    kind: 'enterprise',
    enterpriseId: `ent-${id}`,
    name,
    role: 'member',
    accessMode: 'active',
    payer: { kind: 'enterprise', enterpriseId: `ent-${id}` },
  }
}

function activeWireProject(id: string, name: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    organizationEnterpriseId: ORG_ENTERPRISE_ID,
    organizationProductSpaceId: CURRENT_ORG_ID,
    name,
    myRole: 'member',
    memberCount: 2,
    createdAt: '2026-11-08T00:00:00.000Z',
    updatedAt: '2026-11-08T00:00:00.000Z',
    ...overrides,
  }
}

function archivedWireRow(id: string, name: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    name,
    myRole: 'owner',
    archivedAt: '2026-12-20T00:00:00.000Z',
    organizationProductSpaceId: CURRENT_ORG_ID,
    organizationEnterpriseId: ORG_ENTERPRISE_ID,
    ...overrides,
  }
}

function setArchivedAnswer(rows: Array<Record<string, unknown>>): void {
  archivedWireAnswer = { contractVersion: 'poo205-contract-r4', projects: rows }
}

// ── The mount: real ClientPageProvider so the route pushes/pops are real. ────

let capturedClientPage: ClientPageContextValue | null = null

function RouteProbe(): ReactNode {
  capturedClientPage = useClientPage()
  return null
}

function homeTreeWithClientPage(): ReactElement {
  const activeSpace = enterpriseSpace(CURRENT_ORG_ID, '当前组织')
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
  appCatalogHook.productSpace = value
  return createElement(ProductSpaceProvider, {
    value: value as never,
    children: createElement(I18nextProvider, { i18n }, createElement(
      MemberCatalogProvider,
      null,
      createElement(ShellProvider as unknown as (props: { children?: ReactNode; value?: unknown }) => ReactElement, {
        value: { activeWorkspaceId: 'ws-poo586', workspaces: [{ id: 'ws-poo586' }] },
      }, createElement(
        ClientPageProvider as unknown as (props: { scope: { accountId: string; productSpaceId: string; epoch: number }; children?: ReactNode[] }) => ReactElement,
        { scope: { accountId: ACCOUNT_ID, productSpaceId: CURRENT_ORG_ID, epoch: 1 } },
        createElement(RouteProbe),
        createElement(HomePage),
      )),
    )),
  }) as ReactElement
}

// ── review S1 harness: HomePage can unmount/remount UNDER a living
// ClientPageProvider — the toast「查看」 stale closure fires against the
// provider while the directory owner is gone, exactly the production shape
// (a toast outliving its surface after a tab switch). ──────────────────────

let toggleHomePageVisibility: ((hidden: boolean) => void) | null = null

function HomePageToggleHost(): ReactNode {
  const [hidden, setHidden] = useState(false)
  toggleHomePageVisibility = setHidden
  return hidden
    ? createElement(RouteProbe)
    : createElement('div', null, createElement(RouteProbe), createElement(HomePage))
}

function homeTreeWithToggle(): ReactElement {
  const activeSpace = enterpriseSpace(CURRENT_ORG_ID, '当前组织')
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
  appCatalogHook.productSpace = value
  return createElement(ProductSpaceProvider, {
    value: value as never,
    children: createElement(I18nextProvider, { i18n }, createElement(
      MemberCatalogProvider,
      null,
      createElement(ShellProvider as unknown as (props: { children?: ReactNode; value?: unknown }) => ReactElement, {
        value: { activeWorkspaceId: 'ws-poo586', workspaces: [{ id: 'ws-poo586' }] },
      }, createElement(
        ClientPageProvider as unknown as (props: { scope: { accountId: string; productSpaceId: string; epoch: number }; children?: ReactNode[] }) => ReactElement,
        { scope: { accountId: ACCOUNT_ID, productSpaceId: CURRENT_ORG_ID, epoch: 1 } },
        createElement(HomePageToggleHost),
      )),
    )),
  }) as ReactElement
}

function activeCard(projectId: string): HTMLElement {
  const cardElement = screen.getAllByTestId('home-project-card')
    .find(candidate => candidate.getAttribute('data-product-space-id') === projectId)
  if (!cardElement) throw new Error(`project card not found: ${projectId}`)
  return cardElement
}

function archivedCard(projectId: string): HTMLElement {
  const cardElement = screen.getAllByTestId('archived-project-card')
    .find(candidate => candidate.getAttribute('data-product-space-id') === projectId)
  if (!cardElement) throw new Error(`archived card not found: ${projectId}`)
  return cardElement
}

async function openArchivedViaPointer(query: string): Promise<void> {
  fireEvent.change(screen.getByTestId('home-project-search'), { target: { value: query } })
  await waitFor(() => expect(screen.getByTestId('home-project-archived-matches')).toBeTruthy())
  fireEvent.click(screen.getByTestId('home-project-archived-matches'))
  await waitFor(() => expect(screen.getByTestId('archived-projects-page')).toBeTruthy())
}

describe('POO-586 搜索指针与筛选进入（HOME5-P-04 修订）', () => {
  it('指针条件翻转：命中两区也出指针；点指针带词进归档页（pill＋过滤网格＋「‹ 首页」）', async () => {
    wireProjects = [activeWireProject('pj-live', '在册项目甲')]
    setArchivedAnswer([archivedWireRow('pj-arch-a', '归档项目甲'), archivedWireRow('pj-arch-b', '归档项目乙')])
    const { unmount } = render(homeTreeWithClientPage())
    await waitFor(() => expect(activeCard('pj-live')).toBeTruthy())

    // A query matching ONLY the archived partition (the old condition showed
    // this pointer too — the invariant half).
    fireEvent.change(screen.getByTestId('home-project-search'), { target: { value: '归档项目乙' } })
    await waitFor(() => expect(screen.getByTestId('home-project-archived-matches')).toBeTruthy())
    expect(screen.getByTestId('home-project-archived-matches').textContent).toBe('已归档的项目里有 1 个匹配')

    // THE FLIP: a query matching BOTH partitions still offers the pointer —
    // one active match on the grid, two archived matches behind the line.
    fireEvent.change(screen.getByTestId('home-project-search'), { target: { value: '项目' } })
    await waitFor(() => expect(screen.getByTestId('home-project-archived-matches').textContent).toBe('已归档的项目里有 2 个匹配'))
    expect(activeCard('pj-live')).toBeTruthy()

    // The click carries the word: the archived page opens PRE-FILTERED, the
    // pill names it, the grid answers with exactly the matching card, and
    // the back link promises 首页 (straight-from-home entry).
    await openArchivedViaPointer('归档项目乙')
    expect(screen.getByTestId('archived-filter-pill').textContent).toBe('筛选：归档项目乙')
    expect(screen.getByTestId('archived-filter-clear').textContent).toBe('清除筛选')
    expect(screen.getAllByTestId('archived-project-card')).toHaveLength(1)
    expect(archivedCard('pj-arch-b').getAttribute('data-product-space-id')).toBe('pj-arch-b')
    expect(screen.getByTestId('archived-projects-back').textContent).toBe('‹ 首页')

    // 清除筛选 → the full unfiltered partition, the pill row gone.
    fireEvent.click(screen.getByTestId('archived-filter-clear'))
    await waitFor(() => expect(screen.getAllByTestId('archived-project-card')).toHaveLength(2))
    expect(screen.queryByTestId('archived-filter-row')).toBeNull()

    // Back walks home (the recorded target) — the home hub surface returns.
    fireEvent.click(screen.getByTestId('archived-projects-back'))
    await waitFor(() => expect(screen.getByTestId('home-app-hub')).toBeTruthy())
    unmount()
  })

  it('无归档命中不出指针、通用无匹配提示保持；头链进入＝无筛选、回「‹ 全部项目」', async () => {
    wireProjects = [activeWireProject('pj-live', '在册项目甲')]
    setArchivedAnswer([archivedWireRow('pj-arch-a', 'Archive Alpha')])
    const { unmount } = render(homeTreeWithClientPage())
    await waitFor(() => expect(activeCard('pj-live')).toBeTruthy())

    // No archived match → the plain hint, never the pointer.
    fireEvent.change(screen.getByTestId('home-project-search'), { target: { value: '不存在' } })
    expect(screen.queryByTestId('home-project-archived-matches')).toBeNull()
    expect(screen.getByTestId('home-project-no-matches').textContent).toBe('没有匹配的项目')
    fireEvent.change(screen.getByTestId('home-project-search'), { target: { value: '' } })

    // The header-link walk: 全部项目 →「已归档 (N) ›」— the UNFILTERED entry
    // (头链＝无筛选) and the back link keeps promising 全部项目.
    fireEvent.click(screen.getByTestId('home-project-all-link'))
    await waitFor(() => expect(screen.getByTestId('all-projects-page')).toBeTruthy())
    expect(screen.getByTestId('home-project-archived-link').textContent).toBe('已归档 (1)')
    fireEvent.click(screen.getByTestId('home-project-archived-link'))
    await waitFor(() => expect(screen.getByTestId('archived-projects-page')).toBeTruthy())
    expect(screen.queryByTestId('archived-filter-row')).toBeNull()
    expect(screen.getAllByTestId('archived-project-card')).toHaveLength(1)
    expect(screen.getByTestId('archived-projects-back').textContent).toBe('‹ 全部项目')

    // Back pops to the 全部项目 page (the recorded walk).
    fireEvent.click(screen.getByTestId('archived-projects-back'))
    await waitFor(() => expect(screen.getByTestId('all-projects-page')).toBeTruthy())
    unmount()
  })
})

describe('POO-586 全归档空态三态（home-project-empty 共用容器）', () => {
  it('归档读 ok 且归档≥1：「项目都已归档」＋次级「查看已归档项目」，点击进归档页、回「‹ 首页」', async () => {
    wireProjects = []
    setArchivedAnswer([archivedWireRow('pj-arch-a', 'Archive Alpha')])
    const { unmount } = render(homeTreeWithClientPage())
    await waitFor(() => expect(screen.getByTestId('home-project-empty-view-archived')).toBeTruthy())
    expect(screen.getByTestId('home-project-empty').textContent).toContain('项目都已归档')
    expect(screen.getByTestId('home-project-empty').textContent).toContain('查看已归档项目')
    expect(screen.getByTestId('home-project-empty').textContent).not.toContain('还没有项目')
    // The same face serves the 全部项目 page (one shared node). The all-link
    // is NOT rendered on an all-archived directory (0 unarchived — nothing to
    // hand over), so the walk rides the route stack directly.
    act(() => { capturedClientPage?.navigate({ kind: 'all-projects' }) })
    await waitFor(() => expect(screen.getByTestId('all-projects-page')).toBeTruthy())
    expect(screen.getByTestId('home-project-empty').textContent).toContain('项目都已归档')
    expect(screen.getByTestId('home-project-empty-view-archived')).toBeTruthy()
    act(() => { capturedClientPage?.navigate({ kind: 'home' }) })
    await waitFor(() => expect(screen.getByTestId('home-app-hub')).toBeTruthy())

    // The button IS the straight-from-home entry: route push + back target.
    fireEvent.click(screen.getByTestId('home-project-empty-view-archived'))
    await waitFor(() => expect(screen.getByTestId('archived-projects-page')).toBeTruthy())
    expect(screen.queryByTestId('archived-filter-row')).toBeNull()
    expect(screen.getByTestId('archived-projects-back').textContent).toBe('‹ 首页')
    fireEvent.click(screen.getByTestId('archived-projects-back'))
    await waitFor(() => expect(screen.getByTestId('home-app-hub')).toBeTruthy())
    unmount()
  })

  it('归档读未 settle：判定中＝共享骨架（review S3/S4）——空态区不渲染、骨架在', async () => {
    wireProjects = []
    pmListArchivedSpy.mockImplementationOnce(async () => new Promise(() => {}))
    const { unmount } = render(homeTreeWithClientPage())
    // The directory read settles ready-empty; the archived read never does —
    // flush the microtask queue past the directory settle. The pending window
    // renders the SHARED loading skeleton (判定中＝骨架 — the section is
    // provably alive, not silently blank), and neither empty face shows.
    await waitFor(() => expect(pmListProjectsSpy.mock.calls.length).toBeGreaterThanOrEqual(1))
    await act(async () => { await Promise.resolve() })
    await act(async () => { await Promise.resolve() })
    expect(screen.queryByTestId('home-project-empty')).toBeNull()
    expect(screen.queryByTestId('home-project-empty-view-archived')).toBeNull()
    expect(screen.queryAllByTestId('home-project-card')).toHaveLength(0)
    // review S4: the falsifiable half — the skeleton MUST be there (the old
    // all-absence assertions also passed for a crashed/blank section).
    expect(screen.getByTestId('home-project-loading')).toBeTruthy()
    unmount()
  })

  it('归档读失败：维持「还没有项目」现状（已知局限——失败读证明不了全归档）', async () => {
    wireProjects = []
    pmListArchivedSpy.mockImplementation(async () => { throw new Error('transport down') })
    const { unmount } = render(homeTreeWithClientPage())
    await waitFor(() => expect(screen.getByTestId('home-project-empty')).toBeTruthy())
    expect(screen.getByTestId('home-project-empty').textContent).toBe('还没有项目，点右上角「创建项目」开始')
    expect(screen.queryByTestId('home-project-empty-view-archived')).toBeNull()
    unmount()
  })
})

describe('POO-586 归档 toast 双槽与「查看」跳转', () => {
  it('归档成功：8s 停留、action=查看、cancel=取消；点「查看」激活首页页签并落到归档页', async () => {
    wireProjects = [activeWireProject('pj-toast', '置顶项目', { myRole: 'manager' })]
    setArchivedAnswer([])
    render(homeTreeWithClientPage())
    await waitFor(() => expect(activeCard('pj-toast')).toBeTruthy())
    // The archive entry rides the C-02 verdict (the archived read must settle
    // first — the card itself paints cache/wire-fast).
    await waitFor(() => expect(activeCard('pj-toast').querySelector('[data-testid="home-project-menu-archive"]')).toBeTruthy())

    fireEvent.click(activeCard('pj-toast').querySelector('[data-testid="home-project-menu-archive"]')!)
    await waitFor(() => expect(pmArchiveProjectSpy).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(toastSuccessSpy).toHaveBeenCalledTimes(1))
    expect(toastSuccessSpy.mock.calls[0]?.[0]).toBe('已归档「置顶项目」')
    const options = toastSuccessSpy.mock.calls[0]?.[1] as {
      duration: number
      action: { label: string; onClick: () => void }
      cancel: { label: string; onClick: () => void }
    }
    expect(options.duration).toBe(8000)
    expect(options.action.label).toBe('查看')
    expect(options.cancel.label).toBe('取消')

    // 查看 = activateHome (the tab rises even if the toast outlived the home
    // surface) + the archived route push, unfiltered, back target home.
    options.action.onClick()
    await waitFor(() => expect(activateHomeSpy).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByTestId('archived-projects-page')).toBeTruthy())
    expect(screen.queryByTestId('archived-filter-row')).toBeNull()
    expect(screen.getByTestId('archived-projects-back').textContent).toBe('‹ 首页')
  })

  it('归档 toast 的「取消」＝既有取消归档写；成功后双列表重读、卡片回默认清单', async () => {
    wireProjects = [activeWireProject('pj-undo', '可撤销项目', { myRole: 'manager' })]
    setArchivedAnswer([])
    // The archive write succeeds → the wire fixture flips inside the write so
    // the follow-up re-reads honestly drop the card (a real r4 default list
    // excludes archived rows).
    pmArchiveProjectSpy.mockImplementationOnce(async () => {
      wireProjects = []
    })
    render(homeTreeWithClientPage())
    await waitFor(() => expect(activeCard('pj-undo')).toBeTruthy())
    // The archive entry rides the C-02 verdict (see the toast test above).
    await waitFor(() => expect(activeCard('pj-undo').querySelector('[data-testid="home-project-menu-archive"]')).toBeTruthy())

    fireEvent.click(activeCard('pj-undo').querySelector('[data-testid="home-project-menu-archive"]')!)
    await waitFor(() => expect(toastSuccessSpy).toHaveBeenCalledTimes(1))
    const options = toastSuccessSpy.mock.calls[0]?.[1] as { cancel: { onClick: () => void } }

    // The card left the default lists (the re-reads after the archive write).
    await waitFor(() => expect(screen.queryAllByTestId('home-project-card')).toHaveLength(0))
    // review fix 2 (小项5): pin the "directory SETTLED" premise — the wire
    // re-read persisted its verified-empty answer, so the empty grid above is
    // settled truth, not a cache flash (the falsifiable half of this test's
    // setup).
    expect(readProjectDirectoryCache(ACCOUNT_ID, CURRENT_ORG_ID)).toEqual([])

    // The restore write flips the fixtures back BEFORE its re-reads fire.
    pmRestoreProjectSpy.mockImplementationOnce(async () => {
      wireProjects = [activeWireProject('pj-undo', '可撤销项目', { myRole: 'manager' })]
    })
    options.cancel.onClick()
    await waitFor(() => expect(pmRestoreProjectSpy).toHaveBeenCalledTimes(1))
    // The REAL seam merges the projectId into the scope envelope (the mocked
    // suites keep it a second argument — this file exercises the real lib).
    expect(pmRestoreProjectSpy.mock.calls[0]?.[0]).toEqual({
      accountId: ACCOUNT_ID,
      productSpaceId: CURRENT_ORG_ID,
      organizationEnterpriseId: `ent-${CURRENT_ORG_ID}`,
      projectId: 'pj-undo',
    })
    await waitFor(() => expect(activeCard('pj-undo')).toBeTruthy())
  })
})

describe('POO-586 review：取消归档失败文案共用（toast 取消路径）', () => {
  it('权限类失败（coded prj_forbidden）→「恢复需联系管理员」；普通失败→既有通用文案', async () => {
    wireProjects = [activeWireProject('pj-undo', '可撤销项目', { myRole: 'manager' })]
    setArchivedAnswer([])
    render(homeTreeWithClientPage())
    await waitFor(() => expect(activeCard('pj-undo')).toBeTruthy())
    await waitFor(() => expect(activeCard('pj-undo').querySelector('[data-testid="home-project-menu-archive"]')).toBeTruthy())
    fireEvent.click(activeCard('pj-undo').querySelector('[data-testid="home-project-menu-archive"]')!)
    await waitFor(() => expect(toastSuccessSpy).toHaveBeenCalledTimes(1))
    const options = toastSuccessSpy.mock.calls[0]?.[1] as { cancel: { onClick: () => void } }

    // 403: the coded bridge error survives; the honest member copy surfaces —
    // through the SHARED unarchiveFailureCopy (review P0-1: the same helper
    // the TopBar badge's own executor speaks, so the entry surfaces cannot
    // drift).
    pmRestoreProjectSpy.mockImplementationOnce(async () => {
      throw new Error(encodeRpcErrorCodeInMessage('prj_forbidden', 'forbidden'))
    })
    options.cancel.onClick()
    await waitFor(() => expect(toastErrorSpy).toHaveBeenCalledTimes(1))
    expect(toastErrorSpy.mock.calls[0]?.[0]).toBe('恢复需联系管理员')

    // Any other failure keeps the generic copy (HOME5-A-13).
    pmRestoreProjectSpy.mockImplementationOnce(async () => { throw new Error('transport down') })
    options.cancel.onClick()
    await waitFor(() => expect(toastErrorSpy).toHaveBeenCalledTimes(2))
    expect(toastErrorSpy.mock.calls[1]?.[0]).toBe('取消归档失败，请稍后重试')
    cleanup()
  })
})

describe('POO-586 review fix 2 P1：首页挂载时目录 updated 事件驱动双列表重读', () => {
  it('总线 updated（徽标恢复成功广播，同 AppShell 设置保存通道）→ reloadProjects＋reloadArchived 重发、归档卡回默认清单、空态面翻转', async () => {
    wireProjects = []
    setArchivedAnswer([archivedWireRow('pj-restored', '恢复项目')])
    render(homeTreeWithClientPage())
    // The all-archived empty face is up: the stale-value complaint's exact
    // surface (网格/计数/指针/空态 all read the settled lists).
    await waitFor(() => expect(screen.getByTestId('home-project-empty-view-archived')).toBeTruthy())
    const projectReadsBefore = pmListProjectsSpy.mock.calls.length
    const archivedReadsBefore = pmListArchivedSpy.mock.calls.length

    // The fixtures flip (the restore write landed on the wire), then the
    // success broadcast fires — the SAME event shape AppShell's settings
    // save publishes.
    wireProjects = [activeWireProject('pj-restored', '恢复项目')]
    setArchivedAnswer([])
    act(() => {
      publishProjectUpdated({
        id: 'pj-restored',
        name: '恢复项目',
        organizationProductSpaceId: CURRENT_ORG_ID,
        organizationEnterpriseId: `ent-${CURRENT_ORG_ID}`,
        myRole: 'member',
      })
    })

    // BOTH lists re-read (the directive: the same dual re-read the card/toast
    // path runs — no new event type, the existing `updated` channel).
    await waitFor(() => expect(pmListProjectsSpy.mock.calls.length).toBeGreaterThan(projectReadsBefore))
    await waitFor(() => expect(pmListArchivedSpy.mock.calls.length).toBeGreaterThan(archivedReadsBefore))
    // The card returns to the default list and the all-archived empty face
    // is gone — without any tab switch.
    await waitFor(() => expect(activeCard('pj-restored')).toBeTruthy())
    expect(screen.queryByTestId('home-project-empty-view-archived')).toBeNull()
    cleanup()
  })
})

describe('POO-586 review S1：归档页 back 标签由路由栈推导', () => {
  it('HomePage 卸载后点 toast「查看」→ 重挂载的归档页标签按真实栈命名（‹ 首页），back 落点与标签一致', async () => {
    wireProjects = [activeWireProject('pj-view', '可查看项目', { myRole: 'manager' })]
    setArchivedAnswer([])
    render(homeTreeWithToggle())
    await waitFor(() => expect(activeCard('pj-view')).toBeTruthy())
    await waitFor(() => expect(activeCard('pj-view').querySelector('[data-testid="home-project-menu-archive"]')).toBeTruthy())
    fireEvent.click(activeCard('pj-view').querySelector('[data-testid="home-project-menu-archive"]')!)
    await waitFor(() => expect(toastSuccessSpy).toHaveBeenCalledTimes(1))
    const options = toastSuccessSpy.mock.calls[0]?.[1] as { action: { onClick: () => void } }

    // The toast outlives the surface: HomePage unmounts (the user switched
    // tabs), the stale 「查看」 closure fires against the still-living route
    // provider, then the directory owner remounts INTO the pushed route.
    act(() => { toggleHomePageVisibility?.(true) })
    expect(screen.queryByTestId('home-app-hub')).toBeNull()
    options.action.onClick()
    act(() => { toggleHomePageVisibility?.(false) })
    await waitFor(() => expect(screen.getByTestId('archived-projects-page')).toBeTruthy())
    // The stack is [home, archived-projects] — the parent route is home, so
    // the label names 首页 (the former recorded target died with the old
    // mount and would have relabeled this link 「‹ 全部项目」).
    expect(screen.getByTestId('archived-projects-back').textContent).toBe('‹ 首页')
    // The label told the truth: back pops to the home hub.
    fireEvent.click(screen.getByTestId('archived-projects-back'))
    await waitFor(() => expect(screen.getByTestId('home-app-hub')).toBeTruthy())
    cleanup()
  })
})
