import { describe, expect, it, mock } from 'bun:test'

// Same seams as scheduler-notify.test.ts: pin the pm project service to one
// project so the definition refresh works in isolation.
mock.module('../../project-members/service', () => ({
  pmListProjects: async () => ({ projects: [{ id: 'prj_run' }] }),
  // POO-537: the archived partition the scheduler merges in (HOME5-A-11);
  // empty here — the sibling scheduler-archive-merge.test.ts owns the merge.
  pmListArchivedProjects: async () => ({ projects: [] }),
  pmListProductSpacesR3: async () => ({ enterpriseSummaries: [], spaces: { personalProductSpaceId: 'space-personal' } }),
}))

import {
  ProjectAutomationScheduler,
  waitForFirstRunOutcome,
  type ProjectAutomationRunOutcome,
  type ProjectAutomationSchedulerDeps,
} from '../scheduler'
import type { ProjectAutomationsAdmin } from '../admin-client'
import type {
  AppendAutomationRunRecordInput,
  ProjectAutomationWithRecords,
} from '@polo-ai/shared/admin/project-automations-contract'
import { setRuntimeActiveProductSpace, setRuntimeActiveProductSpaceAccount } from '../../runtime/product-space-executions'

/**
 * POO-503 (运行契约): runNow waits for the run to START — it returns the
 * session id plus a `settled` promise carrying the first attempt's outcome.
 * onRunSettled resolves that promise SYNCHRONOUSLY (before its writeback),
 * the pending entry is gone afterwards (no resurrected bogus entry), and an
 * unknown runId settles nothing.
 */

const ACCOUNT = 'account-1'
const PROJECT_ID = 'prj_run'
const AUTOMATION_ID = '88888888-8888-4888-8888-888888888888'

setRuntimeActiveProductSpace('space-personal', 'personal')
setRuntimeActiveProductSpaceAccount(ACCOUNT)

function makeAutomation(overrides: Partial<ProjectAutomationWithRecords> = {}): ProjectAutomationWithRecords {
  return {
    id: AUTOMATION_ID,
    projectId: PROJECT_ID,
    name: '每日整理',
    kind: 'scheduled',
    schedule: { freq: 'daily', time: '09:00' },
    trigger: null,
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

interface Harness {
  scheduler: ProjectAutomationScheduler
  records: Array<{ projectId: string; automationId: string; input: AppendAutomationRunRecordInput }>
  runIds: string[]
  /** POO-530: the full executeRun inputs, in order (to pin what the manual
   * line does and does not carry). */
  executeInputs: Array<{ runId: string; triggerSource?: unknown; occurrenceTs: string; makeupOf?: string }>
  executeRunError?: Error
  refreshWith(automation: ProjectAutomationWithRecords): Promise<void>
}

function makeHarness(options: { executeRunError?: Error; hangRecordWrite?: boolean } = {}): Harness {
  const records: Harness['records'] = []
  const runIds: string[] = []
  const executeInputs: Harness['executeInputs'] = []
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
      claimed: true,
    }),
    appendProjectAutomationRecord: async (projectId: string, automationId: string, input: AppendAutomationRunRecordInput) => {
      if (options.hangRecordWrite) return new Promise<never>(() => {})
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
    executeRun: async (input) => {
      executeInputs.push(input)
      runIds.push(input.runId)
      if (options.executeRunError) throw options.executeRunError
      return { sessionId: `sess-${runIds.length}` }
    },
    getSessionContext: () => null,
    notifyAutomationEvent: () => {},
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  }

  const scheduler = new ProjectAutomationScheduler(deps)
  return {
    scheduler,
    records,
    runIds,
    executeInputs,
    refreshWith: async (automation) => {
      listed = [automation]
      await scheduler.refreshDefinitions()
    },
  }
}

const pendingOf = (scheduler: ProjectAutomationScheduler): Map<string, unknown> =>
  (scheduler as unknown as { pending: Map<string, unknown> }).pending

/** Race `promise` against a watchdog so a sync-first contract break fails fast
 * with a clear message instead of hanging the suite on a never-settling
 * writeback. */
function expectResolvedWithin(promise: Promise<ProjectAutomationRunOutcome>, ms: number): Promise<ProjectAutomationRunOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const watchdog = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`settled did not resolve within ${ms}ms — it waited on the record writeback`)), ms)
  })
  return Promise.race([promise, watchdog]).finally(() => clearTimeout(timer))
}

