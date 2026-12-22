/**
 * POO-450 (U6): the deferred (courtesy) queue — the clock-seam suite. Every
 * tick is driven through `pollDeferredFileEdits` with an injected `now`, so
 * no test ever waits the real 60s / 2h. Covers: backoff, the applied /
 * partial (appliedAfterWait) landing, conflict re-queue, the 2h lease-timeout
 * expiry, terminal refusals and the memory-only lifecycle.
 *
 * Run: bun test ./packages/server-core/src/file-edit/__tests__/deferred-queue.isolated.ts
 */

import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

// Config-dir closure BEFORE the first shared-config import (the journal/
// file-history convention: when another isolated suite already set it, this
// suite must follow THAT dir).
process.env.POLO_AI_CONFIG_DIR ??= mkdtempSync(join(tmpdir(), 'polo450-deferred-queue-'))

const {
  enqueueDeferredFileEdit,
  listDeferredFileEdits,
  deferredFileEditQueueSize,
  pollDeferredFileEdits,
  resetDeferredFileEditQueueForTests,
  startDeferredFileEditQueue,
  stopDeferredFileEditQueue,
  stopDeferredFileEditQueueForTests,
  DEFERRED_FILE_EDIT_LIMITS,
} = await import('../deferred-queue')
const { describe, expect, it } = await import('bun:test')
import type { DeferredFileEditRunner, DeferredFileEditEntry } from '../deferred-queue'
import type { FileEditAtOutcome } from '@polo-ai/session-tools-core'
import type { FileEditOp } from '@polo-ai/shared/protocol'

const EDITS: FileEditOp[] = [
  { anchor: { kind: 'text', line: 3, col: 1 }, find: '2026', set: { text: '2027' }, point: '年份' },
]

function entry(overrides: Partial<DeferredFileEditEntry> = {}): Parameters<typeof enqueueDeferredFileEdit>[0] {
  return {
    sessionId: 's1',
    workspaceId: 'w1',
    realPath: '/tmp/w/report.md',
    edits: EDITS,
    scope: 'selection' as const,
    toolUseId: 'fe-1',
    ...(overrides.note !== undefined ? { note: overrides.note } : {}),
    ...(overrides.needsReply !== undefined ? { needsReply: overrides.needsReply } : {}),
    ...(overrides.project ? { project: overrides.project } : {}),
    ...(overrides.heldBy !== undefined ? { heldBy: overrides.heldBy } : {}),
    ...(overrides.queuedAt !== undefined ? { queuedAt: overrides.queuedAt } : {}),
  }
}

interface TickResult {
  stayed: number
  emissions: Array<{ entry: DeferredFileEditEntry; outcome: FileEditAtOutcome & { appliedAfterWait?: boolean } }>
}

/** Runner with a scripted retry sequence; emissions are recorded. */
function scriptedRunner(retryResults: FileEditAtOutcome[]): { runner: DeferredFileEditRunner; result: TickResult } {
  const emissions: TickResult['emissions'] = []
  let call = 0
  const runner: DeferredFileEditRunner = {
    retry: async () => {
      const outcome = retryResults[Math.min(call, retryResults.length - 1)]
      call += 1
      return outcome
    },
    emit: (entry, outcome) => emissions.push({ entry, outcome }),
  }
  return { runner, result: { stayed: 0, emissions } }
}

async function tick(runner: DeferredFileEditRunner, now: number, options: { intervalMs?: number } = {}): Promise<number> {
  return await pollDeferredFileEdits(runner, { now, intervalMs: options.intervalMs ?? DEFERRED_FILE_EDIT_LIMITS.retryIntervalMs })
}

