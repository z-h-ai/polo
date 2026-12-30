import { describe, expect, it } from 'bun:test'
import {
  claimGateRun,
  exitActionFor,
  macosJobConclusion,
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

describe('parseGateRuns', () => {
  it('parses a run list and refuses non-JSON shapes (读不到就停)', () => {
    expect(parseGateRuns('[{"databaseId":1}]')).toHaveLength(1)
    expect(() => parseGateRuns('not json')).toThrow(/读不到就停/)
    expect(() => parseGateRuns('{"a":1}')).toThrow(/不是数组/)
  })
})

describe('claimGateRun (认领键：事件＋sha＋分支＋派发后时间窗)', () => {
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

  it('ignores other branches, other shas and out-of-window runs', () => {
    const candidates = [
      run({ databaseId: 1, headBranch: 'hotfix/v0.1.1' }),
      run({ databaseId: 2, headSha: 'b'.repeat(40) }),
      run({ databaseId: 3, createdAt: '2026-12-29T00:00:00Z' }),
      run({ databaseId: 4, createdAt: '2026-12-30T23:00:00Z' }),
      run({ databaseId: 5, createdAt: 'not-a-date' }),
    ]
    expect(claimGateRun(candidates, key())).toBeNull()
  })
})

describe('job conclusions (r2.1 第 1 条：按 job 名读 macos，ubuntu 只记录)', () => {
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
  })
  it('returns null when the macos job never ran (读不到就停 → 失联类)', () => {
    expect(macosJobConclusion({ status: 'queued', conclusion: null, url: 'u', jobs: [] })).toBeNull()
    expect(macosJobConclusion({ status: 'queued', conclusion: null, url: 'u' })).toBeNull()
  })
})

describe('exitActionFor (出口 0/1/2 与出口 2 的四种分动作)', () => {
  const base: GateRunView = { status: 'completed', conclusion: 'success', url: 'u' }
  const budgetLeft = 60_000

  it('macos success → 0 (green) and macos failure → 1 (red) regardless of portable', () => {
    expect(exitActionFor(base, 'success', budgetLeft, false).kind).toBe('green')
    expect(exitActionFor(base, 'failure', budgetLeft, false).kind).toBe('red')
    // ubuntu 红 ≠ 挡车结论：macos 绿就绿（只记录）。
    expect(exitActionFor(base, 'success', budgetLeft, false).kind).toBe('green')
  })

  it('anything else is exit 2: cancelled-with-newer-run adopts the newest', () => {
    const cancelled: GateRunView = { ...base, conclusion: 'cancelled' }
    expect(exitActionFor(cancelled, null, budgetLeft, true).kind).toBe('adopt-newest')
    // 没有更新的同键 run 时，cancelled 是失联而非被取代。
    expect(exitActionFor(cancelled, null, budgetLeft, false).kind).not.toBe('adopt-newest')
  })

  it('startup_failure → redispatch once (the caller enforces the once limit)', () => {
    const view: GateRunView = { ...base, conclusion: 'startup_failure' }
    const action = exitActionFor(view, null, budgetLeft, false)
    expect(action.kind).toBe('redispatch')
  })

  it('action_required → escalate to the user (Q8: 停下等，明说放行才可带病发车)', () => {
    const view: GateRunView = { ...base, conclusion: 'action_required' }
    const action = exitActionFor(view, null, budgetLeft, false)
    expect(action.kind).toBe('escalate')
    if (action.kind === 'escalate') expect(action.message).toContain('停下等')
  })

  it('budget exhausted while still running → reattach the same run (不重复派发)', () => {
    const running: GateRunView = { ...base, status: 'in_progress', conclusion: null }
    expect(exitActionFor(running, null, 0, false).kind).toBe('reattach')
    expect(exitActionFor(running, null, budgetLeft, false).kind).toBe('reattach')
  })

  it('a macos job that never produced a conclusion is 失联 (never green by default)', () => {
    expect(exitActionFor(base, null, budgetLeft, false).kind).not.toBe('green')
    expect(exitActionFor(base, 'skipped', budgetLeft, false).kind).not.toBe('green')
  })
})