describe('POO-503 runNow settled contract', () => {
  it('runNow returns accepted + settled; onRunSettled resolves it with the outcome; no pending residue', async () => {
    const harness = makeHarness()
    const { scheduler } = harness
    try {
      await harness.refreshWith(makeAutomation())
      const outcome = await scheduler.runNow(AUTOMATION_ID)
      expect(outcome.accepted).toBe(true)
      expect(outcome.sessionId).toBe('sess-1')
      expect(outcome.settled).toBeDefined()

      // The settlement resolves the promise BEFORE the writeback completes
      // (synchronous resolver) — awaiting it never hangs on the admin client.
      const settledPromise = outcome.settled!
      const writeback = scheduler.onRunSettled(harness.runIds[0]!, {
        status: 'ok',
        summary: '整理完了，都做完了',
        sessionId: 'sess-1',
      })
      const settled = await settledPromise
      expect(settled).toEqual({ status: 'ok', summary: '整理完了，都做完了', sessionId: 'sess-1' })
      await writeback

      // The pending entry is deleted — and crucially NOT resurrected as a
      // bogus runId-only entry after the turn (the POO-496 bug).
      expect(pendingOf(scheduler).size).toBe(0)
      expect(harness.records).toHaveLength(1)
      expect(harness.records[0]!.input.status).toBe('ok')
    } finally {
      scheduler.stop()
    }
  })

  it('a failed settlement resolves settled with the failure and leaves no pending residue', async () => {
    const harness = makeHarness()
    const { scheduler } = harness
    try {
      await harness.refreshWith(makeAutomation())
      const outcome = await scheduler.runNow(AUTOMATION_ID)
      const settledPromise = outcome.settled!
      const settled = await (async () => {
        const writeback = scheduler.onRunSettled(harness.runIds[0]!, { status: 'failed', reason: '超时了', sessionId: 'sess-1' })
        const result = await settledPromise
        await writeback
        return result
      })()
      expect(settled.status).toBe('failed')
      expect(settled.reason).toBe('超时了')
      expect(pendingOf(scheduler).size).toBe(0)
    } finally {
      scheduler.stop()
    }
  })

  it('a pre-run executeRun failure records the failure, frees the slot, and rides `settled` back as NOT started (审查 M3 + A7/N3)', async () => {
    const harness = makeHarness({ executeRunError: new Error('没有可用的工作区，任务无法运行') })
    const { scheduler } = harness
    try {
      await harness.refreshWith(makeAutomation())
      const outcome = await scheduler.runNow(AUTOMATION_ID)
      // POO-503 (审查 A7/N3): nothing started (no session exists) — the
      // caller must hear 「没启动 + 原因」, never a bogus 「已开始」.
      expect(outcome.accepted).toBe(false)
      expect(outcome.reason).toBe('没有可用的工作区，任务无法运行')
      // POO-503 (审查 M3): the pre-run failure still resolves the `settled`
      // promise — the facade maps it to the honest 没做成 reason.
      expect(outcome.settled).toBeDefined()
      const settled = await outcome.settled!
      expect(settled.status).toBe('failed')
      expect(settled.reason).toBe('没有可用的工作区，任务无法运行')
      expect(harness.records).toHaveLength(1)
      expect(harness.records[0]!.input.status).toBe('failed')
      expect(pendingOf(scheduler).size).toBe(0)
      // The pre-run failure freed the slot (审查 V1).
      expect((scheduler as unknown as { activeRuns: number }).activeRuns).toBe(0)
    } finally {
      scheduler.stop()
    }
  })

  it('onRunSettled for an unknown runId has no side effects', async () => {
    const harness = makeHarness()
    const { scheduler } = harness
    try {
      await scheduler.onRunSettled('pa-run-unknown', { status: 'failed', reason: 'x' })
      expect(harness.records).toHaveLength(0)
      expect(pendingOf(scheduler).size).toBe(0)
    } finally {
      scheduler.stop()
    }
  })

  it('a skipped settlement writes a skipped record with its reason and schedules no retry (审查 M5)', async () => {
    const harness = makeHarness()
    const { scheduler, records } = harness
    // A short retry ladder: a skipped run must not touch it.
    ;(scheduler as unknown as { deps: ProjectAutomationSchedulerDeps }).deps.retryDelaysMs = [5, 5]
    try {
      await harness.refreshWith(makeAutomation())
      const outcome = await scheduler.runNow(AUTOMATION_ID)
      const settledPromise = outcome.settled!
      const writeback = scheduler.onRunSettled(harness.runIds[0]!, {
        status: 'skipped',
        reason: '这次运行被手动停止',
        sessionId: 'sess-1',
      })
      const settled = await settledPromise
      expect(settled.status).toBe('skipped')
      await writeback
      // The record is 'skipped' and carries the reason (contract: a skipped
      // row always carries a human-language reason).
      expect(records).toHaveLength(1)
      expect(records[0]!.input.status).toBe('skipped')
      expect(records[0]!.input.reason).toBe('这次运行被手动停止')
      // No retry attempt fired (executeRun was called exactly once).
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(harness.runIds).toHaveLength(1)
      expect(pendingOf(scheduler).size).toBe(0)
    } finally {
      scheduler.stop()
    }
  })

  it('runNow for an unknown automation is not accepted', async () => {
    const harness = makeHarness()
    const { scheduler } = harness
    try {
      const outcome = await scheduler.runNow('99999999-9999-4999-8999-999999999999')
      expect(outcome.accepted).toBe(false)
      expect(outcome.settled).toBeUndefined()
    } finally {
      scheduler.stop()
    }
  })

  it('settled resolves even when the record writeback never completes (POO-503 sync-first)', async () => {
    // The synchronous-resolver contract: resolveSettled fires BEFORE any await,
    // so a hung appendProjectAutomationRecord must not hold the caller's
    // outcome hostage. The sibling stubs are synchronous and cannot tell the
    // order apart — a never-settling writeback can.
    const harness = makeHarness({ hangRecordWrite: true })
    const { scheduler } = harness
    try {
      await harness.refreshWith(makeAutomation())
      const outcome = await scheduler.runNow(AUTOMATION_ID)
      const settledPromise = outcome.settled!
      // The writeback hangs forever; swallow a hypothetical rejection so a
      // contract break surfaces as the watchdog failure below, never as an
      // unhandled rejection.
      scheduler.onRunSettled(harness.runIds[0]!, { status: 'ok', summary: '整理完了', sessionId: 'sess-1' }).catch(() => {})
      const settled = await expectResolvedWithin(settledPromise, 100)
      expect(settled).toEqual({ status: 'ok', summary: '整理完了', sessionId: 'sess-1' })
    } finally {
      scheduler.stop()
    }
  })

  it('a paused task (enabled: false, auto-paused) still runs once on explicit runNow (POO-503)', async () => {
    // 「暂停」只停自动到点：立即运行／重跑这一次是用户的明确意图，手动跑一次放行，
    // 任务的暂停状态保持不变（tick()/catchUp() 的 enabled 跳过维持原样）。
    const harness = makeHarness()
    const { scheduler } = harness
    try {
      await harness.refreshWith(makeAutomation({ enabled: false, pausedReason: 'consecutiveFailures', consecutiveFailures: 3 }))
      const outcome = await scheduler.runNow(AUTOMATION_ID)
      expect(outcome.accepted).toBe(true)
      expect(outcome.sessionId).toBe('sess-1')
      expect(outcome.settled).toBeDefined()
    } finally {
      scheduler.stop()
    }
  })

  it('an immediate run carries NO trigger source (POO-530)', async () => {
    // 立即运行没有「触发来源」可言——用户就在眼前点的按钮。executeRun 的入参
    // 里不能出现 triggerSource，运行会话的首条消息保持指令原文。
    const harness = makeHarness()
    const { scheduler, executeInputs } = harness
    try {
      await harness.refreshWith(makeAutomation())
      const outcome = await scheduler.runNow(AUTOMATION_ID)
      expect(outcome.accepted).toBe(true)
      expect(executeInputs).toHaveLength(1)
      expect(executeInputs[0]!.triggerSource).toBeUndefined()
      expect('triggerSource' in executeInputs[0]!).toBe(false)
    } finally {
      scheduler.stop()
    }
  })
})

describe('waitForFirstRunOutcome', () => {
  it('a settled promise yields the outcome with timedOut: false', async () => {
    const settled = Promise.resolve<ProjectAutomationRunOutcome>({ status: 'ok', summary: '做好了' })
    const result = await waitForFirstRunOutcome(settled, 50)
    expect(result.timedOut).toBe(false)
    expect(result.outcome).toEqual({ status: 'ok', summary: '做好了' })
  })

  it('an unsettled promise yields timedOut: true after waitMs, and a late settlement stays silent', async () => {
    let resolveLater!: (outcome: ProjectAutomationRunOutcome) => void
    const settled = new Promise<ProjectAutomationRunOutcome>((resolve) => { resolveLater = resolve })
    const result = await waitForFirstRunOutcome(settled, 10)
    expect(result.timedOut).toBe(true)
    expect(result.outcome).toBeUndefined()
    // The run then settles for real — must NOT surface as an unhandled
    // rejection (bun fails the test file when it does).
    resolveLater({ status: 'failed', reason: '迟到的失败' })
    await new Promise((resolve) => setTimeout(resolve, 20))
  })
})
