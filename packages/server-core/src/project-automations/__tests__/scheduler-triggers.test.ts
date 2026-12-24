import { describe, expect, it, mock } from 'bun:test'

// The definition refresh walks the signed-in account's projects through the
// pm project-members service — a live service with its own platform deps.
// The isolated harness pins it to ONE project (same seams as production).
mock.module('../../project-members/service', () => ({
  pmListProjects: async () => ({ projects: [{ id: 'prj_trg' }] }),
  pmListProductSpacesR3: async () => ({ enterpriseSummaries: [], spaces: { personalProductSpaceId: 'space-personal' } }),
}))

import { ProjectAutomationScheduler, type ProjectAutomationSchedulerDeps } from '../scheduler'
import type { ProjectAutomationsAdmin } from '../admin-client'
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
  setListed(automations: ProjectAutomationWithRecords[]): Promise<void>
  setSessionContext(sessionId: string, context: { projectId?: string; automationInitiated: boolean } | null): void
}

function makeHarness(): Harness {
  const runSessionIds: string[] = []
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
    executeRun: async () => {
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
    setListed: async (automations) => {
      listed = automations
      await scheduler.refreshDefinitions()
    },
    setSessionContext: (sessionId, context) => { contexts.set(sessionId, context) },
  }
}

const stop = (harness: Harness) => harness.scheduler.stop()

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
