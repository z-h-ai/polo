import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import * as React from 'react'

/**
 * POO-210 batch upload state machine, exercised in isolation: the serial
 * queue never overlaps, one failure does not stop the queue, retry revives
 * exactly the failed entries, the D5 submit budget caps the default
 * selection, cancel lets the in-flight entry settle and rewinds to review,
 * and the zip staging directory dies with stopForClose.
 */

// Guarded like the other *.isolated.ts files: register only when no window
// exists yet, so sibling isolated files in the same bun process are not hit
// by a second global registration.
if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
// The import chain reaches AssetUploadDialog's theme surface, which is
// Vite-only (import.meta.glob) under bun — stub it like the dialog test does.
mock.module('@/lib/client-workbench-style', () => ({
  useClientWorkbenchStyle: () => ({}),
  useClientMaterialScope: () => ({}),
}))

const { act, cleanup, render } = await import('@testing-library/react')
const { createElement } = await import('react')
const { useBatchUpload } = await import('../batch-upload/useBatchUpload')

const SCOPE = { workspaceId: 'ws-pc', productSpaceId: 'ps-1', projectId: 'pj-1' }
const MAX_UPLOAD_BYTES = 1024 * 1024

interface UploadScript {
  /** Answers in order; the last answer repeats. An Error answer is thrown. */
  answers: Array<'ok' | Error>
  calls: number
}

interface Harness {
  controller: ReturnType<typeof useBatchUpload>
  uploads: Array<{ name: string; filePath: string }>
  cleanups: string[]
  settled: Array<{ succeeded: number; failed: number }>
  scripts: Record<string, UploadScript>
  /** POO-385: the tokens the cancel RPC received (order = call order). */
  cancelCalls: string[]
  /** POO-385: the pcUploadFile inputs, for the token-ride assertion. */
  submitInputs: Array<{ uploadToken?: string }>
  /** POO-385 review F10: subscribers to the throttled progress tap. */
  progressListeners: Array<(event: { uploadToken: string; sentBytes: number; totalBytes: number }) => void>
}

/** An in-flight upload the test resolves manually (for the cancel tests).
 * `rejectWith` simulates the transfer dying when the queue is torn down.
 * POO-385: MULTICAST — the lane pool holds SEVERAL submissions at once, so
 * `release()` resolves every awaiter (the old single-shot resolve silently
 * dropped all but the last lane). */
let pendingGate: { resolvers: Array<() => void>; rejectWith?: Error } | null = null

function armPendingGate(rejectWith?: Error): void {
  pendingGate = { resolvers: [], ...(rejectWith ? { rejectWith } : {}) }
}

function releasePendingGate(): void {
  const gate = pendingGate
  for (const resolve of gate?.resolvers.splice(0) ?? []) resolve()
}
/** POO-385: a SHARED barrier every concurrent in-flight upload awaits —
 * the concurrency test holds all lanes at once, then releases them. */
let submitBarrier: Promise<void> | null = null
let submitBarrierResolve: (() => void) | null = null
/** POO-385: concurrent-in-flight counter for the ≤4 assertion. */
let inFlight = 0
let maxInFlight = 0

