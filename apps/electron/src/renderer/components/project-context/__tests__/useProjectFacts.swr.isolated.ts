import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import * as React from 'react'

/**
 * POO-368 U4 — rule 13 SWR contracts on useProjectFacts (facts page), the
 * same engine as the files hook: cache-hit same-frame rendering across
 * view/segment switches, identical-fingerprint discard (①) with stable row
 * references (⑨), degraded borrow + clear (⑤), empty-page caching (⑥),
 * failure keeps rows + retry pill (⑦), write-op refresh without a loading
 * state (⑧), scope wipe (⑪), and in-flight dedup (⑫). The module-level
 * cache is reset before every case.
 */

GlobalRegistrator.register()

const { cleanup, render, act, waitFor } = await import('@testing-library/react')
const { createElement } = await import('react')
const { useProjectFacts, __resetProjectFactsCacheForTests } = await import('../useProjectFacts')

const SCOPE = { workspaceId: 'ws-fs', productSpaceId: 'ps-1', projectId: 'pj-1' }
const SCOPE_OTHER = { workspaceId: 'ws-fs', productSpaceId: 'ps-2', projectId: 'pj-1' }
type HarnessScope = typeof SCOPE | typeof SCOPE_OTHER | null

function entrySummary(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    title: `Entry ${id}`,
    bodyPreview: `preview ${id}`,
    source: null,
    sourceNotice: null,
    status: 'active',
    revision: 1,
    version: 1,
    createdById: 'user-a',
    createdByName: 'Alice',
    createdAt: '2026-01-01T00:00:00.000Z',
    lastEditedById: 'user-a',
    lastEditedByName: 'Alice',
    lastEditedAt: '2026-01-02T00:00:00.000Z',
    archivedAt: null,
    archivedById: null,
    archivedByName: null,
    trashedAt: null,
    trashExpiresAt: null,
    deletedById: null,
    deletedByName: null,
    ...overrides,
  }
}

function entryItem(id: string, overrides: Record<string, unknown> = {}) {
  return { kind: 'entry' as const, entry: entrySummary(id, overrides) }
}

function factsResponse(items: unknown[], nextCursor?: string) {
  return { items, ...(nextCursor ? { nextCursor } : {}) }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

interface FactsSwrHarnessOptions {
  /** Answers list calls (by request shape, like the wire does). */
  list?: (input: Record<string, unknown>) => Promise<Record<string, unknown>> | Record<string, unknown>
}

function mountFactsSwrHarness(options: FactsSwrHarnessOptions = {}, scopeHolder: { current: HarnessScope } = { current: SCOPE }) {
  const listCalls: Array<Record<string, unknown>> = []
  const handles: {
    result: ReturnType<typeof useProjectFacts> | null
    setScope: (scope: HarnessScope) => void
  } = { result: null, setScope: () => {} }
  function FactsSwrHarness() {
    const [, setBump] = React.useState(0)
    handles.setScope = (next) => {
      scopeHolder.current = next
      setBump((b) => b + 1)
    }
    handles.result = useProjectFacts({
      scope: scopeHolder.current,
      enabled: true,
      active: true,
    })
    return null
  }
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      pcListFacts: async (input: Record<string, unknown>) => {
        listCalls.push(input)
        if (!options.list) {
          // Default script: active/all holds e-1/e-2, archived holds ar-1.
          if (input.view === 'archived') return factsResponse([entryItem('ar-1')])
          return factsResponse([entryItem('e-1'), entryItem('e-2')], 'cursor-1')
        }
        return options.list(input)
      },
    },
  })
  render(createElement(FactsSwrHarness))
  return { handles, listCalls }
}

const idsOf = (result: ReturnType<typeof useProjectFacts> | null) => (result?.items ?? []).map((item) => (item.kind === 'entry' ? item.entry.id : item.asset.id))
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

beforeEach(() => {
  __resetProjectFactsCacheForTests()
})

afterEach(cleanup)

