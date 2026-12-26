import { describe, expect, it, mock } from 'bun:test'

// Same seams as scheduler-run.test.ts: pin the pm project service to one
// project so the definition refresh works in isolation.
mock.module('../../project-members/service', () => ({
  pmListProjects: async () => ({ projects: [{ id: 'prj_conc' }] }),
  // POO-537: the archived partition the scheduler merges in (HOME5-A-11);
  // empty here — the sibling scheduler-archive-merge.test.ts owns the merge.
  pmListArchivedProjects: async () => ({ projects: [] }),
  pmListProductSpacesR3: async () => ({ enterpriseSummaries: [], spaces: { personalProductSpaceId: 'space-personal' } }),
}))

import {
  MAX_CONCURRENT_RUNS,
  ProjectAutomationScheduler,
  type ProjectAutomationSchedulerDeps,
} from '../scheduler'
import type { ProjectAutomationsAdmin } from '../admin-client'
import type {
  AppendAutomationRunRecordInput,
  ProjectAutomationRunRecord,
  ProjectAutomationWithRecords,
} from '@polo-ai/shared/admin/project-automations-contract'
import { setRuntimeActiveProductSpace, setRuntimeActiveProductSpaceAccount } from '../../runtime/product-space-executions'

/**
 * POO-503 (审查 V1): the local concurrency ceiling. Every dispatch holds a
 * slot; with the ceiling reached further dispatches PARK in a FIFO queue
 * (manual runs enter at the FRONT) and start automatically when a slot
 * frees — the caller is never blocked. Slots are released at: any settlement
 * (ok/failed/skipped), a pre-run failure, and a rejected claim. Every STARTED
 * run carries a watchdog so a turn that never reaches the settlement hook
 * cannot hold its slot forever.
 */

const ACCOUNT = 'account-1'
const PROJECT_ID = 'prj_conc'
const AUTOMATION_ID = '99999999-9999-4999-8999-999999999999'

setRuntimeActiveProductSpace('space-personal', 'personal')
setRuntimeActiveProductSpaceAccount(ACCOUNT)

function makeAutomation(overrides: Partial<ProjectAutomationWithRecords> = {}): ProjectAutomationWithRecords {
  return {
    id: AUTOMATION_ID,
    projectId: PROJECT_ID,
    name: '并发受限的任务',
    kind: 'triggered',
    schedule: { freq: 'daily', time: '09:00' },
    trigger: { event: 'labelAdd', labelId: 'lbl-conc' },
    instruction: '整理今天的待办',
    enabled: true,
    pausedReason: null,
    consecutiveFailures: 0,
    createdByAccountId: ACCOUNT,
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-22T00:00:00.000Z',
    recentRecords: [],
    ...overrides,
  }
}

/** A record stamped at `now` — keeps the startup catch-up a no-op so the
 * test's explicit dispatches own the slots. */
function handledAt(nowMs: number): ProjectAutomationRunRecord {
  return {
    id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    automationId: AUTOMATION_ID,
    ts: new Date(nowMs).toISOString(),
    status: 'ok',
    result: null,
    reason: null,
    credits: null,
    sessionId: null,
    makeupOf: null,
    device: 'device-a',
    createdAt: new Date(nowMs).toISOString(),
  }
}

