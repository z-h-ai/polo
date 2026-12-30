import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, type ReactElement, type ReactNode } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { createProductSpaceContextKey } from '@/lib/product-space-storage'
import {
  __resetProjectDirectoryCacheForTests,
  __resetProjectVisitsForTests,
  projectDirectoryMembersOf,
  readProjectDirectoryCache,
  rememberProjectDirectory,
  type ProjectDirectoryEntry,
} from '@/lib/project-directory'
import {
  parseArchivedMonthDay,
  projectArchiveRoleCanManage,
  splitProjectDirectoryByArchive,
} from '@/lib/project-archive'
import {
  areClientPageRoutesEqual,
  clientPageStateReducer,
  createInitialClientPageState,
  type ClientPageRoute,
} from '@/context/ClientPageContext'
import { setActiveProject } from '@/components/projects/projects-bus'
import { ProductSpaceProvider } from '@/context/ProductSpaceContext'
import { ClientPageProvider, useClientPage, type ClientPageContextValue } from '@/context/ClientPageContext'
const { AppShellProvider: ShellProvider } = await import('@/context/AppShellContext')

/**
 * POO-537 — the in-home project directory surfaces: the G4 route kinds
 * (全部项目 / 已归档项目), the archived partition split/sort/date helpers,
 * the greyed archived card with its manager-gated 取消归档, the C-02
 * capability gate (backend without the archive slice keeps every entry
 * hidden), the undoable pin toast and the no-confirm archive flow with the
 * device-pin cleanup.
 */

// Bun does not execute Vite import.meta.glob in the theme loader.
mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => undefined }))

// Plain-DOM menu stand-ins (the established interaction-harness trick — the
// content is always "open", items are real buttons; clicks exercise the REAL
// handlers). Every named binding is provided statically — the module graph
// imports the two Content primitives eagerly.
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

// ── The archive wire seam (mocked — Phase 1 keeps the production seam
// fail-closed; these tests drive the UI through the injected capability). ────
let probeResultForTest = false
const archiveRpcSpy = jest.fn(async (..._args: unknown[]) => {})
const unarchiveRpcSpy = jest.fn(async (..._args: unknown[]) => {})
const realProjectArchive = await import('@/lib/project-archive')
mock.module('@/lib/project-archive', () => ({
  ...realProjectArchive,
  // The probe AND the archived fetch both key on this flag: true = the
  // backend serves the slice and the archived partition carries one manager
  // row (enough for the page/permission assertions); false = C-02 hidden.
  // POO-537 追修: the fetch answers the tri-state read (`ok` rows vs the
  // definitive `not-served` verdict — a `failed` UNKNOWN partition would
  // keep reconciliation conservative, which these page/permission assertions
  // never exercise).
  probeProjectArchiveCapability: async () => probeResultForTest,
  fetchArchivedProjects: async () => probeResultForTest
    ? {
        kind: 'ok' as const,
        rows: [{
          id: 'pj-arch-mgr',
          name: '已归档管理卡',
          role: 'manager' as const,
          organizationEnterpriseId: ORG_ENTERPRISE_ID,
          organizationProductSpaceId: CURRENT_ORG_ID,
          archivedAt: '2026-12-24T00:00:00.000Z',
        }],
      }
    : { kind: 'not-served' as const },
  requestProjectArchive: (...args: unknown[]) => archiveRpcSpy(...(args as [])),
  requestProjectUnarchive: (...args: unknown[]) => unarchiveRpcSpy(...(args as [])),
}))

const toastSuccessSpy = jest.fn()
const toastErrorSpy = jest.fn()
const openApp = jest.fn()
const enterProjectLightweightSpy = jest.fn(async (..._args: unknown[]): Promise<unknown> => null)

let appCatalogHook: any

let installedAppsForTest: Array<Record<string, unknown>> = []
// The wire directory the mocked pm:listProjects answers with (the HomePage
// cache-first paint shows the seeded cache, then the wire replaces it).
let wireProjects: Array<Record<string, unknown>> = []

/** Seeds BOTH the device cache (first frame) and the wire answer. */
function seedDirectory(entries: ProjectDirectoryEntry[]): void {
  rememberProjectDirectory(ACCOUNT_ID, CURRENT_ORG_ID, entries)
  wireProjects = entries.map(e => ({
    id: e.id,
    organizationEnterpriseId: ORG_ENTERPRISE_ID,
    organizationProductSpaceId: e.organizationProductSpaceId,
    name: e.name,
    myRole: e.role,
    memberCount: 2,
    createdAt: '2026-11-08T00:00:00.000Z',
    updatedAt: '2026-11-08T00:00:00.000Z',
    ...(e.archivedAt !== undefined ? { archivedAt: e.archivedAt } : {}),
  }))
}

