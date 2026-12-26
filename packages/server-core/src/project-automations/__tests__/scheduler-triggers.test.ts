import { describe, expect, it, mock } from 'bun:test'

// The definition refresh walks the signed-in account's projects through the
// pm project-members service — a live service with its own platform deps.
// The isolated harness pins it to ONE project (same seams as production).
// The A3 cases flip `spacesFailure.active` to reproduce the enumeration
// failure (network error → 「没有项目」) behind the same seam.
const spacesFailure = { active: false }
mock.module('../../project-members/service', () => ({
  pmListProjects: async () => ({ projects: [{ id: 'prj_trg' }] }),
  // POO-537: the archived partition the scheduler merges in (HOME5-A-11);
  // empty here — the sibling scheduler-archive-merge.test.ts owns the merge.
  pmListArchivedProjects: async () => ({ projects: [] }),
  pmListProductSpacesR3: async () => {
    if (spacesFailure.active) throw new Error('list spaces failed: admin unreachable (simulated)')
    return { enterpriseSummaries: [], spaces: { personalProductSpaceId: 'space-personal' } }
  },
}))

import { ProjectAutomationScheduler, type ProjectAutomationSchedulerDeps } from '../scheduler'
import type { ProjectAutomationsAdmin } from '../admin-client'
import type { AutomationTriggerSource } from '../trigger-source'
import type {
  AppendAutomationRunRecordInput,
  ProjectAutomationWithRecords,
} from '@polo-ai/shared/admin/project-automations-contract'
import { setRuntimeActiveProductSpace, setRuntimeActiveProductSpaceAccount } from '../../runtime/product-space-executions'

/**
 * POO-503 (D5 触发路径): `labelAdd` / `sessionStatus` automations fire on the
 * TRANSITION of a session's in-memory labels/status — one change, one dispatch.
 * A session an automation initiated (`automationInitiated: true`) is never a
 * trigger source, and the usual definition gates apply (enabled, not paused,
 * owned by the signed-in account, same project).
 */

const ACCOUNT = 'account-1'
const OTHER_ACCOUNT = 'account-2'
const PROJECT_ID = 'prj_trg'
const LABEL_ID = 'lbl-1'

/** POO-530: the plain-data source the SessionManager would assemble for a
 * transition that both added a label and moved the status. */
function makeTriggerSource(overrides: Partial<AutomationTriggerSource> = {}): AutomationTriggerSource {
  return {
    sessionId: 'sess-a',
    sessionName: '外部评审纪要',
    triggeredAt: '2026-12-25 18:01',
    sessionFilePath: '/ws/sessions/sess-a/session.jsonl',
    projectId: PROJECT_ID,
    addedLabels: [{ id: LABEL_ID, name: '待整理', value: '3' }],
    statusChange: { from: 'todo', fromName: '待办', to: 'done', toName: '已完成' },
    ...overrides,
  }
}

setRuntimeActiveProductSpace('space-personal', 'personal')
setRuntimeActiveProductSpaceAccount(ACCOUNT)

function makeAutomation(overrides: Partial<ProjectAutomationWithRecords> = {}): ProjectAutomationWithRecords {
  return {
    id: '22222222-2222-4222-8222-222222222222',
    projectId: PROJECT_ID,
    name: '标了待办就跑',
    kind: 'triggered',
    schedule: null,
    trigger: { event: 'labelAdd', labelId: LABEL_ID },
    instruction: '把新标的任务整理成周报',
    enabled: true,
    pausedReason: null,
    consecutiveFailures: 0,
    createdByAccountId: ACCOUNT,
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-22T00:00:00.000Z',
    recentRecords: [],
    ...overrides,
  } as ProjectAutomationWithRecords
}

