/** POO-326 U4 (rule 08): the automatic space-list read.
 *
 * - refreshProductSpacesIfStale skips while a refresh is in flight, a switch
 *   request/transaction is active, pendingSwitch is set, or the flow is not
 *   ready; skips within 60s of the last SUCCESSFUL online read (bound to the
 *   account); fires silently otherwise (AMN-11/AMN-12).
 * - The read fence: a switch requested while a fenced read is in flight
 *   discards the read — nothing published, no personal-fallback transaction.
 * - A plain refreshProductSpaces() call (no fence) keeps today's behavior.
 * Harness mirrors useProductSpaceContext.verified.isolated.ts.
 */
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
} from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { setupI18n } from '@polo-ai/shared/i18n'
import type {
  ProductSpaceContextStorage,
  ProductSpaceContextStoragePatch,
} from '@polo-ai/shared/config/product-space-context'
import type { ProductSpaceSummary } from '@polo-ai/shared/product-spaces'

GlobalRegistrator.register()
setupI18n()

const accountId = 'account-a'
const accountIdB = 'account-b'
const personalId = 'space-personal'
const personalSpace = {
  id: personalId,
  kind: 'personal',
  name: '我的空间',
  accessMode: 'active',
  payer: { kind: 'account' },
} as unknown as ProductSpaceSummary
const enterpriseSpace = {
  id: 'space-ent',
  kind: 'enterprise',
  enterpriseId: 'enterprise-space-ent',
  name: '北辰智能科技',
  role: 'member',
  accessMode: 'active',
  payer: { kind: 'enterprise', enterpriseId: 'enterprise-space-ent' },
} as unknown as ProductSpaceSummary

type ListResult =
  | { success: true; productSpaces: ProductSpaceSummary[]; personalProductSpaceId: string }
  | { success: false; errorCode: string; message: string; contractUnsupported?: boolean }

const bothSpaces = (): ListResult => ({
  success: true,
  personalProductSpaceId: personalId,
  productSpaces: [personalSpace, enterpriseSpace],
})

let listResult: ListResult
let listCalls = 0
let cleanupResult: { success: boolean; results: Record<string, boolean> }
let catalogResult: { success: boolean; errorCode?: string }
let declaredActiveSpace: string | null | undefined
let activeContextAckSuccess: boolean
let switchResult: { success: boolean; errorCode?: string; executions?: Array<{ executionId: string; status: 'stopped' | 'failed' }> }
let commitResult: { success: boolean; errorCode?: string }
let restoreViewResult: unknown
let productSpaceContextStorage: ProductSpaceContextStorage | null = null
const mainRestrictedSpaces = new Set<string>()

/** Mutable fake clock — the 60s throttle must be testable without waiting. */
let fakeNow = 1_000_000

function configureIpc(): void {
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      productSpaceList: async () => {
        listCalls += 1
        return listResult
      },
      productSpaceListActiveExecutions: async () => ({ success: true as const, executions: [] }),
      productSpaceGetCatalog: async () => catalogResult,
      productSpacePrepareSwitch: async (targetProductSpaceId: string) => {
        if (!activeContextAckSuccess) return { success: false as const, errorCode: 'runtime_commit_failed' }
        if (!switchResult.success) {
          return { success: false as const, errorCode: switchResult.errorCode ?? 'runtime_stop_failed', executions: switchResult.executions ?? [] }
        }
        return { success: true as const, token: `token-${targetProductSpaceId}`, executions: [] }
      },
      productSpaceStopSwitchExecutions: async () => {
        if (!switchResult.success) {
          return { success: false as const, errorCode: switchResult.errorCode ?? 'runtime_stop_failed', executions: switchResult.executions ?? [] }
        }
        return { success: true as const, executions: [] }
      },
      productSpaceCommitSwitch: async (token: string, targetProductSpaceId: string) => {
        if (!token.startsWith('token-')) return { success: false as const, errorCode: 'SWITCH_TRANSACTION_INVALID' }
        if (!commitResult.success) return { success: false as const, errorCode: commitResult.errorCode ?? 'runtime_commit_failed' }
        declaredActiveSpace = targetProductSpaceId
        return { success: true as const }
      },
      productSpaceCancelSwitch: async () => ({ success: true as const, outcome: 'cancelled' as const }),
      productSpaceRestoreOfflineView: async () => ({ success: false as const, errorCode: 'PRODUCT_SPACE_CONTEXT_REQUIRED' }),
      productSpaceRevokeActiveContext: async () => ({ success: true }),
      productSpaceRestrictActiveSpace: async (
        _restrictAccountId: string,
        restrictSpaceId: string,
        restricted: boolean,
      ) => {
        if (restricted) mainRestrictedSpaces.add(restrictSpaceId)
        else mainRestrictedSpaces.delete(restrictSpaceId)
        return { success: true as const, restricted }
      },
      productSpaceGetRestrictionState: async (_queryAccountId: string, querySpaceId: string) => ({
        success: true as const,
        restricted: mainRestrictedSpaces.has(querySpaceId),
      }),
      productSpaceCleanupLegacyState: async () => cleanupResult,
      getProductSpaceContextStorage: async () => productSpaceContextStorage,
      updateProductSpaceContextStorage: async (
        _accountId: string,
        patch: ProductSpaceContextStoragePatch,
      ) => {
        const next: ProductSpaceContextStorage = { ...(productSpaceContextStorage ?? {}) }
        if (patch.verifiedContext === null) delete next.verifiedContext
        else if (patch.verifiedContext) next.verifiedContext = patch.verifiedContext
        if (patch.legacyCleanup === null) delete next.legacyCleanup
        else if (patch.legacyCleanup) next.legacyCleanup = patch.legacyCleanup
        productSpaceContextStorage = next
        return next
      },
    },
  })
}

