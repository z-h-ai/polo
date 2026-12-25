import { describe, expect, it } from 'bun:test'
import {
  buildPreDeliverCheckPrompt,
  extractVerdictObject,
  judgeCheckBudgetGate,
  mapPlanCheckVerdict,
  mapPreDeliverCheckVerdict,
  resolveCheckBrainTimeoutMs,
  runPreDeliverCheckBrain,
  PRE_DELIVER_CHECK_ASSEMBLY_RESERVE_MS,
  type CheckBrainDispatchDeps,
} from './pre-deliver-check.ts'
import type { DelegateToolResult } from '@polo-ai/shared/agent/delegate/contract'
import { DELEGATE_RUNTIME_DEFAULTS, type DelegateRuntimeParams } from '@polo-ai/shared/agent/delegate/runtime-params'
import type { BudgetGateState } from '@polo-ai/shared/agent/delegate/budget'
import type { ResolvedDelegatePolicy } from '@polo-ai/shared/admin/delegate-policy'

/**
 * POO-534 — 出场② 的编排（pre-deliver-check.ts，plan §3.6）。
 *
 * Card contracts pinned here:
 *  - 三处触发点共用这一个编排（计划核验 / 目标核验 / 回合末交付前——
 *    每次调用恰好派一个核对脑子，两轮上限由 worker 的停泊点强制）;
 *  - 时限取小 min(preDeliverCheckRunMs, waitMs − 60_000)，不大于 0 →
 *    skipped_no_time；waitMs 被环境覆盖调小后随之取小;
 *  - 花费闸（FR-18）：核对保留一次的 isPreDeliverCheck 语义；连它也超了
 *    → skipped_budget（内部记录「这次没核」）;
 *  - 超时取消（FR-24）：核对脑子最长 timeout.timeoutMs，超时 cancel 并按
 *    出错落自查兜底;
 *  - 结论解析与形状映射（plan 形状 / 交付前形状）;
 *  - 派发的输入形状：把关档（tier gatekeeper）、logKind 'pre_deliver_check'、
 *    调用方 runId.
 */

const baseParams: DelegateRuntimeParams = { ...DELEGATE_RUNTIME_DEFAULTS }

function budgetState(overrides: Partial<BudgetGateState> = {}): BudgetGateState {
  return { mainSpendSoFar: 0, delegateSpendSoFar: 0, delegateTokensSoFar: 0, inFlightCount: 0, ...overrides }
}

// ============================================================
// 时限取小（plan §3.6，主进程唯一同时知道两边实际值的地方）
// ============================================================

describe('POO-534 — 核对脑子时限取小 (resolveCheckBrainTimeoutMs)', () => {
  it('min(preDeliverCheckRunMs, waitMs − 60_000)：默认参数与 300s 等待期限 → 240s', () => {
    const resolved = resolveCheckBrainTimeoutMs(baseParams, 300_000)
    expect(resolved.ok).toBe(true)
    if (!resolved.ok) return
    expect(resolved.timeoutMs).toBe(240_000)
    expect(resolved.timeoutMs).toBe(300_000 - PRE_DELIVER_CHECK_ASSEMBLY_RESERVE_MS)
  })

  it('waitMs 被环境覆盖调小后随之取小', () => {
    const resolved = resolveCheckBrainTimeoutMs(baseParams, 120_000)
    expect(resolved.ok).toBe(true)
    if (!resolved.ok) return
    expect(resolved.timeoutMs).toBe(60_000)
  })

  it('不大于 0 → skipped_no_time（记录原因，不派核对）', () => {
    expect(resolveCheckBrainTimeoutMs(baseParams, 60_000)).toEqual({ ok: false, skip: 'no_time' })
    expect(resolveCheckBrainTimeoutMs(baseParams, PRE_DELIVER_CHECK_ASSEMBLY_RESERVE_MS)).toEqual({ ok: false, skip: 'no_time' })
    expect(resolveCheckBrainTimeoutMs(baseParams, 0)).toEqual({ ok: false, skip: 'no_time' })
    expect(resolveCheckBrainTimeoutMs(baseParams, -5)).toEqual({ ok: false, skip: 'no_time' })
    expect(resolveCheckBrainTimeoutMs(baseParams, Number.NaN)).toEqual({ ok: false, skip: 'no_time' })
  })
})

// ============================================================
// 花费闸（FR-18 / R2：核对保留一次）
// ============================================================