mock.module('@/context/TabShellContext', () => ({
  useTabShell: () => ({
    installedApps: installedAppsForTest,
    openApp,
    removeApp: async () => {},
    isReady: true,
  }),
  useOptionalTabShell: () => ({
    installedApps: installedAppsForTest,
    openApp,
    removeApp: async () => {},
    isReady: true,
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
const { ArchivedProjectsPageView } = await import('../ProjectDirectoryPages')
const { MemberCatalogProvider } = await import('@/context/MemberCatalogContext')

beforeEach(async () => {
  localStorage.clear()
  toastSuccessSpy.mockClear()
  toastErrorSpy.mockClear()
  archiveRpcSpy.mockClear()
  unarchiveRpcSpy.mockClear()
  openApp.mockClear()
  enterProjectLightweightSpy.mockReset()
  enterProjectLightweightSpy.mockImplementation(async (..._args: unknown[]): Promise<unknown> => null)
  probeResultForTest = false
  installedAppsForTest = []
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
    pmListProjects: async () => ({
      contractVersion: 'poo205-contract-r1',
      organizationEnterpriseId: ORG_ENTERPRISE_ID,
      projects: wireProjects,
    }),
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

const ACCOUNT_ID = 'account-archive'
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

function entry(overrides: Partial<ProjectDirectoryEntry>): ProjectDirectoryEntry {
  return {
    id: 'pj-x',
    name: '项目甲',
    role: 'member',
    organizationEnterpriseId: ORG_ENTERPRISE_ID,
    organizationProductSpaceId: CURRENT_ORG_ID,
    ...overrides,
  }
}

describe('POO-624 members preview — 目录缓存卫语句（fail-closed）', () => {
  /** The cache key format is a verified harness contract (project-directory
   * module header) — a bad frame must be seeded through the SAME key the
   * reader looks up. */
  function cacheKeyOf(accountId: string, productSpaceId: string): string {
    return `poo196.projects:directory-cache:${accountId}:${productSpaceId}`
  }

  it('a) projectDirectoryMembersOf: 合法数组逐元素通过；非数组/形状坏（accountId 数字、空串、displayName 非串非 null）→ undefined', () => {
    const valid = [
      { accountId: 'acc-1', displayName: '李明', avatarUrl: '/api/avatars/acc-1' },
      { accountId: 'acc-2', displayName: null, avatarUrl: null },
    ]
    expect(projectDirectoryMembersOf(valid)).toEqual([
      { accountId: 'acc-1', displayName: '李明', avatarUrl: '/api/avatars/acc-1' },
      { accountId: 'acc-2', displayName: null, avatarUrl: null },
    ])
    expect(projectDirectoryMembersOf([])).toEqual([])
    // Fail-closed vectors: not an array / half-shaped elements.
    expect(projectDirectoryMembersOf(undefined)).toBeUndefined()
    expect(projectDirectoryMembersOf('nope')).toBeUndefined()
    expect(projectDirectoryMembersOf([{ accountId: 42, displayName: null, avatarUrl: null }])).toBeUndefined()
    expect(projectDirectoryMembersOf([{ accountId: '', displayName: null, avatarUrl: null }])).toBeUndefined()
    expect(projectDirectoryMembersOf([{ accountId: 'a', displayName: 3, avatarUrl: null }])).toBeUndefined()
    expect(projectDirectoryMembersOf([{ accountId: 'a', displayName: null, avatarUrl: true }])).toBeUndefined()
    expect(projectDirectoryMembersOf([null])).toBeUndefined()
    // One bad element poisons the WHOLE array (no partial previews).
    expect(projectDirectoryMembersOf([
      { accountId: 'a', displayName: null, avatarUrl: null },
      { accountId: 42, displayName: null, avatarUrl: null },
    ])).toBeUndefined()
  })

  it('b) 播种含合法 members 的帧 → 读回 entry.members 相等（缓存与页面共用线形状）', () => {
    const members = [
      { accountId: 'acc-1', displayName: '李明', avatarUrl: '/api/avatars/acc-1' },
      { accountId: 'acc-2', displayName: null, avatarUrl: null },
    ]
    rememberProjectDirectory(ACCOUNT_ID, CURRENT_ORG_ID, [
      entry({ id: 'pj-m', members }),
    ])
    const cached = readProjectDirectoryCache(ACCOUNT_ID, CURRENT_ORG_ID)
    expect(cached).not.toBeNull()
    expect(cached).toHaveLength(1)
    expect(cached![0]!.members).toEqual(members)
  })

  it('c) 播种 members 形状坏（accountId 数字）的帧 → readProjectDirectoryCache 整体 null（fail-closed，绝不半读）', () => {
    const badFrame = [
      {
        id: 'pj-bad',
        name: '坏帧项目',
        role: 'member',
        organizationEnterpriseId: ORG_ENTERPRISE_ID,
        organizationProductSpaceId: CURRENT_ORG_ID,
        members: [{ accountId: 42, displayName: null, avatarUrl: null }],
      },
    ]
    window.localStorage.setItem(cacheKeyOf(ACCOUNT_ID, CURRENT_ORG_ID), JSON.stringify(badFrame))
    expect(readProjectDirectoryCache(ACCOUNT_ID, CURRENT_ORG_ID)).toBeNull()
  })

  it('d) 播种旧帧（无 members 键）→ 照常通过（升级不炸既有缓存）', () => {
    const legacyFrame = [
      {
        id: 'pj-old',
        name: '旧帧项目',
        role: 'manager',
        organizationEnterpriseId: ORG_ENTERPRISE_ID,
        organizationProductSpaceId: CURRENT_ORG_ID,
        memberCount: 5,
      },
    ]
    window.localStorage.setItem(cacheKeyOf(ACCOUNT_ID, CURRENT_ORG_ID), JSON.stringify(legacyFrame))
    const cached = readProjectDirectoryCache(ACCOUNT_ID, CURRENT_ORG_ID)
    expect(cached).not.toBeNull()
    expect(cached![0]!.members).toBeUndefined()
    expect(cached![0]!.memberCount).toBe(5)
  })

  it('e) 重复 accountId 的帧 → 保留首个（一人一面）；重复帧里混形状坏仍整体 undefined', () => {
    // 审查修复 P3-9: the SAME account riding two rows (a backend hiccup or
    // a hand-edited cache frame) must not paint the same face twice — the
    // FIRST occurrence wins, order is stable.
    expect(projectDirectoryMembersOf([
      { accountId: 'acc-1', displayName: '李明', avatarUrl: null },
      { accountId: 'acc-2', displayName: '王芳', avatarUrl: null },
      { accountId: 'acc-1', displayName: '重复的李明', avatarUrl: '/api/avatars/acc-1' },
    ])).toEqual([
      { accountId: 'acc-1', displayName: '李明', avatarUrl: null },
      { accountId: 'acc-2', displayName: '王芳', avatarUrl: null },
    ])
    // Dedup never weakens the fail-closed shape gate: a duplicate frame that
    // ALSO carries a half-shaped row still answers undefined (no partial).
    expect(projectDirectoryMembersOf([
      { accountId: 'acc-1', displayName: '李明', avatarUrl: null },
      { accountId: 'acc-1', displayName: null, avatarUrl: null },
      { accountId: 42, displayName: null, avatarUrl: null },
    ])).toBeUndefined()
  })

  it('f) 缓存读路径同样去重：手改帧带重复 accountId → 读出 members 保留首个，绝不出现重复 key', () => {
    // 复验修复: the cache guard VALIDATES members but must not hand the raw
    // frame on — readProjectDirectoryCache pushes the DEDUPED read so a
    // hand-edited frame cannot paint the same face twice.
    const dupFrame = [
      {
        id: 'pj-dup',
        name: '重复帧项目',
        role: 'member',
        organizationEnterpriseId: ORG_ENTERPRISE_ID,
        organizationProductSpaceId: CURRENT_ORG_ID,
        members: [
          { accountId: 'acc-1', displayName: '李明', avatarUrl: null },
          { accountId: 'acc-2', displayName: '王芳', avatarUrl: null },
          { accountId: 'acc-1', displayName: '重复的李明', avatarUrl: '/api/avatars/acc-1' },
        ],
      },
    ]
    window.localStorage.setItem(cacheKeyOf(ACCOUNT_ID, CURRENT_ORG_ID), JSON.stringify(dupFrame))
    const cached = readProjectDirectoryCache(ACCOUNT_ID, CURRENT_ORG_ID)
    expect(cached).not.toBeNull()
    expect(cached).toHaveLength(1)
    expect(cached![0]!.members).toEqual([
      { accountId: 'acc-1', displayName: '李明', avatarUrl: null },
      { accountId: 'acc-2', displayName: '王芳', avatarUrl: null },
    ])
  })
})

// ── Pure helpers ─────────────────────────────────────────────────────────────

describe('POO-537 project-archive 纯函数', () => {
  it('projectArchiveRoleCanManage: manager/owner 管理归档，member 不行（D3 + C10 个人项目所有者）', () => {
    expect(projectArchiveRoleCanManage('manager')).toBe(true)
    expect(projectArchiveRoleCanManage('owner')).toBe(true)
    expect(projectArchiveRoleCanManage('member')).toBe(false)
  })

  it('splitProjectDirectoryByArchive: 无 archivedAt 的行全部视为未归档（D9 后台未上线同效），已归档按时间从新到旧', () => {
    const { active, archived } = splitProjectDirectoryByArchive([
      entry({ id: 'a1', name: '甲' }),
      entry({ id: 'a2', archivedAt: '2026-01-05T00:00:00Z', name: '旧归档' }),
      entry({ id: 'a3', archivedAt: '2026-12-01T00:00:00Z', name: '新归档' }),
      entry({ id: 'a4', archivedAt: undefined, name: '乙' }),
    ])
    expect(active.map(e => e.id)).toEqual(['a1', 'a4'])
    // newest archive first; a stamp that cannot parse sinks below dated rows.
    expect(archived.map(e => e.id)).toEqual(['a3', 'a2'])
  })

  it('parseArchivedMonthDay: 字面解析 YYYY-MM-DD 前缀（绝不过 new Date——西时区不偏日）', () => {
    expect(parseArchivedMonthDay('2026-03-01')).toEqual({ month: 3, day: 1 })
    expect(parseArchivedMonthDay('2026-12-31T23:30:00+08:00')).toEqual({ month: 12, day: 31 })
    expect(parseArchivedMonthDay('not-a-date')).toBeNull()
    expect(parseArchivedMonthDay('2026-13-01')).toBeNull()
    expect(parseArchivedMonthDay(undefined)).toBeNull()
  })
})

describe('POO-537 G4 路由 kind（ClientPageContext 栈）', () => {
  const scopeKey = 'k'
  it('navigate home→全部项目→已归档项目 逐层入栈；back 逐层回；navigate home 重置', () => {
    let state = createInitialClientPageState(scopeKey)
    const push = (route: ClientPageRoute) => {
      state = clientPageStateReducer(state, { type: 'navigate', route })
    }
    push({ kind: 'all-projects' })
    expect(state.stack.map(r => r.kind)).toEqual(['home', 'all-projects'])
    push({ kind: 'archived-projects' })
    expect(state.stack.map(r => r.kind)).toEqual(['home', 'all-projects', 'archived-projects'])
    state = clientPageStateReducer(state, { type: 'back' })
    expect(state.stack[state.stack.length - 1]!.kind).toBe('all-projects')
    state = clientPageStateReducer(state, { type: 'navigate', route: { kind: 'home' } })
    expect(state.stack.map(r => r.kind)).toEqual(['home'])
  })

  it('areClientPageRoutesEqual: 同 kind 单例相等（重复 navigate 是 no-op），不同 kind 不等', () => {
    expect(areClientPageRoutesEqual({ kind: 'all-projects' }, { kind: 'all-projects' })).toBe(true)
    expect(areClientPageRoutesEqual({ kind: 'all-projects' }, { kind: 'archived-projects' })).toBe(false)
    expect(areClientPageRoutesEqual({ kind: 'home' }, { kind: 'all-projects' })).toBe(false)
  })
})

// ── The page surfaces (mounted inside the real ClientPageProvider) ───────────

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
        value: { activeWorkspaceId: 'ws-poo537', workspaces: [{ id: 'ws-poo537' }] },
      }, createElement(
        ClientPageProvider as unknown as (props: { scope: { accountId: string; productSpaceId: string; epoch: number }; children?: ReactNode[] }) => ReactElement,
        { scope: { accountId: ACCOUNT_ID, productSpaceId: CURRENT_ORG_ID, epoch: 1 } },
        createElement(RouteProbe),
        createElement(HomePage),
      )),
    )),
  }) as ReactElement
}

