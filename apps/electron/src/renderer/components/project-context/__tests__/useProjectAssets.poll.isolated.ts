import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import * as React from 'react'

/**
 * POO-384 U6a — the processing poll as a HOOK-LEVEL BATCH TRACKER:
 *
 * - every tick issues exactly ONE `pcListAssets({view:'active',
 *   processing:'processing', limit:100})` (PFR-56) — never one request per
 *   processing row;
 * - answered rows fold through `upsertAsset(row, { fromPoll, replaceOnly })`
 *   (the pollTouched compensation stamp — asserted by the SWR suite's F-B
 *   case). F1 review fix: the fold REPLACES in place only — an answer row
 *   the displayed page does not carry never enters the visible list or its
 *   cache, and the tracked set converges to the page on every landing;
 * - a tracked id missing from the answer reconciles ONCE via `pcGetAsset`
 *   (`pc_not_found` → removeAsset); the answer overflowing (>100) keeps the
 *   legacy per-asset chains for the uncovered ids (F2: a transient failure
 *   retries within the deadline, signin/forbidden stop, a covered id drops
 *   its chain once the overflow lifts);
 * - the 「准备超时」 budget is each row's OWN deadline (createdAt +
 *   expectedParsingSeconds + 15s; no parsing block → 300s default; F4: a
 *   tracked row's deadline has the first-seen floor) — a row seen already
 *   overdue is marked straight away and never polled;
 * - a signinRequired verdict (POO-383 first-class state) stops the tracker;
 * - F7 review fix: healthy ticks climb 1s→2s→4s→8s and hold the ceiling; a
 *   tracked-set change restarts the ladder;
 * - a resume signal (window focus / tab visible) triggers exactly one quiet
 *   background revalidation (U9) — F5: never a truncating full refresh, and
 *   no forced capabilities re-read when rows are already displayed.
 */

GlobalRegistrator.register()

const { cleanup, render, act, waitFor } = await import('@testing-library/react')
const { createElement } = await import('react')
const { useProjectAssets, __resetProjectListCachesForTests, PC_POLL_GRACE_MS } = await import('../useProjectAssets')
const { resetProjectSigninStateForTests, isProjectSigninRequired } = await import('../project-signin-state')

const SCOPE = { workspaceId: 'ws-pc', productSpaceId: 'ps-1', projectId: 'pj-1' }
/** The key format the first-class signin store uses (acct::ws::ps::pj). */
const SIGNIN_SCOPE_KEY = `::${SCOPE.workspaceId}::${SCOPE.productSpaceId}::${SCOPE.projectId}`

const CAPABILITIES_BASE = {
  featureEnabled: true,
  role: 'member',
  canManage: false,
  canShare: false,
  library: { status: 'ready' },
  limits: { maxUploadBytes: 100, downloadUrlTtlSeconds: 60 },
}

function processingAsset(id: string, opts: { createdAtIso?: string; processing?: string } = {}): Record<string, unknown> {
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
      mime: 'application/octet-stream',
      checksumSha256: null,
      createdAt: opts.createdAtIso ?? new Date(Date.now() - 5_000).toISOString(),
      createdById: 'user-a',
      processing: opts.processing ?? 'processing',
      confirmedAt: null,
      confirmedByUserId: null,
    },
  }
}

function withProcessing(row: Record<string, unknown>, processing: string): Record<string, unknown> {
  return { ...row, current: { ...(row.current as Record<string, unknown>), processing } }
}

interface BatchAnswer {
  rows?: Record<string, unknown>[]
  nextCursor?: string
  throws?: Error
}
interface AssetScript {
  answers: Array<Record<string, unknown> | Error>
  calls: number
}

interface PollHarnessOptions {
  /** The page-1 (filterless) list answer — what the mount fetch lands.
   * Ignored once `pageAnswers` is given. */
  initialRows: Record<string, unknown>[]
  /** Filterless list answers in order (page-1 revalidates included; the
   * last repeats) — lets a later landing return DIFFERENT rows, the way a
   * search / filter dimension reshapes the displayed page. */
  pageAnswers?: Array<{ rows: Record<string, unknown>[]; nextCursor?: string }>
  /** The page-1 answer's cursor (the 加载更多 entry point). */
  initialNextCursor?: string
  /** The answer for cursor-carrying (page 2+) filterless calls. */
  moreRows?: Record<string, unknown>[]
  /** Per-tick answers of the processing-filtered batch list (last repeats). */
  batchAnswers?: BatchAnswer[]
  /** Per-asset pcGetAsset scripts (last answer repeats). */
  getScripts?: Record<string, AssetScript>
  /** capabilities.parsing (absent = the older-admin shape). */
  parsing?: { expectedParsingSeconds: number }
}

