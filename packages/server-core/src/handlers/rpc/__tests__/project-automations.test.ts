import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import { AdminError } from '@polo-ai/shared/admin'
import type { HandlerFn, RpcServer } from '@polo-ai/server-core/transport'
import type { HandlerDeps } from '../../handler-deps'
import {
  HANDLED_CHANNELS,
  registerProjectAutomationsHandlers,
} from '../project-automations'
import {
  ProjectAutomationsAdminUnavailableError,
  resetProjectAutomationsAdminForTests,
  setProjectAutomationsAdminForTests,
  type ProjectAutomationsAdmin,
} from '../../../project-automations/admin-client'

/**
 * POO-496 PA-CORE-01 (batch 1): the five new automations channels are
 * registered and forward the LOCAL boundary payload onto the admin adapter
 * (mock adapter), with the adapter's stable `pauto_*` codes propagated to the
 * wire. POO-496 batch 2: RUN_NOW delegates to the project automation
 * scheduler. POO-497 PA-UI: LIST_RECORDS joins as the sixth channel — the
 * admin run-records endpoint's LOCAL forward (W5-a pagination).
 */

const PROJECT_ID = 'prj_11111111'
const AUTOMATION_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

interface RecordedCall {
  method: string
  args?: unknown[]
}

class FakeProjectAutomationsAdmin {
  readonly calls: RecordedCall[] = []
  listError: unknown = null
  createResult: unknown = {
    contractVersion: 1,
    automation: automationFixture(),
  }

  async listProjectAutomations(projectId: string): Promise<unknown> {
    this.calls.push({ method: 'listProjectAutomations', args: [projectId] })
    if (this.listError) throw this.listError
    return {
      contractVersion: 1,
      projectId,
      revision: 'a'.repeat(64),
      automations: [automationFixture()],
    }
  }

  async createProjectAutomation(projectId: string, input: unknown): Promise<unknown> {
    this.calls.push({ method: 'createProjectAutomation', args: [projectId, input] })
    return this.createResult
  }

  async updateProjectAutomation(projectId: string, automationId: string, input: unknown): Promise<unknown> {
    this.calls.push({ method: 'updateProjectAutomation', args: [projectId, automationId, input] })
    return { contractVersion: 1, automation: automationFixture() }
  }

  async claimProjectAutomationRun(projectId: string, automationId: string, input: unknown): Promise<unknown> {
    this.calls.push({ method: 'claimProjectAutomationRun', args: [projectId, automationId, input] })
    return {
      contractVersion: 1,
      automationId,
      scheduledTs: (input as { scheduledTs: string }).scheduledTs,
      claimed: false,
      holder: 'other-device',
    }
  }

  // POO-497 PA-UI (W5-a): the paged run-record forward target.
  async listProjectAutomationRecords(projectId: string, automationId: string, query?: unknown): Promise<unknown> {
    this.calls.push({ method: 'listProjectAutomationRecords', args: [projectId, automationId, query] })
    return {
      contractVersion: 1,
      automationId,
      records: [recordFixture()],
      hasMore: true,
    }
  }
}

function recordFixture() {
  return {
    id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    automationId: AUTOMATION_ID,
    ts: '2026-12-24T01:00:00.000Z',
    status: 'ok',
    result: '周报整理完成',
    reason: null,
    credits: 12,
    sessionId: 'sess-1',
    makeupOf: null,
    device: 'device-a',
    createdAt: '2026-12-24T01:05:00.000Z',
  }
}

function automationFixture() {
  return {
    id: AUTOMATION_ID,
    projectId: PROJECT_ID,
    name: '周报整理',
    kind: 'scheduled',
    schedule: { freq: 'daily', time: '09:00' },
    trigger: null,
    instruction: '每周一早上 9 点做上周经营周报',
    enabled: true,
    pausedReason: null,
    consecutiveFailures: 0,
    createdByAccountId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01',
    createdAt: '2026-12-24T01:02:03.000Z',
    updatedAt: '2026-12-24T01:02:03.000Z',
    recentRecords: [],
  }
}

function captureError(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => null,
    (error: unknown) => error,
  )
}

