import { describe, expect, it, mock } from 'bun:test'

// The definition refresh walks the signed-in account's projects through the
// pm project-members service — a live service with its own platform deps.
// The isolated harness pins it to ONE project (the pinned scope comes from
// the real runtime setters below, same as production).
mock.module('../../project-members/service', () => ({
  pmListProjects: async () => ({ projects: [{ id: 'prj_notify' }] }),
  // POO-537: the archived partition the scheduler merges in (HOME5-A-11);
  // empty here — the sibling scheduler-archive-merge.test.ts owns the merge.
  pmListArchivedProjects: async () => ({ projects: [] }),
  pmListProductSpacesR3: async () => ({ enterpriseSummaries: [], spaces: { personalProductSpaceId: 'space-personal' } }),
}))

import { ProjectAutomationScheduler, type ProjectAutomationSchedulerDeps } from '../scheduler'
import type { ProjectAutomationsAdmin } from '../admin-client'
import type {
  AppendAutomationRunRecordInput,
  ProjectAutomationRunRecord,
  ProjectAutomationWithRecords,
} from '@polo-ai/shared/admin/project-automations-contract'
import type { ProjectAutomationNotificationEvent } from '../../sessions/SessionManager'
import { setRuntimeActiveProductSpace, setRuntimeActiveProductSpaceAccount } from '../../runtime/product-space-executions'

/**
 * POO-499 (PA-NOTIFY) — the automation→bell emit TIMING. The scheduler must
 * report exactly three non-spammy FACTS through `notifyAutomationEvent`:
 * - 'runFailed' only at an occurrence's FINAL failure (settled failures ring
 *   once the retry ladder is exhausted; retry intermediate states stay
 *   silent; a pre-run failure on a no-retry path rings immediately);
 * - 'paused' once per task (the consecutiveFailures writeback dedupes until
 *   a refresh sees the task un-paused again);
 * - 'makeup' when a claim-gated catch-up makeup run starts.
 * A manual runNow PRE-run failure stays off the lane (the clicker is
 * watching and the host already toasts 「运行失败，已记录」).
 *
 * tick()/catchUp() are guarded by the scheduler's running flag, so the
 * tick-driven tests start() the scheduler; their definition carries a recent
 * record at `now` so the STARTUP catch-up (D4) is a no-op and the test's
 * explicit tick()/catchUp() call owns the dispatch. The makeup tests do the
 * opposite: no records at all, so the production launch chain itself
 * performs the catch-up.
 */

const ACCOUNT = 'account-1'
const PROJECT_ID = 'prj_notify'
const AUTOMATION_ID = '11111111-1111-4111-8111-111111111111'

// The definition refresh only sees projects when a product-space fence is
// committed — pin it once for the whole file (production equivalence: the
// scheduler runs signed-in).
setRuntimeActiveProductSpace('space-personal', 'personal')
setRuntimeActiveProductSpaceAccount(ACCOUNT)

/** Asia/Shanghai HH:mm of `ms` (same unpadded form the makeup copy uses). */
function shanghaiHhMm(ms: number): string {
  const shifted = new Date(ms + 8 * 60 * 60 * 1000)
  return `${shifted.getUTCHours()}:${String(shifted.getUTCMinutes()).padStart(2, '0')}`
}

