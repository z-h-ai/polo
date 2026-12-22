/**
 * POO-450 (U7, mechanism 4) — the autosave state machine
 * `clean → dirty →(停手 1000ms)→ saving → written | failed`, driven on a
 * manual clock with a stubbed write bridge:
 * stop-typing debounce, in-flight merge, io-error backoff 1/2/4…≤30s,
 * new-change immediate retry, conflict/grant-required reporting without
 * auto-retry, and the 「已保存」 3s flash.
 *
 * Run per-file: `bun test ./apps/electron/src/renderer/components/file-editor/__tests__/auto-save.isolated.ts`
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import * as registry from '../fileEditorRegistry'
import { setFileEditorClockForTests } from '../fileEditorRegistry'
import {
  notifyEditorContentChanged,
  flushEditorSave,
  backoffDelayMs,
  setFileEditorBridgeForTests,
  __resetAutoSaveForTests,
} from '../useAutoSave'
import { ManualClock, deferred } from './manual-clock'
import type { FileWriteTextInput, FileWriteTextResult } from '@polo-ai/shared/protocol'

const PATH = '/tmp/session/notes.md'
const REV1 = '1'.repeat(64)

interface WriteCall {
  input: FileWriteTextInput
  resolve: (result: FileWriteTextResult) => void
  reject: (error: unknown) => void
}

/** Flush the microtask queue — promise.then(settle) is never synchronous. */
const settleMicrotasks = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

async function settleOk(call: WriteCall, rev: string): Promise<void> {
  call.resolve({ status: 'written', rev, sizeBytes: 10, historyId: null })
  await settleMicrotasks()
}

async function settleFail(call: WriteCall, result: FileWriteTextResult): Promise<void> {
  call.resolve(result)
  await settleMicrotasks()
}

async function settleIoError(call: WriteCall): Promise<void> {
  call.reject(new Error('EACCES'))
  await settleMicrotasks()
}

function setup() {
  const clock = new ManualClock()
  setFileEditorClockForTests(clock)
  const calls: WriteCall[] = []
  setFileEditorBridgeForTests({
    fileWriteText(input: FileWriteTextInput): Promise<FileWriteTextResult> {
      const { promise, resolve, reject } = deferred<FileWriteTextResult>()
      calls.push({ input, resolve, reject })
      return promise
    },
  })
  registry.register(PATH)
  registry.markLoaded(PATH, { content: 'v1', rev: REV1, eol: 'lf', bom: false, describe: null })
  return { clock, calls }
}

beforeEach(() => {
  __resetAutoSaveForTests()
})

afterEach(() => {
  __resetAutoSaveForTests()
  setFileEditorClockForTests(null)
})

describe('POO-450 U7 autosave: debounce → saving → written', () => {
  it('writes once after the 1s stop-typing debounce and flashes 「已保存」 for 3s', async () => {
    const { clock, calls } = setup()

    notifyEditorContentChanged(PATH, 'v2')
    expect(registry.getSnapshot(PATH)?.savePhase).toBe('dirty')
    expect(registry.getSnapshot(PATH)?.hasUnwrittenChanges).toBe(true)
    expect(calls.length).toBe(0)

    // Typing again resets the debounce.
    clock.advance(900)
    notifyEditorContentChanged(PATH, 'v2b')
    clock.advance(900)
    expect(calls.length).toBe(0)

    clock.advance(100)
    expect(calls.length).toBe(1)
    expect(calls[0].input).toEqual({
      path: PATH,
      content: 'v2b',
      baseRev: REV1,
      eol: 'lf',
      bom: false,
      reason: 'self-save',
      origin: { kind: 'user' },
    })
    expect(registry.getSnapshot(PATH)?.savePhase).toBe('saving')

    await settleOk(calls[0], '2'.repeat(64))
    expect(registry.getSnapshot(PATH)?.savePhase).toBe('clean')
    expect(registry.getSnapshot(PATH)?.lastWrittenRev).toBe('2'.repeat(64))
    expect(registry.getSnapshot(PATH)?.hasUnwrittenChanges).toBe(false)
    expect(registry.getSnapshot(PATH)?.savedFlashVisible).toBe(true)

    clock.advance(2999)
    expect(registry.getSnapshot(PATH)?.savedFlashVisible).toBe(true)
    clock.advance(1)
    expect(registry.getSnapshot(PATH)?.savedFlashVisible).toBe(false)
  })

  it('typing back to the written content never writes', () => {
    const { clock, calls } = setup()
    notifyEditorContentChanged(PATH, 'v1')
    clock.advance(5000)
    expect(calls.length).toBe(0)
    expect(registry.getSnapshot(PATH)?.savePhase).toBe('clean')
    expect(registry.getSnapshot(PATH)?.hasUnwrittenChanges).toBe(false)
  })
})

describe('POO-450 U7 autosave: in-flight merge (one writer per file)', () => {
  it('keeps exactly one write in flight and merges typed changes into the next', async () => {
    const { clock, calls } = setup()

    notifyEditorContentChanged(PATH, 'A')
    clock.advance(1000)
    expect(calls.length).toBe(1)

    // Changes during the write do NOT start a second write.
    notifyEditorContentChanged(PATH, 'B')
    clock.advance(10_000)
    expect(calls.length).toBe(1)
    expect(registry.getSnapshot(PATH)?.savePhase).toBe('saving')
    expect(registry.getPendingContent(PATH)).toBe('B')

    // Settling write 1 sees the merged change and schedules the next write.
    await settleOk(calls[0], '2'.repeat(64))
    expect(registry.getSnapshot(PATH)?.savePhase).toBe('dirty')
    expect(registry.getSnapshot(PATH)?.savedFlashVisible).toBe(true)
    clock.advance(999)
    expect(calls.length).toBe(1)
    clock.advance(1)
    expect(calls.length).toBe(2)
    expect(calls[1].input.content).toBe('B')
    expect(calls[1].input.baseRev).toBe('2'.repeat(64))

    await settleOk(calls[1], '3'.repeat(64))
    expect(registry.getSnapshot(PATH)?.savePhase).toBe('clean')
  })
})