function mountPollHarness(options: PollHarnessOptions) {
  const listCalls: Array<Record<string, unknown>> = []
  const getCalls: Array<{ assetId?: string }> = []
  const capsCalls: number[] = []
  const batchTicks: Array<Record<string, unknown>> = []
  const handles: { result: ReturnType<typeof useProjectAssets> | null } = { result: null }
  // Wire consistency: an id the GET answers pc_not_found for is gone
  // server-side, so every later filterless list omits it too (the mutation
  // revalidate the removal schedules must not resurrect it).
  const notFoundIds = new Set<string>()
  let batchIndex = 0
  let pageIndex = 0
  function PollHarness() {
    // The scope object must be STABLE across renders — the hook guards its
    // responses against scope identity, exactly like the memoized projectScope
    // the real pane passes in.
    handles.result = useProjectAssets({ scope: SCOPE, enabled: true, active: true })
    return null
  }
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      pcListCapabilities: async () => {
        capsCalls.push(capsCalls.length)
        return {
          ...CAPABILITIES_BASE,
          ...(options.parsing ? { parsing: { searchable: ['pdf', 'docx'], storeOnly: ['zip'], ...options.parsing } } : {}),
        }
      },
      pcListAssets: async (input: Record<string, unknown>) => {
        listCalls.push(input)
        if (input.processing === 'processing') {
          batchTicks.push(input)
          const answers = options.batchAnswers ?? []
          const answer = answers.length > 0
            ? answers[Math.min(batchIndex, answers.length - 1)]
            : { rows: [] }
          batchIndex += 1
          if (answer.throws) throw answer.throws
          return {
            assets: (answer.rows ?? []).filter((row) => !notFoundIds.has(row.id as string)),
            canManage: false,
            ...(answer.nextCursor ? { nextCursor: answer.nextCursor } : {}),
          }
        }
        if (input.cursor) {
          return { assets: (options.moreRows ?? []).filter((row) => !notFoundIds.has(row.id as string)), canManage: false }
        }
        const pages = options.pageAnswers
        if (pages && pages.length > 0) {
          const page = pages[Math.min(pageIndex, pages.length - 1)]
          pageIndex += 1
          return {
            assets: page.rows.filter((row) => !notFoundIds.has(row.id as string)),
            canManage: false,
            ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
          }
        }
        return {
          assets: options.initialRows.filter((row) => !notFoundIds.has(row.id as string)),
          canManage: false,
          ...(options.initialNextCursor ? { nextCursor: options.initialNextCursor } : {}),
        }
      },
      pcGetAsset: async (input: { assetId: string }) => {
        getCalls.push({ assetId: input.assetId })
        const script = options.getScripts?.[input.assetId]
        if (!script) {
          notFoundIds.add(input.assetId)
          throw Object.assign(new Error('missing script'), { code: 'pc_not_found' })
        }
        const answer = script.answers[Math.min(script.calls, script.answers.length - 1)]
        script.calls += 1
        if (answer instanceof Error) throw answer
        return { asset: answer }
      },
    },
  })
  render(createElement(PollHarness))
  return { listCalls, getCalls, capsCalls, batchTicks, handles }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

beforeEach(() => {
  __resetProjectListCachesForTests()
  resetProjectSigninStateForTests()
})

afterEach(cleanup)