function mountHarness(scripts: Record<string, UploadScript>, overrides: Record<string, Uint8Array> = {}): Harness {
  const harness: Harness = { controller: null as never, uploads: [], cleanups: [], settled: [], scripts, cancelCalls: [], submitInputs: [], progressListeners: [] }
  const bytes = new Uint8Array(64).fill(7)
  function Harness() {
    harness.controller = useBatchUpload({
      scope: SCOPE,
      maxUploadBytes: MAX_UPLOAD_BYTES,
      onSubmit: async (input) => {
        harness.uploads.push({ name: input.name, filePath: input.filePath })
        harness.submitInputs.push({ uploadToken: input.uploadToken })
        const script = scripts[input.name]
        if (!script) throw Object.assign(new Error('no script'), { code: 'pc_upload_failed' })
        const answer = script.answers[Math.min(script.calls, script.answers.length - 1)]
        script.calls += 1
        if (answer instanceof Error) throw answer
        inFlight += 1
        maxInFlight = Math.max(maxInFlight, inFlight)
        try {
          if (submitBarrier) await submitBarrier
          if (pendingGate) {
            const gate = pendingGate
            await new Promise<void>((resolve) => { gate.resolvers.push(resolve) })
            if (gate.rejectWith) throw gate.rejectWith
          }
        } finally {
          inFlight -= 1
        }
        void overrides
      },
      onSettled: (totals) => harness.settled.push(totals),
    })
    return null
  }
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      // POO-385: prep streams in the MAIN process — the mock answers the
      // same shape (fixed size/digest) so the hook keeps its real flow.
      pcPrepareUpload: async () => ({ sizeBytes: bytes.byteLength, mime: 'application/octet-stream', checksumSha256: 'c'.repeat(64) }),
      pcCancelUpload: async (input: { uploadToken: string }) => {
        harness.cancelCalls.push(input.uploadToken)
        return { cancelled: true }
      },
      pcStageCleanup: async (input: { batchId: string }) => {
        harness.cleanups.push(input.batchId)
        return { cleaned: true }
      },
      pcStageZipBatch: async () => ({
        batchId: 'a'.repeat(32),
        entries: [
          { entryId: 'z-1', sourcePath: 'docs/a.md', displayName: 'a.md', sizeBytes: 10, included: true, reason: null, stagedPath: '/staged/a.md' },
          { entryId: 'z-2', sourcePath: 'node_modules/lib.js', displayName: 'lib.js', sizeBytes: 10, included: false, reason: 'dependency_dir', stagedPath: '' },
          { entryId: 'z-3', sourcePath: 'big.bin', displayName: 'big.bin', sizeBytes: 10, included: false, reason: 'binary_format', stagedPath: '' },
        ],
        truncated: false,
      }),
      pcScanFolder: async () => ({ entries: [], truncated: false }),
      // POO-385 review F10: the harness records every subscriber so a test
      // can push throttled progress events at the running entries.
      onPcUploadProgress: (listener: (event: { uploadToken: string; sentBytes: number; totalBytes: number }) => void) => {
        harness.progressListeners.push(listener)
        return () => {
          harness.progressListeners = harness.progressListeners.filter((candidate) => candidate !== listener)
        }
      },
    },
  })
  render(createElement(Harness))
  return harness
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))
/** Everything that moves hook state runs inside act, ticks included. */
async function until(predicate: () => boolean, maxTicks = 200): Promise<void> {
  for (let tick = 0; tick < maxTicks; tick++) {
    if (predicate()) return
    await act(async () => { await flush() })
  }
  throw new Error('condition not reached')
}
async function doAct(action: () => unknown): Promise<void> {
  await act(async () => { action(); await flush() })
}

afterEach(() => {
  pendingGate = null
  submitBarrier = null
  inFlight = 0
  maxInFlight = 0
  cleanup()
})

