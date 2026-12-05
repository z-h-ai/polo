import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createContext, createElement, type ReactNode } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { getDefaultStore } from 'jotai'
import { HOME_TAB_ID, projectTabId } from '../../../shared/tab-browser-types'
import { activeTabIdAtom, openTabsAtom } from '@/atoms/tab-browser'
import { sessionMetaMapAtom } from '@/atoms/sessions'
import { getActiveProjectRaw, setActiveProject } from '@/components/projects/projects-bus'
import { createProductSpaceContextKey } from '@/lib/product-space-storage'

/**
 * POO-240 U3/U4b — the first-entry default-project hook, in isolation (its
 * own bun process). Covers the Plan's hook cases: enterprise `created` opens
 * the default project on the NavigationContext landing entry; `none` /
 * `aborted` / timeout / late results never open anything; scope switches
 * merge keys (new key pending, old key kept); re-entering a scope re-probes;
 * a `created` that resolves after the user left home / entered another
 * project only settles.
 *
 * POO-240 U4b: the PERSONAL committed space runs the SAME discipline — every
 * entry calls the command once (the strict personal scope carries no
 * organizationEnterpriseId key), a personal summary `created` opens through
 * the D11/D13 personal entry (enterProjectLightweight + the empty-state
 * navigate), and every personal settle with a non-null targetProjectId
 * chains ONE `migratePersonalHistory` call. `ok && migrated > 0` reloads the
 * session list ONLY while the user is still inside the default project's
 * tab; `ok: false` (including `fence-not-personal-space`), `migrated === 0`,
 * a thrown bridge call and a superseded scope trigger nothing.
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

// The NavigationContext surfaces the hook reads — the enterprise landing
// entry plus the plain `navigate` the personal landing lands through (the
// tail sequences themselves live in enter-project.ts / the provider and are
// exercised by their own suites).
const enterKnownProjectEmptyState = jest.fn(async () => true)
const navigateToRoute = jest.fn((_route: unknown, _options?: unknown) => {})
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
const migratePersonalHistory = jest.fn(async (): Promise<Record<string, unknown>> => ({
  ok: true,
  migrated: 0,
  skipped: 0,
  busy: 0,
  conflicts: 0,
}))
const getSessions = jest.fn(async (): Promise<Record<string, unknown>[]> => [])

Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: { pmEnsureDefaultProject, migratePersonalHistory, getSessions },
})

// ── Harness ──────────────────────────────────────────────────────────────────
const jotaiStore = getDefaultStore()
let useDefaultProjectEntryHook!: () => void
function Harness(): ReactNode {
  useDefaultProjectEntryHook()
  return createElement('div', { 'data-testid': 'entry-harness' })
}

const { act, cleanup, render, waitFor } = await import('@testing-library/react')
const { useDefaultProjectEntry, __setDefaultProjectEntryTimeoutMsForTests, shouldReloadSessionsAfterMigration } =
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
    { value: { enterKnownProjectEmptyState, navigate: navigateToRoute } as never },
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

/** A personal summary as the r2 contract returns it — NO enterprise
 * identity, owner role, stamped with the committed personal space. */
function personalProjectSummary(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    organizationProductSpaceId: PERSONAL_ID,
    name: '默认项目',
    myRole: 'owner',
    memberCount: 1,
    createdByAccountId: ACCOUNT,
    createdAt: '2026-12-05T00:00:00.000Z',
    updatedAt: '2026-12-05T00:00:00.000Z',
    ...overrides,
  }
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
    origin: 'observed',
  }))
  migratePersonalHistory.mockClear()
  getSessions.mockReset()
  getSessions.mockImplementation(async () => [])
  navigateToRoute.mockClear()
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
    // 迁移只在个人分支接线（U4b）——企业 created 即便有了目标项目也不迁移。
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
    // U4b：`marked` 带标记自己的来源（上面 origin: 'created'）；迁移只在
    // 个人分支接线——企业 none 即便 targetProjectId 非空也不迁移。
    expect(migratePersonalHistory).not.toHaveBeenCalled()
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

