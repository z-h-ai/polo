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
 * POO-503 (审查 V1) → POO-553（2026-12-26 用户裁定）：本地并发上限
 * （原 MAX_CONCURRENT_RUNS=2 与 FIFO run queue）完全取消——到期任务全部
 * 同时起跑，不设数值天花板，也不加替代性软限制。
 *
 * Pinned here (RML-04):
 *  - 一次到期 >2 个任务全部同时起跑（原语义：第 3 个起在 FIFO 队列里等槽）；
 *  - 每个已派发运行仍有一个 watchdog（wedged worker 不会永远挂着）；
 *  - 崩溃/异常收尾结算回归不变（thrown claim 不 wedge 调度器、被拒 claim
 *    照常应答调用方、pre-run failure 照常写记录）。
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
    name: '并发任务',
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
 * test's explicit dispatches own the run bookkeeping. */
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
  runIds(): string[]
  isRunPending(runId: string): boolean
  refreshWith(automation: ProjectAutomationWithRecords): Promise<void>
  refreshAllWith(automations: ProjectAutomationWithRecords[]): Promise<void>
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** Poll until `cond` holds — started runs ride async claim chains, so poll
 * instead of timing exact ticks. */
async function waitFor(cond: () => boolean, timeoutMs = 2_000): Promise<void> {
  const startedAt = Date.now()
  while (!cond()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error('waitFor timed out')
    await wait(5)
  }
}

