import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import * as React from 'react'

/**
 * POO-368 U4 — rule 13 SWR contracts on useProjectAssets (files page):
 * parallel capabilities+list first paint (SX-15) with the blocked-gate
 * discard (⑩), cache-hit same-frame rendering, identical-fingerprint discard
 * (①) with stable row references (⑨), write-op invalidation without a
 * loading state (⑧), degraded borrow + clear (⑤), empty-page caching (⑥),
 * failure keeps rows + retry pill (⑦), scope wipe (⑪), and in-flight dedup
 * (⑫). The module-level cache is reset before every case.
 */

GlobalRegistrator.register()

const { cleanup, render, act, waitFor } = await import('@testing-library/react')
const { createElement } = await import('react')
const { useProjectAssets, __resetProjectListCachesForTests } = await import('../useProjectAssets')
// P1-1 (FIX4): the combined production reset lives in useProjectFacts (it
// wipes BOTH families — see resetProjectContextListCaches there).
const { resetProjectContextListCaches } = await import('../useProjectFacts')

const SCOPE = { workspaceId: 'ws-swr', productSpaceId: 'ps-1', projectId: 'pj-1' }
const SCOPE_OTHER = { workspaceId: 'ws-swr', productSpaceId: 'ps-2', projectId: 'pj-1' }
type HarnessScope = typeof SCOPE | typeof SCOPE_OTHER | null

const CAPABILITIES = {
  featureEnabled: true,
  role: 'member',
  canManage: false,
  canShare: false,
  library: { status: 'ready' },
  limits: { maxUploadBytes: 100, downloadUrlTtlSeconds: 60 },
}

function assetRow(id: string, processing = 'indexed', overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    name: `File ${id}`,
    tags: [],
    uploaderUserId: 'user-a',
    uploaderDisplayName: 'Alice',
    source: { kind: 'file', note: null },
    status: 'active',
    currentVersion: 1,
    revision: 1,
    pinned: false,
    pinnedAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    trashedAt: null,
    trashExpiresAt: null,
    deletedById: null,
    current: {
      version: 1,
      sizeBytes: 10,
      mime: 'text/plain',
      checksumSha256: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      createdById: 'user-a',
      processing,
      confirmedAt: null,
      confirmedByUserId: null,
    },
    ...overrides,
  }
}

function listResponse(rows: Record<string, unknown>[], nextCursor?: string) {
  return { assets: rows, canManage: false, ...(nextCursor ? { nextCursor } : {}) }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

interface AssetsSwrHarnessOptions {
  /** Answers page-1 list calls (by request shape, like the wire does). */
  list?: (input: Record<string, unknown>) => Promise<Record<string, unknown>> | Record<string, unknown>
  capabilities?: Promise<Record<string, unknown>> | Record<string, unknown>
  /** P1-2 (FIX4): rebuild the scope object on EVERY render (fresh identity,
   * same value — what the landing page's inline scope does to the hooks). */
  unstableScope?: boolean
}

function mountSwrHarness(options: AssetsSwrHarnessOptions = {}, scopeHolder: { current: HarnessScope } = { current: SCOPE }, activeHolder?: { current: boolean }) {
  const capsCalls: number[] = []
  const listCalls: Array<Record<string, unknown>> = []
  const handles: {
    result: ReturnType<typeof useProjectAssets> | null
    setScope: (scope: HarnessScope) => void
    /** Re-render without touching the scope value (a plain parent re-render). */
    bump: () => void
  } = { result: null, setScope: () => {}, bump: () => {} }
  function SwrHarness() {
    const [, setBump] = React.useState(0)
    handles.setScope = (next) => {
      scopeHolder.current = next
      setBump((b) => b + 1)
    }
    handles.bump = () => setBump((b) => b + 1)
    const scope = scopeHolder.current === null
      ? null
      : (options.unstableScope ? { ...scopeHolder.current } : scopeHolder.current)
    handles.result = useProjectAssets({
      scope,
      enabled: true,
      active: activeHolder ? activeHolder.current : true,
    })
    return null
  }
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      pcListCapabilities: async () => {
        capsCalls.push(1)
        return options.capabilities ?? CAPABILITIES
      },
      pcListAssets: async (input: Record<string, unknown>) => {
        listCalls.push(input)
        if (!options.list) {
          // Default script: the 全部 key holds a-1/a-2, the failed key is empty.
          if (input.processing === 'failed') return listResponse([])
          return listResponse([assetRow('a-1'), assetRow('a-2')])
        }
        return options.list(input)
      },
      pcGetAsset: async () => ({ asset: assetRow('a-1', 'processing') }),
    },
  })
  render(createElement(SwrHarness))
  return { handles, capsCalls, listCalls }
}

const idsOf = (result: ReturnType<typeof useProjectAssets> | null) => (result?.assets ?? []).map((row) => row.id)
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

beforeEach(() => {
  __resetProjectListCachesForTests()
})

afterEach(cleanup)