describe('useDefaultProjectEntry — 个人空间（POO-240 U4b 启用）', () => {
  it('Plan·hook-5（U4b 翻转）: 个人已提交空间与企业同一纪律——每次进入调用一次 ensure，键随结果落定', async () => {
    renderHarness(personalSpace())
    const contextKey = createProductSpaceContextKey(ACCOUNT, PERSONAL_ID)
    // 布局 effect 先写 pending（U4b 前直接落定——旧行为已翻转）。
    await waitFor(() => expect(entryState(contextKey).status).toBe('settled'))
    expect(entryState(contextKey)).toMatchObject({
      outcome: 'none',
      targetProjectId: null,
      origin: 'observed',
    })
    expect(pmEnsureDefaultProject).toHaveBeenCalledTimes(1)
    // 严格个人 wire：scope 不携带 organizationEnterpriseId 键。
    expect(firstCallArg(pmEnsureDefaultProject)).toEqual({
      scope: { accountId: ACCOUNT, productSpaceId: PERSONAL_ID },
      name: '默认项目',
    })
    expect(enterKnownProjectEmptyState).not.toHaveBeenCalled()
    // 目标为空（默认夹具 none 无 targetProjectId）→ 不迁移。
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

describe('useDefaultProjectEntry — 个人分支与迁移（POO-240 U4b）', () => {
  /** The migration fixture — all-zero ok receipt unless a test overrides. */
  function migrationResult(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return { ok: true, migrated: 0, skipped: 0, busy: 0, conflicts: 0, ...overrides }
  }

  afterEach(() => {
    cleanup()
    setActiveProject(null)
    jotaiStore.set(activeTabIdAtom, HOME_TAB_ID)
    jotaiStore.set(openTabsAtom, [])
    jotaiStore.set(sessionMetaMapAtom, new Map())
    jotaiStore.set(defaultProjectEntryStateAtom, {})
  })

  it('U4b-1: 个人新账号 created → 经 D11/D13 个人入口打开并落空态；迁移调用一次且入参正确', async () => {
    pmEnsureDefaultProject.mockImplementationOnce(async () =>
      createdResult(personalProjectSummary('pj-personal')))
    renderHarness(personalSpace())
    const contextKey = createProductSpaceContextKey(ACCOUNT, PERSONAL_ID)

    await waitFor(() => expect(entryState(contextKey)).toMatchObject({
      status: 'settled',
      outcome: 'created',
      targetProjectId: 'pj-personal',
      origin: 'created',
    }))
    // 个人摘要不走企业入口；经 enterProjectLightweight 打开项目页签。
    expect(enterKnownProjectEmptyState).not.toHaveBeenCalled()
    await waitFor(() => expect(getActiveProjectRaw()?.projectId).toBe('pj-personal'))
    expect(getActiveProjectRaw()?.organizationEnterpriseId).toBeUndefined()
    expect(jotaiStore.get(openTabsAtom).some(tab => tab.id === projectTabId('pj-personal'))).toBe(true)
    // 落空态：经 NavigationContext.navigate 的空态落点（projectEmptyIntent）。
    await waitFor(() => expect(navigateToRoute).toHaveBeenCalledTimes(1))
    expect(navigateToRoute.mock.calls[0]?.[1]).toMatchObject({ skipAutoSelect: true, projectEmptyIntent: true })
    // 迁移恰一次，入参 = 账号 + 个人空间 + 目标项目。
    await waitFor(() => expect(migratePersonalHistory).toHaveBeenCalledTimes(1))
    expect(firstCallArg(migratePersonalHistory)).toEqual({
      accountId: ACCOUNT,
      productSpaceId: PERSONAL_ID,
      projectId: 'pj-personal',
    })
  })

  it('U4b-2: 个人老账号 none/observed → 不打开、迁移一次（入参带目标项目）、origin 记 observed', async () => {
    pmEnsureDefaultProject.mockImplementationOnce(async () => ({
      outcome: 'none',
      reason: 'observed',
      targetProjectId: 'pj-existing',
      origin: 'observed',
    }))
    renderHarness(personalSpace())
    const contextKey = createProductSpaceContextKey(ACCOUNT, PERSONAL_ID)

    await waitFor(() => expect(entryState(contextKey)).toMatchObject({
      status: 'settled',
      outcome: 'none',
      targetProjectId: 'pj-existing',
      origin: 'observed',
    }))
    expect(enterKnownProjectEmptyState).not.toHaveBeenCalled()
    expect(navigateToRoute).not.toHaveBeenCalled()
    expect(getActiveProjectRaw()).toBeNull()
    await waitFor(() => expect(migratePersonalHistory).toHaveBeenCalledTimes(1))
    expect(firstCallArg(migratePersonalHistory)).toEqual({
      accountId: ACCOUNT,
      productSpaceId: PERSONAL_ID,
      projectId: 'pj-existing',
    })
  })

  it('U4b-3: 个人已标记 none/marked → origin 取标记自己的来源；迁移一次', async () => {
    pmEnsureDefaultProject.mockImplementationOnce(async () => ({
      outcome: 'none',
      reason: 'marked',
      targetProjectId: 'pj-marked',
      origin: 'created',
    }))
    renderHarness(personalSpace())
    const contextKey = createProductSpaceContextKey(ACCOUNT, PERSONAL_ID)

    await waitFor(() => expect(entryState(contextKey)).toMatchObject({
      status: 'settled',
      outcome: 'none',
      targetProjectId: 'pj-marked',
      origin: 'created',
    }))
    await waitFor(() => expect(migratePersonalHistory).toHaveBeenCalledTimes(1))
    expect(firstCallArg(migratePersonalHistory)).toMatchObject({ projectId: 'pj-marked' })
    expect(enterKnownProjectEmptyState).not.toHaveBeenCalled()
    expect(navigateToRoute).not.toHaveBeenCalled()
  })

  it('U4b-4: 个人 aborted/unsupported → 不迁移、键落定、targetProjectId 为空', async () => {
    pmEnsureDefaultProject.mockImplementationOnce(async () => ({
      outcome: 'aborted',
      reason: 'unsupported',
    }))
    renderHarness(personalSpace())
    const contextKey = createProductSpaceContextKey(ACCOUNT, PERSONAL_ID)

    await waitFor(() => expect(entryState(contextKey)).toMatchObject({
      status: 'settled',
      outcome: 'aborted',
      targetProjectId: null,
      origin: null,
    }))
    expect(migratePersonalHistory).not.toHaveBeenCalled()
    expect(getSessions).not.toHaveBeenCalled()
    expect(navigateToRoute).not.toHaveBeenCalled()
  })

  it('U4b-5: 迁移调用抛错（桥故障）→ 按「不迁」处理，不影响已落定的 ensure 结果', async () => {
    pmEnsureDefaultProject.mockImplementationOnce(async () =>
      createdResult(personalProjectSummary('pj-personal')))
    migratePersonalHistory.mockImplementationOnce(async () => {
      throw new Error('bridge gone')
    })
    renderHarness(personalSpace())
    const contextKey = createProductSpaceContextKey(ACCOUNT, PERSONAL_ID)

    await waitFor(() => expect(entryState(contextKey)).toMatchObject({
      status: 'settled',
      outcome: 'created',
      targetProjectId: 'pj-personal',
    }))
    await waitFor(() => expect(migratePersonalHistory).toHaveBeenCalledTimes(1))
    await flush(async () => { await Promise.resolve() })
    // 打开与落定都不受迁移故障影响；不重载。
    expect(getSessions).not.toHaveBeenCalled()
    expect(getActiveProjectRaw()?.projectId).toBe('pj-personal')
    expect(jotaiStore.get(sessionMetaMapAtom).size).toBe(0)
  })

  it('U4b-6: 迁移答 ok:false（含 fence-not-personal-space）→ 本轮不迁：不重载、无提示', async () => {
    pmEnsureDefaultProject.mockImplementationOnce(async () =>
      createdResult(personalProjectSummary('pj-personal')))
    migratePersonalHistory.mockImplementationOnce(async () =>
      migrationResult({ ok: false, reason: 'fence-not-personal-space' }))
    renderHarness(personalSpace())
    const contextKey = createProductSpaceContextKey(ACCOUNT, PERSONAL_ID)

    await waitFor(() => expect(entryState(contextKey)).toMatchObject({ status: 'settled', outcome: 'created' }))
    await waitFor(() => expect(migratePersonalHistory).toHaveBeenCalledTimes(1))
    await flush(async () => { await Promise.resolve() })
    expect(getSessions).not.toHaveBeenCalled()
    expect(jotaiStore.get(sessionMetaMapAtom).size).toBe(0)
    expect(getActiveProjectRaw()?.projectId).toBe('pj-personal')
  })

  it('U4b-7: 迁移 ok:true 但 migrated === 0 → 不触发重载', async () => {
    pmEnsureDefaultProject.mockImplementationOnce(async () =>
      createdResult(personalProjectSummary('pj-personal')))
    migratePersonalHistory.mockImplementationOnce(async () => migrationResult({ migrated: 0 }))
    renderHarness(personalSpace())
    const contextKey = createProductSpaceContextKey(ACCOUNT, PERSONAL_ID)

    await waitFor(() => expect(entryState(contextKey)).toMatchObject({ status: 'settled', outcome: 'created' }))
    await waitFor(() => expect(migratePersonalHistory).toHaveBeenCalledTimes(1))
    await flush(async () => { await Promise.resolve() })
    expect(getSessions).not.toHaveBeenCalled()
    expect(jotaiStore.get(sessionMetaMapAtom).size).toBe(0)
  })

  it('U4b-8: 迁移 migrated > 0 → 会话列表重载一次（迁入会话进左栏数据）', async () => {
    pmEnsureDefaultProject.mockImplementationOnce(async () =>
      createdResult(personalProjectSummary('pj-personal')))
    migratePersonalHistory.mockImplementationOnce(async () => migrationResult({ migrated: 2 }))
    getSessions.mockImplementation(async () => [
      {
        id: 's-mig-1',
        workspaceId: 'ws-1',
        projectId: 'pj-personal',
        name: '迁入的旧对话',
        historyMigration: { class: 'rewrite' },
        messages: [],
      },
    ])
    renderHarness(personalSpace())
    const contextKey = createProductSpaceContextKey(ACCOUNT, PERSONAL_ID)

    await waitFor(() => expect(entryState(contextKey)).toMatchObject({ status: 'settled', outcome: 'created' }))
    // 打开已把用户带进默认项目页签（activeTabAtom 即该页签）。
    await waitFor(() => expect(jotaiStore.get(openTabsAtom).some(tab => tab.id === projectTabId('pj-personal'))).toBe(true))
    await waitFor(() => expect(getSessions).toHaveBeenCalledTimes(1))
    expect(jotaiStore.get(sessionMetaMapAtom).get('s-mig-1')?.projectId).toBe('pj-personal')
  })

  it('U4b-9: 迁移期间换作用域 → 迟到的迁移结果不触发任何后续动作', async () => {
    let releaseMigration!: (result: Record<string, unknown>) => void
    pmEnsureDefaultProject.mockImplementationOnce(async () =>
      createdResult(personalProjectSummary('pj-personal')))
    migratePersonalHistory.mockImplementationOnce(
      () => new Promise(resolve => { releaseMigration = resolve }),
    )
    const view = renderHarness(personalSpace())
    const keyPersonal = createProductSpaceContextKey(ACCOUNT, PERSONAL_ID)
    await waitFor(() => expect(entryState(keyPersonal)).toMatchObject({ status: 'settled', outcome: 'created' }))
    await waitFor(() => expect(migratePersonalHistory).toHaveBeenCalledTimes(1))

    // 迁移在飞时切到企业空间 B：令牌换新（B 的 ensure 挂起，键保持 pending）。
    pmEnsureDefaultProject.mockImplementationOnce(
      () => new Promise(() => {}),
    )
    spaceFixture = contextValueFor(enterpriseSpace(ORG_B))
    rerenderHarness(view)
    const keyB = createProductSpaceContextKey(ACCOUNT, ORG_B)
    await waitFor(() => expect(entryState(keyB).status).toBe('pending'))

    await flush(() => { releaseMigration(migrationResult({ migrated: 3 })) })
    expect(getSessions).not.toHaveBeenCalled()
    expect(jotaiStore.get(sessionMetaMapAtom).size).toBe(0)
    expect(entryState(keyPersonal)).toMatchObject({ status: 'settled', outcome: 'created' })
    expect(entryState(keyB).status).toBe('pending')
  })

  it('U4b-10（review 修复）: 个人 none/observed、用户在首页、migrated > 0 → 重载一次（无页签门）', async () => {
    pmEnsureDefaultProject.mockImplementationOnce(async () => ({
      outcome: 'none',
      reason: 'observed',
      targetProjectId: 'pj-existing',
      origin: 'observed',
    }))
    migratePersonalHistory.mockImplementationOnce(async () => migrationResult({ migrated: 2 }))
    getSessions.mockImplementation(async () => [
      {
        id: 's-mig-9',
        workspaceId: 'ws-1',
        projectId: 'pj-existing',
        name: '迁入的旧对话',
        historyMigration: { class: 'keep' },
        messages: [],
      },
    ])
    renderHarness(personalSpace())
    const contextKey = createProductSpaceContextKey(ACCOUNT, PERSONAL_ID)

    await waitFor(() => expect(entryState(contextKey)).toMatchObject({
      status: 'settled',
      outcome: 'none',
      targetProjectId: 'pj-existing',
      origin: 'observed',
    }))
    // none 分支从不打开：用户仍在首页——这正是旧页签门恒假、必须去掉的原因。
    expect(navigateToRoute).not.toHaveBeenCalled()
    expect(getActiveProjectRaw()).toBeNull()
    expect(jotaiStore.get(openTabsAtom).some(tab => tab.type === 'project')).toBe(false)
    // 迁移搬了会话即重载，迁入会话进列表数据。
    await waitFor(() => expect(getSessions).toHaveBeenCalledTimes(1))
    expect(jotaiStore.get(sessionMetaMapAtom).get('s-mig-9')?.projectId).toBe('pj-existing')
  })

  it('U4b-11（review 修复）: 重载的 getSessions 抛错 → 安静、无未处理 rejection，已落定结果与迁移结果不变', async () => {
    pmEnsureDefaultProject.mockImplementationOnce(async () => ({
      outcome: 'none',
      reason: 'observed',
      targetProjectId: 'pj-existing',
      origin: 'observed',
    }))
    migratePersonalHistory.mockImplementationOnce(async () => migrationResult({ migrated: 1 }))
    getSessions.mockImplementation(async () => {
      throw new Error('list read failed')
    })
    renderHarness(personalSpace())
    const contextKey = createProductSpaceContextKey(ACCOUNT, PERSONAL_ID)

    await waitFor(() => expect(entryState(contextKey)).toMatchObject({ status: 'settled', outcome: 'none' }))
    await waitFor(() => expect(migratePersonalHistory).toHaveBeenCalledTimes(1))
    await flush(async () => { await Promise.resolve() })
    // 安静：没有重载数据；ensure 的落定与迁移结果原样保留（本测试正常结束
    // 本身就证明没有未处理的 rejection 泄出）。
    expect(jotaiStore.get(sessionMetaMapAtom).size).toBe(0)
    expect(entryState(contextKey)).toMatchObject({
      status: 'settled',
      outcome: 'none',
      targetProjectId: 'pj-existing',
      origin: 'observed',
    })
    expect(migratePersonalHistory).toHaveBeenCalledTimes(1)
  })

  it('U4b-12（review 修复）: 个人分支超时 / 迟到结果 → 不迁移、不打开', async () => {
    __setDefaultProjectEntryTimeoutMsForTests(30)
    let releaseEnsure!: (result: Record<string, unknown>) => void
    pmEnsureDefaultProject.mockImplementationOnce(
      () => new Promise(resolve => { releaseEnsure = resolve }),
    )
    renderHarness(personalSpace())
    const contextKey = createProductSpaceContextKey(ACCOUNT, PERSONAL_ID)

    await waitFor(() => expect(entryState(contextKey)).toMatchObject({
      status: 'settled',
      outcome: 'timeout',
      targetProjectId: null,
    }))
    // 迟到的 created 到达：整体丢弃——不写、不打开、不迁移、不重载。
    await flush(() => { releaseEnsure(createdResult(personalProjectSummary('pj-late-personal'))) })
    expect(entryState(contextKey)).toMatchObject({ status: 'settled', outcome: 'timeout' })
    expect(migratePersonalHistory).not.toHaveBeenCalled()
    expect(navigateToRoute).not.toHaveBeenCalled()
    expect(getSessions).not.toHaveBeenCalled()
    expect(getActiveProjectRaw()).toBeNull()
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

/**
 * POO-240 U4b (P8, review fix 2026-12-05): the session-list RELOAD TRIGGER
 * after a migration round — a pure gate so the App-side write stays out of
 * the hook test's async paths. Plan P8 only asks for the list to reload
 * when the migration moved sessions: `ok: true` with `migrated > 0`. There
 * is deliberately NO "is the user in the default project's tab" gate — the
 * `none/observed` flow never opens the project, so that gate could never
 * pass and migrated history would only surface on the next restart/space
 * switch/reconnect. Superseded rounds are dropped by the token checks
 * around the call, not here.
 */
describe('shouldReloadSessionsAfterMigration（POO-240 U4b 列表重载触发）', () => {
  it('ok:true 且 migrated>0 → 重载', () => {
    expect(shouldReloadSessionsAfterMigration({
      ok: true,
      migrated: 2,
      skipped: 0,
      busy: 0,
      conflicts: 0,
    })).toBe(true)
  })

  it('ok:false（含 fence-not-personal-space）→ 不重载', () => {
    expect(shouldReloadSessionsAfterMigration({
      ok: false,
      migrated: 0,
      skipped: 0,
      busy: 0,
      conflicts: 0,
      reason: 'fence-not-personal-space',
    })).toBe(false)
  })

  it('ok:true 但 migrated === 0 → 不重载', () => {
    expect(shouldReloadSessionsAfterMigration({
      ok: true,
      migrated: 0,
      skipped: 1,
      busy: 0,
      conflicts: 0,
    })).toBe(false)
  })
})
