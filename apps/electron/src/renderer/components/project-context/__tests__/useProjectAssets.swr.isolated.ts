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
}

function mountSwrHarness(options: AssetsSwrHarnessOptions = {}, scopeHolder: { current: HarnessScope } = { current: SCOPE }) {
  const capsCalls: number[] = []
  const listCalls: Array<Record<string, unknown>> = []
  const handles: {
    result: ReturnType<typeof useProjectAssets> | null
    setScope: (scope: HarnessScope) => void
  } = { result: null, setScope: () => {} }
  function SwrHarness() {
    const [, setBump] = React.useState(0)
    handles.setScope = (next) => {
      scopeHolder.current = next
      setBump((b) => b + 1)
    }
    handles.result = useProjectAssets({
      scope: scopeHolder.current,
      enabled: true,
      active: true,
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