describe('useBatchUpload (POO-210)', () => {
  it('drains the queue in list order and settles with honest totals', async () => {
    const harness = mountHarness({
      'one.md': { answers: ['ok'], calls: 0 },
      'two.md': { answers: ['ok'], calls: 0 },
      'three.md': { answers: ['ok'], calls: 0 },
    })
    await doAct(() => harness.controller.beginFilesBatch(['/x/one.md', '/x/two.md', '/x/three.md']))
    await until(() => harness.controller.selectedCount === 3)
    await doAct(() => harness.controller.startUpload())
    await until(() => harness.controller.settled)
    expect(harness.uploads.map((u) => u.name)).toEqual(['one.md', 'two.md', 'three.md'])
    expect(harness.settled.at(-1)).toEqual({ succeeded: 3, failed: 0 })
    // POO-385: every submission rides the prep-registered control token.
    expect(harness.submitInputs.every((input) => typeof input.uploadToken === 'string' && input.uploadToken.length >= 8)).toBe(true)
  })

  it('a failed entry gets its mapped copy and the queue moves on; retry revives only failures', async () => {
    const harness = mountHarness({
      'good.md': { answers: ['ok'], calls: 0 },
      'bad.md': { answers: [Object.assign(new Error('nope'), { code: 'pc_upload_failed' })], calls: 0 },
    })
    await doAct(() => harness.controller.beginFilesBatch(['/x/good.md', '/x/bad.md']))
    await doAct(() => harness.controller.startUpload())
    await until(() => harness.controller.settled)
    expect(harness.settled.at(-1)).toEqual({ succeeded: 1, failed: 1 })
    const bad = harness.controller.entries.find((entry) => entry.displayName === 'bad.md')
    expect(bad?.status).toBe('failed')
    // POO-383 review F9: pc_upload_failed reads its DEDICATED recovery copy —
    // no longer folded into the unknown-class sentence.
    expect(bad?.errorKey).toBe('projectContext.errors.uploadFailed')

    // The failure keeps the queue healthy: good.md was attempted exactly once.
    expect(harness.uploads.filter((u) => u.name === 'good.md')).toHaveLength(1)

    // Retry re-runs ONLY the failed entry (its script now answers ok).
    harness.scripts['bad.md'] = { answers: ['ok'], calls: 1 }
    await doAct(() => harness.controller.retryFailed())
    await until(() => harness.controller.entries.every((entry) => entry.status === 'success'))
    expect(harness.uploads.filter((u) => u.name === 'good.md')).toHaveLength(1)
    expect(harness.uploads.filter((u) => u.name === 'bad.md')).toHaveLength(2)
  })

  it('caps the default selection at PC_BATCH_SUBMIT_MAX and flags the overflow', async () => {
    const harness = mountHarness({})
    const paths = Array.from({ length: 502 }, (_, i) => `/x/file-${i}.md`)
    await doAct(() => harness.controller.beginFilesBatch(paths))
    await until(() => harness.controller.entries.length === 502)
    expect(harness.controller.selectedCount).toBe(500)
    expect(harness.controller.defaultedDown).toBe(true)
  })

  it('server-excluded entries are never uploaded, and a zip batch cleans its staging on stopForClose', async () => {
    const harness = mountHarness({ 'a.md': { answers: ['ok'], calls: 0 } })
    await doAct(async () => { await harness.controller.beginZipBatch('/x/photos.zip') })
    await until(() => harness.controller.entries.length === 3)
    // The scan's classification becomes the checklist: excluded rows are
    // listed, uncheckable and unselected; only a.md uploads.
    const excluded = harness.controller.entries.filter((entry) => !entry.checkable)
    expect(excluded.map((entry) => entry.reason)).toEqual(['dependency_dir', 'binary_format'])
    expect(harness.controller.selectedCount).toBe(1)
    await doAct(() => harness.controller.startUpload())
    await until(() => harness.controller.settled)
    expect(harness.uploads.map((u) => u.name)).toEqual(['a.md'])

    await doAct(async () => { await harness.controller.stopForClose() })
    expect(harness.cleanups).toEqual(['a'.repeat(32)])
  })

  it('cancel lets the in-flight entry settle, then rewinds to review with the rest pending', async () => {
    const harness = mountHarness({
      'slow.md': { answers: ['ok'], calls: 0 },
      'later.md': { answers: ['ok'], calls: 0 },
    })
    await doAct(() => harness.controller.beginFilesBatch(['/x/slow.md', '/x/later.md']))
    // The gate arms BEFORE the queue starts: without it the lanes would
    // drain inside the first act tick and there would be nothing to cancel.
    armPendingGate()
    await doAct(() => harness.controller.startUpload())
    await until(() => harness.controller.uploading)
    await doAct(() => harness.controller.cancelUpload())
    releasePendingGate()
    await until(() => !harness.controller.uploading)
    expect(harness.controller.phase).toBe('review')
    // POO-385 pool: BOTH entries rode lanes, and here the cancel lost the
    // race (the mock's PUTs complete on release) — an upload that finished
    // keeps its honest success, never a fabricated cancelled face.
    expect(harness.controller.entries.find((entry) => entry.displayName === 'slow.md')?.status).toBe('success')
    expect(harness.controller.entries.find((entry) => entry.displayName === 'later.md')?.status).toBe('success')
    // The rewind means no settled report fired.
    expect(harness.settled).toHaveLength(0)
  })

  it('a cancel is not a failure: the stopped entries land in the neutral cancelled state', async () => {
    const harness = mountHarness({
      'slow.md': { answers: ['ok'], calls: 0 },
      'later.md': { answers: ['ok'], calls: 0 },
    })
    await doAct(() => harness.controller.beginFilesBatch(['/x/slow.md', '/x/later.md']))
    // The in-flight transfers die when the queue is torn down (the mock's
    // rejectWith simulates the aborted PUTs) — the old code marked those
    // entries FAILED (the ✗), which reads as "the upload broke".
    armPendingGate(Object.assign(new Error('aborted'), { code: 'pc_upload_failed' }))
    await doAct(() => harness.controller.startUpload())
    await until(() => harness.controller.uploading)
    await doAct(() => harness.controller.cancelUpload())
    releasePendingGate()
    await until(() => !harness.controller.uploading)
    // POO-385 pool: both entries were in flight and both died aborted.
    const slow = harness.controller.entries.find((entry) => entry.displayName === 'slow.md')
    expect(slow?.status).toBe('cancelled')
    // No failure copy on a cancelled row — it is the user's own stop.
    expect(slow?.errorKey).toBeNull()
    expect(harness.controller.failedCount).toBe(0)
    expect(harness.controller.cancelledCount).toBe(2)
    expect(harness.settled).toHaveLength(0)

    // The cancelled entries re-run with the next start (only success is kept).
    pendingGate = null
    await doAct(() => harness.controller.startUpload())
    await until(() => harness.controller.settled)
    expect(harness.controller.entries.find((entry) => entry.displayName === 'slow.md')?.status).toBe('success')
    expect(harness.controller.entries.find((entry) => entry.displayName === 'later.md')?.status).toBe('success')
  })

  // ----------------------------------------------------------------
  // POO-385 — the 4-lane pool over ONE snapshot
  // ----------------------------------------------------------------

  it('runs at most PC_BATCH_CONCURRENCY (4) uploads in flight over one snapshot', async () => {
    const names = Array.from({ length: 10 }, (_, index) => `file-${index}.md`)
    const scripts: Record<string, UploadScript> = Object.fromEntries(names.map((name) => [name, { answers: ['ok'], calls: 0 }]))
    const harness = mountHarness(scripts)
    await doAct(() => harness.controller.beginFilesBatch(names.map((name) => `/x/${name}`)))
    await until(() => harness.controller.selectedCount === 10)
    // Every lane holds its upload until the barrier releases — the in-flight
    // count stabilizes at exactly the lane count, never above it.
    submitBarrier = new Promise<void>((resolve) => { submitBarrierResolve = resolve })
    await doAct(() => harness.controller.startUpload())
    await until(() => maxInFlight === 4)
    expect(maxInFlight).toBeLessThanOrEqual(4)
    await doAct(() => submitBarrierResolve?.())
    await until(() => harness.controller.settled)
    expect(harness.uploads).toHaveLength(10)
    expect(harness.settled.at(-1)).toEqual({ succeeded: 10, failed: 0 })
  })

  it('cancel aborts the IN-FLIGHT uploads via their tokens; un-started entries stay pending', async () => {
    const names = Array.from({ length: 6 }, (_, index) => `cut-${index}.md`)
    const scripts: Record<string, UploadScript> = Object.fromEntries(names.map((name) => [name, { answers: ['ok'], calls: 0 }]))
    const harness = mountHarness(scripts)
    await doAct(() => harness.controller.beginFilesBatch(names.map((name) => `/x/${name}`)))
    await until(() => harness.controller.selectedCount === 6)
    // Four lanes fill; entries 5 and 6 have not started when cancel lands.
    armPendingGate(Object.assign(new Error('pc upload cancelled'), { code: 'pc_upload_cancelled' }))
    await doAct(() => harness.controller.startUpload())
    await until(() => maxInFlight === 4)
    await doAct(() => harness.controller.cancelUpload())
    // The immediate-abort discipline: one pcCancelUpload per IN-FLIGHT entry
    // (4), none for the un-started two.
    await until(() => harness.cancelCalls.length === 4)
    releasePendingGate()
    await until(() => !harness.controller.uploading)
    expect(harness.controller.phase).toBe('review')
    const statuses = harness.controller.entries.map((entry) => entry.status)
    expect(statuses.filter((status) => status === 'cancelled')).toHaveLength(4)
    expect(statuses.filter((status) => status === 'pending')).toHaveLength(2)
    expect(harness.controller.failedCount).toBe(0)
    // No settled report fired — the user rewinds to review instead.
    expect(harness.settled).toHaveLength(0)
  })
})

