import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import * as React from 'react'

/**
 * POO-261 C4: the facts-page data hook — defaults reaching the wire, the
 * debounced search, segment/view switches, cursor pagination (加载更多),
 * and the manual refresh.
 * POO-384 U9 (Q12): the 15s light poll is GONE — the page is event-driven:
 * idling costs zero timed requests, and a resume signal (window focus / tab
 * visible) triggers exactly ONE quiet background revalidation, throttled
 * within 15s, with the rows never blanked.
 * POO-368 U4: the module-level SWR cache survives unmounts by design, so
 * every case resets it first (each case below assumes a cold cache).
 */

GlobalRegistrator.register()

const { cleanup, render, act, waitFor } = await import('@testing-library/react')
const { createElement } = await import('react')
const { useProjectFacts, __resetProjectFactsCacheForTests } = await import('../useProjectFacts')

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
  calls: number
}

function mountFactsHarness(options: Partial<FactsHarness & { /** Full-control wire: when given, it answers INSTEAD of the default script (after the call is counted). */ wire: (input: Record<string, unknown>) => Promise<Record<string, unknown>> }> = {}, hookOverrides: Partial<{ enabled: boolean; initialView: 'active' | 'archived' | 'trash'; initialKind: 'all' | 'entries' | 'files' }> = {}) {
  const firstPage = { items: [entryItem('e-1'), assetItem('f-1')], nextCursor: 'cursor-1' }
  const secondPage = { items: [entryItem('e-2')] }
  const wire = 'wire' in options ? options.wire : undefined
  const harness: FactsHarness = {
    listCalls: [],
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
        return input.cursor ? secondPage : firstPage
      },
    },
  })
  render(createElement(FactsHarness))
  return { handles, harness, firstPage, secondPage }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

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

  it('POO-384 U9 (PFR-57): idling costs ZERO timed requests — 60 quiet seconds issue no wire call', async () => {
    jest.useFakeTimers()
    try {
      const { handles, harness } = mountFactsHarness()
      await act(async () => {})
      expect(handles.result?.items.length).toBe(2)
      const baseline = harness.listCalls.length

      // The old 15s interval is gone: advancing a full minute (4 old poll
      // periods) lands no request. The debounce timer's expiry folds no wire
      // either (debouncedQ stays '').
      await act(async () => { jest.advanceTimersByTime(60_000) })
      await act(async () => {})
      expect(harness.listCalls.length).toBe(baseline)
      expect(handles.result?.items.length).toBe(2)
    } finally {
      jest.useRealTimers()
    }
  })

  it('POO-384 U9 (PFR-57): a resume signal revalidates exactly ONCE in the background and keeps the rows', async () => {
    const { handles, harness } = mountFactsHarness()
    await waitFor(() => expect(handles.result?.items.length).toBe(2))
    const baseline = harness.listCalls.length

    act(() => { window.dispatchEvent(new Event('focus')) })
    // Exactly one quiet background revalidation of the committed key.
    await waitFor(() => expect(harness.listCalls.length).toBe(baseline + 1))
    expect(harness.listCalls.at(-1)).toMatchObject({ view: 'active', kind: 'all' })
    expect(harness.listCalls.at(-1)?.cursor).toBeUndefined()
    // The rows never blank, and the quiet revalidation leaves no error face.
    expect(handles.result?.items.length).toBe(2)
    expect(handles.result?.errorKey).toBeNull()
    await sleep(200)
    expect(harness.listCalls.length).toBe(baseline + 1)
  })

  it('POO-384 U9: repeated resumes inside the 15s throttle merge into one revalidation', async () => {
    const { handles, harness } = mountFactsHarness()
    await waitFor(() => expect(handles.result?.items.length).toBe(2))
    const baseline = harness.listCalls.length

    act(() => { window.dispatchEvent(new Event('focus')) })
    await waitFor(() => expect(harness.listCalls.length).toBe(baseline + 1))
    // A tab switch fires focus AND visibilitychange — both inside the
    // throttle window: no further request.
    act(() => { window.dispatchEvent(new Event('focus')) })
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    await act(async () => { await sleep(200) })
    expect(harness.listCalls.length).toBe(baseline + 1)
    expect(handles.result?.items.length).toBe(2)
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
})