interface Harness {
  scheduler: ProjectAutomationScheduler
  /** The session ids executeRun started, in order. */
  runSessionIds: string[]
  /** POO-530: the full executeRun inputs, in order (trigger source included). */
  executeInputs: Array<{ automation: { id: string }; triggerSource?: AutomationTriggerSource; runId: string }>
  setListed(automations: ProjectAutomationWithRecords[]): Promise<void>
  setSessionContext(sessionId: string, context: { projectId?: string; automationInitiated: boolean } | null): void
}

function makeHarness(): Harness {
  const runSessionIds: string[] = []
  const executeInputs: Harness['executeInputs'] = []
  const contexts = new Map<string, { projectId?: string; automationInitiated: boolean } | null>()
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
      automationId: '22222222-2222-4222-8222-222222222222',
      scheduledTs: new Date().toISOString(),
      claimed: true,
    }),
    appendProjectAutomationRecord: async (projectId: string, automationId: string, input: AppendAutomationRunRecordInput) => ({
      contractVersion: 1,
      automationId,
      record: { id: `record-${input.ts}`, automationId, createdAt: new Date().toISOString() },
      automation: { ...(listed.find((a) => a.id === automationId) ?? makeAutomation()), pausedReason: null },
    }),
  } as unknown as ProjectAutomationsAdmin

  const deps: ProjectAutomationSchedulerDeps = {
    getAdmin: () => admin,
    getAccountId: () => ACCOUNT,
    getDevice: () => 'device-a',
    executeRun: async (input) => {
      executeInputs.push(input)
      runSessionIds.push(`sess-${runSessionIds.length + 1}`)
      return { sessionId: runSessionIds[runSessionIds.length - 1]! }
    },
    getSessionContext: (sessionId) => contexts.get(sessionId) ?? null,
    notifyAutomationEvent: () => {},
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  }

  const scheduler = new ProjectAutomationScheduler(deps)
  scheduler.start()
  return {
    scheduler,
    runSessionIds,
    executeInputs,
    setListed: async (automations) => {
      listed = automations
      await scheduler.refreshDefinitions()
    },
    setSessionContext: (sessionId, context) => { contexts.set(sessionId, context) },
  }
}

const stop = (harness: Harness) => harness.scheduler.stop()

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

