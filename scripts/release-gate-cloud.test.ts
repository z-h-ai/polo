import { describe, expect, it } from 'bun:test'
import {
  CLAIM_CLOCK_SKEW_MS,
  DEFAULT_BUDGET_MINUTES,
  claimGateRun,
  dispatchConsistencyGateFailed,
  exitActionFor,
  macosJobConclusion,
  markerJobConclusion,
  parseGateRuns,
  portableJobConclusion,
  type ClaimKey,
  type GateRunListItem,
  type GateRunView,
} from './release-gate-cloud'

// POO-622 — 只打纯判定面（认领键、按 job 名取结论、出口分动作）；gh/git 的
// 进程 IO 不在单测范围（真跑属于验收场景 GCA-02）。

const sha = 'a'.repeat(40)
const branch = 'release/v0.126.0'

function run(overrides: Partial<GateRunListItem> & { databaseId: number }): GateRunListItem {
  return {
    status: 'completed',
    conclusion: 'success',
    headSha: sha,
    headBranch: branch,
    event: 'workflow_dispatch',
    createdAt: '2026-12-30T10:00:00Z',
    url: `https://github.com/z-h-ai/polo/actions/runs/${overrides.databaseId}`,
    ...overrides,
  }
}

function key(overrides: Partial<ClaimKey> = {}): ClaimKey {
  return {
    event: 'any',
    expectedSha: sha,
    headBranch: branch,
    notBeforeMs: Date.parse('2026-12-30T09:59:00Z'),
    notAfterMs: Date.parse('2026-12-30T12:00:00Z'),
    ...overrides,
  }
}

/** 终态 view 的标准夹具：带三 job 结论（marker 缺省 success＝绿可落盘）。 */
function viewWithJobs(overrides: Partial<GateRunView> & { jobs?: GateRunView['jobs'] } = {}): GateRunView {
  return {
    status: 'completed',
    conclusion: 'success',
    url: 'https://github.com/z-h-ai/polo/actions/runs/42',
    jobs: overrides.jobs ?? [
      { name: 'portable', conclusion: 'success', status: 'completed' },
      { name: 'macos', conclusion: 'success', status: 'completed' },
      { name: 'marker', conclusion: 'success', status: 'completed' },
    ],
    ...overrides,
  }
}

describe('parseGateRuns', () => {
  it('parses a run list and refuses non-JSON shapes (读不到就停)', () => {
    expect(parseGateRuns('[{"databaseId":1}]')).toHaveLength(1)
    expect(() => parseGateRuns('not json')).toThrow(/读不到就停/)
    expect(() => parseGateRuns('{"a":1}')).toThrow(/不是数组/)
  })
})

describe('claimGateRun (认领键：sha＋分支优先，窗只是首选；窗内无命中回退 adopt 最新)', () => {
  it('claims the newest same-key run inside the window (push path claims the same key)', () => {
    const dispatch = run({ databaseId: 2, event: 'workflow_dispatch' })
    const push = run({ databaseId: 1, event: 'push', createdAt: '2026-12-30T09:59:30Z' })
    const older = run({ databaseId: 3, createdAt: '2026-12-30T09:00:00Z' })
    const claimed = claimGateRun([dispatch, push, older], key())
    expect(claimed?.databaseId).toBe(2)
    // push 路同键：event 不限，同 sha 同分支同窗内都算这次门禁的入口。
    const pushOnly = claimGateRun([push], key())
    expect(pushOnly?.databaseId).toBe(1)
  })

  it('window floor is dispatch −120 minutes so a push run created before dispatch still claims', () => {
    // push 轮 createdAt 早于派发请求 40 分钟：旧 5 分钟容差认不回，120 分钟认得回。
    expect(CLAIM_CLOCK_SKEW_MS).toBe(120 * 60 * 1000)
    const dispatch = Date.parse('2026-12-30T10:00:00Z')
    const pushRun = run({ databaseId: 9, event: 'push', createdAt: '2026-12-30T09:20:00Z' })
    const claimed = claimGateRun([pushRun], {
      event: 'any',
      expectedSha: sha,
      headBranch: branch,
      notBeforeMs: dispatch - CLAIM_CLOCK_SKEW_MS,
      notAfterMs: dispatch + 60_000,
    })
    expect(claimed?.databaseId).toBe(9)
  })

  it('falls back to adopting the newest IN-FLIGHT same-key run when nothing is inside the window', () => {
    // 窗外的在途 run 不是 null：回退 adopt 该键最新「在途」run（认领窗不制造失联）。
    const staleInFlight = run({ databaseId: 7, status: 'in_progress', conclusion: null, createdAt: '2026-12-28T00:00:00Z' })
    expect(claimGateRun([staleInFlight], key())?.databaseId).toBe(7)
    const pair = [
      run({ databaseId: 6, status: 'queued', conclusion: null, createdAt: '2026-12-28T00:00:00Z' }),
      run({ databaseId: 7, status: 'in_progress', conclusion: null, createdAt: '2026-12-28T01:00:00Z' }),
    ]
    expect(claimGateRun(pair, key())?.databaseId).toBe(7)
  })

  it('never falls back to a stale terminal run (复核 N1：两天前的 cancelled、漏排除的旧 run)', () => {
    // 回退段只认 status !== 'completed'：陈旧终态 run 的结论不属于这次门禁，绝不认领。
    const oldCancelled = run({ databaseId: 8, conclusion: 'cancelled', createdAt: '2026-12-28T00:00:00Z' })
    const oldSuccess = run({ databaseId: 9, createdAt: '2026-12-28T05:00:00Z' })
    expect(claimGateRun([oldCancelled, oldSuccess], key())).toBeNull()
    // 对照：窗内命中时终态 run 照常可认领（窗内完成的就是这次门禁）。
    expect(claimGateRun([run({ databaseId: 2 })], key())?.databaseId).toBe(2)
  })

  it('never claims other branches or other shas, even via the fallback', () => {
    const candidates = [
      run({ databaseId: 1, headBranch: 'hotfix/v0.1.1' }),
      run({ databaseId: 2, headSha: 'b'.repeat(40) }),
      run({ databaseId: 5, createdAt: 'not-a-date' }),
    ]
    expect(claimGateRun(candidates, key())).toBeNull()
  })

  it('excluded ids (redispatched old runs) are not re-claimed in either pass', () => {
    const oldFailure = run({ databaseId: 3, conclusion: 'startup_failure', createdAt: '2026-12-30T10:00:00Z' })
    expect(claimGateRun([oldFailure], key({ excludeIds: [3] }))).toBeNull()
    // 窗内的候选被排除后，回退段也不认回它：宁可暂时无 run（等重派发的出现）。
    const newer = run({ databaseId: 4, createdAt: '2026-12-30T10:05:00Z' })
    expect(claimGateRun([oldFailure, newer], key({ excludeIds: [3] }))?.databaseId).toBe(4)
  })
})