interface Harness {
  scheduler: ProjectAutomationScheduler
  records: Array<{ projectId: string; automationId: string; input: AppendAutomationRunRecordInput }>
  /** executeRun call order — one entry per STARTED run. */
  startedRunIds: string[]
  /** The automation id of each STARTED run, matching startedRunIds by index. */
  startedAutomationIds: string[]
  /** Run sessions whose live turn the watchdog cancelled (A6 L1). */
  cancelledSessions: string[]
  /** The settlement hooks matching startedRunIds by index. */
  settle(index: number, outcome: Parameters<ProjectAutomationScheduler['onRunSettled']>[1]): Promise<void>
  claimClaimed: { value: boolean }
  /** When true, the claim call itself THROWS (network error / 5xx — A1). */
  claimThrows: { value: boolean }
  /** The raw slot counter (white-box assertion on the semaphore). */
  activeRuns(): number
  runIds(): string[]
  isRunPending(runId: string): boolean
  refreshWith(automation: ProjectAutomationWithRecords): Promise<void>
  refreshAllWith(automations: ProjectAutomationWithRecords[]): Promise<void>
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** Poll until `cond` holds — queued starts ride releaseSlot's sync handoff
 * plus async claim chains, so poll instead of timing exact ticks. */
async function waitFor(cond: () => boolean, timeoutMs = 2_000): Promise<void> {
  const startedAt = Date.now()
  while (!cond()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error('waitFor timed out')
    await wait(5)
  }
}

function makeHarness(options: { maxConcurrentRuns: number; runWatchdogMs?: number } ): Harness {
  const records: Harness['records'] = []
  const startedRunIds: string[] = []
  const startedAutomationIds: string[] = []
  const cancelledSessions: string[] = []
  const runIds: string[] = []
  const claimClaimed = { value: true }
  const claimThrows = { value: false }
  let listed: ProjectAutomationWithRecords[] = [makeAutomation()]

  const admin = {
    listProjectAutomations: async () => ({
      contractVersion: 1,
      projectId: PROJECT_ID,
      revision: 'rev',
      automations: listed,
    }),
    claimProjectAutomationRun: async () => {
      if (claimThrows.value) throw new Error('claim failed: admin unreachable (simulated 5xx)')
      return {
        contractVersion: 1,
        automationId: AUTOMATION_ID,
        scheduledTs: new Date().toISOString(),
        claimed: claimClaimed.value,
        holder: claimClaimed.value ? undefined : 'other-device',
      }
    },
    appendProjectAutomationRecord: async (projectId: string, automationId: string, input: AppendAutomationRunRecordInput) => {
      records.push({ projectId, automationId, input })
      return {
        contractVersion: 1,
        automationId,
        record: { id: `record-${records.length}`, automationId, createdAt: new Date().toISOString() },
        automation: { ...listed.find((a) => a.id === automationId) ?? makeAutomation(), pausedReason: null },
      }
    },
  } as unknown as ProjectAutomationsAdmin

  const deps: ProjectAutomationSchedulerDeps = {
    getAdmin: () => admin,
    getAccountId: () => ACCOUNT,
    getDevice: () => 'device-a',
    executeRun: async ({ automation, runId }) => {
      runIds.push(runId)
      startedRunIds.push(runId)
      startedAutomationIds.push(automation.id)
      return { sessionId: `sess-${runIds.length}` }
    },
    // A6 (L1): the watchdog's silent turn cancel — recorded so tests can pin
    // the subprocess-reclaim handoff.
    cancelRunSessionTurn: (sessionId) => { cancelledSessions.push(sessionId) },
    getSessionContext: () => ({ projectId: PROJECT_ID, automationInitiated: false }),
    notifyAutomationEvent: () => {},
    // The retry ladder must stay out of the way: a watchdog failure writes
    // its record but the retry timer must not fire inside the test window.
    retryDelaysMs: [60_000, 60_000],
    maxConcurrentRuns: options.maxConcurrentRuns,
    ...(options.runWatchdogMs !== undefined ? { runWatchdogMs: options.runWatchdogMs } : {}),
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  }

  const scheduler = new ProjectAutomationScheduler(deps)
  return {
    scheduler,
    records,
    startedRunIds,
    startedAutomationIds,
    cancelledSessions,
    settle: (index, outcome) => scheduler.onRunSettled(runIds[index]!, outcome),
    claimClaimed,
    claimThrows,
    activeRuns: () => (scheduler as unknown as { activeRuns: number }).activeRuns,
    runIds: () => runIds,
    isRunPending: (runId) => scheduler.isRunPending(runId),
    refreshWith: async (automation) => {
      listed = [automation]
      await scheduler.refreshDefinitions()
    },
    refreshAllWith: async (automations) => {
      listed = automations
      await scheduler.refreshDefinitions()
    },
  }
}

describe('POO-503 V1: local concurrency ceiling', () => {
  it('exports a production ceiling of 2', () => {
    expect(MAX_CONCURRENT_RUNS).toBe(2)
  })

  it('maxConcurrentRuns: 1 — the second dispatch parks (accepted, not started) and auto-starts when the first settles', async () => {
    const now = Date.now()
    const harness = makeHarness({ maxConcurrentRuns: 1 })
    const { scheduler } = harness
    try {
      await harness.refreshWith(makeAutomation({ recentRecords: [handledAt(now)] }))
      scheduler.start()
      await wait(5)

      const first = await scheduler.runNow(AUTOMATION_ID)
      expect(first.accepted).toBe(true)
      expect(first.sessionId).toBe('sess-1')
      expect(harness.startedRunIds).toHaveLength(1)
      expect(harness.activeRuns()).toBe(1)

      // The second manual run is ACCEPTED but parks: no session yet.
      const second = await scheduler.runNow(AUTOMATION_ID)
      expect(second.accepted).toBe(true)
      expect(second.sessionId).toBeUndefined()
      expect(second.settled).toBeDefined()
      expect(harness.startedRunIds).toHaveLength(1)

      // The first settles → the parked run starts on its own.
      await harness.settle(0, { status: 'ok', summary: '第一个做完了', sessionId: 'sess-1' })
      await waitFor(() => harness.startedRunIds.length >= 2)
      expect(harness.activeRuns()).toBe(1)

      // The parked run's `settled` promise still carries the outcome.
      const secondSettled = scheduler.onRunSettled(harness.runIds()[1]!, { status: 'ok', summary: '第二个也做完了', sessionId: 'sess-2' })
      expect(await second.settled!).toMatchObject({ status: 'ok', summary: '第二个也做完了', sessionId: 'sess-2' })
      await secondSettled
      expect(harness.activeRuns()).toBe(0)
      expect(harness.records.map((r) => r.input.status)).toEqual(['ok', 'ok'])
    } finally {
      scheduler.stop()
    }
  })

  it('maxConcurrentRuns: 1 — a manual runNow of task B jumps the FIFO queue ahead of a parked trigger dispatch of task A (A9: two DISTINCT tasks, start order pinned)', async () => {
    const now = Date.now()
    const harness = makeHarness({ maxConcurrentRuns: 1 })
    const { scheduler, startedAutomationIds } = harness
    // Task B is a DIFFERENT automation — the start order must name tasks, not
    // just count runs (the old same-task shape passed even with the manual
    // dispatch demoted to the queue tail).
    const MANUAL_TASK_ID = '77777777-7777-4777-8777-777777777777'
    try {
      await harness.refreshAllWith([
        makeAutomation({ recentRecords: [handledAt(now)] }),
        makeAutomation({
          id: MANUAL_TASK_ID,
          name: '手动那个',
          trigger: { event: 'labelAdd', labelId: 'lbl-manual-b' },
        }),
      ])
      scheduler.start()
      await wait(5)

      // Occupy the slot with a manual run of task A.
      const first = await scheduler.runNow(AUTOMATION_ID)
      expect(first.accepted).toBe(true)

      // Task A's trigger dispatch parks at the TAIL.
      await scheduler.onSessionMetadataTransition('sess-src', { addedLabelIds: ['lbl-conc'] })
      expect(harness.startedRunIds).toHaveLength(1)

      // A manual runNow of task B parks at the HEAD (插队).
      const manual = await scheduler.runNow(MANUAL_TASK_ID)
      expect(manual.accepted).toBe(true)
      expect(harness.startedRunIds).toHaveLength(1)

      // Free the slot: the MANUAL task B starts first…
      await harness.settle(0, { status: 'ok', sessionId: 'sess-1' })
      await waitFor(() => startedAutomationIds.length >= 2)
      expect(startedAutomationIds[1]).toBe(MANUAL_TASK_ID)
      // …task A's trigger dispatch is still parked.
      expect(harness.activeRuns()).toBe(1)

      // B settles → task A's trigger dispatch finally starts.
      await scheduler.onRunSettled(harness.runIds()[1]!, { status: 'ok', sessionId: 'sess-2' })
      await waitFor(() => startedAutomationIds.length >= 3)
      expect(startedAutomationIds[2]).toBe(AUTOMATION_ID)
      expect(harness.activeRuns()).toBe(1)
      await scheduler.onRunSettled(harness.runIds()[2]!, { status: 'ok', sessionId: 'sess-3' })
      expect(harness.activeRuns()).toBe(0)
    } finally {
      scheduler.stop()
    }
  })

  it('A1: a THROWN claim releases the slot — repeated claim errors do not wedge the scheduler', async () => {
    const now = Date.now()
    const harness = makeHarness({ maxConcurrentRuns: 2 })
    const { scheduler, claimThrows } = harness
    try {
      await harness.refreshWith(makeAutomation({ recentRecords: [handledAt(now)] }))
      scheduler.start()
      await wait(5)

      // Two claim errors in a row (MAX_CONCURRENT_RUNS = 2): each must free
      // its slot — two leaked slots used to park every later dispatch until
      // restart.
      claimThrows.value = true
      const first = await scheduler.runNow(AUTOMATION_ID)
      expect(first.accepted).toBe(false)
      expect(first.reason).toContain('admin unreachable')
      expect(harness.activeRuns()).toBe(0)

      const second = await scheduler.runNow(AUTOMATION_ID)
      expect(second.accepted).toBe(false)
      expect(harness.activeRuns()).toBe(0)

      // The scheduler is alive: the third runNow claims and starts normally.
      claimThrows.value = false
      const third = await scheduler.runNow(AUTOMATION_ID)
      expect(third.accepted).toBe(true)
      expect(third.sessionId).toBe('sess-1')
      expect(harness.activeRuns()).toBe(1)
      await harness.settle(0, { status: 'ok', sessionId: 'sess-1' })
      expect(harness.activeRuns()).toBe(0)
    } finally {
      scheduler.stop()
    }
  })

  it('A1: a THROWN claim on a queued manual run still resolves the caller settled promise', async () => {
    const now = Date.now()
    const harness = makeHarness({ maxConcurrentRuns: 1 })
    const { scheduler, claimThrows } = harness
    try {
      await harness.refreshWith(makeAutomation({ recentRecords: [handledAt(now)] }))
      scheduler.start()
      await wait(5)

      // Hold the only slot, park a manual run (accepted, not started)…
      const holder = await scheduler.runNow(AUTOMATION_ID)
      expect(holder.accepted).toBe(true)
      claimThrows.value = true
      const parked = await scheduler.runNow(AUTOMATION_ID)
      expect(parked.accepted).toBe(true)
      expect(parked.settled).toBeDefined()

      // …then free the slot: the parked run's claim THROWS — the awaiting
      // caller must learn the run never started (no hanging promise).
      await harness.settle(0, { status: 'ok', sessionId: 'sess-1' })
      const settled = await parked.settled!
      expect(settled.status).toBe('failed')
      expect(settled.reason).toContain('admin unreachable')
      expect(harness.activeRuns()).toBe(0)
    } finally {
      scheduler.stop()
    }
  })

  it('A5: a queued dispatch re-checks its definition AT START — paused while waiting is dropped', async () => {
    const now = Date.now()
    const harness = makeHarness({ maxConcurrentRuns: 1 })
    const { scheduler, startedAutomationIds } = harness
    try {
      await harness.refreshWith(makeAutomation({ recentRecords: [handledAt(now)] }))
      scheduler.start()
      await wait(5)

      // Hold the only slot.
      const holder = await scheduler.runNow(AUTOMATION_ID)
      expect(holder.accepted).toBe(true)

      // A trigger dispatch parks with the definition captured at ENQUEUE time.
      await scheduler.onSessionMetadataTransition('sess-src', { addedLabelIds: ['lbl-conc'] })
      expect(harness.startedRunIds).toHaveLength(1)

      // While parked, the task is paused.
      await harness.refreshWith(makeAutomation({ recentRecords: [handledAt(now)], pausedReason: 'consecutiveFailures' }))

      // The slot frees: the parked dispatch must NOT claim/start a paused task.
      await harness.settle(0, { status: 'ok', sessionId: 'sess-1' })
      await wait(30)
      expect(startedAutomationIds).toEqual([AUTOMATION_ID])
      expect(harness.activeRuns()).toBe(0)
      // No claim left the machine for the dropped dispatch (two claims total:
      // the holder's start + nothing else — the claim mock counts via records
      // absence; startedRunIds is the observable).
      expect(harness.startedRunIds).toHaveLength(1)
    } finally {
      scheduler.stop()
    }
  })

  it('A6 L1: the watchdog timeout is FINAL — no retry, and the run session turn is cancelled for reclaim', async () => {
    const now = Date.now()
    const harness = makeHarness({ maxConcurrentRuns: 2, runWatchdogMs: 40 })
    const { scheduler, records, cancelledSessions } = harness
    // A SHORT ladder proves the timeout no longer walks it (the pre-L1 retry
    // fired twice within this window and left 3 concurrent run sessions).
    ;(scheduler as unknown as { deps: ProjectAutomationSchedulerDeps }).deps.retryDelaysMs = [5, 5]
    try {
      await harness.refreshWith(makeAutomation({ recentRecords: [handledAt(now)] }))
      scheduler.start()
      await wait(5)

      const wedged = await scheduler.runNow(AUTOMATION_ID)
      expect(wedged.accepted).toBe(true)
      expect(harness.isRunPending(harness.runIds()[0]!)).toBe(true)

      // No settlement arrives — the watchdog does it at 40 ms, as the FINAL
      // state of this occurrence.
      const settled = await wedged.settled!
      expect(settled.status).toBe('failed')
      expect(settled.reason).toBe('运行超时未结束')
      await waitFor(() => records.length >= 1)
      expect(records[0]!.input.status).toBe('failed')
      expect(records[0]!.input.reason).toBe('运行超时未结束')
      // The run session's live turn is silently cancelled (subprocess reclaim).
      expect(cancelledSessions).toEqual(['sess-1'])
      // No retry fires (the 5 ms ladder would have fired twice here).
      await wait(40)
      expect(harness.startedRunIds).toHaveLength(1)
      expect(harness.activeRuns()).toBe(0)
      expect(harness.isRunPending(harness.runIds()[0]!)).toBe(false)
    } finally {
      scheduler.stop()
    }
  })

  it('maxConcurrentRuns: 1 — a rejected claim frees the slot (nothing leaks)', async () => {
    const now = Date.now()
    const harness = makeHarness({ maxConcurrentRuns: 1 })
    const { scheduler, claimClaimed } = harness
    try {
      await harness.refreshWith(makeAutomation({ recentRecords: [handledAt(now)] }))
      scheduler.start()
      await wait(5)

      // The claim is held by another device → rejected → slot released.
      claimClaimed.value = false
      const rejected = await scheduler.runNow(AUTOMATION_ID)
      expect(rejected.accepted).toBe(false)
      expect(rejected.reason).toContain('另一台设备')
      expect(harness.startedRunIds).toHaveLength(0)
      expect(harness.activeRuns()).toBe(0)

      // The freed slot is immediately usable again.
      claimClaimed.value = true
      const ok = await scheduler.runNow(AUTOMATION_ID)
      expect(ok.accepted).toBe(true)
      expect(ok.sessionId).toBe('sess-1')
      expect(harness.activeRuns()).toBe(1)
    } finally {
      scheduler.stop()
    }
  })

  it('the watchdog settles a run that never reports and frees its slot (injectable ms)', async () => {
    const now = Date.now()
    const harness = makeHarness({ maxConcurrentRuns: 2, runWatchdogMs: 40 })
    const { scheduler, records } = harness
    try {
      await harness.refreshWith(makeAutomation({ recentRecords: [handledAt(now)] }))
      scheduler.start()
      await wait(5)

      const wedged = await scheduler.runNow(AUTOMATION_ID)
      expect(wedged.accepted).toBe(true)
      expect(harness.activeRuns()).toBe(1)
      expect(harness.isRunPending(harness.runIds()[0]!)).toBe(true)

      // No settlement arrives — the watchdog does it at 40 ms.
      const settled = await wedged.settled!
      expect(settled.status).toBe('failed')
      expect(settled.reason).toBe('运行超时未结束')
      await waitFor(() => records.length >= 1)
      expect(records[0]!.input.status).toBe('failed')
      expect(records[0]!.input.reason).toBe('运行超时未结束')
      expect(harness.activeRuns()).toBe(0)
      expect(harness.isRunPending(harness.runIds()[0]!)).toBe(false)

      // The freed slot is usable — the next run starts immediately.
      const next = await scheduler.runNow(AUTOMATION_ID)
      expect(next.accepted).toBe(true)
      expect(next.sessionId).toBe('sess-2')
    } finally {
      scheduler.stop()
    }
  })

  it('retryRun also takes a slot: with the ceiling held the retry parks and starts when a slot frees', async () => {
    const now = Date.now()
    const harness = makeHarness({ maxConcurrentRuns: 1 })
    const { scheduler } = harness
    try {
      await harness.refreshWith(makeAutomation({ recentRecords: [handledAt(now)] }))
      scheduler.start()
      await wait(5)

      // Run A occupies the single slot.
      const first = await scheduler.runNow(AUTOMATION_ID)
      expect(first.accepted).toBe(true)
      expect(harness.startedRunIds).toHaveLength(1)

      // The failed settlement arms the retry ladder — here we drive the
      // retry attempt DIRECTLY (same private entry the 60 s timer calls) so
      // the parking is deterministic instead of timer-raced.
      await scheduler.onRunSettled(harness.runIds()[0]!, { status: 'failed', reason: '第一次失败', sessionId: 'sess-1' })
      expect(harness.activeRuns()).toBe(0)
      const retryHolder = await scheduler.runNow(AUTOMATION_ID)
      expect(retryHolder.accepted).toBe(true)
      expect(harness.activeRuns()).toBe(1)

      const retryRun = (scheduler as unknown as {
        retryRun(pending: { runId: string; automationId: string; projectId: string; occurrenceTs: string; makeupOf?: string; attempt: number }, delayMs: number): Promise<void>
      }).retryRun
      await retryRun.call(scheduler, {
        runId: 'pa-run-retry-under-test',
        automationId: AUTOMATION_ID,
        projectId: PROJECT_ID,
        occurrenceTs: harness.records[0]!.input.ts,
        attempt: 0,
      }, 0)
      // The retry parked — no new session started while the slot is held.
      expect(harness.startedRunIds).toHaveLength(2)

      // The holder settles → the parked retry starts and holds the slot.
      await scheduler.onRunSettled(harness.runIds()[1]!, { status: 'ok', sessionId: 'sess-2' })
      await waitFor(() => harness.startedRunIds.length >= 3)
      expect(harness.activeRuns()).toBe(1)
    } finally {
      scheduler.stop()
    }
  })

  it('POO-504 C3: a watchdog timeout on a run blocked by an unanswered authorization records THAT reason', async () => {
    const now = Date.now()
    const harness = makeHarness({ maxConcurrentRuns: 2, runWatchdogMs: 40 })
    const { scheduler, records } = harness
    // The SessionManager's seam: THIS run session is holding on a permission
    // card nobody answered.
    ;(scheduler as unknown as { deps: ProjectAutomationSchedulerDeps }).deps.describeRunBlock =
      (sessionId) => sessionId === 'sess-1' ? '这次运行停在需要你确认的一步，一直没人处理' : undefined
    try {
      await harness.refreshWith(makeAutomation({ recentRecords: [handledAt(now)] }))
      scheduler.start()
      await wait(5)

      const wedged = await scheduler.runNow(AUTOMATION_ID)
      expect(wedged.accepted).toBe(true)

      const settled = await wedged.settled!
      expect(settled.reason).toBe('这次运行停在需要你确认的一步，一直没人处理')
      await waitFor(() => records.length >= 1)
      expect(records[0]!.input.status).toBe('failed')
      expect(records[0]!.input.reason).toBe('这次运行停在需要你确认的一步，一直没人处理')
    } finally {
      scheduler.stop()
    }
  })

  it('POO-504 C3: the watchdog keeps 「运行超时未结束」 when the run is not blocked on the user', async () => {
    const now = Date.now()
    const harness = makeHarness({ maxConcurrentRuns: 2, runWatchdogMs: 40 })
    const { scheduler, records } = harness
    // The seam answers "not blocked" for every session (a wedged worker).
    ;(scheduler as unknown as { deps: ProjectAutomationSchedulerDeps }).deps.describeRunBlock =
      () => undefined
    try {
      await harness.refreshWith(makeAutomation({ recentRecords: [handledAt(now)] }))
      scheduler.start()
      await wait(5)

      const wedged = await scheduler.runNow(AUTOMATION_ID)
      expect(wedged.accepted).toBe(true)

      const settled = await wedged.settled!
      expect(settled.reason).toBe('运行超时未结束')
      await waitFor(() => records.length >= 1)
      expect(records[0]!.input.reason).toBe('运行超时未结束')
    } finally {
      scheduler.stop()
    }
  })

  // POO-504 C5-b: the RETRY path's pre-start re-check (startRetry re-reads the
  // definition by id and drops a task that is no longer runnable) — a task
  // paused during the retry wait never starts.
  it('POO-504 C5-b: a retry whose task got PAUSED during the wait never starts', async () => {
    const now = Date.now()
    const harness = makeHarness({ maxConcurrentRuns: 2 })
    const { scheduler, records } = harness
    try {
      await harness.refreshWith(makeAutomation({ recentRecords: [handledAt(now)] }))
      scheduler.start()
      await wait(5)

      // Attempt 1 runs and FAILS → the retry ladder arms.
      const first = await scheduler.runNow(AUTOMATION_ID)
      expect(first.accepted).toBe(true)
      expect(harness.startedRunIds).toHaveLength(1)
      await scheduler.onRunSettled(harness.runIds()[0]!, { status: 'failed', reason: '第一次失败', sessionId: 'sess-1' })
      expect(records).toHaveLength(1)

      // While the retry waits, the definition comes back PAUSED.
      await harness.refreshWith(makeAutomation({
        pausedReason: 'consecutiveFailures',
        recentRecords: [handledAt(now)],
      }))

      // The retry timer fires (driven directly, like the parking test above —
      // attempt 1 is still inside the ladder, so without the re-check this
      // would START).
      const retryRun = (scheduler as unknown as {
        retryRun(pending: { runId: string; automationId: string; projectId: string; occurrenceTs: string; makeupOf?: string; attempt: number }, delayMs: number): Promise<void>
      }).retryRun
      await retryRun.call(scheduler, {
        runId: 'pa-run-retry-paused-under-test',
        automationId: AUTOMATION_ID,
        projectId: PROJECT_ID,
        occurrenceTs: records[0]!.input.ts,
        attempt: 1,
      }, 0)

      // The retry was dropped: nothing started, nothing stays pending, and
      // the slot it took is released.
      expect(harness.startedRunIds).toHaveLength(1)
      expect(harness.isRunPending('pa-run-retry-paused-under-test')).toBe(false)
      expect(harness.activeRuns()).toBe(0)
    } finally {
      scheduler.stop()
    }
  })

  it('POO-504 C5-b contrast: a retry of a STILL-RUNNABLE task does start (the pin bites)', async () => {
    const now = Date.now()
    const harness = makeHarness({ maxConcurrentRuns: 2 })
    const { scheduler } = harness
    try {
      await harness.refreshWith(makeAutomation({ recentRecords: [handledAt(now)] }))
      scheduler.start()
      await wait(5)

      const first = await scheduler.runNow(AUTOMATION_ID)
      expect(first.accepted).toBe(true)
      await scheduler.onRunSettled(harness.runIds()[0]!, { status: 'failed', reason: '第一次失败', sessionId: 'sess-1' })

      const retryRun = (scheduler as unknown as {
        retryRun(pending: { runId: string; automationId: string; projectId: string; occurrenceTs: string; makeupOf?: string; attempt: number }, delayMs: number): Promise<void>
      }).retryRun
      await retryRun.call(scheduler, {
        runId: 'pa-run-retry-live-under-test',
        automationId: AUTOMATION_ID,
        projectId: PROJECT_ID,
        occurrenceTs: harness.records[0]!.input.ts,
        attempt: 1,
      }, 0)

      // Still runnable → the retry STARTS (the second session). (retryRun
      // mints its own run id — the pin is the START, not the passed id.)
      expect(harness.startedRunIds).toHaveLength(2)
      expect(harness.activeRuns()).toBe(1)
    } finally {
      scheduler.stop()
    }
  })
})