describe('useProjectAssets SWR contracts (POO-368 U4 / rule 13)', () => {
  it('SX-15: the first list call fires in PARALLEL with capabilities, and a blocked gate discards the list (⑩)', async () => {
    const capsGate = deferred<Record<string, unknown>>()
    const listGate = deferred<Record<string, unknown>>()
    const { handles, capsCalls, listCalls } = mountSwrHarness({
      capabilities: capsGate.promise,
      list: () => listGate.promise,
    })

    // Neither leg has settled and the LIST CALL IS ALREADY OUT — the old
    // serial flow awaited capabilities before firing the list.
    await act(async () => { await sleep(20) })
    expect(capsCalls.length).toBe(1)
    expect(listCalls.length).toBe(1)
    expect(handles.result?.loading).toBe(true)

    capsGate.resolve({ ...CAPABILITIES, featureEnabled: false })
    listGate.resolve(listResponse([assetRow('a-1')]))
    await act(async () => {})
    // ⑩: the gate did not pass — the returned list is dropped, nothing is
    // displayed or cached, and the neutral gate face takes over.
    expect(handles.result?.capabilityState).toBe('not_configured')
    expect(idsOf(handles.result)).toEqual([])
    expect(handles.result?.loading).toBe(false)
    expect(handles.result?.errorKey).toBeNull()
  })

  it('a cache hit renders the cached rows the same frame and only revalidates in the background', async () => {
    const failedGate = deferred<Record<string, unknown>>()
    const { handles, listCalls } = mountSwrHarness({
      list: (input) => (input.processing === 'failed' ? failedGate.promise : listResponse([assetRow('a-1'), assetRow('a-2')])),
    })
    await waitFor(() => expect(idsOf(handles.result)).toEqual(['a-1', 'a-2']))

    // Visit the failed key first: borrow → the real rows replace.
    failedGate.resolve(listResponse([assetRow('f-1', 'failed')]))
    await act(async () => { handles.result?.setFilters({ q: '', factSource: null, status: 'failed' }) })
    await act(async () => {})
    expect(idsOf(handles.result)).toEqual(['f-1'])

    // Back to 全部: the cached page is adopted SYNCHRONOUSLY (pre-paint) —
    // the rows are there before the background revalidation returns.
    const allCallsBefore = listCalls.filter((input) => !input.processing).length
    await act(async () => { handles.result?.setFilters({ q: '', factSource: null, status: 'all' }) })
    expect(idsOf(handles.result)).toEqual(['a-1', 'a-2'])
    expect(handles.result?.isDegraded).toBe(false)
    expect(handles.result?.loading).toBe(false)
    // A background revalidation IS issued for the hit (SWR semantics)…
    await act(async () => { await sleep(10) })
    expect(listCalls.filter((input) => !input.processing).length).toBe(allCallsBefore + 1)
    // …and its identical answer replaces nothing (contract ①).
    expect(idsOf(handles.result)).toEqual(['a-1', 'a-2'])
  })

  it('contract ①: an identical fingerprint is dropped without replacing state (refs stay put)', async () => {
    const { handles } = mountSwrHarness()
    await waitFor(() => expect(idsOf(handles.result)).toEqual(['a-1', 'a-2']))
    const refA1 = handles.result?.assets[0]
    const refA2 = handles.result?.assets[1]

    // The default script answers fresh (deep-equal but new) objects — the
    // fingerprint matches and the response is dropped wholesale.
    await act(async () => { await handles.result?.refresh() })
    expect(handles.result?.assets[0]).toBe(refA1)
    expect(handles.result?.assets[1]).toBe(refA2)
    expect(handles.result?.isValidating).toBe(false)
    expect(handles.result?.staleError).toBeNull()
  })

  it('contract ⑨: a real change swaps only the changed row; unchanged rows keep their references', async () => {
    let rename = false
    const { handles } = mountSwrHarness({
      list: () => {
        if (!rename) return listResponse([assetRow('a-1'), assetRow('a-2')])
        return listResponse([assetRow('a-1'), assetRow('a-2', 'indexed', { name: 'File a-2 (renamed)' })])
      },
    })
    await waitFor(() => expect(idsOf(handles.result)).toEqual(['a-1', 'a-2']))
    const refA1 = handles.result?.assets[0]
    const refA2 = handles.result?.assets[1]

    rename = true
    await act(async () => { await handles.result?.refresh() })
    expect(handles.result?.assets[0]).toBe(refA1)
    expect(handles.result?.assets[1]).not.toBe(refA2)
    expect(handles.result?.assets[1]?.name).toBe('File a-2 (renamed)')
  })

  it('contract ⑧: a write op lands locally first and its invalidation revalidates WITHOUT a loading state', async () => {
    let uploaded = false
    const { handles, listCalls } = mountSwrHarness({
      list: () => (uploaded
        ? listResponse([assetRow('a-1'), assetRow('a-2'), assetRow('new-1')])
        : listResponse([assetRow('a-1'), assetRow('a-2')])),
    })
    await waitFor(() => expect(idsOf(handles.result)).toEqual(['a-1', 'a-2']))
    const baseline = listCalls.length

    // Local-first: the row shows up synchronously, no loading face anywhere.
    act(() => { handles.result?.upsertAsset(assetRow('new-1') as never) })
    expect(idsOf(handles.result)).toEqual(['new-1', 'a-1', 'a-2'])
    expect(handles.result?.loading).toBe(false)
    expect(handles.result?.isDegraded).toBe(false)

    // The invalidation reconciles in the background (coalesced tick).
    uploaded = true
    await act(async () => { await sleep(20) })
    expect(listCalls.length).toBe(baseline + 1)
    expect(handles.result?.loading).toBe(false)
    expect(handles.result?.isValidating).toBe(false)
    // The server truth replaces the display (wire order wins on replace) —
    // the uploaded row is confirmed by the authoritative page.
    expect(idsOf(handles.result)).toEqual(['a-1', 'a-2', 'new-1'])
  })

  it('contract ⑤: an uncached key borrows the previous rows (degraded) and clears on arrival', async () => {
    const failedGate = deferred<Record<string, unknown>>()
    const { handles } = mountSwrHarness({
      list: (input) => (input.processing === 'failed' ? failedGate.promise : listResponse([assetRow('a-1'), assetRow('a-2')])),
    })
    await waitFor(() => expect(idsOf(handles.result)).toEqual(['a-1', 'a-2']))

    await act(async () => { handles.result?.setFilters({ q: '', factSource: null, status: 'failed' }) })
    // Borrowing: previous rows stay on screen, degraded, reconciling — and
    // the loading face never appears.
    expect(idsOf(handles.result)).toEqual(['a-1', 'a-2'])
    expect(handles.result?.isDegraded).toBe(true)
    expect(handles.result?.loading).toBe(false)
    expect(handles.result?.isValidating).toBe(true)
    expect(typeof handles.result?.validatingSince).toBe('number')

    failedGate.resolve(listResponse([assetRow('f-1', 'failed')]))
    await act(async () => {})
    expect(idsOf(handles.result)).toEqual(['f-1'])
    expect(handles.result?.isDegraded).toBe(false)
    expect(handles.result?.isValidating).toBe(false)
    expect(handles.result?.validatingSince).toBeNull()
  })

  it('contract ⑥: an empty page is cached — the second visit renders empty the same frame', async () => {
    const { handles, listCalls } = mountSwrHarness()
    await waitFor(() => expect(idsOf(handles.result)).toEqual(['a-1', 'a-2']))

    // First failed visit: borrow → the empty answer commits (and caches).
    await act(async () => { handles.result?.setFilters({ q: '', factSource: null, status: 'failed' }) })
    await act(async () => {})
    expect(idsOf(handles.result)).toEqual([])
    const failedCalls = () => listCalls.filter((input) => input.processing === 'failed').length
    const afterFirstVisit = failedCalls()

    // Away and back: the cached EMPTY page renders immediately — the rows
    // are already gone before the fresh revalidation lands.
    await act(async () => { handles.result?.setFilters({ q: '', factSource: null, status: 'all' }) })
    await act(async () => {})
    await act(async () => { handles.result?.setFilters({ q: '', factSource: null, status: 'failed' }) })
    expect(idsOf(handles.result)).toEqual([])
    expect(handles.result?.isDegraded).toBe(false)
    expect(failedCalls()).toBe(afterFirstVisit + 1) // only the quiet revalidate
  })

  it('contract ⑦: a failure with rows on screen keeps them and exposes staleError.retry', async () => {
    let failNext = false
    const { handles } = mountSwrHarness({
      list: (input) => {
        if (failNext) throw Object.assign(new Error('down'), { code: 'pc_service_unavailable' })
        return input.processing === 'failed' ? listResponse([assetRow('f-1', 'failed')]) : listResponse([assetRow('a-1'), assetRow('a-2')])
      },
    })
    await waitFor(() => expect(idsOf(handles.result)).toEqual(['a-1', 'a-2']))

    // A cached-key revalidation failure keeps the rows and shows the pill.
    failNext = true
    await act(async () => { await handles.result?.refresh() })
    expect(idsOf(handles.result)).toEqual(['a-1', 'a-2'])
    expect(handles.result?.errorKey).toBeNull()
    expect(handles.result?.staleError).not.toBeNull()
    expect(typeof handles.result?.staleError?.retry).toBe('function')
    expect(handles.result?.isValidating).toBe(false)

    // The retry exit recovers: pill clears, rows stay (identical answer ①).
    failNext = false
    await act(async () => { handles.result?.staleError?.retry() })
    await act(async () => {})
    expect(handles.result?.staleError).toBeNull()
    expect(idsOf(handles.result)).toEqual(['a-1', 'a-2'])
    expect(handles.result?.errorKey).toBeNull()

    // A DEGRADED (borrowed) fetch failing also keeps the borrowed rows + pill
    // — never the blank error face.
    failNext = true
    await act(async () => { handles.result?.setFilters({ q: '', factSource: null, status: 'failed' }) })
    await act(async () => {})
    expect(idsOf(handles.result)).toEqual(['a-1', 'a-2'])
    expect(handles.result?.isDegraded).toBe(true)
    expect(handles.result?.staleError).not.toBeNull()
    expect(handles.result?.errorKey).toBeNull()
  })

  it('contract ⑪: switching the product space wipes the whole cache (the old key refetches)', async () => {
    const scopeHolder: { current: HarnessScope } = { current: SCOPE }
    const { handles, listCalls } = mountSwrHarness({}, scopeHolder)
    await waitFor(() => expect(idsOf(handles.result)).toEqual(['a-1', 'a-2']))
    const psCalls = (ps: string) => listCalls.filter((input) => input.productSpaceId === ps).length
    expect(psCalls('ps-1')).toBe(1)

    // Leave for another space: a fresh wire read there.
    await act(async () => { handles.setScope(SCOPE_OTHER) })
    await waitFor(() => expect(psCalls('ps-2')).toBe(1))
    await act(async () => {})

    // Back to ps-1: the cache was wiped by the ps change — the wire is hit
    // again instead of serving the stale entry.
    await act(async () => { handles.setScope(SCOPE) })
    await act(async () => { await sleep(20) })
    expect(psCalls('ps-1')).toBe(2)
    expect(psCalls('ps-2')).toBe(1)
    await waitFor(() => expect(idsOf(handles.result)).toEqual(['a-1', 'a-2']))
  })

  it('the 300ms debounce still gates the wire (typing does not fetch early; the settled q does)', async () => {
    const { handles, listCalls } = mountSwrHarness()
    await waitFor(() => expect(idsOf(handles.result)).toEqual(['a-1', 'a-2']))
    const baseline = listCalls.length

    act(() => { handles.result?.setFilters({ q: '验收', factSource: null, status: 'all' }) })
    await act(async () => { await sleep(80) })
    expect(listCalls.length).toBe(baseline) // debounce holds
    await act(async () => { await sleep(400) })
    // The settled key misses the cache → the borrowed rows stay while the
    // q'd answer is fetched quietly.
    expect(listCalls.at(-1)?.q).toBe('验收')
  })

  it('contract ⑫: rapid back-and-forth shares one in-flight promise (no duplicate wire calls)', async () => {
    const failedGate = deferred<Record<string, unknown>>()
    const { handles, listCalls } = mountSwrHarness({
      list: (input) => (input.processing === 'failed' ? failedGate.promise : listResponse([assetRow('a-1'), assetRow('a-2')])),
    })
    await waitFor(() => expect(idsOf(handles.result)).toEqual(['a-1', 'a-2']))
    const failedCalls = () => listCalls.filter((input) => input.processing === 'failed').length

    // → failed (in flight) → all (cached hit) → failed again: the second
    // failed visit shares the STILL-in-flight first promise.
    await act(async () => { handles.result?.setFilters({ q: '', factSource: null, status: 'failed' }) })
    expect(failedCalls()).toBe(1)
    await act(async () => { handles.result?.setFilters({ q: '', factSource: null, status: 'all' }) })
    await act(async () => {})
    expect(idsOf(handles.result)).toEqual(['a-1', 'a-2'])
    await act(async () => { handles.result?.setFilters({ q: '', factSource: null, status: 'failed' }) })
    expect(failedCalls()).toBe(1) // deduped — no second wire call
    expect(handles.result?.isDegraded).toBe(true)

    failedGate.resolve(listResponse([assetRow('f-1', 'failed')]))
    await act(async () => {})
    // The shared promise settles exactly once and applies to the visited key.
    expect(idsOf(handles.result)).toEqual(['f-1'])
    expect(handles.result?.isDegraded).toBe(false)
    expect(failedCalls()).toBe(1)
  })
})