const { renderHook, act } = await import('@testing-library/react')
const { useProductSpaceContextState } = await import('../useProductSpaceContext')
const { resetProductSpaceStorageMemoryForTests, setStoredActiveProductSpaceId } = await import('@/lib/product-space-storage')

function useHarness() {
  return useProductSpaceContextState()
}

beforeEach(() => {
  resetProductSpaceStorageMemoryForTests()
  productSpaceContextStorage = null
  listResult = bothSpaces()
  listCalls = 0
  cleanupResult = { success: true, results: {} }
  catalogResult = { success: true }
  declaredActiveSpace = undefined
  activeContextAckSuccess = true
  switchResult = { success: true, executions: [] }
  commitResult = { success: true }
  restoreViewResult = { success: false, errorCode: 'PRODUCT_SPACE_CONTEXT_REQUIRED' }
  mainRestrictedSpaces.clear()
  fakeNow = 1_000_000
  const realNow = Date.now
  Date.now = () => fakeNow
  // Restore Date.now after the LAST test via the process-level hook below.
  ;(globalThis as { __restoreDateNow?: () => void }).__restoreDateNow = () => { Date.now = realNow }
  configureIpc()
})

afterEach(() => {
  ;(globalThis as { __restoreDateNow?: () => void }).__restoreDateNow?.()
  resetProductSpaceStorageMemoryForTests()
})

async function boot(hook: { current: ReturnType<typeof useHarness> }, id = accountId) {
  let outcome: string | null = null as string | null
  await act(async () => {
    outcome = await hook.current.bootstrap(id)
  })
  return outcome
}