describe('POO-503 labelAdd transitions (变化才触发)', () => {
  it('one transition dispatches exactly once; the label merely remaining does not re-fire', async () => {
    const harness = makeHarness()
    const { scheduler, runSessionIds } = harness
    try {
      await harness.setListed([makeAutomation()])
      harness.setSessionContext('sess-a', { projectId: PROJECT_ID, automationInitiated: false })

      // The transition: label lbl-1 was ADDED → one run.
      await scheduler.onSessionMetadataTransition('sess-a', { addedLabelIds: [LABEL_ID] })
      expect(runSessionIds).toHaveLength(1)

      // The label is still there on a later write (no NEW ids) → no re-fire.
      await scheduler.onSessionMetadataTransition('sess-a', { addedLabelIds: [] })
      await scheduler.onSessionMetadataTransition('sess-a', {})
      expect(runSessionIds).toHaveLength(1)
    } finally {
      stop(harness)
    }
  })

  it('an unrelated label addition does not dispatch', async () => {
    const harness = makeHarness()
    const { scheduler, runSessionIds } = harness
    try {
      await harness.setListed([makeAutomation()])
      harness.setSessionContext('sess-a', { projectId: PROJECT_ID, automationInitiated: false })
      await scheduler.onSessionMetadataTransition('sess-a', { addedLabelIds: ['lbl-other'] })
      expect(runSessionIds).toHaveLength(0)
    } finally {
      stop(harness)
    }
  })

  it('a session an automation initiated is never a trigger source (POO-503 不变式)', async () => {
    const harness = makeHarness()
    const { scheduler, runSessionIds } = harness
    try {
      await harness.setListed([makeAutomation()])
      // The automation's own run session (or a child spawned from it) carries
      // the source mark — even with the trigger label freshly added, no run.
      harness.setSessionContext('sess-run', { projectId: PROJECT_ID, automationInitiated: true })
      await scheduler.onSessionMetadataTransition('sess-run', { addedLabelIds: [LABEL_ID] })
      expect(runSessionIds).toHaveLength(0)
    } finally {
      stop(harness)
    }
  })

  it('a session without a project dispatches nothing', async () => {
    const harness = makeHarness()
    const { scheduler, runSessionIds } = harness
    try {
      await harness.setListed([makeAutomation()])
      harness.setSessionContext('sess-free', { automationInitiated: false })
      await scheduler.onSessionMetadataTransition('sess-free', { addedLabelIds: [LABEL_ID] })
      // Unknown sessions (no context at all) behave the same.
      await scheduler.onSessionMetadataTransition('sess-ghost', { addedLabelIds: [LABEL_ID] })
      expect(runSessionIds).toHaveLength(0)
    } finally {
      stop(harness)
    }
  })

  it('disabled / paused / other-account definitions do not dispatch', async () => {
    const harness = makeHarness()
    const { scheduler, runSessionIds } = harness
    try {
      await harness.setListed([
        makeAutomation({ id: '33333333-3333-4333-8333-333333333333', enabled: false }),
        makeAutomation({ id: '44444444-4444-4444-8444-444444444444', pausedReason: 'consecutiveFailures' }),
        makeAutomation({ id: '55555555-5555-4555-8555-555555555555', createdByAccountId: OTHER_ACCOUNT }),
      ])
      harness.setSessionContext('sess-a', { projectId: PROJECT_ID, automationInitiated: false })
      await scheduler.onSessionMetadataTransition('sess-a', { addedLabelIds: [LABEL_ID] })
      expect(runSessionIds).toHaveLength(0)
    } finally {
      stop(harness)
    }
  })
})

describe('POO-503 sessionStatus transitions', () => {
  it('only the transition INTO the trigger status dispatches', async () => {
    const harness = makeHarness()
    const { scheduler, runSessionIds } = harness
    try {
      await harness.setListed([makeAutomation({ trigger: { event: 'sessionStatus', status: 'done' } })])
      harness.setSessionContext('sess-a', { projectId: PROJECT_ID, automationInitiated: false })

      await scheduler.onSessionMetadataTransition('sess-a', { sessionStatus: 'todo' })
      expect(runSessionIds).toHaveLength(0)

      await scheduler.onSessionMetadataTransition('sess-a', { sessionStatus: 'done' })
      expect(runSessionIds).toHaveLength(1)
    } finally {
      stop(harness)
    }
  })

  it('a status transition never fires a labelAdd task and vice versa', async () => {
    const harness = makeHarness()
    const { scheduler, runSessionIds } = harness
    try {
      await harness.setListed([
        makeAutomation({ id: '66666666-6666-4666-8666-666666666666', trigger: { event: 'labelAdd', labelId: LABEL_ID } }),
        makeAutomation({ id: '77777777-7777-4777-8777-777777777777', trigger: { event: 'sessionStatus', status: 'done' } }),
      ])
      harness.setSessionContext('sess-a', { projectId: PROJECT_ID, automationInitiated: false })
      await scheduler.onSessionMetadataTransition('sess-a', { sessionStatus: 'done' })
      expect(runSessionIds).toHaveLength(1)
      await scheduler.onSessionMetadataTransition('sess-a', { addedLabelIds: [LABEL_ID] })
      expect(runSessionIds).toHaveLength(2)
    } finally {
      stop(harness)
    }
  })
})