/* ───────────────────────────────────────────────────────────────────────────
 * POO-368 FIX4 — U4 review P0-1 / P1-1 / P1-2 / P1-3 / P2-4 + coverage gaps.
 * The mutation algebra (P0-1, reworked by FIX7 F-A): a local write bumps the
 * ONE key it targets (per-key epochs; the family generation only moves on an
 * account reset, and poll write-backs no longer bump at all); the dedup key
 * carries the full read stamp (a post-write reconcile never joins a pre-write
 * read) and the apply guard discards responses whose generation or key epoch
 * has moved on. The review scenarios are pinned verbatim below (a/b/c).
 * ─────────────────────────────────────────────────────────────────────────── */

const factSourceOf = (result: ReturnType<typeof useProjectAssets> | null, id: string) =>
  (result?.assets.find((row) => row.id === id)?.current as Record<string, unknown> | undefined)?.factSource

/** FIX4: like `deferred`, but the gate can also REJECT (the failure legs of
 * the P2-4 scenario). */
function rejectableDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

describe('useProjectAssets FIX4 regressions (POO-368 U4 review P0-1…P2-4)', () => {
  it('P0-1a: a reconcile in flight before a write never shares (nor lands into) the post-write read — the uploaded row survives', async () => {
    const staleGate = deferred<Record<string, unknown>>() // the pre-write reconcile's read
    const freshGate = deferred<Record<string, unknown>>() // the post-write reconcile's read
    let calls = 0
    const { handles, listCalls } = mountSwrHarness({
      list: () => {
        calls += 1
        if (calls === 1) return listResponse([assetRow('a-1'), assetRow('a-2')])
        if (calls === 2) return staleGate.promise
        return freshGate.promise
      },
    })
    await waitFor(() => expect(idsOf(handles.result)).toEqual(['a-1', 'a-2']))

    // The pre-write reconcile goes out and hangs (fire-and-forget: the wire
    // is gated, so the refresh promise itself must not be awaited inside act).
    await act(async () => { void handles.result?.refresh() })
    expect(listCalls.length).toBe(2)

    // The upload lands locally (epoch bump) and schedules its revalidate.
    act(() => { handles.result?.upsertAsset(assetRow('new-1') as never) })
    expect(idsOf(handles.result)).toEqual(['new-1', 'a-1', 'a-2'])

    // The coalesced post-write reconcile gets its OWN wire read (the dedup
    // key carries the new epoch — it never shares the pre-write request).
    await act(async () => { await sleep(20) })
    expect(listCalls.length).toBe(3)
    // A refresh in the same window JOINS that post-write read: one fresh read
    // per write, never a second one.
    await act(async () => { void handles.result?.refresh() })
    await act(async () => { await sleep(10) })
    expect(listCalls.length).toBe(3)

    // The STALE pre-write page lands first: discarded wholesale (older epoch)
    // — the row the user just uploaded does NOT vanish.
    staleGate.resolve(listResponse([assetRow('a-1'), assetRow('a-2')]))
    await act(async () => {})
    expect(idsOf(handles.result)).toEqual(['new-1', 'a-1', 'a-2'])
    // The post-write page then confirms the row from the server side.
    freshGate.resolve(listResponse([assetRow('a-1'), assetRow('a-2'), assetRow('new-1')]))
    await act(async () => {})
    expect(idsOf(handles.result)).toEqual(['a-1', 'a-2', 'new-1'])
    expect(handles.result?.isValidating).toBe(false)
  })

  it('P0-1b: two consecutive fact-source marks — the second mark\'s reconcile never joins the first\'s read, so it cannot be reverted by it', async () => {
    const firstGate = deferred<Record<string, unknown>>()
    const secondGate = deferred<Record<string, unknown>>()
    let calls = 0
    const mark = (id: string) => assetRow(id, 'indexed', {
      current: { ...(assetRow(id).current as Record<string, unknown>), factSource: 'true' },
    })
    const { handles, listCalls } = mountSwrHarness({
      list: () => {
        calls += 1
        if (calls === 1) return listResponse([assetRow('a-1'), assetRow('a-2')])
        if (calls === 2) return firstGate.promise
        return secondGate.promise
      },
    })
    await waitFor(() => expect(idsOf(handles.result)).toEqual(['a-1', 'a-2']))

    // Write #1 (mark a-1): its coalesced revalidate goes out and hangs.
    act(() => { handles.result?.upsertAsset(mark('a-1') as never) })
    await act(async () => { await sleep(20) })
    expect(listCalls.length).toBe(2)

    // Write #2 (mark a-2) bumps the epoch again — its revalidate must be its
    // OWN fresh read, never a join onto write #1's still-in-flight page.
    act(() => { handles.result?.upsertAsset(mark('a-2') as never) })
    await act(async () => { await sleep(20) })
    expect(listCalls.length).toBe(3)

    // The server snapshot taken between the two writes lands: it knows a-1's
    // mark but not a-2's. Older epoch → discarded — a-2's mark does not regress.
    firstGate.resolve(listResponse([mark('a-1'), assetRow('a-2')]))
    await act(async () => {})
    expect(factSourceOf(handles.result, 'a-2')).toBe('true')
    // The post-write-#2 page confirms both marks.
    secondGate.resolve(listResponse([mark('a-1'), mark('a-2')]))
    await act(async () => {})
    expect(idsOf(handles.result)).toEqual(['a-1', 'a-2'])
    expect(factSourceOf(handles.result, 'a-1')).toBe('true')
    expect(factSourceOf(handles.result, 'a-2')).toBe('true')
  })

  it('P0-1c: a stale pre-delete page landing after removeAsset cannot resurrect the row (no ghost)', async () => {
    const staleGate = deferred<Record<string, unknown>>()
    let calls = 0
    let deleted = false
    const { handles, listCalls } = mountSwrHarness({
      list: () => {
        calls += 1
        if (calls === 1) return listResponse([assetRow('a-1'), assetRow('a-2')])
        if (calls === 2) return staleGate.promise
        return deleted ? listResponse([assetRow('a-2')]) : listResponse([assetRow('a-1'), assetRow('a-2')])
      },
    })
    await waitFor(() => expect(idsOf(handles.result)).toEqual(['a-1', 'a-2']))

    // A reconcile read (pre-delete) goes out and hangs (fire-and-forget).
    await act(async () => { void handles.result?.refresh() })
    expect(listCalls.length).toBe(2)

    // The delete folds locally (epoch bump) and schedules its own revalidate.
    act(() => { handles.result?.removeAsset('a-1') })
    deleted = true
    expect(idsOf(handles.result)).toEqual(['a-2'])
    await act(async () => { await sleep(20) })
    expect(listCalls.length).toBe(3)

    // The stale pre-delete page lands: discarded (older epoch) — a-1 stays gone.
    staleGate.resolve(listResponse([assetRow('a-1'), assetRow('a-2')]))
    await act(async () => {})
    expect(idsOf(handles.result)).toEqual(['a-2'])
  })

  it('P1-1: resetProjectContextListCaches drops entries AND discards pre-reset in-flight reads (a same-ws::ps account switch never flashes old rows)', async () => {
    const hangGate = deferred<Record<string, unknown>>()
    const remountGate = deferred<Record<string, unknown>>()
    let calls = 0
    const { handles, listCalls } = mountSwrHarness({
      list: () => {
        calls += 1
        if (calls === 1) return listResponse([assetRow('a-1'), assetRow('a-2')])
        return hangGate.promise
      },
    })
    await waitFor(() => expect(idsOf(handles.result)).toEqual(['a-1', 'a-2']))

    // The leaving account's list read is still in flight when the account
    // exits (fire-and-forget: the wire is gated).
    await act(async () => { void handles.result?.refresh() })
    expect(listCalls.length).toBe(2)
    act(() => { resetProjectContextListCaches() })
    hangGate.resolve(listResponse([assetRow('a-1'), assetRow('a-2')]))
    await act(async () => {})
    // The stale page is discarded (epoch bumped by the reset) and the face it
    // owned is released.
    expect(handles.result?.isValidating).toBe(false)

    // A cold mount under the NEXT account (wire hanging): nothing may be
    // adopted — no old rows flash while the wire is pending.
    cleanup()
    let remountCalls = 0
    const second = mountSwrHarness({
      list: () => {
        remountCalls += 1
        return remountGate.promise
      },
    })
    await act(async () => { await sleep(20) })
    expect(idsOf(second.handles.result)).toEqual([])
    expect(second.handles.result?.loading).toBe(true)
    remountCalls = 0
    remountGate.resolve(listResponse([assetRow('fresh-1')]))
    await act(async () => {})
    expect(idsOf(second.handles.result)).toEqual(['fresh-1'])
    void listCalls
  })

  it('P1-1: switching the WORKSPACE wipes the cache too — the old project\'s rows never serve a hit (contract ⑪, ws dimension)', async () => {
    const scopeHolder: { current: HarnessScope } = { current: SCOPE }
    const wsScope = { workspaceId: 'ws-other', productSpaceId: 'ps-1', projectId: 'pj-1' }
    const gate = deferred<Record<string, unknown>>()
    const { handles, listCalls } = mountSwrHarness({
      list: (input) => (input.workspaceId === 'ws-other' ? gate.promise : listResponse([assetRow('a-1'), assetRow('a-2')])),
    }, scopeHolder)
    await waitFor(() => expect(idsOf(handles.result)).toEqual(['a-1', 'a-2']))

    await act(async () => { handles.setScope(wsScope as typeof SCOPE) })
    await act(async () => { await sleep(20) })
    // First visit: the loading face runs (cache wiped by the scope change)…
    expect(handles.result?.loading).toBe(true)
    expect(handles.result?.isDegraded).toBe(false)
    gate.resolve(listResponse([assetRow('w-1')]))
    await act(async () => {})
    expect(idsOf(handles.result)).toEqual(['w-1'])

    // …and back: the old workspace's page is refetched from the wire, never
    // adopted from a surviving cache entry.
    const wsCallsBefore = listCalls.filter((input) => input.workspaceId === 'ws-other').length
    await act(async () => { handles.setScope(SCOPE) })
    await act(async () => { await sleep(20) })
    expect(listCalls.filter((input) => input.workspaceId === 'ws-other').length).toBe(wsCallsBefore)
    expect(listCalls.filter((input) => input.workspaceId === 'ws-swr').length).toBe(2)
  })

  it('P1-2: a parent re-render that rebuilds the scope object never strands the loading face (guards compare ws::ps::pj by value)', async () => {
    const gate = deferred<Record<string, unknown>>()
    const { handles } = mountSwrHarness({ unstableScope: true, list: () => gate.promise })
    await act(async () => { await sleep(20) })
    expect(handles.result?.loading).toBe(true)

    // One parent re-render mid-flight: fresh scope object, same value.
    await act(async () => { handles.bump() })
    gate.resolve(listResponse([assetRow('a-1'), assetRow('a-2')]))
    await act(async () => {})
    // The response is applied (value-equal scope) and the loading face clears
    // — the old identity compare dropped it and latched loading forever.
    expect(handles.result?.loading).toBe(false)
    expect(idsOf(handles.result)).toEqual(['a-1', 'a-2'])
  })

  it('P1-2: a first-visit foreground fetch abandoned for a cached project converges — loading clears, the late answer is dropped', async () => {
    const SCOPE_B = { workspaceId: 'ws-swr', productSpaceId: 'ps-1', projectId: 'pj-2' }
    const gateB = deferred<Record<string, unknown>>()
    const scopeHolder: { current: HarnessScope } = { current: SCOPE }
    const { handles } = mountSwrHarness({
      list: (input) => (input.projectId === 'pj-2' ? gateB.promise : listResponse([assetRow('a-1'), assetRow('a-2')])),
    }, scopeHolder)
    await waitFor(() => expect(idsOf(handles.result)).toEqual(['a-1', 'a-2']))

    // First visit of pj-2: foreground fetch (loading), wire hanging.
    await act(async () => { handles.setScope(SCOPE_B as typeof SCOPE) })
    await act(async () => { await sleep(20) })
    expect(handles.result?.loading).toBe(true)

    // Back to the cached pj-1: rows adopt the same frame and the loading face
    // left behind by the abandoned fetch converges NOW.
    await act(async () => { handles.setScope(SCOPE) })
    expect(idsOf(handles.result)).toEqual(['a-1', 'a-2'])
    expect(handles.result?.loading).toBe(false)

    // The abandoned pj-2 answer lands late: dropped (scope value mismatch) —
    // the adopted rows stay.
    gateB.resolve(listResponse([assetRow('b-1')]))
    await act(async () => {})
    expect(idsOf(handles.result)).toEqual(['a-1', 'a-2'])
    expect(handles.result?.loading).toBe(false)
  })

  it('P1-3: a load-more inside the borrow window is a no-op (no cursor request, nothing polluted)', async () => {
    const failedGate = deferred<Record<string, unknown>>()
    const { handles, listCalls } = mountSwrHarness({
      list: (input) => {
        if (input.processing === 'failed') return failedGate.promise
        if (input.cursor) return listResponse([assetRow('a-3')], 'cursor-2')
        return listResponse([assetRow('a-1'), assetRow('a-2')], 'cursor-1')
      },
    })
    await waitFor(() => expect(idsOf(handles.result)).toEqual(['a-1', 'a-2']))

    // Borrowing for the failed key (its read hangs); the borrowed rows still
    // carry the ALL key's cursor.
    await act(async () => { handles.result?.setFilters({ q: '', factSource: null, status: 'failed' }) })
    expect(handles.result?.isDegraded).toBe(true)
    const callsBefore = listCalls.length

    await act(async () => { await handles.result?.loadMore() })
    expect(listCalls.length).toBe(callsBefore)
    expect(handles.result?.loadingMore).toBe(false)
    expect(idsOf(handles.result)).toEqual(['a-1', 'a-2'])
  })

  it('P1-3: a load-more in flight across a filter switch never lands in the new key (display or cache)', async () => {
    const cursorGate = deferred<Record<string, unknown>>()
    const failedGate = deferred<Record<string, unknown>>()
    const { handles } = mountSwrHarness({
      list: (input) => {
        if (input.processing === 'failed') return failedGate.promise
        if (input.cursor) return cursorGate.promise
        return listResponse([assetRow('a-1'), assetRow('a-2')], 'cursor-1')
      },
    })
    await waitFor(() => expect(idsOf(handles.result)).toEqual(['a-1', 'a-2']))

    await act(async () => { void handles.result?.loadMore() })
    expect(handles.result?.loadingMore).toBe(true)
    // The user switches keys while the page-2 read is in flight.
    await act(async () => { handles.result?.setFilters({ q: '', factSource: null, status: 'failed' }) })
    cursorGate.resolve(listResponse([assetRow('a-3')]))
    await act(async () => {})
    // The abandoned page-2 never merges into the borrowed display…
    expect(idsOf(handles.result)).toEqual(['a-1', 'a-2'])
    // …and the failed key's cache is unpolluted: its own answer replaces.
    failedGate.resolve(listResponse([assetRow('f-1', 'failed')]))
    await act(async () => {})
    expect(idsOf(handles.result)).toEqual(['f-1'])
    expect(handles.result?.loadingMore).toBe(false)
  })

  it('P2-4: a local write inside the abandoned-key window never plants a dirty cache entry (a revisit foregrounds instead of hitting ghosts)', async () => {
    const bGate = rejectableDeferred<Record<string, unknown>>()
    const revisitGate = rejectableDeferred<Record<string, unknown>>()
    let calls = 0
    const activeHolder = { current: true }
    const { handles } = mountSwrHarness({
      list: (input) => {
        if (input.q !== 'x') return listResponse([assetRow('a-1')])
        calls += 1
        if (calls === 1) return bGate.promise
        if (calls === 2) return Promise.reject(Object.assign(new Error('down'), { code: 'pc_service_unavailable' }))
        return revisitGate.promise
      },
    }, { current: SCOPE }, activeHolder)
    await waitFor(() => expect(idsOf(handles.result)).toEqual(['a-1']))

    // Hide the pane and settle the debounced query: the committed key moves to
    // B while the pane is suspended (no borrow/adoption runs).
    await act(async () => { activeHolder.current = false; handles.bump() })
    await act(async () => { handles.result?.setFilters({ q: 'x', factSource: null, status: 'all' }) })
    await act(async () => { await sleep(400) })
    // Show it again: B's first fetch foregrounds with nothing to adopt.
    await act(async () => { activeHolder.current = true; handles.bump() })
    await act(async () => { await sleep(20) })
    expect(handles.result?.loading).toBe(true)

    // A write lands in this window (the rows on screen are STILL the previous
    // key's) and BOTH of B's reads fail.
    act(() => { handles.result?.upsertAsset(assetRow('new-1') as never) })
    bGate.reject(Object.assign(new Error('down'), { code: 'pc_service_unavailable' }))
    await act(async () => { await sleep(20) })
    await act(async () => { await sleep(20) })

    // Revisit B: the committed key has NO cache entry (the write was recorded
    // against the displayed key — null here) → the loading face runs. The old
    // behavior adopted a dirty [new-1, a-1] entry and skipped the fetch.
    await act(async () => { void handles.result?.refresh() })
    expect(handles.result?.loading).toBe(true)
    revisitGate.resolve(listResponse([assetRow('b-1')]))
    await act(async () => {})
    expect(idsOf(handles.result)).toEqual(['b-1'])
    expect(handles.result?.loading).toBe(false)
  })

  it('fromPoll write-backs update the row without issuing any list request', async () => {
    const { handles, listCalls } = mountSwrHarness()
    await waitFor(() => expect(idsOf(handles.result)).toEqual(['a-1', 'a-2']))
    const baseline = listCalls.length

    act(() => {
      handles.result?.upsertAsset(assetRow('a-1', 'indexed', { name: 'File a-1 (renamed by poll)' }) as never, { fromPoll: true })
    })
    expect(idsOf(handles.result)).toEqual(['a-1', 'a-2'])
    expect(handles.result?.assets[0]?.name).toBe('File a-1 (renamed by poll)')
    await act(async () => { await sleep(20) })
    // The poll's per-asset GET IS its fresh read — no whole-list call may fire.
    expect(listCalls.length).toBe(baseline)
  })

  it('⑩ direct: a gate-blocked response is sent once but never cached (a cold remount foregrounds instead of adopting)', async () => {
    const capsGate = deferred<Record<string, unknown>>()
    const first = mountSwrHarness({ capabilities: capsGate.promise })
    await act(async () => { await sleep(20) })
    // SX-15: the request DID go out (once) even though the gate is pending.
    expect(first.capsCalls.length).toBe(1)
    expect(first.listCalls.length).toBe(1)
    capsGate.resolve({ ...CAPABILITIES, featureEnabled: false })
    await act(async () => {})
    expect(first.handles.result?.capabilityState).toBe('not_configured')
    expect(idsOf(first.handles.result)).toEqual([])

    // A cold remount against the SAME module cache: nothing may be adopted —
    // the loading face runs until a fresh wire answer lands.
    cleanup()
    const listGate = deferred<Record<string, unknown>>()
    const second = mountSwrHarness({ list: () => listGate.promise })
    await act(async () => { await sleep(20) })
    expect(second.handles.result?.loading).toBe(true)
    expect(idsOf(second.handles.result)).toEqual([])
    listGate.resolve(listResponse([assetRow('a-1'), assetRow('a-2')]))
    await act(async () => {})
    expect(idsOf(second.handles.result)).toEqual(['a-1', 'a-2'])
  })
})