describe('refreshProductSpacesIfStale 触发与节流 (POO-326 U4, AMN-11/12)', () => {
  it('ready 态过窗后触发即在线读取；60 秒内重复触发被跳过；再过窗再次触发', async () => {
    const { result } = renderHook(useHarness)
    expect(await boot(result)).toBe('ready')
    const callsAfterBoot = listCalls

    // The login-start read itself armed the 60s window — an immediate
    // trigger (window focus right after login) is a correct silent skip.
    await act(async () => {
      expect(await result.current.refreshProductSpacesIfStale()).toBeNull()
    })
    expect(listCalls).toBe(callsAfterBoot)

    // Past the window: fires.
    fakeNow += 60_000
    await act(async () => {
      expect(await result.current.refreshProductSpacesIfStale()).not.toBeNull()
    })
    expect(listCalls).toBe(callsAfterBoot + 1)

    // Inside the new window: skipped, no extra read, silent null.
    await act(async () => {
      expect(await result.current.refreshProductSpacesIfStale()).toBeNull()
    })
    expect(listCalls).toBe(callsAfterBoot + 1)

    // Past the window again: fires again.
    fakeNow += 60_000
    await act(async () => {
      expect(await result.current.refreshProductSpacesIfStale()).not.toBeNull()
    })
    expect(listCalls).toBe(callsAfterBoot + 2)
  })

  it('AMN-12 失败静默：读取失败返回 null、无 error、不离开 ready；下一次触发成功', async () => {
    const { result } = renderHook(useHarness)
    setStoredActiveProductSpaceId(accountId, personalId)
    expect(await boot(result)).toBe('ready')
    const callsAfterBoot = listCalls

    fakeNow += 60_000
    listResult = { success: false, errorCode: 'NETWORK_ERROR', message: 'offline' }
    await act(async () => {
      expect(await result.current.refreshProductSpacesIfStale()).toBeNull()
    })
    expect(result.current.flowState).toBe('ready')
    expect(result.current.error).toBeNull()
    expect(result.current.activeProductSpaceId).toBe(personalId)

    // A failed read does NOT arm the window: the very next trigger retries
    // (still at the same fake instant — only SUCCESS arms the throttle).
    listResult = bothSpaces()
    await act(async () => {
      expect(await result.current.refreshProductSpacesIfStale()).not.toBeNull()
    })
    expect(listCalls).toBe(callsAfterBoot + 2)
  })

  it('非 ready 态跳过：bootstrap 停留在 loading 时自动读取不发起', async () => {
    listResult = bothSpaces()
    let releaseList!: () => void
    const gatedList = new Promise<ListResult>(resolve => { releaseList = () => resolve(listResult) })
    Object.defineProperty(window.electronAPI, 'productSpaceList', {
      configurable: true,
      value: async () => {
        listCalls += 1
        return listCalls === 1 ? gatedList : listResult
      },
    })
    const { result } = renderHook(useHarness)
    let booting: Promise<string | null> = Promise.resolve(null)
    await act(async () => {
      booting = result.current.bootstrap(accountId)
    })
    // Parked on the authoritative fetch: flowState is 'loading'.
    expect(result.current.flowState).toBe('loading')
    await act(async () => {
      expect(await result.current.refreshProductSpacesIfStale()).toBeNull()
    })
    expect(listCalls).toBe(1)
    await act(async () => {
      releaseList()
      expect(await booting).toBe('ready')
    })
  })

  it('切换对话框/事务进行中跳过：pendingSwitch 非空时不发起读取', async () => {
    const { result } = renderHook(useHarness)
    expect(await boot(result)).toBe('ready')
    const callsAfterBoot = listCalls

    // Park the switch inside the stop dialog: pendingSwitch is set and the
    // prepared transaction is held on productSpacePrepareSwitch.
    let releasePrepare!: () => void
    const gatedPrepare = new Promise<{ success: true; token: string; executions: never[] }>(resolve => {
      releasePrepare = () => resolve({ success: true, token: 'token-space-ent', executions: [] })
    })
    Object.defineProperty(window.electronAPI, 'productSpacePrepareSwitch', {
      configurable: true,
      value: () => gatedPrepare,
    })
    let switching: Promise<void> = Promise.resolve()
    act(() => {
      switching = result.current.requestSwitch('space-ent')
    })
    // requestSwitch bumps the intent synchronously; the transaction parks.
    await act(async () => {
      expect(await result.current.refreshProductSpacesIfStale()).toBeNull()
    })
    expect(listCalls).toBe(callsAfterBoot)
    await act(async () => {
      releasePrepare()
      await switching
    })
  })

  it('读取进行中出现切换意向：结果被丢弃——不发布列表、不启动回个人空间事务', async () => {
    const { result } = renderHook(useHarness)
    expect(await boot(result)).toBe('ready')
    const callsAfterBoot = listCalls

    // Gate the fenced read on its list fetch.
    let releaseRead!: () => void
    const gatedRead = new Promise<ListResult>(resolve => { releaseRead = () => resolve(bothSpaces()) })
    Object.defineProperty(window.electronAPI, 'productSpaceList', {
      configurable: true,
      value: async () => {
        listCalls += 1
        return listCalls <= callsAfterBoot ? listResult : gatedRead
      },
    })

    let reading: Promise<ProductSpaceSummary[] | null> = Promise.resolve(null)
    await act(async () => {
      reading = result.current.refreshProductSpacesIfStale()
    })
    // Now a switch intent arrives (requestSwitch entry bumps it before any
    // await). The switch itself completes normally on the ungated stubs —
    // only the fenced READ must be voided.
    let switching: Promise<void> = Promise.resolve()
    act(() => {
      switching = result.current.requestSwitch('space-ent')
    })
    await act(async () => {
      releaseRead()
      expect(await reading).toBeNull()
    })
    await act(async () => { await switching })
    // The switch's own transaction committed; the discarded read published
    // nothing of its own (its list never replaced the committed projection).
    expect(result.current.activeProductSpaceId).toBe('space-ent')
    expect(declaredActiveSpace).toBe('space-ent')
    expect(result.current.allProductSpaces.map(space => space.id as string)).toContain('space-ent')
    expect(result.current.flowState).toBe('ready')
  })

  it('换账号不受上一账号 60 秒窗口影响；无账号（登出）时跳过', async () => {
    const { result } = renderHook(useHarness)
    expect(await boot(result)).toBe('ready')
    // Account B's boot clears the window at start and arms it with its own
    // successful read — an immediate trigger for B is still inside B's
    // window, so prove the binding by crossing it.
    await act(async () => {
      result.current.clearAccount()
    })
    expect(await boot(result, accountIdB)).toBe('ready')
    fakeNow += 60_000
    const callsForB = listCalls
    await act(async () => {
      expect(await result.current.refreshProductSpacesIfStale()).not.toBeNull()
    })
    expect(listCalls).toBe(callsForB + 1)

    // Signed out (no account): always a silent no-op.
    await act(async () => {
      result.current.clearAccount()
    })
    const callsBeforeSignout = listCalls
    await act(async () => {
      expect(await result.current.refreshProductSpacesIfStale()).toBeNull()
    })
    expect(listCalls).toBe(callsBeforeSignout)
  })

  it('无围栏的 refreshProductSpaces 行为不变：切换意向出现后照常发布', async () => {
    const { result } = renderHook(useHarness)
    expect(await boot(result)).toBe('ready')

    // An unfenced read that observes a mid-flight intent bump still
    // publishes — the fence is opt-in for the automatic trigger only.
    await act(async () => {
      result.current.requestSwitch('space-ent')
    })
    await act(async () => {
      expect(await result.current.refreshProductSpaces()).not.toBeNull()
    })
    expect(result.current.membershipListVerified).toBe(true)
  })
})

