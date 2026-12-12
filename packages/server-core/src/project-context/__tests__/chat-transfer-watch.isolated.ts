// POO-332 T6 — the processing-status follow-up (D7 #9 / P17): arms only for
// asset-referencing terminal rows, follows them with the files page's budget
// (60s / every 5s), re-lands on any phase change, keeps the LAST phases when
// the budget runs out, and dies on cancel/retry/session invalidation.
import { afterEach, describe, expect, it } from 'bun:test'
import {
  CHAT_TRANSFER_WATCH_LIMITS,
  activeChatTransferProcessingWatchCount,
  hasChatTransferProcessingWatch,
  startChatTransferProcessingWatch,
  stopAllChatTransferProcessingWatches,
  stopChatTransferProcessingWatch,
  stopChatTransferProcessingWatchesForSession,
  watchAssetsOfRows,
  type ChatTransferWatchAsset,
} from '../chat-transfer-watch'
import {
  beginChatTransferCancel,
  beginChatTransferRetry,
  invalidateChatTransfersForSession,
  registerChatTransferJob,
  resetChatTransferRegistryForTests,
  type ChatTransferItem,
  type ChatTransferJob,
} from '../chat-transfer-registry'

const SESSION_ID = 'sess-watch-1'
const TRANSFER_ID = 'ct-watch-1'

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function waitFor(predicate: () => boolean, deadlineMs = 2000): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > deadlineMs) throw new Error('waitFor: condition not met in time')
    await sleep(5)
  }
}

function asset(assetId: string, phase?: string): ChatTransferWatchAsset {
  return { assetId, ...(phase !== undefined ? { phase } : {}) }
}

afterEach(() => {
  stopAllChatTransferProcessingWatches()
  CHAT_TRANSFER_WATCH_LIMITS.intervalMs = 5_000
  CHAT_TRANSFER_WATCH_LIMITS.budgetMs = 60_000
  resetChatTransferRegistryForTests()
})

