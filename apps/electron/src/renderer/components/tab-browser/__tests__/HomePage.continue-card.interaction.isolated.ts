import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createContext, createElement, type ReactElement, type ReactNode } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { getDefaultStore } from 'jotai'
import { createProductSpaceContextKey } from '@/lib/product-space-storage'
import {
  __resetProjectDirectoryCacheForTests,
  __resetProjectVisitsForTests,
  pinProject,
  recordProjectVisit,
} from '@/lib/project-directory'
import { formatHomeGreetingName, greetingKeyForHour } from '@/lib/home-greeting'
import { sessionMetaMapAtom } from '@/atoms/sessions'
import { setActiveProject } from '@/components/projects/projects-bus'
import { ProductSpaceProvider } from '@/context/ProductSpaceContext'
const { AppShellProvider: ShellProvider } = await import('@/context/AppShellContext')

/**
 * POO-430 U2 — the「继续上次」card and the greeting hero, in isolation:
 *
 * - the hero greets by the LOCAL time-of-day (pure segmentation +
 *   the account display name from the App shell) — the static 首页 title and
 *   the space lead are gone;
 * - the continue card rides the VISIT-ORDER leader of the directory (Fix-B:
 *   pins re-order the work-card grid only — a display preference must not
 *   monopolize 「继续上次」) and shows its most recent REAL conversation (or
 *   the honest empty line), with the member-count fallback for enterprise rows;
 * - entering from the card FORCES the landing to that conversation — the
 *   enter call carries { targetSessionId } (consumed one-shot by the landing
 *   invariant); an empty project enters plainly (no target);
 * - the directory-empty mount renders NO card at all.
 */

// Bun does not execute Vite import.meta.glob in the theme loader.
mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => undefined }))

GlobalRegistrator.register()
HTMLElement.prototype.scrollIntoView ??= () => {}
setupI18n()

const toastErrorSpy = jest.fn()
const openApp = jest.fn()
// The production entry path must be observable — override ONLY
// enterProjectLightweight, keeping every other export of the real module
// (including the one-shot landing-target helpers the landing invariant
// consumes).
const enterProjectLightweightSpy = jest.fn(
  async (..._args: unknown[]) => null,
)

let appCatalogHook: any
let pmListProjects: jest.Mock

mock.module('@/context/TabShellContext', () => ({
  useTabShell: () => ({
    installedApps: [],
    openApp,
    removeApp: async () => {},
    isReady: true,
  }),
  useOptionalTabShell: () => ({
    installedApps: [],
    openApp,
    removeApp: async () => {},
    isReady: true,
  }),
}))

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
    success: jest.fn(),
  },
}))

const realEnterProject = await import('@/components/projects/enter-project')
mock.module('@/components/projects/enter-project', () => ({
  ...realEnterProject,
  enterProjectLightweight: (...args: unknown[]) => enterProjectLightweightSpy(...(args as [])),
}))