describe('成员丢失兜底在带围栏读取下照常发布 (POO-326 review fix)', () => {
  const personalOnly = (): ListResult => ({
    success: true,
    personalProductSpaceId: personalId,
    productSpaces: [personalSpace],
  })

  it('带围栏读取遇到活动空间从服务端列表消失：回个人空间并发布最新服务端列表', async () => {
    const { result } = renderHook(useHarness)
    expect(await boot(result)).toBe('ready')
    expect(result.current.activeProductSpaceId).toBe('space-ent')

    // Past the throttle window the server list no longer contains the
    // active enterprise: membership was removed, the personal fallback
    // transaction must commit AND the latest server list must be published.
    fakeNow += 60_000
    listResult = personalOnly()
    await act(async () => {
      expect(await result.current.refreshProductSpacesIfStale()).not.toBeNull()
    })
    expect(declaredActiveSpace).toBe(personalId)
    expect(result.current.activeProductSpaceId).toBe(personalId)
    expect(result.current.allProductSpaces.map(space => space.id as string)).toEqual([personalId])
    expect(result.current.membershipListVerified).toBe(true)
    expect(result.current.flowState).toBe('ready')
  })

  it('无围栏调用方行为不变：同一场景修后与带围栏路径一致', async () => {
    const { result } = renderHook(useHarness)
    expect(await boot(result)).toBe('ready')
    expect(result.current.activeProductSpaceId).toBe('space-ent')

    listResult = personalOnly()
    await act(async () => {
      expect(await result.current.refreshProductSpaces()).not.toBeNull()
    })
    expect(declaredActiveSpace).toBe(personalId)
    expect(result.current.activeProductSpaceId).toBe(personalId)
    expect(result.current.allProductSpaces.map(space => space.id as string)).toEqual([personalId])
    expect(result.current.membershipListVerified).toBe(true)
    expect(result.current.flowState).toBe('ready')
  })
})

