import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createContext, createElement, type ReactNode } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { getDefaultStore } from 'jotai'
import { HOME_TAB_ID } from '../../../shared/tab-browser-types'
import { activeTabIdAtom } from '@/atoms/tab-browser'
import { setActiveProject } from '@/components/projects/projects-bus'
import { createProductSpaceContextKey } from '@/lib/product-space-storage'

/**
 * POO-240 U3 — the first-entry default-project hook, in isolation (its own
 * bun process). Covers the Plan's hook cases: enterprise `created` opens the
 * default project on the NavigationContext landing entry; `none` / `aborted`
 * / timeout / late results never open anything and never trigger the
 * migration; scope switches merge keys (new key pending, old key kept);
 * re-entering a scope re-probes; personal spaces (until U4) settle at once
 * without the command; a `created` that resolves after the user left home /
 * entered another project only settles.
 */

if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
setupI18n()

// ── Fixtures the mocked seams read at CALL time ──────────────────────────────
let spaceFixture: Record<string, unknown> | null = null
let tabShellReady = true

mock.module('@/context/ProductSpaceContext', () => ({
  useOptionalProductSpaceContext: () => spaceFixture,
  useProductSpaceContext: () => spaceFixture as never,
}))

mock.module('@/context/TabShellContext', () => ({
  useOptionalTabShell: () => ({ isReady: tabShellReady }),
  useTabShell: () => ({ isReady: tabShellReady }),
}))

// The landing entry is the ONLY NavigationContext surface the hook reads —
// a one-method context value stands in for the real provider (the tail
// sequence itself is NavigationContext's, exercised by its own suites).
const enterKnownProjectEmptyState = jest.fn(async () => true)
mock.module('@/contexts/NavigationContext', () => ({
  NavigationContext: createContext<unknown>(null),
  useNavigation: () => {
    throw new Error('not used here')
  },
}))

const pmEnsureDefaultProject = jest.fn(async (): Promise<Record<string, unknown>> => ({
  outcome: 'none',
  reason: 'marked',
  targetProjectId: null,
  origin: 'observed',
}))
const migratePersonalHistory = jest.fn(async () => ({
  ok: true,
  migrated: 0,
  skipped: 0,
  busy: 0,
  conflicts: 0,
}))

Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: { pmEnsureDefaultProject, migratePersonalHistory },
})

// ── Harness ──────────────────────────────────────────────────────────────────
const jotaiStore = getDefaultStore()
let useDefaultProjectEntryHook!: () => void
function Harness(): ReactNode {
  useDefaultProjectEntryHook()
  return createElement('div', { 'data-testid': 'entry-harness' })
}

const { act, cleanup, render, waitFor } = await import('@testing-library/react')
const { useDefaultProjectEntry, __setDefaultProjectEntryTimeoutMsForTests } =
  await import('../useDefaultProjectEntry') as typeof import('../useDefaultProjectEntry')
const { NavigationContext } =
  await import('@/contexts/NavigationContext') as typeof import('@/contexts/NavigationContext')
const { defaultProjectEntryStateAtom } =
  await import('@/atoms/default-project-entry') as typeof import('@/atoms/default-project-entry')
useDefaultProjectEntryHook = useDefaultProjectEntry

const ACCOUNT = 'account-u3-entry'
const PERSONAL_ID = 'space-personal-u3'
const ORG_A = 'space-org-a-u3'
const ORG_B = 'space-org-b-u3'

function enterpriseSpace(id: string): Record<string, unknown> {
  return {
    id,
    kind: 'enterprise',
    enterpriseId: `ent-${id}`,
    name: '组织空间',
    role: 'member',
    accessMode: 'active',
    payer: { kind: 'enterprise', enterpriseId: `ent-${id}` },
  }
}

function personalSpace(): Record<string, unknown> {
  return {
    id: PERSONAL_ID,
    kind: 'personal',
    name: '个人空间',
    accessMode: 'active',
    payer: { kind: 'account' },
  }
}