describe('POO-530: the trigger source rides dispatch → claim → execute', () => {
  it('executeRun receives the SAME source for both the label hit and the status hit', async () => {
    const harness = makeHarness()
    const { scheduler, executeInputs } = harness
    try {
      // Two tasks share ONE transition — a labelAdd task and a sessionStatus
      // task — so the same assembled source must reach both runs.
      await harness.setListed([
        makeAutomation({ id: '22222222-2222-4222-8222-222222222222' }),
        makeAutomation({ id: '77777777-7777-4777-8777-777777777777', trigger: { event: 'sessionStatus', status: 'done' } }),
      ])
      harness.setSessionContext('sess-a', { projectId: PROJECT_ID, automationInitiated: false })
      const source = makeTriggerSource()
      await scheduler.onSessionMetadataTransition(
        'sess-a',
        { addedLabelIds: [LABEL_ID], sessionStatus: 'done' },
        source,
      )
      expect(executeInputs).toHaveLength(2)
      expect(executeInputs.map((input) => input.automation.id)).toEqual([
        '22222222-2222-4222-8222-222222222222',
        '77777777-7777-4777-8777-777777777777',
      ])
      // One assembled source, carried verbatim to BOTH runs.
      expect(executeInputs[0]!.triggerSource).toEqual(source)
      expect(executeInputs[1]!.triggerSource).toEqual(source)
    } finally {
      stop(harness)
    }
  })

  it('the retry of a failed run carries the same source', async () => {
    const harness = makeHarness()
    const { scheduler, executeInputs } = harness
    // A millisecond retry ladder so the test drives it directly.
    ;(scheduler as unknown as { deps: ProjectAutomationSchedulerDeps }).deps.retryDelaysMs = [5, 5]
    try {
      await harness.setListed([makeAutomation()])
      harness.setSessionContext('sess-a', { projectId: PROJECT_ID, automationInitiated: false })
      const source = makeTriggerSource()
      await scheduler.onSessionMetadataTransition('sess-a', { addedLabelIds: [LABEL_ID] }, source)
      expect(executeInputs).toHaveLength(1)

      // The first attempt settles failed → the retry ladder re-runs the SAME
      // occurrence with the SAME source.
      await scheduler.onRunSettled(executeInputs[0]!.runId, { status: 'failed', reason: '第一次没跑成', sessionId: 'sess-1' })
      await wait(40)
      expect(executeInputs).toHaveLength(2)
      expect(executeInputs[1]!.triggerSource).toEqual(source)
    } finally {
      stop(harness)
    }
  })
})