/* ───────────────────────────────────────────────────────────────────────────
 * POO-368 FIX7 — 定点复核 F-A..F-H 回归（hooks 专属第二轮）。F-A 把族级
 * mutation epoch 改为按 key 记账 + 族级 generation；F-B 补「写后丢弃」的
 * 兜底自愈并叫停 poll 写回的 bump；F-C 给页 2 合并补代数守卫；F-D 修首载
 * 在途切键的假空态；F-G 借用窗内本地写不记缓存；F-H 清 validating 加归属。
 * 每条用例在修复前的实现上按场景复现红（见各自注释）。
 * ─────────────────────────────────────────────────────────────────────────── */

describe('useProjectAssets FIX7 regressions (定点复核 F-B a/b/c, F-C, F-D, F-G, F-H)', () => {
  it('F-B a: a poll write-back during a borrow read no longer invalidates it — the read lands and degradation clears', async () => {
    const borrowGate = deferred<Record<string, unknown>>()
    const { handles } = mountSwrHarness({
      list: (input) => (input.q === 'b' ? borrowGate.promise : listResponse([assetRow('a-1', 'processing')])),
    })
    await waitFor(() => expect(idsOf(handles.result)).toEqual(['a-1']))

    // Borrow window on B (its read hangs; q rides the 300ms debounce).
    await act(async () => { handles.result?.setFilters({ q: 'b', factSource: null, status: 'all' }) })
    await act(async () => { await sleep(400) })
    expect(handles.result?.isDegraded).toBe(true)
    expect(handles.result?.isValidating).toBe(true)

    // A poll tick's write-back folds its fresh per-asset answer (fromPoll).
    act(() => { handles.result?.upsertAsset(assetRow('a-1', 'indexed') as never, { fromPoll: true }) })
    expect((handles.result?.assets[0]?.current as Record<string, unknown>).processing).toBe('indexed')

    // The borrowed read lands: it applies (a poll write-back never bumps
    // anymore) — degradation clears and the progress line settles.
    borrowGate.resolve(listResponse([assetRow('b-1')]))
    await act(async () => {})
    expect(idsOf(handles.result)).toEqual(['b-1'])
    expect(handles.result?.isDegraded).toBe(false)
    expect(handles.result?.isValidating).toBe(false)
    expect(handles.result?.validatingSince).toBeNull()
  })

  it('F-B b: a write racing the trash FIRST load no longer strands the trash slot empty', async () => {
    const trashGate = deferred<Record<string, unknown>>()
    let trashCalls = 0
    const { handles } = mountSwrHarness({
      list: (input) => {
        if (input.view === 'trash') {
          trashCalls += 1
          if (trashCalls === 1) return trashGate.promise
          return listResponse([assetRow('t-1')])
        }
        return listResponse([assetRow('a-1'), assetRow('a-2')])
      },
    })
    await waitFor(() => expect(idsOf(handles.result)).toEqual(['a-1', 'a-2']))

    // Enter trash: its first load hangs in flight.
    await act(async () => { handles.result?.setView('trash') })
    await act(async () => { await sleep(20) })
    expect(handles.result?.trashLoading).toBe(true)

    // A local write lands while the trash read flies. Post-fix it bumps ONLY
    // its own (active) key — the trash read is untouched and applies.
    act(() => { handles.result?.upsertAsset(assetRow('new-1') as never) })
    trashGate.resolve(listResponse([assetRow('t-1')]))
    await act(async () => {})
    expect(handles.result?.trashAssets.map((row) => row.id)).toEqual(['t-1'])
    expect(handles.result?.trashLoading).toBe(false)
    expect(trashCalls).toBe(1)
  })

  // FIX9 (POO-368 修复批九): the U6 harness reported a "write → immediately
  // enter trash strands the trash view" regression. Hook-level, that order is
  // provably safe — a bookmark write bumps ONLY the active key's epoch (F-A),
  // the trash read's stamp is untouched, and refreshTrash clears its loading
  // face in a finally on EVERY apply path. These two cases pin the exact
  // reported order (写→立刻切 trash, with and without the write's coalesced
  // reconcile still in flight) so a future epoch/compensation change cannot
  // silently break it. (The real-app symptom was attributed to the harness
  // resolving testids against an INACTIVE kept-alive library copy — see the
  // FIX9 report; the hook never stalls.)
  it('FIX9: a write followed IMMEDIATELY by entering trash still lands the trash first load (no stranded loading face)', async () => {
    const trashGate = deferred<Record<string, unknown>>()
    let trashCalls = 0
    const { handles } = mountSwrHarness({
      list: (input) => {
        if (input.view === 'trash') {
          trashCalls += 1
          if (trashCalls === 1) return trashGate.promise
          return listResponse([assetRow('t-2')])
        }
        return listResponse([assetRow('a-1'), assetRow('a-2')])
      },
    })
    await waitFor(() => expect(idsOf(handles.result)).toEqual(['a-1', 'a-2']))

    // The bookmark write lands, then the user enters trash in the SAME
    // window — the write's coalesced mutation revalidate is still armed when
    // the trash first load goes out.
    act(() => { handles.result?.upsertAsset(assetRow('a-1-ok') as never) })
    await act(async () => { handles.result?.setView('trash') })

    // The trash wire answers ok with one row; the slot must render it and
    // clear its loading face.
    trashGate.resolve(listResponse([assetRow('t-1')]))
    await act(async () => { await sleep(20) })
    expect(handles.result?.trashAssets.map((row) => row.id)).toEqual(['t-1'])
    expect(handles.result?.trashLoading).toBe(false)
    expect(trashCalls).toBe(1)
  })

  it('FIX9 b: the write→trash flip while the write reconcile is STILL IN FLIGHT', async () => {
    const reconcileGate = deferred<Record<string, unknown>>()
    const trashGate = deferred<Record<string, unknown>>()
    let trashCalls = 0
    let hangNextActive = false
    const { handles, listCalls } = mountSwrHarness({
      list: (input) => {
        if (input.view === 'trash') {
          trashCalls += 1
          if (trashCalls === 1) return trashGate.promise
          return listResponse([assetRow('t-2')])
        }
        if (hangNextActive) {
          hangNextActive = false
          return reconcileGate.promise
        }
        return listResponse([assetRow('a-1'), assetRow('a-2')])
      },
    })
    await waitFor(() => expect(idsOf(handles.result)).toEqual(['a-1', 'a-2']))

    act(() => { handles.result?.upsertAsset(assetRow('a-1-ok') as never) })
    // The write's coalesced revalidate fires (0ms timer) and HANGS on the
    // wire; the user enters trash while it flies.
    hangNextActive = true
    await act(async () => { await sleep(20) })
    expect(listCalls.filter((c) => c.view !== 'trash').length).toBe(2)
    expect(listCalls.some((c) => c.view === 'trash')).toBe(false)
    await act(async () => { handles.result?.setView('trash') })
    expect(handles.result?.trashLoading).toBe(true)

    // The reconcile lands FIRST, then the trash wire answers ok.
    reconcileGate.resolve(listResponse([assetRow('a-1-ok'), assetRow('a-2')]))
    await act(async () => {})
    trashGate.resolve(listResponse([assetRow('t-1')]))
    await act(async () => { await sleep(20) })
    expect(handles.result?.trashAssets.map((row) => row.id)).toEqual(['t-1'])
    expect(handles.result?.trashLoading).toBe(false)
    expect(trashCalls).toBe(1)
  })

  it('F-B: a trash first-load discarded by the account reset compensates with one refreshTrash (no rows, no cache)', async () => {
    const trashGate = deferred<Record<string, unknown>>()
    const trashGate2 = deferred<Record<string, unknown>>()
    let trashCalls = 0
    const { handles } = mountSwrHarness({
      list: (input) => {
        if (input.view === 'trash') {
          trashCalls += 1
          if (trashCalls === 1) return trashGate.promise
          return trashGate2.promise
        }
        return listResponse([assetRow('a-1')])
      },
    })
    await waitFor(() => expect(idsOf(handles.result)).toEqual(['a-1']))
    await act(async () => { handles.result?.setView('trash') })
    await act(async () => { await sleep(20) })
    expect(handles.result?.trashLoading).toBe(true)

    // The account exits while the first trash read is in flight: the reset
    // alienates it (generation) and the slot is left with nothing on screen
    // and no cache entry — the discard self-heals with ONE compensated read.
    act(() => { resetProjectContextListCaches() })
    trashGate.resolve(listResponse([assetRow('t-stale')]))
    await act(async () => { await sleep(20) })
    expect(trashCalls).toBe(2)
    trashGate2.resolve(listResponse([assetRow('t-1')]))
    await act(async () => {})
    expect(handles.result?.trashAssets.map((row) => row.id)).toEqual(['t-1'])
    expect(handles.result?.trashLoading).toBe(false)
  })

  it('F-B c: a stale page replacing a poll-touched cache entry schedules exactly one compensating revalidate', async () => {
    const revalGate = deferred<Record<string, unknown>>()
    const compGate = deferred<Record<string, unknown>>()
    let calls = 0
    const { handles, listCalls } = mountSwrHarness({
      list: () => {
        calls += 1
        if (calls === 1) return listResponse([assetRow('a-1', 'processing'), assetRow('a-2')])
        if (calls === 2) return revalGate.promise
        return compGate.promise
      },
    })
    await waitFor(() => expect(idsOf(handles.result)).toEqual(['a-1', 'a-2']))

    // A cache-hit revalidate hangs; a poll tick's write-back lands its fresh
    // per-asset verdict (terminal — the poll chain stops) without a bump.
    await act(async () => { void handles.result?.refresh() })
    expect(listCalls.length).toBe(2)
    act(() => { handles.result?.upsertAsset(assetRow('a-1', 'indexed') as never, { fromPoll: true }) })
    expect((handles.result?.assets[0]?.current as Record<string, unknown>).processing).toBe('indexed')

    // The pre-poll page lands and replaces the entry (its snapshot predates
    // the poll GET): the verdict would be lost — exactly ONE compensated
    // re-read re-confirms it.
    revalGate.resolve(listResponse([assetRow('a-1', 'processing'), assetRow('a-2')]))
    await act(async () => { await sleep(20) })
    expect(listCalls.length).toBe(3)
    compGate.resolve(listResponse([assetRow('a-1', 'indexed'), assetRow('a-2')]))
    await act(async () => {})
    expect((handles.result?.assets[0]?.current as Record<string, unknown>).processing).toBe('indexed')
    expect(handles.result?.isValidating).toBe(false)
  })

  it('F-C: a load-more in flight across removeAsset never ghosts the deleted row back', async () => {
    const cursorGate = deferred<Record<string, unknown>>()
    const { handles } = mountSwrHarness({
      list: (input) => (input.cursor ? cursorGate.promise : listResponse([assetRow('a-1'), assetRow('a-2')], 'cursor-1')),
    })
    await waitFor(() => expect(idsOf(handles.result)).toEqual(['a-1', 'a-2']))

    await act(async () => { void handles.result?.loadMore() })
    expect(handles.result?.loadingMore).toBe(true)
    act(() => { handles.result?.removeAsset('a-1') })
    expect(idsOf(handles.result)).toEqual(['a-2'])

    // The page-2 snapshot (taken before the delete) lands: dropped wholesale —
    // stale rows never merge into the post-delete page.
    cursorGate.resolve(listResponse([assetRow('a-1')]))
    await act(async () => {})
    expect(idsOf(handles.result)).toEqual(['a-2'])
    expect(handles.result?.loadingMore).toBe(false)
  })

  it('F-D: a first load in flight across a committed-key switch arms the gate and adopts the new key on landing (no false empty)', async () => {
    const aGate = deferred<Record<string, unknown>>()
    const bGate = deferred<Record<string, unknown>>()
    const { handles, listCalls } = mountSwrHarness({
      list: (input) => (input.q === 'b' ? bGate.promise : aGate.promise),
    })
    await act(async () => { await sleep(20) })
    expect(handles.result?.loading).toBe(true)
    expect(listCalls.length).toBe(1)

    // The committed key moves while the FIRST flight is still pending (the
    // rule-13 layout effect is gated by listReadyRef and skips).
    await act(async () => { handles.result?.setFilters({ q: 'b', factSource: null, status: 'all' }) })
    await act(async () => { await sleep(400) })

    // A's answer lands for a key that is no longer committed: it flips
    // listReadyRef and adopts B directly (B's fetch goes out).
    aGate.resolve(listResponse([assetRow('a-1')]))
    await act(async () => { await sleep(20) })
    expect(listCalls.some((input) => input.q === 'b')).toBe(true)
    expect(handles.result?.loading).toBe(true)

    bGate.resolve(listResponse([assetRow('b-1')]))
    await act(async () => {})
    expect(idsOf(handles.result)).toEqual(['b-1'])
    expect(handles.result?.loading).toBe(false)
    expect(handles.result?.errorKey).toBeNull()
  })

  it('F-G: a local write inside the borrow window never records a cache entry (the revisit after two failed reads borrows, never hits ghosts)', async () => {
    const borrowGate = rejectableDeferred<Record<string, unknown>>()
    const revisitGate = deferred<Record<string, unknown>>()
    let calls = 0
    const { handles } = mountSwrHarness({
      list: (input) => {
        if (input.q !== 'b') return listResponse([assetRow('a-1')])
        calls += 1
        if (calls === 1) return borrowGate.promise
        if (calls === 2) return Promise.reject(Object.assign(new Error('down'), { code: 'pc_service_unavailable' }))
        return revisitGate.promise
      },
    })
    await waitFor(() => expect(idsOf(handles.result)).toEqual(['a-1']))

    // Borrow window on B (q rides the 300ms debounce).
    await act(async () => { handles.result?.setFilters({ q: 'b', factSource: null, status: 'all' }) })
    await act(async () => { await sleep(400) })
    expect(handles.result?.isDegraded).toBe(true)

    // A write lands INSIDE the borrow window (display-only post-fix).
    act(() => { handles.result?.upsertAsset(assetRow('new-1') as never) })
    expect(idsOf(handles.result)).toEqual(['new-1', 'a-1'])

    // Both of B's reads fail (the borrow read + the write's reconcile).
    borrowGate.reject(Object.assign(new Error('down'), { code: 'pc_service_unavailable' }))
    await act(async () => { await sleep(20) })
    await act(async () => { await sleep(20) })
    expect(handles.result?.staleError).not.toBeNull()

    // Away and back: post-fix B has NO cache entry — the visit BORROWS again
    // (degraded) and re-reads. Pre-fix it cache-HIT the dirty ghost entry.
    await act(async () => { handles.result?.setFilters({ q: '', factSource: null, status: 'all' }) })
    await act(async () => { await sleep(400) })
    await act(async () => { handles.result?.setFilters({ q: 'b', factSource: null, status: 'all' }) })
    await act(async () => { await sleep(400) })
    expect(handles.result?.isDegraded).toBe(true)

    revisitGate.resolve(listResponse([assetRow('b-1')]))
    await act(async () => {})
    expect(idsOf(handles.result)).toEqual(['b-1'])
    expect(handles.result?.isDegraded).toBe(false)
  })

  it('F-E: loadMoreTrash still pages while the active slot borrows (the misimported degradedKeyRef guard is gone)', async () => {
    const failedGate = deferred<Record<string, unknown>>()
    const trashCursorGate = deferred<Record<string, unknown>>()
    const { handles, listCalls } = mountSwrHarness({
      list: (input) => {
        if (input.view === 'trash') return input.cursor ? trashCursorGate.promise : listResponse([assetRow('t-1')], 'cursor-t')
        if (input.processing === 'failed') return failedGate.promise
        return listResponse([assetRow('a-1'), assetRow('a-2')])
      },
    })
    await waitFor(() => expect(idsOf(handles.result)).toEqual(['a-1', 'a-2']))

    // Load the trash slot (first page + cursor), then put the ACTIVE slot
    // into its borrow window (the failed key's read hangs).
    await act(async () => { handles.result?.setView('trash') })
    await act(async () => {})
    expect(handles.result?.trashAssets.map((row) => row.id)).toEqual(['t-1'])
    await act(async () => { handles.result?.setView('active') })
    await act(async () => {})
    await act(async () => { handles.result?.setFilters({ q: '', factSource: null, status: 'failed' }) })
    expect(handles.result?.isDegraded).toBe(true)
    const trashCallsBefore = listCalls.filter((input) => input.view === 'trash').length

    // Paging the trash is independent of the active slot's borrow — the
    // cursor call goes out and the page merges.
    await act(async () => { void handles.result?.loadMoreTrash() })
    trashCursorGate.resolve(listResponse([assetRow('t-2')]))
    await act(async () => {})
    expect(listCalls.filter((input) => input.view === 'trash').length).toBe(trashCallsBefore + 1)
    expect(handles.result?.trashAssets.map((row) => row.id)).toEqual(['t-1', 't-2'])
    expect(handles.result?.trashLoadingMore).toBe(false)
  })

  it('F-H: a superseded read landing does not switch off the newer read\'s progress line (owned clears)', async () => {
    const staleGate = deferred<Record<string, unknown>>()
    const freshGate = deferred<Record<string, unknown>>()
    let calls = 0
    const { handles, listCalls } = mountSwrHarness({
      list: () => {
        calls += 1
        if (calls === 1) return listResponse([assetRow('a-1'), assetRow('a-2')])
        if (calls === 2) return staleGate.promise
        return freshGate.promise
      },
    })
    await waitFor(() => expect(idsOf(handles.result)).toEqual(['a-1', 'a-2']))

    // A background reconcile goes out and hangs…
    await act(async () => { void handles.result?.refresh() })
    expect(listCalls.length).toBe(2)
    // …then a local write supersedes it: the coalesced reconcile is a NEW
    // read, and THE FACE NOW BELONGS TO IT.
    act(() => { handles.result?.upsertAsset(assetRow('new-1') as never) })
    await act(async () => { await sleep(20) })
    expect(handles.result?.isValidating).toBe(true)
    const since2 = handles.result?.validatingSince
    expect(typeof since2).toBe('number')

    // The superseded read lands: its discard must NOT clear the newer face.
    staleGate.resolve(listResponse([assetRow('a-1'), assetRow('a-2')]))
    await act(async () => {})
    expect(handles.result?.isValidating).toBe(true)
    expect(handles.result?.validatingSince).toBe(since2)

    // The owning read lands: the face clears.
    freshGate.resolve(listResponse([assetRow('a-1'), assetRow('a-2'), assetRow('new-1')]))
    await act(async () => {})
    expect(handles.result?.isValidating).toBe(false)
    expect(handles.result?.validatingSince).toBeNull()
  })
})


