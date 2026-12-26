import { describe, expect, it } from 'bun:test'
import {
  buildPreDeliverCheckPrompt,
  extractVerdictObject,
  mapPlanCheckVerdict,
  mapPreDeliverCheckVerdict,
  resolveCheckBrainTimeoutMs,
  resolvePreDeliverCheckWord,
  runPreDeliverCheckBrain,
  PRE_DELIVER_CHECK_ASSEMBLY_RESERVE_MS,
  type CheckBrainDispatchDeps,
} from './pre-deliver-check.ts'
import type { DelegateToolResult } from '@polo-ai/shared/agent/delegate/contract'
import { DELEGATE_RUNTIME_DEFAULTS, type DelegateRuntimeParams } from '@polo-ai/shared/agent/delegate/runtime-params'

/**
 * POO-534 — 出场② 的编排（pre-deliver-check.ts，plan §3.6；二轮修复后）。
 *
 * Card contracts pinned here:
 *  - 三处触发点共用这一个编排；每次调用恰好派一个核对脑子（两轮上限由
 *    worker 的停泊点强制）;
 *  - 时限取小 min(preDeliverCheckRunMs, waitMs − 60_000)，不大于 0 →
 *    skipped_no_time；waitMs 被覆盖调小后随之取小;
 *  - 花费闸（FR-18 / 建议 9）：走 coordinator.checkBudgetGate() 的**活读**；
 *    派发后被权威闸拒绝（budget_exceeded）→ 记 skipped_budget 而非 error;
 *  - 超时兜底（FR-24 / 建议 14）：**计时器触发**的 timed_out 分支——取消
 *    带 run_timeout code（非 cancelled_by_user）;
 *  - 结论解析（含「只回对象」的裸 verdict 与信封两种形状）与形状映射
 *    （建议 8：宽容——坏 issue 条目跳过；failed 必带 issues）;
 *  - FR-17 词表（resolvePreDeliverCheckWord）：passed→passed；fr17 最后
 *    一轮 failed→failed；其余不过→not_passed（含 goal 的 not_satisfied）;
 *  - 派发的输入形状：把关档、logKind 'pre_deliver_check'、调用方 runId。
 */

const baseParams: DelegateRuntimeParams = { ...DELEGATE_RUNTIME_DEFAULTS }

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
// 结论解析与形状映射（建议 8 的宽容口径）
// ============================================================