describe('job conclusions (r2.1 第 1 条：按 job 名读 macos，ubuntu 只记录；marker 决定绿能否落盘)', () => {
  const view: GateRunView = {
    status: 'completed',
    conclusion: 'success',
    url: 'u',
    jobs: [
      { name: 'portable', conclusion: 'failure', status: 'completed' },
      { name: 'macos', conclusion: 'success', status: 'completed' },
      { name: 'marker', conclusion: 'success', status: 'completed' },
    ],
  }
  it('reads the macos job as the blocking verdict and the portable job as record-only', () => {
    expect(macosJobConclusion(view)).toBe('success')
    expect(portableJobConclusion(view)).toBe('failure')
    expect(markerJobConclusion(view)).toBe('success')
  })
  it('returns null when the macos job never ran (读不到就停 → 失联类)', () => {
    expect(macosJobConclusion({ status: 'queued', conclusion: null, url: 'u', jobs: [] })).toBeNull()
    expect(macosJobConclusion({ status: 'queued', conclusion: null, url: 'u' })).toBeNull()
    expect(markerJobConclusion({ status: 'queued', conclusion: null, url: 'u', jobs: [] })).toBeNull()
  })
})

describe('dispatchConsistencyGateFailed (复核 N3：一致性闸失败不是门禁红)', () => {
  const consistencySteps = [
    { name: 'Checkout (full history)', conclusion: 'success', status: 'completed' },
    { name: 'Dispatch consistency gate (expected_sha == dispatched head)', conclusion: 'failure', status: 'completed' },
  ]

  it('macos failing at the consistency gate escalates with re-dispatch guidance, never Q5 red', () => {
    const view = viewWithJobs({
      conclusion: 'failure',
      jobs: [{ name: 'macos', conclusion: 'failure', status: 'completed', steps: consistencySteps }],
    })
    expect(dispatchConsistencyGateFailed(view)).toBe(true)
    const action = exitActionFor(view, 'failure', 60_000, false)
    expect(action.kind).toBe('escalate')
    if (action.kind === 'escalate') {
      expect(action.message).toContain('一致性闸')
      expect(action.message).toContain('对最新头重派发')
      expect(action.message).toContain('双轨不记云端红')
    }
  })

  it('macos failing at a real gate segment stays red (真红必须处理)', () => {
    const view = viewWithJobs({
      conclusion: 'failure',
      jobs: [{
        name: 'macos',
        conclusion: 'failure',
        status: 'completed',
        steps: [{ name: 'Gate segment 2/3: test-lanes (same command as release-gate.sh)', conclusion: 'failure', status: 'completed' }],
      }],
    })
    expect(dispatchConsistencyGateFailed(view)).toBe(false)
    expect(exitActionFor(view, 'failure', 60_000, false).kind).toBe('red')
  })

  it('only the macos job counts (portable consistency failure stays record-only)', () => {
    const view = viewWithJobs({
      jobs: [
        { name: 'portable', conclusion: 'failure', status: 'completed', steps: consistencySteps },
        { name: 'macos', conclusion: 'success', status: 'completed' },
        { name: 'marker', conclusion: 'success', status: 'completed' },
      ],
    })
    expect(dispatchConsistencyGateFailed(view)).toBe(false)
    expect(exitActionFor(view, 'success', 60_000, false).kind).toBe('green')
  })
})