describe('useProjectFacts SWR contracts (POO-368 U4 / rule 13)', () => {
  it('a cache hit renders the cached rows the same frame across a view switch (active↔archived)', async () => {
    const archivedGate = deferred<Record<string, unknown>>()
    const { handles, listCalls } = mountFactsSwrHarness({
      list: (input) => (input.view === 'archived' ? archivedGate.promise : factsResponse([entryItem('e-1'), entryItem('e-2')], 'cursor-1')),
    })
    await waitFor(() => expect(idsOf(handles.result)).toEqual(['e-1', 'e-2']))

    // Visit archived first: borrow → the real rows replace.
    archivedGate.resolve(factsResponse([entryItem('ar-1')]))
    await act(async () => { handles.result?.setView('archived') })
    await act(async () => {})
    expect(idsOf(handles.result)).toEqual(['ar-1'])

    // Back to active: the cached page renders SYNCHRONOUSLY (pre-paint).
    const activeCallsBefore = listCalls.filter((input) => input.view === 'active').length
    await act(async () => { handles.result?.setView('active') })
    expect(idsOf(handles.result)).toEqual(['e-1', 'e-2'])
    expect(handles.result?.isDegraded).toBe(false)
    expect(handles.result?.loading).toBe(false)
    // The hit revalidates quietly, and the identical answer replaces nothing ①.
    await act(async () => { await sleep(10) })
    expect(listCalls.filter((input) => input.view === 'active').length).toBe(activeCallsBefore + 1)
    expect(idsOf(handles.result)).toEqual(['e-1', 'e-2'])
  })

  it('contract ①/⑨: an identical fingerprint is dropped; a real change swaps only the changed row', async () => {
    let bump = 0
    const { handles } = mountFactsSwrHarness({
      list: () => {
        bump += 1
        if (bump <= 1) return factsResponse([entryItem('e-1'), entryItem('e-2')])
        if (bump === 2) return factsResponse([entryItem('e-1'), entryItem('e-2')]) // equal content, fresh objects
        return factsResponse([entryItem('e-1'), entryItem('e-2', { title: 'Entry e-2 (edited)' })])
      },
    })
    await waitFor(() => expect(idsOf(handles.result)).toEqual(['e-1', 'e-2']))
    const ref1 = handles.result?.items[0]
    const ref2 = handles.result?.items[1]

    // Equal content: dropped wholesale — references stay put.
    await act(async () => { await handles.result?.refresh() })
    expect(handles.result?.items[0]).toBe(ref1)
    expect(handles.result?.items[1]).toBe(ref2)
    expect(handles.result?.staleError).toBeNull()

    // A real edit: only the edited row gets a new reference.
    await act(async () => { await handles.result?.refresh() })
    expect(handles.result?.items[0]).toBe(ref1)
    expect(handles.result?.items[1]).not.toBe(ref2)
    expect(handles.result?.items[1]?.kind === 'entry' && handles.result.items[1].entry.title).toBe('Entry e-2 (edited)')
  })

  it('contract ⑤: an uncached segment borrows the previous rows (degraded) and clears on arrival', async () => {
    const entriesGate = deferred<Record<string, unknown>>()
    const { handles } = mountFactsSwrHarness({
      list: (input) => (input.kind === 'entries' ? entriesGate.promise : factsResponse([entryItem('e-1'), entryItem('e-2')])),
    })
    await waitFor(() => expect(idsOf(handles.result)).toEqual(['e-1', 'e-2']))

    await act(async () => { handles.result?.setKind('entries') })
    expect(idsOf(handles.result)).toEqual(['e-1', 'e-2'])
    expect(handles.result?.isDegraded).toBe(true)
    expect(handles.result?.loading).toBe(false)
    expect(handles.result?.isValidating).toBe(true)
    expect(typeof handles.result?.validatingSince).toBe('number')

    entriesGate.resolve(factsResponse([entryItem('en-1')]))
    await act(async () => {})
    expect(idsOf(handles.result)).toEqual(['en-1'])
    expect(handles.result?.isDegraded).toBe(false)
    expect(handles.result?.isValidating).toBe(false)
    expect(handles.result?.validatingSince).toBeNull()
  })

  it('contract ⑥/⑫: an empty segment caches; rapid back-and-forth shares the in-flight promise', async () => {
    const filesGate = deferred<Record<string, unknown>>()
    const { handles, listCalls } = mountFactsSwrHarness({
      list: (input) => (input.kind === 'files' ? filesGate.promise : factsResponse([entryItem('e-1'), entryItem('e-2')])),
    })
    await waitFor(() => expect(idsOf(handles.result)).toEqual(['e-1', 'e-2']))
    const filesCalls = () => listCalls.filter((input) => input.kind === 'files').length

    // → files (in flight, will answer EMPTY) → all (cached hit) → files again.
    await act(async () => { handles.result?.setKind('files') })
    expect(filesCalls()).toBe(1)
    filesGate.resolve(factsResponse([]))
    await act(async () => {})
    expect(idsOf(handles.result)).toEqual([])

    await act(async () => { handles.result?.setKind('all') })
    await act(async () => {})
    expect(idsOf(handles.result)).toEqual(['e-1', 'e-2'])

    await act(async () => { handles.result?.setKind('files') })
    // ⑥: the cached EMPTY page renders the same frame — ⑫: only the quiet
    // revalidate is issued, never a duplicate of the settled call.
    expect(idsOf(handles.result)).toEqual([])
    expect(handles.result?.isDegraded).toBe(false)
    expect(filesCalls()).toBe(2)
  })

  it('contract ⑦: a failure with rows on screen keeps them and exposes staleError.retry; ⑧ keeps refresh quiet', async () => {
    let failNext = false
    const { handles } = mountFactsSwrHarness({
      list: () => {
        if (failNext) throw Object.assign(new Error('down'), { code: 'pc_service_unavailable' })
        return factsResponse([entryItem('e-1'), entryItem('e-2')])
      },
    })
    await waitFor(() => expect(idsOf(handles.result)).toEqual(['e-1', 'e-2']))

    // ⑧: a write-op refresh (rows on screen) reconciles in the background —
    // the loading face never appears, the failure keeps the rows + pill.
    failNext = true
    await act(async () => { await handles.result?.refresh() })
    expect(idsOf(handles.result)).toEqual(['e-1', 'e-2'])
    expect(handles.result?.errorKey).toBeNull()
    expect(handles.result?.loading).toBe(false)
    expect(handles.result?.staleError).not.toBeNull()
    expect(typeof handles.result?.staleError?.retry).toBe('function')

    // The retry exit recovers and the pill clears.
    failNext = false
    await act(async () => { handles.result?.staleError?.retry() })
    await act(async () => {})
    expect(handles.result?.staleError).toBeNull()
    expect(idsOf(handles.result)).toEqual(['e-1', 'e-2'])
  })

  it('contract ⑪: switching the product space wipes the whole cache (the old key refetches)', async () => {
    const scopeHolder: { current: HarnessScope } = { current: SCOPE }
    const { handles, listCalls } = mountFactsSwrHarness({}, scopeHolder)
    await waitFor(() => expect(idsOf(handles.result)).toEqual(['e-1', 'e-2']))
    const psCalls = (ps: string) => listCalls.filter((input) => input.productSpaceId === ps).length
    expect(psCalls('ps-1')).toBe(1)

    await act(async () => { handles.setScope(SCOPE_OTHER) })
    await waitFor(() => expect(psCalls('ps-2')).toBe(1))
    await act(async () => {})

    // Back to ps-1: the cache was wiped by the ps change — the wire is hit again.
    await act(async () => { handles.setScope(SCOPE) })
    await act(async () => { await sleep(20) })
    expect(psCalls('ps-1')).toBe(2)
    expect(psCalls('ps-2')).toBe(1)
    await waitFor(() => expect(idsOf(handles.result)).toEqual(['e-1', 'e-2']))
  })
})

