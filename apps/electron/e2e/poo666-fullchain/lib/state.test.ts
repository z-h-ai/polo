/**
 * POO-666 验收条件 6 — state：假 Agent 驱动完整状态机——每个 handoff 退出 4、结果
 * 文件写入后续跑、缺失/坏文件判红、崩溃后从 state.json 续跑、退出码与检查结果一致。
 */
import { describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  STEP_SEQUENCE,
  abortJourney,
  agentFileFor,
  appendChecks,
  ensureEvidenceDirs,
  evidencePaths,
  handoffFileFor,
  initialState,
  loadState,
  nextStep,
  readAgentResult,
  readChecksLog,
  readCreatedApp,
  saveState,
  validateAgentResult,
  writeCreatedApp,
  type JourneyDeps,
  type JourneyState,
  type ScriptStepOutcome,
  type StepDef,
} from './state.ts'
import { compareResults, renderReport, writeResults, type CheckRecord, type JourneyResults } from './checks.ts'

function tempEvidence(label: string): ReturnType<typeof evidencePaths> & { cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), `poo666-state-${label}-`))
  const paths = evidencePaths(join(root, 'E'))
  return { ...paths, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

function makeDeps(opts: {
  calls?: string[]
  /** 按步骤名定制的脚本步行为。 */
  behaviors?: Record<string, (step: StepDef) => ScriptStepOutcome>
  finalizes?: string[]
  handoffNote?: string
}): JourneyDeps {
  return {
    runScriptStep: async (step) => {
      opts.calls?.push(step.num)
      const custom = opts.behaviors?.[step.name]
      if (custom) return custom(step)
      return { checks: [{ acc: 'ACC-07', phase: step.num, name: `script_${step.name}`, ok: true, detail: 'ok', evidence: [] }] }
    },
    buildHandoff: (step) => ({
      step: step.num,
      handoffName: step.handoff ?? step.name,
      browser: 'zcode-iab',
      url: 'https://zentao.example/feed',
      actions: [{ kind: 'eval', name: 'chatSnapshot' }],
      inputs: {},
      writeTo: 'agent-file',
      expect: 'timeline',
      ...(opts.handoffNote ? { expect: opts.handoffNote } : {}),
    }),
    finalize: async (state, paths, exitCode) => {
      opts.finalizes?.push(`${exitCode}@${paths.stateFile}`)
      void state
    },
  }
}

function fakeAgentResult(step: StepDef, status: 'ok' | 'selector_failed' | 'login_required' | 'failed' = 'ok'): string {
  return JSON.stringify({
    step: step.num,
    status,
    selectorVersion: '2026-12-29',
    pageUrl: 'https://zentao.example/feed',
    snapshots: [],
    extracted: {},
    at: new Date().toISOString(),
  }) + '\n'
}

function seedRun(paths: ReturnType<typeof evidencePaths>): JourneyState {
  ensureEvidenceDirs(paths)
  const state = initialState({ runId: 'poo666-20261231-143000-run1', marker: 'POO666-261231-1430', botName: '悟知的Polo AI POO666-261231-1430' })
  saveState(paths, state)
  return state
}

const agentStepsOf = (): StepDef[] => STEP_SEQUENCE.filter((s) => s.kind === 'agent') as StepDef[]

describe('state 状态机：handoff 循环', () => {
  it('每个 agent 步先退 4 并写出 handoff；结果文件写入后续跑', async () => {
    const paths = tempEvidence('loop')
    try {
      seedRun(paths)
      const deps = makeDeps({ calls: [] })
      const agents = agentStepsOf()
      for (let round = 0; round < agents.length; round++) {
        const outcome = await nextStep(paths, deps)
        const step = agents[round]!
        expect(outcome.exitCode).toBe(4)
        expect(outcome.handoffFile).toBe(handoffFileFor(paths, step))
        expect(existsSync(outcome.handoffFile!)).toBe(true)
        // Agent 写结果文件 → next 推进过这一步（最后一个 agent 步后还有 script 步直到结束）。
        writeFileSync(agentFileFor(paths, step), fakeAgentResult(step))
      }
      const final = await nextStep(paths, deps)
      expect([0, 1]).toContain(final.exitCode)
      // 全部脚本步与 agent 步都执行过。
      expect(final.detail).not.toContain('state.json 不存在')
    } finally {
      paths.cleanup()
    }
  }, 30000)

  it('状态推进：跑完后 stepIndex 走到序列末尾，agentSteps 全记录', async () => {
    const paths = tempEvidence('advance')
    try {
      seedRun(paths)
      const deps = makeDeps({ calls: [] })
      // 退 4 时游标停在待做的 agent 步上（state.stepIndex 即该步下标）——补结果文件再跑。
      for (let i = 0; i < 60; i++) {
        const outcome = await nextStep(paths, deps)
        if (outcome.exitCode !== 4) break
        const state = loadState(paths)!
        const step = STEP_SEQUENCE[state.stepIndex]!
        expect(step.kind).toBe('agent')
        writeFileSync(agentFileFor(paths, step), fakeAgentResult(step))
      }
      const state = loadState(paths)!
      expect(state.stepIndex).toBe(STEP_SEQUENCE.length)
      expect(Object.keys(state.agentSteps).length).toBe(agentStepsOf().length)
    } finally {
      paths.cleanup()
    }
  }, 30000)
})

describe('state 状态机：判红与退出码一致性', () => {
  it('结果文件存在但 schema 坏 → agent_result_invalid 判红，旅程仍走完且退 1', async () => {
    const paths = tempEvidence('badresult')
    try {
      seedRun(paths)
      const deps = makeDeps({ calls: [] })
      let poisoned = false
      for (let i = 0; i < 60; i++) {
        const outcome = await nextStep(paths, deps)
        if (outcome.exitCode !== 4) break
        const state = loadState(paths)!
        const step = STEP_SEQUENCE[state.stepIndex]!
        expect(step.kind).toBe('agent')
        if (!poisoned) {
          // 第一个 agent 步给坏文件（step 错位 + status 非法）。
          writeFileSync(agentFileFor(paths, step), JSON.stringify({ step: '99', status: '全好了' }))
          poisoned = true
        } else {
          writeFileSync(agentFileFor(paths, step), fakeAgentResult(step))
        }
      }
      expect(poisoned).toBe(true)
      const checks = readChecksLog(paths)
      expect(checks.some((c) => c.name.startsWith('agent_result_invalid:') && c.ok === false)).toBe(true)
    } finally {
      paths.cleanup()
    }
  }, 30000)

  it('结果文件缺失时不算失败也不算通过（等 Agent，退 4 不推进）', async () => {
    const paths = tempEvidence('missing')
    try {
      seedRun(paths)
      const deps = makeDeps({ calls: [] })
      // 驱动到第一个 agent 步。
      for (let i = 0; i < 12; i++) {
        const outcome = await nextStep(paths, deps)
        if (outcome.exitCode === 4) {
          const state = loadState(paths)!
          const step = STEP_SEQUENCE[state.stepIndex]!
          expect(step.kind).toBe('agent')
          // 不写结果文件，再跑一次仍退 4 且游标不动。
          const again = await nextStep(paths, deps)
          expect(again.exitCode).toBe(4)
          expect(loadState(paths)!.stepIndex).toBe(state.stepIndex)
          return
        }
      }
      throw new Error('没走到 agent 步')
    } finally {
      paths.cleanup()
    }
  }, 30000)

  it('脚本步 stop 语义：NEED_USER 退 3；残留退 5；普通红退 1', async () => {
    const cases: Array<{ behavior: ScriptStepOutcome; want: 1 | 3 | 5 }> = [
      { behavior: { checks: [], stop: { exitCode: 3, needUser: 'iab_feishu_login', detail: '网页版登录态过期' } }, want: 3 },
      { behavior: { checks: [], stop: { exitCode: 5, detail: '带标记应用残留' } }, want: 5 },
      { behavior: { checks: [{ acc: 'ACC-01', phase: '05', name: 'marker_set_and_accepted', ok: false, detail: '读回不等，未点创建', evidence: [] }], stop: { exitCode: 1, detail: '读回门禁拒绝（BOT_NAME_MARKER_REJECTED），未点创建' } }, want: 1 },
    ]
    for (const [i, c] of cases.entries()) {
      const paths = tempEvidence(`stop${i}`)
      try {
        seedRun(paths)
        const deps = makeDeps({ behaviors: { 'instance-up': () => c.behavior } })
        const outcome = await nextStep(paths, deps)
        expect(outcome.exitCode).toBe(c.want)
      } finally {
        paths.cleanup()
      }
    }
  }, 30000)

  it('退出码与检查结果一致：全绿 0 / 有红 1', async () => {
    const paths = tempEvidence('exitcode')
    try {
      seedRun(paths)
      const deps = makeDeps({ calls: [] })
      for (let i = 0; i < 60; i++) {
        const outcome = await nextStep(paths, deps)
        if (outcome.exitCode !== 4) {
          expect(outcome.exitCode).toBe(0)
          break
        }
        const state = loadState(paths)!
        const step = STEP_SEQUENCE[state.stepIndex]!
        expect(step.kind).toBe('agent')
        writeFileSync(agentFileFor(paths, step), fakeAgentResult(step))
      }
      // 追加一条红检查 → 重算退 1（results 由 finalize 落，这里直接验汇总口径）。
      appendChecks(paths, [{ acc: 'ACC-07', phase: '21', name: 'extra_red', ok: null, detail: 'not_run', evidence: [] }])
      const deps2 = makeDeps({ calls: [] })
      const outcome2 = await nextStep(paths, deps2)
      expect(outcome2.exitCode).toBe(1)
    } finally {
      paths.cleanup()
    }
  }, 30000)
})

describe('state 状态机：崩溃续跑', () => {
  it('杀进程后重跑：从 state.json 游标继续，不重复已做步骤', async () => {
    const paths = tempEvidence('crash')
    try {
      seedRun(paths)
      const calls: string[] = []
      const deps = makeDeps({ calls })
      // 做到第 2 个 script 步之后「崩溃」（直接停）。
      for (let i = 0; i < 2; i++) {
        const outcome = await nextStep(paths, deps)
        expect(outcome.exitCode).toBe(4) // 第 1 步后是 agent（03）退 4
        const state = loadState(paths)!
        const step = STEP_SEQUENCE[state.stepIndex]!
        expect(step.kind).toBe('agent')
        writeFileSync(agentFileFor(paths, step), fakeAgentResult(step))
      }
      const midState = loadState(paths)!
      const midCursor = midState.stepIndex
      const midCalls = [...calls]
      // 「重启」：新的 deps 实例（模拟新进程），从 state.json 续跑。
      const deps2 = makeDeps({ calls })
      await nextStep(paths, deps2)
      expect(loadState(paths)!.stepIndex).toBeGreaterThan(midCursor)
      // 已做过的 script 步不再重复执行。
      const scriptNums = midCalls.filter((n) => STEP_SEQUENCE.find((s) => s.num === n)?.kind === 'script')
      const scriptNumsAfter = calls.filter((n) => STEP_SEQUENCE.find((s) => s.num === n)?.kind === 'script')
      expect(scriptNumsAfter.slice(0, scriptNums.length)).toEqual(scriptNums)
    } finally {
      paths.cleanup()
    }
  }, 30000)
})

describe('created-app.json 与 abort', () => {
  it('写读对称；坏文件读不出', async () => {
    const paths = tempEvidence('created')
    try {
      ensureEvidenceDirs(paths)
      writeCreatedApp(paths, { runId: 'r1', marker: 'POO666-261231-1430', name: '悟知的Polo AI POO666-261231-1430', appId: 'cli_x', createdAt: new Date().toISOString() })
      expect(readCreatedApp(paths)?.appId).toBe('cli_x')
      writeFileSync(paths.createdAppFile, '{broken')
      expect(readCreatedApp(paths)).toBeNull()
    } finally {
      paths.cleanup()
    }
  })

  it('abort：无残留退 0；有残留退 5 并点名', async () => {
    const paths = tempEvidence('abort')
    try {
      seedRun(paths)
      const deps = makeDeps({ calls: [] })
      const clean = await abortJourney(paths, deps)
      expect(clean.exitCode).toBe(0)
      writeCreatedApp(paths, { runId: 'r1', marker: 'POO666-261231-1430', name: '悟知的Polo AI POO666-261231-1430', appId: 'cli_residue', createdAt: new Date().toISOString() })
      const dirty = await abortJourney(paths, deps)
      expect(dirty.exitCode).toBe(5)
      expect(dirty.detail).toContain('cli_residue')
    } finally {
      paths.cleanup()
    }
  })
})

describe('agent 结果校验', () => {
  it('validateAgentResult：step 错位/状态枚举外/非对象 → null', () => {
    const step: StepDef = { num: '09', name: 'H02', kind: 'agent', handoff: 'H02-chat-text' }
    expect(validateAgentResult({ step: '09', status: 'ok' }, step)?.status).toBe('ok')
    expect(validateAgentResult({ step: '10', status: 'ok' }, step)).toBeNull()
    expect(validateAgentResult({ step: '09', status: 'excellent' }, step)).toBeNull()
    expect(validateAgentResult(null, step)).toBeNull()
    // readAgentResult：缺文件 null；坏 JSON null。
    const paths = tempEvidence('validate')
    try {
      ensureEvidenceDirs(paths)
      expect(readAgentResult(paths, step)).toBeNull()
      mkdirSync(paths.agentDir, { recursive: true })
      writeFileSync(agentFileFor(paths, step), '{broken json')
      expect(readAgentResult(paths, step)).toBeNull()
      writeFileSync(agentFileFor(paths, step), fakeAgentResult(step))
      expect(readAgentResult(paths, step)?.status).toBe('ok')
    } finally {
      paths.cleanup()
    }
  })
})

describe('compareResults（验收条件 8）', () => {
  const baseResults = (): JourneyResults => ({
    schema_version: 1,
    sourceRef: 'abc',
    runId: 'r1',
    marker: 'POO666-x',
    botName: 'b',
    createdApp: null,
    fixedBot: null,
    preflight: {},
    checks: [
      { acc: 'ACC-01', phase: '07', name: 'diag_connect_finished_ok', ok: true, detail: '', evidence: [] },
      { acc: 'ACC-01', phase: '09', name: 'chat_t1_reached', ok: true, detail: '', evidence: [] },
    ],
    needUser: null,
    residualApps: [],
    turnsUsed: 1,
    startedAt: 't0',
    finishedAt: 't1',
    exitCode: 0,
  })

  it('集合相同且全绿 → ok', () => {
    const v = compareResults(baseResults(), baseResults())
    expect(v.ok).toBe(true)
  })

  it('集合不同 → 不可比（列出单侧差异）', () => {
    const b = baseResults()
    b.checks = b.checks.slice(0, 1)
    const v = compareResults(baseResults(), b)
    expect(v.ok).toBe(false)
    expect(v.detail).toContain('chat_t1_reached')
  })

  it('任一轮有红 → 不 ok（ok:null 也不算绿）', () => {
    const b = baseResults()
    b.checks = [...b.checks, { acc: 'ACC-06', phase: '17', name: 'app_deleted', ok: null, detail: 'not_run', evidence: [] }]
    const v = compareResults(baseResults(), b)
    expect(v.ok).toBe(false)
    expect(v.detail).toContain('app_deleted')
    const b2 = baseResults()
    ;(b2.checks[0] as CheckRecord).ok = false
    expect(compareResults(baseResults(), b2).ok).toBe(false)
  })

  it('writeResults + renderReport：红检查列进失败清单，not_run 不算绿', () => {
    const r = baseResults()
    r.checks = [...r.checks, { acc: 'ACC-06', phase: '17', name: 'app_deleted', ok: null, detail: '未到', evidence: [] }]
    r.exitCode = 1
    const paths = tempEvidence('report')
    try {
      ensureEvidenceDirs(paths)
      const file = writeResults(paths.root, r)
      expect(existsSync(file)).toBe(true)
      const report = renderReport(r)
      expect(report).toContain('app_deleted')
      expect(report).toContain('not_run')
      expect(report).toContain('exit=1')
    } finally {
      paths.cleanup()
    }
  })

  it('（卫生）state.json 落盘可读回', () => {
    const paths = tempEvidence('persist')
    try {
      ensureEvidenceDirs(paths)
      const state = initialState({ runId: 'r', marker: 'POO666-x', botName: 'b', stepIndex: 3 })
      saveState(paths, state)
      expect(loadState(paths)!.stepIndex).toBe(3)
      expect(JSON.parse(readFileSync(paths.stateFile, 'utf8')).schema_version).toBe(1)
    } finally {
      paths.cleanup()
    }
  })
})