const { act, cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const { HomePage } = await import('../HomePage')
const { MemberCatalogProvider } = await import('@/context/MemberCatalogContext')
const jotaiStore = getDefaultStore()

const R3_VERSION = 'poo196-client-enterprise-r3'
const ACCOUNT_ID = 'account-continue'
const PERSONAL_ID = 'space-personal-continue'
const CURRENT_ORG_ID = 'space-org-continue'
const ORG_ENTERPRISE_ID = 'ent-org-continue'
const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000

/** Installs the pm:listProjects fixture. POO-624: the contractVersion is
 * overridable so a test can answer the r5 members-summary shape (default
 * stays the frozen r1). */
function installProjectDirectory(projects: Array<Record<string, unknown>>, contractVersion = 'poo205-contract-r1') {
  pmListProjects.mockImplementation(async () => ({
    contractVersion,
    organizationEnterpriseId: ORG_ENTERPRISE_ID,
    projects,
  }))
}

/** One SessionMeta in the jotai session-meta map (the sync snapshot the home
 * reads). `at` offsets the message/creation clock from now. */
function sessionMeta(input: {
  id: string
  projectId?: string
  name?: string
  preview?: string
  lastFinalMessageId?: string
  lastMessageAt?: number
  createdAt?: number
  hidden?: boolean
  isArchived?: boolean
}): Record<string, unknown> {
  return { workspaceId: 'ws-continue', ...input }
}

function installSessions(metas: Array<Record<string, unknown>>): void {
  jotaiStore.set(sessionMetaMapAtom, new Map(metas.map(meta => [meta.id as string, meta as never])))
}

beforeEach(async () => {
  localStorage.clear()
  toastErrorSpy.mockClear()
  openApp.mockClear()
  enterProjectLightweightSpy.mockReset()
  enterProjectLightweightSpy.mockImplementation(async () => null)
  realEnterProject.__resetProjectLandingTargetsForTests()
  __resetProjectVisitsForTests()
  __resetProjectDirectoryCacheForTests()
  setActiveProject(null)
  installSessions([])
  pmListProjects = jest.fn(async () => ({
    contractVersion: 'poo205-contract-r1',
    organizationEnterpriseId: ORG_ENTERPRISE_ID,
    projects: [],
  }))
  ;(window as any).electronAPI = {
    ...((window as any).electronAPI ?? {}),
    pmListProjects: (...args: unknown[]) => pmListProjects(...(args as [])),
    pmListProductSpacesR3: async () => ({
      contractVersion: R3_VERSION,
      spaces: { contractVersion: '1', personalProductSpaceId: PERSONAL_ID, productSpaces: [] },
      enterpriseSummaries: [],
    }),
    // POO-260 批 3 wired the memory visibility gate into HomePage's mount —
    // without this stub every test crashed in the effect (dev 既有破损,
    // 2026-12-31). Fail closed (no memory tile) keeps these suites exactly
    // the pre-POO-260 face they were written against.
    memoryVisibility: async () => ({ visible: false }),
  }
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
  await i18n.changeLanguage('zh-Hans')
})

afterEach(() => {
  setActiveProject(null)
  realEnterProject.__resetProjectLandingTargetsForTests()
  installSessions([])
  cleanup()
})

function enterpriseSpace(id: string, name: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    kind: 'enterprise',
    enterpriseId: `ent-${id}`,
    name,
    role: 'member',
    accessMode: 'active',
    payer: { kind: 'enterprise', enterpriseId: `ent-${id}` },
    ...overrides,
  }
}

function personalSpace() {
  return { id: PERSONAL_ID, kind: 'personal', name: '我的个人空间', accessMode: 'active', payer: { kind: 'account' } }
}

function projectSummary(id: string, name: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    organizationEnterpriseId: ORG_ENTERPRISE_ID,
    organizationProductSpaceId: CURRENT_ORG_ID,
    name,
    myRole: 'member',
    memberCount: 2,
    createdByAccountId: ACCOUNT_ID,
    createdAt: '2026-11-08T00:00:00.000Z',
    updatedAt: '2026-11-08T00:00:00.000Z',
    ...overrides,
  }
}

function homeTree(
  productSpaces: Array<Record<string, unknown>>,
  overrides: { accountId?: string; activeSpace?: Record<string, unknown> } = {},
): ReactElement {
  const accountId = overrides.accountId ?? ACCOUNT_ID
  const activeSpace = overrides.activeSpace ?? enterpriseSpace(CURRENT_ORG_ID, '当前组织')
  const value = {
    accountId,
    activeProductSpaceId: activeSpace.id as string,
    activeProductSpace: activeSpace,
    productSpaces,
    allProductSpaces: productSpaces,
    personalProductSpaceId: PERSONAL_ID,
    productSpaceContextKey: createProductSpaceContextKey(accountId, activeSpace.id as string),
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
    children: createElement(
      I18nextProvider,
      { i18n },
      createElement(MemberCatalogProvider, null, createElement(HomePage, {})),
    ),
  }) as ReactElement
}

/** Mounts the home inside an App shell provider that carries the account
 * identity the hero greets by (the TopBar account-menu source). */