describe('useBatchUpload — upload progress percent (POO-385 review F10)', () => {
  it('a throttled progress event names the in-flight row: sentBytes/totalBytes ride the entry', async () => {
    // Hold the submission in-flight, push an engine tap for its token, then
    // assert the row model carries the byte progress (the view renders
    // floor(sent/total*100)% from exactly these fields).
    const harness = mountHarness({ 'slow.md': { answers: ['ok'], calls: 0 } })
    await doAct(() => harness.controller.beginFilesBatch(['/x/slow.md']))
    await until(() => harness.controller.selectedCount === 1)
    armPendingGate()
    await doAct(() => harness.controller.startUpload())
    await until(() => harness.progressListeners.length > 0)
    await until(() => harness.submitInputs.length === 1)
    const token = harness.submitInputs[0]!.uploadToken!
    await until(() => harness.controller.entries[0]?.status === 'uploading')

    // No event yet → no byte counts (the row keeps its bare spinner).
    expect(harness.controller.entries[0]?.sentBytes).toBeUndefined()
    expect(harness.controller.entries[0]?.totalBytes).toBeUndefined()

    // The engine's throttled tap arrives (the main process pushes per token).
    await doAct(() => {
      for (const listener of harness.progressListeners) {
        listener({ uploadToken: token, sentBytes: 256, totalBytes: 1024 })
        // An unknown token must not touch any row.
        listener({ uploadToken: 'tok-unknown-000001', sentBytes: 999, totalBytes: 1000 })
      }
    })
    expect(harness.controller.entries[0]?.sentBytes).toBe(256)
    expect(harness.controller.entries[0]?.totalBytes).toBe(1024)

    // A later tap updates in place (25% → 75%).
    await doAct(() => {
      for (const listener of harness.progressListeners) {
        listener({ uploadToken: token, sentBytes: 768, totalBytes: 1024 })
      }
    })
    expect(harness.controller.entries[0]?.sentBytes).toBe(768)

    releasePendingGate()
    await until(() => harness.controller.settled)
    // A settled row's counts stay (the badge no longer renders them).
    expect(harness.controller.entries[0]?.status).toBe('success')
  })
})