/* ───────────────────────────────────────────────────────────────────────────
 * POO-368 FIX4 — facts-side isomorphic regressions (U4 review P0-1 / P1-3).
 * The facts family re-syncs its writes THROUGH refresh (no local fold), so
 * a write-op refresh bumps the mutation epoch: the second write's refresh is
 * its own wire read and the first's in-flight answer cannot revert it.
 * ─────────────────────────────────────────────────────────────────────────── */

describe('useProjectFacts FIX4 regressions (POO-368 U4 review P0-1 / P1-3)', () => {
  it('P0-1: a second write-op refresh never joins (nor gets reverted by) the first one\'s in-flight answer', async () => {
    const firstGate = deferred<Record<string, unknown>>()
    const secondGate = deferred<Record<string, unknown>>()
    let calls = 0
    const { handles, listCalls } = mountFactsSwrHarness({
      list: () => {
        calls += 1
        if (calls === 1) return factsResponse([entryItem('e-1'), entryItem('e-2')])
        if (calls === 2) return firstGate.promise // write #1's re-sync
        return secondGate.promise // write #2's own fresh read
      },
    })
    await waitFor(() => expect(idsOf(handles.result)).toEqual(['e-1', 'e-2']))

    // Write #1 lands server-side; the pane re-syncs (the read hangs —
    // fire-and-forget: the refresh promise must not be awaited inside act).
    await act(async () => { void handles.result?.refresh() })
    expect(listCalls.length).toBe(2)

    // Write #2 lands; its re-sync must be its OWN wire read — the old dedup
    // joined write #1's still-in-flight page here (no second call, and that
    // page then wiped write #2's effect).
    await act(async () => { void handles.result?.refresh() })
    await act(async () => { await sleep(10) })
    expect(listCalls.length).toBe(3)

    // The stale post-write-#1 answer lands first: discarded (older epoch).
    firstGate.resolve(factsResponse([entryItem('e-1'), entryItem('e-2', { title: 'Entry e-2 (v2)' })]))
    await act(async () => {})
    // The post-write-#2 answer confirms the latest state.
    secondGate.resolve(factsResponse([entryItem('e-1'), entryItem('e-2', { title: 'Entry e-2 (v3)' })]))
    await act(async () => {})
    const last = handles.result?.items[1]
    expect(last && last.kind === 'entry' && last.entry.title).toBe('Entry e-2 (v3)')
    expect(idsOf(handles.result)).toEqual(['e-1', 'e-2'])
  })

  it('P1-3: a load-more in flight across a view switch never lands in the new view (display or cache)', async () => {
    const cursorGate = deferred<Record<string, unknown>>()
    const archivedGate = deferred<Record<string, unknown>>()
    const { handles } = mountFactsSwrHarness({
      list: (input) => {
        if (input.view === 'archived') return archivedGate.promise
        if (input.cursor) return cursorGate.promise
        return factsResponse([entryItem('e-1'), entryItem('e-2')], 'cursor-1')
      },
    })
    await waitFor(() => expect(idsOf(handles.result)).toEqual(['e-1', 'e-2']))

    await act(async () => { void handles.result?.loadMore() })
    expect(handles.result?.loadingMore).toBe(true)
    // The user switches views while the page-2 read is in flight.
    await act(async () => { handles.result?.setView('archived') })
    cursorGate.resolve(factsResponse([entryItem('e-3')]))
    await act(async () => {})
    // The abandoned page-2 never merges into the borrowed display…
    expect(idsOf(handles.result)).toEqual(['e-1', 'e-2'])
    // …and the archived key's cache is unpolluted: its own answer replaces.
    archivedGate.resolve(factsResponse([entryItem('ar-1')]))
    await act(async () => {})
    expect(idsOf(handles.result)).toEqual(['ar-1'])
    expect(handles.result?.loadingMore).toBe(false)
  })
})

