import { describe, expect, it, mock } from 'bun:test'

// Same seams as scheduler-run.test.ts: pin the pm project service to one
// project so the definition refresh works in isolation.
mock.module('../../project-members/service', () => ({
  pmListProjects: async () => ({ projects: [{ id: 'prj_conc' }] }),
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
  /** The settlement hooks matching startedRunIds by index. */
  settle(index: number, outcome: Parameters<ProjectAutomationScheduler['onRunSettled']>[1]): Promise<void>
  claimClaimed: { value: boolean }
  /** The raw slot counter (white-box assertion on the semaphore). */
  activeRuns(): number
  runIds(): string[]
  isRunPending(runId: string): boolean
  refreshWith(automation: ProjectAutomationWithRecords): Promise<void>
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
  const runIds: string[] = []
  const claimClaimed = { value: true }
  let listed: ProjectAutomationWithRecords[] = [makeAutomation()]

  const admin = {
    listProjectAutomations: async () => ({
      contractVersion: 1,
      projectId: PROJECT_ID,
      revision: 'rev',
      automations: listed,
    }),
    claimProjectAutomationRun: async () => ({
      contractVersion: 1,
      automationId: AUTOMATION_ID,
      scheduledTs: new Date().toISOString(),
      claimed: claimClaimed.value,
      holder: claimClaimed.value ? undefined : 'other-device',
    }),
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
    executeRun: async ({ runId }) => {
      runIds.push(runId)
      startedRunIds.push(runId)
      return { sessionId: `sess-${runIds.length}` }
    },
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
    settle: (index, outcome) => scheduler.onRunSettled(runIds[index]!, outcome),
    claimClaimed,
    activeRuns: () => (scheduler as unknown as { activeRuns: number }).activeRuns,
    runIds: () => runIds,
    isRunPending: (runId) => scheduler.isRunPending(runId),
    refreshWith: async (automation) => {
      listed = [automation]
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

  it('maxConcurrentRuns: 1 — a manual runNow jumps the FIFO queue ahead of a parked trigger dispatch', async () => {
    const now = Date.now()
    const harness = makeHarness({ maxConcurrentRuns: 1 })
    const { scheduler } = harness
    try {
      await harness.refreshWith(makeAutomation({ recentRecords: [handledAt(now)] }))
      scheduler.start()
      await wait(5)

      // Occupy the slot with a manual run.
      const first = await scheduler.runNow(AUTOMATION_ID)
      expect(first.accepted).toBe(true)

      // A trigger dispatch parks at the TAIL.
      await scheduler.onSessionMetadataTransition('sess-src', { addedLabelIds: ['lbl-conc'] })
      expect(harness.startedRunIds).toHaveLength(1)

      // A manual runNow parks at the HEAD (插队).
      const manual = await scheduler.runNow(AUTOMATION_ID)
      expect(manual.accepted).toBe(true)
      expect(harness.startedRunIds).toHaveLength(1)

      // Free the slot: the MANUAL run starts first…
      await harness.settle(0, { status: 'ok', sessionId: 'sess-1' })
      await waitFor(() => harness.startedRunIds.length >= 2)
      // …the trigger dispatch is still parked.
      expect(harness.activeRuns()).toBe(1)

      // The manual run settles → the trigger dispatch finally starts.
      await scheduler.onRunSettled(harness.runIds()[1]!, { status: 'ok', sessionId: 'sess-2' })
      await waitFor(() => harness.startedRunIds.length >= 3)
      expect(harness.activeRuns()).toBe(1)
      await scheduler.onRunSettled(harness.runIds()[2]!, { status: 'ok', sessionId: 'sess-3' })
      expect(harness.activeRuns()).toBe(0)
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
})
