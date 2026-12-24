import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  createManagedSession,
  SessionManager,
  setFirstRunWaitMsForTests,
} from './SessionManager.ts'
import type { ProjectAutomationRunOutcome } from '../project-automations/scheduler'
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

/**
 * POO-503 review M2/M3/M5: the automations facade's `create` first-run
 * mapping. The scheduler is an in-memory stub — this file pins what the
 * facade hands back to the delegating conversation for the FIVE outcomes:
 * - ok        → `result` carries the FULL final text (finalText, not the
 *               ≤120-char bell preview);
 * - failed    → `reason` (an honest 没做成, including a pre-run failure —
 *               never a bogus 「第一次已经在跑」);
 * - skipped   → 没做成 too (user stopped the first run);
 * - timeout   → the ONLY `pending: true` path (10-minute wait cap);
 * - rejected  → started: false with the scheduler's reason.
 */

const accountA = 'account-a'
const enterpriseSpaceId = 'space-ent'
const workspaceId = 'ws_facade'

type ManagedRecord = ReturnType<typeof createManagedSession>

interface Settlement {
  runId: string
  outcome: ProjectAutomationRunOutcome
}

/** The stubbed scheduler: runNow behavior per test, isRunPending/onRunSettled
 * bookkeeping for the settlement paths, upsertDefinition/refreshDefinitions
 * counters (A4: the facade must UPSERT from the response, not refresh). */
function makeStubScheduler(options: {
  runNow?: (automationId: string) => Promise<{
    accepted: boolean
    sessionId?: string
    reason?: string
    settled?: Promise<ProjectAutomationRunOutcome>
  }>
} = {}): {
  scheduler: Record<string, unknown>
  refreshes: number[]
  upserts: unknown[]
  settlements: Settlement[]
  pending: Set<string>
} {
  const refreshes: number[] = []
  const upserts: unknown[] = []
  const settlements: Settlement[] = []
  const pending = new Set<string>()
  const scheduler: Record<string, unknown> = {
    refreshDefinitions: async () => {
      refreshes.push(1)
    },
    upsertDefinition: (automation: unknown) => {
      upserts.push(automation)
    },
    isRunPending: (runId: string) => pending.has(runId),
    onRunSettled: async (runId: string, outcome: ProjectAutomationRunOutcome) => {
      pending.delete(runId)
      settlements.push({ runId, outcome })
    },
    runNow: options.runNow ?? (async () => ({ accepted: false, reason: 'stub: no runNow configured' })),
  }
  return { scheduler, refreshes, upserts, settlements, pending }
}

