import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import * as React from 'react'

/**
 * POO-261 C4: the facts-page data hook — defaults reaching the wire, the
 * debounced search, segment/view switches, cursor pagination (加载更多),
 * the manual refresh, and the active-view light poll (archived/trash stay
 * quiet; the poll gives up after repeated failures).
 * POO-368 U4: the module-level SWR cache survives unmounts by design, so
 * every case resets it first (each case below assumes a cold cache).
 */

GlobalRegistrator.register()

const { cleanup, render, act, waitFor } = await import('@testing-library/react')
const { createElement } = await import('react')
const { useProjectFacts, PC_FACTS_POLL_MS, __resetProjectFactsCacheForTests } = await import('../useProjectFacts')

const SCOPE = { workspaceId: 'ws-facts', productSpaceId: 'ps-1', projectId: 'pj-1' }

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

function assetItem(id: string) {
  return {
    kind: 'asset' as const,
    asset: { id, name: `File ${id}`, uploaderUserId: 'user-a', uploaderDisplayName: 'Alice' },
    markedByName: 'Alice',
    markedAt: '2026-01-03T00:00:00.000Z',
  }
}

interface FactsHarness {
  listCalls: Array<Record<string, unknown>>
  failuresLeft: number
  calls: number
}

function mountFactsHarness(options: Partial<FactsHarness & { /** Full-control wire: when given, it answers INSTEAD of the default script (after the call is counted). */ wire: (input: Record<string, unknown>) => Promise<Record<string, unknown>> }> = {}, hookOverrides: Partial<{ enabled: boolean; initialView: 'active' | 'archived' | 'trash'; initialKind: 'all' | 'entries' | 'files' }> = {}) {
  const firstPage = { items: [entryItem('e-1'), assetItem('f-1')], nextCursor: 'cursor-1' }
  const secondPage = { items: [entryItem('e-2')] }
  const wire = 'wire' in options ? options.wire : undefined
  const harness: FactsHarness = {
    listCalls: [],
    failuresLeft: 0,
    calls: 0,
    ...options,
  }
  const handles: { result: ReturnType<typeof useProjectFacts> | null } = { result: null }
  function FactsHarness() {
    // The scope object must be STABLE across renders — the hook guards its
    // responses against scope identity, exactly like the memoized projectScope
    // the real pane passes in.
    handles.result = useProjectFacts({
      scope: SCOPE,
      enabled: hookOverrides.enabled ?? true,
      active: true,
      ...(hookOverrides.initialView !== undefined ? { initialView: hookOverrides.initialView } : {}),
      ...(hookOverrides.initialKind !== undefined ? { initialKind: hookOverrides.initialKind } : {}),
    })
    return null
  }
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      // The wire answers by REQUEST SHAPE, not call order: a cursorless call
      // is page 1, a cursor call is the next page (what the admin does).
      pcListFacts: async (input: Record<string, unknown>) => {
        harness.listCalls.push(input)
        harness.calls += 1
        if (wire) return wire(input)
        if (harness.failuresLeft > 0) {
          harness.failuresLeft -= 1
          throw Object.assign(new Error('down'), { code: 'pc_service_unavailable' })
        }
        return input.cursor ? secondPage : firstPage
      },
    },
  })
  render(createElement(FactsHarness))
  return { handles, harness, firstPage, secondPage }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

beforeEach(() => {
  __resetProjectFactsCacheForTests()
})

afterEach(cleanup)