describe('exitActionFor (出口 0/1/2 与出口 2 的分动作)', () => {
  const base = viewWithJobs()
  const budgetLeft = 60_000

  it('macos success + marker success → 0 (green); macos failure → 1 (red) regardless of portable', () => {
    expect(exitActionFor(base, 'success', budgetLeft, false).kind).toBe('green')
    expect(exitActionFor(base, 'failure', budgetLeft, false).kind).toBe('red')
    // ubuntu 红 ≠ 挡车结论：macos 绿就绿（只记录）。
    const portableRed = viewWithJobs({
      jobs: [
        { name: 'portable', conclusion: 'failure', status: 'completed' },
        { name: 'macos', conclusion: 'success', status: 'completed' },
        { name: 'marker', conclusion: 'success', status: 'completed' },
      ],
    })
    expect(exitActionFor(portableRed, 'success', budgetLeft, false).kind).toBe('green')
  })

  it('exit 0 needs BOTH facts: macos green with a failed marker is exit 2 + rerun hint (P1)', () => {
    const markerFailed = viewWithJobs({
      jobs: [
        { name: 'portable', conclusion: 'success', status: 'completed' },
        { name: 'macos', conclusion: 'success', status: 'completed' },
        { name: 'marker', conclusion: 'failure', status: 'completed' },
      ],
    })
    const action = exitActionFor(markerFailed, 'success', budgetLeft, false)
    expect(action.kind).toBe('escalate')
    if (action.kind === 'escalate') {
      expect(action.message).toContain('marker job 结论=failure')
      // 复核 P3f：gh run rerun --job 要数字 job id，提示只给 --failed（只重跑失败 job＝marker）。
      expect(action.message).toContain('gh run rerun 42 --failed')
      expect(action.message).not.toContain('--job')
    }
    // marker job 缺失（读不到结论）同样不放行。
    const markerMissing = viewWithJobs({ jobs: [{ name: 'macos', conclusion: 'success', status: 'completed' }] })
    expect(exitActionFor(markerMissing, 'success', budgetLeft, false).kind).toBe('escalate')
    // marker skipped（被 run 级取消波及）也不放行。
    const markerSkipped = viewWithJobs({
      jobs: [
        { name: 'macos', conclusion: 'success', status: 'completed' },
        { name: 'marker', conclusion: 'skipped', status: 'completed' },
      ],
    })
    expect(exitActionFor(markerSkipped, 'success', budgetLeft, false).kind).toBe('escalate')
  })

  it('anything else is exit 2: cancelled-with-newer-run adopts the newest', () => {
    const cancelled = viewWithJobs({ conclusion: 'cancelled' })
    expect(exitActionFor(cancelled, 'cancelled', budgetLeft, true).kind).toBe('adopt-newest')
  })

  it('cancelled with no newer same-key run → escalate (终态 run 绝不给续等提示，钉实际动作)', () => {
    const cancelled = viewWithJobs({ conclusion: 'cancelled' })
    const action = exitActionFor(cancelled, 'cancelled', budgetLeft, false)
    expect(action.kind).toBe('escalate')
    if (action.kind === 'escalate') expect(action.message).toContain('已到终态')
  })

  it('any completed run without a usable conclusion escalates with the raw conclusion text (P1)', () => {
    for (const conclusion of ['cancelled', 'timed_out', 'skipped', 'stale', null]) {
      const action = exitActionFor(viewWithJobs({ conclusion }), null, budgetLeft, false)
      expect(action.kind).toBe('escalate')
      if (action.kind === 'escalate') {
        expect(action.message).toContain('已到终态但没有可用结论')
        expect(action.message).toContain(JSON.stringify(conclusion))
        expect(action.message).not.toContain('继续轮询')
      }
    }
  })

  it('startup_failure → redispatch once (the caller enforces the once limit)', () => {
    const view = viewWithJobs({ conclusion: 'startup_failure' })
    const action = exitActionFor(view, null, budgetLeft, false)
    expect(action.kind).toBe('redispatch')
  })

  it('action_required → escalate to the user (Q8: 停下等，明说放行才可带病发车)', () => {
    const view = viewWithJobs({ conclusion: 'action_required' })
    const action = exitActionFor(view, null, budgetLeft, false)
    expect(action.kind).toBe('escalate')
    if (action.kind === 'escalate') expect(action.message).toContain('停下等')
  })

  it('budget exhausted while still running → reattach the same run (不重复派发)', () => {
    const running = viewWithJobs({ status: 'in_progress', conclusion: null })
    expect(exitActionFor(running, null, 0, false).kind).toBe('reattach')
    expect(exitActionFor(running, null, budgetLeft, false).kind).toBe('reattach')
  })

  it('a macos job that never produced a conclusion is 失联 (never green by default)', () => {
    expect(exitActionFor(base, null, budgetLeft, false).kind).not.toBe('green')
    expect(exitActionFor(base, 'skipped', budgetLeft, false).kind).not.toBe('green')
  })

  it('waiting budget default is 210 minutes (150 job timeout + 60 queue margin)', () => {
    expect(DEFAULT_BUDGET_MINUTES).toBe(210)
  })
})
