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
 * wire. RUN_NOW is the batch-1 placeholder ({ accepted: true }) — the engine
 * execution lands with the next batch.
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

function createHarness(admin: ProjectAutomationsAdmin) {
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
    sessionManager: {} as HandlerDeps['sessionManager'],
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

  it('registers exactly the five PA-CORE channels and never a legacy channel', () => {
    const harness = createHarness(admin as unknown as ProjectAutomationsAdmin)
    expect(HANDLED_CHANNELS).toHaveLength(5)
    for (const channel of HANDLED_CHANNELS) {
      expect(harness.handlers.has(channel)).toBe(true)
    }
    expect(harness.handlers.has(RPC_CHANNELS.automations.GET)).toBe(false)
    expect(harness.handlers.has(RPC_CHANNELS.automations.DELETE)).toBe(false)
    expect(harness.handlers.has(RPC_CHANNELS.automations.GET_HISTORY)).toBe(false)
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

  it('acknowledges runNow without touching the adapter or the engine (batch-1 placeholder)', async () => {
    const harness = createHarness(admin as unknown as ProjectAutomationsAdmin)
    const result = await harness.invoke(RPC_CHANNELS.automations.RUN_NOW, { projectId: PROJECT_ID, automationId: AUTOMATION_ID })
    expect(result).toEqual({ accepted: true })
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