function createHarness(admin: ProjectAutomationsAdmin, scheduler?: {
  runNow?(automationId: string): Promise<{ accepted: boolean; sessionId?: string; reason?: string }>
  upsertDefinition?(automation: unknown): void
  refreshDefinitions?(): Promise<void>
}) {
  const handlers = new Map<string, HandlerFn>()
  const server: RpcServer = {
    handle(channel, handler) {
      handlers.set(channel, handler)
    },
    push() {},
    async invokeClient() {
      return undefined
    },
    hasClientCapability() {
      return false
    },
    findClientsWithCapability() {
      return []
    },
  }

  const deps = {
    // POO-496 batch 2: RUN_NOW delegates to the project automation scheduler
    // hanging off the session manager; tests without a scheduler exercise the
    // unavailable face.
    sessionManager: {
      getProjectAutomationScheduler: scheduler
        ? () => scheduler
        : () => null,
    } as unknown as HandlerDeps['sessionManager'],
    oauthFlowStore: {} as HandlerDeps['oauthFlowStore'],
    platform: {
      appRootPath: '/',
      resourcesPath: '/',
      isPackaged: false,
      appVersion: '0.0.0-test',
      isDebugMode: true,
      logger: {
        info: mock(() => {}),
        warn: mock(() => {}),
        error: mock(() => {}),
        debug: mock(() => {}),
      },
      imageProcessor: {
        getMetadata: async () => null,
        process: async () => Buffer.from(''),
      },
    },
  } satisfies HandlerDeps

  registerProjectAutomationsHandlers(server, deps)

  const invoke = async (channel: string, ...args: unknown[]): Promise<unknown> => {
    const handler = handlers.get(channel)
    if (!handler) throw new Error(`handler not registered: ${channel}`)
    return await handler({} as never, ...args)
  }

  return { handlers, invoke }
}