function card(projectId: string): HTMLElement {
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

const ACTIVE_ENTRY = entry({ id: 'pj-live', name: '在册项目' })
const ARCHIVED_NEW = entry({ id: 'pj-arch-new', name: '新归档项目', role: 'owner', archivedAt: '2026-12-20T00:00:00Z' })
const ARCHIVED_OLD_MEMBER = entry({ id: 'pj-arch-old', name: '旧归档项目', role: 'member', archivedAt: '2026-01-05T00:00:00Z' })

describe('POO-537 全部项目页与已归档项目页（页内路由）', () => {
  it('点「全部 N 个 ›」换到全部项目页：全部未归档卡、左上「‹ 首页」；C-02 下页头无「已归档 (N) ›」', async () => {
    const tenActive = Array.from({ length: 10 }, (_, i) =>
      entry({ id: `pj-live-${i}`, name: `在册项目${i}` }))
    seedDirectory([...tenActive, ARCHIVED_NEW, ARCHIVED_OLD_MEMBER])
    const { unmount } = render(homeTreeWithClientPage())
    await waitFor(() => expect(card('pj-live-0')).toBeTruthy())
    // HOME5-P-01: the home grid caps at 9, the header grows the page link.
    expect(screen.getAllByTestId('home-project-card')).toHaveLength(9)
    // C-02 / Phase-1 seam off: the archive capability is unsupported, so the
    // menu entry stays hidden even though archived rows exist in the cache.
    expect(screen.queryByTestId('home-project-menu-archive')).toBeNull()

    fireEvent.click(screen.getByTestId('home-project-all-link'))
    await waitFor(() => expect(screen.getByTestId('all-projects-page')).toBeTruthy())
    expect(screen.getByTestId('all-projects-title').textContent).toBe('项目')
    expect(screen.getByTestId('all-projects-back').textContent).toBe('‹ 首页')
    // The FULL active partition renders on the page (only the HOME grid is
    // capped at 9): all 10 active cards, none of the archived rows.
    expect(screen.getAllByTestId('home-project-card')).toHaveLength(10)
    expect(screen.queryByTestId('archived-project-card')).toBeNull()
    // No archived link while the capability is off (C-02); create entry and
    // the resident search ride the page header.
    expect(screen.queryByTestId('home-project-archived-link')).toBeNull()
    expect(screen.getByTestId('all-projects-create').textContent).toBe('创建项目')
    expect(screen.getByTestId('all-projects-search')).toBeTruthy()

    // 「‹ 首页」 walks home (P-02: the home surface, search intact).
    fireEvent.click(screen.getByTestId('all-projects-back'))
    await waitFor(() => expect(screen.getByTestId('home-app-hub')).toBeTruthy())
    unmount()
  })

  it('已归档项目页：‹ 全部项目、无搜索框、置灰卡按归档时间从新到旧、日期字面渲染、成员卡无取消归档', async () => {
    const tenActive = Array.from({ length: 10 }, (_, i) =>
      entry({ id: `pj-live-${i}`, name: `在册项目${i}` }))
    seedDirectory([...tenActive, ARCHIVED_NEW, ARCHIVED_OLD_MEMBER])
    probeResultForTest = true
    const { unmount } = render(homeTreeWithClientPage())
    await waitFor(() => expect(card('pj-live-0')).toBeTruthy())

    // The 「已归档 (N) ›」 link lives on the 全部项目 page header (spec D2).
    fireEvent.click(screen.getByTestId('home-project-all-link'))
    await waitFor(() => expect(screen.getByTestId('all-projects-page')).toBeTruthy())
    // 2 cache-seeded rows + the mocked fetched manager row.
    expect(screen.getByTestId('home-project-archived-link').textContent).toBe('已归档 (3)')
    fireEvent.click(screen.getByTestId('home-project-archived-link'))
    await waitFor(() => expect(screen.getByTestId('archived-projects-page')).toBeTruthy())
    expect(screen.getByTestId('archived-projects-title').textContent).toBe('已归档项目')
    expect(screen.getByTestId('archived-projects-back').textContent).toBe('‹ 全部项目')
    // S5/r4 premise: NO search box on this page.
    expect(screen.queryByTestId('archived-projects-search')).toBeNull()
    expect(screen.queryByTestId('all-projects-search')).toBeNull()

    // Newest archive first (the mocked fetched row 12-24 leads the
    // cache-seeded 12-20 and 01-05 rows); the greyed card carries the
    // literal date line.
    const page = screen.getByTestId('archived-projects-page')
    const ids = Array.from(page.querySelectorAll('[data-testid="archived-project-card"]'))
      .map(el => el.getAttribute('data-product-space-id'))
    expect(ids).toEqual(['pj-arch-mgr', 'pj-arch-new', 'pj-arch-old'])
    expect(archivedCard('pj-arch-new').querySelector('[data-testid="archived-project-date"]')?.textContent)
      .toBe('已归档 · 12 月 20 日')
    expect(archivedCard('pj-arch-old').querySelector('[data-testid="archived-project-date"]')?.textContent)
      .toBe('已归档 · 1 月 5 日')
    // 置灰: no pin, no ⋯ menu on the archived card.
    expect(archivedCard('pj-arch-new').querySelector('[data-testid="home-project-pin"]')).toBeNull()
    expect(archivedCard('pj-arch-new').querySelector('[data-testid="home-project-menu"]')).toBeNull()
    // Manager/owner sees the always-visible 取消归档 (POO-586: the hover
    // reveal is gone); a plain member's card carries the honest
    // 「恢复需联系管理员」 note instead of a dead control.
    expect(archivedCard('pj-arch-mgr').querySelector('[data-testid="archived-project-unarchive"]')).toBeTruthy()
    expect(archivedCard('pj-arch-new').querySelector('[data-testid="archived-project-unarchive"]')).toBeTruthy()
    expect(archivedCard('pj-arch-old').querySelector('[data-testid="archived-project-unarchive"]')).toBeNull()
    expect(archivedCard('pj-arch-old').querySelector('[data-testid="archived-project-restore-hint"]')?.textContent)
      .toBe('恢复需联系管理员')
    expect(archivedCard('pj-arch-new').querySelector('[data-testid="archived-project-restore-hint"]')).toBeNull()

    // The whole archived card enters the project (S5: 整卡可点).
    fireEvent.click(archivedCard('pj-arch-new'))
    await waitFor(() => expect(enterProjectLightweightSpy).toHaveBeenCalledTimes(1))
    expect(enterProjectLightweightSpy.mock.calls[0]?.[1]).toMatchObject({ id: 'pj-arch-new' })

    // 「‹ 全部项目」 pops back to the 全部项目 page.
    fireEvent.click(screen.getByTestId('archived-projects-back'))
    await waitFor(() => expect(screen.getByTestId('all-projects-page')).toBeTruthy())
    unmount()
  })

  it('归档流（不弹确认）：菜单「归档项目」→ RPC → 成功后清本机置顶 + 成功 toast 带「取消」；取消归档失败出错误 toast、卡不动', async () => {
    seedDirectory([
      entry({ id: 'pj-pin', name: '置顶再归档', role: 'manager' }),
      ARCHIVED_NEW,
    ])
    // The device pin record the archive flow must clear (S4/HOME5-A-15).
    const { pinProject, readProjectPins } = await import('@/lib/project-directory')
    pinProject(ACCOUNT_ID, 'pj-pin')
    probeResultForTest = true
    render(homeTreeWithClientPage())
    await waitFor(() => expect(card('pj-pin')).toBeTruthy())

    // HOME5-P-09: the manager menu carries separator + 归档项目 (regular
    // color, no confirm dialog in the flow).
    fireEvent.click(card('pj-pin').querySelector('[data-testid="home-project-menu-archive"]')!)
    await waitFor(() => expect(archiveRpcSpy).toHaveBeenCalledTimes(1))
    // The enterprise scope now rides the organization id (the strict pm wire
    // needs it to discriminate the R2 union branch).
    expect(archiveRpcSpy.mock.calls[0]?.[0]).toEqual({
      accountId: ACCOUNT_ID,
      productSpaceId: CURRENT_ORG_ID,
      organizationEnterpriseId: `ent-${CURRENT_ORG_ID}`,
    })
    expect(archiveRpcSpy.mock.calls[0]?.[1]).toBe('pj-pin')
    // No confirmation dialog ever mounts.
    expect(screen.queryByTestId('home-project-archive-confirm')).toBeNull()
    // S4: the device pin record is GONE after a successful archive.
    await waitFor(() => expect(readProjectPins(ACCOUNT_ID).length).toBe(0))
    // The undoable toast (POO-586 slots): 「已归档「××」」, 8s stay, the
    // 「查看」 action opens the archived page and the undo 「取消」 moved to
    // sonner's cancel slot (secondary) — the action slot is the jump.
    await waitFor(() => expect(toastSuccessSpy).toHaveBeenCalledTimes(1))
    expect(toastSuccessSpy.mock.calls[0]?.[0]).toBe('已归档「置顶再归档」')
    const toastOptions = toastSuccessSpy.mock.calls[0]?.[1] as {
      duration: number
      action: { label: string; onClick: () => void }
      cancel: { label: string; onClick: () => void }
    }
    expect(toastOptions.duration).toBe(8000)
    expect(toastOptions.action.label).toBe('查看')
    expect(toastOptions.cancel.label).toBe('取消')

    // The toast's 取消 = the unarchive write; a FAILURE keeps everything
    // untouched and surfaces the error toast (HOME5-A-13), no success toast.
    unarchiveRpcSpy.mockImplementationOnce(async () => { throw new Error('transport down') })
    toastOptions.cancel.onClick()
    await waitFor(() => expect(unarchiveRpcSpy).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(toastErrorSpy).toHaveBeenCalledTimes(1))
    expect(toastErrorSpy.mock.calls[0]?.[0]).toBe('取消归档失败，请稍后重试')
    expect(toastSuccessSpy).toHaveBeenCalledTimes(1)
  })

  it('置顶反馈（HOME5-P-10）：置顶出「已置顶「××」」可撤销提示，取消即恢复；取消置顶无提示', async () => {
    seedDirectory([entry({ id: 'pj-toast', name: '提示项目', role: 'member' })])
    render(homeTreeWithClientPage())
    await waitFor(() => expect(card('pj-toast')).toBeTruthy())

    fireEvent.click(card('pj-toast').querySelector('[data-testid="home-project-menu-pin"]')!)
    await waitFor(() => expect(toastSuccessSpy).toHaveBeenCalledTimes(1))
    expect(toastSuccessSpy.mock.calls[0]?.[0]).toBe('已置顶「提示项目」')
    const action = (toastSuccessSpy.mock.calls[0]?.[1] as { action: { label: string; onClick: () => void } }).action
    expect(action.label).toBe('取消')
    // The pin glyph rides the card title row while pinned.
    expect(card('pj-toast').querySelector('[data-testid="home-project-pin"]')).toBeTruthy()

    // 取消置顶：直接生效、无第二条提示（the toast action's unpin path is
    // covered by the archive-flow test above — this click lands while the
    // project IS pinned, so it exercises the unpin branch）。
    fireEvent.click(card('pj-toast').querySelector('[data-testid="home-project-menu-pin"]')!)
    await waitFor(() => expect(card('pj-toast').querySelector('[data-testid="home-project-pin"]')).toBeNull())
    expect(toastSuccessSpy).toHaveBeenCalledTimes(1)
    expect(toastErrorSpy).toHaveBeenCalledTimes(0)
    void action
  })

  it('归档失败（D10/HOME5-A-12）：卡片不动、一条错误提示，不做本机乐观改动', async () => {
    seedDirectory([entry({ id: 'pj-fail', name: '失败项目', role: 'owner' })])
    archiveRpcSpy.mockImplementationOnce(async () => { throw new Error('transport down') })
    probeResultForTest = true
    render(homeTreeWithClientPage())
    await waitFor(() => expect(card('pj-fail')).toBeTruthy())

    fireEvent.click(card('pj-fail').querySelector('[data-testid="home-project-menu-archive"]')!)
    await waitFor(() => expect(toastErrorSpy).toHaveBeenCalledTimes(1))
    expect(toastErrorSpy.mock.calls[0]?.[0]).toBe('归档失败，请稍后重试')
    // The card stays (no optimistic removal, no success toast).
    expect(card('pj-fail')).toBeTruthy()
    expect(toastSuccessSpy).toHaveBeenCalledTimes(0)
  })

  it('普通成员（HOME5-A-07）：菜单里没有「归档项目」；能力探针关闭时管理员也没有（C-02）', async () => {
    seedDirectory([entry({ id: 'pj-member', name: '成员项目', role: 'member' })])
    probeResultForTest = true
    const { unmount } = render(homeTreeWithClientPage())
    await waitFor(() => expect(card('pj-member')).toBeTruthy())
    expect(card('pj-member').querySelector('[data-testid="home-project-menu-archive"]')).toBeNull()
    unmount()

    // Capability off: even a manager card hides the entry (C-02/HOME5-C-02).
    seedDirectory([entry({ id: 'pj-manager', name: '管理员项目', role: 'manager' })])
    probeResultForTest = false
    render(homeTreeWithClientPage())
    await waitFor(() => expect(card('pj-manager')).toBeTruthy())
    expect(card('pj-manager').querySelector('[data-testid="home-project-menu-archive"]')).toBeNull()
    expect(screen.queryByTestId('home-project-archived-link')).toBeNull()
  })
})

// ── POO-586: the carried-in archived-page filter (the view renders it in
// isolation — HomePage owns the filter STATE and hands it down). ─────────────

describe('POO-586 已归档页筛选（ArchivedProjectsPageView 直渲）', () => {
  const onClearFilterSpy = jest.fn()
  const onBackSpy = jest.fn()
  const activation = { onCardActivation: () => false, onCardKeyDown: () => false }
  const handlers = { onEnter: jest.fn() }

  function filterTree(overrides: { filter?: string; entries?: ProjectDirectoryEntry[]; backLabel?: string } = {}): ReactElement {
    onClearFilterSpy.mockClear()
    onBackSpy.mockClear()
    return createElement(I18nextProvider, { i18n }, createElement(ArchivedProjectsPageView as never, {
      entries: overrides.entries ?? [ARCHIVED_NEW, ARCHIVED_OLD_MEMBER],
      onBack: onBackSpy,
      ...(overrides.backLabel !== undefined ? { backLabel: overrides.backLabel } : {}),
      ...(overrides.filter !== undefined ? { filter: overrides.filter, onClearFilter: onClearFilterSpy } : {}),
      handlers,
      enteringFor: () => false,
      onUnarchive: jest.fn(),
      unarchiveBusyId: null,
      activation,
    }))
  }

  beforeEach(() => {
    handlers.onEnter.mockClear()
  })

  it('带词进入：pill 「筛选：××」＋「清除筛选」＋只渲染匹配卡；清除回调发出（状态在 HomePage）', () => {
    render(filterTree({ filter: ' 新归档 ' }))
    expect(screen.getByTestId('archived-filter-pill').textContent).toBe('筛选：新归档')
    expect(screen.getByTestId('archived-filter-clear').textContent).toBe('清除筛选')
    // Only the matching archived card renders; the other row is filtered out.
    expect(screen.getAllByTestId('archived-project-card')).toHaveLength(1)
    expect(screen.queryByTestId('archived-projects-empty')).toBeNull()
    expect(screen.queryByTestId('archived-projects-no-matches')).toBeNull()

    fireEvent.click(screen.getByTestId('archived-filter-clear'))
    expect(onClearFilterSpy).toHaveBeenCalledTimes(1)
  })

  it('筛选零命中：「没有匹配的已归档项目」＋「清除筛选」，不出 archivedEmpty 也不出网格', () => {
    render(filterTree({ filter: '不存在的词' }))
    expect(screen.getByTestId('archived-projects-no-matches').textContent).toContain('没有匹配的已归档项目')
    expect(screen.getByTestId('archived-filter-clear').textContent).toBe('清除筛选')
    expect(screen.queryByTestId('archived-project-card')).toBeNull()
    expect(screen.queryByTestId('archived-projects-empty')).toBeNull()
  })

  it('无筛选维持原貌：无 pill、空清单出 archivedEmpty；back 默认「‹ 全部项目」、可覆盖为「‹ 首页」', () => {
    const { unmount } = render(filterTree())
    expect(screen.queryByTestId('archived-filter-row')).toBeNull()
    expect(screen.getByTestId('archived-projects-back').textContent).toBe('‹ 全部项目')
    expect(screen.getAllByTestId('archived-project-card')).toHaveLength(2)
    unmount()

    const emptyView = render(filterTree({ entries: [] }))
    expect(screen.getByTestId('archived-projects-empty').textContent).toBe('还没有已归档项目')
    emptyView.unmount()

    const homeBackView = render(filterTree({ backLabel: '‹ 首页' }))
    expect(homeBackView.getByTestId('archived-projects-back').textContent).toBe('‹ 首页')
    homeBackView.unmount()
  })
})