/* ───────────────────────────────────────────────────────────────────────────
 * POO-368 FIX7 — 定点复核 F-A / F-C / F-H 回归（facts 侧）。F-A 把族级
 * mutation epoch 改为按 key 记账 + 族级 generation：跨实例（不同 key）的
 * refresh 互不再作废对方的读；F-C 给 facts loadMore 的合并补代数守卫；
 * F-H 清 validating 加归属校验。每条用例在修复前的实现上按场景复现红。
 * ─────────────────────────────────────────────────────────────────────────── */

describe('useProjectFacts FIX7 regressions (定点复核 F-A / F-C / F-H)', () => {
  it('F-A: two hook instances refreshing back-to-back never invalidate each other (per-key epochs)', async () => {
    const activeGate2 = deferred<Record<string, unknown>>()
    const trashGate2 = deferred<Record<string, unknown>>()
    let activeCalls = 0
    let trashCalls = 0
    const handles: { a: ReturnType<typeof useProjectFacts> | null; b: ReturnType<typeof useProjectFacts> | null } = { a: null, b: null }
    function DualFactsHarness() {
      // The ProjectFactsTrashSection chain: the main facts instance (active
      // view) plus a second instance seeded straight into the trash view.
      handles.a = useProjectFacts({ scope: SCOPE, enabled: true, active: true })
      handles.b = useProjectFacts({ scope: SCOPE, enabled: true, active: true, initialView: 'trash' })
      return null
    }
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        pcListFacts: async (input: Record<string, unknown>) => {
          if (input.view === 'trash') {
            trashCalls += 1
            if (trashCalls === 1) return factsResponse([entryItem('t-1')])
            return trashGate2.promise
          }
          activeCalls += 1
          if (activeCalls === 1) return factsResponse([entryItem('e-1')])
          return activeGate2.promise
        },
      },
    })
    render(createElement(DualFactsHarness))
    await waitFor(() => expect(idsOf(handles.a)).toEqual(['e-1']))
    await waitFor(() => expect(idsOf(handles.b)).toEqual(['t-1']))

    // Back-to-back refreshes from the two instances (the restore/refresh
    // chain): each bumps ONLY its own key's epoch post-fix.
    await act(async () => { void handles.a?.refresh() })
    await act(async () => { void handles.b?.refresh() })
    await act(async () => { await sleep(10) })

    // Instance A's read lands first: pre-fix the family-level bump of B's
    // refresh discarded it wholesale (the second refresh blanked the first's
    // read). It must apply.
    activeGate2.resolve(factsResponse([entryItem('e-1'), entryItem('e-2')]))
    await act(async () => {})
    expect(idsOf(handles.a)).toEqual(['e-1', 'e-2'])

    // And the second instance's read lands as well — neither falls through.
    trashGate2.resolve(factsResponse([entryItem('t-1'), entryItem('t-2')]))
    await act(async () => {})
    expect(idsOf(handles.b)).toEqual(['t-1', 't-2'])
    expect(activeCalls).toBe(2)
    expect(trashCalls).toBe(2)
  })

  it('F-C: a load-more in flight across a refresh never resurrects the rows the refresh dropped', async () => {
    const cursorGate = deferred<Record<string, unknown>>()
    const refreshGate = deferred<Record<string, unknown>>()
    let refreshArmed = false
    const { handles } = mountFactsSwrHarness({
      list: (input) => {
        if (input.cursor) return cursorGate.promise
        if (refreshArmed) return refreshGate.promise
        return factsResponse([entryItem('e-1'), entryItem('e-2')], 'cursor-1')
      },
    })
    await waitFor(() => expect(idsOf(handles.result)).toEqual(['e-1', 'e-2']))

    await act(async () => { void handles.result?.loadMore() })
    expect(handles.result?.loadingMore).toBe(true)
    // A deliberate refresh (the archive re-sync) goes out and truncates page
    // 1: e-2 is archived away.
    refreshArmed = true
    await act(async () => { void handles.result?.refresh() })
    refreshGate.resolve(factsResponse([entryItem('e-1')]))
    await act(async () => {})
    expect(idsOf(handles.result)).toEqual(['e-1'])

    // The stale page-2 snapshot lands: dropped (older key epoch) — e-2 stays
    // gone instead of being resurrected by the merge.
    cursorGate.resolve(factsResponse([entryItem('e-2')]))
    await act(async () => {})
    expect(idsOf(handles.result)).toEqual(['e-1'])
    expect(handles.result?.loadingMore).toBe(false)
  })

  it('F-H: a superseded refresh landing keeps the newer read\'s progress line (owned clears)', async () => {
    const firstGate = deferred<Record<string, unknown>>()
    const secondGate = deferred<Record<string, unknown>>()
    let calls = 0
    const { handles } = mountFactsSwrHarness({
      list: () => {
        calls += 1
        if (calls === 1) return factsResponse([entryItem('e-1'), entryItem('e-2')])
        if (calls === 2) return firstGate.promise
        return secondGate.promise
      },
    })
    await waitFor(() => expect(idsOf(handles.result)).toEqual(['e-1', 'e-2']))

    // Two write-op refreshes back-to-back: the face belongs to the SECOND
    // read (each refresh bumps its key's epoch, each read is its own).
    await act(async () => { void handles.result?.refresh() })
    await act(async () => { void handles.result?.refresh() })
    await act(async () => { await sleep(10) })
    expect(handles.result?.isValidating).toBe(true)
    const since = handles.result?.validatingSince
    expect(typeof since).toBe('number')

    // The superseded first read lands: discarded (older epoch) and it must
    // NOT clear the newer read's face.
    firstGate.resolve(factsResponse([entryItem('e-1'), entryItem('e-2', { title: 'Entry e-2 (v1)' })]))
    await act(async () => {})
    expect(handles.result?.isValidating).toBe(true)
    expect(handles.result?.validatingSince).toBe(since)

    // The owning read lands: the face clears.
    secondGate.resolve(factsResponse([entryItem('e-1'), entryItem('e-2', { title: 'Entry e-2 (v2)' })]))
    await act(async () => {})
    expect(handles.result?.isValidating).toBe(false)
    expect(handles.result?.validatingSince).toBeNull()
  })
})

