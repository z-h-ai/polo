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
} from '@/lib/project-directory'
import {
  markHomeOnboardingActed,
  markHomeOnboardingClosed,
  readHomeOnboardingState,
} from '@/lib/home-onboarding'
import { sessionMetaMapAtom } from '@/atoms/sessions'
import { setActiveProject } from '@/components/projects/projects-bus'
import { ProductSpaceProvider } from '@/context/ProductSpaceContext'

/**
 * POO-430 U5 (HOME2-07) — the home three-step onboarding guide card, in
 * isolation from the other HomePage suites:
 *
 * - DISPLAY: the card renders between the continue card and the 项目 section
 *   while the device has seen FEWER than 3 committed project entries AND the
 *   U1 one-shot state carries neither closedAt nor actedAt (enterprise and
 *   personal homes render the SAME card). Any of the three satisfied → the
 *   card is gone (renders read the device state synchronously, never
 *   blocking, never writing).
 * - STEP CLICKS: every click records actedAt FIRST (the card disappears in
 *   the same click), then performs the step — step1 opens the SAME hosted
 *   create-project dialog the「创建项目」button drives; step2/3 enter the
 *   sorted directory's FIRST project through the continue card's entry; an
 *   empty directory degrades step2/3 to the create dialog.
 * - CLOSE: the one-shot dismissal writes closedAt and the card never comes
 *   back (including on a fresh mount).
 * - ISOLATION: visit-count and onboarding state reset per test (the U1
 *   `__resetProjectVisitsForTests` + localStorage.clear conventions).
 */

// Bun does not execute Vite import.meta.glob in the theme loader.
mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => undefined }))

// Register only when no window exists yet (shared bun test process): another
// test file may have registered Happy DOM first — see
// HomePage.apps-strip.interaction.isolated.ts for the same pattern.
if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
HTMLElement.prototype.scrollIntoView ??= () => {}
setupI18n()

const toastErrorSpy = jest.fn()
const openApp = jest.fn()
// The production entry path must be observable — override ONLY
// enterProjectLightweight, keeping every other export of the real module
// (same idiom as the continue-card suite).
const enterProjectLightweightSpy = jest.fn(
  async (..._args: unknown[]) => null,
)
const onOpenCreateProjectSpy = jest.fn()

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
const ACCOUNT_ID = 'account-guide'
const PERSONAL_ID = 'space-personal-guide'
const CURRENT_ORG_ID = 'space-org-guide'
const ORG_ENTERPRISE_ID = 'ent-org-guide'

/** Writes the U1 visit-count record DIRECTLY (the lib's storage contract:
 * `poo196.projects:visit-count:<accountId>`, a JSON number). Direct writes
 * keep the visit-ORDER records empty — count and order stay isolated. */
function setVisitCount(count: number): void {
  window.localStorage.setItem(`poo196.projects:visit-count:${ACCOUNT_ID}`, JSON.stringify(count))
}