describe('POO-450 U7 autosave: flush bypasses the debounce', () => {
  it('writes immediately on flush', async () => {
    const { clock, calls } = setup()
    notifyEditorContentChanged(PATH, 'v2')
    const flushPromise = flushEditorSave(PATH)
    expect(calls.length).toBe(1)
    calls[0].resolve({ status: 'written', rev: '2'.repeat(64), sizeBytes: 10, historyId: null })
    await flushPromise
    await settleMicrotasks()
    expect(registry.getSnapshot(PATH)?.savePhase).toBe('clean')
    // No stray debounce timer fires afterwards.
    clock.advance(5000)
    expect(calls.length).toBe(1)
  })
})

describe('POO-450 U7 autosave: io-error backoff 1/2/4…≤30s + immediate retry on change', () => {
  it('retries with the documented backoff schedule and resets on success', async () => {
    const { clock, calls } = setup()
    notifyEditorContentChanged(PATH, 'v2')
    clock.advance(1000)

    for (const [attempt, delay] of [[1, 1000], [2, 2000], [3, 4000], [4, 8000], [5, 16_000], [6, 30_000], [7, 30_000]] as const) {
      await settleIoError(calls[attempt - 1])
      expect(registry.getSnapshot(PATH)?.savePhase).toBe('failed')
      expect(registry.getSnapshot(PATH)?.failure).toMatchObject({ kind: 'io-error' })
      expect(registry.getSnapshot(PATH)?.retryAttempt).toBe(attempt)
      // Content is preserved across failures.
      expect(registry.getPendingContent(PATH)).toBe('v2')
      clock.advance(delay - 1)
      expect(calls.length).toBe(attempt)
      clock.advance(1)
      expect(calls.length).toBe(attempt + 1)
    }

    // Recovery: the next attempt succeeds and the schedule resets.
    await settleOk(calls[7], '2'.repeat(64))
    expect(registry.getSnapshot(PATH)?.savePhase).toBe('clean')
    expect(registry.getSnapshot(PATH)?.retryAttempt).toBe(0)
  })

  it('a new change during failed retries via the debounce instead of the backoff timer', async () => {
    const { clock, calls } = setup()
    notifyEditorContentChanged(PATH, 'v2')
    clock.advance(1000)
    await settleIoError(calls[0])
    expect(registry.getSnapshot(PATH)?.savePhase).toBe('failed')

    // The backoff timer is armed for 1s — a change supersedes it and retries
    // right after the normal 1s debounce with the NEW content.
    notifyEditorContentChanged(PATH, 'v3')
    clock.advance(1000)
    expect(calls.length).toBe(2)
    expect(calls[1].input.content).toBe('v3')
  })
})

describe('POO-450 U7 autosave: conflict and grant-required need a user decision', () => {
  it('reports a baseRev conflict without auto-retrying (U13/U9 own the card)', async () => {
    const { clock, calls } = setup()
    notifyEditorContentChanged(PATH, 'v2')
    clock.advance(1000)
    await settleFail(calls[0], { status: 'conflict', currentRev: 'f'.repeat(64) })

    const snapshot = registry.getSnapshot(PATH)
    expect(snapshot?.savePhase).toBe('failed')
    expect(snapshot?.failure).toEqual({ kind: 'conflict', currentRev: 'f'.repeat(64) })
    expect(snapshot?.conflict).toMatchObject({ currentRev: 'f'.repeat(64) })
    expect(registry.getPendingContent(PATH)).toBe('v2')

    // No backoff churn: time passing never retries a conflict.
    clock.advance(120_000)
    expect(calls.length).toBe(1)
  })

  it('records a grant-required request for U12 without auto-retrying', async () => {
    const { clock, calls } = setup()
    notifyEditorContentChanged(PATH, 'v2')
    clock.advance(1000)
    await settleFail(calls[0], { status: 'grant-required' })

    const snapshot = registry.getSnapshot(PATH)
    expect(snapshot?.savePhase).toBe('failed')
    expect(snapshot?.failure).toEqual({ kind: 'grant-required' })
    expect(snapshot?.grantRequests.length).toBe(1)
    clock.advance(120_000)
    expect(calls.length).toBe(1)
  })

  it('a refused write stays failed and recovers only through a new change', async () => {
    const { clock, calls } = setup()
    notifyEditorContentChanged(PATH, 'v2')
    clock.advance(1000)
    await settleFail(calls[0], { status: 'refused', reason: 'out-of-scope' })
    expect(registry.getSnapshot(PATH)?.failure).toEqual({ kind: 'refused', reason: 'out-of-scope' })

    clock.advance(120_000)
    expect(calls.length).toBe(1)

    // The next change retries through the normal debounce path.
    notifyEditorContentChanged(PATH, 'v3')
    clock.advance(1000)
    expect(calls.length).toBe(2)
    expect(calls[1].input.content).toBe('v3')
  })
})

describe('POO-450 U7 autosave: backoffDelayMs', () => {
  it('doubles from 1s and caps at 30s', () => {
    expect(backoffDelayMs(1)).toBe(1000)
    expect(backoffDelayMs(2)).toBe(2000)
    expect(backoffDelayMs(3)).toBe(4000)
    expect(backoffDelayMs(5)).toBe(16_000)
    expect(backoffDelayMs(6)).toBe(30_000)
    expect(backoffDelayMs(50)).toBe(30_000)
  })
})