describe('POO-534 — 结论解析 (extractVerdictObject) 与形状映射', () => {
  it('直接的 verdict JSON 解析（核对脑子「只回对象」的形状——建议 10）', () => {
    expect(extractVerdictObject('{"overall":"passed"}')).toEqual({ overall: 'passed' })
    expect(extractVerdictObject('```json\n{"overall":"passed"}\n```')).toEqual({ overall: 'passed' })
    expect(extractVerdictObject('{"overall":"failed","issues":[{"kind":"not_done","detail":"x"}],"summary":"s"}')).toEqual({
      overall: 'failed',
      issues: [{ kind: 'not_done', detail: 'x' }],
      summary: 's',
    })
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

  it('mapPreDeliverCheckVerdict（建议 8 宽容口径）：坏 issue 条目跳过、其余保留', () => {
    const mapped = mapPreDeliverCheckVerdict({
      overall: 'failed',
      issues: [
        { kind: 'not_done', detail: 'missing section', sources: ['a.md'] },
        { kind: 'bogus', detail: 'junk' },
        'garbage',
        { kind: 'mismatch', detail: 'total contradicts the spreadsheet' },
      ],
      summary: 's',
    })
    expect(mapped).toEqual({
      overall: 'failed',
      issues: [
        { kind: 'not_done', detail: 'missing section', sources: ['a.md'] },
        { kind: 'mismatch', detail: 'total contradicts the spreadsheet' },
      ],
      summary: 's',
    })
  })

  it('failed 必带 issues（建议 8 不变式）：零条有效问题 → undefined（答 ok:false，不落话确记录）', () => {
    expect(mapPreDeliverCheckVerdict({ overall: 'failed', issues: [], summary: 'empty' })).toBeUndefined()
    expect(mapPreDeliverCheckVerdict({ overall: 'failed', issues: [{ kind: 'bogus', detail: 'x' }] })).toBeUndefined()
    expect(mapPreDeliverCheckVerdict({ overall: 'failed', issues: 'nope' })).toBeUndefined()
    expect(mapPreDeliverCheckVerdict({ overall: 'passed' })).toEqual({ overall: 'passed', issues: [], summary: '' })
  })

  it('buildPreDeliverCheckPrompt：用户原话、文件摘录、缺口清单、回复摘录与 verdict 契约（唯一一层格式说明）', () => {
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
    // 建议 10：格式契约只在任务提示这一层（编排不再重复第二种说法）。
    expect(prompt).toContain('Answer with ONLY a JSON object')
  })
})

// ============================================================
// FR-17 词表
// ============================================================

describe('POO-534 — 话确词表 (resolvePreDeliverCheckWord)', () => {
  it('passed → passed', () => {
    expect(resolvePreDeliverCheckWord('passed', false)).toBe('passed')
    expect(resolvePreDeliverCheckWord('passed', true)).toBe('passed')
  })

  it('failed：FR-17 最后一轮 → failed；其余 → not_passed', () => {
    expect(resolvePreDeliverCheckWord('failed', true)).toBe('failed')
    expect(resolvePreDeliverCheckWord('failed', false)).toBe('not_passed')
  })

  it('not_satisfied（目标核验）→ not_passed（建议 14）', () => {
    expect(resolvePreDeliverCheckWord('not_satisfied', false)).toBe('not_passed')
    expect(resolvePreDeliverCheckWord('not_satisfied', true)).toBe('not_passed')
  })
})

// ============================================================
// 编排（派发形状、超时取消、跳过记录、花费闸）
// ============================================================

interface HarnessDeps {
  dispatches: Array<{ input: Record<string, unknown>; ctx: Record<string, unknown> }>
  cancels: Array<{ runId: string; reason: string; code?: 'cancelled_by_user' | 'run_timeout' }>
  skippedRecords: Array<Record<string, unknown>>
  /** The dispatch's settled result (or a throw). */
  result: DelegateToolResult | Error
  /** The coordinator's live budget-gate verdict (建议 9). */
  budgetAllowed: boolean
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
    cancelRun: (runId, reason, code) => { harness.cancels.push({ runId, reason, code }) },
    checkBudgetGate: () => harness.budgetAllowed ? { allowed: true } : { allowed: false, message: 'Per-turn delegate budget is exhausted.' },
    appendSkippedRecord: entry => { harness.skippedRecords.push(entry as Record<string, unknown>) },
  }
}

const COMPLETED_BRAIN: DelegateToolResult = {
  ok: true,
  result: {
    status: 'completed',
    progress: { done: 1, total: 1 },
    // 「只回对象」形状（建议 10）：conclusion = verdict JSON 文本。
    conclusion: JSON.stringify({ overall: 'passed', issues: [], summary: 'ok' }),
    evidence: [],
    uncertain: [],
  },
}

function runInput(overrides: Partial<Parameters<typeof runPreDeliverCheckBrain>[0]> = {}): Parameters<typeof runPreDeliverCheckBrain>[0] {
  return {
    deps: overrides.deps!,
    params: overrides.params ?? baseParams,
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
  it('派发形状：把关档、logKind pre_deliver_check、调用方 runId；verdict 交调用方映射（不在此落话确记录）', async () => {
    const harness: HarnessDeps = { dispatches: [], cancels: [], skippedRecords: [], result: COMPLETED_BRAIN, budgetAllowed: true }
    const run = await runPreDeliverCheckBrain(runInput({ deps: harnessDeps(harness) }))
    expect(harness.dispatches).toHaveLength(1)
    const dispatched = harness.dispatches[0]!
    expect(dispatched.input.tier).toBe('gatekeeper')
    expect(dispatched.input.title).toBe('交付前核对')
    expect(dispatched.input.task).toContain('the assembled material prompt')
    expect(dispatched.ctx.logKind).toBe('pre_deliver_check')
    expect(String(dispatched.ctx.runId)).toContain('pre-deliver-check-')
    expect(dispatched.ctx.parentToolUseId).toBe('parent-1')
    expect(run.kind).toBe('verdict')
    if (run.kind !== 'verdict') return
    expect(run.verdict).toEqual({ overall: 'passed', issues: [], summary: 'ok' })
    expect(harness.skippedRecords).toHaveLength(0)
  })

  it('前置花费闸拒绝（建议 9 活读）：不派发、落 skipped_budget（FR-18「这次没核」）', async () => {
    const harness: HarnessDeps = { dispatches: [], cancels: [], skippedRecords: [], result: COMPLETED_BRAIN, budgetAllowed: false }
    const run = await runPreDeliverCheckBrain(runInput({ deps: harnessDeps(harness) }))
    expect(harness.dispatches).toHaveLength(0)
    expect(run).toMatchObject({ kind: 'skipped', skip: 'budget' })
    expect(harness.skippedRecords).toHaveLength(1)
    expect((harness.skippedRecords[0] as { skip?: string }).skip).toBe('budget')
  })

  it('派发后被权威闸拒绝（建议 9 第二半）：budget_exceeded → skipped_budget 而非 error', async () => {
    const harness: HarnessDeps = {
      dispatches: [], cancels: [], skippedRecords: [], budgetAllowed: true,
      result: { ok: false, error: { code: 'budget_exceeded', message: 'Relative delegate budget for this turn is exhausted.' } },
    }
    const run = await runPreDeliverCheckBrain(runInput({ deps: harnessDeps(harness) }))
    expect(run).toMatchObject({ kind: 'skipped', skip: 'budget' })
    expect(harness.skippedRecords).toHaveLength(1)
    expect((harness.skippedRecords[0] as { skip?: string }).skip).toBe('budget')
  })

  it('时限不大于 0 → skipped_no_time（waitMs 被调小后随之跳过）', async () => {
    const harness: HarnessDeps = { dispatches: [], cancels: [], skippedRecords: [], result: COMPLETED_BRAIN, budgetAllowed: true }
    const run = await runPreDeliverCheckBrain(runInput({ deps: harnessDeps(harness), waitMs: 30_000 }))
    expect(harness.dispatches).toHaveLength(0)
    expect(run).toMatchObject({ kind: 'skipped', skip: 'no_time' })
    expect((harness.skippedRecords[0] as { skip?: string }).skip).toBe('no_time')
  })

  it('计时器触发的 timed_out（测试缺口）：取消带 run_timeout code（非 cancelled_by_user）', async () => {
    const harness: HarnessDeps = { dispatches: [], cancels: [], skippedRecords: [], result: COMPLETED_BRAIN, budgetAllowed: true, holdDispatch: true }
    const controller = new AbortController()
    const pending = runPreDeliverCheckBrain(runInput({
      deps: harnessDeps(harness),
      params: { ...baseParams, preDeliverCheckRunMs: 60 },
      waitMs: 300_000,
      signal: controller.signal,
    }))
    // The deadline timer fires at min(60, 300_000−60_000) = 60ms while the
    // dispatch is held; the orchestration must cancel with run_timeout and
    // surface the timed_out error branch.
    await new Promise(resolve => setTimeout(resolve, 250))
    harness.release?.()
    const run = await pending
    expect(harness.dispatches).toHaveLength(1)
    expect(harness.cancels).toHaveLength(1)
    expect(harness.cancels[0]!.code).toBe('run_timeout')
    expect(run).toMatchObject({ kind: 'error', status: 'timed_out' })
    if (run.kind !== 'error') return
    expect(run.error).toContain('timed out')
  })

  it('abort（用户停止）：取消带 cancelled_by_user code，按取消不答', async () => {
    const harness: HarnessDeps = { dispatches: [], cancels: [], skippedRecords: [], result: COMPLETED_BRAIN, budgetAllowed: true, holdDispatch: true }
    const controller = new AbortController()
    const pending = runPreDeliverCheckBrain(runInput({ deps: harnessDeps(harness), signal: controller.signal }))
    await new Promise(resolve => setTimeout(resolve, 10))
    controller.abort()
    harness.release?.()
    const run = await pending
    expect(harness.cancels).toHaveLength(1)
    expect(harness.cancels[0]!.code).toBe('cancelled_by_user')
    expect(run).toMatchObject({ kind: 'error' })
  })

  it('脑子没跑完（timed_out / failed）按出错处理，状态如实带回', async () => {
    const harness: HarnessDeps = {
      dispatches: [], cancels: [], skippedRecords: [], budgetAllowed: true,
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
  })

  it('派发被拒（档位未配置等，非 budget）按出错处理', async () => {
    const harness: HarnessDeps = {
      dispatches: [], cancels: [], skippedRecords: [], budgetAllowed: true,
      result: { ok: false, error: { code: 'tier_unavailable', message: 'gatekeeper tier is not configured' } },
    }
    const run = await runPreDeliverCheckBrain(runInput({ deps: harnessDeps(harness) }))
    expect(run).toMatchObject({ kind: 'error' })
    if (run.kind !== 'error') return
    expect(run.error).toContain('tier_unavailable')
  })
})