describe('PA facade create: the five first-run outcomes (POO-503 审查 M2/M3/M5)', () => {
  let tmpRoot: string
  let sm: SessionManager
  let workspace: { id: string; name: string; rootPath: string; createdAt: number }

  function seedProjectSession(id: string): ManagedRecord {
    const managed = createManagedSession({
      id,
      workspaceRootPath: tmpRoot,
      name: id,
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
    ;(sm as unknown as { sessions: Map<string, ManagedRecord> }).sessions.set(id, managed)
    return managed
  }

  function facadeFor(id: string): {
    create(args: { projectId: string; input: unknown }): Promise<{ ok: boolean; error?: string; automation?: { id: string }; firstRun?: Record<string, unknown> }>
  } {
    const callbacks = (sm as unknown as {
      buildManagedSessionToolCallbacks(m: ManagedRecord): Record<string, (...args: unknown[]) => unknown>
    }).buildManagedSessionToolCallbacks(
      (sm as unknown as { sessions: Map<string, ManagedRecord> }).sessions.get(id)!,
    )
    return callbacks.getProjectAutomationsFn() as never
  }

  const createInput = { name: '周报', kind: 'scheduled', schedule: { freq: 'weekly', time: '09:00', weekdays: [1] }, instruction: '做周报' }

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-pa-facade-'))
    resetProductSpaceExecutionRegistryForTests()
    setTrustedProductSpaceAccountProvider(async () => accountA)
    setSyncTrustedProductSpaceAccountId(accountA)
    setRuntimeActiveProductSpace(enterpriseSpaceId, 'enterprise')
    setRuntimeActiveProductSpaceAccount(accountA)
    workspace = { id: workspaceId, name: 'Facade Workspace', rootPath: tmpRoot, createdAt: Date.now() }
    sm = new SessionManager({ workspace: workspace as never })
    ;(sm as unknown as { initGate: { markReady(): void } }).initGate.markReady()
    seedProjectSession('facade-user')
    setProjectAutomationsAdminForTests({
      createProjectAutomation: async () => ({
        contractVersion: 1,
        automation: {
          id: 'auto-1',
          projectId: 'proj-a',
          name: '周报',
          kind: 'scheduled',
          schedule: { freq: 'weekly', time: '09:00', weekdays: [1] },
          trigger: null,
          instruction: '做周报',
          enabled: true,
          pausedReason: null,
          consecutiveFailures: 0,
          createdByAccountId: accountA,
          createdAt: '2026-12-24T00:00:00.000Z',
          updatedAt: '2026-12-24T00:00:00.000Z',
          recentRecords: [],
        },
      }),
    } as unknown as ProjectAutomationsAdmin)
  })

  afterEach(() => {
    setFirstRunWaitMsForTests(null)
    resetProjectAutomationsAdminForTests()
    rmSync(tmpRoot, { recursive: true, force: true })
    resetProductSpaceExecutionRegistryForTests()
    setRuntimeActiveProductSpace(null)
    setSyncTrustedProductSpaceAccountId(null)
  })

  it('ok → result is the FULL final text (finalText), not the 120-char preview (审查 M2)', async () => {
    const fullFinal = '本周完成了三件事：1) 发布了 2.3 版本，灰度 20%；2) 修复了 12 个缺陷；3) 与采购对齐了下季度的预算，明确了三个候选供应商与谈判底线。'.repeat(3)
    const preview = fullFinal.slice(0, 30)
    const { scheduler, upserts, refreshes } = makeStubScheduler({
      runNow: async () => {
        const settled = Promise.resolve<ProjectAutomationRunOutcome>({
          status: 'ok',
          summary: preview,
          finalText: fullFinal,
          sessionId: 'sess-run',
        })
        return { accepted: true, sessionId: 'sess-run', settled }
      },
    })
    ;(sm as unknown as { projectAutomationScheduler: unknown }).projectAutomationScheduler = scheduler

    const result = await facadeFor('facade-user').create({ projectId: 'proj-a', input: createInput })
    expect(result.ok).toBe(true)
    expect(result.firstRun).toBeDefined()
    expect(result.firstRun!.started).toBe(true)
    expect(result.firstRun!.result).toBe(fullFinal)
    expect(result.firstRun!.pending).toBeUndefined()
    // 审查 A4: the written definition joins the cache from the RESPONSE
    // (upsert, zero network) — the reply never waits on a refresh fan-out.
    expect(upserts).toHaveLength(1)
    expect(refreshes).toHaveLength(0)
    ;(sm as unknown as { projectAutomationScheduler: unknown }).projectAutomationScheduler = null
  })

  it('ok with an EMPTY text result → no empty result string rides back (审查 A7/N4)', async () => {
    const { scheduler } = makeStubScheduler({
      runNow: async () => {
        const settled = Promise.resolve<ProjectAutomationRunOutcome>({
          status: 'ok',
          summary: '',
          finalText: '',
          sessionId: 'sess-run',
        })
        return { accepted: true, sessionId: 'sess-run', settled }
      },
    })
    ;(sm as unknown as { projectAutomationScheduler: unknown }).projectAutomationScheduler = scheduler

    const result = await facadeFor('facade-user').create({ projectId: 'proj-a', input: createInput })
    expect(result.ok).toBe(true)
    expect(result.firstRun).toMatchObject({ started: true, sessionId: 'sess-run' })
    // '' normalized away — the tool handler's neutral result sentence takes
    // over instead of an empty line.
    expect(result.firstRun!.result).toBeUndefined()
    ;(sm as unknown as { projectAutomationScheduler: unknown }).projectAutomationScheduler = null
  })

  it('failed (including a PRE-RUN failure) → NOT started + honest reason, never pending (审查 M3 + A7/N3)', async () => {
    const { scheduler, upserts } = makeStubScheduler({
      runNow: async () => {
        // The scheduler's pre-run failure path: settled resolving failed
        // WITHOUT a session (thinking-policy rejection / no workspace /
        // createSession throw) — accepted:false since A7/N3.
        const settled = Promise.resolve<ProjectAutomationRunOutcome>({
          status: 'failed',
          reason: '没有可用的工作区，任务无法运行',
        })
        return { accepted: false, reason: '没有可用的工作区，任务无法运行', settled }
      },
    })
    ;(sm as unknown as { projectAutomationScheduler: unknown }).projectAutomationScheduler = scheduler

    const result = await facadeFor('facade-user').create({ projectId: 'proj-a', input: createInput })
    expect(result.ok).toBe(true)
    expect(result.firstRun).toMatchObject({
      started: false,
      reason: '没有可用的工作区，任务无法运行',
    })
    expect(result.firstRun!.pending).toBeUndefined()
    // The upsert happened even though the first run failed to start.
    expect(upserts).toHaveLength(1)
    ;(sm as unknown as { projectAutomationScheduler: unknown }).projectAutomationScheduler = null
  })

  it('a settled non-ok WITHOUT a session maps to started:false (审查 A7/N3)', async () => {
    const { scheduler } = makeStubScheduler({
      runNow: async () => {
        // e.g. the queued run's claim was later rejected — accepted:true at
        // enqueue time, settled failed without a session.
        const settled = Promise.resolve<ProjectAutomationRunOutcome>({
          status: 'failed',
          reason: '任务正在另一台设备运行，或该次已有记录',
        })
        return { accepted: true, settled }
      },
    })
    ;(sm as unknown as { projectAutomationScheduler: unknown }).projectAutomationScheduler = scheduler

    const result = await facadeFor('facade-user').create({ projectId: 'proj-a', input: createInput })
    expect(result.ok).toBe(true)
    expect(result.firstRun).toMatchObject({
      started: false,
      reason: '任务正在另一台设备运行，或该次已有记录',
    })
    ;(sm as unknown as { projectAutomationScheduler: unknown }).projectAutomationScheduler = null
  })

  it('skipped (user manually stopped the first run) → 没做成 with the stop reason (审查 M5)', async () => {
    const { scheduler } = makeStubScheduler({
      runNow: async () => {
        const settled = Promise.resolve<ProjectAutomationRunOutcome>({
          status: 'skipped',
          reason: '这次运行被手动停止',
          sessionId: 'sess-run',
        })
        return { accepted: true, sessionId: 'sess-run', settled }
      },
    })
    ;(sm as unknown as { projectAutomationScheduler: unknown }).projectAutomationScheduler = scheduler

    const result = await facadeFor('facade-user').create({ projectId: 'proj-a', input: createInput })
    expect(result.ok).toBe(true)
    expect(result.firstRun).toMatchObject({
      started: true,
      sessionId: 'sess-run',
      reason: '这次运行被手动停止',
    })
    ;(sm as unknown as { projectAutomationScheduler: unknown }).projectAutomationScheduler = null
  })

  it('the wait cap is the ONLY pending: true path (审查 M3: settled always exists now)', async () => {
    setFirstRunWaitMsForTests(20)
    const { scheduler } = makeStubScheduler({
      runNow: async () => {
        const settled = new Promise<ProjectAutomationRunOutcome>(() => {})
        return { accepted: true, sessionId: 'sess-run', settled }
      },
    })
    ;(sm as unknown as { projectAutomationScheduler: unknown }).projectAutomationScheduler = scheduler

    const result = await facadeFor('facade-user').create({ projectId: 'proj-a', input: createInput })
    expect(result.ok).toBe(true)
    expect(result.firstRun).toMatchObject({ started: true, pending: true })
    ;(sm as unknown as { projectAutomationScheduler: unknown }).projectAutomationScheduler = null
  })

  it('a rejected runNow → started: false with the scheduler reason (unchanged face)', async () => {
    const { scheduler } = makeStubScheduler({
      runNow: async () => ({ accepted: false, reason: '任务正在另一台设备运行，或该次已有记录' }),
    })
    ;(sm as unknown as { projectAutomationScheduler: unknown }).projectAutomationScheduler = scheduler

    const result = await facadeFor('facade-user').create({ projectId: 'proj-a', input: createInput })
    expect(result.ok).toBe(true)
    expect(result.firstRun).toMatchObject({
      started: false,
      reason: '任务正在另一台设备运行，或该次已有记录',
    })
    ;(sm as unknown as { projectAutomationScheduler: unknown }).projectAutomationScheduler = null
  })

  it('a queued (parked) first run still reports the outcome once it eventually runs', async () => {
    // 审查 V1 downstream: with every slot taken runNow returns NO sessionId —
    // the sessionId surfaces from `settled` when the run finally starts.
    const { scheduler } = makeStubScheduler({
      runNow: async () => {
        const settled = Promise.resolve<ProjectAutomationRunOutcome>({
          status: 'ok',
          summary: 'preview',
          finalText: '排队之后也做完了',
          sessionId: 'sess-queued',
        })
        return { accepted: true, settled }
      },
    })
    ;(sm as unknown as { projectAutomationScheduler: unknown }).projectAutomationScheduler = scheduler

    const result = await facadeFor('facade-user').create({ projectId: 'proj-a', input: createInput })
    expect(result.firstRun).toMatchObject({
      started: true,
      sessionId: 'sess-queued',
      result: '排队之后也做完了',
    })
    ;(sm as unknown as { projectAutomationScheduler: unknown }).projectAutomationScheduler = null
  })
})