describe('POO-332 T6: the processing follow-up clock', () => {
  it('arms for asset rows, observes immediately, and re-lands the first observed phase', async () => {
    CHAT_TRANSFER_WATCH_LIMITS.intervalMs = 20
    CHAT_TRANSFER_WATCH_LIMITS.budgetMs = 5_000
    const reads: string[] = []
    const changes: Array<ReadonlyMap<string, string>> = []
    startChatTransferProcessingWatch({
      transferId: TRANSFER_ID,
      sessionId: SESSION_ID,
      assets: [asset('as-a')],
      getAsset: async (assetId) => {
        reads.push(assetId)
        return 'processing'
      },
      onPhaseChange: (phases) => { changes.push(phases) },
    })
    await waitFor(() => changes.length >= 1)
    expect(reads).toEqual(['as-a'])
    expect(changes[0]!.get('as-a')).toBe('processing')
    expect(hasChatTransferProcessingWatch(TRANSFER_ID)).toBe(true)
  })

  it('re-lands again on the next change; a terminal phase (indexed) stops the watch early', async () => {
    CHAT_TRANSFER_WATCH_LIMITS.intervalMs = 20
    CHAT_TRANSFER_WATCH_LIMITS.budgetMs = 5_000
    let answer = 'processing'
    const changes: Array<ReadonlyMap<string, string>> = []
    startChatTransferProcessingWatch({
      transferId: TRANSFER_ID,
      sessionId: SESSION_ID,
      assets: [asset('as-a')],
      getAsset: async () => answer,
      onPhaseChange: (phases) => { changes.push(phases) },
    })
    // Tick 1: absent → processing.
    await waitFor(() => changes.length >= 1)
    expect(changes[0]!.get('as-a')).toBe('processing')
    // Tick 2: processing → indexed — a terminal phase ends the follow-up.
    answer = 'indexed'
    await waitFor(() => !hasChatTransferProcessingWatch(TRANSFER_ID))
    expect(changes[changes.length - 1]!.get('as-a')).toBe('indexed')
    const readsAtStop = changes.length
    await sleep(60)
    expect(changes.length).toBe(readsAtStop)
  })

  it('keeps ALL tracked assets until each reaches a terminal phase (multi-asset)', async () => {
    CHAT_TRANSFER_WATCH_LIMITS.intervalMs = 20
    CHAT_TRANSFER_WATCH_LIMITS.budgetMs = 5_000
    let bAnswer = 'processing'
    const changes: Array<ReadonlyMap<string, string>> = []
    startChatTransferProcessingWatch({
      transferId: TRANSFER_ID,
      sessionId: SESSION_ID,
      assets: [asset('as-a', 'indexed'), asset('as-b')],
      getAsset: async (assetId) => (assetId === 'as-a' ? 'indexed' : bAnswer),
      onPhaseChange: (phases) => { changes.push(phases) },
    })
    // `as-a` lands already terminal — never followed; `as-b` drives the watch.
    await waitFor(() => changes.length >= 1 && changes[changes.length - 1]!.get('as-b') === 'processing')
    expect(changes[0]!.has('as-a')).toBe(false)
    bAnswer = 'failed'
    await waitFor(() => !hasChatTransferProcessingWatch(TRANSFER_ID))
    expect(changes[changes.length - 1]!.get('as-b')).toBe('failed')
  })

  it('budget exhausted: the watch stops and the LAST known phases stay', async () => {
    CHAT_TRANSFER_WATCH_LIMITS.intervalMs = 15
    CHAT_TRANSFER_WATCH_LIMITS.budgetMs = 120
    let reads = 0
    let answer = 'processing'
    const changes: Array<ReadonlyMap<string, string>> = []
    startChatTransferProcessingWatch({
      transferId: TRANSFER_ID,
      sessionId: SESSION_ID,
      assets: [asset('as-a')],
      getAsset: async () => {
        reads += 1
        return answer
      },
      onPhaseChange: (phases) => { changes.push(phases) },
    })
    await waitFor(() => !hasChatTransferProcessingWatch(TRANSFER_ID), 1500)
    // The last observation before expiry is kept on the row (保留最后一次状态).
    expect(changes[changes.length - 1]!.get('as-a')).toBe('processing')
    const readsAtExpiry = reads
    const changesAtExpiry = changes.length
    await sleep(90)
    // Nothing polls or re-lands after the budget is spent.
    expect(reads).toBe(readsAtExpiry)
    expect(changes.length).toBe(changesAtExpiry)
    // A late flip would never be observed.
    answer = 'indexed'
    await sleep(40)
    expect(changes.length).toBe(changesAtExpiry)
  })

  it('pc_not_found drops the asset; other failures are retryable ticks, never verdicts', async () => {
    CHAT_TRANSFER_WATCH_LIMITS.intervalMs = 15
    CHAT_TRANSFER_WATCH_LIMITS.budgetMs = 200
    const notFoundReads: string[] = []
    startChatTransferProcessingWatch({
      transferId: TRANSFER_ID,
      sessionId: SESSION_ID,
      assets: [asset('as-gone'), asset('as-flaky')],
      getAsset: async (assetId) => {
        if (assetId === 'as-gone') {
          notFoundReads.push(assetId)
          throw Object.assign(new Error('gone'), { code: 'pc_not_found' })
        }
        throw Object.assign(new Error('transport blip'), { code: 'pc_service_unavailable' })
      },
      onPhaseChange: () => {},
    })
    // The vanished asset is read exactly once and then dropped; the flaky one
    // keeps being retried until the budget ends the watch.
    await waitFor(() => !hasChatTransferProcessingWatch(TRANSFER_ID), 1500)
    expect(notFoundReads).toHaveLength(1)
  })

  it('stopChatTransferProcessingWatch terminates mid-flight: no further reads or re-lands', async () => {
    CHAT_TRANSFER_WATCH_LIMITS.intervalMs = 15
    CHAT_TRANSFER_WATCH_LIMITS.budgetMs = 5_000
    let reads = 0
    startChatTransferProcessingWatch({
      transferId: TRANSFER_ID,
      sessionId: SESSION_ID,
      assets: [asset('as-a')],
      getAsset: async () => {
        reads += 1
        return 'processing'
      },
      onPhaseChange: () => {},
    })
    await waitFor(() => reads >= 1)
    stopChatTransferProcessingWatch(TRANSFER_ID)
    expect(hasChatTransferProcessingWatch(TRANSFER_ID)).toBe(false)
    const readsAtStop = reads
    await sleep(60)
    expect(reads).toBe(readsAtStop)
  })

  it('session-wide stop and the count seam behave; an already-armed transfer never re-arms (budget not extended)', async () => {
    CHAT_TRANSFER_WATCH_LIMITS.intervalMs = 15
    CHAT_TRANSFER_WATCH_LIMITS.budgetMs = 5_000
    startChatTransferProcessingWatch({
      transferId: TRANSFER_ID,
      sessionId: SESSION_ID,
      assets: [asset('as-a')],
      getAsset: async () => 'processing',
      onPhaseChange: () => {},
    })
    startChatTransferProcessingWatch({
      transferId: 'ct-watch-2',
      sessionId: 'sess-watch-2',
      assets: [asset('as-b')],
      getAsset: async () => 'processing',
      onPhaseChange: () => {},
    })
    expect(activeChatTransferProcessingWatchCount()).toBe(2)
    expect(stopChatTransferProcessingWatchesForSession(SESSION_ID)).toBe(1)
    expect(hasChatTransferProcessingWatch(TRANSFER_ID)).toBe(false)
    expect(hasChatTransferProcessingWatch('ct-watch-2')).toBe(true)
    expect(stopChatTransferProcessingWatchesForSession('sess-other')).toBe(0)
    // Idempotent start: re-observing the same landed row never restarts the clock.
    startChatTransferProcessingWatch({
      transferId: 'ct-watch-2',
      sessionId: 'sess-watch-2',
      assets: [asset('as-b'), asset('as-extra')],
      getAsset: async () => 'processing',
      onPhaseChange: () => {},
    })
    expect(activeChatTransferProcessingWatchCount()).toBe(1)
  })

  it('never arms without an asset reference, and a fully-terminal row set stays unarmed', () => {
    startChatTransferProcessingWatch({
      transferId: 'ct-no-assets',
      sessionId: SESSION_ID,
      assets: [],
      getAsset: async () => 'processing',
      onPhaseChange: () => {},
    })
    startChatTransferProcessingWatch({
      transferId: 'ct-all-terminal',
      sessionId: SESSION_ID,
      assets: [asset('as-a', 'indexed'), asset('as-b', 'failed'), asset('as-c', 'unsupported')],
      getAsset: async () => 'processing',
      onPhaseChange: () => {},
    })
    expect(activeChatTransferProcessingWatchCount()).toBe(0)
  })

  it('watchAssetsOfRows picks exactly the rows that carry an asset reference', () => {
    expect(watchAssetsOfRows([
      { n: 'a.md', t: 'done', a: 'as-a', av: 2 },
      { n: 'b.md', t: 'failed', r: 'service_unavailable' },
      { n: 'c.md', t: 'done', a: 'as-c', p: 'processing' },
      { n: 'd.md', t: 'skipped', r: 'hidden' },
    ])).toEqual([
      { assetId: 'as-a' },
      { assetId: 'as-c', phase: 'processing' },
    ])
    expect(watchAssetsOfRows(undefined)).toEqual([])
  })
})