describe('useProjectAssets processing batch tracker (POO-384 U6a)', () => {
  it('30 processing rows poll with exactly ONE batch list per tick and zero per-asset GETs (PFR-56)', async () => {
    const rows = Array.from({ length: 30 }, (_, i) => processingAsset(`m-${i}`))
    const { listCalls, getCalls, batchTicks, handles } = mountPollHarness({
      initialRows: rows,
      batchAnswers: [{ rows }],
    })

    const statusOf = (id: string) => handles.result?.loadedAssets.find((row) => row.id === id)?.current.processing
    await waitFor(() => expect(handles.result?.loadedAssets.length).toBe(30))

    // First tick: ONE processing-filtered list, no per-asset calls.
    await sleep(1_400)
    expect(batchTicks).toHaveLength(1)
    expect(batchTicks[0]).toMatchObject({ view: 'active', processing: 'processing', limit: 100 })
    expect(getCalls).toHaveLength(0)

    // Second tick: still exactly one list — the batch never fans out per row.
    // (F7 cadence: the healthy ladder's second step rides at +2s, not +1s.)
    await sleep(1_800)
    expect(batchTicks).toHaveLength(2)
    expect(getCalls).toHaveLength(0)
    expect(statusOf('m-0')).toBe('processing')
    // The filterless page-1 read happened exactly once (the mount).
    expect(listCalls.filter((call) => call.processing === undefined)).toHaveLength(1)
  })

  it('a row reaching its terminal state in the batch answer settles the badge and leaves the tracker', async () => {
    const rows = [processingAsset('p-a'), processingAsset('p-b')]
    const settled = [rows[0] as Record<string, unknown>, withProcessing(rows[1] as Record<string, unknown>, 'indexed')]
    const { getCalls, batchTicks, handles } = mountPollHarness({
      initialRows: rows,
      batchAnswers: [
        { rows },
        { rows: settled },
        { rows: [rows[0] as Record<string, unknown>] },
      ],
    })
    await waitFor(() => expect(handles.result?.loadedAssets.length).toBe(2))

    await sleep(1_400) // tick 1 (t≈1s): both processing
    expect(batchTicks).toHaveLength(1)
    await sleep(1_800) // tick 2 (t≈3s, F7 ladder +2s): p-b indexed
    expect(batchTicks).toHaveLength(2)
    const statusOf = (id: string) => handles.result?.loadedAssets.find((row) => row.id === id)?.current.processing
    expect(statusOf('p-b')).toBe('indexed')

    // Tick 3 no longer carries p-b (it left the tracked set — a set change
    // restarts the ladder at 1s), and the settled verdict never needed a
    // per-asset GET.
    await sleep(1_200)
    expect(batchTicks).toHaveLength(3)
    expect(getCalls).toHaveLength(0)
    expect(handles.result?.timedOutIds.size).toBe(0)
  })

  it('a tracked row missing from the answer reconciles ONCE; pc_not_found removes it', async () => {
    const rows = [processingAsset('p-gone')]
    const { getCalls, batchTicks, handles } = mountPollHarness({
      initialRows: rows,
      batchAnswers: [{ rows: [] }],
    })
    await waitFor(() => expect(handles.result?.loadedAssets.length).toBe(1))

    await sleep(1_400)
    expect(batchTicks).toHaveLength(1)
    expect(getCalls.map((call) => call.assetId)).toEqual(['p-gone'])
    // removed from the local list (既有 removeAsset 等价路径)
    await waitFor(() => expect(handles.result?.loadedAssets.length).toBe(0))

    // The reconciled-not-found id is gone from the tracker: later ticks
    // reconcile nothing further.
    await sleep(1_200)
    expect(getCalls).toHaveLength(1)
  })

  it('a row seen already past its deadline is marked timed out immediately and never polled (no parsing → 300s default)', async () => {
    // createdAt 320s ago; the 300s default budget + 15s grace = 315s → overdue.
    const rows = [processingAsset('p-old', { createdAtIso: new Date(Date.now() - 320_000).toISOString() })]
    const { batchTicks, getCalls, handles } = mountPollHarness({
      initialRows: rows,
    })
    await act(async () => {})
    expect(handles.result?.timedOutIds.has('p-old')).toBe(true)

    await sleep(1_400)
    expect(batchTicks).toHaveLength(0) // nothing tracked — no tick armed
    expect(getCalls).toHaveLength(0)
    expect(handles.result?.loadedAssets[0]?.current.processing).toBe('processing')
  })

  it('the deadline reads expectedParsingSeconds from capabilities (60s budget makes a 100s-old row overdue)', async () => {
    // createdAt 100s ago; capabilities say 60s + 15s grace = 75s → overdue,
    // while the 300s default would still leave ~200s of countdown.
    const rows = [processingAsset('p-cap', { createdAtIso: new Date(Date.now() - 100_000).toISOString() })]
    const { batchTicks, getCalls, handles } = mountPollHarness({
      initialRows: rows,
      parsing: { expectedParsingSeconds: 60 },
    })
    await act(async () => {})
    expect(handles.result?.timedOutIds.has('p-cap')).toBe(true)

    await sleep(1_400)
    expect(batchTicks).toHaveLength(0)
    expect(getCalls).toHaveLength(0)
  })

  it('a signinRequired verdict on a batch tick stops the tracker and marks the first-class state', async () => {
    const rows = [processingAsset('p-s')]
    const { batchTicks, getCalls, handles } = mountPollHarness({
      initialRows: rows,
      batchAnswers: [{ rows: [], throws: Object.assign(new Error('sign in'), { code: 'pc_signin_required' }) }],
    })
    await waitFor(() => expect(handles.result?.loadedAssets.length).toBe(1))

    await sleep(1_400)
    expect(batchTicks).toHaveLength(1)
    expect(isProjectSigninRequired(SIGNIN_SCOPE_KEY)).toBe(true)
    expect(handles.result?.loadedAssets.length).toBe(1) // the tick failure kept the rows

    // Stopped: no further ticks, no per-asset reconciliation.
    await sleep(2_200)
    expect(batchTicks).toHaveLength(1)
    expect(getCalls).toHaveLength(0)
  })

  it('>100 processing rows: the ids beyond the 100-row page keep the per-asset chains', async () => {
    const rows = Array.from({ length: 101 }, (_, i) => processingAsset(`o-${i}`))
    const covered = rows.slice(0, 100)
    const { batchTicks, getCalls, handles } = mountPollHarness({
      initialRows: rows,
      batchAnswers: [{ rows: covered, nextCursor: 'cursor-more' }],
      getScripts: {
        'o-100': { answers: [withProcessing(processingAsset('o-100'), 'indexed')], calls: 0 },
      },
    })
    await waitFor(() => expect(handles.result?.loadedAssets.length).toBe(101))

    await sleep(2_500)
    // Exactly ONE batch list per tick; the overflow id rode its own chain.
    expect(batchTicks.length).toBeGreaterThanOrEqual(1)
    expect(batchTicks.length).toBeLessThanOrEqual(3)
    expect(getCalls.length).toBeGreaterThanOrEqual(1)
    expect(getCalls.every((call) => call.assetId === 'o-100')).toBe(true)
    const statusOf = (id: string) => handles.result?.loadedAssets.find((row) => row.id === id)?.current.processing
    expect(statusOf('o-100')).toBe('indexed')
  })

  it('a resume signal (window focus) triggers exactly ONE background revalidation and keeps the rows', async () => {
    const rows = [processingAsset('p-r', { processing: 'indexed' })]
    const { listCalls, handles } = mountPollHarness({ initialRows: rows })
    await waitFor(() => expect(handles.result?.loadedAssets.length).toBe(1))
    const baseline = listCalls.length

    act(() => { window.dispatchEvent(new Event('focus')) })
    await waitFor(() => expect(listCalls.length).toBe(baseline + 1))
    expect(listCalls.at(-1)?.processing).toBeUndefined() // a page-1 revalidate, not a batch tick
    expect(handles.result?.loadedAssets.length).toBe(1)
    expect(handles.result?.errorKey).toBeNull()

    await sleep(300)
    expect(listCalls.length).toBe(baseline + 1)
  })

  it('recheckAsset re-queries immediately and holds a fresh grace instead of re-marking 超时', async () => {
    // Overdue right away (deadline passed ~20s ago).
    const rows = [processingAsset('p-t', { createdAtIso: new Date(Date.now() - 320_000).toISOString() })]
    const { getCalls, handles } = mountPollHarness({
      initialRows: rows,
      batchAnswers: [{ rows: [] }],
      getScripts: {
        'p-t': { answers: [processingAsset('p-t', { createdAtIso: new Date(Date.now() - 320_000).toISOString() })], calls: 0 },
      },
    })
    await act(async () => {})
    expect(handles.result?.timedOutIds.has('p-t')).toBe(true)

    // The timeout exit: one immediate GET, the face clears.
    const before = getCalls.length
    handles.result?.recheckAsset('p-t')
    await sleep(150)
    expect(getCalls.length).toBe(before + 1)
    expect(handles.result?.timedOutIds.has('p-t')).toBe(false)

    // Inside the fresh 15s grace the still-processing verdict is folded and
    // the row is NOT re-marked (the first batch tick reconciles once more,
    // but the deadline check respects the grace).
    await sleep(1_400)
    expect(getCalls.filter((call) => call.assetId === 'p-t').length).toBeGreaterThanOrEqual(2)
    expect(handles.result?.timedOutIds.has('p-t')).toBe(false)
    expect(handles.result?.loadedAssets[0]?.current.processing).toBe('processing')
    expect(PC_POLL_GRACE_MS).toBe(15_000)
  })

  it('a poll answer row absent from the displayed page is not inserted (F1: folds replace in place only)', async () => {
    const rows = [processingAsset('p-in')]
    const outsider = processingAsset('p-out')
    const { batchTicks, handles } = mountPollHarness({
      initialRows: rows,
      batchAnswers: [{ rows: [...rows, outsider] }],
    })
    await waitFor(() => expect(handles.result?.loadedAssets.length).toBe(1))

    await sleep(1_400) // tick 1 answers p-in AND the off-page p-out
    expect(batchTicks).toHaveLength(1)
    // The outsider's verdict never front-inserts into the displayed page —
    // the page (a search / filter dimension's view) is untouched.
    expect(handles.result?.loadedAssets.length).toBe(1)
    expect(handles.result?.loadedAssets.some((row) => row.id === 'p-out')).toBe(false)
    expect(handles.result?.loadedAssets[0]?.id).toBe('p-in')

    // The off-page row's fold still updated the TRACKING state (it stays
    // polled): the ladder continues without any display write.
    await sleep(1_800) // tick 2 at t≈3s (F7 ladder)
    expect(batchTicks).toHaveLength(2)
    expect(handles.result?.loadedAssets.length).toBe(1)
    expect(handles.result?.loadedAssets.some((row) => row.id === 'p-out')).toBe(false)
  })

  it('toggling a filter converges the tracked set: a row the new page drops leaves it (chain and graces included)', async () => {
    const rows = Array.from({ length: 101 }, (_, i) => processingAsset(`o-${i}`))
    const covered = rows.slice(0, 100)
    const { batchTicks, getCalls, listCalls, handles } = mountPollHarness({
      initialRows: rows,
      pageAnswers: [
        { rows }, // the mount landing: all 101 rows on the page
        { rows: covered }, // after the "filter move": o-100 is off the page
      ],
      batchAnswers: [{ rows: covered, nextCursor: 'cursor-more' }],
      getScripts: {
        // The overflow chain polls o-100; it stays processing until retired.
        'o-100': { answers: [processingAsset('o-100')], calls: 0 },
      },
    })
    await waitFor(() => expect(handles.result?.loadedAssets.length).toBe(101))

    await sleep(2_400) // tick 1 (t≈1s, overflow) armed o-100's chain; its GET landed ~t≈2s
    const o100Gets = () => getCalls.filter((call) => call.assetId === 'o-100').length
    expect(o100Gets()).toBeGreaterThanOrEqual(1)
    const getsAtConvergence = o100Gets()

    // The "filter move": a page-1 revalidate lands a page WITHOUT o-100.
    act(() => { window.dispatchEvent(new Event('focus')) })
    await waitFor(() => expect(listCalls.filter((call) => call.processing === undefined)).toHaveLength(2))
    await sleep(2_200) // past tick 2 (t≈3s) — long enough for a retired chain to have fired again
    // Convergence untracked o-100 (and stopped its chain): no further GETs.
    expect(o100Gets()).toBe(getsAtConvergence)
    // The page stayed at the revalidated 100 rows — the off-page row was
    // never folded back in.
    expect(handles.result?.loadedAssets.some((row) => row.id === 'o-100')).toBe(false)
    expect(batchTicks.length).toBeGreaterThanOrEqual(2)
  })

  it('loading more after poll write-backs has no duplicate ids (F1 defensive merge)', async () => {
    const rows = [processingAsset('p-a')]
    const { batchTicks, handles } = mountPollHarness({
      initialRows: rows,
      initialNextCursor: 'c1',
      moreRows: [processingAsset('p-a'), processingAsset('p-b')], // the server echoes p-a
      batchAnswers: [{ rows }],
    })
    await waitFor(() => expect(handles.result?.loadedAssets.length).toBe(1))
    await sleep(1_400) // a tick folded p-a in place
    expect(batchTicks).toHaveLength(1)

    await handles.result!.loadMore()
    await waitFor(() => expect(handles.result?.loadedAssets.length).toBe(2))
    const ids = handles.result!.loadedAssets.map((row) => row.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids).toEqual(['p-a', 'p-b'])
  })

  it('a transient (non-404) RPC failure on the legacy chain retries within the deadline instead of marking 超时 (F2)', async () => {
    const rows = Array.from({ length: 101 }, (_, i) => processingAsset(`o-${i}`))
    const covered = rows.slice(0, 100)
    const { getCalls, handles } = mountPollHarness({
      initialRows: rows,
      batchAnswers: [{ rows: covered, nextCursor: 'cursor-more' }],
      getScripts: {
        'o-100': {
          answers: [new Error('transport blip'), withProcessing(processingAsset('o-100'), 'indexed')],
          calls: 0,
        },
      },
    })
    await waitFor(() => expect(handles.result?.loadedAssets.length).toBe(101))

    await sleep(2_400) // tick 1 armed the chain; its first GET failed transiently
    expect(getCalls.filter((call) => call.assetId === 'o-100').length).toBeGreaterThanOrEqual(1)
    // The transient failure was NOT read as a timeout verdict.
    expect(handles.result?.timedOutIds.has('o-100')).toBe(false)
    // The retried GET lands the verdict.
    await waitFor(() => expect(
      handles.result?.loadedAssets.find((row) => row.id === 'o-100')?.current.processing,
    ).toBe('indexed'), { timeout: 6_000 })
    expect(handles.result?.timedOutIds.has('o-100')).toBe(false)
  })

  it('a signinRequired verdict on the legacy chain stops the polls and marks the first-class state (F2)', async () => {
    const rows = Array.from({ length: 101 }, (_, i) => processingAsset(`o-${i}`))
    const covered = rows.slice(0, 100)
    const { batchTicks, getCalls, handles } = mountPollHarness({
      initialRows: rows,
      batchAnswers: [{ rows: covered, nextCursor: 'cursor-more' }],
      getScripts: {
        'o-100': {
          answers: [Object.assign(new Error('sign in'), { code: 'pc_signin_required' })],
          calls: 0,
        },
      },
    })
    await waitFor(() => expect(handles.result?.loadedAssets.length).toBe(101))

    await sleep(2_400) // tick 1 armed the chain; its GET failed signin-class
    expect(isProjectSigninRequired(SIGNIN_SCOPE_KEY)).toBe(true)
    const getsAtStop = getCalls.filter((call) => call.assetId === 'o-100').length
    expect(getsAtStop).toBeGreaterThanOrEqual(1)

    // Stopped everywhere: no chain retry, no further batch tick.
    await sleep(2_200)
    expect(getCalls.filter((call) => call.assetId === 'o-100').length).toBe(getsAtStop)
    expect(batchTicks).toHaveLength(1) // tick 2 (armed for t≈3s) never ran
  })

  it('resume with multiple loaded pages does not truncate and skips the forced capabilities read (F5)', async () => {
    const rows = [processingAsset('r-1', { processing: 'indexed' })]
    const { capsCalls, listCalls, handles } = mountPollHarness({
      initialRows: rows,
      initialNextCursor: 'c1',
      moreRows: [processingAsset('r-2', { processing: 'indexed' })],
    })
    await waitFor(() => expect(handles.result?.loadedAssets.length).toBe(1))
    await handles.result!.loadMore()
    await waitFor(() => expect(handles.result?.loadedAssets.length).toBe(2))
    expect(capsCalls).toHaveLength(1) // the mount's read
    const filterless = () => listCalls.filter((call) => call.processing === undefined && !call.cursor).length
    const before = filterless()

    act(() => { window.dispatchEvent(new Event('focus')) })
    // Exactly ONE quiet background revalidation.
    await waitFor(() => expect(filterless()).toBe(before + 1))
    // Still two loaded pages — the resume never truncated to page 1.
    expect(handles.result?.loadedAssets.map((row) => row.id)).toEqual(['r-1', 'r-2'])
    // And no forced capabilities re-read rode the resume.
    expect(capsCalls).toHaveLength(1)
  })

  // bun's default per-test timeout is 5s; the ladder alone needs ~26s.
  it('healthy ticks back off to the 8s ceiling (F7: 1s→2s→4s→8s, no reset while nothing changes)', async () => {
    const rows = [processingAsset('b-1')]
    const { batchTicks, handles } = mountPollHarness({
      initialRows: rows,
      batchAnswers: [{ rows }],
    })
    await waitFor(() => expect(handles.result?.loadedAssets.length).toBe(1))

    await sleep(1_400) // tick 1 at t≈1s (1s step)
    expect(batchTicks).toHaveLength(1)
    await sleep(2_400) // tick 2 at t≈3s (2s step)
    expect(batchTicks).toHaveLength(2)
    await sleep(4_400) // tick 3 at t≈7s (4s step)
    expect(batchTicks).toHaveLength(3)
    await sleep(8_600) // tick 4 at t≈15s (8s step — the ceiling)
    expect(batchTicks).toHaveLength(4)
    // The ceiling HOLDS: tick 5 rides another 8s later (t≈23s). A cadence
    // still climbing (16s) or snapped back to 1s would both miss this count.
    await sleep(8_600)
    expect(batchTicks).toHaveLength(5)
  }, 40_000)
})