/** Installs the pm:listProjects fixture. */
function installProjectDirectory(projects: Array<Record<string, unknown>>) {
  pmListProjects.mockImplementation(async () => ({
    contractVersion: 'poo205-contract-r1',
    organizationEnterpriseId: ORG_ENTERPRISE_ID,
    projects,
  }))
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

function enterpriseSpace() {
  return {
    id: CURRENT_ORG_ID,
    kind: 'enterprise',
    enterpriseId: `ent-${CURRENT_ORG_ID}`,
    name: '当前组织',
    role: 'member',
    accessMode: 'active',
    payer: { kind: 'enterprise', enterpriseId: `ent-${CURRENT_ORG_ID}` },
  }
}

function homeTree(activeSpace: Record<string, unknown> = enterpriseSpace(), options: { withoutCreateEntry?: boolean } = {}): ReactElement {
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
    // POO-430 Fix-B: the conservative-acted test mounts WITHOUT the hosted
    // create entry (an isolated host that provides no dialog callback — the
    // key is omitted, exactly the surface HomePage guards on).
    ...(options.withoutCreateEntry ? {} : { onOpenCreateProject: onOpenCreateProjectSpy }),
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

/** Mounts and waits for the projects section to settle (the guide card
 * itself renders synchronously on the first commit). */
async function mountHome(activeSpace?: Record<string, unknown>, options?: { withoutCreateEntry?: boolean }) {
  render(homeTree(activeSpace, options))
  // A stable marker for the settled first commit: the hero section exists
  // from the first render; the projects section header rides the space
  // context and never disappears afterwards.
  await waitFor(() => expect(screen.getByTestId('home-projects')).toBeTruthy())
}

beforeEach(async () => {
  localStorage.clear()
  toastErrorSpy.mockClear()
  openApp.mockClear()
  enterProjectLightweightSpy.mockReset()
  enterProjectLightweightSpy.mockImplementation(async () => null)
  onOpenCreateProjectSpy.mockClear()
  realEnterProject.__resetProjectLandingTargetsForTests()
  __resetProjectVisitsForTests()
  __resetProjectDirectoryCacheForTests()
  setActiveProject(null)
  jotaiStore.set(sessionMetaMapAtom, new Map())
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
  jotaiStore.set(sessionMetaMapAtom, new Map())
  cleanup()
})

describe('POO-430 U5 — 三步上手卡：显示条件', () => {
  it('visitCount=0：卡片渲染在继续卡之后（结构契约：标题/提示/关闭钮/三步 testid）', async () => {
    await mountHome()
    const card = screen.getByTestId('home-guide-card')
    expect(card.textContent).toContain('第一次用？三步就上手')
    expect(card.textContent).toContain('点任意一步直接开始')
    expect(card.textContent).toContain('新建一个项目')
    expect(card.textContent).toContain('把资料拖进来')
    expect(card.textContent).toContain('直接问它')
    expect(screen.getByTestId('home-guide-close').getAttribute('aria-label')).toBe('关闭引导')
    expect(screen.getByTestId('home-guide-step-1')).toBeTruthy()
    expect(screen.getByTestId('home-guide-step-2')).toBeTruthy()
    expect(screen.getByTestId('home-guide-step-3')).toBeTruthy()
    // Position: after the continue card region, BEFORE the 项目 section.
    const all = Array.from(document.querySelectorAll('[data-testid]'))
      .map(node => node.getAttribute('data-testid'))
    expect(all.indexOf('home-guide-card')).toBeGreaterThan(all.indexOf('home-quick-access-section'))
    expect(all.indexOf('home-guide-card')).toBeLessThan(all.indexOf('home-projects'))
  })

  it('visitCount=2 显示、=3 不显示（<3 是唯一阈值）；渲染不写 onboarding 状态', async () => {
    setVisitCount(2)
    await mountHome()
    expect(screen.getByTestId('home-guide-card')).toBeTruthy()
    // The render-time read must never WRITE: the one-shot state stays empty.
    expect(readHomeOnboardingState()).toEqual({})
    cleanup()

    setVisitCount(3)
    render(homeTree())
    await waitFor(() => expect(screen.getByTestId('home-projects')).toBeTruthy())
    expect(screen.queryByTestId('home-guide-card')).toBeNull()
    expect(readHomeOnboardingState()).toEqual({})
  })

  it('closedAt 存在不显示（关闭过一次不再打扰）', async () => {
    markHomeOnboardingClosed()
    await mountHome()
    expect(screen.queryByTestId('home-guide-card')).toBeNull()
  })

  it('actedAt 存在不显示（点过任一步不再打扰）', async () => {
    markHomeOnboardingActed()
    await mountHome()
    expect(screen.queryByTestId('home-guide-card')).toBeNull()
  })
})

describe('POO-430 U5 — 三步上手卡：步骤点击', () => {
  it('step1 点击：先落 actedAt（卡片即逝）再打开创建项目对话框（与「创建项目」同一入口）', async () => {
    await mountHome()
    fireEvent.click(screen.getByTestId('home-guide-step-1'))
    await waitFor(() => expect(onOpenCreateProjectSpy).toHaveBeenCalledTimes(1))
    const acted = readHomeOnboardingState().actedAt
    expect(typeof acted).toBe('number')
    expect(screen.queryByTestId('home-guide-card')).toBeNull()
    // Entering is NOT part of step1.
    expect(enterProjectLightweightSpy).not.toHaveBeenCalled()
  })

  it('POO-430 Fix-B（审查修复）：无创建入口时 step1 点击不落 actedAt、卡片保留（保守记 acted）', async () => {
    // The host provides no onOpenCreateProject: the step's only follow-up is
    // unavailable, so the click is a NO-OP — no one-shot write (the member
    // can be re-prompted later), the card stays.
    await mountHome(enterpriseSpace(), { withoutCreateEntry: true })
    expect(screen.getByTestId('home-guide-card')).toBeTruthy()
    fireEvent.click(screen.getByTestId('home-guide-step-1'))
    // Let any (wrong) write + re-render settle.
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)) })
    expect(readHomeOnboardingState()).toEqual({})
    expect(screen.getByTestId('home-guide-card')).toBeTruthy()
    expect(enterProjectLightweightSpy).not.toHaveBeenCalled()
  })

  it('step2 点击：进入排序目录首位的项目 + actedAt 落盘', async () => {
    // Insertion order Beta→Alpha: the SORTED directory must lead with Alpha
    // (locale name order), proving the step reads the sorted first entry.
    installProjectDirectory([projectSummary('pj-beta', 'Beta 项目'), projectSummary('pj-alpha', 'Alpha 项目')])
    await mountHome()
    await waitFor(() => expect(screen.getByTestId('home-continue-card').getAttribute('data-product-space-id')).toBe('pj-alpha'))
    fireEvent.click(screen.getByTestId('home-guide-step-2'))
    await waitFor(() => expect(enterProjectLightweightSpy).toHaveBeenCalledTimes(1))
    expect(enterProjectLightweightSpy.mock.calls[0]?.[0]).toBe(ACCOUNT_ID)
    expect(enterProjectLightweightSpy.mock.calls[0]?.[1]).toMatchObject({ id: 'pj-alpha' })
    expect(typeof readHomeOnboardingState().actedAt).toBe('number')
    expect(screen.queryByTestId('home-guide-card')).toBeNull()
    expect(onOpenCreateProjectSpy).not.toHaveBeenCalled()
  })

  it('step3 点击：同样进入目录首位项目 + actedAt 落盘', async () => {
    installProjectDirectory([projectSummary('pj-beta', 'Beta 项目'), projectSummary('pj-alpha', 'Alpha 项目')])
    await mountHome()
    await waitFor(() => expect(screen.getByTestId('home-continue-card').getAttribute('data-product-space-id')).toBe('pj-alpha'))
    fireEvent.click(screen.getByTestId('home-guide-step-3'))
    await waitFor(() => expect(enterProjectLightweightSpy).toHaveBeenCalledTimes(1))
    expect(enterProjectLightweightSpy.mock.calls[0]?.[1]).toMatchObject({ id: 'pj-alpha' })
    expect(typeof readHomeOnboardingState().actedAt).toBe('number')
    expect(screen.queryByTestId('home-guide-card')).toBeNull()
  })

  it('目录为空：step2 点击退化为创建对话框（不进入）', async () => {
    installProjectDirectory([])
    await mountHome()
    fireEvent.click(screen.getByTestId('home-guide-step-2'))
    await waitFor(() => expect(onOpenCreateProjectSpy).toHaveBeenCalledTimes(1))
    expect(enterProjectLightweightSpy).not.toHaveBeenCalled()
    expect(typeof readHomeOnboardingState().actedAt).toBe('number')
    expect(screen.queryByTestId('home-guide-card')).toBeNull()
  })

  it('目录为空：step3 点击同样退化为创建对话框（不进入）', async () => {
    installProjectDirectory([])
    await mountHome()
    fireEvent.click(screen.getByTestId('home-guide-step-3'))
    await waitFor(() => expect(onOpenCreateProjectSpy).toHaveBeenCalledTimes(1))
    expect(enterProjectLightweightSpy).not.toHaveBeenCalled()
    expect(typeof readHomeOnboardingState().actedAt).toBe('number')
  })
})

describe('POO-430 U5 — 三步上手卡：关闭钮', () => {
  it('关闭钮：closedAt 落盘、卡片即逝；重挂不再出现', async () => {
    await mountHome()
    fireEvent.click(screen.getByTestId('home-guide-close'))
    await waitFor(() => expect(screen.queryByTestId('home-guide-card')).toBeNull())
    const closed = readHomeOnboardingState().closedAt
    expect(typeof closed).toBe('number')
    // No follow-up action rides the close.
    expect(onOpenCreateProjectSpy).not.toHaveBeenCalled()
    expect(enterProjectLightweightSpy).not.toHaveBeenCalled()

    // A fresh mount stays closed (one-shot, device-local).
    cleanup()
    render(homeTree())
    await waitFor(() => expect(screen.getByTestId('home-projects')).toBeTruthy())
    expect(screen.queryByTestId('home-guide-card')).toBeNull()
  })
})
