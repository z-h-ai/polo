// POO-332 T1 — the serial upload executor: strict per-file serialization, the
// chat_transfer_progress event sequence (forced transitions + one terminal
// event), the fixed-reason rows, cancellation (abort → cancelled rows) and
// the retry pass that re-runs ONLY the failed items.
import { afterEach, describe, expect, it } from 'bun:test'
import type { ChatTransferProgressEvent } from '@polo-ai/session-tools-core'
import {
  buildUploadResultPayload,
  progressEventOf,
  runChatTransferJob,
  terminalStatusOf,
  uploadResultFirstLine,
  type ChatTransferRunHooks,
} from '../chat-transfer-upload'
import {
  beginChatTransferCancel,
  beginChatTransferRetry,
  getRunningChatTransferJobForSession,
  registerChatTransferJob,
  resetChatTransferRegistryForTests,
  type ChatTransferItem,
  type ChatTransferJob,
} from '../chat-transfer-registry'

const JOB_SCOPE = {
  sessionId: 'sess-exec-1',
  workspaceId: 'ws-exec-1',
  productSpaceId: 'space-1',
  projectId: 'prj-1',
}

function makeItem(partial: Partial<ChatTransferItem> & { name: string; sourcePath: string }): ChatTransferItem {
  return {
    id: `it-${Math.random().toString(36).slice(2, 8)}`,
    status: 'pending',
    isUserAttachment: true,
    sha256: 'ab'.repeat(32),
    sizeBytes: 10,
    ...partial,
  }
}

function makeJob(items: ChatTransferItem[], overrides: Partial<ChatTransferJob> = {}): ChatTransferJob {
  const now = Date.now()
  const job: ChatTransferJob = {
    jobId: `ct-${Math.random().toString(36).slice(2, 10)}`,
    sessionId: JOB_SCOPE.sessionId,
    workspaceId: JOB_SCOPE.workspaceId,
    productSpaceId: JOB_SCOPE.productSpaceId,
    projectId: JOB_SCOPE.projectId,
    sessionTitle: '接口核对',
    items,
    controller: new AbortController(),
    createdAt: now,
    expiresAt: now + 24 * 60 * 60 * 1000,
    state: 'running',
    ...overrides,
  }
  // The executor tests reach cancel/retry THROUGH the registry ids.
  return registerChatTransferJob(job)
}

function makeHooks(overrides: Partial<ChatTransferRunHooks> = {}): { hooks: ChatTransferRunHooks; events: ChatTransferProgressEvent[]; uploads: string[] } {
  const events: ChatTransferProgressEvent[] = []
  const uploads: string[] = []
  return {
    events,
    uploads,
    hooks: {
      toolUseId: 'tu-1',
      emitProgress: event => events.push(event),
      uploadOne: async (item) => {
        uploads.push(item.name)
        return { ok: true, assetId: `as-${item.name}`, version: 1, name: item.name }
      },
      ...overrides,
    },
  }
}

afterEach(() => resetChatTransferRegistryForTests())