/* ───────────────────────────────────────────────────────────────────────────
 * POO-368 FIX8 — FIX7 复查 P1-1 + P2 收口（hooks 专属小批）。P1-1 把 foreground
 * 失败分支的 setLoading(false) 提到 landReady() 之前（消除切键+首载失败的假空
 * 态窗）；P2-1 让 pollTouched 补偿打在落地的 key 本身；P2-2 给 adopt 缓存命中
 * 与成功应用补 setErrorKey(null)；P2-3 给补偿读加 mounted 守卫（卸载后不发
 * wire、不重武装）；P2-4 让 join 在途读的 beginValidating 不重置
 * validatingSince。每条用例在修复前的实现上按场景复现红（见各自注释）。
 * ─────────────────────────────────────────────────────────────────────────── */

describe('useProjectAssets FIX8 regressions (FIX7 复查 P1-1 + P2 收口)', () => {
  it('P1-1: a first load FAILING across a committed-key switch keeps the new key\'s loading face (no false-empty window)', async () => {
    const aGate = rejectableDeferred<Record<string, unknown>>()
    const bGate = deferred<Record<string, unknown>>()
    const { handles, listCalls } = mountSwrHarness({
      list: (input) => (input.q === 'b' ? bGate.promise : aGate.promise),
    })
    await act(async () => { await sleep(20) })
    expect(handles.result?.loading).toBe(true)
    expect(listCalls.length).toBe(1)

    // The committed key moves while the FIRST flight is still pending (the
    // rule-13 layout effect is gated by listReadyRef and skips).
    await act(async () => { handles.result?.setFilters({ q: 'b', factSource: null, status: 'all' }) })
    await act(async () => { await sleep(400) })

    // A's answer lands as a FAILURE for the no-longer-committed key: it arms
    // the gate and adopts B — B's foreground fetch must own the loading face.
    // Pre-fix the stale setLoading(false) ran AFTER landReady() and blanked
    // the face the adoption had just raised: an empty list with NO loading
    // state flashed while B's read was in flight (the fake empty state).
    aGate.reject(Object.assign(new Error('down'), { code: 'pc_service_unavailable' }))
    await act(async () => { await sleep(20) })
    expect(listCalls.some((input) => input.q === 'b')).toBe(true)
    expect(handles.result?.loading).toBe(true)
    expect(idsOf(handles.result)).toEqual([])

    bGate.resolve(listResponse([assetRow('b-1')]))
    await act(async () => {})
    expect(idsOf(handles.result)).toEqual(['b-1'])
    expect(handles.result?.loading).toBe(false)
    expect(handles.result?.errorKey).toBeNull()
  })

  it('P2-1: a stale page replacing a poll-touched entry of an ABANDONED key compensates THAT key (the verdict is restored in cache)', async () => {
    const k2Gate = deferred<Record<string, unknown>>()
    const revalGate = deferred<Record<string, unknown>>()
    const compGate = deferred<Record<string, unknown>>()
    const readoptGate = deferred<Record<string, unknown>>()
    let calls = 0
    const { handles, listCalls } = mountSwrHarness({
      list: (input) => {
        if (input.processing === 'failed') return k2Gate.promise
        calls += 1
        if (calls === 1) return listResponse([assetRow('a-1', 'processing'), assetRow('a-2')])
        if (calls === 2) return revalGate.promise
        if (calls === 3) return compGate.promise
        return readoptGate.promise
      },
    })
    await waitFor(() => expect(idsOf(handles.result)).toEqual(['a-1', 'a-2']))

    // A cache-hit revalidate hangs; a poll tick's write-back lands its fresh
    // per-asset verdict (terminal — the chain stops) without a bump.
    await act(async () => { void handles.result?.refresh() })
    expect(listCalls.length).toBe(2)
    act(() => { handles.result?.upsertAsset(assetRow('a-1', 'indexed') as never, { fromPoll: true }) })
    expect((handles.result?.assets[0]?.current as Record<string, unknown>).processing).toBe('indexed')

    // The user switches keys while K1's revalidate is still in flight: the
    // borrowed K2 read goes out (and hangs).
    await act(async () => { handles.result?.setFilters({ q: '', factSource: null, status: 'failed' }) })
    await act(async () => { await sleep(400) })
    expect(listCalls.some((input) => input.processing === 'failed')).toBe(true)

    // K1's PRE-POLL page lands for the abandoned key: it replaces the
    // poll-touched entry and would drop the verdict. The compensation must
    // re-read K1 ITSELF with K1's own dims — pre-fix it rode the current-key
    // timer, re-read K2 instead (joining the hanging borrow read) and K1's
    // entry stayed stale until a coincidental revisit.
    revalGate.resolve(listResponse([assetRow('a-1', 'processing'), assetRow('a-2')]))
    await act(async () => { await sleep(20) })
    expect(listCalls.length).toBe(4)
    expect(listCalls[3]?.processing).toBeUndefined()

    // The compensation lands the post-poll truth; switching back to K1 then
    // adopts the CORRECTED entry the same frame (the re-adoption's own
    // revalidate is still hanging — the verdict came from the compensation).
    compGate.resolve(listResponse([assetRow('a-1', 'indexed'), assetRow('a-2')]))
    await act(async () => {})
    await act(async () => { handles.result?.setFilters({ q: '', factSource: null, status: 'all' }) })
    await act(async () => { await sleep(400) })
    expect(idsOf(handles.result)).toEqual(['a-1', 'a-2'])
    expect((handles.result?.assets[0]?.current as Record<string, unknown>).processing).toBe('indexed')

    readoptGate.resolve(listResponse([assetRow('a-1', 'indexed'), assetRow('a-2')]))
    await act(async () => {})
    expect((handles.result?.assets[0]?.current as Record<string, unknown>).processing).toBe('indexed')
    // The late K2 borrow answer lands too — it belongs to the abandoned key
    // now and must not disturb the adopted view.
    k2Gate.resolve(listResponse([assetRow('f-1', 'failed')]))
    await act(async () => {})
    expect(idsOf(handles.result)).toEqual(['a-1', 'a-2'])
  })

  it('P2-2: an error banner left by a failed key does not survive the switch back to a cached key', async () => {
    const down = () => Object.assign(new Error('down'), { code: 'pc_service_unavailable' })
    const { handles } = mountSwrHarness({
      list: (input) => {
        if (input.processing === 'failed') return Promise.reject(down())
        if (input.cursor) return Promise.reject(down())
        return listResponse([assetRow('a-1'), assetRow('a-2')], 'cursor-1')
      },
    })
    await waitFor(() => expect(idsOf(handles.result)).toEqual(['a-1', 'a-2']))

    // The 全部 key's page-2 read fails: the banner shows, the rows stay.
    await act(async () => { await handles.result?.loadMore() })
    expect(handles.result?.errorKey).not.toBeNull()
    expect(idsOf(handles.result)).toEqual(['a-1', 'a-2'])

    // Switch to the failed key: its borrow read fails too — rows kept, the
    // pill shows, and the page-level banner from K1 is untouched (background
    // failures never touch errorKey).
    await act(async () => { handles.result?.setFilters({ q: '', factSource: null, status: 'failed' }) })
    await act(async () => { await sleep(400) })
    await act(async () => {})
    expect(handles.result?.isDegraded).toBe(true)
    expect(handles.result?.staleError).not.toBeNull()
    expect(handles.result?.errorKey).not.toBeNull()

    // Back to the cached 全部 key: the banner must retire WITH the key move
    // (pre-fix it survived the adoption and shadowed the restored rows).
    await act(async () => { handles.result?.setFilters({ q: '', factSource: null, status: 'all' }) })
    expect(idsOf(handles.result)).toEqual(['a-1', 'a-2'])
    expect(handles.result?.isDegraded).toBe(false)
    expect(handles.result?.errorKey).toBeNull()
  })

  it('P2-3: a discard landing after unmount re-arms no compensation wire', async () => {
    const staleGate = deferred<Record<string, unknown>>()
    const postWriteGate = deferred<Record<string, unknown>>()
    let calls = 0
    const { handles, listCalls } = mountSwrHarness({
      list: () => {
        calls += 1
        if (calls === 1) return listResponse([assetRow('a-1'), assetRow('a-2')])
        if (calls === 2) return staleGate.promise
        return postWriteGate.promise
      },
    })
    await waitFor(() => expect(idsOf(handles.result)).toEqual(['a-1', 'a-2']))

    // A reconcile read goes out and hangs; a write supersedes it (epoch bump)
    // and its own coalesced read goes out on the newer stamp…
    await act(async () => { void handles.result?.refresh() })
    expect(listCalls.length).toBe(2)
    act(() => { handles.result?.upsertAsset(assetRow('new-1') as never) })
    await act(async () => { await sleep(20) })
    expect(listCalls.length).toBe(3)

    // …and SETTLES before the pane unmounts (so the compensation's stamp has
    // no in-flight twin to dedup-join).
    postWriteGate.resolve(listResponse([assetRow('a-1'), assetRow('a-2'), assetRow('new-1')]))
    await act(async () => {})

    // The pane unmounts; the superseded (pre-write) read then lands STALE —
    // its discard self-heal schedules a fresh compensation timer AFTER
    // unmount, which must not fire a wire for the dead component. (Pre-fix
    // it did: the timer callback checks nothing and re-reads the key.)
    cleanup()
    staleGate.resolve(listResponse([assetRow('a-1'), assetRow('a-2')]))
    await act(async () => { await sleep(20) })
    expect(listCalls.length).toBe(3)
  })

  it('P2-3: the trash first-load compensation stays gated after unmount (no post-death wire)', async () => {
    const trashGate = deferred<Record<string, unknown>>()
    let trashCalls = 0
    const { handles } = mountSwrHarness({
      list: (input) => {
        if (input.view === 'trash') {
          trashCalls += 1
          if (trashCalls === 1) return trashGate.promise
          return listResponse([assetRow('t-1')])
        }
        return listResponse([assetRow('a-1')])
      },
    })
    await waitFor(() => expect(idsOf(handles.result)).toEqual(['a-1']))
    await act(async () => { handles.result?.setView('trash') })
    await act(async () => { await sleep(20) })
    expect(handles.result?.trashLoading).toBe(true)

    // The pane unmounts with the first trash read still in flight; the
    // account reset then alienates it, and its landing must NOT re-arm the
    // compensation (pre-fix it fired one refreshTrash for the dead pane).
    cleanup()
    act(() => { resetProjectContextListCaches() })
    trashGate.resolve(listResponse([assetRow('t-stale')]))
    await act(async () => { await sleep(20) })
    expect(trashCalls).toBe(1)
  })

  it('P2-4: a refresh that JOINS the in-flight read does not reset validatingSince (one continuous clock)', async () => {
    const refreshGate = deferred<Record<string, unknown>>()
    let calls = 0
    const { handles, listCalls } = mountSwrHarness({
      list: () => {
        calls += 1
        if (calls === 1) return listResponse([assetRow('a-1'), assetRow('a-2')])
        return refreshGate.promise
      },
    })
    await waitFor(() => expect(idsOf(handles.result)).toEqual(['a-1', 'a-2']))

    // The first refresh reconciles in the background and hangs…
    await act(async () => { void handles.result?.refresh() })
    expect(listCalls.length).toBe(2)
    const since1 = handles.result?.validatingSince
    expect(typeof since1).toBe('number')
    await act(async () => { await sleep(20) })

    // …the second refresh (no write in between → SAME stamp) joins the
    // in-flight read: it re-owns the face but must not restart its clock.
    // Pre-fix beginValidating stamped a fresh Date.now() and the progress
    // line's >300ms decision restarted mid-read.
    await act(async () => { void handles.result?.refresh() })
    expect(listCalls.length).toBe(2) // the join — no second wire call
    expect(handles.result?.isValidating).toBe(true)
    expect(handles.result?.validatingSince).toBe(since1)

    refreshGate.resolve(listResponse([assetRow('a-1'), assetRow('a-2')]))
    await act(async () => {})
    expect(handles.result?.isValidating).toBe(false)
    expect(handles.result?.validatingSince).toBeNull()
  })
})
