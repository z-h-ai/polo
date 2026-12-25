import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  createManagedSession,
  SessionManager,
} from './SessionManager.ts'
import {
  resetProjectAutomationsAdminForTests,
  setProjectAutomationsAdminForTests,
  type ProjectAutomationsAdmin,
} from '../project-automations/admin-client'
import {
  resetProductSpaceExecutionRegistryForTests,
  setRuntimeActiveProductSpace,
  setRuntimeActiveProductSpaceAccount,
} from '../runtime/product-space-executions'
import {
  setSyncTrustedProductSpaceAccountId,
  setTrustedProductSpaceAccountProvider,
} from '../handlers/rpc/trusted-product-space-account'
import { createLabel } from '@polo-ai/shared/labels/crud'
import { loadLabelConfig } from '@polo-ai/shared/labels/storage'

/**
 * POO-510: the automations facade resolves a spoken label NAME in
 * `trigger.labelId` against the workspace label config BEFORE contract
 * parsing — the server must receive the resolved label ID, and an unknown
 * name must fail locally with the available-label list (the server is never
 * called). Mirrors pa-facade-first-run.test.ts's stubbing pattern.
 */

const accountA = 'account-a'
const enterpriseSpaceId = 'space-ent'
const workspaceId = 'ws_trigger_label'

type ManagedRecord = ReturnType<typeof createManagedSession>