describe('POO-332 T1: the serial executor', () => {
  it('uploads strictly serially and lands every row done (direct chain)', async () => {
    let inFlight = false
    let overlap = false
    const { hooks, events, uploads } = makeHooks({
      uploadOne: async (item) => {
        if (inFlight) overlap = true
        inFlight = true
        await new Promise(resolve => setTimeout(resolve, 5))
        inFlight = false
        uploads.push(item.name)
        return { ok: true, assetId: `as-${item.name}`, version: 3, name: item.name }
      },
    })
    const job = makeJob([
      makeItem({ name: 'a.md', sourcePath: '/a.md' }),
      makeItem({ name: 'b.md', sourcePath: '/b.md' }),
    ])
    const terminal = await runChatTransferJob(job, hooks)
    expect(overlap).toBe(false)
    expect(uploads).toEqual(['a.md', 'b.md'])
    expect(terminal).toBe('done')
    expect(job.state).toBe('terminal')
    expect(job.terminalStatus).toBe('done')
    expect(job.items.map(item => item.status)).toEqual(['done', 'done'])
    expect(job.items[0]).toMatchObject({ assetId: 'as-a.md', version: 3 })

    // The terminal payload: rows carry name/state/asset reference + version.
    const payload = buildUploadResultPayload(job)
    expect(payload.status).toBe('done')
    expect(payload.kind).toBe('upload')
    expect(payload).toMatchObject({ total: 2, done: 2, failed: 0, skipped: 0, retryable: false })
    expect(payload.rows).toEqual([
      { n: 'a.md', s: 10, t: 'done', a: 'as-a.md', av: 3 },
      { n: 'b.md', s: 10, t: 'done', a: 'as-b.md', av: 3 },
    ])
    // The first line is model-facing and NEVER Error-led (D8 / #3).
    const firstLine = uploadResultFirstLine(payload)
    expect(firstLine.startsWith('Error:')).toBe(false)
    expect(firstLine.startsWith('error:')).toBe(false)
    expect(firstLine.startsWith('[ERROR]')).toBe(false)
    // The event sequence: forced transitions + ONE terminal event last.
    expect(events[0]).toMatchObject({ type: 'chat_transfer_progress', isTerminal: false, status: 'executing', total: 2, done: 0 })
    expect(events[events.length - 1]).toMatchObject({ isTerminal: true, status: 'done', done: 2, toolUseId: 'tu-1' })
    expect(events.filter(event => event.isTerminal)).toHaveLength(1)
    for (const event of events) {
      expect(event.sessionId).toBe(JOB_SCOPE.sessionId)
      expect(event.jobId).toBe(job.jobId)
    }
  })

  it('partial: one network failure keeps the rest and rows carry the FIXED reason', async () => {
    const { hooks, events, uploads } = makeHooks({
      uploadOne: async (item) => {
        uploads.push(item.name)
        if (item.name === 'b.md') return { ok: false, reason: 'service_unavailable' }
        return { ok: true, assetId: `as-${item.name}`, version: 1, name: item.name }
      },
    })
    const job = makeJob([
      makeItem({ name: 'a.md', sourcePath: '/a.md' }),
      makeItem({ name: 'b.md', sourcePath: '/b.md' }),
      makeItem({ name: 'c.md', sourcePath: '/c.md', status: 'skipped', reason: 'hidden' }),
    ])
    const terminal = await runChatTransferJob(job, hooks)
    expect(terminal).toBe('partial')
    // The failed item does NOT stop the rest (AFH-C-11) and skips stay skipped.
    expect(uploads).toEqual(['a.md', 'b.md', 'c.md'].filter(name => name !== 'c.md'))
    const payload = buildUploadResultPayload(job)
    expect(payload.status).toBe('partial')
    expect(payload).toMatchObject({ total: 3, done: 1, failed: 1, skipped: 1, retryable: true })
    // Row order: failures first, then done, then skipped (D7 #8).
    expect(payload.rows?.map(row => [row.t, row.r])).toEqual([
      ['failed', 'service_unavailable'],
      ['done', undefined],
      ['skipped', 'hidden'],
    ])
    expect(events[events.length - 1]).toMatchObject({ isTerminal: true, status: 'partial' })
  })

  it('all failures land `failed` with honest rows and a retryable payload', async () => {
    const { hooks } = makeHooks({
      uploadOne: async () => ({ ok: false, reason: 'source_unreadable' }),
    })
    const job = makeJob([makeItem({ name: 'a.md', sourcePath: '/a.md' })])
    const terminal = await runChatTransferJob(job, hooks)
    expect(terminal).toBe('failed')
    const payload = buildUploadResultPayload(job)
    expect(payload.status).toBe('failed')
    expect(payload.retryable).toBe(true)
    const firstLine = uploadResultFirstLine(payload)
    expect(firstLine.startsWith('Error:')).toBe(false)
    expect(firstLine.startsWith('error:')).toBe(false)
    expect(firstLine.startsWith('[ERROR]')).toBe(false)
  })

  it('cancel: the channel acceptance returns at once, abort lands cancelled rows and a cancelled terminal', async () => {
    // A running job in the registry (what the cancel channel resolves).
    const registryJob = makeJob([makeItem({ name: 'big.bin', sourcePath: '/big.bin' })])
    const { hooks, events, uploads } = makeHooks({
      uploadOne: async (item, signal) => {
        uploads.push(item.name)
        // The upload stream rides the job's abort signal (putProjectContextFile).
        await new Promise((_resolve, reject) => {
          const timer = setTimeout(() => reject(Object.assign(new Error('Upload aborted'), { code: 'aborted' })), 5_000)
          signal.addEventListener('abort', () => {
            clearTimeout(timer)
            reject(Object.assign(new Error('aborted'), { code: 'aborted' }))
          }, { once: true })
        })
        return { ok: true, assetId: 'as-x', version: 1, name: item.name }
      },
    })
    const run = runChatTransferJob(registryJob, hooks)
    // Give the executor a beat to reach the upload, then accept a cancel —
    // the channel returns `started` WITHOUT waiting for the upload to stop.
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(beginChatTransferCancel(registryJob.jobId, JOB_SCOPE)).toBe('started')
    expect(beginChatTransferCancel(registryJob.jobId, { ...JOB_SCOPE, sessionId: 'other' })).toBe('not_found')
    const terminal = await run
    expect(terminal).toBe('cancelled')
    expect(registryJob.items.map(item => item.status)).toEqual(['cancelled'])
    expect(uploads).toEqual(['big.bin'])
    const payload = buildUploadResultPayload(registryJob)
    expect(payload.status).toBe('cancelled')
    expect(payload.rows?.[0]).toMatchObject({ t: 'cancelled' })
    expect(events[events.length - 1]).toMatchObject({ isTerminal: true, status: 'cancelled' })
    const firstLine = uploadResultFirstLine(payload)
    expect(firstLine.startsWith('Error:')).toBe(false)
  })

  it('retry re-runs ONLY the failed rows (done rows are never re-uploaded)', async () => {
    const allUploads: string[] = []
    const { hooks } = makeHooks({
      uploadOne: async (item) => {
        allUploads.push(item.name)
        if (item.name === 'b.md') return { ok: false, reason: 'service_unavailable' }
        return { ok: true, assetId: `as-${item.name}`, version: 1, name: item.name }
      },
    })
    const job = makeJob([
      makeItem({ name: 'a.md', sourcePath: '/a.md' }),
      makeItem({ name: 'b.md', sourcePath: '/b.md' }),
    ])
    await runChatTransferJob(job, hooks)
    expect(allUploads).toEqual(['a.md', 'b.md'])
    expect(terminalStatusOf(job)).toBe('partial')

    // The retry channel flips exactly the failed row; the executor re-runs it.
    const outcome = beginChatTransferRetry(job.jobId, JOB_SCOPE)
    expect(outcome.status).toBe('started')
    const { hooks: retryHooks, uploads: retryUploads } = makeHooks({
      uploadOne: async (item) => {
        retryUploads.push(item.name)
        return { ok: true, assetId: `as-${item.name}`, version: 2, name: item.name }
      },
    })
    const terminal = await runChatTransferJob(job, retryHooks)
    expect(terminal).toBe('done')
    // ONLY the failed row re-uploaded (P11 — 不再确认、不重跑成功项).
    expect(retryUploads).toEqual(['b.md'])
    expect(job.items.find(item => item.name === 'a.md')).toMatchObject({ assetId: 'as-a.md', version: 1 })
    expect(job.items.find(item => item.name === 'b.md')).toMatchObject({ assetId: 'as-b.md', version: 2 })
  })

  it('items without a hash get one computed from the REAL bytes before the upload (folder entries)', async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { createHash } = await import('node:crypto')
    const root = mkdtempSync(join(tmpdir(), 'polo-ct-exec-hash-'))
    try {
      const filePath = join(root, 'from-folder.md')
      writeFileSync(filePath, 'folder entry bytes')
      const { hooks } = makeHooks()
      const job = makeJob([makeItem({ name: 'from-folder.md', sourcePath: filePath, sha256: undefined, sizeBytes: undefined })])
      await runChatTransferJob(job, hooks)
      expect(job.items[0]?.sha256).toBe(createHash('sha256').update('folder entry bytes').digest('hex'))
      expect(job.items[0]?.sizeBytes).toBe('folder entry bytes'.length)
      expect(job.items[0]?.status).toBe('done')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('progressEventOf caps live rows at 200', () => {
    const items = Array.from({ length: 260 }, (_, index) => makeItem({ name: `f${index}.md`, sourcePath: `/f${index}.md` }))
    const job = makeJob(items)
    const event = progressEventOf(job, 'executing', false)
    expect(event.rows?.length).toBe(200)
    expect(event.total).toBe(260)
  })
})

describe('POO-332 T4: the pass scope + the progress toolUseId (D7 #5)', () => {
  it('onlyItemIds: out-of-pass items keep `pending` and are NOT force-cancelled; the terminal event still publishes', async () => {
    const direct = makeItem({ name: 'direct.md', sourcePath: '/direct.md' })
    const awaiting = makeItem({ name: 'awaiting.md', sourcePath: '/awaiting.md' })
    const job = makeJob([direct, awaiting])
    const { hooks, events, uploads } = makeHooks({ onlyItemIds: new Set([direct.id]) })
    const terminal = await runChatTransferJob(job, hooks)
    expect(terminal).toBe('done')
    expect(uploads).toEqual(['direct.md'])
    expect(direct.status).toBe('done')
    // The decided-later item is untouched by this pass.
    expect(awaiting.status).toBe('pending')

    const lastEvent = events[events.length - 1]!
    expect(lastEvent.isTerminal).toBe(true)
    expect(lastEvent.total).toBe(2)
    expect(lastEvent.done).toBe(1)
  })

  it('cancel finalization respects the pass scope: out-of-pass pending items survive a cancelled pass', async () => {
    const direct = makeItem({ name: 'direct.md', sourcePath: '/direct.md' })
    const awaiting = makeItem({ name: 'awaiting.md', sourcePath: '/awaiting.md' })
    const job = makeJob([direct, awaiting])
    const { hooks } = makeHooks({
      onlyItemIds: new Set([direct.id]),
      uploadOne: async (_item, signal) => {
        await new Promise(resolve => setTimeout(resolve, 10))
        return { ok: false, reason: 'service_unavailable', cancelled: signal.aborted }
      },
    })
    beginChatTransferCancel(job.jobId, JOB_SCOPE)
    const terminal = await runChatTransferJob(job, hooks)
    expect(terminal).toBe('cancelled')
    expect(direct.status).toBe('cancelled')
    expect(awaiting.status).toBe('pending')
  })

  it('the progress events carry the hooks toolUseId; byte ticks ride the row `b` field (T5)', async () => {
    const item = makeItem({ name: 'big.md', sourcePath: '/big.md', sizeBytes: 100 })
    const job = makeJob([item])
    const { hooks, events } = makeHooks({
      uploadOne: async (_item, _signal, onProgress) => {
        onProgress(40, 100)
        return { ok: true, assetId: 'as-big.md', version: 1, name: 'big.md' }
      },
    })
    await runChatTransferJob(job, hooks)
    const tick = [...events].reverse().find(event => event.rows?.some(row => row.n === 'big.md' && row.b !== undefined && row.b > 0))
    expect(tick).toBeDefined()
    expect(tick?.toolUseId).toBe('tu-1')
    expect(tick?.rows?.find(row => row.n === 'big.md')?.b).toBe(40)
    // Settled rows drop the byte tick.
    const terminalEvent = events[events.length - 1]!
    expect(terminalEvent.isTerminal).toBe(true)
    expect(terminalEvent.rows?.find(row => row.n === 'big.md')?.b).toBeUndefined()
  })

  it('POO-373 (追加3 + 增量复审 P3-2): a throwing progress observer still lands the job terminal — EXCEPTION exit reads settledJobTerminalStatus (cancelled here), NORMAL exit keeps the terminalStatusOf wording', async () => {
    const { hooks, uploads } = makeHooks({
      emitProgress: () => {
        throw new Error('progress sink exploded')
      },
    })
    const job = makeJob([makeItem({ name: 'a.md', sourcePath: '/a.md' })])

    // The observer error surfaces to the caller…
    await expect(runChatTransferJob(job, hooks)).rejects.toThrow('progress sink exploded')
    // …but the executor's closing section ran under the exception. The
    // observer exploded at the FIRST forced transition — before any upload
    // started — yet the already-marked `uploading` item has no executor
    // left, so it lands cancelled and the job goes terminal: no running
    // residue holds the session mutex.
    expect(uploads).toEqual([])
    expect(job.state).toBe('terminal')
    // EXCEPTION exit wording (P3-2): no done and no failed rows →
    // settledJobTerminalStatus answers `cancelled` (the old shape answered
    // `done` with every row cancelled and pushed an isTerminal done:0
    // frame). The NORMAL exit keeps the terminalStatusOf wording (a fully
    // skipped pass still reads `done`, pinned by the empty-manifest facade
    // case).
    expect(job.terminalStatus).toBe('cancelled')
    expect(job.items[0]?.status).toBe('cancelled')
    expect(getRunningChatTransferJobForSession(JOB_SCOPE.sessionId)).toBeNull()
  })
})
