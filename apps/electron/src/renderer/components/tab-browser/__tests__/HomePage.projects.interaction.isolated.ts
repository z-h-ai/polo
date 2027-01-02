import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createContext, createElement, useLayoutEffect, type ReactElement, type ReactNode } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { getDefaultStore } from 'jotai'
import { createProductSpaceContextKey } from '@/lib/product-space-storage'
import {
  __resetProjectDirectoryCacheForTests,
  __resetProjectVisitsForTests,
  recordProjectVisit,
  rememberProjectDirectory,
  type ProjectDirectoryEntry,
} from '@/lib/project-directory'
import { setActiveProject } from '@/components/projects/projects-bus'
import { ProductSpaceProvider } from '@/context/ProductSpaceContext'
const { AppShellProvider: ShellProvider } = await import('@/context/AppShellContext')

/**
 * POO-205 — the home「项目」directory section in isolation (rewritten from
 * the POO-196 R3 P2/P3/P4/P11 surface; Spec Q1/Q3/Q8): a project is a
 * LIGHTWEIGHT entity inside ONE organization, so the directory is the
 * CURRENT committed organization's projects (pm:listProjects) — enterprise
 * spaces are organizations now and the enterpriseKind==='project' projection
 * is gone. The section stays the ONLY create entry (P11); capacity/search/
 * order/P4 pins carry over; the「当前」badge now marks the ENTERED project
 * (the active-project bus) instead of a space id; and entering a project of
 * the committed organization is the LIGHTWEIGHT navigation (no space-switch
 * transaction) — the host-provided onEnterProject override keeps the click
 * observable for the transaction path.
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

GlobalRegistrator.register()
HTMLElement.prototype.scrollIntoView ??= () => {}
setupI18n()

const toastErrorSpy = jest.fn()
const openApp = jest.fn()
// POO-245 review (adjudicated #5): the PRODUCTION entry path (no
// onEnterProject override) must be observable — override ONLY
// enterProjectLightweight, keeping every other export of the real module.
const enterProjectLightweightSpy = jest.fn(
  async (_accountId: string, _project: Record<string, unknown>, _store?: unknown) => null,
)

let appCatalogHook: any
let pmListProjects: jest.Mock
let pmEnsureDefaultProject: jest.Mock
// POO-240 U3: the first-entry hook (mounted by the entry-shell helper below)
// reads TabShell readiness and the NavigationContext landing entry; both
// seams stand in here (the entry is never expected to fire in this suite).
const enterKnownProjectEmptyState = jest.fn(async () => true)

// POO-430 U4: mutable so the personal-subtitle test can seed a temporary
// device-local app (an app-less directory grows no「全部应用」link to expand
// the 我的应用 partition with).
let installedAppsForTest: Array<Record<string, unknown>> = []
function setInstalledAppsForTest(apps: Array<Record<string, unknown>>): void {
  installedAppsForTest = apps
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

mock.module('@/contexts/NavigationContext', () => ({
  NavigationContext: createContext<unknown>(null),
  useNavigation: () => {
    throw new Error('not used here')
  },
}))

// The projects section never touches the app catalog, but the page consumes
// the shared MemberCatalog surface; a minimal signed-out catalog keeps the
// rest of the page inert while the section renders from the pm channel.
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
  enterProjectLightweight: (accountId: string, project: Record<string, unknown>, store?: unknown) =>
    enterProjectLightweightSpy(accountId, project, store),
}))

const { act, cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const { HomePage, __setProjectEnterRefreshWaitMsForTests } = await import('../HomePage')
const { MemberCatalogProvider } = await import('@/context/MemberCatalogContext')
const { useDefaultProjectEntry } = await import('@/hooks/useDefaultProjectEntry')
const { defaultProjectEntryStateAtom } = await import('@/atoms/default-project-entry')
// POO-679 review-fix r2: the resume-label assertions need a real session in
// the map — the same seam the continue-card suite drives.
const { sessionMetaMapAtom } = await import('@/atoms/sessions')
const jotaiStore = getDefaultStore()

const R3_VERSION = 'poo196-client-enterprise-r3'

/** Installs the pm:listProjects fixture — the committed organization's
 * project directory. POO-624: the contractVersion is overridable so a test
 * can answer the r5 members-summary shape (default stays the frozen r1). */
function installProjectDirectory(projects: Array<Record<string, unknown>>, contractVersion = 'poo205-contract-r1') {
  pmListProjects.mockImplementation(async () => ({
    contractVersion,
    organizationEnterpriseId: ORG_ENTERPRISE_ID,
    projects,
  }))
}

/** POO-679 review-fix r2: seed the jotai session-meta map (the sync snapshot
 * the home reads) — the SAME seam the continue-card suite drives. Only the
 * resume-label cases need it: facts.lastSession flips the button to「继续对话」. */
const HOUR_MS = 3_600_000
function installSessions(metas: Array<Record<string, unknown>>): void {
  jotaiStore.set(sessionMetaMapAtom, new Map(metas.map(meta => [meta.id as string, meta as never])))
}