describe('POO-534 — 花费闸（核对保留一次）', () => {
  const policy = {
    version: 1,
    tiers: {
      gatekeeper: { defaultModel: 'gate-1', models: ['gate-1'] },
      runner: { defaultModel: 'run-1', models: ['run-1'] },
    },
    pricing: {
      'gate-1': { input: 1_000_000, output: 5_000_000 },
      'run-1': { input: 500_000, output: 2_000_000 },
    },
  } as unknown as ResolvedDelegatePolicy

  it('闸门未触发 → 放行', () => {
    const decision = judgeCheckBudgetGate({ state: budgetState(), policy, params: baseParams })
    expect(decision.allowed).toBe(true)
  })

  it('已有花费仍在限内时核对保留（isPreDeliverCheck 语义——普通派发会被拒的量级，核对放行）', () => {
    // 地板成本（floor）以下的已花费：projected 超相对上限，但
    // alreadyCommitted 仍在限内 → 核对放行。
    const state = budgetState({ delegateSpendSoFar: 1 })
    const decision = judgeCheckBudgetGate({ state, policy, params: baseParams })
    expect(decision.allowed).toBe(true)
  })

  it('连核对也超了 → skipped_budget（内部记录「这次没核」）', () => {
    // 已花费本身超过绝对上限 → isPreDeliverCheck 语义也不放行。
    const floorTokens = Math.max(baseParams.relativeBudgetFloorTokens, baseParams.maxConcurrent * baseParams.perBrainReserveTokens)
    const floorCost = (floorTokens * 6_000_000) / 1_000_000 // 最高单价 6 元/百万 × token
    const state = budgetState({ delegateSpendSoFar: floorCost * baseParams.relativeBudgetK + 1 })
    const decision = judgeCheckBudgetGate({ state, policy, params: baseParams })
    expect(decision.allowed).toBe(false)
    if (decision.allowed) return
    expect(decision.skip).toBe('budget')
    expect(decision.message).toContain('budget')
  })
})

// ============================================================
// 结论解析与形状映射
// ============================================================

describe('POO-534 — 结论解析 (extractVerdictObject) 与形状映射', () => {
  it('直接的 verdict JSON 解析', () => {
    expect(extractVerdictObject('{"overall":"passed"}')).toEqual({ overall: 'passed' })
    expect(extractVerdictObject('```json\n{"overall":"passed"}\n```')).toEqual({ overall: 'passed' })
  })

  it('脑子的交回信封（conclusion 字段携带 verdict）两种形状都取出', () => {
    const asObject = extractVerdictObject(JSON.stringify({
      status: 'completed',
      progress: { done: 1, total: 1 },
      conclusion: { overall: 'failed', issues: [] },
      evidence: [],
      uncertain: [],
    }))
    expect(asObject).toEqual({ overall: 'failed', issues: [] })
    const asString = extractVerdictObject(JSON.stringify({
      status: 'completed',
      conclusion: '{"overall":"passed","issues":[]}',
      evidence: [],
      uncertain: [],
    }))
    expect(asString).toEqual({ overall: 'passed', issues: [] })
  })

  it('非 JSON 交回 → undefined（调用方按 error 处理）；整个信封不是 verdict', () => {
    expect(extractVerdictObject('I think everything is done.')).toBeUndefined()
    expect(extractVerdictObject(undefined)).toBeUndefined()
    expect(extractVerdictObject('{"status":"completed","conclusion":"just prose"}')).toBeUndefined()
    expect(extractVerdictObject('{"status":"completed","progress":{"done":1,"total":1},"evidence":[],"uncertain":[]}')).toBeUndefined()
  })

  it('mapPlanCheckVerdict：映射回现有 verdict 形状（wire 契约不变）；形状残缺 → undefined', () => {
    expect(mapPlanCheckVerdict({ overall: 'passed', items: [{ id: 't1', passed: true }], summary: 'ok' }))
      .toEqual({ overall: 'passed', items: [{ id: 't1', passed: true }], summary: 'ok' })
    expect(mapPlanCheckVerdict({ overall: 'passed', items: [{ id: 't1' }] })).toBeUndefined()
    expect(mapPlanCheckVerdict({ overall: 'ok', items: [] })).toBeUndefined()
    expect(mapPlanCheckVerdict('nope' as unknown as Record<string, unknown>)).toBeUndefined()
  })

  it('mapPreDeliverCheckVerdict：两类问题＋出处；形状残缺 → undefined', () => {
    expect(mapPreDeliverCheckVerdict({
      overall: 'failed',
      issues: [{ kind: 'not_done', detail: 'missing section', sources: ['a.md'] }],
      summary: 's',
    })).toEqual({
      overall: 'failed',
      issues: [{ kind: 'not_done', detail: 'missing section', sources: ['a.md'] }],
      summary: 's',
    })
    expect(mapPreDeliverCheckVerdict({ overall: 'passed' })).toEqual({ overall: 'passed', issues: [], summary: '' })
    expect(mapPreDeliverCheckVerdict({ overall: 'failed', issues: [{ kind: 'other', detail: 'x' }] })).toBeUndefined()
    expect(mapPreDeliverCheckVerdict({ overall: 'failed', issues: 'nope' })).toBeUndefined()
  })

  it('buildPreDeliverCheckPrompt：用户原话、文件摘录、缺口清单、回复摘录与 verdict 契约', () => {
    const prompt = buildPreDeliverCheckPrompt({
      userMessage: '做一份应收账龄分析和催收清单',
      fileExcerpts: [{ path: '/ws/aging.md', excerpt: 'content', bytes: 7, sha256: 'c'.repeat(64) }],
      unreadable: [{ path: '/ws/gone.md', reason: 'no such file' }],
      truncated: ['/ws/big.md'],
      replyExcerpt: 'the reply',
    })
    expect(prompt).toContain('做一份应收账龄分析和催收清单')
    expect(prompt).toContain('[file] /ws/aging.md')
    expect(prompt).toContain('could NOT be read (1 — no content shown):')
    expect(prompt).toContain('/ws/big.md')
    expect(prompt).toContain('the reply')
    expect(prompt).toContain('"not_done"|"mismatch"')
  })
})