function makeAutomation(overrides: Partial<ProjectAutomationWithRecords> = {}): ProjectAutomationWithRecords {
  return {
    id: AUTOMATION_ID,
    projectId: PROJECT_ID,
    name: '经营周报',
    kind: 'scheduled',
    schedule: { freq: 'daily', time: '09:00' },
    trigger: null,
    instruction: '照上次的格式做一份上周的经营周报',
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

/** A record stamped at `now` — makes the startup catch-up treat the most
 * recent occurrence as already handled (see the file comment). */
function handledAt(nowMs: number): ProjectAutomationRunRecord {
  return {
    id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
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

interface HarnessOptions {
  /** What `appendProjectAutomationRecord` reports back (post-append state). */
  pausedReasonAfterAppend?: string | null
  /** executeRun behavior (default: resolves with a session id). */
  executeRunError?: Error
}

interface Harness {
  scheduler: ProjectAutomationScheduler
  events: ProjectAutomationNotificationEvent[]
  records: Array<{ projectId: string; automationId: string; input: AppendAutomationRunRecordInput }>
  /** The runIds seen by executeRun, in order. */
  runIds: string[]
  /** makeupOf values seen by executeRun, in order. */
  makeupOfs: Array<string | undefined>
  /** POO-530: the full executeRun inputs, in order. */
  executeInputs: Array<{ runId: string; makeupOf?: string; triggerSource?: unknown }>
  refreshWith(automation: ProjectAutomationWithRecords): Promise<void>
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** Poll until `cond` holds — the retry ladder's timers (5 ms) are free-running
 * once scheduled, so exact intermediate counts can race ahead. */
async function waitFor(cond: () => boolean, timeoutMs = 2_000): Promise<void> {
  const startedAt = Date.now()
  while (!cond()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error('waitFor timed out')
    await wait(5)
  }
}

function makeHarness(options: HarnessOptions = {}): Harness {
  const events: ProjectAutomationNotificationEvent[] = []
  const records: Harness['records'] = []
  const runIds: string[] = []
  const makeupOfs: Array<string | undefined> = []
  const executeInputs: Harness['executeInputs'] = []
  let listed: ProjectAutomationWithRecords[] = [makeAutomation()]

  const admin = {
    listProjectAutomations: async () => ({
      contractVersion: 1,
      projectId: PROJECT_ID,
      revision: 'rev',
      automations: listed,
    }),
    getProjectAutomation: async () => { throw new Error('not used') },
    createProjectAutomation: async () => { throw new Error('not used') },
    updateProjectAutomation: async () => { throw new Error('not used') },
    deleteProjectAutomation: async () => { throw new Error('not used') },
    appendProjectAutomationRecord: async (projectId: string, automationId: string, input: AppendAutomationRunRecordInput) => {
      records.push({ projectId, automationId, input })
      const current = listed.find((a) => a.id === automationId) ?? makeAutomation()
      return {
        contractVersion: 1,
        automationId,
        record: {
          id: `record-${records.length}`,
          automationId,
          ts: input.ts,
          status: input.status,
          result: input.result ?? null,
          reason: input.reason ?? null,
          credits: null,
          sessionId: input.sessionId ?? null,
          makeupOf: input.makeupOf ?? null,
          device: input.device ?? null,
          createdAt: new Date().toISOString(),
        },
        automation: {
          ...current,
          pausedReason: (options.pausedReasonAfterAppend ?? null) as never,
        },
      }
    },
    claimProjectAutomationRun: async () => ({
      contractVersion: 1,
      automationId: AUTOMATION_ID,
      scheduledTs: new Date().toISOString(),
      claimed: true,
    }),
    listProjectAutomationRecords: async () => ({ contractVersion: 1, automationId: AUTOMATION_ID, records: [], hasMore: false }),
  } as unknown as ProjectAutomationsAdmin

  const deps: ProjectAutomationSchedulerDeps = {
    getAdmin: () => admin,
    getAccountId: () => ACCOUNT,
    getDevice: () => 'device-a',
    executeRun: async (input) => {
      executeInputs.push(input)
      runIds.push(input.runId)
      makeupOfs.push(input.makeupOf)
      if (options.executeRunError) throw options.executeRunError
      return { sessionId: `sess-${runIds.length}` }
    },
    getSessionContext: () => null,
    notifyAutomationEvent: (event) => { events.push(event) },
    retryDelaysMs: [5, 5],
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  }

  const scheduler = new ProjectAutomationScheduler(deps)
  return {
    scheduler,
    events,
    records,
    runIds,
    makeupOfs,
    executeInputs,
    refreshWith: async (automation: ProjectAutomationWithRecords) => {
      listed = [automation]
      await scheduler.refreshDefinitions()
    },
  }
}

/** A daily schedule whose most recent occurrence is ~30 s before `now`, with
 * a tick boundary far enough back to include it exactly once. */
function dueDailyWindow(nowMs: number): { schedule: { freq: 'daily'; time: string }; boundary: number } {
  const occurrenceWall = shanghaiHhMm(nowMs - 30_000)
  return { schedule: { freq: 'daily', time: occurrenceWall }, boundary: nowMs - 90_000 }
}

/** start() + let the startup refresh/catch-up chain settle. */
async function started(harness: Harness, automation: ProjectAutomationWithRecords): Promise<void> {
  await harness.refreshWith(automation)
  harness.scheduler.start()
  await wait(5)
}

describe('PA-NOTIFY runFailed timing (重试耗尽才发)', () => {
  it('a settled failure stays silent until the retry ladder is exhausted, then rings once', async () => {
    const now = Date.now()
    const { schedule, boundary } = dueDailyWindow(now)
    const harness = makeHarness()
    const { scheduler, events, runIds, executeInputs } = harness
    try {
      await started(harness, makeAutomation({ schedule, recentRecords: [handledAt(now)] }))

      await scheduler.tick(boundary)
      expect(runIds).toHaveLength(1)
      // POO-530: the scheduled tick line carries NO trigger source.
      expect(executeInputs[0]!.triggerSource).toBeUndefined()

      // Attempt 0 fails → retry 1 scheduled, NO bell row yet.
      await scheduler.onRunSettled(runIds[0]!, { status: 'failed', reason: '登录信息过期了，需要你重新登录', sessionId: 'sess-1' })
      expect(events).toHaveLength(0)

      await wait(30)
      expect(runIds).toHaveLength(2)
      // Attempt 1 fails → retry 2 scheduled, still silent.
      await scheduler.onRunSettled(runIds[1]!, { status: 'failed', reason: '登录信息过期了，需要你重新登录', sessionId: 'sess-1' })
      expect(events).toHaveLength(0)

      await wait(30)
      expect(runIds).toHaveLength(3)
      // Attempt 2 fails → retries exhausted: exactly one task-named row.
      await scheduler.onRunSettled(runIds[2]!, { status: 'failed', reason: '登录信息过期了，需要你重新登录', sessionId: 'sess-3' })
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        kind: 'runFailed',
        automationId: AUTOMATION_ID,
        automationName: '经营周报',
        projectId: PROJECT_ID,
        reason: '登录信息过期了，需要你重新登录',
        sessionId: 'sess-3',
      })
    } finally {
      scheduler.stop()
    }
  })

  it('a successful settle never rings the failure bell and schedules no retry', async () => {
    const now = Date.now()
    const { schedule, boundary } = dueDailyWindow(now)
    const harness = makeHarness()
    const { scheduler, events, runIds } = harness
    try {
      await started(harness, makeAutomation({ schedule, recentRecords: [handledAt(now)] }))
      await scheduler.tick(boundary)
      await scheduler.onRunSettled(runIds[0]!, { status: 'ok', summary: '周报做好了', sessionId: 'sess-1' })
      await wait(30)
      expect(events).toHaveLength(0)
      expect(runIds).toHaveLength(1)
    } finally {
      scheduler.stop()
    }
  })

  it('a pre-run failure with no retry ahead (dispatch path) rings immediately without a session', async () => {
    const now = Date.now()
    const { schedule, boundary } = dueDailyWindow(now)
    const harness = makeHarness({
      executeRunError: new Error('THINKING_LEVEL_NOT_ALLOWED: automation requested thinking level "max" which the backend thinking policy does not allow'),
    })
    const { scheduler, events, runIds } = harness
    try {
      await started(harness, makeAutomation({ schedule, recentRecords: [handledAt(now)] }))
      await scheduler.tick(boundary)
      expect(runIds).toHaveLength(1)
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        kind: 'runFailed',
        automationId: AUTOMATION_ID,
        automationName: '经营周报',
        projectId: PROJECT_ID,
        sessionId: undefined,
      })
      expect(String(events[0]!.reason)).toContain('THINKING_LEVEL_NOT_ALLOWED')
    } finally {
      scheduler.stop()
    }
  })

  it('a pre-run failure on the retry ladder rings only after the last retry dies', async () => {
    const now = Date.now()
    const { schedule, boundary } = dueDailyWindow(now)
    // Attempt 0 reaches a session and settles failed; the retries then die
    // BEFORE any session exists, and the record writeback is down too.
    const harness = makeHarness({ executeRunError: new Error('没有可用的工作区，任务无法运行') })
    const { scheduler, events, runIds } = harness
    let call = 0
    // Re-arm executeRun: only the retries (calls after the first) fail.
    const depsExecute = (scheduler as unknown as { deps: ProjectAutomationSchedulerDeps }).deps
    depsExecute.executeRun = async ({ runId }) => {
      runIds.push(runId)
      call += 1
      if (call > 1) throw new Error('没有可用的工作区，任务无法运行')
      return { sessionId: 'sess-1' }
    }
    try {
      await started(harness, makeAutomation({ schedule, recentRecords: [handledAt(now)] }))
      await scheduler.tick(boundary)
      expect(runIds).toHaveLength(1)
      // Attempt 0 settles failed → the ladder schedules retry 1. The
      // intermediate states (here and across the ladder) stay silent.
      await scheduler.onRunSettled(runIds[0]!, { status: 'failed', reason: '超时', sessionId: 'sess-1' })
      expect(events).toHaveLength(0)
      // Both retries fire on their own (5 ms apart) and die BEFORE any
      // session exists; the LAST one is the final state → exactly one row.
      await waitFor(() => runIds.length >= 3)
      await waitFor(() => events.length >= 1)
      expect(events).toHaveLength(1)
      expect(events[0]!.kind).toBe('runFailed')
      expect(String(events[0]!.reason)).toContain('没有可用的工作区')
    } finally {
      scheduler.stop()
    }
  })
})

describe('PA-NOTIFY paused timing (每任务只发一次)', () => {
  it('the first consecutiveFailures writeback rings once; later ones stay silent; a refresh un-paused resets', async () => {
    const harness = makeHarness({ pausedReasonAfterAppend: 'consecutiveFailures' })
    const { scheduler, events, runIds } = harness
    try {
      await harness.refreshWith(makeAutomation())

      // First failed writeback crosses the 3-failure line → pause bell.
      await scheduler.runNow(AUTOMATION_ID)
      expect(runIds).toHaveLength(1)
      await scheduler.onRunSettled(runIds[0]!, { status: 'failed', reason: 'x', sessionId: 'sess-1' })
      expect(events.filter((e) => e.kind === 'paused')).toHaveLength(1)
      expect(events[0]).toMatchObject({ automationId: AUTOMATION_ID, automationName: '经营周报', projectId: PROJECT_ID })

      // A later failed writeback while ALREADY paused must not ring again.
      await scheduler.runNow(AUTOMATION_ID)
      await scheduler.onRunSettled(runIds[1]!, { status: 'failed', reason: 'x', sessionId: 'sess-2' })
      expect(events.filter((e) => e.kind === 'paused')).toHaveLength(1)

      // The task resumes (a refresh sees no pause) → the stamp clears and the
      // NEXT pause rings again.
      await harness.refreshWith(makeAutomation({ pausedReason: null }))
      await scheduler.runNow(AUTOMATION_ID)
      await scheduler.onRunSettled(runIds[2]!, { status: 'failed', reason: 'x', sessionId: 'sess-3' })
      expect(events.filter((e) => e.kind === 'paused')).toHaveLength(2)
    } finally {
      scheduler.stop()
    }
  })
})

describe('PA-NOTIFY makeup timing (补做发一次)', () => {
  it('the launch catch-up makeup start rings once with both wall times', async () => {
    const now = Date.now()
    const missedWall = shanghaiHhMm(now - 90_000)
    const harness = makeHarness()
    const { scheduler, events, makeupOfs, executeInputs } = harness
    try {
      // No recentRecords: the STARTUP chain itself claims and makeups the
      // missed occurrence (the production path). The missed schedule must be
      // in the cache BEFORE start() so the launch catch-up sees it.
      await harness.refreshWith(makeAutomation({ schedule: { freq: 'daily', time: missedWall } }))
      scheduler.start()
      await wait(30)
      expect(makeupOfs).toHaveLength(1)
      expect(makeupOfs[0]).toBeDefined()
      // POO-530: the catch-up makeup line carries NO trigger source either.
      expect(executeInputs[0]!.triggerSource).toBeUndefined()
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        kind: 'makeup',
        automationId: AUTOMATION_ID,
        automationName: '经营周报',
        projectId: PROJECT_ID,
        missedTime: missedWall,
      })
      expect(String(events[0]!.makeupTime)).toMatch(/^\d{1,2}:\d{2}$/)
    } finally {
      scheduler.stop()
    }
  })

  it('an occurrence claimed by another device (not claimed) stays silent', async () => {
    const now = Date.now()
    const missedWall = shanghaiHhMm(now - 90_000)
    const events: ProjectAutomationNotificationEvent[] = []
    let listed = [makeAutomation({ schedule: { freq: 'daily', time: missedWall } })]
    const admin = {
      listProjectAutomations: async () => ({ contractVersion: 1, projectId: PROJECT_ID, revision: 'rev', automations: listed }),
      appendProjectAutomationRecord: async () => { throw new Error('not used') },
      claimProjectAutomationRun: async () => ({ contractVersion: 1, automationId: AUTOMATION_ID, scheduledTs: '', claimed: false, holder: 'other-device' }),
    } as unknown as ProjectAutomationsAdmin
    const scheduler = new ProjectAutomationScheduler({
      getAdmin: () => admin,
      getAccountId: () => ACCOUNT,
      getDevice: () => 'device-a',
      executeRun: async () => ({ sessionId: 'sess-x' }),
      getSessionContext: () => null,
      notifyAutomationEvent: (event) => { events.push(event) },
      retryDelaysMs: [5, 5],
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    })
    try {
      await scheduler.refreshDefinitions()
      scheduler.start()
      await wait(30)
      expect(events).toHaveLength(0)
    } finally {
      scheduler.stop()
    }
  })
})

describe('PA-NOTIFY manual runNow pre-run failure stays off the failure bell', () => {
  it('a manual pre-run failure records but does not ring runFailed; crossing the pause line still rings', async () => {
    const harness = makeHarness({
      executeRunError: new Error('项目归档了，任务没法运行'),
      pausedReasonAfterAppend: 'consecutiveFailures',
    })
    const { scheduler, events, records } = harness
    try {
      await harness.refreshWith(makeAutomation())
      const outcome = await scheduler.runNow(AUTOMATION_ID)
      // A7/N3: a pre-run failure did NOT start — accepted:false with the
      // reason (the record and the pause bell below are unchanged).
      expect(outcome.accepted).toBe(false)
      expect(records).toHaveLength(1)
      expect(records[0]!.input.status).toBe('failed')
      // No 'runFailed' row — the clicker is watching and the host toasts.
      expect(events.filter((e) => e.kind === 'runFailed')).toHaveLength(0)
      // But the pause line is task state, not run feedback → it rings once.
      expect(events.filter((e) => e.kind === 'paused')).toHaveLength(1)
    } finally {
      scheduler.stop()
    }
  })
})