describe('POO-332 T6: the follow-up dies with the task-table lifecycle', () => {
  const SCOPE = { sessionId: SESSION_ID, workspaceId: 'ws-watch', productSpaceId: 'space-watch', projectId: 'prj-watch' }

  function makeJob(overrides: Partial<ChatTransferJob> = {}): ChatTransferJob {
    const now = Date.now()
    const item: ChatTransferItem = { id: 'it-1', name: 'a.md', sourcePath: '/a.md', status: 'done', isUserAttachment: true, assetId: 'as-a', version: 1 }
    return registerChatTransferJob({
      jobId: TRANSFER_ID,
      sessionId: SCOPE.sessionId,
      workspaceId: SCOPE.workspaceId,
      productSpaceId: SCOPE.productSpaceId,
      projectId: SCOPE.projectId,
      items: [item],
      controller: new AbortController(),
      createdAt: now,
      expiresAt: now + 24 * 60 * 60 * 1000,
      state: 'terminal',
      ...overrides,
    })
  }

  function armWatch(): void {
    CHAT_TRANSFER_WATCH_LIMITS.intervalMs = 15
    CHAT_TRANSFER_WATCH_LIMITS.budgetMs = 5_000
    startChatTransferProcessingWatch({
      transferId: TRANSFER_ID,
      sessionId: SESSION_ID,
      assets: [asset('as-a')],
      getAsset: async () => 'processing',
      onPhaseChange: () => {},
    })
    expect(hasChatTransferProcessingWatch(TRANSFER_ID)).toBe(true)
  }

  it('an accepted cancel terminates the transfer follow-up', () => {
    // Cancel only accepts a RUNNING job — the running state is what the
    // cancel channel resolves; the watch (normally armed post-terminal) dies
    // with the accepted cancel regardless.
    makeJob({ state: 'running' })
    armWatch()
    expect(beginChatTransferCancel(TRANSFER_ID, SCOPE)).toBe('started')
    expect(hasChatTransferProcessingWatch(TRANSFER_ID)).toBe(false)
  })

  it('a retry terminates the earlier landing follow-up (the re-land starts a fresh one)', () => {
    const job = makeJob({ items: [{ id: 'it-1', name: 'a.md', sourcePath: '/a.md', status: 'failed', isUserAttachment: true, reason: 'service_unavailable' }] })
    armWatch()
    expect(beginChatTransferRetry(job.jobId, SCOPE).status).toBe('started')
    expect(hasChatTransferProcessingWatch(TRANSFER_ID)).toBe(false)
  })

  it('the decision-path marker id (transferId) is the key cancel/retry stop through', () => {
    const job = makeJob({ transferId: 'dt-watch-decision', items: [{ id: 'it-1', name: 'a.md', sourcePath: '/a.md', status: 'failed', isUserAttachment: true, reason: 'service_unavailable' }] })
    startChatTransferProcessingWatch({
      transferId: 'dt-watch-decision',
      sessionId: SESSION_ID,
      assets: [asset('as-a')],
      getAsset: async () => 'processing',
      onPhaseChange: () => {},
    })
    expect(beginChatTransferRetry(job.jobId, SCOPE).status).toBe('started')
    expect(hasChatTransferProcessingWatch('dt-watch-decision')).toBe(false)
  })

  it('session invalidation (stop/delete hooks) drops every watch of the session', () => {
    makeJob()
    armWatch()
    startChatTransferProcessingWatch({
      transferId: 'ct-watch-other-session',
      sessionId: 'sess-watch-2',
      assets: [asset('as-x')],
      getAsset: async () => 'processing',
      onPhaseChange: () => {},
    })
    invalidateChatTransfersForSession(SESSION_ID)
    expect(hasChatTransferProcessingWatch(TRANSFER_ID)).toBe(false)
    expect(hasChatTransferProcessingWatch('ct-watch-other-session')).toBe(true)
  })
})