describe('useProjectFacts (POO-261 C4)', () => {
  it('fetches page 1 with the scope and defaults, and loadMore rides the cursor', async () => {
    const { handles, harness } = mountFactsHarness()

    await waitFor(() => expect(handles.result?.items.length).toBe(2))
    expect(harness.listCalls[0]).toMatchObject({
      workspaceId: 'ws-facts',
      productSpaceId: 'ps-1',
      projectId: 'pj-1',
      view: 'active',
      kind: 'all',
      limit: 50,
    })
    expect(handles.result?.hasMore).toBe(true)

    // 加载更多: the retained cursor reaches the wire and rows APPEND.
    await act(async () => { await handles.result?.loadMore() })
    expect(harness.listCalls[1]).toMatchObject({ cursor: 'cursor-1', view: 'active', kind: 'all' })
    expect(handles.result?.items.map((item) => (item.kind === 'entry' ? item.entry.id : item.asset.id))).toEqual(['e-1', 'f-1', 'e-2'])
    // The last page answers no nextCursor — the entry folds away.
    expect(handles.result?.hasMore).toBe(false)
  })

  it('the segment filter re-queries without a cursor, and the search is debounced', async () => {
    const { handles, harness } = mountFactsHarness()
    await waitFor(() => expect(handles.result?.items.length).toBe(2))
    const baseline = harness.listCalls.length

    handles.result?.setKind('entries')
    await waitFor(() => expect(harness.listCalls.length).toBe(baseline + 1))
    expect(harness.listCalls.at(-1)).toMatchObject({ kind: 'entries' })
    expect(harness.listCalls.at(-1)?.cursor).toBeUndefined()

    // Typing does NOT hit the wire immediately — the 300ms debounce gates it.
    act(() => { handles.result?.setQ('需求') })
    await sleep(80)
    expect(harness.listCalls.length).toBe(baseline + 1)
    await sleep(400)
    expect(harness.listCalls.length).toBeGreaterThan(baseline + 1)
    expect(harness.listCalls.at(-1)).toMatchObject({ q: '需求', kind: 'entries' })
  })

  it('the trash view drops the segment filter entirely', async () => {
    const { handles, harness } = mountFactsHarness()
    await waitFor(() => expect(handles.result?.items.length).toBe(2))
    const baseline = harness.listCalls.length

    handles.result?.setView('trash')
    await waitFor(() => expect(harness.listCalls.length).toBe(baseline + 1))
    expect(harness.listCalls.at(-1)).toMatchObject({ view: 'trash' })
    expect(harness.listCalls.at(-1)?.kind).toBeUndefined()
  })

  it('refresh re-fetches the current page', async () => {
    const { handles, harness } = mountFactsHarness()
    await waitFor(() => expect(handles.result?.items.length).toBe(2))
    const baseline = harness.listCalls.length

    await act(async () => { await handles.result?.refresh() })
    expect(harness.listCalls.length).toBe(baseline + 1)
    expect(harness.listCalls.at(-1)).toMatchObject({ view: 'active', kind: 'all' })
  })

  it('the active view light-polls; a list failure keeps the previous page visible', async () => {
    jest.useFakeTimers()
    try {
      const { handles, harness } = mountFactsHarness()
      await act(async () => {})
      expect(handles.result?.items.length).toBe(2)
      const baseline = harness.listCalls.length

      // One poll tick quietly re-fetches the same filters.
      await act(async () => { jest.advanceTimersByTime(PC_FACTS_POLL_MS) })
      expect(harness.listCalls.length).toBe(baseline + 1)
      expect(harness.listCalls.at(-1)).toMatchObject({ view: 'active', kind: 'all' })
      // The quiet tick never blanks the loaded rows.
      expect(handles.result?.items.length).toBe(2)
      expect(handles.result?.errorKey).toBeNull()

      // The poll budget: three consecutive failed ticks stop the interval —
      // advancing further adds no calls (the surfaced state is the last good
      // page, the error banner stays silent). Each period advances one tick
      // and drains its rejection, matching the real 15s cadence.
      harness.failuresLeft = 99
      for (let i = 0; i < 3; i += 1) {
        await act(async () => { jest.advanceTimersByTime(PC_FACTS_POLL_MS) })
        await act(async () => {})
      }
      expect(harness.listCalls.length).toBe(baseline + 4)
      expect(handles.result?.items.length).toBe(2)
      await act(async () => { jest.advanceTimersByTime(PC_FACTS_POLL_MS * 5) })
      await act(async () => {})
      expect(harness.listCalls.length).toBe(baseline + 4)
      // POO-261 review fix (F11-5): the stall is SURFACED, and a manual
      // refresh clears the banner and RE-ARMS the poll.
      // POO-383 U5: the stall banner classifies the ACTUAL failure
      // (the harness throws pc_service_unavailable → the class copy).
      expect(handles.result?.errorKey).toBe('projectContext.failure.serviceUnavailable.message')
      harness.failuresLeft = 0
      await act(async () => { await handles.result?.refresh() })
      await act(async () => {})
      expect(handles.result?.errorKey).toBeNull()
      const recharged = harness.listCalls.length
      await act(async () => { jest.advanceTimersByTime(PC_FACTS_POLL_MS) })
      await act(async () => {})
      expect(harness.listCalls.length).toBe(recharged + 1)
    } finally {
      jest.useRealTimers()
    }
  })

  it('a multi-page list (page>1 loaded) skips the truncating poll tick; a refresh re-enables it (F9)', async () => {
    jest.useFakeTimers()
    try {
      const { handles, harness } = mountFactsHarness()
      await act(async () => {})
      expect(handles.result?.items.length).toBe(2)
      await act(async () => { await handles.result?.loadMore() })
      expect(handles.result?.items.length).toBe(3)
      const baseline = harness.listCalls.length

      // A quiet whole-list tick would truncate back to page 1 — it skips.
      await act(async () => { jest.advanceTimersByTime(PC_FACTS_POLL_MS) })
      await act(async () => {})
      expect(harness.listCalls.length).toBe(baseline)
      expect(handles.result?.items.length).toBe(3)

      // A deliberate refresh re-reads page 1 — the poll ticks again.
      await act(async () => { await handles.result?.refresh() })
      await act(async () => {})
      expect(handles.result?.items.length).toBe(2)
      const afterRefresh = harness.listCalls.length
      await act(async () => { jest.advanceTimersByTime(PC_FACTS_POLL_MS) })
      await act(async () => {})
      expect(harness.listCalls.length).toBe(afterRefresh + 1)
    } finally {
      jest.useRealTimers()
    }
  })

  it('enabled=false keeps the hook idle (POO-328 D3: the merged library idles it under 文件/事实源文件); enabling fetches', async () => {
    const { handles, harness } = mountFactsHarness({}, { enabled: false })
    await act(async () => { await sleep(60) })
    expect(harness.listCalls).toHaveLength(0)
    expect(handles.result?.items).toEqual([])

    // Re-enablement re-syncs page 1 (the merged library flips the switch when
    // the type filter needs entries again).
    handles.result?.setQ('noop')
    await act(async () => { await sleep(400) })
    expect(harness.listCalls).toHaveLength(0)
  })

  it('initialView/initialKind seed the first fetch without a wasted default request (POO-328 D3/D7)', async () => {
    const { harness } = mountFactsHarness({}, { initialView: 'trash', initialKind: 'entries' })
    await act(async () => { await sleep(60) })
    expect(harness.listCalls).toHaveLength(1)
    expect(harness.listCalls[0]).toMatchObject({ view: 'trash' })
    expect(harness.listCalls[0]?.kind).toBeUndefined()
  })

  it('the archived view does not poll', async () => {
    jest.useFakeTimers()
    try {
      const { handles, harness } = mountFactsHarness()
      await act(async () => {})
      expect(handles.result?.items.length).toBe(2)
      handles.result?.setView('archived')
      await act(async () => {})
      expect(harness.listCalls.at(-1)).toMatchObject({ view: 'archived' })
      const baseline = harness.listCalls.length

      await act(async () => { jest.advanceTimersByTime(PC_FACTS_POLL_MS * 3) })
      expect(harness.listCalls.length).toBe(baseline)
    } finally {
      jest.useRealTimers()
    }
  })

  it('P2-1 (FIX4): the light poll tick never flips isValidating/validatingSince (background reconciliations own that face)', async () => {
    jest.useFakeTimers()
    try {
      let initialAnswered = false
      const tickGate = deferred<Record<string, unknown>>()
      const page = { items: [entryItem('e-1')], nextCursor: null }
      const { handles, harness } = mountFactsHarness({
        wire: () => {
          if (!initialAnswered) {
            initialAnswered = true
            return Promise.resolve(page)
          }
          return tickGate.promise
        },
      })
      await act(async () => {})
      expect(handles.result?.items.length).toBe(1)

      // One poll tick fires while its wire read is hanging.
      await act(async () => { jest.advanceTimersByTime(PC_FACTS_POLL_MS) })
      expect(harness.listCalls.length).toBe(2)
      // The quiet tick must NOT strobe the revalidation face (the old code
      // latched validating=true for the tick's whole flight, every 15s).
      expect(handles.result?.isValidating).toBe(false)
      expect(handles.result?.validatingSince).toBeNull()

      tickGate.resolve(page)
      await act(async () => {})
      expect(handles.result?.isValidating).toBe(false)
      expect(handles.result?.validatingSince).toBeNull()
    } finally {
      jest.useRealTimers()
    }
  })
})