function contextValueFor(space: Record<string, unknown>): Record<string, unknown> {
  return {
    accountId: ACCOUNT,
    activeProductSpaceId: space.id,
    activeProductSpace: space,
    productSpaces: [space],
    allProductSpaces: [space],
    personalProductSpaceId: PERSONAL_ID,
    productSpaceContextKey: createProductSpaceContextKey(ACCOUNT, space.id as string),
    contextVersion: 1,
    pendingSwitch: null,
    onSelectProductSpace: () => {},
    onRequestSwitch: async () => {},
    onRefreshProductSpaces: async () => [],
    onConfirmStopAndSwitch: () => {},
    onRetryFailedStops: () => {},
    onRetryTargetLoad: () => {},
    onCancelSwitch: () => {},
    onDismissTargetAccessLost: () => {},
    onStopSwitchExecution: () => {},
  }
}

function createdResult(project: Record<string, unknown>) {
  return { outcome: 'created', project, targetProjectId: project.id }
}

function projectSummary(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    organizationEnterpriseId: `ent-${ORG_A}`,
    organizationProductSpaceId: ORG_A,
    name: '默认项目',
    myRole: 'member',
    memberCount: 1,
    createdByAccountId: ACCOUNT,
    createdAt: '2026-12-04T00:00:00.000Z',
    updatedAt: '2026-12-04T00:00:00.000Z',
    ...overrides,
  }
}

function harnessTree(): ReactNode {
  return createElement(I18nextProvider, { i18n }, createElement(
    NavigationContext.Provider,
    { value: { enterKnownProjectEmptyState } as never },
    createElement(Harness),
  ))
}

/** Renders the harness; the mocked ProductSpace seam reads `spaceFixture`,
 * so scope switches rerender THE SAME tree after reassigning the fixture. */
function renderHarness(space: Record<string, unknown>) {
  spaceFixture = contextValueFor(space)
  return render(harnessTree())
}

function rerenderHarness(view: { rerender: (tree: ReactNode) => void }) {
  view.rerender(harnessTree())
}

function entryState(contextKey: string): {
  status: string
  outcome?: string
  targetProjectId?: string | null
  origin?: string | null
} {
  const state = jotaiStore.get(defaultProjectEntryStateAtom)[contextKey]
  if (!state) throw new Error(`no entry state for key: ${contextKey}`)
  return state as { status: string; outcome?: string; targetProjectId?: string | null; origin?: string | null }
}

async function flush(body: () => void | Promise<void>): Promise<void> {
  await act(async () => { await body() })
}

/** First argument of the first call of a jest mock (the bun jest generics
 * type zero-arg mocks as `[]`, so index access needs this loose helper). */
function firstCallArg(fn: { mock: { calls: unknown[][] } }): unknown {
  return fn.mock.calls[0]?.[0]
}

beforeEach(async () => {
  localStorage.clear()
  await i18n.changeLanguage('zh-Hans')
  spaceFixture = null
  tabShellReady = true
  jotaiStore.set(defaultProjectEntryStateAtom, {})
  jotaiStore.set(activeTabIdAtom, HOME_TAB_ID)
  setActiveProject(null)
  pmEnsureDefaultProject.mockReset()
  pmEnsureDefaultProject.mockImplementation(async () => ({
    outcome: 'none',
    reason: 'marked',
    targetProjectId: null,
  }))
  migratePersonalHistory.mockClear()
  enterKnownProjectEmptyState.mockClear()
  __setDefaultProjectEntryTimeoutMsForTests(null)
})

afterEach(() => {
  cleanup()
  setActiveProject(null)
  jotaiStore.set(activeTabIdAtom, HOME_TAB_ID)
  jotaiStore.set(defaultProjectEntryStateAtom, {})
})