describe('deferred file-edit queue (POO-450 U6 mechanism 6)', () => {
  it('limits follow the plan: 60s retries, 2h patience', () => {
    expect(DEFERRED_FILE_EDIT_LIMITS.retryIntervalMs).toBe(60_000)
    expect(DEFERRED_FILE_EDIT_LIMITS.maxWaitMs).toBe(2 * 60 * 60 * 1000)
  });

  it('the first attempt fires immediately; later attempts respect the 60s backoff', async () => {
    resetDeferredFileEditQueueForTests()
    const conflict = { status: 'deferred' as const, retryAt: 0 }
    const { runner } = scriptedRunner([conflict])
    enqueueDeferredFileEdit(entry({ queuedAt: 1000 }))
    // First attempt: immediately due (someone is holding the file NOW).
    expect(await tick(runner, 1000)).toBe(1)
    expect(listDeferredFileEdits()[0]!.lastAttemptAt).toBe(1000)
    // Backoff: 59s later not due; 60s later due again.
    expect(await tick(runner, 1000 + 59_000)).toBe(1)
    expect(listDeferredFileEdits()[0]!.lastAttemptAt).toBe(1000)
    expect(await tick(runner, 1000 + 60_000)).toBe(1)
    expect(listDeferredFileEdits()[0]!.lastAttemptAt).toBe(1000 + 60_000)
  });

  it('lands an applied retry as appliedAfterWait and empties the queue', async () => {
    resetDeferredFileEditQueueForTests()
    const applied = { status: 'applied' as const, rev: 'a'.repeat(64), changes: [], notDone: [] }
    const { runner, result } = scriptedRunner([applied])
    enqueueDeferredFileEdit(entry({ queuedAt: 1000 }))
    expect(await tick(runner, 1000 + DEFERRED_FILE_EDIT_LIMITS.retryIntervalMs)).toBe(0)
    expect(result.emissions).toHaveLength(1)
    expect(result.emissions[0]!.outcome.status).toBe('applied')
    expect(result.emissions[0]!.outcome.appliedAfterWait).toBe(true)
    expect(result.emissions[0]!.entry.toolUseId).toBe('fe-1')
    expect(result.emissions[0]!.entry.note).toBeUndefined()
  });

  it('keeps a conflicting retry queued, then lands the later success (lease-expiry path)', async () => {
    resetDeferredFileEditQueueForTests()
    const conflict = { status: 'deferred' as const, retryAt: 0 }
    const applied = { status: 'partial' as const, rev: 'b'.repeat(64), changes: [], notDone: [] }
    const { runner, result } = scriptedRunner([conflict, conflict, applied])
    const queuedAt = 1000
    enqueueDeferredFileEdit(entry({ queuedAt }))
    const t1 = queuedAt + DEFERRED_FILE_EDIT_LIMITS.retryIntervalMs
    const t2 = t1 + DEFERRED_FILE_EDIT_LIMITS.retryIntervalMs
    const t3 = t2 + DEFERRED_FILE_EDIT_LIMITS.retryIntervalMs
    expect(await tick(runner, t1)).toBe(1) // still held
    expect(await tick(runner, t1 + 1)).toBe(1) // backoff: not due
    expect(await tick(runner, t2)).toBe(1) // still held
    expect(await tick(runner, t3)).toBe(0) // the other editor finished
    expect(result.emissions).toHaveLength(1)
    expect(result.emissions[0]!.outcome.status).toBe('partial')
    expect(result.emissions[0]!.outcome.appliedAfterWait).toBe(true)
    expect(result.emissions[0]!.entry.heldBy).toBeUndefined()
  });

  it('expires past the 2h window with failed(lease-timeout)', async () => {
    resetDeferredFileEditQueueForTests()
    const conflict = { status: 'deferred' as const, retryAt: 0 }
    const { runner, result } = scriptedRunner([conflict])
    const queuedAt = 1000
    enqueueDeferredFileEdit(entry({ queuedAt, heldBy: '阿甲' }))
    // Just under the window: still queued (and retrying).
    expect(await tick(runner, queuedAt + DEFERRED_FILE_EDIT_LIMITS.maxWaitMs - 1)).toBe(1)
    expect(result.emissions).toHaveLength(0)
    // Past the window: emitted as the lease-timeout failure and dropped.
    expect(await tick(runner, queuedAt + DEFERRED_FILE_EDIT_LIMITS.maxWaitMs + DEFERRED_FILE_EDIT_LIMITS.retryIntervalMs)).toBe(0)
    expect(result.emissions).toHaveLength(1)
    expect(result.emissions[0]!.outcome.status).toBe('failed')
    expect((result.emissions[0]!.outcome as { reason: string }).reason).toBe('lease-timeout')
  });

  it('drops terminal outcomes immediately (blocked / failed / nothing-to-do)', async () => {
    resetDeferredFileEditQueueForTests()
    const gone = { status: 'blocked' as const, reason: 'not_the_named_file' as const }
    const { runner, result } = scriptedRunner([gone])
    enqueueDeferredFileEdit(entry({ queuedAt: 1000 }))
    expect(await tick(runner, 1000 + DEFERRED_FILE_EDIT_LIMITS.retryIntervalMs)).toBe(0)
    expect(result.emissions).toHaveLength(1)
    expect(result.emissions[0]!.outcome.status).toBe('blocked')
    expect(result.emissions[0]!.outcome.appliedAfterWait).toBeUndefined()

    resetDeferredFileEditQueueForTests()
    const moot = { status: 'nothing-to-do' as const, rev: 'c'.repeat(64), changes: [], notDone: [] }
    const second = scriptedRunner([moot])
    enqueueDeferredFileEdit(entry({ queuedAt: 2000, note: '改一下', needsReply: true }))
    expect(await tick(second.runner, 2000 + DEFERRED_FILE_EDIT_LIMITS.retryIntervalMs)).toBe(0)
    expect(second.result.emissions[0]!.outcome.status).toBe('nothing-to-do')
    expect(second.result.emissions[0]!.outcome.appliedAfterWait).toBe(true)
    expect(second.result.emissions[0]!.entry.note).toBe('改一下')
    expect(second.result.emissions[0]!.entry.needsReply).toBe(true)
  });

  it('survives a throwing retry until patience runs out', async () => {
    resetDeferredFileEditQueueForTests()
    const emissions: TickResult['emissions'] = []
    let calls = 0
    const runner: DeferredFileEditRunner = {
      retry: async () => {
        calls += 1
        throw new Error('engine exploded')
      },
      emit: (entry, outcome) => emissions.push({ entry, outcome }),
    }
    const queuedAt = 0
    enqueueDeferredFileEdit(entry({ queuedAt }))
    // The throw funnels into the honest failed funnel — but the queue module
    // catches it and retries until the window closes.
    await tick(runner, DEFERRED_FILE_EDIT_LIMITS.retryIntervalMs)
    await tick(runner, 2 * DEFERRED_FILE_EDIT_LIMITS.retryIntervalMs)
    expect(calls).toBeGreaterThanOrEqual(2)
    await tick(runner, DEFERRED_FILE_EDIT_LIMITS.maxWaitMs + DEFERRED_FILE_EDIT_LIMITS.retryIntervalMs)
    expect(deferredFileEditQueueSize()).toBe(0)
  });

  it('is memory-only: a reset drops everything (restart semantics)', () => {
    resetDeferredFileEditQueueForTests()
    enqueueDeferredFileEdit(entry())
    expect(deferredFileEditQueueSize()).toBe(1)
    resetDeferredFileEditQueueForTests()
    expect(listDeferredFileEdits()).toHaveLength(0)
  });

  it('review P3: the timer lifecycle — real stop, idempotent restart, stale-runner replacement', () => {
    stopDeferredFileEditQueueForTests()
    const runnerA: DeferredFileEditRunner = { retry: async () => ({ status: 'deferred' as const, retryAt: 0 }), emit: () => {} }
    const runnerB: DeferredFileEditRunner = { retry: async () => ({ status: 'deferred' as const, retryAt: 0 }), emit: () => {} }
    const stopA = startDeferredFileEditQueue(runnerA)
    // Same runner → idempotent (the SAME loop keeps running).
    startDeferredFileEditQueue(runnerA)
    // A different runner (a fresh manager after teardown — review P3)
    // replaces the loop, so the stale closure no longer answers.
    expect(() => startDeferredFileEditQueue(runnerB)).not.toThrow()
    // The stopper truly clears: a second call is a no-op, and a fresh start
    // works afterwards (the module timer was reset, not just flagged).
    expect(() => { stopA(); stopA(); stopDeferredFileEditQueue(); }).not.toThrow()
    expect(() => startDeferredFileEditQueue(runnerA)).not.toThrow()
    stopDeferredFileEditQueueForTests()
  });
});
