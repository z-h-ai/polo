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