function makeHarness(options: { runWatchdogMs?: number } = {}): Harness {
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

describe('POO-553: 自动任务并发无上限（RML-04）', () => {
  it('三个到期任务全部同时起跑（原上限 2：第三个会在队列里等槽）', async () => {
    const now = Date.now()
    const harness = makeHarness()
    const { scheduler } = harness
    try {
      await harness.refreshAllWith([
        makeAutomation({ recentRecords: [handledAt(now)] }),
        makeAutomation({ id: '66666666-6666-4666-8666-666666666666', name: '任务 B', trigger: { event: 'labelAdd', labelId: 'lbl-b' } }),
        makeAutomation({ id: '55555555-5555-4555-8555-555555555555', name: '任务 C', trigger: { event: 'labelAdd', labelId: 'lbl-c' } }),
      ])
      scheduler.start()
      await wait(5)

      // 三个任务同时派发（模拟同一分钟的到期触发）。
      const first = await scheduler.runNow(AUTOMATION_ID)
      const second = await scheduler.runNow('66666666-6666-4666-8666-666666666666')
      const third = await scheduler.runNow('55555555-5555-4555-8555-555555555555')
      // 全部立即起跑（无排队：accepted 且 sessionId 已就位）。
      expect(first.accepted).toBe(true)
      expect(second.accepted).toBe(true)
      expect(third.accepted).toBe(true)
      expect(first.sessionId).toBe('sess-1')
      expect(second.sessionId).toBe('sess-2')
      expect(third.sessionId).toBe('sess-3')
      expect(harness.startedRunIds).toHaveLength(3)

      // 三个都照常结算并写记录。
      await harness.settle(0, { status: 'ok', summary: 'A done', sessionId: 'sess-1' })
      await scheduler.onRunSettled(harness.runIds()[1]!, { status: 'ok', summary: 'B done', sessionId: 'sess-2' })
      await scheduler.onRunSettled(harness.runIds()[2]!, { status: 'ok', summary: 'C done', sessionId: 'sess-3' })
      expect(harness.records.map((r) => r.input.status)).toEqual(['ok', 'ok', 'ok'])
    } finally {
      scheduler.stop()
    }
  })

  it('onSessionMetadataTransition 触发的派发同样立即起跑（不再停泊）', async () => {
    const now = Date.now()
    const harness = makeHarness()
    const { scheduler } = harness
    try {
      await harness.refreshWith(makeAutomation({ recentRecords: [handledAt(now)] }))
      scheduler.start()
      await wait(5)

      // 先占住一个「在途」运行——原语义：后续触发派发会在队列里等槽。
      const holder = await scheduler.runNow(AUTOMATION_ID)
      expect(holder.accepted).toBe(true)
      expect(harness.startedRunIds).toHaveLength(1)

      // 触发派发：不再看任何上限——立即起第二个脑子。
      await scheduler.onSessionMetadataTransition('sess-src', { addedLabelIds: ['lbl-conc'] })
      expect(harness.startedRunIds).toHaveLength(2)

      await harness.settle(0, { status: 'ok', sessionId: 'sess-1' })
      await scheduler.onRunSettled(harness.runIds()[1]!, { status: 'ok', sessionId: 'sess-2' })
      expect(harness.records.map((r) => r.input.status)).toEqual(['ok', 'ok'])
    } finally {
      scheduler.stop()
    }
  })
})

describe('崩溃/异常收尾回归（POO-553 后语义收窄但不变）', () => {
  it('A1: a THROWN claim does not wedge the scheduler — the caller learns the run never started', async () => {
    const now = Date.now()
    const harness = makeHarness()
    const { scheduler, claimThrows } = harness
    try {
      await harness.refreshWith(makeAutomation({ recentRecords: [handledAt(now)] }))
      scheduler.start()
      await wait(5)

      claimThrows.value = true
      const first = await scheduler.runNow(AUTOMATION_ID)
      expect(first.accepted).toBe(false)
      expect(first.reason).toContain('admin unreachable')
      // Nothing stays pending (the thrown claim cleaned its bookkeeping).
      expect(harness.isRunPending(harness.runIds()[0]!)).toBe(false)
      expect(harness.records).toHaveLength(0)

      // The scheduler is alive: the next runNow claims and starts normally.
      claimThrows.value = false
      const second = await scheduler.runNow(AUTOMATION_ID)
      expect(second.accepted).toBe(true)
      expect(second.sessionId).toBe('sess-1')
      await harness.settle(0, { status: 'ok', sessionId: 'sess-1' })
      // A thrown claim writes NO record (the failure rode the settled promise
      // only); the recovered run writes its ok record.
      expect(harness.records.map((r) => r.input.status)).toEqual(['ok'])
    } finally {
      scheduler.stop()
    }
  })

  it('A1: a REJECTED claim answers the caller with the honest reason and leaves nothing pending', async () => {
    const now = Date.now()
    const harness = makeHarness()
    const { scheduler, claimClaimed } = harness
    try {
      await harness.refreshWith(makeAutomation({ recentRecords: [handledAt(now)] }))
      scheduler.start()
      await wait(5)

      claimClaimed.value = false
      const rejected = await scheduler.runNow(AUTOMATION_ID)
      expect(rejected.accepted).toBe(false)
      expect(rejected.reason).toContain('另一台设备')
      expect(harness.startedRunIds).toHaveLength(0)
      expect(harness.isRunPending(harness.runIds()[0]!)).toBe(false)

      claimClaimed.value = true
      const ok = await scheduler.runNow(AUTOMATION_ID)
      expect(ok.accepted).toBe(true)
      expect(ok.sessionId).toBe('sess-1')
    } finally {
      scheduler.stop()
    }
  })

  it('A6 L1: the watchdog timeout is FINAL — no retry, and the run session turn is cancelled for reclaim', async () => {
    const now = Date.now()
    const harness = makeHarness({ runWatchdogMs: 40 })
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
      expect(harness.isRunPending(harness.runIds()[0]!)).toBe(false)
    } finally {
      scheduler.stop()
    }
  })

  it('the watchdog settles a run that never reports (injectable ms)', async () => {
    const now = Date.now()
    const harness = makeHarness({ runWatchdogMs: 40 })
    const { scheduler, records } = harness
    try {
      await harness.refreshWith(makeAutomation({ recentRecords: [handledAt(now)] }))
      scheduler.start()
      await wait(5)

      const wedged = await scheduler.runNow(AUTOMATION_ID)
      expect(wedged.accepted).toBe(true)
      expect(harness.isRunPending(harness.runIds()[0]!)).toBe(true)

      // No settlement arrives — the watchdog does it at 40 ms.
      const settled = await wedged.settled!
      expect(settled.status).toBe('failed')
      expect(settled.reason).toBe('运行超时未结束')
      await waitFor(() => records.length >= 1)
      expect(records[0]!.input.status).toBe('failed')
      expect(records[0]!.input.reason).toBe('运行超时未结束')
      expect(harness.isRunPending(harness.runIds()[0]!)).toBe(false)

      // The scheduler keeps moving — the next run starts immediately.
      const next = await scheduler.runNow(AUTOMATION_ID)
      expect(next.accepted).toBe(true)
      expect(next.sessionId).toBe('sess-2')
    } finally {
      scheduler.stop()
    }
  })

  it('POO-504 C3: a watchdog timeout on a run blocked by an unanswered authorization records THAT reason', async () => {
    const now = Date.now()
    const harness = makeHarness({ runWatchdogMs: 40 })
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
    const harness = makeHarness({ runWatchdogMs: 40 })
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
  // paused before the retry fires never starts.
  it('POO-504 C5-b: a retry whose task got PAUSED never starts', async () => {
    const now = Date.now()
    const harness = makeHarness()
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

      // Before the retry fires, the definition comes back PAUSED.
      await harness.refreshWith(makeAutomation({
        pausedReason: 'consecutiveFailures',
        recentRecords: [handledAt(now)],
      }))

      // The retry fires (driven directly, like the ladder would — attempt 1
      // is still inside the ladder, so without the re-check this would START).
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

      // The retry was dropped: nothing started, nothing stays pending.
      expect(harness.startedRunIds).toHaveLength(1)
      expect(harness.isRunPending('pa-run-retry-paused-under-test')).toBe(false)
    } finally {
      scheduler.stop()
    }
  })

  it('POO-504 C5-b contrast: a retry of a STILL-RUNNABLE task does start (the pin bites)', async () => {
    const now = Date.now()
    const harness = makeHarness()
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
    } finally {
      scheduler.stop()
    }
  })
})
