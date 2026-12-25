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
import { saveStatusConfig } from '@polo-ai/shared/statuses/storage'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'

/**
 * POO-525: the automations facade resolves a spoken status NAME (or the
 * localized display name the user sees, e.g. 「完成」 on a Chinese UI) in
 * `trigger.status` against the workspace statuses BEFORE contract parsing —
 * the server must receive the resolved status ID, and an unknown name must
 * fail locally with the available-status list (the server is never called).
 * Mirrors pa-facade-trigger-label.test.ts's stubbing pattern.
 */

const accountA = 'account-a'
const enterpriseSpaceId = 'space-ent'
const workspaceId = 'ws_trigger_status'

type ManagedRecord = ReturnType<typeof createManagedSession>

describe('PA facade create/update: trigger status by NAME (POO-525)', () => {
  let tmpRoot: string
  let sm: SessionManager
  let workspace: { id: string; name: string; rootPath: string; createdAt: number }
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
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-pa-trigger-status-'))
    // Same trusted-scope setup as pa-facade-trigger-label.test.ts.
    resetProductSpaceExecutionRegistryForTests()
    setTrustedProductSpaceAccountProvider(async () => accountA)
    setSyncTrustedProductSpaceAccountId(accountA)
    setRuntimeActiveProductSpace(enterpriseSpaceId, 'enterprise')
    setRuntimeActiveProductSpaceAccount(accountA)
    // The facade resolves display names through setupI18n().t — the main
    // process shares the UI language, so a Chinese UI sees 「完成」 for done.
    setupI18n()
    void i18n.changeLanguage('zh-Hans')
    // Seed the workspace statuses: the unrenamed system defaults (Todo/Done
    // keep their English labels) plus one real Chinese-named custom status.
    saveStatusConfig(tmpRoot, {
      version: 1,
      statuses: [
        { id: 'todo', label: 'Todo', category: 'open', isFixed: true, isDefault: false, order: 0 },
        { id: 'st-shipped', label: '已交付', category: 'closed', isFixed: false, isDefault: false, order: 1 },
        { id: 'done', label: 'Done', category: 'closed', isFixed: true, isDefault: false, order: 2 },
        { id: 'cancelled', label: 'Cancelled', category: 'closed', isFixed: true, isDefault: false, order: 3 },
      ],
      defaultStatusId: 'todo',
    })

    createCalls = []
    updateCalls = []
    const triggeredAutomation = {
      id: 'auto-1',
      projectId: 'proj-a',
      name: '周报',
      kind: 'triggered',
      schedule: null,
      trigger: { event: 'sessionStatus', status: 'done' },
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

    workspace = { id: workspaceId, name: 'Trigger Status Workspace', rootPath: tmpRoot, createdAt: Date.now() }
    sm = new SessionManager({ workspace: workspace as never })
    ;(sm as unknown as { initGate: { markReady(): void } }).initGate.markReady()
    const managed = createManagedSession({
      id: 'trigger-status-user',
      workspaceRootPath: tmpRoot,
      name: 'trigger-status-user',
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
    ;(sm as unknown as { sessions: Map<string, ManagedRecord> }).sessions.set('trigger-status-user', managed)
  })

  afterEach(async () => {
    resetProjectAutomationsAdminForTests()
    rmSync(tmpRoot, { recursive: true, force: true })
    resetProductSpaceExecutionRegistryForTests()
    setRuntimeActiveProductSpace(null)
    setSyncTrustedProductSpaceAccountId(null)
    await i18n.changeLanguage('en')
  })

  it('create with the Chinese DISPLAY name 完成 → the server receives status "done", every other field untouched', async () => {
    const input = { name: '周报', kind: 'triggered', trigger: { event: 'sessionStatus', status: '完成' }, instruction: '做周报', enabled: false }
    const result = await facadeFor('trigger-status-user').create({ projectId: 'proj-a', input })
    expect(result.ok).toBe(true)
    expect(createCalls).toHaveLength(1)
    // Full-field equality: ONLY trigger.status differs from what was sent.
    expect(createCalls[0]).toEqual({
      name: '周报',
      kind: 'triggered',
      trigger: { event: 'sessionStatus', status: 'done' },
      instruction: '做周报',
      enabled: false,
    })
  })

  it('create with a custom status LABEL 已交付 → the server receives the resolved status id', async () => {
    const input = { name: '周报', kind: 'triggered', trigger: { event: 'sessionStatus', status: '已交付' }, instruction: '做周报', enabled: false }
    const result = await facadeFor('trigger-status-user').create({ projectId: 'proj-a', input })
    expect(result.ok).toBe(true)
    expect(createCalls).toHaveLength(1)
    expect(createCalls[0]).toEqual({
      name: '周报',
      kind: 'triggered',
      trigger: { event: 'sessionStatus', status: 'st-shipped' },
      instruction: '做周报',
      enabled: false,
    })
  })

  it('create with an exact status ID passes through unchanged (full-field equality)', async () => {
    const input = { name: '周报', kind: 'triggered', trigger: { event: 'sessionStatus', status: 'done' }, instruction: '做周报', enabled: false }
    const result = await facadeFor('trigger-status-user').create({ projectId: 'proj-a', input })
    expect(result.ok).toBe(true)
    expect(createCalls[0]).toEqual(input)
  })

  it('create with an unknown status name fails LOCALLY with the available-status list — server never called', async () => {
    const result = await facadeFor('trigger-status-user').create({
      projectId: 'proj-a',
      input: { name: '周报', kind: 'triggered', trigger: { event: 'sessionStatus', status: '没有的状态' }, instruction: '做周报' },
    })
    expect(result.ok).toBe(false)
    expect(result.error).toContain('没有叫「没有的状态」的状态')
    expect(result.error).toContain('done（完成）')
    expect(result.error).toContain('st-shipped（已交付）')
    expect(createCalls).toHaveLength(0)
  })

  it('a labelAdd trigger is NOT touched by the status resolution (label path unchanged)', async () => {
    const input = { name: '周报', kind: 'triggered', trigger: { event: 'labelAdd', labelId: '没有的标签' }, instruction: '做周报' }
    const result = await facadeFor('trigger-status-user').create({ projectId: 'proj-a', input })
    expect(result.ok).toBe(false)
    // The LABEL resolution error, not the status list.
    expect(result.error).toContain('没有叫「没有的标签」的标签')
    expect(result.error).not.toContain('没有叫「没有的标签」的状态')
    expect(createCalls).toHaveLength(0)
  })

  it('update with the display name (surrounding whitespace) → the server receives "done", every other field untouched', async () => {
    const input = { trigger: { event: 'sessionStatus', status: ' 完成 ' }, name: '日报', enabled: true }
    const result = await facadeFor('trigger-status-user').update({
      projectId: 'proj-a',
      automationId: 'auto-1',
      input,
    })
    expect(result.ok).toBe(true)
    expect(updateCalls).toHaveLength(1)
    // Full-field equality: ONLY trigger.status differs from what was sent.
    expect(updateCalls[0]).toEqual({
      trigger: { event: 'sessionStatus', status: 'done' },
      name: '日报',
      enabled: true,
    })
  })

  it('update with trigger NULL passes through VERBATIM (deep-equal input to the server)', async () => {
    const input = { trigger: null, name: '改成定时' }
    const result = await facadeFor('trigger-status-user').update({
      projectId: 'proj-a',
      automationId: 'auto-1',
      input,
    })
    expect(result.ok).toBe(true)
    expect(updateCalls).toHaveLength(1)
    expect(updateCalls[0]).toEqual(input)
  })

  it('update with an unknown status name fails LOCALLY — server never called; non-trigger updates unaffected', async () => {
    const failed = await facadeFor('trigger-status-user').update({
      projectId: 'proj-a',
      automationId: 'auto-1',
      input: { trigger: { event: 'sessionStatus', status: '没有的状态' } },
    })
    expect(failed.ok).toBe(false)
    expect(failed.error).toContain('没有叫「没有的状态」的状态')
    expect(updateCalls).toHaveLength(0)

    // A plain field update (no trigger) rides the original path untouched.
    const renamed = await facadeFor('trigger-status-user').update({
      projectId: 'proj-a',
      automationId: 'auto-1',
      input: { name: '日报' },
    })
    expect(renamed.ok).toBe(true)
    expect((updateCalls[0] as { name: string }).name).toBe('日报')
  })

  it('a BLANK status is not resolved — the contract verdict applies (server untouched)', async () => {
    const result = await facadeFor('trigger-status-user').create({
      projectId: 'proj-a',
      input: { name: '周报', kind: 'triggered', trigger: { event: 'sessionStatus', status: '   ' }, instruction: '做周报' },
    })
    expect(result.ok).toBe(false)
    // The generic non-blank schema error, NOT the status-resolution error.
    expect(result.error).not.toContain('没有叫')
    expect(result.error).not.toContain('（还没有状态）')
    expect(createCalls).toHaveLength(0)
  })

  it('the ONLY status matching the spoken name has an EMPTY id → local no-usable-id error, server never called', async () => {
    // The zh display name 「完成」 maps ONLY to an empty-id status here (the
    // system done is renamed so it displays 「已完结」, not 「完成」).
    saveStatusConfig(tmpRoot, {
      version: 1,
      statuses: [
        { id: '', label: '完成', category: 'closed', isFixed: false, isDefault: false, order: 0 },
        { id: 'todo', label: 'Todo', category: 'open', isFixed: true, isDefault: false, order: 1 },
        { id: 'done', label: '已完结', category: 'closed', isFixed: true, isDefault: false, order: 2 },
        { id: 'cancelled', label: 'Cancelled', category: 'closed', isFixed: true, isDefault: false, order: 3 },
      ],
      defaultStatusId: 'todo',
    })
    const result = await facadeFor('trigger-status-user').create({
      projectId: 'proj-a',
      input: { name: '周报', kind: 'triggered', trigger: { event: 'sessionStatus', status: '完成' }, instruction: '做周报' },
    })
    expect(result.ok).toBe(false)
    // The dedicated no-usable-id error, NOT the generic unknown-name list.
    expect(result.error).toBe('状态「完成」还没有可用的编号，暂时不能用来设置触发任务')
    expect(createCalls).toHaveLength(0)
  })

  it('a status with a MISSING label neither throws nor breaks matching and listing', async () => {
    // label omitted → undefined after the JSON round-trip (the old
    // `s.label.trim()` shape would throw here).
    saveStatusConfig(tmpRoot, {
      version: 1,
      statuses: [
        { id: 'todo', label: 'Todo', category: 'open', isFixed: true, isDefault: false, order: 0 },
        { id: 'st-nolabel', category: 'closed', isFixed: false, isDefault: false, order: 1 },
        { id: 'done', label: 'Done', category: 'closed', isFixed: true, isDefault: false, order: 2 },
        { id: 'cancelled', label: 'Cancelled', category: 'closed', isFixed: true, isDefault: false, order: 3 },
      ],
      defaultStatusId: 'todo',
    } as never)
    //交办 by the status's display name (which IS its id) — resolved, no throw.
    const okResult = await facadeFor('trigger-status-user').create({
      projectId: 'proj-a',
      input: { name: '周报', kind: 'triggered', trigger: { event: 'sessionStatus', status: 'st-nolabel' }, instruction: '做周报', enabled: false },
    })
    expect(okResult.ok).toBe(true)
    expect(createCalls).toHaveLength(1)
    expect(createCalls[0]).toEqual({
      name: '周报',
      kind: 'triggered',
      trigger: { event: 'sessionStatus', status: 'st-nolabel' },
      instruction: '做周报',
      enabled: false,
    })
    // An unknown name still lists the missing-label status bare by id.
    const miss = await facadeFor('trigger-status-user').create({
      projectId: 'proj-a',
      input: { name: '周报', kind: 'triggered', trigger: { event: 'sessionStatus', status: '没有的状态' }, instruction: '做周报' },
    })
    expect(miss.ok).toBe(false)
    expect(miss.error).toContain('st-nolabel、done（完成）')
    expect(miss.error).not.toContain('undefined')
    expect(createCalls).toHaveLength(1)
  })
})