beforeEach(async () => {
  localStorage.clear()
  toastErrorSpy.mockClear()
  openApp.mockClear()
  enterProjectLightweightSpy.mockReset()
  enterProjectLightweightSpy.mockImplementation(async () => null)
  __resetProjectVisitsForTests()
  __resetProjectDirectoryCacheForTests()
  setActiveProject(null)
  enterKnownProjectEmptyState.mockClear()
  jotaiStore.set(defaultProjectEntryStateAtom, {})
  jotaiStore.set(sessionMetaMapAtom, new Map())
  pmListProjects = jest.fn(async () => ({
    contractVersion: 'poo205-contract-r1',
    organizationEnterpriseId: ORG_ENTERPRISE_ID,
    projects: [],
  }))
  pmEnsureDefaultProject = jest.fn(async () => ({
    outcome: 'none',
    reason: 'marked',
    targetProjectId: null,
  }))
  ;(window as any).electronAPI = {
    ...((window as any).electronAPI ?? {}),
    pmListProjects: (...args: unknown[]) => pmListProjects(...(args as [])),
    pmListProductSpacesR3: async () => ({
      contractVersion: R3_VERSION,
      spaces: { contractVersion: '1', personalProductSpaceId: PERSONAL_ID, productSpaces: [] },
      enterpriseSummaries: [],
    }),
    pmEnsureDefaultProject: (...args: unknown[]) => pmEnsureDefaultProject(...(args as [])),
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
  __setProjectEnterRefreshWaitMsForTests(null)
  setActiveProject(null)
  jotaiStore.set(defaultProjectEntryStateAtom, {})
  cleanup()
})

const ACCOUNT_ID = 'account-projects'
const PERSONAL_ID = 'space-personal'
const CURRENT_ORG_ID = 'space-org-current'
const ORG_ENTERPRISE_ID = 'ent-org-current'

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

/** POO-240 U3: HomePage WITH the first-entry hook mounted above it — the
 * production AppShell does exactly this (hook inside the provider tree, home
 * beneath it). The NavigationContext seam is a bare context (no provider),
 * so the landing entry stays null here and nothing ever opens. The layout
 * effect records the FIRST layout-phase DOM snapshot (M1 probe: after
 * HomePage's own layout effects, before the first paint). */
let layoutPhaseProbe: { empty: boolean; loading: boolean } | null = null
function HomeWithEntry(): ReactNode {
  useDefaultProjectEntry()
  useLayoutEffect(() => {
    if (layoutPhaseProbe) return
    layoutPhaseProbe = {
      empty: document.querySelector('[data-testid="home-project-empty"]') !== null,
      loading: document.querySelector('[data-testid="home-project-loading"]') !== null,
    }
  })
  return createElement(HomePage, {})
}

function homeTree(
  productSpaces: Array<Record<string, unknown>>,
  onEnterProject?: (id: string) => void,
  overrides: { accountId?: string; activeSpace?: Record<string, unknown> } = {},
  withEntry?: boolean,
) {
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
  // U14 identity-bar mounts read the committed space through the shared
  // MemberCatalog surface too — mirror the provider value there.
  appCatalogHook.productSpace = value
  return createElement(ProductSpaceProvider, {
    value: value as never,
    children: createElement(
      I18nextProvider,
      { i18n },
      createElement(
        MemberCatalogProvider,
        null,
        withEntry
          ? createElement(HomeWithEntry)
          : createElement(HomePage, onEnterProject ? { onEnterProject } : {}),
      ),
    ),
  }) as ReactElement
}

function card(projectId: string): HTMLElement {
  const cardElement = screen.getAllByTestId('home-project-card')
    .find(candidate => candidate.getAttribute('data-product-space-id') === projectId)
  if (!cardElement) throw new Error(`project card not found: ${projectId}`)
  return cardElement
}

describe('HomePage 项目区域 (POO-205, Spec Q1/Q3/Q8)', () => {
  it('P11: the section header carries the ONLY create entry (home-project-create), wired to the hosted dialog callback', async () => {
    const onOpenCreateProject = jest.fn()
    const value = {
      accountId: ACCOUNT_ID,
      activeProductSpaceId: CURRENT_ORG_ID,
      activeProductSpace: enterpriseSpace(CURRENT_ORG_ID, '当前组织'),
      productSpaces: [],
      allProductSpaces: [],
      personalProductSpaceId: PERSONAL_ID,
      productSpaceContextKey: 'k',
      contextVersion: 1,
      pendingSwitch: null,
      onSelectProductSpace: () => {},
      onRequestSwitch: async () => {},
      onOpenCreateProject,
      onConfirmStopAndSwitch: () => {},
      onRetryFailedStops: () => {},
      onRetryTargetLoad: () => {},
      onCancelSwitch: () => {},
      onDismissTargetAccessLost: () => {},
      onStopSwitchExecution: () => {},
    }
    render(createElement(ProductSpaceProvider, {
      value: value as never,
      children: createElement(I18nextProvider, { i18n }, createElement(
        MemberCatalogProvider, null, createElement(HomePage),
      )),
    }))
    // The verified-empty state keeps a single primary action: exactly ONE
    // create entry on the whole page surface, and no second create button
    // inside the dashed card. POO-430 U2: the copy points AT that entry
    // (home.projects.emptyPointer).
    await waitFor(() => expect(screen.getByTestId('home-project-empty').textContent).toBe('还没有项目，点右上角「创建项目」开始'))
    expect(screen.getAllByTestId('home-project-create')).toHaveLength(1)
    expect(screen.getByTestId('home-project-create').textContent).toContain('创建项目')
    expect(screen.queryAllByTestId('home-project-card')).toHaveLength(0)
    fireEvent.click(screen.getByTestId('home-project-create'))
    expect(onOpenCreateProject).toHaveBeenCalledTimes(1)
  })

  it('P2: pm:listProjects summaries render as cards with the caller role and member count, carrying the PROJECT id and owning org space', async () => {
    installProjectDirectory([
      projectSummary('pj-a', '华东区资料库', { myRole: 'manager', purpose: '区域销售资料', memberCount: 5 }),
      projectSummary('pj-b', '安控项目'),
    ])
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await waitFor(() => expect(screen.getAllByTestId('home-project-card')).toHaveLength(2))

    const cardA = card('pj-a')
    expect(cardA.getAttribute('data-product-space-id')).toBe('pj-a')
    expect(cardA.textContent).toContain('华东区资料库')
    // POO-430 U2: the role badge is GONE from the card face (it returns only
    // with the U3 hover menu) — the equivalent face facts are the name tile,
    // the chats count and the member count (P4: only when the source knows
    // it).
    expect(cardA.textContent).not.toContain('管理员')
    expect(cardA.textContent).not.toContain('所有者')
    // POO-434 U2 (Q14-A): 项目不要图标 — the color tile is gone; the face is
    // name + chats + members only.
    expect(cardA.querySelector('[data-testid="home-project-tile"]')).toBeNull()
    expect(cardA.querySelector('[data-testid="home-project-chats"]')?.textContent).toContain('个对话')
    expect(cardA.textContent).toContain('5 位成员')
    expect(card('pj-b').textContent).toContain('位成员')
    // The dot marks the ENTERED project (active-project bus) — none yet.
    expect(screen.queryByTestId('home-project-current')).toBeNull()
  })

  /** POO-624: a five-member r5 preview — one unnamed member (null name and
   * null avatar) and one pictured member, the rest named bare. */
  function r5MembersFixture() {
    return [
      { accountId: 'acc-1', displayName: '李明', avatarUrl: '/api/avatars/acc-1' },
      { accountId: 'acc-2', displayName: '王芳', avatarUrl: null },
      { accountId: 'acc-3', displayName: null, avatarUrl: null },
      { accountId: 'acc-4', displayName: '赵六', avatarUrl: null },
      { accountId: 'acc-5', displayName: '钱七', avatarUrl: null },
    ]
  }

  it('POO-624 a·Q7A) an r5 row renders the member avatar stack (4 round 22px faces with 2px surface rings + the SAME-SIZE circular +1 badge); an r1 row without members keeps the 文字门', async () => {
    installProjectDirectory([
      projectSummary('pj-r5', '五人项目', { memberCount: 5, members: r5MembersFixture() }),
      projectSummary('pj-b', '无预览项目'),
    ], 'poo205-contract-r5')
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await waitFor(() => expect(screen.getAllByTestId('home-project-card')).toHaveLength(2))

    // The r5 card: exactly max=4 faces inside the stack, and the badge
    // counts the rest from memberCount (5 − 4 = +1) — the Q7-A 定案 slice.
    const stack = screen.getByTestId('home-project-members')
    expect(stack.querySelectorAll('[data-testid="user-avatar"]')).toHaveLength(4)
    expect(stack.textContent).toContain('+1')
    // The stack names the project's size for screen readers (memberCount wins
    // when the row carries it).
    expect(stack.getAttribute('aria-label')).toContain('5 位成员')
    // The stack is an accessible GROUP of member faces (审查修复 P3).
    expect(stack.getAttribute('role')).toBe('group')
    // The faces are the Q7-A 22px circles (design `.ph-av` 22px).
    const face = stack.querySelector('[data-testid="user-avatar"] > div')
    expect(face?.className).toContain('size-[22px]')
    // The initials ride the 9.5px/700 face typography (textClassName lands on
    // the fallback span — the white COLOR comes from the palette's inline
    // style, so no color class is pinned).
    const initials = face?.querySelector('span')
    expect(initials?.className).toContain('text-[9.5px]')
    expect(initials?.className).toContain('font-bold')
    // Every face carries the 2px surface separator ring drawn INSIDE its
    // edge (the inset overlay span — design `border: 2px solid surface`).
    const rings = stack.querySelectorAll('span.border-2.border-surface')
    expect(rings).toHaveLength(4)
    // The badge is a CIRCLE the same size as the faces (Q7-A `.ph-av.is-more`)
    // — never the retired capsule (min-w floor + padding); `relative` tiers
    // it with the face wrappers so it paints ON TOP of the 4th face (复验 P1).
    const badge = Array.from(stack.children).find(child => child.textContent === '+1')
    expect(badge?.className).toContain('relative')
    expect(badge?.className).toContain('size-[22px]')
    expect(badge?.className).toContain('rounded-full')
    expect(badge?.className).toContain('border-2 border-surface')
    expect(badge?.className).not.toContain('min-w')
    expect(badge?.className).not.toContain('w-auto')
    expect(badge?.className).not.toContain('px-')
    // The unnamed member (displayName null) falls back to the shared
    // 未命名成员 label instead of a blank face — the pinned glyph is 未
    // (审查修复 d: the old 「王」 assertion matched NAMED member 王芳 and
    // proved nothing about the fallback); it rides INSIDE the max=4 slice.
    expect(stack.textContent).toContain('未')

    // POO-679: the stack mounts in the footer's LEFT cluster — the SAME
    // wrapper as the chats count (structural proof it left the retired
    // Q7-A same-spot swap container on the right).
    const workChats = card('pj-r5').querySelector('[data-testid="home-project-chats"]')
    expect(workChats).toBeTruthy()
    expect(stack.parentElement).toBe(workChats!.parentElement)

    // The r1 row (no members key) keeps the frozen fallback: the 「N 位成员」
    // text gate, no avatar stack at all — the 回落证明 for old backends
    // (审查修复 e: assert the DIGIT — 「2 位成员」, not just the suffix).
    const plainCard = card('pj-b')
    expect(plainCard.querySelector('[data-testid="home-project-members"]')).toBeNull()
    expect(plainCard.textContent).toContain('2 位成员')
    // POO-679: the 文字门 fallback follows the stack to the LEFT cluster —
    // the same wrapper as the chats count, no longer beside the resume
    // button in the old right swap container. The 文字门 span carries
    // truncate (review-fix r1) so a long count line can never wrap or push
    // the rest of the row around.
    const plainGate = Array.from(plainCard.querySelectorAll('span'))
      .find(span => span.textContent?.includes('2 位成员'))
    const plainChats = plainCard.querySelector('[data-testid="home-project-chats"]')
    expect(plainGate).toBeTruthy()
    expect(plainChats).toBeTruthy()
    expect(plainGate!.parentElement).toBe(plainChats!.parentElement)
    expect(plainGate!.className).toContain('truncate')
    // 复验 P2 (review-fix r1 形态): the resume button floats footer-level
    // absolute on EVERY card — zero footprint at rest, pointer-events gated
    // until hover/focus.
    const plainResume = plainCard.querySelector('[data-testid="home-project-resume"]')
    expect(plainResume?.className).toContain('absolute')
    expect(plainResume?.className).toContain('pointer-events-none')
    expect(plainResume?.className).toContain('group-hover:pointer-events-auto')
  })

  it('POO-624 a·补) an EMPTY members array is not a preview — the 文字门 keeps counting (2 位成员), no stack', async () => {
    installProjectDirectory([
      projectSummary('pj-empty', '空预览项目', { memberCount: 2, members: [] }),
    ], 'poo205-contract-r5')
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await waitFor(() => expect(screen.getAllByTestId('home-project-card')).toHaveLength(1))

    expect(screen.queryByTestId('home-project-members')).toBeNull()
    expect(card('pj-empty').textContent).toContain('2 位成员')
  })

  it('POO-679) 工作卡头像组常驻左簇：堆叠与「N 个对话」同侧同簇、DOM 顺序 chats→堆叠、不随 hover/键盘聚焦隐藏（无 group-hover:opacity-0），resume 按钮悬浮右缘（footer 级 absolute + pointer-events 门、静止零占位、footer 无 justify-between），悬停浮现类保留、往返节点不换', async () => {
    installProjectDirectory([
      projectSummary('pj-hover', '悬停项目', { memberCount: 5, members: r5MembersFixture() }),
    ], 'poo205-contract-r5')
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await waitFor(() => expect(card('pj-hover')).toBeTruthy())

    const cardEl = card('pj-hover')
    const stack = screen.getByTestId('home-project-members')
    const resume = screen.getByTestId('home-project-resume')
    // POO-679 (2026-12-31 用户拍板，取代 POO-430 Q7-A 悬停换位；CSS :hover
    // is not simulated in the harness — the class presence/absence IS the
    // contract, the ConnectCard.states precedent):
    // the stack mounts in the footer's LEFT cluster, the SAME wrapper as the
    // chats count — structural proof it left the retired right same-spot
    // swap container (which the chats span was never inside).
    const chats = screen.getByTestId('home-project-chats')
    expect(stack.parentElement).toBe(chats.parentElement)
    // DOM order inside the left cluster (review-fix r1 — order was never
    // pinned before): the chats count first, the faces immediately after.
    expect(chats.nextElementSibling).toBe(stack)
    // The chats span carries truncate — the long-line safety net that keeps
    // the count from wrapping or squeezing the faces.
    expect(chats.className).toContain('truncate')
    // review-fix r2: the left cluster carries the 22px floor — with the
    // button absolute (zero footprint) it is the only in-flow child, so
    // this floor is what keeps the footer from collapsing (the pre-card
    // right container carried the same floor).
    expect(chats.parentElement?.className).toContain('min-h-[22px]')
    // RESIDENT: the stack never hides on card hover or keyboard focus —
    // both swap classes are gone from the stack root. The avatar context
    // must survive the very hover that decides whether to enter.
    expect(stack.className).not.toContain('group-hover:opacity-0')
    expect(stack.className).not.toContain('group-focus-within:opacity-0')
    // The resume button floats at the footer's RIGHT EDGE as a footer-level
    // absolute overlay (review-fix r1 — the in-flow button squeezed the
    // left cluster out in long-label locales): zero footprint at rest, and
    // pointer-events gated so the hidden button cannot intercept clicks
    // meant for the faces/count until card hover / keyboard focus.
    expect(resume.className).toContain('absolute')
    expect(resume.className).toContain('right-0')
    expect(resume.className).toContain('pointer-events-none')
    expect(resume.className).toContain('group-hover:pointer-events-auto')
    expect(resume.className).toContain('group-focus-within:pointer-events-auto')
    expect(resume.parentElement).toBe(chats.parentElement!.parentElement)
    // The footer is the button's relative positioning context — and it no
    // longer runs justify-between: the left cluster owns the whole row,
    // the absolute button takes no flex slot in it.
    expect(resume.parentElement?.className).toContain('relative')
    expect(resume.parentElement?.className).not.toContain('justify-between')
    // review-fix r4: the hover yield is a PRECISE placeholder — an
    // aria-hidden in-flow span between the left cluster and the button,
    // mirroring the button's exact label and shape: hidden at rest
    // (max-w-0 overflow-hidden, text-transparent), grown on hover /
    // keyboard focus to max-w-[180px] — above THAT locale's real button
    // width (the cap covers the longest original-value label), not r3's
    // fixed 92px pad. Pre-r4 code (the pr case)
    // mounts no such span, so these pins fail on it.
    const yieldSpan = resume.previousElementSibling
    // DOM order: cluster → placeholder → button (the strip must sit where
    // the button will land, in flow, before it).
    expect(yieldSpan?.tagName).toBe('SPAN')
    expect(yieldSpan).toBe(chats.parentElement!.nextElementSibling)
    expect(yieldSpan?.getAttribute('aria-hidden')).toBe('true')
    expect(yieldSpan?.getAttribute('tabindex')).toBe('-1')
    expect(yieldSpan?.className).toContain('max-w-0')
    expect(yieldSpan?.className).toContain('overflow-hidden')
    expect(yieldSpan?.className).toContain('group-hover:max-w-[180px]')
    expect(yieldSpan?.className).toContain('group-focus-within:max-w-[180px]')
    expect(yieldSpan?.className).toContain('text-transparent')
    // Same label as the button (same t() expression + ternary) — the
    // placeholder's grown width must equal the button's real width.
    expect(yieldSpan?.textContent).toBe(resume.textContent)
    // Reduced-motion gate: the yield swap is instant with no animation
    // (r4 P3 follow-up — this class was never asserted before).
    expect(yieldSpan?.className).toContain('motion-reduce:transition-none')
    expect(yieldSpan?.className).toContain('duration-200')
    // And the footer itself no longer carries the retired r3 pr classes.
    expect(resume.parentElement?.className).not.toContain('pr-[92px]')
    // Footer DOM order: the left cluster (the chats count's wrapper) is the
    // FIRST child; the absolute button trails as the last child, occupying
    // no flex slot beside the cluster.
    expect(resume.parentElement!.firstElementChild).toBe(chats.parentElement)
    expect(resume.parentElement!.lastElementChild).toBe(resume)
    // The hover float itself stays: opacity-0 → group-hover/group-focus-within
    // fade-in; min-h keeps the floating button's hit area from collapsing.
    expect(resume.className).toContain('opacity-0')
    expect(resume.className).toContain('group-hover:opacity-100')
    expect(resume.className).toContain('group-focus-within:opacity-100')
    expect(resume.className).toContain('min-h-[24px]')
    // review-fix r6: pin the label too (POO-679 — reverted to the baseline
    // original, the shortened labels were rejected by the user). No real
    // session in this fixture → the「开始对话」label.
    expect(resume.textContent).toBe('开始对话')

    // mouseEnter / mouseLeave round-trip: nothing is stateful across the
    // round trip (the stack is resident, the button's fade is pure CSS) —
    // these events just prove both nodes stay mounted through it.
    fireEvent.mouseEnter(cardEl)
    expect(screen.getByTestId('home-project-members')).toBe(stack)
    expect(screen.getByTestId('home-project-resume')).toBe(resume)
    fireEvent.mouseLeave(cardEl)
    expect(screen.getByTestId('home-project-members')).toBe(stack)
    expect(screen.getByTestId('home-project-resume')).toBe(resume)
  })

  it('POO-679 review-fix r2) 个人空间卡（无堆叠无文字门）：footer 仍在、高度下限由左簇 min-h-[22px] 撑住，有真实会话时 resume 文案为回退后的「继续对话」', async () => {
    // Personal directory scope: entries carry NO organizationEnterpriseId
    // (POO-269 U7a shape) and the card renders neither the stack nor the
    // 文字门 — exactly the shape whose footer would collapse to the bare
    // chats line-height without a floor.
    pmListProjects.mockImplementation(async () => ({
      contractVersion: 'poo205-contract-r1',
      projects: [
        { id: 'pj-personal-floor', organizationProductSpaceId: PERSONAL_ID, name: '个人下限项目', myRole: 'owner', memberCount: 1, purpose: '', createdAt: '2026-11-08T00:00:00.000Z', updatedAt: '2026-11-08T00:00:00.000Z' },
      ],
    }))
    installSessions([
      { workspaceId: 'ws-projects', id: 's-personal-floor', projectId: 'pj-personal-floor', name: '个人会话', preview: '个人会话', lastFinalMessageId: 'm1', lastMessageAt: Date.now() - HOUR_MS, createdAt: Date.now() - 2 * HOUR_MS },
    ])
    render(homeTree([], undefined, { activeSpace: personalHomeSpace() }))
    await waitFor(() => expect(card('pj-personal-floor')).toBeTruthy())

    // Neither faces NOR the 文字门 render in a personal space — the left
    // cluster's only in-flow content is the chats count.
    expect(screen.queryByTestId('home-project-members')).toBeNull()
    expect(card('pj-personal-floor').textContent).not.toContain('位成员')
    const chats = screen.getByTestId('home-project-chats')
    const resume = screen.getByTestId('home-project-resume')
    // The footer still mounts, the left cluster is its first child, and the
    // cluster carries min-h-[22px] — the floor that keeps the footer from
    // collapsing now the button is absolute (same floor the pre-card right
    // container carried). happy-dom does no layout, so the class pin IS the
    // discriminable height assertion here.
    const footer = resume.parentElement!
    expect(footer).toBeTruthy()
    expect(footer.firstElementChild).toBe(chats.parentElement)
    expect(chats.parentElement?.className).toContain('min-h-[22px]')
    // Real session present → the REVERTED resume label (POO-679 r6).
    expect(resume.textContent).toBe('继续对话')
    // review-fix r5: the placeholder mirrors the button's t() ternary —
    // this fixture's REAL session pins the resume branch («继续对话»). The
    // structural case above covers only the start branch, so a placeholder
    // stuck on the start label would still pass it (mutation m13 blind
    // spot).
    expect(resume.previousElementSibling?.textContent).toBe('继续对话')
  })

  it('POO-624 b·补) memberCount ABSENT + 5 preview rows → the badge counts from the preview itself (+1) and the accessible name says 5', async () => {
    installProjectDirectory([
      projectSummary('pj-nocount', '无数项目', { memberCount: undefined, members: r5MembersFixture() }),
    ], 'poo205-contract-r5')
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await waitFor(() => expect(screen.getAllByTestId('home-project-card')).toHaveLength(1))

    // The `memberCount ?? members.length` branch: the preview (5) stands in
    // for the missing count — 5 − 4 = +1, aria-label 5 位成员.
    const stack = screen.getByTestId('home-project-members')
    expect(stack.querySelectorAll('[data-testid="user-avatar"]')).toHaveLength(4)
    expect(stack.textContent).toContain('+1')
    expect(stack.getAttribute('aria-label')).toContain('5 位成员')
  })

  it('POO-624 b) the initials color keys on the ACCOUNT, not the label — the same accountId paints the same color under two DIFFERENT display names', async () => {
    // 审查修复 f: the SAME account rides two cards under DIFFERENT labels
    // (unnamed on 项目甲, named 王芳 on 项目乙) — if the hash keyed on the
    // NAME (or on the fallback label), the two faces would diverge.
    installProjectDirectory([
      projectSummary('pj-x', '项目甲', { memberCount: 2, members: [{ accountId: 'acc-shared', displayName: null, avatarUrl: null }, { accountId: 'acc-x', displayName: '张三', avatarUrl: null }] }),
      projectSummary('pj-y', '项目乙', { memberCount: 3, members: [{ accountId: 'acc-y', displayName: '李四', avatarUrl: null }, { accountId: 'acc-shared', displayName: '王芳', avatarUrl: null }] }),
    ], 'poo205-contract-r5')
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await waitFor(() => expect(screen.getAllByTestId('home-project-card')).toHaveLength(2))

    const colors = screen.getAllByTestId('home-project-card').map(cardEl =>
      Array.from(cardEl.querySelectorAll('[data-testid="user-avatar"]'))
        .map(avatar => avatar.getAttribute('data-avatar-color')))
    // The shared account's palette index comes from the userId hash
    // (IDNC-08) — identical and defined on both cards despite the
    // different (and null) display names.
    expect(colors[0]![0]).toBeTruthy()
    expect(colors[0]![0]).toBe(colors[1]![1])
  })

  it('P3: cards order by the device-local visit record (recency first) and Enter activates the card through the host prop', async () => {
    const onEnterProject = jest.fn()
    recordProjectVisit(ACCOUNT_ID, 'pj-a', 2_000)
    recordProjectVisit(ACCOUNT_ID, 'pj-b', 1_000)
    installProjectDirectory([
      projectSummary('pj-a', '华东区资料库'),
      projectSummary('pj-b', '安控项目'),
      projectSummary('pj-c', '巡检项目'),
    ])
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')], onEnterProject))
    // Recency first (P3): the 2_000 visit leads the 1_000 visit, which still
    // leads the never-visited project.
    await waitFor(() => {
      const ids = screen.getAllByTestId('home-project-card')
        .map(item => item.getAttribute('data-product-space-id'))
      expect(ids).toEqual(['pj-a', 'pj-b', 'pj-c'])
    })

    fireEvent.click(card('pj-c'))
    expect(onEnterProject).toHaveBeenCalledWith('pj-c')
    fireEvent.keyDown(card('pj-a'), { key: 'Enter' })
    expect(onEnterProject).toHaveBeenCalledWith('pj-a')
    expect(onEnterProject).toHaveBeenCalledTimes(2)
  })

  it('P3/U9 → POO-537 (HOME5-P-01/P-03): the search is RESIDENT — an active query shows EVERY active match; the grid caps at 9 and the in-place expand/collapse pair is gone', async () => {
    // Latin names keep sort order == insertion order, so index-based
    // visibility assertions stay readable.
    const projects = ['A', 'B', 'C', 'D', 'E', 'F', 'G']
      .map((letter, index) => projectSummary(`pj-${index}`, `Project ${letter}`))
    installProjectDirectory(projects)
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await waitFor(() => expect(screen.getAllByTestId('home-project-card')).toHaveLength(7))

    expect(screen.getByTestId('home-project-search')).toBeTruthy()
    // POO-537 (N3-a/A1-a): the expand/collapse pair is RETIRED — 7 ≤ 9 shows
    // every card with no in-place control. POO-586: the「全部 N 个 ›」page
    // link is ALWAYS on while any unarchived project exists (the 全部项目
    // page is the only route to the archived page's head link), so 7 shows
    // it with the full unarchived count — N counts the directory, not the
    // 9-cap.
    expect(screen.queryByTestId('home-project-expand')).toBeNull()
    expect(screen.queryByTestId('home-project-collapse')).toBeNull()
    expect(screen.getByTestId('home-project-all-link').textContent).toBe('全部 7 个')
    for (const id of ['pj-0', 'pj-2', 'pj-6']) {
      expect(card(id).className).not.toContain('hidden')
    }

    // An active query shows EVERY match over the full authorized set.
    const search = screen.getByTestId('home-project-search') as HTMLInputElement
    fireEvent.change(search, { target: { value: 'Project G' } })
    expect(screen.getAllByTestId('home-project-card')).toHaveLength(1)
    expect(screen.queryByTestId('home-project-no-matches')).toBeNull()

    // Zero active matches (and no archived data until the POL-397 contract
    // lands — the archive seam stays fail-closed) renders the plain hint.
    fireEvent.change(search, { target: { value: '不存在' } })
    expect(screen.getByTestId('home-project-no-matches').textContent).toBe('没有匹配的项目')
    expect(screen.queryAllByTestId('home-project-card')).toHaveLength(0)
    expect(screen.queryByTestId('home-project-archived-matches')).toBeNull()
    expect(search.nextElementSibling?.getAttribute('data-testid')).toBe('home-project-no-matches')

    // Clearing the query restores the uncapped (here: 7-card) grid.
    fireEvent.change(search, { target: { value: '' } })
    expect(screen.getAllByTestId('home-project-card')).toHaveLength(7)
    expect(screen.queryByTestId('home-project-no-matches')).toBeNull()
    expect((search as HTMLInputElement).value).toBe('')
  })

  it('POO-537 (HOME5-P-01): the home grid caps at 9 unarchived projects — over 9 the header grows the「全部 N 个 ›」page link, never an in-place expander', async () => {
    const ten = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J']
      .map((letter, index) => projectSummary(`pj-${index}`, `Project ${letter}`))
    installProjectDirectory(ten)
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    // Exactly 9 cards — the 10th project exists only behind the page link.
    await waitFor(() => expect(screen.getAllByTestId('home-project-card')).toHaveLength(9))
    expect(screen.queryByTestId('home-project-expand')).toBeNull()
    expect(screen.queryByTestId('home-project-collapse')).toBeNull()
    const allLink = screen.getByTestId('home-project-all-link')
    // N = the UNARCHIVED count (D1), not the rendered card count.
    expect(allLink.textContent).toBe('全部 10 个')

    // An active query suspends the cap: every match renders (still no
    // expand/collapse pair anywhere).
    const search = screen.getByTestId('home-project-search') as HTMLInputElement
    fireEvent.change(search, { target: { value: 'Project' } })
    expect(screen.getAllByTestId('home-project-card')).toHaveLength(10)
    expect(screen.queryByTestId('home-project-expand')).toBeNull()
    expect(screen.queryByTestId('home-project-collapse')).toBeNull()
    fireEvent.change(search, { target: { value: '' } })
    expect(screen.getAllByTestId('home-project-card')).toHaveLength(9)
  })

  it('P4: a failed pm:listProjects renders the load-failed face, never 「还没有项目」; a version mismatch loses the retry (U4 local guide only on an unhosted mount)', async () => {
    pmListProjects.mockImplementation(async () => { throw { code: 'contract_version_unsupported' } })
    const first = render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    const errorFace = await screen.findByTestId('home-project-error')
    expect(errorFace.textContent).toContain('当前连接的服务暂不支持此功能，需要管理员检查服务版本。')
    expect(screen.queryByTestId('home-project-error-retry')).toBeNull()
    expect(screen.queryByTestId('home-project-empty')).toBeNull()

    const guide = screen.getByTestId('home-project-update-guide')
    expect(guide.getAttribute('aria-expanded')).toBe('false')
    // POO-434 裁定 B: home primary buttons keep the hairline shadow token and
    // hover as a subtle accent wash — no translate lift, no hover shadow.
    expect(guide.className).toContain('shadow-minimal')
    expect(guide.className).toContain('hover:bg-accent/90')
    expect(guide.className).not.toContain('-translate-y')
    expect(guide.className).not.toContain('hover:shadow')
    fireEvent.click(guide)
    const guideBody = screen.getByTestId('home-project-update-guide-body')
    expect(guideBody.textContent).toContain('请联系单位的 Polo 管理员，告知当前无法使用项目功能，请其检查服务与客户端版本是否兼容。')
    expect(screen.queryByTestId('home-project-client-update')).toBeNull()
    expect(guide.getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(guide)
    expect(screen.queryByTestId('home-project-update-guide-body')).toBeNull()
    first.unmount()

    // A generic failure keeps the retry, and the retry re-runs the request.
    pmListProjects.mockImplementation(async () => { throw new Error('transport down') })
    const { unmount } = render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await screen.findByTestId('home-project-error')
    expect(screen.getByTestId('home-project-error').textContent).toContain('无法加载项目')
    expect(screen.getByTestId('home-project-error-retry')).toBeTruthy()
    expect(screen.queryByTestId('home-project-empty')).toBeNull()
    fireEvent.click(screen.getByTestId('home-project-error-retry'))
    await waitFor(() => expect(pmListProjects.mock.calls.length).toBeGreaterThanOrEqual(2))
    unmount()
  })

  it('POO-269 U7a flip: a PERSONAL committed space requests the directory with the strict personal scope — no organizationEnterpriseId own property; the enterprise envelope is unchanged', async () => {
    const personalSpace = { id: PERSONAL_ID, kind: 'personal', name: '我的个人空间', accessMode: 'active', payer: { kind: 'account' } }
    render(homeTree([], undefined, { activeSpace: personalSpace }))
    // The R2 directory read fires for EITHER committed space; the personal
    // scope is exactly {accountId, productSpaceId} — the strict wire must
    // not even see an explicit-undefined enterprise id key. (The section's
    // faces/entries for a personal space land with UI-2b; this unit owns the
    // request shape.)
    await waitFor(() => expect(pmListProjects.mock.calls).toHaveLength(1))
    const sent = pmListProjects.mock.calls[0]![0] as Record<string, unknown>
    expect(sent).toEqual({ accountId: ACCOUNT_ID, productSpaceId: PERSONAL_ID })
    expect(Object.hasOwn(sent, 'organizationEnterpriseId')).toBe(false)

    // The enterprise space keeps its r1 envelope verbatim.
    cleanup()
    pmListProjects.mockClear()
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await waitFor(() => expect(pmListProjects.mock.calls).toHaveLength(1))
    const orgSent = pmListProjects.mock.calls[0]![0] as Record<string, unknown>
    expect(orgSent).toEqual({ accountId: ACCOUNT_ID, productSpaceId: CURRENT_ORG_ID, organizationEnterpriseId: `ent-${CURRENT_ORG_ID}` })
  })

  it('C11: an ENTERPRISE committed space keeps the projects section — header, resident search and the single create entry', async () => {
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await waitFor(() => expect(screen.getByTestId('home-projects')).toBeTruthy())
    expect(screen.getByTestId('home-project-search')).toBeTruthy()
    expect(screen.getByTestId('home-project-create')).toBeTruthy()
  })
})

describe('HomePage U14 — 卡片层级（POO-205 保留）', () => {
  // POO-205 C8 (R8): the ONE settings entry is the project tab sidebar's
  // gear — the home card keeps a SINGLE action (enter), even for an owner.
  // POO-430 U2: the visible role badge AND the constant「进入项目」label are
  // retired too — the whole card stays the single activation target (the
  // role returns only with the U3 hover menu tooltip).
  it('R8: a manager project card has NO settings button, NO role badge and NO enter label — name + counts carry the face (no tile since POO-434 U2)', async () => {
    installProjectDirectory([
      projectSummary('pj-owner', '华东区资料库', { myRole: 'manager' }),
    ])
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await waitFor(() => expect(screen.getAllByTestId('home-project-card')).toHaveLength(1))
    expect(screen.queryByTestId('home-project-settings')).toBeNull()
    expect(screen.queryByTestId('home-project-settings-dialog')).toBeNull()
    expect(card('pj-owner').textContent).not.toContain('管理员')
    expect(card('pj-owner').textContent).not.toContain('所有者')
    expect(screen.queryByTestId('home-project-enter-label')).toBeNull()
    // POO-434 U2 (Q14-A): no tile, no icon — the face facts carry the card.
    expect(card('pj-owner').querySelector('[data-testid="home-project-tile"]')).toBeNull()
  })

  it('U14→POO-434 U2 (Q14-A): project cards carry NO icon tile, the「已打开」dot at the card corner clear of the ⋯ menu, and the quiet card chrome', async () => {
    installProjectDirectory([
      projectSummary('pj-entered', '已进入的项目', { myRole: 'owner' }),
      projectSummary('pj-other', '华东区资料库'),
    ])
    // POO-205: 「当前」marks the ENTERED project via the active-project bus.
    setActiveProject({
      accountId: ACCOUNT_ID,
      organizationProductSpaceId: CURRENT_ORG_ID,
      organizationEnterpriseId: ORG_ENTERPRISE_ID,
      projectId: 'pj-entered',
      name: '已进入的项目',
      myRole: 'owner',
    })
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await waitFor(() => expect(screen.getAllByTestId('home-project-card')).toHaveLength(2))

    // POO-537 (spec D1/M2, HOME5-P-12): the section title is 「项目」 and the
    // description line is GONE — the header carries no explanation sentence.
    const sectionTitle = screen.getByTestId('home-projects').querySelector('h2')
    expect(sectionTitle?.textContent).toBe('项目')
    expect(screen.getByTestId('home-projects').textContent).not.toContain('资料和对话都在这里')
    expect(screen.getByTestId('home-projects').textContent).not.toContain('和同事一起看资料、聊工作。')
    expect(screen.queryByTestId('home-projects-hint')).toBeNull()

    const expectedNames: Record<string, string> = {
      'pj-entered': '已进入的项目',
      'pj-other': '华东区资料库',
    }
    for (const id of ['pj-entered', 'pj-other']) {
      const cardElement = card(id)
      const name = expectedNames[id]!
      // POO-434 U2 (Q14-A): 项目不要图标 — no color tile, no initial block,
      // no substitute icon anywhere on the card.
      expect(cardElement.querySelector('[data-testid="home-project-tile"]')).toBeNull()
      // The「进入项目」label is retired (U3 replaces it with the hover menu).
      expect(cardElement.querySelector('[data-testid="home-project-enter-label"]')).toBeNull()
      // POO-434 U2 quiet card language: white face + hairline border on the
      // Tailwind radius scale, NO shadow and NO hover lift (the class names
      // are pinned absent, not just the old ones renamed).
      expect(cardElement.className).toContain('rounded-2xl')
      expect(cardElement.className).toContain('client-material-card')
      expect(cardElement.className).not.toContain('shadow-xs')
      expect(cardElement.className).not.toContain('shadow-middle')
      expect(cardElement.className).not.toContain('-translate-y')
      expect(cardElement.className).toContain('hover:border-foreground-20')
      const nameText = cardElement.querySelector('h3')?.textContent ?? ''
      expect(nameText).toBe(name)
      expect(cardElement.getAttribute('aria-label')).toBe(nameText)
    }
    // The「已打开」dot rides the ENTERED project only, at the CARD's top-right
    // corner, beside (not under) the ⋯ menu: the menu button occupies
    // right-[10px..38px] top-[10px..38px]; the dot sits at right-[44px] and
    // is vertically centered with the menu (top-[20px]).
    const enteredDot = card('pj-entered').querySelector('[data-testid="home-project-current"]')
    expect(enteredDot).toBeTruthy()
    expect(enteredDot?.className).toContain('right-[44px]')
    expect(enteredDot?.className).toContain('top-[20px]')
    expect(enteredDot?.className).toContain('bg-accent')
    expect(enteredDot?.className).toContain('ring-surface')
    // 复审 M6: the title row reserves that same right band (44px) so a long
    // first line ends before the dot AND before the hover-revealed ⋯ menu.
    const enteredTitle = card('pj-entered').querySelector('h3')
    expect(enteredTitle?.className).toContain('pr-[44px]')
    expect(card('pj-entered').querySelector('[data-testid="home-project-menu"]')).toBeTruthy()
    expect(card('pj-other').querySelector('[data-testid="home-project-current"]')).toBeNull()

    const grid = screen.getAllByTestId('home-project-card')[0]!.parentElement!
    expect(grid.className).toContain('grid-cols-1')
    expect(grid.className).toContain('min-[761px]:grid-cols-2')
    expect(grid.className).toContain('min-[1081px]:grid-cols-3')
  })

  it('U9: the search stays discoverable with 0 / 1 / 7 projects (loading and failure never fake a search result)', async () => {
    installProjectDirectory([])
    const emptyView = render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await waitFor(() => expect(screen.getByTestId('home-project-empty')).toBeTruthy())
    expect(screen.getByTestId('home-project-search')).toBeTruthy()
    expect(screen.queryByTestId('home-project-no-matches')).toBeNull()
    emptyView.unmount()

    installProjectDirectory([projectSummary('pj-one', '唯一项目')])
    const oneView = render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await waitFor(() => expect(screen.getAllByTestId('home-project-card')).toHaveLength(1))
    expect(screen.getByTestId('home-project-search')).toBeTruthy()
    expect(screen.queryByTestId('home-project-expand')).toBeNull()
    // POO-586: the page link is ALWAYS on while any unarchived project
    // exists — a single project still hands over to the 全部项目 page (the
    // only surface with the「已归档 (N) ›」head link).
    expect(screen.getByTestId('home-project-all-link').textContent).toBe('全部 1 个')
    oneView.unmount()

    const projects = ['A', 'B', 'C', 'D', 'E', 'F', 'G']
      .map((letter, index) => projectSummary(`pj-${index}`, `Project ${letter}`))
    installProjectDirectory(projects)
    const sevenView = render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await waitFor(() => expect(screen.getAllByTestId('home-project-card')).toHaveLength(7))
    expect(screen.getByTestId('home-project-search')).toBeTruthy()
    // POO-586: 7 ≤ 9 keeps the full grid AND the always-on page link (the
    // cap test above owns the >9 case).
    expect(screen.getByTestId('home-project-all-link').textContent).toBe('全部 7 个')
    sevenView.unmount()

    // POO-245: the 7-project read above wrote the device cache; this render
    // pins the NO-cache failure face, so drop the cache first (the
    // cached-failure face is the stale banner, covered by its own test).
    __resetProjectDirectoryCacheForTests()
    pmListProjects.mockImplementation(async () => { throw new Error('transport down') })
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await screen.findByTestId('home-project-error')
    expect(screen.getByTestId('home-project-search')).toBeTruthy()
    expect(screen.queryByTestId('home-project-no-matches')).toBeNull()
    expect(screen.queryByTestId('home-project-empty')).toBeNull()
  })

  it('U9: an account change clears the project query (the query never crosses accounts)', async () => {
    const projects = ['A', 'B', 'C', 'D', 'E', 'F', 'G']
      .map((letter, index) => projectSummary(`pj-${index}`, `Project ${letter}`))
    installProjectDirectory(projects)
    const view = render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await waitFor(() => expect(screen.getAllByTestId('home-project-card')).toHaveLength(7))
    const search = screen.getByTestId('home-project-search') as HTMLInputElement
    fireEvent.change(search, { target: { value: 'Project B' } })
    expect(screen.getAllByTestId('home-project-card')).toHaveLength(1)

    // A different signed-in account remounts the same section with a FRESH
    // query — the filter no longer applies.
    const accountBProjects = projects.map(project => ({ ...project, id: `b-${project.id}` }))
    installProjectDirectory(accountBProjects)
    view.rerender(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')], undefined, { accountId: 'account-projects-b' }))
    await waitFor(() => expect(screen.getAllByTestId('home-project-card')).toHaveLength(7))
    expect((screen.getByTestId('home-project-search') as HTMLInputElement).value).toBe('')
  })
})

describe('HomePage POO-245 项目目录缓存（HOME-UI-02…05）', () => {
  // Verbatim the projection a successful pm:listProjects read puts into the
  // cards — the cache must round-trip EVERY field the enter path consumes.
  const CACHED_ENTRY: ProjectDirectoryEntry = {
    id: 'pj-cache-a',
    name: '缓存项目甲',
    role: 'member',
    purpose: '缓存目的',
    instructions: '缓存说明',
    memberCount: 3,
    organizationEnterpriseId: ORG_ENTERPRISE_ID,
    organizationProductSpaceId: CURRENT_ORG_ID,
  }

  it('HOME-UI-02: 有缓存首帧直出卡片（无骨架），后台刷新成功后原位更新为 2 条', async () => {
    rememberProjectDirectory(ACCOUNT_ID, CURRENT_ORG_ID, [CACHED_ENTRY])
    let resolveFetch!: (response: Record<string, unknown>) => void
    pmListProjects.mockImplementation(() => new Promise(resolve => { resolveFetch = resolve }))
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    // FIRST frame after mount: the cached card is already there, no skeleton.
    expect(screen.getAllByTestId('home-project-card')).toHaveLength(1)
    expect(screen.queryByTestId('home-project-loading')).toBeNull()
    expect(card('pj-cache-a').textContent).toContain('缓存项目甲')
    expect(screen.queryByTestId('home-project-empty')).toBeNull()
    // The background refresh completes: the SAME list updates in place.
    await act(async () => {
      resolveFetch({
        contractVersion: 'poo205-contract-r1',
        organizationEnterpriseId: ORG_ENTERPRISE_ID,
        projects: [projectSummary('pj-cache-a', '缓存项目甲'), projectSummary('pj-cache-b', '缓存项目乙')],
      })
    })
    await waitFor(() => expect(screen.getAllByTestId('home-project-card')).toHaveLength(2))
    expect(card('pj-cache-b').textContent).toContain('缓存项目乙')
    expect(screen.queryByTestId('home-project-loading')).toBeNull()
    expect(screen.queryByTestId('home-project-stale')).toBeNull()
    // The successful read persists the refreshed directory.
    expect(JSON.parse(localStorage.getItem(`poo196.projects:directory-cache:${ACCOUNT_ID}:${CURRENT_ORG_ID}`) ?? '[]'))
      .toHaveLength(2)
  })

  it('HOME-UI-03: 刷新失败且有缓存 → 卡片保留 + stale 条与重试入口，无 error 面；点重试再发请求', async () => {
    rememberProjectDirectory(ACCOUNT_ID, CURRENT_ORG_ID, [CACHED_ENTRY])
    pmListProjects.mockImplementation(async () => { throw new Error('transport down') })
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await waitFor(() => expect(screen.getByTestId('home-project-stale')).toBeTruthy())
    expect(screen.getAllByTestId('home-project-card')).toHaveLength(1)
    expect(card('pj-cache-a').textContent).toContain('缓存项目甲')
    expect(screen.queryByTestId('home-project-error')).toBeNull()
    expect(screen.queryByTestId('home-project-empty')).toBeNull()
    expect(screen.queryByTestId('home-project-loading')).toBeNull()

    // The explicit retry re-runs the SAME wire read (still failing here —
    // the retained list just stays stale; it never falls back to the error
    // face or the skeleton).
    fireEvent.click(screen.getByTestId('home-project-stale-retry'))
    await waitFor(() => expect(pmListProjects.mock.calls.length).toBeGreaterThanOrEqual(2))
    expect(screen.getAllByTestId('home-project-card')).toHaveLength(1)
    expect(screen.getByTestId('home-project-stale')).toBeTruthy()
    expect(screen.queryByTestId('home-project-error')).toBeNull()
    expect(screen.queryByTestId('home-project-loading')).toBeNull()
  })

  it('HOME-UI-02: 刷新挂起期间任何时刻都不出现骨架（缓存直出不闪白）', async () => {
    rememberProjectDirectory(ACCOUNT_ID, CURRENT_ORG_ID, [CACHED_ENTRY])
    let resolveFetch!: (response: Record<string, unknown>) => void
    pmListProjects.mockImplementation(() => new Promise(resolve => { resolveFetch = resolve }))
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    expect(screen.getAllByTestId('home-project-card')).toHaveLength(1)
    expect(screen.queryByTestId('home-project-loading')).toBeNull()
    // Let timers run while the wire is still pending: the cards stay, the
    // skeleton never flashes.
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)) })
    expect(screen.getAllByTestId('home-project-card')).toHaveLength(1)
    expect(screen.queryByTestId('home-project-loading')).toBeNull()
    await act(async () => {
      resolveFetch({
        contractVersion: 'poo205-contract-r1',
        organizationEnterpriseId: ORG_ENTERPRISE_ID,
        projects: [projectSummary('pj-cache-a', '缓存项目甲')],
      })
    })
    expect(screen.getAllByTestId('home-project-card')).toHaveLength(1)
    expect(screen.queryByTestId('home-project-loading')).toBeNull()
  })

  it('HOME-UI-04: 无缓存时首帧仍是骨架，随后成功空读落到「还没有项目」且空数组写入缓存', async () => {
    let resolveFetch!: (response: Record<string, unknown>) => void
    pmListProjects.mockImplementation(() => new Promise(resolve => { resolveFetch = resolve }))
    const view = render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    // No cache: the honest loading skeleton — never 「还没有项目」.
    expect(screen.getByTestId('home-project-loading')).toBeTruthy()
    expect(screen.queryByTestId('home-project-empty')).toBeNull()
    expect(screen.queryAllByTestId('home-project-card')).toHaveLength(0)
    await act(async () => {
      resolveFetch({
        contractVersion: 'poo205-contract-r1',
        organizationEnterpriseId: ORG_ENTERPRISE_ID,
        projects: [],
      })
    })
    await waitFor(() => expect(screen.getByTestId('home-project-empty')).toBeTruthy())
    // An EMPTY verified read IS cached: the key now holds `[]` (a verified
    // empty overwrites any stale rows — no ghost cards on the next mount).
    expect(JSON.parse(localStorage.getItem(`poo196.projects:directory-cache:${ACCOUNT_ID}:${CURRENT_ORG_ID}`) ?? 'null'))
      .toEqual([])
    view.unmount()
  })

  it('HOME-UI-05: 缓存 1 条 → 刷新返回 [] → 缓存被 [] 覆盖 → 重新挂载首帧直接是空态（无旧卡片、无骨架）', async () => {
    rememberProjectDirectory(ACCOUNT_ID, CURRENT_ORG_ID, [CACHED_ENTRY])
    let resolveFetch!: (response: Record<string, unknown>) => void
    pmListProjects.mockImplementation(() => new Promise(resolve => { resolveFetch = resolve }))
    const view = render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    // First frame: the stale cached card paints (the wire has not spoken yet).
    expect(screen.getAllByTestId('home-project-card')).toHaveLength(1)
    // The refresh verifies the projects are GONE: cards drop, the verified
    // empty face lands, and the `[]` overwrites the stale cache on disk.
    await act(async () => {
      resolveFetch({
        contractVersion: 'poo205-contract-r1',
        organizationEnterpriseId: ORG_ENTERPRISE_ID,
        projects: [],
      })
    })
    await waitFor(() => expect(screen.getByTestId('home-project-empty')).toBeTruthy())
    expect(screen.queryAllByTestId('home-project-card')).toHaveLength(0)
    expect(JSON.parse(localStorage.getItem(`poo196.projects:directory-cache:${ACCOUNT_ID}:${CURRENT_ORG_ID}`) ?? 'null'))
      .toEqual([])
    // Remount: the FIRST frame is the verified empty face — the deleted
    // project must not flash (no ghost card, no skeleton).
    view.unmount()
    pmListProjects.mockImplementation(() => new Promise(() => {}))
    const remount = render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    expect(screen.queryAllByTestId('home-project-card')).toHaveLength(0)
    expect(screen.queryByTestId('home-project-loading')).toBeNull()
    expect(screen.getByTestId('home-project-empty')).toBeTruthy()
    remount.unmount()
  })

  it('HOME-UI-04/05: 切换账号 → 上一个账号的缓存卡片绝不渲染（先骨架，再落到 B 自己的结果）', async () => {
    rememberProjectDirectory(ACCOUNT_ID, CURRENT_ORG_ID, [CACHED_ENTRY])
    // The A wire read hangs: the cached paint stays the observable truth (a
    // completed read is the authority and would legitimately replace it).
    pmListProjects.mockImplementation(() => new Promise(() => {}))
    const view = render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await waitFor(() => expect(screen.getAllByTestId('home-project-card')).toHaveLength(1))
    // Account B has NO cache for the same org: A's card must vanish at once
    // (loading face), and B's own verified-empty read closes the section.
    installProjectDirectory([])
    view.rerender(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')], undefined, { accountId: 'account-projects-b' }))
    expect(screen.queryAllByTestId('home-project-card')).toHaveLength(0)
    expect(screen.getByTestId('home-project-loading')).toBeTruthy()
    await waitFor(() => expect(screen.getByTestId('home-project-empty')).toBeTruthy())
    // Switching back to A paints A's cache again — per-scope isolation is
    // symmetric.
    pmListProjects.mockImplementation(() => new Promise(() => {}))
    view.rerender(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await waitFor(() => expect(screen.getAllByTestId('home-project-card')).toHaveLength(1))
    expect(card('pj-cache-a').textContent).toContain('缓存项目甲')
  })

  it('审查修复 P1-2: 缓存 [] + 刷新失败 → 空态与 stale 条同在，不闪错误面；重试再发请求', async () => {
    rememberProjectDirectory(ACCOUNT_ID, CURRENT_ORG_ID, [])
    pmListProjects.mockImplementation(async () => { throw new Error('transport down') })
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    // 空组织的缓存也是「有缓存」：网络抖动只会出现空态上方的 stale 条。
    await waitFor(() => expect(screen.getByTestId('home-project-stale')).toBeTruthy())
    expect(screen.getByTestId('home-project-empty')).toBeTruthy()
    expect(screen.queryByTestId('home-project-error')).toBeNull()
    expect(screen.queryAllByTestId('home-project-card')).toHaveLength(0)
    // 重试入口照常工作，再失败仍停在空态 + stale。
    fireEvent.click(screen.getByTestId('home-project-stale-retry'))
    await waitFor(() => expect(pmListProjects.mock.calls.length).toBeGreaterThanOrEqual(2))
    expect(screen.getByTestId('home-project-stale')).toBeTruthy()
    expect(screen.getByTestId('home-project-empty')).toBeTruthy()
    expect(screen.queryByTestId('home-project-error')).toBeNull()
  })

  it('审查修复 P1-3: 错误面重试先回骨架（挂起有反馈、不可连点），成功后出卡片', async () => {
    pmListProjects.mockImplementation(async () => { throw new Error('transport down') })
    const view = render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await screen.findByTestId('home-project-error')
    expect(screen.getByTestId('home-project-error-retry')).toBeTruthy()
    // 重试：请求挂起期间错误面先换成骨架（不再冻结在旧错误面）。
    let resolveFetch!: (response: Record<string, unknown>) => void
    pmListProjects.mockImplementation(() => new Promise(resolve => { resolveFetch = resolve }))
    fireEvent.click(screen.getByTestId('home-project-error-retry'))
    await waitFor(() => expect(screen.getByTestId('home-project-loading')).toBeTruthy())
    expect(screen.queryByTestId('home-project-error')).toBeNull()
    expect(screen.queryByTestId('home-project-error-retry')).toBeNull()
    await act(async () => {
      resolveFetch({
        contractVersion: 'poo205-contract-r1',
        organizationEnterpriseId: ORG_ENTERPRISE_ID,
        projects: [projectSummary('pj-after-retry', '重试后的项目')],
      })
    })
    await waitFor(() => expect(screen.getAllByTestId('home-project-card')).toHaveLength(1))
    view.unmount()
  })

  it('审查修复·裁决4: 有缓存 + 版本不支持 → 仍显示版本面与更新指引，不降级 stale', async () => {
    rememberProjectDirectory(ACCOUNT_ID, CURRENT_ORG_ID, [CACHED_ENTRY])
    pmListProjects.mockImplementation(async () => { throw { code: 'contract_version_unsupported' } })
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await screen.findByTestId('home-project-error')
    // 版本面是独立真态：缓存不遮它，也不给无效重试、不出 stale 条。
    expect(screen.getByTestId('home-project-update-guide')).toBeTruthy()
    expect(screen.queryByTestId('home-project-error-retry')).toBeNull()
    expect(screen.queryByTestId('home-project-stale')).toBeNull()
  })

  it('审查修复·裁决5: 刷新在途点击缓存卡片——忙碌态立即出现，等在途刷新后用最新条目进入', async () => {
    rememberProjectDirectory(ACCOUNT_ID, CURRENT_ORG_ID, [{ ...CACHED_ENTRY, name: '缓存旧名' }])
    let resolveFetch!: (response: Record<string, unknown>) => void
    pmListProjects.mockImplementation(() => new Promise(resolve => { resolveFetch = resolve }))
    // 生产进入路径：不传 onEnterProject，卡片点击走 enterProjectLightweight（spy）。
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    expect(card('pj-cache-a').textContent).toContain('缓存旧名')
    fireEvent.click(card('pj-cache-a'))
    // 忙碌态立刻出现；在途刷新未结束前不进入（旧字段不写进页签快照）。
    expect(card('pj-cache-a').getAttribute('aria-busy')).toBe('true')
    expect(enterProjectLightweightSpy).not.toHaveBeenCalled()
    // 刷新返回改名后的 A：进入用的是最新条目字段。
    await act(async () => {
      resolveFetch({
        contractVersion: 'poo205-contract-r1',
        organizationEnterpriseId: ORG_ENTERPRISE_ID,
        projects: [projectSummary('pj-cache-a', '缓存新名', { purpose: '最新用途' })],
      })
    })
    await waitFor(() => expect(enterProjectLightweightSpy).toHaveBeenCalledTimes(1))
    expect(enterProjectLightweightSpy.mock.calls[0]?.[0]).toBe(ACCOUNT_ID)
    expect(enterProjectLightweightSpy.mock.calls[0]?.[1]).toMatchObject({
      id: 'pj-cache-a',
      name: '缓存新名',
      purpose: '最新用途',
    })
  })

  it('复审 R2-①: 进入完成后忙碌态（aria-busy）恢复；进入路径抛错也恢复忙碌态且不外泄未处理异常', async () => {
    installProjectDirectory([projectSummary('pj-cache-a', '正常项目')])
    let resolveEnter!: (value: null) => void
    enterProjectLightweightSpy.mockImplementationOnce(
      () => new Promise(resolve => { resolveEnter = resolve }),
    )
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await waitFor(() => expect(screen.getAllByTestId('home-project-card')).toHaveLength(1))

    fireEvent.click(card('pj-cache-a'))
    expect(card('pj-cache-a').getAttribute('aria-busy')).toBe('true')
    expect(enterProjectLightweightSpy).toHaveBeenCalledTimes(1)

    await act(async () => { resolveEnter(null) })
    await waitFor(() => expect(card('pj-cache-a').getAttribute('aria-busy')).toBeNull())

    // Entering rejection must also clear busy state without leaking unhandledRejection.
    let rejectEnter!: (reason: Error) => void
    enterProjectLightweightSpy.mockImplementationOnce(
      () => new Promise((_resolve, reject) => { rejectEnter = reject }),
    )
    fireEvent.click(card('pj-cache-a'))
    expect(card('pj-cache-a').getAttribute('aria-busy')).toBe('true')
    await act(async () => { rejectEnter(new Error('enter boom')) })
    await waitFor(() => expect(card('pj-cache-a').getAttribute('aria-busy')).toBeNull())
  })

  it('复审 R2-②: 等待期间刷新 generic 失败 → 仍用缓存条目进入，进入完成后忙碌态恢复', async () => {
    rememberProjectDirectory(ACCOUNT_ID, CURRENT_ORG_ID, [{ ...CACHED_ENTRY, name: '缓存旧名' }])
    let rejectFetch!: (reason: Error) => void
    pmListProjects.mockImplementation(() => new Promise((_resolve, reject) => { rejectFetch = reject }))
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))

    fireEvent.click(card('pj-cache-a'))
    expect(card('pj-cache-a').getAttribute('aria-busy')).toBe('true')
    expect(enterProjectLightweightSpy).not.toHaveBeenCalled()

    await act(async () => { rejectFetch(new Error('network blip')) })
    await waitFor(() => expect(enterProjectLightweightSpy).toHaveBeenCalledTimes(1))
    expect(enterProjectLightweightSpy.mock.calls[0]?.[0]).toBe(ACCOUNT_ID)
    expect(enterProjectLightweightSpy.mock.calls[0]?.[1]).toMatchObject({
      id: 'pj-cache-a',
      name: '缓存旧名',
      purpose: '缓存目的',
    })
    await waitFor(() => expect(card('pj-cache-a').getAttribute('aria-busy')).toBeNull())
    expect(screen.getByTestId('home-project-stale')).toBeTruthy()
  })

  it('复审 R2-③: 等待超时 → 用缓存条目进入（通过可注入超时阈值快速验证，不真等 3s）', async () => {
    __setProjectEnterRefreshWaitMsForTests(25)
    rememberProjectDirectory(ACCOUNT_ID, CURRENT_ORG_ID, [{ ...CACHED_ENTRY, name: '超时缓存名' }])
    // Wire read hangs indefinitely; click should proceed with cached entry after 25ms.
    pmListProjects.mockImplementation(() => new Promise(() => {}))
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))

    fireEvent.click(card('pj-cache-a'))
    expect(card('pj-cache-a').getAttribute('aria-busy')).toBe('true')
    expect(enterProjectLightweightSpy).not.toHaveBeenCalled()

    await waitFor(() => expect(enterProjectLightweightSpy).toHaveBeenCalledTimes(1))
    expect(enterProjectLightweightSpy.mock.calls[0]?.[0]).toBe(ACCOUNT_ID)
    expect(enterProjectLightweightSpy.mock.calls[0]?.[1]).toMatchObject({
      id: 'pj-cache-a',
      name: '超时缓存名',
      purpose: '缓存目的',
    })
    await waitFor(() => expect(card('pj-cache-a').getAttribute('aria-busy')).toBeNull())
  })

  it('复审 R2-④: 等待期间切换 scope（空间或账号）→ 中止进入，且旧 scope 在途刷新不污染新 scope', async () => {
    rememberProjectDirectory(ACCOUNT_ID, CURRENT_ORG_ID, [CACHED_ENTRY])
    const OTHER_ORG_ID = 'space-org-other'
    rememberProjectDirectory(ACCOUNT_ID, OTHER_ORG_ID, [{
      ...CACHED_ENTRY,
      id: 'pj-other-org',
      name: '另一组织项目',
      organizationProductSpaceId: OTHER_ORG_ID,
    }])

    let resolveFirstFetch!: (response: Record<string, unknown>) => void
    let callCount = 0
    pmListProjects.mockImplementation(() => {
      callCount += 1
      if (callCount === 1) {
        return new Promise(resolve => { resolveFirstFetch = resolve })
      }
      return new Promise(() => {})
    })

    const view = render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    fireEvent.click(card('pj-cache-a'))
    expect(card('pj-cache-a').getAttribute('aria-busy')).toBe('true')
    expect(enterProjectLightweightSpy).not.toHaveBeenCalled()

    // Switch to another enterprise space while first refresh is in flight.
    view.rerender(homeTree(
      [enterpriseSpace(CURRENT_ORG_ID, '当前组织'), enterpriseSpace(OTHER_ORG_ID, '另一组织')],
      undefined,
      { activeSpace: enterpriseSpace(OTHER_ORG_ID, '另一组织') },
    ))
    // Resolve the stale first refresh AFTER the scope switch.
    await act(async () => {
      resolveFirstFetch({
        contractVersion: 'poo205-contract-r1',
        organizationEnterpriseId: ORG_ENTERPRISE_ID,
        projects: [projectSummary('pj-cache-a', '迟到的新名')],
      })
      await Promise.resolve()
    })

    expect(enterProjectLightweightSpy).not.toHaveBeenCalled()
    expect(card('pj-other-org').getAttribute('aria-busy')).toBeNull()

    // Also verify account switch aborts an in-flight wait.
    const ACCOUNT_B = 'account-projects-b'
    rememberProjectDirectory(ACCOUNT_B, OTHER_ORG_ID, [{
      ...CACHED_ENTRY,
      id: 'pj-account-b',
      name: '账号 B 项目',
      organizationProductSpaceId: OTHER_ORG_ID,
    }])
    fireEvent.click(card('pj-other-org'))
    expect(card('pj-other-org').getAttribute('aria-busy')).toBe('true')
    view.rerender(homeTree(
      [enterpriseSpace(OTHER_ORG_ID, '另一组织')],
      undefined,
      { accountId: ACCOUNT_B, activeSpace: enterpriseSpace(OTHER_ORG_ID, '另一组织') },
    ))
    await act(async () => { await Promise.resolve() })
    expect(enterProjectLightweightSpy).not.toHaveBeenCalled()
    expect(card('pj-account-b').getAttribute('aria-busy')).toBeNull()
  })

  it('复审 R2-⑤: 等待期间卸载组件 → 中止进入，不调用 enterProjectLightweight', async () => {
    rememberProjectDirectory(ACCOUNT_ID, CURRENT_ORG_ID, [CACHED_ENTRY])
    let resolveFetch!: (response: Record<string, unknown>) => void
    pmListProjects.mockImplementation(() => new Promise(resolve => { resolveFetch = resolve }))
    const view = render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))

    fireEvent.click(card('pj-cache-a'))
    expect(card('pj-cache-a').getAttribute('aria-busy')).toBe('true')
    expect(enterProjectLightweightSpy).not.toHaveBeenCalled()

    view.unmount()
    await act(async () => {
      resolveFetch({
        contractVersion: 'poo205-contract-r1',
        organizationEnterpriseId: ORG_ENTERPRISE_ID,
        projects: [projectSummary('pj-cache-a', '卸载后返回的新名')],
      })
      await Promise.resolve()
    })

    expect(enterProjectLightweightSpy).not.toHaveBeenCalled()
  })

  it('复审 R2-⑥: 等待期间刷新返回 contract_version_unsupported → 中止进入，页面落到版本面', async () => {
    rememberProjectDirectory(ACCOUNT_ID, CURRENT_ORG_ID, [CACHED_ENTRY])
    let rejectFetch!: (reason: unknown) => void
    pmListProjects.mockImplementation(() => new Promise((_resolve, reject) => { rejectFetch = reject }))
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))

    fireEvent.click(card('pj-cache-a'))
    expect(card('pj-cache-a').getAttribute('aria-busy')).toBe('true')
    expect(enterProjectLightweightSpy).not.toHaveBeenCalled()

    await act(async () => {
      rejectFetch({ code: 'contract_version_unsupported' })
      await Promise.resolve()
    })

    await screen.findByTestId('home-project-error')
    expect(screen.getByTestId('home-project-update-guide')).toBeTruthy()
    expect(screen.queryByTestId('home-project-stale')).toBeNull()
    expect(enterProjectLightweightSpy).not.toHaveBeenCalled()
  })

  it('复审 R2-⑦: 同一渲染帧内双击卡片 → 重入保护生效，只进入一次', async () => {
    installProjectDirectory([projectSummary('pj-cache-a', '双击测试项目')])
    let resolveEnter!: (value: null) => void
    enterProjectLightweightSpy.mockImplementationOnce(
      () => new Promise(resolve => { resolveEnter = resolve }),
    )
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await waitFor(() => expect(screen.getAllByTestId('home-project-card')).toHaveLength(1))

    // Dispatch two clicks synchronously inside one act() batch (same render frame).
    const target = card('pj-cache-a')
    act(() => {
      target.click()
      target.click()
    })

    expect(enterProjectLightweightSpy).toHaveBeenCalledTimes(1)
    await act(async () => { resolveEnter(null) })
    await waitFor(() => expect(card('pj-cache-a').getAttribute('aria-busy')).toBeNull())
  })

  it('复审 R2-⑧: 空组织线读成功 [] 后，同 scope 再刷新 generic 失败 → 空态 + stale 条，不出现 error 面', async () => {
    // Cold start with NO cache; first wire read succeeds with [].
    installProjectDirectory([])
    const view = render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await waitFor(() => expect(screen.getByTestId('home-project-empty')).toBeTruthy())
    expect(screen.queryByTestId('home-project-stale')).toBeNull()
    expect(screen.queryByTestId('home-project-error')).toBeNull()

    // Same scope re-fetches (new activeProductSpace reference, same scopeKey) and fails generically.
    pmListProjects.mockImplementation(async () => { throw new Error('transport down') })
    view.rerender(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))

    await waitFor(() => expect(screen.getByTestId('home-project-stale')).toBeTruthy())
    expect(screen.getByTestId('home-project-empty')).toBeTruthy()
    expect(screen.queryByTestId('home-project-error')).toBeNull()
  })

  it('复审 R3-P1: 等待期间同 scope 以新 activeProductSpace 引用重渲染 → 不中止点击，继续等待刷新 2 并用新条目进入', async () => {
    rememberProjectDirectory(ACCOUNT_ID, CURRENT_ORG_ID, [{ ...CACHED_ENTRY, name: '缓存旧名' }])
    let resolveSecondFetch!: (response: Record<string, unknown>) => void
    let callCount = 0
    pmListProjects.mockImplementation(() => {
      callCount += 1
      if (callCount === 1) {
        // First refresh stays pending and gets superseded by same-scope re-render.
        return new Promise(() => {})
      }
      return new Promise(resolve => { resolveSecondFetch = resolve })
    })

    const view = render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    fireEvent.click(card('pj-cache-a'))
    expect(card('pj-cache-a').getAttribute('aria-busy')).toBe('true')
    expect(enterProjectLightweightSpy).not.toHaveBeenCalled()

    // Background refreshProductSpaces produces a new activeProductSpace object
    // with the SAME accountId + productSpaceId (same scopeKey).
    view.rerender(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await act(async () => { await Promise.resolve() })
    // Still waiting for refresh #2, NOT aborted or prematurely entered.
    expect(callCount).toBe(2)
    expect(enterProjectLightweightSpy).not.toHaveBeenCalled()
    expect(card('pj-cache-a').getAttribute('aria-busy')).toBe('true')

    await act(async () => {
      resolveSecondFetch({
        contractVersion: 'poo205-contract-r1',
        organizationEnterpriseId: ORG_ENTERPRISE_ID,
        projects: [projectSummary('pj-cache-a', '刷新2最新名', { purpose: '最新用途2' })],
      })
    })

    await waitFor(() => expect(enterProjectLightweightSpy).toHaveBeenCalledTimes(1))
    expect(enterProjectLightweightSpy.mock.calls[0]?.[0]).toBe(ACCOUNT_ID)
    expect(enterProjectLightweightSpy.mock.calls[0]?.[1]).toMatchObject({
      id: 'pj-cache-a',
      name: '刷新2最新名',
      purpose: '最新用途2',
    })
    await waitFor(() => expect(card('pj-cache-a').getAttribute('aria-busy')).toBeNull())
  })

  it('复审 R3-P2①: stale 态点重试后、请求挂起期间重试按钮禁用，结算后恢复可用', async () => {
    rememberProjectDirectory(ACCOUNT_ID, CURRENT_ORG_ID, [CACHED_ENTRY])
    pmListProjects.mockImplementationOnce(async () => { throw new Error('transport down') })
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await waitFor(() => expect(screen.getByTestId('home-project-stale')).toBeTruthy())

    const retryButton = screen.getByTestId('home-project-stale-retry') as HTMLButtonElement
    expect(retryButton.disabled).toBe(false)

    let rejectRetry!: (reason: Error) => void
    pmListProjects.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectRetry = reject }))
    fireEvent.click(retryButton)
    expect((screen.getByTestId('home-project-stale-retry') as HTMLButtonElement).disabled).toBe(true)

    await act(async () => { rejectRetry(new Error('still down')) })
    await waitFor(() => expect((screen.getByTestId('home-project-stale-retry') as HTMLButtonElement).disabled).toBe(false))
  })

  it('复审 R3-P2②: 在途刷新返回 []（缓存里的项目已删）→ 退回缓存条目调用 enterProjectLightweight', async () => {
    rememberProjectDirectory(ACCOUNT_ID, CURRENT_ORG_ID, [{ ...CACHED_ENTRY, name: '已删缓存项目' }])
    let resolveFetch!: (response: Record<string, unknown>) => void
    pmListProjects.mockImplementation(() => new Promise(resolve => { resolveFetch = resolve }))
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))

    fireEvent.click(card('pj-cache-a'))
    expect(card('pj-cache-a').getAttribute('aria-busy')).toBe('true')
    expect(enterProjectLightweightSpy).not.toHaveBeenCalled()

    await act(async () => {
      resolveFetch({
        contractVersion: 'poo205-contract-r1',
        organizationEnterpriseId: ORG_ENTERPRISE_ID,
        projects: [],
      })
    })

    await waitFor(() => expect(enterProjectLightweightSpy).toHaveBeenCalledTimes(1))
    expect(enterProjectLightweightSpy.mock.calls[0]?.[0]).toBe(ACCOUNT_ID)
    expect(enterProjectLightweightSpy.mock.calls[0]?.[1]).toMatchObject({
      id: 'pj-cache-a',
      name: '已删缓存项目',
      purpose: '缓存目的',
    })
  })

  it('复审 R3-P2③: 等待期间切到个人空间 → 中止进入；切回企业空间后不等待旧的挂起 Promise（POO-269 D12 翻转：个人空间有自己的项目区，不再整段卸载）', async () => {
    rememberProjectDirectory(ACCOUNT_ID, CURRENT_ORG_ID, [CACHED_ENTRY])
    const personalSpace = { id: PERSONAL_ID, kind: 'personal', name: '我的个人空间', accessMode: 'active', payer: { kind: 'account' } }
    let callCount = 0
    pmListProjects.mockImplementation(() => {
      callCount += 1
      if (callCount === 1) {
        // First org refresh hangs forever.
        return new Promise(() => {})
      }
      if (callCount === 2) {
        // The PERSONAL refresh (D12: the committed personal space has its own
        // directory scope now) verifies empty.
        return Promise.resolve({ contractVersion: 'poo205-contract-r2', projects: [] })
      }
      // Third org refresh after switching back completes immediately.
      return Promise.resolve({
        contractVersion: 'poo205-contract-r1',
        organizationEnterpriseId: ORG_ENTERPRISE_ID,
        projects: [projectSummary('pj-cache-a', '切回后的项目')],
      })
    })

    const view = render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    fireEvent.click(card('pj-cache-a'))
    expect(card('pj-cache-a').getAttribute('aria-busy')).toBe('true')
    expect(enterProjectLightweightSpy).not.toHaveBeenCalled()

    // Switch to personal space: the section persists (D12 flip — it is no
    // longer unmounted) with its own scope, and the stale in-flight wait of
    // the org card is ABORTED (no entry rides the old scope).
    view.rerender(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')], undefined, { activeSpace: personalSpace }))
    await screen.findByTestId('home-projects')
    expect(screen.queryByTestId('home-project-card')).toBeNull()
    expect(enterProjectLightweightSpy).not.toHaveBeenCalled()

    // Switch back to enterprise space: refresh #3 settles immediately and click
    // must enter directly without waiting on the stale hanging promise #1.
    view.rerender(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await waitFor(() => expect(card('pj-cache-a').textContent).toContain('切回后的项目'))
    expect(card('pj-cache-a').getAttribute('aria-busy')).toBeNull()

    fireEvent.click(card('pj-cache-a'))
    await waitFor(() => expect(enterProjectLightweightSpy).toHaveBeenCalledTimes(1))
    expect(enterProjectLightweightSpy.mock.calls[0]?.[1]).toMatchObject({
      id: 'pj-cache-a',
      name: '切回后的项目',
    })
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// POO-240 U3 — 首进默认项目：首页空态等判定结束。空态只在判定结束后渲染，
// 判定进行中一律骨架（两种空间通用；个人空间本单元只会显式 settled，永不
// pending）。hook 挂载由 withEntry 打开（生产里 AppShell 挂它）。
// ─────────────────────────────────────────────────────────────────────────────
const ENTRY_ACCOUNT = 'account-u3-entry'

describe('HomePage POO-240 U3 — 项目区空态等首进判定结束', () => {
  function entryContextKey(): string {
    return createProductSpaceContextKey(ENTRY_ACCOUNT, CURRENT_ORG_ID)
  }

  it('首帧不闪「还没有项目」：布局阶段探针 + 已缓存空目录 + 判定未结束 → 加载骨架；判定结束后出现空态', async () => {
    rememberProjectDirectory(ENTRY_ACCOUNT, CURRENT_ORG_ID, [])
    let releaseEnsure!: (result: Record<string, unknown>) => void
    pmEnsureDefaultProject.mockImplementation(
      () => new Promise(resolve => { releaseEnsure = resolve }),
    )
    layoutPhaseProbe = null
    const view = render(homeTree(
      [enterpriseSpace(CURRENT_ORG_ID, '当前组织')],
      undefined,
      { accountId: ENTRY_ACCOUNT },
      true,
    ))
    // M1 布局阶段探针（HomePage 布局 effect 之后、首次绘制之前）：
    // 已提交作用域的第一次提交默认按判定中处理 —— 没有空态，只有骨架。
    expect(layoutPhaseProbe as { empty: boolean; loading: boolean } | null)
      .toEqual({ empty: false, loading: true })
    // 稳定态（hook 已写 pending）：骨架，不是空态。
    expect(screen.getByTestId('home-project-loading')).toBeTruthy()
    expect(screen.queryByTestId('home-project-empty')).toBeNull()
    // 线读也是验证过的空 []（ready + 空）——判定未结束仍然骨架。
    await waitFor(() => expect(pmListProjects.mock.calls.length).toBeGreaterThanOrEqual(1))
    expect(screen.getByTestId('home-project-loading')).toBeTruthy()
    expect(screen.queryByTestId('home-project-empty')).toBeNull()
    expect(jotaiStore.get(defaultProjectEntryStateAtom)[entryContextKey()]?.status).toBe('pending')
    // 判定结束（none/marked）→ 空态出现，骨架退场。
    await act(async () => {
      releaseEnsure({ outcome: 'none', reason: 'marked', targetProjectId: null })
    })
    await waitFor(() => expect(screen.getByTestId('home-project-empty')).toBeTruthy())
    expect(screen.queryByTestId('home-project-loading')).toBeNull()
    view.unmount()
  })

  it('M1：键不存在（本进程未求值，如未挂 hook 的挂载）→ 首次提交后落空态，不卡骨架', async () => {
    rememberProjectDirectory(ENTRY_ACCOUNT, CURRENT_ORG_ID, [])
    // 不挂 hook（withEntry 不开），atom 里没有该键：第一次提交默认判定中，
    // 但布局 effect 读到键不存在 → 修正为非判定中 → 空态（全部在绘制前）。
    const view = render(homeTree(
      [enterpriseSpace(CURRENT_ORG_ID, '当前组织')],
      undefined,
      { accountId: ENTRY_ACCOUNT },
    ))
    expect(screen.getByTestId('home-project-empty')).toBeTruthy()
    expect(screen.queryByTestId('home-project-loading')).toBeNull()
    view.unmount()
  })

  it('企业老成员（列表非空）：判定未结束也照常出卡片，不多任何界面；判定结束后不变', async () => {
    installProjectDirectory([projectSummary('pj-old-member', '老成员的项目')])
    let releaseEnsure!: (result: Record<string, unknown>) => void
    pmEnsureDefaultProject.mockImplementation(
      () => new Promise(resolve => { releaseEnsure = resolve }),
    )
    const view = render(homeTree(
      [enterpriseSpace(CURRENT_ORG_ID, '当前组织')],
      undefined,
      { accountId: ENTRY_ACCOUNT },
      true,
    ))
    await waitFor(() => expect(screen.getAllByTestId('home-project-card')).toHaveLength(1))
    expect(screen.queryByTestId('home-project-loading')).toBeNull()
    expect(screen.queryByTestId('home-project-empty')).toBeNull()
    await act(async () => {
      releaseEnsure({ outcome: 'none', reason: 'observed', targetProjectId: 'pj-old-member' })
    })
    await waitFor(() => expect(screen.getAllByTestId('home-project-card')).toHaveLength(1))
    expect(screen.queryByTestId('home-project-loading')).toBeNull()
    expect(screen.queryByTestId('home-project-empty')).toBeNull()
    view.unmount()
  })

  it('U5 真机回归（create-failed）：首页在判定进行中挂载，判定落定为 aborted 后骨架必须释放', async () => {
    rememberProjectDirectory(ENTRY_ACCOUNT, CURRENT_ORG_ID, [])
    // 首页挂载时判定已在进行中（生产里 AppShell 先挂 hook、首页后挂载；
    // 这里不挂 hook，直接把键写成 pending 来模拟那个时序）。
    jotaiStore.set(defaultProjectEntryStateAtom, {
      [entryContextKey()]: { status: 'pending', startedAt: Date.now() },
    })
    const view = render(homeTree(
      [enterpriseSpace(CURRENT_ORG_ID, '当前组织')],
      undefined,
      { accountId: ENTRY_ACCOUNT },
    ))
    expect(screen.getByTestId('home-project-loading')).toBeTruthy()
    expect(screen.queryByTestId('home-project-empty')).toBeNull()
    // 判定落定为 aborted（创建失败）：没有默认项目可打开，项目区照常——
    // 空态出现、骨架退场。旧实现在这个时序下把「首帧默认判定中」闩死，
    // 骨架永不释放（entryAtom 已是 settled/aborted）。
    act(() => {
      jotaiStore.set(defaultProjectEntryStateAtom, {
        [entryContextKey()]: {
          status: 'settled',
          outcome: 'aborted',
          targetProjectId: null,
          origin: null,
          settledAt: Date.now(),
        },
      })
    })
    await waitFor(() => expect(screen.getByTestId('home-project-empty')).toBeTruthy())
    expect(screen.queryByTestId('home-project-loading')).toBeNull()
    view.unmount()
  })

  it('判定落定之后才挂载的首页（如从项目返回首页）：不出现骨架，直接是空态', () => {
    rememberProjectDirectory(ENTRY_ACCOUNT, CURRENT_ORG_ID, [])
    jotaiStore.set(defaultProjectEntryStateAtom, {
      [entryContextKey()]: {
        status: 'settled',
        outcome: 'none',
        targetProjectId: null,
        origin: 'observed',
        settledAt: Date.now(),
      },
    })
    const view = render(homeTree(
      [enterpriseSpace(CURRENT_ORG_ID, '当前组织')],
      undefined,
      { accountId: ENTRY_ACCOUNT },
    ))
    // 首次提交的盲区只在布局阶段修正（绘制前），稳定态没有骨架。
    expect(screen.getByTestId('home-project-empty')).toBeTruthy()
    expect(screen.queryByTestId('home-project-loading')).toBeNull()
    view.unmount()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// POO-240（U5 真机证据）：返回首页时不闪「还没有项目」。新成员落地默认项目后
// 回到首页，目录是 cache-first——缓存的是落地前的空目录，而判定已结束、
// 「判定中」骨架不再出现，旧实现先画空态、再被线读换成卡片。
// 目录读早于判定落定（或来自缓存）时不能证明「还没有项目」：显示骨架并补读一次；
// 落定之后发起的读即使为空也可信（默认项目已删），所以不会闩死。
// ─────────────────────────────────────────────────────────────────────────────
describe('HomePage POO-240 — 返回首页时不闪「还没有项目」（U5 真机证据）', () => {
  const TARGET = 'pj-default'
  const home = (withEntry = false) => homeTree(
    [enterpriseSpace(CURRENT_ORG_ID, '当前组织')],
    undefined,
    { accountId: ENTRY_ACCOUNT },
    withEntry,
  )
  const wire = (...projects: Array<Record<string, unknown>>) => async () => ({
    contractVersion: 'poo205-contract-r1',
    organizationEnterpriseId: ORG_ENTERPRISE_ID,
    projects,
  })
  function settleCreated(targetProjectId: string | null = TARGET): void {
    jotaiStore.set(defaultProjectEntryStateAtom, {
      [createProductSpaceContextKey(ENTRY_ACCOUNT, CURRENT_ORG_ID)]: {
        status: 'settled',
        outcome: 'created',
        targetProjectId,
        origin: 'created',
        settledAt: Date.now(),
      },
    })
  }
  // 读的先后只看发起顺序：让「落定前的读」先真实发起，再落定。
  const tick = () => new Promise(resolve => { setTimeout(resolve, 5) })

  it('已缓存空目录 + 判定已落定且带默认项目：骨架；读在途仍是骨架；带回卡片后出卡片，全程没有空态', async () => {
    rememberProjectDirectory(ENTRY_ACCOUNT, CURRENT_ORG_ID, [])
    settleCreated()
    let resolveList!: (value: unknown) => void
    pmListProjects.mockImplementation(() => new Promise(resolve => { resolveList = resolve }))
    const view = render(home())
    expect(screen.getByTestId('home-project-loading')).toBeTruthy()
    expect(screen.queryByTestId('home-project-empty')).toBeNull()
    await waitFor(() => expect(pmListProjects).toHaveBeenCalledTimes(1))
    expect(screen.getByTestId('home-project-loading')).toBeTruthy()
    expect(screen.queryByTestId('home-project-empty')).toBeNull()
    await act(async () => { resolveList(await wire(projectSummary(TARGET, '默认项目'))()) })
    await waitFor(() => expect(card(TARGET)).toBeTruthy())
    expect(screen.queryByTestId('home-project-empty')).toBeNull()
    expect(screen.queryByTestId('home-project-loading')).toBeNull()
    view.unmount()
  })

  it('判定带默认项目但落定之后发起的读确认目录为空（默认项目已删）：骨架释放、出现空态，且不补读', async () => {
    rememberProjectDirectory(ENTRY_ACCOUNT, CURRENT_ORG_ID, [])
    settleCreated()
    pmListProjects.mockImplementation(wire())
    const view = render(home())
    expect(screen.getByTestId('home-project-loading')).toBeTruthy()
    expect(screen.queryByTestId('home-project-empty')).toBeNull()
    await waitFor(() => expect(screen.getByTestId('home-project-empty')).toBeTruthy())
    expect(screen.queryByTestId('home-project-loading')).toBeNull()
    expect(pmListProjects).toHaveBeenCalledTimes(1)
    view.unmount()
  })

  it('判定落定时线读已在途且早于落定、读回空目录：自动补读一次带回卡片，全程没有空态', async () => {
    rememberProjectDirectory(ENTRY_ACCOUNT, CURRENT_ORG_ID, [])
    let releaseEnsure!: (result: Record<string, unknown>) => void
    pmEnsureDefaultProject.mockImplementation(
      () => new Promise(resolve => { releaseEnsure = resolve }),
    )
    let resolveList!: (value: unknown) => void
    let resolveReload!: (value: unknown) => void
    pmListProjects.mockImplementationOnce(() => new Promise(resolve => { resolveList = resolve }))
    pmListProjects.mockImplementationOnce(() => new Promise(resolve => { resolveReload = resolve }))
    const view = render(home(true))
    await waitFor(() => expect(pmListProjects).toHaveBeenCalledTimes(1))
    // 真实时序：首页的线读先发起，ensure（读列表 + 建项目）后落定。
    await tick()
    await act(async () => {
      releaseEnsure({
        outcome: 'created',
        project: projectSummary(TARGET, '默认项目'),
        targetProjectId: TARGET,
      })
    })
    // 在途的旧读读回空：它早于落定，不能证明空——骨架不释放，随即补读。
    await act(async () => { resolveList(await wire()()) })
    await waitFor(() => expect(pmListProjects).toHaveBeenCalledTimes(2))
    // 补读在途：仍是骨架，不是空态。
    expect(screen.getByTestId('home-project-loading')).toBeTruthy()
    expect(screen.queryByTestId('home-project-empty')).toBeNull()
    await act(async () => { resolveReload(await wire(projectSummary(TARGET, '默认项目'))()) })
    await waitFor(() => expect(card(TARGET)).toBeTruthy())
    expect(screen.queryByTestId('home-project-empty')).toBeNull()
    expect(screen.queryByTestId('home-project-loading')).toBeNull()
    view.unmount()
  })

  it('落定前目录已读回空、首页保持挂载（没有跳转走）：落定后自动补读，卡片出现', async () => {
    rememberProjectDirectory(ENTRY_ACCOUNT, CURRENT_ORG_ID, [])
    let releaseEnsure!: (result: Record<string, unknown>) => void
    pmEnsureDefaultProject.mockImplementation(
      () => new Promise(resolve => { releaseEnsure = resolve }),
    )
    pmListProjects.mockImplementationOnce(wire())
    pmListProjects.mockImplementation(wire(projectSummary(TARGET, '默认项目')))
    const view = render(home(true))
    await waitFor(() => expect(pmListProjects).toHaveBeenCalledTimes(1))
    await act(async () => { await Promise.resolve() })
    await tick()
    expect(screen.getByTestId('home-project-loading')).toBeTruthy()
    await act(async () => {
      releaseEnsure({
        outcome: 'created',
        project: projectSummary(TARGET, '默认项目'),
        targetProjectId: TARGET,
      })
    })
    await waitFor(() => expect(card(TARGET)).toBeTruthy())
    expect(pmListProjects).toHaveBeenCalledTimes(2)
    expect(screen.queryByTestId('home-project-empty')).toBeNull()
    view.unmount()
  })

  it('判定落定为 aborted（创建失败、不带默认项目）：缓存空目录照常直接是空态', () => {
    rememberProjectDirectory(ENTRY_ACCOUNT, CURRENT_ORG_ID, [])
    jotaiStore.set(defaultProjectEntryStateAtom, {
      [createProductSpaceContextKey(ENTRY_ACCOUNT, CURRENT_ORG_ID)]: {
        status: 'settled',
        outcome: 'aborted',
        targetProjectId: null,
        origin: null,
        settledAt: Date.now(),
      },
    })
    pmListProjects.mockImplementation(wire())
    const view = render(home())
    expect(screen.getByTestId('home-project-empty')).toBeTruthy()
    expect(screen.queryByTestId('home-project-loading')).toBeNull()
    view.unmount()
  })

  it('落定之后发起的读失败：骨架 + 过期条 + 重试，不自动重发；重试读回空后骨架释放', async () => {
    rememberProjectDirectory(ENTRY_ACCOUNT, CURRENT_ORG_ID, [])
    settleCreated()
    pmListProjects.mockImplementationOnce(async () => { throw new Error('transport down') })
    pmListProjects.mockImplementation(wire())
    const view = render(home())
    expect(screen.getByTestId('home-project-loading')).toBeTruthy()
    await waitFor(() => expect(screen.getByTestId('home-project-stale')).toBeTruthy())
    expect(screen.getByTestId('home-project-loading')).toBeTruthy()
    expect(screen.queryByTestId('home-project-empty')).toBeNull()
    await act(async () => { await Promise.resolve() })
    expect(pmListProjects).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByTestId('home-project-stale-retry'))
    await waitFor(() => expect(screen.getByTestId('home-project-empty')).toBeTruthy())
    expect(screen.queryByTestId('home-project-loading')).toBeNull()
    expect(screen.queryByTestId('home-project-stale')).toBeNull()
    expect(pmListProjects).toHaveBeenCalledTimes(2)
    view.unmount()
  })

  it('缓存里已有默认项目卡片 + 判定已落定带目标：直接出卡片，无骨架，只读一次', async () => {
    rememberProjectDirectory(ENTRY_ACCOUNT, CURRENT_ORG_ID, [{
      id: TARGET,
      name: '默认项目',
      role: 'member',
      memberCount: 2,
      organizationEnterpriseId: ORG_ENTERPRISE_ID,
      organizationProductSpaceId: CURRENT_ORG_ID,
    }])
    settleCreated()
    pmListProjects.mockImplementation(wire(projectSummary(TARGET, '默认项目')))
    const view = render(home())
    expect(card(TARGET)).toBeTruthy()
    expect(screen.queryByTestId('home-project-loading')).toBeNull()
    await waitFor(() => expect(pmListProjects).toHaveBeenCalledTimes(1))
    expect(card(TARGET)).toBeTruthy()
    expect(screen.queryByTestId('home-project-loading')).toBeNull()
    expect(screen.queryByTestId('home-project-empty')).toBeNull()
    view.unmount()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// POO-269 UI-2b (D12): 个人首页文案与卡片。区标题「项目」（POO-537 Phase 2
// 定案②：企业/个人一致都用裸「项目」，workbench-r3 htitle=bare 确认图）、
// 标题下无说明行（Q5 定案 A）、卡片无角色徽标与人数、导语（Q4 定案 A）与
// 「我的应用」副标题为个人文案；区块顺序不变（Q1 定案 A）。
// ─────────────────────────────────────────────────────────────────────────────
describe('HomePage 个人首页文案与卡片 (POO-269 UI-2b, D12)', () => {
  const personalSpace = () => ({ id: PERSONAL_ID, kind: 'personal', name: '我的个人空间', accessMode: 'active', payer: { kind: 'account' } })

  /** 「我的应用」分区只在 workspace scope 腿存在时挂（useMyApps 读
   * AppShellContext.activeWorkspaceId）——这条用例给页面补一层 shell。 */
  function personalHomeWithShell(): ReactElement {
    const activeSpace = personalSpace()
    const value = {
      accountId: ACCOUNT_ID,
      activeProductSpaceId: activeSpace.id as string,
      activeProductSpace: activeSpace,
      productSpaces: [] as Array<Record<string, unknown>>,
      allProductSpaces: [] as Array<Record<string, unknown>>,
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
    // homeTree 镜像：U14 identity-bar 经 MemberCatalog 读已提交空间。
    appCatalogHook.productSpace = value
    return createElement(ProductSpaceProvider, {
      value: value as never,
      children: createElement(I18nextProvider, { i18n }, createElement(
        MemberCatalogProvider, null, createElement(
          ShellProvider as unknown as (props: { children?: ReactNode; value?: unknown }) => ReactElement,
          { value: { activeWorkspaceId: 'ws-d12', workspaces: [{ id: 'ws-d12' }] } },
          createElement(HomePage),
        ),
      )),
    }) as ReactElement
  }

  it('个人空间：项目区渲染，标题「项目」（POO-537 定案②：与企业一致）且标题下无说明行；导语与「我的应用」副标题为个人文案', async () => {
    ;(window as any).electronAPI.myAppsList = async (scope: { productSpaceId: string }) => ({
      contractVersion: 'poo205-contract-r1',
      productSpaceId: scope.productSpaceId,
      apps: [],
    })
    // POO-430 U4: the 我的应用 partition is expanded-view content — seed a
    // device-local app so「全部应用」exists, then expand (the personal
    // directory itself is empty, so the seed is the only app on this home).
    setInstalledAppsForTest([{ id: 'gen-ui-app-expand-seed', name: 'Expand Seed' }])
    // POO-430 U5: the strip (and its「全部应用」link) only renders over a
    // HEALTHY directory — loading/failed paint the shared phase face instead.
    // Seed a verified-EMPTY catalog OF THE PERSONAL SPACE so the mount is
    // healthy (the U4-era stub never syncs and reads as an endless loading).
    appCatalogHook = {
      ...appCatalogHook,
      state: {
        ...appCatalogHook.state,
        accessMode: 'online',
        catalog: {
          accountId: ACCOUNT_ID,
          organizationId: PERSONAL_ID,
          appConfigVersion: 'v1',
          authorizationStatus: 'authorized',
          apps: [],
          syncedAt: 1,
        },
      },
    }
    render(personalHomeWithShell())
    await waitFor(() => expect(screen.getByTestId('home-projects')).toBeTruthy())

    // 区标题（POO-537 Phase 2 定案②：个人与企业一致都用裸「项目」；说明行
    // 整个退场 — HOME5-P-12）。
    const section = screen.getByTestId('home-projects')
    expect(section.querySelector('h2')?.textContent).toBe('项目')
    expect(section.textContent).not.toContain('我的项目')
    expect(section.textContent).not.toContain('和同事一起看资料、聊工作。')
    expect(section.textContent).not.toContain('资料和对话都在这里')
    expect(screen.queryByTestId('home-projects-hint')).toBeNull()
    // POO-430 U2: the hero lead is GONE — the greeting h1 replaced it.
    expect(screen.getByTestId('home-quick-access-section').textContent).not.toContain('把资料放进项目，随时开聊。')
    // POO-538 (D6): the 「我做的应用」 section carries title + count only —
    // the old subtitle (with or without the publish clause) is retired; with
    // no unpublished rows the section stays hidden entirely (M-04).
    await waitFor(() => expect(screen.getByTestId('home-apps-open-all')).toBeTruthy())
    fireEvent.click(screen.getByTestId('home-apps-open-all'))
    await waitFor(() => expect(screen.getByTestId('home-all-apps-title')).toBeTruthy())
    // The seeded device-local row keeps the section alive (treated as
    // unpublished per Q10-B) — title + count, NO subtitle copy either way.
    expect(screen.getByTestId('home-my-apps-title').textContent).toBe('我做的应用')
    expect(screen.queryByText('你在对话里做出来的应用。')).toBeNull()
    expect(screen.queryByText('发布后空间成员可见')).toBeNull()
  })

  it('个人空间：项目卡无角色徽标与人数；企业同夹具对照：标题、说明、徽标与人数保持生产形态', async () => {
    const personalDirectory = async () => ({
      contractVersion: 'poo205-contract-r1',
      projects: [
        { id: 'pj-p1', organizationProductSpaceId: PERSONAL_ID, name: '竞品定价调研', myRole: 'owner', memberCount: 1, purpose: '', createdAt: '2026-11-08T00:00:00.000Z', updatedAt: '2026-11-08T00:00:00.000Z' },
      ],
    })
    pmListProjects.mockImplementation(personalDirectory)
    render(homeTree([], undefined, { activeSpace: personalSpace() }))
    await waitFor(() => expect(card('pj-p1').textContent).toContain('竞品定价调研'))

    // 个人卡片：无角色徽标、无人数（memberCount 数据在，但 UI 不显示）；
    // POO-430 U2 起角色徽标整个下卡（U3 菜单才回归），对话数始终显示。
    expect(card('pj-p1').textContent).not.toContain('所有者')
    expect(card('pj-p1').textContent).not.toContain('位成员')
    expect(card('pj-p1').textContent).toContain('0 个对话')
    cleanup()

    // 企业同夹具对照（目录换回企业夹具）：人数保持生产形态，标题为
    // POO-537 的「项目」且无说明行。
    installProjectDirectory([projectSummary('pj-e1', '华东区销售资料库', { myRole: 'manager' })])
    render(homeTree([enterpriseSpace(CURRENT_ORG_ID, '当前组织')]))
    await waitFor(() => expect(card('pj-e1').textContent).toContain('华东区销售资料库'))
    expect(screen.getByTestId('home-projects').querySelector('h2')?.textContent).toBe('项目')
    expect(screen.getByTestId('home-projects').textContent).not.toContain('资料和对话都在这里')
    expect(screen.getByTestId('home-projects').textContent).not.toContain('和同事一起看资料、聊工作。')
    expect(card('pj-e1').textContent).not.toContain('管理员')
    expect(card('pj-e1').textContent).not.toContain('所有者')
    expect(card('pj-e1').textContent).toContain('2 位成员')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// POO-269 U6 / D18 — 后台不支持个人项目时的首页项目区。判别码走
// isPersonalProjectsUnsupportedError（D8 三码），先判不支持再判 version：
// contract_version_unsupported 在个人空间归不支持，在企业空间保持 version 面
// （企业三态由上方 P4 用例钉住）。新面只在个人已提交空间出现。
// ─────────────────────────────────────────────────────────────────────────────
function personalHomeSpace(): Record<string, unknown> {
  return { id: PERSONAL_ID, kind: 'personal', name: '我的个人空间', accessMode: 'active', payer: { kind: 'account' } }
}

function personalEntry(id: string, name: string): ProjectDirectoryEntry {
  return { id, organizationProductSpaceId: PERSONAL_ID, name, role: 'owner' }
}

describe('HomePage POO-269 U6 / D18 — 后台不支持个人项目', () => {
  it('pm:listProjects 以 pm_personal_projects_unsupported 拒绝 → 个人不可用面（标题+说明+重试），无创建入口、无空态；重试再发 pm:listProjects，成功后转为空态与创建入口', async () => {
    pmListProjects.mockImplementation(async () => { throw { code: 'pm_personal_projects_unsupported' } })
    render(homeTree([], undefined, { activeSpace: personalHomeSpace() }))

    const face = await screen.findByTestId('home-project-error')
    expect(face.textContent).toContain('个人项目暂时不可用')
    expect(face.textContent).toContain('当前连接的服务还没有开放个人项目')
    expect(screen.queryByTestId('home-project-empty')).toBeNull()
    expect(screen.queryByTestId('home-project-card')).toBeNull()
    // The sole create entry is closed with the face.
    expect(screen.queryByTestId('home-project-create')).toBeNull()
    // The retry keeps working and re-issues pm:listProjects.
    expect(screen.getByTestId('home-project-error-retry').textContent).toContain('重试')
    fireEvent.click(screen.getByTestId('home-project-error-retry'))
    await waitFor(() => expect(pmListProjects.mock.calls.length).toBeGreaterThanOrEqual(2))

    // A later SUCCESS flips to the honest empty face and reopens the entry.
    pmListProjects.mockImplementation(async () => ({ contractVersion: 'poo205-contract-r2', projects: [] }))
    fireEvent.click(screen.getByTestId('home-project-error-retry'))
    await waitFor(() => expect(screen.getByTestId('home-project-empty')).toBeTruthy())
    expect(screen.queryByTestId('home-project-error')).toBeNull()
    expect(screen.getByTestId('home-project-create')).toBeTruthy()
  })

  it('contract_version_unsupported 在个人空间归不支持：出个人不可用面，不是 version 面（无更新指南）', async () => {
    pmListProjects.mockImplementation(async () => { throw { code: 'contract_version_unsupported' } })
    render(homeTree([], undefined, { activeSpace: personalHomeSpace() }))

    const face = await screen.findByTestId('home-project-error')
    expect(face.textContent).toContain('个人项目暂时不可用')
    expect(screen.queryByTestId('home-project-update-guide')).toBeNull()
    expect(screen.getByTestId('home-project-error-retry')).toBeTruthy()
    expect(screen.queryByTestId('home-project-create')).toBeNull()
  })

  it('pm_unavailable_in_personal 同样归个人不可用面', async () => {
    pmListProjects.mockImplementation(async () => { throw { code: 'pm_unavailable_in_personal' } })
    render(homeTree([], undefined, { activeSpace: personalHomeSpace() }))

    const face = await screen.findByTestId('home-project-error')
    expect(face.textContent).toContain('个人项目暂时不可用')
    expect(screen.queryByTestId('home-project-create')).toBeNull()
    expect(screen.queryByTestId('home-project-empty')).toBeNull()
  })

  it('validation_error 走一般失败面（loadFailed + 重试），不显示「个人项目暂时不可用」，创建入口仍在', async () => {
    pmListProjects.mockImplementation(async () => { throw { code: 'validation_error' } })
    render(homeTree([], undefined, { activeSpace: personalHomeSpace() }))

    const face = await screen.findByTestId('home-project-error')
    expect(face.textContent).toContain('无法加载项目')
    expect(face.textContent).not.toContain('个人项目暂时不可用')
    expect(screen.getByTestId('home-project-error-retry')).toBeTruthy()
    expect(screen.getByTestId('home-project-create')).toBeTruthy()
    expect(screen.queryByTestId('home-project-empty')).toBeNull()
  })

  it('本地缓存里有项目卡 + 探测到不支持 → 仍显示不可用面，不渲染卡片（不支持优先于缓存降级）', async () => {
    rememberProjectDirectory(ACCOUNT_ID, PERSONAL_ID, [
      personalEntry('pj-cached-1', '缓存项目甲'),
      personalEntry('pj-cached-2', '缓存项目乙'),
    ])
    pmListProjects.mockImplementation(async () => { throw { code: 'pm_personal_projects_unsupported' } })
    render(homeTree([], undefined, { activeSpace: personalHomeSpace() }))

    // First paint rides the cache (no degradation to stale under the verdict).
    const face = await screen.findByTestId('home-project-error')
    expect(face.textContent).toContain('个人项目暂时不可用')
    expect(screen.queryByTestId('home-project-card')).toBeNull()
    expect(screen.queryByTestId('home-project-stale')).toBeNull()
    expect(screen.queryByTestId('home-project-create')).toBeNull()
  })

  it('判定未结束 → 判定中（骨架），不是不可用面；判定落定 aborted 后由首页自己的目录判定给出不可用面', async () => {
    pmListProjects.mockImplementation(async () => { throw { code: 'pm_personal_projects_unsupported' } })
    const entryKey = createProductSpaceContextKey(ACCOUNT_ID, PERSONAL_ID)
    // 预置判定中（hook 是唯一写者；这里按 hook 的写法预置，验证首页读点）。
    jotaiStore.set(defaultProjectEntryStateAtom, {
      [entryKey]: { status: 'pending', startedAt: Date.now() },
    })
    render(homeTree([], undefined, { activeSpace: personalHomeSpace() }))

    await waitFor(() => expect(pmListProjects.mock.calls.length).toBeGreaterThanOrEqual(1))
    // 判定未结束：骨架，而非不可用面。
    expect(screen.getByTestId('home-project-loading')).toBeTruthy()
    expect(screen.queryByTestId('home-project-error')).toBeNull()
    // POO-240：判定中创建入口可见。
    expect(screen.getByTestId('home-project-create')).toBeTruthy()

    // 判定落定（aborted）→ 首页自己已记录的目录判定浮出：不可用面。
    await act(async () => {
      jotaiStore.set(defaultProjectEntryStateAtom, {
        [entryKey]: { status: 'settled', outcome: 'aborted', targetProjectId: null, origin: null, settledAt: Date.now() },
      })
    })
    await waitFor(() => expect(screen.getByTestId('home-project-error').textContent).toContain('个人项目暂时不可用'))
    expect(screen.queryByTestId('home-project-loading')).toBeNull()
    expect(screen.queryByTestId('home-project-create')).toBeNull()
  })
})