describe('POO-503 M4: the cold window — edge triggers before the first refresh are not lost', () => {
  /** A harness whose FIRST definition refresh is gated: the scheduler runs
   * (transitions are accepted) but `definitionsReady` stays false until the
   * gate releases — exactly the startup window the review flagged. */
  function makeGatedHarness(): {
    scheduler: ProjectAutomationScheduler
    runSessionIds: string[]
    executeInputs: Array<{ automation: { id: string }; triggerSource?: AutomationTriggerSource; runId: string }>
    setSessionContext(sessionId: string, context: { projectId?: string; automationInitiated: boolean } | null): void
    releaseFirstRefresh(automations: ProjectAutomationWithRecords[]): void
    coldQueueDepth(): number
  } {
    const runSessionIds: string[] = []
    const executeInputs: Array<{ automation: { id: string }; triggerSource?: AutomationTriggerSource; runId: string }> = []
    const contexts = new Map<string, { projectId?: string; automationInitiated: boolean } | null>()
    let releaseGate!: () => void
    const gate = new Promise<void>((resolve) => { releaseGate = resolve })
    let listed: ProjectAutomationWithRecords[] = []

    const admin = {
      listProjectAutomations: async () => {
        // The FIRST call (the startup refresh) blocks on the gate; later calls
        // (the test's explicit refreshes) resolve immediately.
        if (listed.length === 0) await gate
        return { contractVersion: 1, projectId: PROJECT_ID, revision: 'rev', automations: listed }
      },
      claimProjectAutomationRun: async () => ({
        contractVersion: 1,
        automationId: '22222222-2222-4222-8222-222222222222',
        scheduledTs: new Date().toISOString(),
        claimed: true,
      }),
      appendProjectAutomationRecord: async (_projectId: string, automationId: string, input: AppendAutomationRunRecordInput) => ({
        contractVersion: 1,
        automationId,
        record: { id: `record-${input.ts}`, automationId, createdAt: new Date().toISOString() },
        automation: { ...(listed[0] ?? makeAutomation()), pausedReason: null },
      }),
    } as unknown as ProjectAutomationsAdmin

    const scheduler = new ProjectAutomationScheduler({
      getAdmin: () => admin,
      getAccountId: () => ACCOUNT,
      getDevice: () => 'device-a',
      executeRun: async (input) => {
        executeInputs.push(input)
        runSessionIds.push(`sess-${runSessionIds.length + 1}`)
        return { sessionId: runSessionIds[runSessionIds.length - 1]! }
      },
      getSessionContext: (sessionId) => contexts.get(sessionId) ?? null,
      notifyAutomationEvent: () => {},
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    })
    scheduler.start()
    return {
      scheduler,
      runSessionIds,
      executeInputs,
      setSessionContext: (sessionId, context) => { contexts.set(sessionId, context) },
      releaseFirstRefresh: (automations) => {
        listed = automations
        releaseGate()
      },
      coldQueueDepth: () =>
        (scheduler as unknown as { coldWindowTransitions: unknown[] }).coldWindowTransitions.length,
    }
  }

  /** A record stamped at `now` — keeps the post-refresh startup catch-up a
   * no-op so only the REPLAY dispatches in this describe. */
  function handledAtNow(): NonNullable<ProjectAutomationWithRecords['recentRecords']>[number] {
    const now = new Date().toISOString()
    return {
      id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      automationId: '22222222-2222-4222-8222-222222222222',
      ts: now,
      status: 'ok',
      result: null,
      reason: null,
      credits: null,
      sessionId: null,
      makeupOf: null,
      device: 'device-a',
      createdAt: now,
    }
  }

  it('a transition firing before the first refresh parks and dispatches when the refresh lands', async () => {
    const harness = makeGatedHarness()
    const { scheduler, runSessionIds } = harness
    try {
      // The startup refresh is gated → the trigger path is cold. The edge
      // still arrives (it must NOT be dropped — the old level-triggered
      // funnel would have re-caught it on the next header rewrite; the edge
      // detector never gets a second chance).
      harness.setSessionContext('sess-cold', { projectId: PROJECT_ID, automationInitiated: false })
      await new Promise((resolve) => setTimeout(resolve, 10))
      await scheduler.onSessionMetadataTransition('sess-cold', { addedLabelIds: [LABEL_ID] })
      expect(runSessionIds).toHaveLength(0)

      // The first refresh completes → the parked transition replays.
      harness.releaseFirstRefresh([makeAutomation({ recentRecords: [handledAtNow()] })])
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(runSessionIds).toHaveLength(1)
      expect(harness.coldQueueDepth()).toBe(0)
    } finally {
      harness.scheduler.stop()
    }
  })

  it('the replay of a parked transition carries the trigger source back (POO-530)', async () => {
    const harness = makeGatedHarness()
    const { scheduler, runSessionIds, executeInputs } = harness
    try {
      harness.setSessionContext('sess-cold-src', { projectId: PROJECT_ID, automationInitiated: false })
      await new Promise((resolve) => setTimeout(resolve, 10))
      const source = makeTriggerSource({ sessionId: 'sess-cold-src' })
      await scheduler.onSessionMetadataTransition('sess-cold-src', { addedLabelIds: [LABEL_ID] }, source)
      expect(executeInputs).toHaveLength(0)

      // The first refresh completes → the parked edge replays WITH its source.
      harness.releaseFirstRefresh([makeAutomation({ recentRecords: [handledAtNow()] })])
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(runSessionIds).toHaveLength(1)
      expect(executeInputs[0]!.triggerSource).toEqual(source)
    } finally {
      harness.scheduler.stop()
    }
  })

  it('the cold-window queue is bounded (100) — the OLDEST transitions are dropped, the newest 100 kept in order (A9)', async () => {
    const harness = makeGatedHarness()
    const { scheduler } = harness
    try {
      await new Promise((resolve) => setTimeout(resolve, 10))
      for (let i = 0; i < 105; i++) {
        // The first few edges carry a source (POO-530): the overflow log
        // serializes a DROPPED entry wholesale, so the with-source
        // serialization branch really runs here.
        const source = i < 10 ? makeTriggerSource({ sessionId: `sess-${i}` }) : undefined
        await scheduler.onSessionMetadataTransition(`sess-${i}`, { addedLabelIds: [`lbl-${i}`] }, source)
      }
      const queue = (scheduler as unknown as { coldWindowTransitions: Array<{ sessionId: string; triggerSource?: unknown }> }).coldWindowTransitions
      expect(queue).toHaveLength(100)
      // Pin WHICH end was dropped: sess-0..4 (oldest) are gone, sess-5..104
      // (newest) survive in arrival order — dropping the NEWEST end instead
      // must fail here.
      expect(queue[0]!.sessionId).toBe('sess-5')
      expect(queue[queue.length - 1]!.sessionId).toBe('sess-104')
      expect(queue.map((entry) => entry.sessionId)).toEqual(
        Array.from({ length: 100 }, (_, i) => `sess-${i + 5}`),
      )
      // The five dropped entries (sess-0..4, sources attached) went through
      // the overflow log's JSON.stringify — prove the surviving sources are
      // plain data that survives the same round-trip.
      for (const entry of queue.slice(0, 5)) {
        expect(JSON.parse(JSON.stringify(entry))).toEqual(entry)
      }
    } finally {
      harness.scheduler.stop()
    }
  })
})