describe('registerProjectAutomationsHandlers', () => {
  let admin: FakeProjectAutomationsAdmin

  beforeEach(() => {
    admin = new FakeProjectAutomationsAdmin()
    setProjectAutomationsAdminForTests(admin as unknown as ProjectAutomationsAdmin)
  })

  afterEach(() => {
    resetProjectAutomationsAdminForTests()
  })

  it('registers exactly the PA-CORE channels (five + the POO-497 records forward) and never a legacy channel', () => {
    const harness = createHarness(admin as unknown as ProjectAutomationsAdmin)
    // POO-497 PA-UI (W5-a) adds LIST_RECORDS — the admin records endpoint's
    // LOCAL forward — as the sixth channel.
    expect(HANDLED_CHANNELS).toHaveLength(6)
    for (const channel of HANDLED_CHANNELS) {
      expect(harness.handlers.has(channel)).toBe(true)
    }
    expect(harness.handlers.has(RPC_CHANNELS.automations.LIST_RECORDS)).toBe(true)
    expect(harness.handlers.has(RPC_CHANNELS.automations.GET)).toBe(false)
    expect(harness.handlers.has(RPC_CHANNELS.automations.DELETE)).toBe(false)
    expect(harness.handlers.has(RPC_CHANNELS.automations.GET_HISTORY)).toBe(false)
  })

  it('lists run records through the adapter (POO-497 records forward)', async () => {
    const harness = createHarness(admin as unknown as ProjectAutomationsAdmin)
    const query = { limit: 20, beforeTs: '2026-12-24T01:00:00.000Z' }
    const result = await harness.invoke(RPC_CHANNELS.automations.LIST_RECORDS, { projectId: PROJECT_ID, automationId: AUTOMATION_ID, query }) as Record<string, unknown>
    expect(result).toMatchObject({ contractVersion: 1, automationId: AUTOMATION_ID, hasMore: true })
    expect(admin.calls).toEqual([{ method: 'listProjectAutomationRecords', args: [PROJECT_ID, AUTOMATION_ID, query] }])
  })

  it('lists a project through the adapter and returns the contract shape verbatim', async () => {
    const harness = createHarness(admin as unknown as ProjectAutomationsAdmin)
    const result = await harness.invoke(RPC_CHANNELS.automations.LIST_PROJECT, { projectId: PROJECT_ID }) as Record<string, unknown>
    expect(result).toMatchObject({ contractVersion: 1, projectId: PROJECT_ID })
    expect(admin.calls).toEqual([{ method: 'listProjectAutomations', args: [PROJECT_ID] }])
  })

  it('creates with the contract-validated input and forwards the projectId', async () => {
    const harness = createHarness(admin as unknown as ProjectAutomationsAdmin)
    const input = {
      name: '周报整理',
      kind: 'scheduled',
      schedule: { freq: 'daily', time: '09:00' },
      instruction: '每周一早上 9 点做上周经营周报',
    }
    const result = await harness.invoke(RPC_CHANNELS.automations.CREATE, { projectId: PROJECT_ID, input }) as Record<string, unknown>
    expect(result).toMatchObject({ contractVersion: 1, automation: { id: AUTOMATION_ID } })
    expect(admin.calls).toEqual([{ method: 'createProjectAutomation', args: [PROJECT_ID, input] }])
  })

  it('updates through the adapter (partial contract input rides untouched)', async () => {
    const harness = createHarness(admin as unknown as ProjectAutomationsAdmin)
    const input = { enabled: false }
    await harness.invoke(RPC_CHANNELS.automations.UPDATE, { projectId: PROJECT_ID, automationId: AUTOMATION_ID, input })
    expect(admin.calls).toEqual([{ method: 'updateProjectAutomation', args: [PROJECT_ID, AUTOMATION_ID, input] }])
  })

  it('claims a run and passes a live holder through unchanged (plan D3)', async () => {
    const harness = createHarness(admin as unknown as ProjectAutomationsAdmin)
    const input = { scheduledTs: '2026-12-28T01:00:00.000Z', device: 'device-a' }
    const result = await harness.invoke(RPC_CHANNELS.automations.CLAIM_RUN, { projectId: PROJECT_ID, automationId: AUTOMATION_ID, input }) as Record<string, unknown>
    expect(result).toMatchObject({ claimed: false, holder: 'other-device', scheduledTs: input.scheduledTs })
    expect(admin.calls).toEqual([{ method: 'claimProjectAutomationRun', args: [PROJECT_ID, AUTOMATION_ID, input] }])
  })

  it('runNow delegates to the scheduler and answers with its outcome (batch-2)', async () => {
    const scheduler = {
      runNow: async (automationId: string) => {
        schedulerCalls.push(automationId)
        return { accepted: true, sessionId: 'sess-run-now' }
      },
    }
    const schedulerCalls: string[] = []
    const harness = createHarness(admin as unknown as ProjectAutomationsAdmin, scheduler)
    const result = await harness.invoke(RPC_CHANNELS.automations.RUN_NOW, { projectId: PROJECT_ID, automationId: AUTOMATION_ID }) as Record<string, unknown>
    expect(result).toEqual({ accepted: true, sessionId: 'sess-run-now' })
    expect(schedulerCalls).toEqual([AUTOMATION_ID])
    expect(admin.calls).toEqual([])
  })

  it('A8: runNow accepted WITH a reason (started=false downstream) passes the reason through', async () => {
    const harness = createHarness(admin as unknown as ProjectAutomationsAdmin, {
      runNow: async () => ({ accepted: true, reason: '排队后认领被拒：另一台设备已接手' }),
    })
    const result = await harness.invoke(RPC_CHANNELS.automations.RUN_NOW, { projectId: PROJECT_ID, automationId: AUTOMATION_ID }) as Record<string, unknown>
    // The renderer keys its warning toast on this — dropping the reason used
    // to show 「运行已开始」 for a run that never started.
    expect(result).toEqual({ accepted: true, reason: '排队后认领被拒：另一台设备已接手' })
  })

  it('A4: CREATE upserts the response automation into the scheduler cache instead of a full refresh fan-out', async () => {
    const upserts: unknown[] = []
    const refreshes: number[] = []
    const harness = createHarness(admin as unknown as ProjectAutomationsAdmin, {
      upsertDefinition: (automation: unknown) => { upserts.push(automation) },
      refreshDefinitions: async () => { refreshes.push(1) },
    })
    const input = { name: '周报整理', kind: 'scheduled', schedule: { freq: 'daily', time: '09:00' }, instruction: '做周报' }
    const result = await harness.invoke(RPC_CHANNELS.automations.CREATE, { projectId: PROJECT_ID, input }) as Record<string, unknown>
    expect(result).toMatchObject({ contractVersion: 1, automation: { id: AUTOMATION_ID } })
    // Zero network: the cache update rides the response, no refresh call.
    expect(upserts).toHaveLength(1)
    expect((upserts[0] as { id: string }).id).toBe(AUTOMATION_ID)
    expect(refreshes).toHaveLength(0)
    expect(admin.calls).toEqual([{ method: 'createProjectAutomation', args: [PROJECT_ID, input] }])
  })

  it('A4: UPDATE upserts the edited definition (pause/resume included); an upsert failure cannot fail the write', async () => {
    const upserts: unknown[] = []
    const harness = createHarness(admin as unknown as ProjectAutomationsAdmin, {
      upsertDefinition: (automation: { id: string }) => {
        if (upserts.length === 0) {
          upserts.push(automation)
          return
        }
        throw new Error('cache exploded')
      },
    })
    const result = await harness.invoke(RPC_CHANNELS.automations.UPDATE, { projectId: PROJECT_ID, automationId: AUTOMATION_ID, input: { enabled: false } })
    expect(result).toMatchObject({ contractVersion: 1, automation: { id: AUTOMATION_ID } })
    expect(upserts).toHaveLength(1)
  })

  it('runNow without a scheduler answers pauto_service_unavailable (batch-2 face)', async () => {
    const harness = createHarness(admin as unknown as ProjectAutomationsAdmin)
    const error = await captureError(harness.invoke(RPC_CHANNELS.automations.RUN_NOW, { projectId: PROJECT_ID, automationId: AUTOMATION_ID }))
    expect(error).toMatchObject({ code: 'pauto_service_unavailable' })
    expect(admin.calls).toEqual([])
  })

  it('rejects malformed payloads with pauto_validation_error before any adapter call', async () => {
    const harness = createHarness(admin as unknown as ProjectAutomationsAdmin)
    const error = await captureError(harness.invoke(RPC_CHANNELS.automations.LIST_PROJECT, { projectId: '' }))
    expect(error).toMatchObject({ code: 'pauto_validation_error' })
    const smuggled = await captureError(harness.invoke(RPC_CHANNELS.automations.RUN_NOW, { projectId: PROJECT_ID, automationId: AUTOMATION_ID, extra: true }))
    expect(smuggled).toMatchObject({ code: 'pauto_validation_error' })
    const badSchedule = await captureError(harness.invoke(RPC_CHANNELS.automations.CREATE, {
      projectId: PROJECT_ID,
      input: { name: 'x', kind: 'scheduled', schedule: { freq: 'weekly', time: '09:00' }, instruction: 'y' },
    }))
    expect(badSchedule).toMatchObject({ code: 'pauto_validation_error' })
    expect(admin.calls).toEqual([])
  })

  it('propagates the adapter unavailable states as stable LOCAL codes', async () => {
    admin.listError = new ProjectAutomationsAdminUnavailableError('pauto_signed_out', 'No signed-in admin session is available')
    const harness = createHarness(admin as unknown as ProjectAutomationsAdmin)
    const signedOut = await captureError(harness.invoke(RPC_CHANNELS.automations.LIST_PROJECT, { projectId: PROJECT_ID }))
    expect(signedOut).toMatchObject({ code: 'pauto_signed_out' })

    admin.listError = new ProjectAutomationsAdminUnavailableError('pauto_admin_unreachable', 'No admin server is configured')
    const unreachable = await captureError(harness.invoke(RPC_CHANNELS.automations.LIST_PROJECT, { projectId: PROJECT_ID }))
    expect(unreachable).toMatchObject({ code: 'pauto_admin_unreachable' })
  })

  it('propagates generated contract codes from AdminError (pauto_not_found) and collapses the rest', async () => {
    admin.listError = new AdminError('missing', 'pauto_not_found', { status: 404 })
    const harness = createHarness(admin as unknown as ProjectAutomationsAdmin)
    const notFound = await captureError(harness.invoke(RPC_CHANNELS.automations.LIST_PROJECT, { projectId: PROJECT_ID }))
    expect(notFound).toMatchObject({ code: 'pauto_not_found' })

    admin.listError = new AdminError('boom', 'SERVER_ERROR', { status: 500 })
    const collapsed = await captureError(harness.invoke(RPC_CHANNELS.automations.LIST_PROJECT, { projectId: PROJECT_ID }))
    expect(collapsed).toMatchObject({ code: 'pauto_service_unavailable' })
  })
})