function homeTreeWithAccount(
  productSpaces: Array<Record<string, unknown>>,
  adminUser: Record<string, unknown> | null,
): ReactElement {
  const accountId = ACCOUNT_ID
  const activeSpace = enterpriseSpace(CURRENT_ORG_ID, '当前组织')
  const spaceValue = {
    accountId,
    activeProductSpaceId: activeSpace.id as string,
    activeProductSpace: activeSpace,
    productSpaces,
    allProductSpaces: productSpaces,
    personalProductSpaceId: PERSONAL_ID,
    productSpaceContextKey: createProductSpaceContextKey(accountId, activeSpace.id as string),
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
  appCatalogHook.productSpace = spaceValue
  return createElement(ProductSpaceProvider, {
    value: spaceValue as never,
    children: createElement(
      I18nextProvider,
      { i18n },
      createElement(MemberCatalogProvider, null, createElement(
        ShellProvider as unknown as (props: { children?: ReactNode; value?: unknown }) => ReactElement,
        { value: {
          activeWorkspaceId: 'ws-continue',
          workspaces: [{ id: 'ws-continue' }],
          ...(adminUser ? { currentAdminUser: adminUser } : {}),
        } },
        createElement(HomePage, {}),
      )),
    ),
  }) as ReactElement
}

describe('formatHomeGreetingName 分隔符（纯函数，POO-430 Fix-B：ja 用顿号）', () => {
  it('zh-Hans「，」、ja「、」、其余语言 ", "；空名退化为裸问候', () => {
    expect(formatHomeGreetingName('早上好', '张小明', 'zh-Hans')).toBe('早上好，张小明')
    expect(formatHomeGreetingName('Good morning', 'Alice', 'zh')).toBe('Good morning，Alice')
    expect(formatHomeGreetingName('おはよう', 'アリス', 'ja-JP')).toBe('おはよう、アリス')
    expect(formatHomeGreetingName('Good morning', 'Alice', 'en')).toBe('Good morning, Alice')
    expect(formatHomeGreetingName('Guten Morgen', 'Alice', 'de-DE')).toBe('Guten Morgen, Alice')
    expect(formatHomeGreetingName('Good morning', '', 'en')).toBe('Good morning')
  })
})

describe('问候语分段 greetingKeyForHour（纯函数）', () => {
  it('hour<12 早上；12–17 下午；≥18 晚上（边界逐点钉住）', () => {
    expect(greetingKeyForHour(0)).toBe('home.greeting.morning')
    expect(greetingKeyForHour(6)).toBe('home.greeting.morning')
    expect(greetingKeyForHour(11)).toBe('home.greeting.morning')
    expect(greetingKeyForHour(12)).toBe('home.greeting.afternoon')
    expect(greetingKeyForHour(17)).toBe('home.greeting.afternoon')
    expect(greetingKeyForHour(18)).toBe('home.greeting.evening')
    expect(greetingKeyForHour(23)).toBe('home.greeting.evening')
  })
})

describe('POO-430 U2 — 问候语 hero', () => {
  it('渲染问候语 + 账号显示名（App shell 的 currentAdminUser，逗号随语言）', async () => {
    installProjectDirectory([projectSummary('pj-hero', '英雄项目')])
    render(homeTreeWithAccount(
      [enterpriseSpace(CURRENT_ORG_ID, '当前组织')],
      { userId: 'u-1', username: 'zhangxm', displayName: '张小明' },
    ))
    await waitFor(() => expect(screen.getByTestId('home-continue-card')).toBeTruthy())
    const expectedGreeting = i18n.t(greetingKeyForHour(new Date().getHours())) as string
    expect(screen.getByTestId('home-directory-title').textContent).toBe(`${expectedGreeting}，张小明`)
    // The static title and the space lead are gone.
    expect(screen.getByTestId('home-directory-title').textContent).not.toBe('首页')
    expect(screen.getByTestId('home-quick-access-section').textContent).not.toContain('和同事一起看资料、聊工作。')
    // POO-434 裁定 A: the greeting is 26px semibold with quiet-paper metrics —
    // line-height 1.25, no tightened tracking.
    const greetingClass = screen.getByTestId('home-directory-title').className
    expect(greetingClass).toContain('text-[26px]')
    expect(greetingClass).toContain('font-semibold')
    expect(greetingClass).toContain('leading-[1.25]')
    expect(greetingClass).toContain('tracking-normal')
    expect(greetingClass).not.toContain('leading-[1.08]')
    expect(greetingClass).not.toContain('tracking-[')
  })

  it('无账号身份 → 只有问候语，无悬挂逗号', async () => {
    installProjectDirectory([projectSummary('pj-hero', '英雄项目')])
    render(homeTreeWithAccount([enterpriseSpace(CURRENT_ORG_ID, '当前组织')], null))
    await waitFor(() => expect(screen.getByTestId('home-continue-card')).toBeTruthy())
    const expectedGreeting = i18n.t(greetingKeyForHour(new Date().getHours())) as string
    expect(screen.getByTestId('home-directory-title').textContent).toBe(expectedGreeting)
  })
})

describe('POO-430 U2 — 继续上次横卡', () => {
  it('有真实会话：kicker + 项目名 + 「上次 … · 相对时间」行，主按钮为「继续对话」，右上显示成员数兜底', async () => {
    const twoHoursAgo = Date.now() - 2 * HOUR_MS
    installProjectDirectory([projectSummary('pj-continue', '连续项目', { memberCount: 5 })])
    installSessions([
      sessionMeta({ id: 's-empty', projectId: 'pj-continue', createdAt: Date.now() - 1_000 }),
      sessionMeta({
        id: 's-real',
        projectId: 'pj-continue',
        name: '最近的会话',
        preview: '最近的会话',
        lastFinalMessageId: 'm1',
        lastMessageAt: twoHoursAgo,
        createdAt: Date.now() - 3 * DAY_MS,
      }),
    ])
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await waitFor(() => expect(screen.getByTestId('home-continue-card')).toBeTruthy())

    expect(screen.getByTestId('home-continue-card').getAttribute('aria-label')).toBe('连续项目')
    expect(screen.getByTestId('home-continue-card').textContent).toContain('继续上次')
    expect(screen.getByTestId('home-continue-card').textContent).toContain('连续项目')
    // The empty session is NOT history: the line shows the REAL one only.
    expect(screen.getByTestId('home-continue-last').textContent).toContain('上次')
    expect(screen.getByTestId('home-continue-last').textContent).toContain('最近的会话')
    expect(screen.getByTestId('home-continue-last').textContent).toContain('2 小时前')
    expect(screen.getByTestId('home-continue-action').textContent).toBe('继续对话')
    // The enterprise member fallback (>1) rides the right side.
    expect(screen.getByTestId('home-continue-card').textContent).toContain('5 位成员')
  })

  it('POO-624 a·Q7A) r5 members 行：横卡渲染头像堆叠（4 张 22px 圆面 + 同尺寸圆形 +1 徽标，2px surface 环），旧文字门让位；横卡按钮常显故堆叠不挂悬停淡出', async () => {
    const twoHoursAgo = Date.now() - 2 * HOUR_MS
    installProjectDirectory([
      projectSummary('pj-continue', '连续项目', {
        memberCount: 5,
        members: [
          { accountId: 'acc-1', displayName: '李明', avatarUrl: '/api/avatars/acc-1' },
          { accountId: 'acc-2', displayName: '王芳', avatarUrl: null },
          // The unnamed member rides INSIDE the max=4 slice so the fallback
          // face is actually rendered (joined-time ascending on the wire).
          { accountId: 'acc-3', displayName: null, avatarUrl: null },
          { accountId: 'acc-4', displayName: '赵六', avatarUrl: null },
          { accountId: 'acc-5', displayName: '钱七', avatarUrl: null },
        ],
      }),
    ], 'poo205-contract-r5')
    installSessions([
      sessionMeta({
        id: 's-real',
        projectId: 'pj-continue',
        name: '最近的会话',
        preview: '最近的会话',
        lastFinalMessageId: 'm1',
        lastMessageAt: twoHoursAgo,
        createdAt: Date.now() - 3 * DAY_MS,
      }),
    ])
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await waitFor(() => expect(screen.getByTestId('home-continue-card')).toBeTruthy())

    const stack = screen.getByTestId('home-continue-members')
    // max=4 faces; the badge counts the rest from memberCount (5 − 4 = +1).
    expect(stack.querySelectorAll('[data-testid="user-avatar"]')).toHaveLength(4)
    // The unnamed member falls back to the shared 未命名成员 label.
    expect(stack.textContent).toContain('未')
    // The badge is a CIRCLE the same size as the faces (Q7-A `.ph-av.is-more`)
    // with the 2px surface ring — the capsule form (min-w floor + padding,
    // P3-8) is retired with the 定案; `relative` tiers it with the face
    // wrappers so it paints ON TOP of the 4th face (复验 P1).
    const badge = Array.from(stack.children).find(child => child.textContent === '+1')
    expect(badge).toBeTruthy()
    expect(badge!.className).toContain('relative')
    expect(badge!.className).toContain('size-[22px]')
    expect(badge!.className).toContain('rounded-full')
    expect(badge!.className).toContain('border-2 border-surface')
    expect(badge!.className).not.toContain('min-w')
    expect(badge!.className).not.toContain('w-auto')
    expect(badge!.className).not.toContain('px-')
    // Every face carries the inset 2px surface separator ring (4 shown).
    expect(stack.querySelectorAll('span.border-2.border-surface')).toHaveLength(4)
    // NO hover fade on the horizontal card: its primary button is always
    // visible — POO-679 retired the fadeOnGroupHover prop entirely, so the
    // old Q7-A swap classes cannot appear on ANY stack root.
    expect(stack.className).not.toContain('group-hover:opacity-0')
    // The stack names the size for screen readers; the frozen 文字门 text is
    // gone from the card face (the stack replaces it).
    expect(stack.getAttribute('aria-label')).toContain('5 位成员')
    expect(screen.getByTestId('home-continue-card').textContent).not.toContain('位成员')
    // The stack is an accessible GROUP of member faces (P3 审查修复).
    expect(stack.getAttribute('role')).toBe('group')
  })

  it('POO-624 b) memberCount=1 + members 一条：单头像、无徽标（拍板：有 members 即弃旧文字门）', async () => {
    installProjectDirectory([
      projectSummary('pj-solo', '单人项目', {
        memberCount: 1,
        members: [{ accountId: 'acc-solo', displayName: '李明', avatarUrl: null }],
      }),
    ], 'poo205-contract-r5')
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await waitFor(() => expect(screen.getByTestId('home-continue-card')).toBeTruthy())

    const stack = screen.getByTestId('home-continue-members')
    expect(stack.querySelectorAll('[data-testid="user-avatar"]')).toHaveLength(1)
    expect(stack.textContent).not.toContain('+')
    expect(screen.getByTestId('home-continue-card').textContent).not.toContain('位成员')
  })

  it('复审 M6：已打开圆点在横卡里以流内兄弟落在文本与主按钮之间（shrink-0 + 卡片 gap 留距，不压按钮）', async () => {
    installProjectDirectory([projectSummary('pj-continue', '连续项目')])
    installSessions([
      sessionMeta({
        id: 's-real',
        projectId: 'pj-continue',
        name: '最近的会话',
        preview: '最近的会话',
        lastFinalMessageId: 'm1',
        lastMessageAt: Date.now() - 2 * HOUR_MS,
        createdAt: Date.now() - 3 * DAY_MS,
      }),
    ])
    setActiveProject({
      accountId: ACCOUNT_ID,
      organizationProductSpaceId: CURRENT_ORG_ID,
      organizationEnterpriseId: ORG_ENTERPRISE_ID,
      projectId: 'pj-continue',
      name: '连续项目',
      myRole: 'member',
    })
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await waitFor(() => expect(screen.getByTestId('home-continue-card')).toBeTruthy())

    const cardEl = screen.getByTestId('home-continue-card')
    const dot = cardEl.querySelector('[data-testid="home-project-current"]')
    expect(dot).toBeTruthy()
    expect(dot?.className).toContain('bg-accent')
    expect(dot?.className).toContain('ring-surface')
    // In-flow sibling with shrink-0: the card's gap-[14px] keeps real spacing
    // on both sides. The work cards' absolute corner spot (right-[44px]) is
    // exactly ON the primary button in this horizontal layout — it must NOT
    // reappear here.
    expect(dot?.className).toContain('shrink-0')
    expect(dot?.className).not.toContain('absolute')
    expect(dot?.className).not.toContain('right-[44px]')
    // Document order: text block → dot → right cluster (the button).
    const actionButton = cardEl.querySelector('[data-testid="home-continue-action"]')
    expect(actionButton).toBeTruthy()
    expect(dot!.compareDocumentPosition(actionButton!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('无真实会话（atom 未加载/项目为空）：最后一行为空态文案，主按钮为「开始对话」，无成员兜底（memberCount=1）', async () => {
    installProjectDirectory([projectSummary('pj-lonely', '孤项目', { memberCount: 1 })])
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await waitFor(() => expect(screen.getByTestId('home-continue-card')).toBeTruthy())

    expect(screen.getByTestId('home-continue-last').textContent).toBe('还没有对话，进去说第一句就开始了')
    expect(screen.getByTestId('home-continue-action').textContent).toBe('开始对话')
    expect(screen.getByTestId('home-continue-card').textContent).not.toContain('位成员')
  })

  it('点击主按钮 = 强制落最近真实会话：enter 调用携带 { targetSessionId }（一次性目标）', async () => {
    const twoHoursAgo = Date.now() - 2 * HOUR_MS
    installProjectDirectory([projectSummary('pj-continue', '连续项目')])
    installSessions([
      sessionMeta({
        id: 's-real',
        projectId: 'pj-continue',
        name: '最近的会话',
        preview: '最近的会话',
        lastFinalMessageId: 'm1',
        lastMessageAt: twoHoursAgo,
        createdAt: Date.now() - 3 * DAY_MS,
      }),
    ])
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await waitFor(() => expect(screen.getByTestId('home-continue-card')).toBeTruthy())

    fireEvent.click(screen.getByTestId('home-continue-action'))
    await waitFor(() => expect(enterProjectLightweightSpy).toHaveBeenCalledTimes(1))
    expect(enterProjectLightweightSpy.mock.calls[0]?.[0]).toBe(ACCOUNT_ID)
    expect(enterProjectLightweightSpy.mock.calls[0]?.[1]).toMatchObject({ id: 'pj-continue' })
    expect(enterProjectLightweightSpy.mock.calls[0]?.[3]).toEqual({ targetSessionId: 's-real' })
  })

  it('整卡点击同样携带目标会话；Enter 激活整卡', async () => {
    const twoHoursAgo = Date.now() - 2 * HOUR_MS
    installProjectDirectory([projectSummary('pj-continue', '连续项目')])
    installSessions([
      sessionMeta({
        id: 's-real',
        projectId: 'pj-continue',
        name: '最近的会话',
        preview: '最近的会话',
        lastFinalMessageId: 'm1',
        lastMessageAt: twoHoursAgo,
      }),
    ])
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await waitFor(() => expect(screen.getByTestId('home-continue-card')).toBeTruthy())

    fireEvent.click(screen.getByTestId('home-continue-card'))
    await waitFor(() => expect(enterProjectLightweightSpy).toHaveBeenCalledTimes(1))
    expect(enterProjectLightweightSpy.mock.calls[0]?.[3]).toEqual({ targetSessionId: 's-real' })

    fireEvent.keyDown(screen.getByTestId('home-continue-card'), { key: 'Enter' })
    await waitFor(() => expect(enterProjectLightweightSpy).toHaveBeenCalledTimes(2))
    expect(enterProjectLightweightSpy.mock.calls[1]?.[3]).toEqual({ targetSessionId: 's-real' })
  })

  it('空会话项目：进入不带 targetSessionId（普通进入，落到项目空态）', async () => {
    installProjectDirectory([projectSummary('pj-fresh', '全新项目')])
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await waitFor(() => expect(screen.getByTestId('home-continue-card')).toBeTruthy())

    fireEvent.click(screen.getByTestId('home-continue-card'))
    await waitFor(() => expect(enterProjectLightweightSpy).toHaveBeenCalledTimes(1))
    expect(enterProjectLightweightSpy.mock.calls[0]?.[3]).toBeUndefined()
  })

  it('目录为空：横卡不渲染', async () => {
    installProjectDirectory([])
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await waitFor(() => expect(screen.getByTestId('home-project-empty')).toBeTruthy())
    expect(screen.queryByTestId('home-continue-card')).toBeNull()
  })

  it('POO-430 Fix-A（审查修复）：会话列表晚于挂载到达 → 订阅生效，卡面从 0/还没有对话 更新为 上次…/1 个对话', async () => {
    // The cold-start order the review pins: the home mounts (under the App
    // splash) while the session meta map is still EMPTY; the list effect
    // delivers the metas later. The former mount-time snapshot froze every
    // card at 「0 个对话」/「还没有对话」 until the member left and came back —
    // the subscribed index must move the SAME mount to the current facts.
    installProjectDirectory([
      projectSummary('pj-late', '迟到项目'),
      projectSummary('pj-later', '垫底项目'),
    ])
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await waitFor(() => expect(screen.getAllByTestId('home-project-card')).toHaveLength(2))

    // Cold facts while the atom has not been fed: honest empty faces.
    expect(screen.getByTestId('home-continue-last').textContent).toBe('还没有对话，进去说第一句就开始了')
    expect(screen.getByTestId('home-continue-action').textContent).toBe('开始对话')
    const lateCard = screen.getAllByTestId('home-project-card')
      .find(candidate => candidate.getAttribute('data-product-space-id') === 'pj-late')!
    expect(lateCard.querySelector('[data-testid="home-project-chats"]')?.textContent).toBe('0 个对话')
    expect(lateCard.querySelector('[data-testid="home-project-last"]')).toBeNull()

    // The session list arrives WITHOUT any remount — the write lands in the
    // same mounted tree.
    act(() => {
      installSessions([
        sessionMeta({
          id: 's-late',
          projectId: 'pj-late',
          name: '迟到的会话',
          preview: '迟到的会话',
          lastFinalMessageId: 'm1',
          lastMessageAt: Date.now() - 2 * HOUR_MS,
        }),
      ])
    })
    // The continue card flipped to the real conversation...
    expect(screen.getByTestId('home-continue-last').textContent).toContain('上次')
    expect(screen.getByTestId('home-continue-last').textContent).toContain('迟到的会话')
    expect(screen.getByTestId('home-continue-action').textContent).toBe('继续对话')
    // ...and the work card's count and 上次 row updated too.
    expect(lateCard.querySelector('[data-testid="home-project-chats"]')?.textContent).toBe('1 个对话')
    expect(lateCard.querySelector('[data-testid="home-project-last"]')?.textContent).toContain('迟到的会话')
    // The untouched project stays honestly empty.
    const laterCard = screen.getAllByTestId('home-project-card')
      .find(candidate => candidate.getAttribute('data-product-space-id') === 'pj-later')!
    expect(laterCard.querySelector('[data-testid="home-project-chats"]')?.textContent).toBe('0 个对话')
  })
})

describe('POO-430 U2 — 工作卡新增行（简介行 / 上次行 / 对话数 / 成员数）', () => {
  it('无 tile（POO-434 U2 项目不要图标）、purpose 空卡留等高空行、上次行有则显示无则不渲染', async () => {
    installProjectDirectory([
      projectSummary('pj-a', '资料库甲', { purpose: '区域销售资料' }),
      projectSummary('pj-b', '安控项目乙'),
    ])
    installSessions([
      sessionMeta({
        id: 's-a',
        projectId: 'pj-a',
        name: '甲的会话',
        preview: '甲的会话',
        lastFinalMessageId: 'm1',
        lastMessageAt: Date.now() - 5 * DAY_MS,
      }),
    ])
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await waitFor(() => expect(screen.getAllByTestId('home-project-card')).toHaveLength(2))

    const cardA = screen.getAllByTestId('home-project-card')
      .find(candidate => candidate.getAttribute('data-product-space-id') === 'pj-a')!
    const cardB = screen.getAllByTestId('home-project-card')
      .find(candidate => candidate.getAttribute('data-product-space-id') === 'pj-b')!

    // POO-434 U2 (Q14-A): 项目不要图标 — no color tile on either card; the
    // face is name + purpose + 上次行 + counts.
    expect(cardA.querySelector('[data-testid="home-project-tile"]')).toBeNull()
    expect(cardB.querySelector('[data-testid="home-project-tile"]')).toBeNull()

    // purpose: present on A, an equal-height EMPTY line on B (no text).
    expect(cardA.textContent).toContain('区域销售资料')
    const purposeB = cardB.querySelector('[data-testid="home-project-purpose"]')
    expect(purposeB?.textContent).toBe('')
    expect(purposeB?.className).toContain('min-h-[18px]')

    // 上次行: A has one (5 days ago → 「5 天前」), B has none.
    expect(cardA.querySelector('[data-testid="home-project-last"]')?.textContent).toContain('5 天前')
    expect(cardB.querySelector('[data-testid="home-project-last"]')).toBeNull()

    // 对话数 always renders (0 is honest).
    expect(cardA.querySelector('[data-testid="home-project-chats"]')?.textContent).toBe('1 个对话')
    expect(cardB.querySelector('[data-testid="home-project-chats"]')?.textContent).toBe('0 个对话')
    // Member count (enterprise, P4: only when the source knows it).
    expect(cardA.textContent).toContain('2 位成员')
  })

  it('已打开项目：8px 圆点落在工作卡右上角、避开 ⋯ 菜单（accent + surface 描边）', async () => {
    installProjectDirectory([
      projectSummary('pj-entered', '已进入项目'),
      projectSummary('pj-other', '其他项目'),
    ])
    setActiveProject({
      accountId: ACCOUNT_ID,
      organizationProductSpaceId: CURRENT_ORG_ID,
      organizationEnterpriseId: ORG_ENTERPRISE_ID,
      projectId: 'pj-entered',
      name: '已进入项目',
      myRole: 'member',
    })
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await waitFor(() => expect(screen.getAllByTestId('home-project-card')).toHaveLength(2))

    const cardEntered = screen.getAllByTestId('home-project-card')
      .find(candidate => candidate.getAttribute('data-product-space-id') === 'pj-entered')!
    const cardOther = screen.getAllByTestId('home-project-card')
      .find(candidate => candidate.getAttribute('data-product-space-id') === 'pj-other')!
    const dot = cardEntered.querySelector('[data-testid="home-project-current"]')
    expect(dot).toBeTruthy()
    expect(dot?.className).toContain('bg-accent')
    expect(dot?.className).toContain('ring-surface')
    // POO-434 U2: the dot moved OFF the (deleted) tile to the CARD's top-right
    // corner — beside, never on top of, the ⋯ menu button (which occupies
    // right-[10px..38px] top-[10px..38px]).
    expect(dot?.className).toContain('right-[44px]')
    expect(dot?.className).toContain('top-[20px]')
    expect(cardEntered.querySelector('[data-testid="home-project-menu"]')).toBeTruthy()
    expect(cardOther.querySelector('[data-testid="home-project-current"]')).toBeNull()
  })
})

describe('POO-430 Fix-B — 继续卡与置顶解耦', () => {
  it('POO-430 Fix-B（审查修复）：置顶旧项目垄断不了「继续上次」——网格首位=置顶项，继续卡=访问序最新者', async () => {
    // pj-recent entered a day ago (the visit-order leader); pj-old was never
    // visited but IS pinned. The pin is a USER display preference: it leads
    // the work-card grid, and it must NOT capture the continue card.
    recordProjectVisit(ACCOUNT_ID, 'pj-recent', Date.now() - DAY_MS)
    pinProject(ACCOUNT_ID, 'pj-old')
    installProjectDirectory([
      projectSummary('pj-old', '甲项目'),
      projectSummary('pj-recent', '乙项目'),
    ])
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await waitFor(() => expect(screen.getAllByTestId('home-project-card')).toHaveLength(2))

    // Grid: pinned first (unchanged U1 semantics).
    expect(screen.getAllByTestId('home-project-card')[0]?.getAttribute('data-product-space-id')).toBe('pj-old')
    // Continue card: the visit-order leader, NOT the pin.
    expect(screen.getByTestId('home-continue-card').getAttribute('data-product-space-id')).toBe('pj-recent')
  })
})

describe('POO-430 U2 — 个人空间同构（无成员显示）', () => {
  it('个人首页：横卡与工作卡都不显示成员数与角色，对话数照常', async () => {
    pmListProjects.mockImplementation(async () => ({
      contractVersion: 'poo205-contract-r1',
      projects: [
        projectSummary('pj-p1', '个人项目甲', { organizationEnterpriseId: undefined, organizationProductSpaceId: PERSONAL_ID, memberCount: 3 }),
      ],
    }))
    installSessions([
      sessionMeta({
        id: 's-p1',
        projectId: 'pj-p1',
        name: '个人会话',
        preview: '个人会话',
        lastFinalMessageId: 'm1',
        lastMessageAt: Date.now() - 2 * DAY_MS,
      }),
    ])
    render(homeTree([], { activeSpace: personalSpace() }))
    await waitFor(() => expect(screen.getByTestId('home-continue-card')).toBeTruthy())

    const continueCard = screen.getByTestId('home-continue-card')
    expect(continueCard.textContent).not.toContain('位成员')
    expect(continueCard.textContent).toContain('个人项目甲')
    expect(continueCard.textContent).toContain('2 天前')

    const workCard = screen.getAllByTestId('home-project-card')
      .find(candidate => candidate.getAttribute('data-product-space-id') === 'pj-p1')!
    expect(workCard.textContent).not.toContain('位成员')
    expect(workCard.textContent).not.toContain('所有者')
    expect(workCard.textContent).toContain('1 个对话')
  })
})