describe('POO-503 A3: the cold window ends at the first SUCCESSFUL refresh', () => {
  /** A harness whose enumeration can fail (the spaces list throws), whose
   * account can be absent, and whose executeRun records the makeup flag. */
  function makeColdHarness(options: { accountReady?: boolean } = {}): {
    scheduler: ProjectAutomationScheduler
    runSessionIds: string[]
    makeupOfs: Array<string | undefined>
    setSessionContext(sessionId: string, context: { projectId?: string; automationInitiated: boolean } | null): void
    setListed(automations: ProjectAutomationWithRecords[]): void
    setAccountReady(ready: boolean): void
  } {
    const runSessionIds: string[] = []
    const makeupOfs: Array<string | undefined> = []
    const contexts = new Map<string, { projectId?: string; automationInitiated: boolean } | null>()
    const accountReady = { value: options.accountReady ?? true }
    let listed: ProjectAutomationWithRecords[] = []

    const admin = {
      listProjectAutomations: async () => ({
        contractVersion: 1,
        projectId: PROJECT_ID,
        revision: 'rev',
        automations: listed,
      }),
      claimProjectAutomationRun: async () => ({
        contractVersion: 1,
        automationId: '22222222-2222-4222-8222-222222222222',
        scheduledTs: new Date().toISOString(),
        claimed: true,
      }),
      appendProjectAutomationRecord: async (_projectId: string, automationId: string, input: AppendAutomationRunRecordInput) => ({
        contractVersion: 1,
        automationId,
        record: { id: `record-${input.ts}`, automationId, createdAt: new Date().toISOString() },
        automation: { ...(listed[0] ?? makeAutomation()), pausedReason: null },
      }),
    } as unknown as ProjectAutomationsAdmin

    const scheduler = new ProjectAutomationScheduler({
      getAdmin: () => admin,
      getAccountId: () => (accountReady.value ? ACCOUNT : null),
      getDevice: () => 'device-a',
      executeRun: async ({ makeupOf }) => {
        runSessionIds.push(`sess-${runSessionIds.length + 1}`)
        makeupOfs.push(makeupOf)
        return { sessionId: runSessionIds[runSessionIds.length - 1]! }
      },
      getSessionContext: (sessionId) => contexts.get(sessionId) ?? null,
      notifyAutomationEvent: () => {},
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    })
    scheduler.start()
    return {
      scheduler,
      runSessionIds,
      makeupOfs,
      setSessionContext: (sessionId, context) => { contexts.set(sessionId, context) },
      setListed: (automations) => { listed = automations },
      setAccountReady: (ready) => { accountReady.value = ready },
    }
  }

  /** Asia/Shanghai HH:mm of `ms` (unpadded hour — the schedule copy shape). */
  function shanghaiHhMm(ms: number): string {
    const shifted = new Date(ms + 8 * 60 * 60 * 1000)
    return `${shifted.getUTCHours()}:${String(shifted.getUTCMinutes()).padStart(2, '0')}`
  }

  it('edges that fire while the project enumeration fails are KEPT and replay once the refresh succeeds', async () => {
    spacesFailure.active = true
    const harness = makeColdHarness()
    const { scheduler, runSessionIds } = harness
    try {
      // The first refresh fails → the trigger path stays cold.
      await scheduler.refreshDefinitions()
      harness.setSessionContext('sess-cold-net', { projectId: PROJECT_ID, automationInitiated: false })
      await scheduler.onSessionMetadataTransition('sess-cold-net', { addedLabelIds: [LABEL_ID] })
      expect(runSessionIds).toHaveLength(0)

      // The enumeration recovers → the refresh succeeds → the parked edge
      // replays and dispatches.
      spacesFailure.active = false
      harness.setListed([makeAutomation()])
      await scheduler.refreshDefinitions()
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(runSessionIds).toHaveLength(1)
    } finally {
      spacesFailure.active = false
      harness.scheduler.stop()
    }
  })

  it('edges that fire while signed out park and replay once the account is ready', async () => {
    // The account is absent FROM START — the launch refresh fails and the
    // cold window stays open across the signed-out stretch.
    const harness = makeColdHarness({ accountReady: false })
    const { scheduler, runSessionIds, setAccountReady } = harness
    try {
      setAccountReady(false)
      await scheduler.refreshDefinitions()
      harness.setSessionContext('sess-cold-acct', { projectId: PROJECT_ID, automationInitiated: false })
      await scheduler.onSessionMetadataTransition('sess-cold-acct', { addedLabelIds: [LABEL_ID] })
      expect(runSessionIds).toHaveLength(0)

      setAccountReady(true)
      harness.setListed([makeAutomation()])
      await scheduler.refreshDefinitions()
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(runSessionIds).toHaveLength(1)
    } finally {
      harness.scheduler.stop()
    }
  })

  it('the startup catch-up runs after the first SUCCESSFUL refresh — an empty first pass neither runs it nor blocks it', async () => {
    spacesFailure.active = true
    const harness = makeColdHarness()
    const { scheduler, makeupOfs, setListed } = harness
    try {
      // The launch refresh fails (empty cache): no catch-up now.
      await wait(20)
      expect(makeupOfs).toHaveLength(0)

      // The enumeration recovers; the cache then holds a scheduled task with
      // a MISSED occurrence and no records — the first SUCCESS owns catch-up.
      spacesFailure.active = false
      const missedWall = shanghaiHhMm(Date.now() - 90_000)
      setListed([makeAutomation({ kind: 'scheduled', schedule: { freq: 'daily', time: missedWall }, trigger: null })])
      await scheduler.refreshDefinitions()
      await wait(30)
      expect(makeupOfs).toHaveLength(1)
      expect(makeupOfs[0]).toBeDefined()
    } finally {
      spacesFailure.active = false
      harness.scheduler.stop()
    }
  })
})