describe('兜底事务提交后的发布前丢弃保持静默 (POO-326 re-review)', () => {
  const personalOnly = (): ListResult => ({
    success: true,
    personalProductSpaceId: personalId,
    productSpaces: [personalSpace],
  })

  it('兜底事务期间发起切换：提交的个人选择保持，发布被静默丢弃，flowState 不改写为 error', async () => {
    const { result } = renderHook(useHarness)
    expect(await boot(result)).toBe('ready')
    expect(result.current.activeProductSpaceId).toBe('space-ent')
    const verifiedBefore = result.current.membershipListVerified

    fakeNow += 60_000
    listResult = personalOnly()

    // Park the personal-fallback transaction on its trusted PREPARE: the
    // hazard (a switch REQUEST) arrives while the transaction is in flight,
    // after the pre-transaction fence checks have already passed.
    let releasePrepare!: () => void
    const gatedPrepare = new Promise<{ success: true; token: string; executions: never[] }>(resolve => {
      releasePrepare = () => resolve({ success: true, token: `token-${personalId}`, executions: [] })
    })
    let prepareCalls = 0
    Object.defineProperty(window.electronAPI, 'productSpacePrepareSwitch', {
      configurable: true,
      value: async (targetProductSpaceId: string) => {
        prepareCalls += 1
        return prepareCalls === 1
          ? gatedPrepare
          : { success: true as const, token: `token-${targetProductSpaceId}`, executions: [] }
      },
    })

    let reading: Promise<ProductSpaceSummary[] | null> = Promise.resolve(null)
    await act(async () => {
      reading = result.current.refreshProductSpacesIfStale()
    })
    expect(prepareCalls).toBe(1)

    // The request targets the STILL-ACTIVE space, so it stays a pure intent
    // bump (requestSwitch returns before opening a competing transaction) —
    // isolating the publication CAS under test from switch machinery.
    await act(async () => {
      await result.current.requestSwitch('space-ent')
    })
    expect(prepareCalls).toBe(1)

    await act(async () => {
      releasePrepare()
      expect(await reading).toBeNull()
    })

    // The fallback transaction itself committed: Main moved to personal AND
    // the committed selection stays the published projection.
    expect(declaredActiveSpace).toBe(personalId)
    expect(result.current.activeProductSpaceId).toBe(personalId)
    // The fetched personal-only list was NOT published: the stale projection
    // stands, its verified marker untouched by the discard.
    expect(result.current.allProductSpaces.map(space => space.id as string)).toEqual([personalId, 'space-ent'])
    expect(result.current.membershipListVerified).toBe(verifiedBefore)
    // The discard is silent — no error rewrite anywhere on this path.
    expect(result.current.flowState).toBe('ready')
    expect(result.current.error).toBeNull()
  })

  it('兜底事务期间换账号：结果同样静默丢弃，提交的个人选择保持', async () => {
    const { result } = renderHook(useHarness)
    expect(await boot(result)).toBe('ready')
    expect(result.current.activeProductSpaceId).toBe('space-ent')

    fakeNow += 60_000
    listResult = personalOnly()

    // Park the personal-fallback transaction on its trusted COMMIT: prepare
    // and stop phases complete, the Main fence move is the one step in
    // flight when the account scope is torn down.
    let releasePrepare!: () => void
    const gatedPrepare = new Promise<{ success: true; token: string; executions: never[] }>(resolve => {
      releasePrepare = () => resolve({ success: true, token: `token-${personalId}`, executions: [] })
    })
    let releaseCommit!: () => void
    const gatedCommit = new Promise<{ success: true }>(resolve => {
      releaseCommit = () => resolve({ success: true })
    })
    Object.defineProperty(window.electronAPI, 'productSpacePrepareSwitch', {
      configurable: true,
      value: async () => gatedPrepare,
    })
    Object.defineProperty(window.electronAPI, 'productSpaceCommitSwitch', {
      configurable: true,
      value: async (token: string, targetProductSpaceId: string) => {
        if (!token.startsWith('token-')) return { success: false as const, errorCode: 'SWITCH_TRANSACTION_INVALID' }
        declaredActiveSpace = targetProductSpaceId
        return gatedCommit
      },
    })

    let reading: Promise<ProductSpaceSummary[] | null> = Promise.resolve(null)
    await act(async () => {
      reading = result.current.refreshProductSpacesIfStale()
    })
    await act(async () => {
      releasePrepare()
      await new Promise(resolve => setTimeout(resolve, 0))
    })
    // Now parked inside the commit: tearing the account scope down here is
    // the post-transaction hazard the publication CAS must catch.
    await act(async () => {
      result.current.clearAccount()
    })
    await act(async () => {
      releaseCommit()
      expect(await reading).toBeNull()
    })

    // Main moved to personal — the committed selection is kept — and the
    // discarded refresh never published its fetched list over the torn-down
    // projection, silently.
    expect(declaredActiveSpace).toBe(personalId)
    expect(result.current.activeProductSpaceId).toBe(personalId)
    expect(result.current.allProductSpaces).toEqual([])
    expect(result.current.flowState).toBe('ready')
    expect(result.current.error).toBeNull()
  })
})