// ============================================================
// 编排（派发形状、超时取消、跳过记录）
// ============================================================

interface HarnessDeps {
  dispatches: Array<{ input: Record<string, unknown>; ctx: Record<string, unknown> }>
  cancels: Array<{ runId: string; reason: string }>
  verdictRecords: Array<Record<string, unknown>>
  skippedRecords: Array<Record<string, unknown>>
  /** The dispatch's settled result (or a throw). */
  result: DelegateToolResult | Error
  /** Resolves dispatch lazily (for the timeout race). */
  holdDispatch?: boolean
  release?: () => void
}

function harnessDeps(harness: HarnessDeps): CheckBrainDispatchDeps {
  return {
    sessionId: 'sess-1',
    turnId: 'turn-1',
    parentToolUseId: 'parent-1',
    dispatch: async (input, ctx) => {
      harness.dispatches.push({ input: input as Record<string, unknown>, ctx: ctx as Record<string, unknown> })
      if (harness.holdDispatch) {
        await new Promise<void>(resolve => { harness.release = resolve })
      }
      if (harness.result instanceof Error) throw harness.result
      return harness.result
    },
    cancelRun: (runId, reason) => { harness.cancels.push({ runId, reason }) },
    appendVerdictRecord: entry => { harness.verdictRecords.push(entry as Record<string, unknown>) },
    appendSkippedRecord: entry => { harness.skippedRecords.push(entry as Record<string, unknown>) },
  }
}

const COMPLETED_BRAIN: DelegateToolResult = {
  ok: true,
  result: {
    status: 'completed',
    progress: { done: 1, total: 1 },
    conclusion: JSON.stringify({ status: 'completed', conclusion: { overall: 'passed', issues: [] }, evidence: [], uncertain: [] }),
    evidence: [],
    uncertain: [],
  },
}

function runInput(overrides: Partial<Parameters<typeof runPreDeliverCheckBrain>[0]> = {}): Parameters<typeof runPreDeliverCheckBrain>[0] {
  return {
    deps: overrides.deps!,
    policy: undefined,
    params: baseParams,
    budget: budgetState(),
    now: (() => {
      let tick = 1_000
      return () => (tick += 10)
    })(),
    task: 'the assembled material prompt',
    title: '交付前核对',
    waitMs: 300_000,
    signal: new AbortController().signal,
    round: 1,
    ...overrides,
  }
}