describe('useDefaultProjectEntry — 企业首进（POO-240 U3）', () => {
  it('Plan·hook-1: 企业 created 且 isReady → 经 NavigationContext 入口打开默认项目并落空态；atom 记 created', async () => {
    pmEnsureDefaultProject.mockImplementationOnce(async () =>
      createdResult(projectSummary('pj-default')))
    renderHarness(enterpriseSpace(ORG_A))
    const contextKey = createProductSpaceContextKey(ACCOUNT, ORG_A)

    await waitFor(() => expect(entryState(contextKey).status).toBe('settled'))
    expect(entryState(contextKey)).toMatchObject({
      status: 'settled',
      outcome: 'created',
      targetProjectId: 'pj-default',
      origin: 'created',
    })
    expect(enterKnownProjectEmptyState).toHaveBeenCalledTimes(1)
    expect(firstCallArg(enterKnownProjectEmptyState)).toMatchObject({
      id: 'pj-default',
      name: '默认项目',
      organizationEnterpriseId: `ent-${ORG_A}`,
      organizationProductSpaceId: ORG_A,
      myRole: 'member',
    })
    // 迁移只在 U4 接线 — 本单元绝不触发。
    expect(migratePersonalHistory).not.toHaveBeenCalled()
    // 命令收到的是 R2 企业作用域 + 界面语言的项目名（函数内取值）。
    expect(firstCallArg(pmEnsureDefaultProject)).toMatchObject({
      scope: { accountId: ACCOUNT, productSpaceId: ORG_A, organizationEnterpriseId: `ent-${ORG_A}` },
      name: '默认项目',
    })
  })

  it('Plan·hook-2a: none（observed/marked）→ 不打开、不迁移、entry 已结束；origin 取契约（U4a R4）：observed 记 observed，marked 记标记自己的来源', async () => {
    pmEnsureDefaultProject.mockImplementationOnce(async () => ({
      outcome: 'none',
      reason: 'observed',
      targetProjectId: 'pj-existing',
      origin: 'observed',
    }))
    renderHarness(enterpriseSpace(ORG_A))
    const contextKey = createProductSpaceContextKey(ACCOUNT, ORG_A)
    await waitFor(() => expect(entryState(contextKey).status).toBe('settled'))
    expect(entryState(contextKey)).toMatchObject({
      outcome: 'none',
      targetProjectId: 'pj-existing',
      origin: 'observed',
    })
    expect(enterKnownProjectEmptyState).not.toHaveBeenCalled()
    expect(migratePersonalHistory).not.toHaveBeenCalled()
    cleanup()
    jotaiStore.set(defaultProjectEntryStateAtom, {})

    // marked：主进程已有标记。契约（U4a R4）带标记自己的 origin——标记
    // 可能是 create 落定的，所以这里记 `created` 而不是 observed（P11 的
    // 「进入时已有项目」说明只认 observed）。
    pmEnsureDefaultProject.mockImplementationOnce(async () => ({
      outcome: 'none',
      reason: 'marked',
      targetProjectId: 'pj-existing',
      origin: 'created',
    }))
    renderHarness(enterpriseSpace(ORG_A))
    await waitFor(() => expect(entryState(contextKey).status).toBe('settled'))
    expect(entryState(contextKey)).toMatchObject({ outcome: 'none', targetProjectId: 'pj-existing', origin: 'created' })
    expect(enterKnownProjectEmptyState).not.toHaveBeenCalled()
  })

  it('Plan·hook-2b: aborted → 不弹窗、不打开、entry 已结束（诊断由主进程写）', async () => {
    pmEnsureDefaultProject.mockImplementationOnce(async () => ({
      outcome: 'aborted',
      reason: 'list-failed',
    }))
    renderHarness(enterpriseSpace(ORG_A))
    const contextKey = createProductSpaceContextKey(ACCOUNT, ORG_A)
    await waitFor(() => expect(entryState(contextKey).status).toBe('settled'))
    expect(entryState(contextKey)).toMatchObject({
      outcome: 'aborted',
      targetProjectId: null,
      origin: null,
    })
    expect(enterKnownProjectEmptyState).not.toHaveBeenCalled()
    expect(migratePersonalHistory).not.toHaveBeenCalled()
  })

  it('Plan·hook-2c + Plan·hook-3: 超时兜底（档位可注入）→ settled/timeout 不打开；迟到的结果被整体丢弃', async () => {
    __setDefaultProjectEntryTimeoutMsForTests(30)
    let releaseEnsure!: (result: Record<string, unknown>) => void
    pmEnsureDefaultProject.mockImplementationOnce(
      () => new Promise(resolve => { releaseEnsure = resolve }),
    )
    renderHarness(enterpriseSpace(ORG_A))
    const contextKey = createProductSpaceContextKey(ACCOUNT, ORG_A)
    await waitFor(() => expect(entryState(contextKey).status).toBe('settled'))
    expect(entryState(contextKey)).toMatchObject({ outcome: 'timeout', targetProjectId: null })
    expect(enterKnownProjectEmptyState).not.toHaveBeenCalled()

    // 迟到的 created 到达：不写、不打开（entry 状态保持 timeout）。
    await flush(() => { releaseEnsure(createdResult(projectSummary('pj-late'))) })
    expect(entryState(contextKey)).toMatchObject({ status: 'settled', outcome: 'timeout' })
    expect(enterKnownProjectEmptyState).not.toHaveBeenCalled()
  })

  it('Plan·hook-4: 换作用域 → 新键 pending、旧键保留；旧键的迟到结果不污染', async () => {
    let releaseA!: (result: Record<string, unknown>) => void
    pmEnsureDefaultProject.mockImplementationOnce(
      () => new Promise(resolve => { releaseA = resolve }),
    )
    const view = renderHarness(enterpriseSpace(ORG_A))
    const keyA = createProductSpaceContextKey(ACCOUNT, ORG_A)
    await waitFor(() => expect(entryState(keyA).status).toBe('pending'))

    // 切到另一个企业空间：B 也 pending，A 保留原样。
    let releaseB!: (result: Record<string, unknown>) => void
    pmEnsureDefaultProject.mockImplementationOnce(
      () => new Promise(resolve => { releaseB = resolve }),
    )
    spaceFixture = contextValueFor(enterpriseSpace(ORG_B))
    rerenderHarness(view)
    const keyB = createProductSpaceContextKey(ACCOUNT, ORG_B)
    await waitFor(() => expect(entryState(keyB).status).toBe('pending'))
    expect(entryState(keyA).status).toBe('pending')

    // A 的迟到 created 被丢弃：A 保持 pending，B 不受影响，不打开。
    await flush(() => { releaseA(createdResult(projectSummary('pj-stale-a'))) })
    expect(entryState(keyA).status).toBe('pending')
    expect(entryState(keyB).status).toBe('pending')
    expect(enterKnownProjectEmptyState).not.toHaveBeenCalled()

    // B 正常结算（none）：只有 B 落定。
    await flush(() => { releaseB({ outcome: 'none', reason: 'marked', targetProjectId: null, origin: 'observed' }) })
    await waitFor(() => expect(entryState(keyB).status).toBe('settled'))
    expect(entryState(keyA).status).toBe('pending')
  })

  it('Plan·hook-6: 同一作用域再次进入（卸载重挂）→ 再次调用 ensure', async () => {
    renderHarness(enterpriseSpace(ORG_A))
    const contextKey = createProductSpaceContextKey(ACCOUNT, ORG_A)
    await waitFor(() => expect(entryState(contextKey).status).toBe('settled'))
    expect(pmEnsureDefaultProject).toHaveBeenCalledTimes(1)
    cleanup()

    renderHarness(enterpriseSpace(ORG_A))
    await waitFor(() => expect(pmEnsureDefaultProject).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(entryState(contextKey).status).toBe('settled'))
  })

  it('TabShell 未水合（isReady=false）→ 先写 pending，不调用命令；isReady 翻转后才发起', async () => {
    tabShellReady = false
    const view = renderHarness(enterpriseSpace(ORG_A))
    const contextKey = createProductSpaceContextKey(ACCOUNT, ORG_A)
    await waitFor(() => expect(entryState(contextKey).status).toBe('pending'))
    expect(pmEnsureDefaultProject).not.toHaveBeenCalled()

    // isReady 是 effect 键的一部分：翻转后同一键重新发起命令。
    tabShellReady = true
    rerenderHarness(view)
    await waitFor(() => expect(pmEnsureDefaultProject).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(entryState(contextKey).status).toBe('settled'))
  })
})