describe('PA facade create/update: trigger labelId by NAME (POO-510)', () => {
  let tmpRoot: string
  let sm: SessionManager
  let workspace: { id: string; name: string; rootPath: string; createdAt: number }
  let configuredId: string
  let createCalls: unknown[]
  let updateCalls: unknown[]

  function facadeFor(id: string): {
    create(args: { projectId: string; input: unknown }): Promise<{ ok: boolean; error?: string }>
    update(args: { projectId: string; automationId: string; input: unknown }): Promise<{ ok: boolean; error?: string }>
  } {
    const callbacks = (sm as unknown as {
      buildManagedSessionToolCallbacks(m: ManagedRecord): Record<string, (...args: unknown[]) => unknown>
    }).buildManagedSessionToolCallbacks(
      (sm as unknown as { sessions: Map<string, ManagedRecord> }).sessions.get(id)!,
    )
    return callbacks.getProjectAutomationsFn() as never
  }

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-pa-trigger-label-'))
    // Same trusted-scope setup as pa-facade-first-run.test.ts.
    resetProductSpaceExecutionRegistryForTests()
    setTrustedProductSpaceAccountProvider(async () => accountA)
    setSyncTrustedProductSpaceAccountId(accountA)
    setRuntimeActiveProductSpace(enterpriseSpaceId, 'enterprise')
    setRuntimeActiveProductSpaceAccount(accountA)
    // Seed the workspace with one real Chinese-named label (as the RPC path
    // would have created it) — POO-510 gives it a stable u- id.
    createLabel(tmpRoot, { name: '已完成', color: 'foreground/50' })
    configuredId = loadLabelConfig(tmpRoot).labels.find(l => l.name === '已完成')!.id

    createCalls = []
    updateCalls = []
    const triggeredAutomation = {
      id: 'auto-1',
      projectId: 'proj-a',
      name: '周报',
      kind: 'triggered',
      schedule: null,
      trigger: { event: 'labelAdd', labelId: configuredId },
      instruction: '做周报',
      enabled: true,
      pausedReason: null,
      consecutiveFailures: 0,
      createdByAccountId: accountA,
      createdAt: '2026-12-25T00:00:00.000Z',
      updatedAt: '2026-12-25T00:00:00.000Z',
    }
    setProjectAutomationsAdminForTests({
      createProjectAutomation: async (_projectId: string, input: unknown) => {
        createCalls.push(input)
        return { contractVersion: 1, automation: triggeredAutomation }
      },
      updateProjectAutomation: async (_projectId: string, _automationId: string, input: unknown) => {
        updateCalls.push(input)
        return { contractVersion: 1, automation: triggeredAutomation }
      },
    } as unknown as ProjectAutomationsAdmin)

    workspace = { id: workspaceId, name: 'Trigger Label Workspace', rootPath: tmpRoot, createdAt: Date.now() }
    sm = new SessionManager({ workspace: workspace as never })
    ;(sm as unknown as { initGate: { markReady(): void } }).initGate.markReady()
    const managed = createManagedSession({
      id: 'trigger-user',
      workspaceRootPath: tmpRoot,
      name: 'trigger-user',
      sessionStatus: 'todo',
      labels: [],
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      productSpaceId: enterpriseSpaceId,
      accountId: accountA,
      projectId: 'proj-a',
      messages: [],
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0, contextTokens: 0 },
    } as never, workspace as never, { messagesLoaded: true, messages: [] as never })
    ;(sm as unknown as { sessions: Map<string, ManagedRecord> }).sessions.set('trigger-user', managed)
  })

  afterEach(() => {
    resetProjectAutomationsAdminForTests()
    rmSync(tmpRoot, { recursive: true, force: true })
    resetProductSpaceExecutionRegistryForTests()
    setRuntimeActiveProductSpace(null)
    setSyncTrustedProductSpaceAccountId(null)
  })

  it('create with a Chinese label NAME → the server receives the resolved label ID, every other field untouched', async () => {
    const input = { name: '周报', kind: 'triggered', trigger: { event: 'labelAdd', labelId: '已完成' }, instruction: '做周报', enabled: false }
    const result = await facadeFor('trigger-user').create({ projectId: 'proj-a', input })
    expect(result.ok).toBe(true)
    expect(createCalls).toHaveLength(1)
    // Full-field equality: ONLY trigger.labelId differs from what was sent.
    expect(createCalls[0]).toEqual({
      name: '周报',
      kind: 'triggered',
      trigger: { event: 'labelAdd', labelId: configuredId },
      instruction: '做周报',
      enabled: false,
    })
  })

  it('create with an exact label ID passes through unchanged (full-field equality)', async () => {
    const input = { name: '周报', kind: 'triggered', trigger: { event: 'labelAdd', labelId: configuredId }, instruction: '做周报', enabled: false }
    const result = await facadeFor('trigger-user').create({ projectId: 'proj-a', input })
    expect(result.ok).toBe(true)
    expect(createCalls[0]).toEqual(input)
  })

  it('event=sessionStatus trigger passes through VERBATIM (deep-equal input to the server)', async () => {
    const input = { name: '周报', kind: 'triggered', trigger: { event: 'sessionStatus', status: 'done' }, instruction: '做周报', enabled: false }
    const result = await facadeFor('trigger-user').create({ projectId: 'proj-a', input })
    expect(result.ok).toBe(true)
    expect(createCalls).toHaveLength(1)
    expect(createCalls[0]).toEqual(input)
  })

  it('create with an unknown name fails LOCALLY with the available-label list — server never called', async () => {
    const result = await facadeFor('trigger-user').create({
      projectId: 'proj-a',
      input: { name: '周报', kind: 'triggered', trigger: { event: 'labelAdd', labelId: '没有的标签' }, instruction: '做周报' },
    })
    expect(result.ok).toBe(false)
    expect(result.error).toContain('没有叫「没有的标签」的标签')
    expect(result.error).toContain('已完成')
    expect(createCalls).toHaveLength(0)
  })

  it('trigger NOT an object → never resolved; the contract verdict applies (server untouched)', async () => {
    const result = await facadeFor('trigger-user').create({
      projectId: 'proj-a',
      input: { name: '周报', kind: 'triggered', trigger: ['labelAdd'], instruction: '做周报' },
    })
    expect(result.ok).toBe(false)
    // The generic schema error, NOT the label-resolution error.
    expect(result.error).not.toContain('没有叫')
    expect(result.error).not.toContain('已完成')
    expect(createCalls).toHaveLength(0)
  })

  it('labelAdd trigger with a MISSING labelId → not resolved; the contract verdict applies', async () => {
    const result = await facadeFor('trigger-user').create({
      projectId: 'proj-a',
      input: { name: '周报', kind: 'triggered', trigger: { event: 'labelAdd' }, instruction: '做周报' },
    })
    expect(result.ok).toBe(false)
    expect(result.error).not.toContain('没有叫')
    expect(result.error).not.toContain('已完成')
    expect(createCalls).toHaveLength(0)
  })

  it('labelAdd trigger with a BLANK labelId → not resolved; the contract verdict applies', async () => {
    const result = await facadeFor('trigger-user').create({
      projectId: 'proj-a',
      input: { name: '周报', kind: 'triggered', trigger: { event: 'labelAdd', labelId: '   ' }, instruction: '做周报' },
    })
    expect(result.ok).toBe(false)
    expect(result.error).not.toContain('没有叫')
    expect(result.error).not.toContain('已完成')
    expect(createCalls).toHaveLength(0)
  })

  it('update trigger by NAME → the server receives the resolved label ID, every other field untouched', async () => {
    const input = { trigger: { event: 'labelAdd', labelId: ' 已完成 ' }, name: '日报', enabled: true }
    const result = await facadeFor('trigger-user').update({
      projectId: 'proj-a',
      automationId: 'auto-1',
      input,
    })
    expect(result.ok).toBe(true)
    expect(updateCalls).toHaveLength(1)
    // Full-field equality: ONLY trigger.labelId differs from what was sent.
    expect(updateCalls[0]).toEqual({
      trigger: { event: 'labelAdd', labelId: configuredId },
      name: '日报',
      enabled: true,
    })
  })

  it('update with trigger NULL passes through VERBATIM (deep-equal input to the server)', async () => {
    const input = { trigger: null, name: '改成定时' }
    const result = await facadeFor('trigger-user').update({
      projectId: 'proj-a',
      automationId: 'auto-1',
      input,
    })
    expect(result.ok).toBe(true)
    expect(updateCalls).toHaveLength(1)
    expect(updateCalls[0]).toEqual(input)
  })

  it('update with an unknown name fails LOCALLY — server never called; non-trigger updates unaffected', async () => {
    const failed = await facadeFor('trigger-user').update({
      projectId: 'proj-a',
      automationId: 'auto-1',
      input: { trigger: { event: 'labelAdd', labelId: '没有的标签' } },
    })
    expect(failed.ok).toBe(false)
    expect(failed.error).toContain('已完成')
    expect(updateCalls).toHaveLength(0)

    // A plain field update (no trigger) rides the original path untouched.
    const renamed = await facadeFor('trigger-user').update({
      projectId: 'proj-a',
      automationId: 'auto-1',
      input: { name: '日报' },
    })
    expect(renamed.ok).toBe(true)
    expect((updateCalls[0] as { name: string }).name).toBe('日报')
  })
})