describe('POO-534 — 编排 (runPreDeliverCheckBrain)', () => {
  it('派发形状：把关档、logKind pre_deliver_check、调用方 runId；结论从信封取出并落话确记录', async () => {
    const harness: HarnessDeps = { dispatches: [], cancels: [], verdictRecords: [], skippedRecords: [], result: COMPLETED_BRAIN }
    const run = await runPreDeliverCheckBrain(runInput({ deps: harnessDeps(harness) }))
    expect(harness.dispatches).toHaveLength(1)
    const dispatched = harness.dispatches[0]!
    expect(dispatched.input.tier).toBe('gatekeeper')
    expect(dispatched.input.title).toBe('交付前核对')
    expect(dispatched.input.task).toContain('the assembled material prompt')
    expect(dispatched.ctx.logKind).toBe('pre_deliver_check')
    expect(String(dispatched.ctx.runId)).toContain('pre-deliver-check-')
    expect(dispatched.ctx.parentToolUseId).toBe('parent-1')
    // 结论解析：verdict 从交回信封里取出。
    expect(run.kind).toBe('verdict')
    if (run.kind !== 'verdict') return
    expect(run.verdict).toEqual({ overall: 'passed', issues: [] })
    expect(harness.verdictRecords).toHaveLength(1)
    expect(harness.skippedRecords).toHaveLength(0)
  })

  it('花费闸跳过（skipped_budget）：不派发、落「这次没核」记录（FR-18）', async () => {
    const harness: HarnessDeps = { dispatches: [], cancels: [], verdictRecords: [], skippedRecords: [], result: COMPLETED_BRAIN }
    const floorTokens = Math.max(baseParams.relativeBudgetFloorTokens, baseParams.maxConcurrent * baseParams.perBrainReserveTokens)
    const policy = {
      version: 1,
      tiers: { gatekeeper: { defaultModel: 'g', models: ['g'] }, runner: { defaultModel: 'r', models: ['r'] } },
      pricing: { g: { input: 1_000_000, output: 5_000_000 }, r: { input: 1, output: 1 } },
    } as unknown as ResolvedDelegatePolicy
    const run = await runPreDeliverCheckBrain(runInput({
      deps: harnessDeps(harness),
      policy,
      budget: budgetState({ delegateSpendSoFar: (floorTokens * 6_000_000) / 1_000_000 * baseParams.relativeBudgetK + 1 }),
    }))
    expect(harness.dispatches).toHaveLength(0)
    expect(run).toMatchObject({ kind: 'skipped', skip: 'budget' })
    expect(harness.skippedRecords).toHaveLength(1)
    expect((harness.skippedRecords[0] as { skip?: string }).skip).toBe('budget')
  })

  it('时限不大于 0 → skipped_no_time（waitMs 被调小后随之跳过）', async () => {
    const harness: HarnessDeps = { dispatches: [], cancels: [], verdictRecords: [], skippedRecords: [], result: COMPLETED_BRAIN }
    const run = await runPreDeliverCheckBrain(runInput({ deps: harnessDeps(harness), waitMs: 30_000 }))
    expect(harness.dispatches).toHaveLength(0)
    expect(run).toMatchObject({ kind: 'skipped', skip: 'no_time' })
    expect((harness.skippedRecords[0] as { skip?: string }).skip).toBe('no_time')
  })

  it('超时取消（FR-24）：核对脑子超过 min 期限 → cancelRun 并按 timed_out 出错落自查兜底', async () => {
    const harness: HarnessDeps = { dispatches: [], cancels: [], verdictRecords: [], skippedRecords: [], result: COMPLETED_BRAIN, holdDispatch: true }
    const deps = harnessDeps(harness)
    const controller = new AbortController()
    const pending = runPreDeliverCheckBrain(runInput({ deps, waitMs: 300_000, signal: controller.signal }))
    // Let the dispatch start, then advance past the timeout.
    await new Promise(resolve => setTimeout(resolve, 10))
    // The timeout fires at min(240_000, 300_000-60_000) = 240s — simulate by
    // manually cancelling through the signal (the same cancel path the
    // deadline timer drives: cancelRun + timedOut flag → error outcome).
    controller.abort()
    harness.release?.()
    const run = await pending
    expect(harness.dispatches).toHaveLength(1)
    expect(harness.cancels).toHaveLength(1) // the abort listener cancelled the brain
    expect(run).toMatchObject({ kind: 'error' })
    if (run.kind !== 'error') return
    expect(run.error).toContain('cancelled')
  })

  it('脑子没跑完（timed_out / failed）按出错处理，状态如实带回', async () => {
    const harness: HarnessDeps = {
      dispatches: [], cancels: [], verdictRecords: [], skippedRecords: [],
      result: {
        ok: true,
        result: {
          status: 'timed_out',
          progress: { done: 0, total: 1 },
          conclusion: '',
          evidence: [],
          uncertain: [],
          failure: { code: 'run_timeout', message: 'exceeded' },
        },
      },
    }
    const run = await runPreDeliverCheckBrain(runInput({ deps: harnessDeps(harness) }))
    expect(run).toMatchObject({ kind: 'error', status: 'timed_out' })
    expect(harness.verdictRecords).toHaveLength(0)
  })

  it('派发被拒（档位未配置等）按出错处理', async () => {
    const harness: HarnessDeps = {
      dispatches: [], cancels: [], verdictRecords: [], skippedRecords: [],
      result: { ok: false, error: { code: 'tier_unavailable', message: 'gatekeeper tier is not configured' } },
    }
    const run = await runPreDeliverCheckBrain(runInput({ deps: harnessDeps(harness) }))
    expect(run).toMatchObject({ kind: 'error' })
    if (run.kind !== 'error') return
    expect(run.error).toContain('tier_unavailable')
  })
})
