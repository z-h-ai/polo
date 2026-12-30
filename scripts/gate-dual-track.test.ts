import { describe, expect, it } from 'bun:test'
import { judgeRound, judgeRounds, parseRounds, type DualTrackRound } from './gate-dual-track'

// POO-622 — 切云判据的纯判定面（判据权威＝POO-621 定案 Q5）。

function round(overrides: Partial<DualTrackRound> = {}): DualTrackRound {
  return {
    recorded_at: '2026-12-30T10:00:00Z',
    sha: overrides.sha ?? 'a'.repeat(40),
    tree: 'b'.repeat(40),
    round_label: '',
    cloud: { verdict: 'green', red_list: [] },
    local: { verdict: 'green', red_list: [] },
    attributions: [],
    ...overrides,
  }
}

describe('parseRounds', () => {
  it('parses jsonl and refuses broken lines with their number (读不到就停)', () => {
    const line = JSON.stringify(round()) + '\n'
    expect(parseRounds(line)).toHaveLength(1)
    expect(parseRounds('')).toEqual([])
    expect(() => parseRounds(line + '{broken\n')).toThrow(/第 2 行/)
  })
})

describe('judgeRound (Q5 逐轮判定)', () => {
  it('cloud red = true red: never counts (must fix and re-run)', () => {
    const r = round({ cloud: { verdict: 'red', red_list: ['x'] }, local: { verdict: 'red', red_list: ['x'] } })
    const verdict = judgeRound(r)
    expect(verdict.counts).toBe(false)
    expect(verdict.reason).toContain('真红')
  })

  it('both green counts', () => {
    expect(judgeRound(round()).counts).toBe(true)
  })

  it('local extra reds count only when every one has an attribution entry', () => {
    const attributed = round({
      local: { verdict: 'red', red_list: ['apps/a.test.ts:超时', 'apps/b.test.ts:超时'] },
      attributions: [
        { test: 'apps/a.test.ts:超时', evidence: '本卡 diff 零触碰＋单跑全绿＋等价物全绿', side: 'local' },
        { test: 'apps/b.test.ts:超时', evidence: '负载假红三条证据链（12-29 案例）', side: 'local' },
      ],
    })
    const verdict = judgeRound(attributed)
    expect(verdict.counts).toBe(true)
    expect(verdict.reason).toContain('归因后等价')

    const half = round({
      local: { verdict: 'red', red_list: ['apps/a.test.ts:超时', 'apps/b.test.ts:超时'] },
      attributions: [{ test: 'apps/a.test.ts:超时', evidence: '三条证据链', side: 'local' }],
    })
    const unattributed = judgeRound(half)
    expect(unattributed.counts).toBe(false)
    expect(unattributed.reason).toContain('未归因')
    expect(unattributed.reason).toContain('apps/b.test.ts:超时')
  })

  it('a side without data never counts', () => {
    expect(judgeRound(round({ cloud: { verdict: 'absent', red_list: [] } })).counts).toBe(false)
    expect(judgeRound(round({ local: { verdict: 'absent', red_list: [] } })).counts).toBe(false)
  })
})

describe('judgeRounds (连续 3 轮算数 → 可切)', () => {
  it('three consecutive counting rounds at the tail → switchable, with the authority note', () => {
    const report = judgeRounds([round({ sha: '1'.repeat(40) }), round({ sha: '2'.repeat(40) }), round({ sha: '3'.repeat(40) })])
    expect(report.streak).toBe(3)
    expect(report.switchable).toBe(true)
    expect(report.authorityNote).toContain('macos')
    expect(report.authorityNote).toContain('只记录与通报')
  })

  it('a counting round in the middle breaks nothing; a non-counting tail round blocks', () => {
    const threeThenUncounted = [
      round({ sha: '1'.repeat(40) }),
      round({ sha: '2'.repeat(40) }),
      round({ sha: '3'.repeat(40) }),
      round({ cloud: { verdict: 'red', red_list: ['x'] } }),
    ]
    const report = judgeRounds(threeThenUncounted)
    expect(report.streak).toBe(0)
    expect(report.switchable).toBe(false)
    // 三轮算数之后接一轮分歧未归因：streak 归零（断链），不因早前的三轮切云。
    const disputed = judgeRounds([
      round({ sha: '1'.repeat(40) }),
      round({ sha: '2'.repeat(40) }),
      round({ sha: '3'.repeat(40) }),
      round({ local: { verdict: 'red', red_list: ['apps/z.test.ts:红'] }, attributions: [] }),
    ])
    expect(disputed.switchable).toBe(false)
    expect(disputed.perRound[2]!.counts).toBe(true)
  })

  it('two counting rounds are not enough', () => {
    const report = judgeRounds([round({ sha: '1'.repeat(40) }), round({ sha: '2'.repeat(40) })])
    expect(report.streak).toBe(2)
    expect(report.switchable).toBe(false)
  })
})