describe('POO-503 M2: buildRunFinalText (the run outcome full-text builder)', () => {
  let tmpRoot: string
  let sm: SessionManager
  let workspace: { id: string; name: string; rootPath: string; createdAt: number }

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-pa-finaltext-'))
    setRuntimeActiveProductSpace(enterpriseSpaceId, 'enterprise')
    setRuntimeActiveProductSpaceAccount(accountA)
    workspace = { id: workspaceId, name: 'FinalText Workspace', rootPath: tmpRoot, createdAt: Date.now() }
    sm = new SessionManager({ workspace: workspace as never })
    ;(sm as unknown as { initGate: { markReady(): void } }).initGate.markReady()
  })

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true })
    setRuntimeActiveProductSpace(null)
  })

  function managedWithMessages(messages: Array<{ role: string; content: unknown; isIntermediate?: boolean }>): ManagedRecord {
    const managed = createManagedSession({
      id: 'finaltext-1',
      workspaceRootPath: tmpRoot,
      name: 'finaltext-1',
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      productSpaceId: enterpriseSpaceId,
      accountId: accountA,
      messages: [] as never,
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0 },
    } as never, workspace as never, {
      messagesLoaded: true,
      messages: messages.map((m, i) => ({ id: `m-${i}`, timestamp: Date.now(), ...m })) as never,
    })
    return managed
  }

  const buildFinalText = (managed: ManagedRecord): string | undefined =>
    (sm as unknown as {
      buildRunFinalText(m: ManagedRecord): string | undefined
    }).buildRunFinalText(managed)

  it('returns the last non-intermediate assistant text VERBATIM (same source as the bell summary)', async () => {
    const full = '第一段结果\n\n第二段结果  带着换行和缩进。'
    const managed = managedWithMessages([
      { role: 'assistant', content: '中间过程', isIntermediate: true },
      { role: 'assistant', content: full },
    ])
    expect(buildFinalText(managed)).toBe(full)
  })

  it('truncates past 8000 code points with the honest pointer sentence', async () => {
    const longText = '周'.repeat(9000)
    const managed = managedWithMessages([{ role: 'assistant', content: longText }])
    const text = buildFinalText(managed)!
    expect(Array.from(text).length).toBe(8000 + '…（内容较长，完整结果在这次运行的对话里）'.length)
    expect(text.endsWith('…（内容较长，完整结果在这次运行的对话里）')).toBe(true)
  })

  it('no final assistant message → undefined (the facade falls back to the preview)', async () => {
    const managed = managedWithMessages([
      { role: 'assistant', content: '只有中间过程', isIntermediate: true },
      { role: 'user', content: 'hello' },
    ])
    expect(buildFinalText(managed)).toBeUndefined()
  })
})