describe('useDefaultProjectEntry — 个人空间本单元不启用（U4 前置行为）', () => {
  it('Plan·hook-5: 个人已提交空间不调用命令，键被显式写成 settled/aborted（不留 pending）', async () => {
    renderHarness(personalSpace())
    const contextKey = createProductSpaceContextKey(ACCOUNT, PERSONAL_ID)
    await waitFor(() => expect(entryState(contextKey).status).toBe('settled'))
    expect(entryState(contextKey)).toMatchObject({
      outcome: 'aborted',
      targetProjectId: null,
      origin: null,
    })
    expect(pmEnsureDefaultProject).not.toHaveBeenCalled()
    expect(enterKnownProjectEmptyState).not.toHaveBeenCalled()
    expect(migratePersonalHistory).not.toHaveBeenCalled()
  })

  it('无已提交空间（null）→ 不动作、不写键', async () => {
    spaceFixture = null
    render(harnessTree())
    await flush(async () => { await Promise.resolve() })
    expect(pmEnsureDefaultProject).not.toHaveBeenCalled()
    expect(jotaiStore.get(defaultProjectEntryStateAtom)).toEqual({})
  })
})

describe('useDefaultProjectEntry — 解析返回时用户已离开（POO-240 P6 守卫）', () => {
  it('Plan·补-1a: created 返回时已进入别的项目（活动项目非空）→ 只落定，不打开', async () => {
    let releaseEnsure!: (result: Record<string, unknown>) => void
    pmEnsureDefaultProject.mockImplementationOnce(
      () => new Promise(resolve => { releaseEnsure = resolve }),
    )
    renderHarness(enterpriseSpace(ORG_A))
    const contextKey = createProductSpaceContextKey(ACCOUNT, ORG_A)
    await waitFor(() => expect(entryState(contextKey).status).toBe('pending'))

    // 用户在往返期间进入了另一个项目（活动项目总线已发布）。
    setActiveProject({
      accountId: ACCOUNT,
      organizationProductSpaceId: ORG_A,
      organizationEnterpriseId: `ent-${ORG_A}`,
      projectId: 'pj-manual',
      name: '手动进入的项目',
      myRole: 'member',
    })
    await flush(() => { releaseEnsure(createdResult(projectSummary('pj-default'))) })
    expect(entryState(contextKey)).toMatchObject({ status: 'settled', outcome: 'created' })
    expect(enterKnownProjectEmptyState).not.toHaveBeenCalled()
  })

  it('Plan·补-1b: created 返回时已离开首页（活动页签非 home）→ 只落定，不打开', async () => {
    let releaseEnsure!: (result: Record<string, unknown>) => void
    pmEnsureDefaultProject.mockImplementationOnce(
      () => new Promise(resolve => { releaseEnsure = resolve }),
    )
    renderHarness(enterpriseSpace(ORG_A))
    const contextKey = createProductSpaceContextKey(ACCOUNT, ORG_A)
    await waitFor(() => expect(entryState(contextKey).status).toBe('pending'))

    jotaiStore.set(activeTabIdAtom, 'webapp-some-app')
    await flush(() => { releaseEnsure(createdResult(projectSummary('pj-default'))) })
    expect(entryState(contextKey)).toMatchObject({ status: 'settled', outcome: 'created' })
    expect(enterKnownProjectEmptyState).not.toHaveBeenCalled()
  })
})