/* ───────────────────────────────────────────────────────────────────────────
 * POO-368 FIX8 — P2-7 收口：真实恢复链路的顺序变体。ProjectFactsTrashSection
 * 挂自己的 trash 实例（initialView 'trash'），其 refresh 先跑自身实例、再经
 * onEntryMutated 触发宿主合并列表的重同步 —— trash 实例先、host 后，与上方
 * F-A 用例的顺序相反。钉住恢复后两个列表都同步更新（hook 层；组件层真实链
 * 路归 U6/真机）。
 * ─────────────────────────────────────────────────────────────────────────── */

describe('useProjectFacts FIX8 regressions (P2-7: trash 实例先、host 后的恢复顺序)', () => {
  it('P2-7: the trash-first restore order (section refresh, then the host) updates BOTH lists', async () => {
    const activeGate2 = deferred<Record<string, unknown>>()
    const trashGate2 = deferred<Record<string, unknown>>()
    let activeCalls = 0
    let trashCalls = 0
    const handles: { a: ReturnType<typeof useProjectFacts> | null; b: ReturnType<typeof useProjectFacts> | null } = { a: null, b: null }
    function DualFactsHarness() {
      // The ProjectFactsTrashSection chain: the HOST's merged-list instance
      // (active view) plus the section's own instance seeded into trash.
      handles.a = useProjectFacts({ scope: SCOPE, enabled: true, active: true })
      handles.b = useProjectFacts({ scope: SCOPE, enabled: true, active: true, initialView: 'trash' })
      return null
    }
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        pcListFacts: async (input: Record<string, unknown>) => {
          if (input.view === 'trash') {
            trashCalls += 1
            if (trashCalls === 1) return factsResponse([entryItem('t-1')])
            return trashGate2.promise
          }
          activeCalls += 1
          if (activeCalls === 1) return factsResponse([entryItem('e-1')])
          return activeGate2.promise
        },
      },
    })
    render(createElement(DualFactsHarness))
    await waitFor(() => expect(idsOf(handles.a)).toEqual(['e-1']))
    await waitFor(() => expect(idsOf(handles.b)).toEqual(['t-1']))

    // The restore chain in REAL order: the SECTION's refresh first (its own
    // trash key bump + read), THEN the host's re-sync (its active key) — the
    // reverse of F-A's order. Per-key epochs keep the two independent.
    await act(async () => { void handles.b?.refresh() })
    await act(async () => { void handles.a?.refresh() })
    await act(async () => { await sleep(10) })

    // Both answers land — neither can revert nor blank the other.
    trashGate2.resolve(factsResponse([entryItem('t-1'), entryItem('t-2')]))
    await act(async () => {})
    expect(idsOf(handles.b)).toEqual(['t-1', 't-2'])
    activeGate2.resolve(factsResponse([entryItem('e-1'), entryItem('e-2')]))
    await act(async () => {})
    expect(idsOf(handles.a)).toEqual(['e-1', 'e-2'])
    expect(trashCalls).toBe(2)
    expect(activeCalls).toBe(2)
  })
})
