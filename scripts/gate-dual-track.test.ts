import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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

  it('consecutive rounds are deduped by sha+tree: the same round recorded thrice is one round (复核修订)', () => {
    // 同一轮记三次不可凑 3：去重跳过不断链，streak 只算 1。
    const sameTree = 'c'.repeat(40)
    const thrice = [round({ tree: sameTree }), round({ tree: sameTree }), round({ tree: sameTree })]
    expect(judgeRounds(thrice).streak).toBe(1)
    expect(judgeRounds(thrice).switchable).toBe(false)
    // [A, A, B] → 2 轮；[A, B, B, C] → 3 轮（中间的重复不断链）。
    const aThenB = [round({ tree: sameTree }), round({ tree: sameTree }), round({ tree: 'd'.repeat(40) })]
    expect(judgeRounds(aThenB).streak).toBe(2)
    const sandwich = [
      round({ tree: sameTree }),
      round({ tree: 'd'.repeat(40) }),
      round({ tree: 'd'.repeat(40) }),
      round({ tree: 'e'.repeat(40) }),
    ]
    expect(judgeRounds(sandwich).streak).toBe(3)
    // 不同内容但 sha 相同也按树区分：同 sha 不同树＝两轮。
    expect(judgeRounds([round({ sha: 'f'.repeat(40), tree: '1'.repeat(40) }), round({ sha: 'f'.repeat(40), tree: '2'.repeat(40) })]).streak).toBe(2)
    // 复核 P3e：非相邻重复 [A,B,A] 也去重（Set 记全部已算数键）→ 2 轮，不是 3。
    const aba = [round({ tree: sameTree }), round({ tree: 'd'.repeat(40) }), round({ tree: sameTree })]
    expect(judgeRounds(aba).streak).toBe(2)
    // 更极端：[A,B,A,B,A] → 2 轮。
    const ababa = [round({ tree: sameTree }), round({ tree: 'd'.repeat(40) }), round({ tree: sameTree }), round({ tree: 'd'.repeat(40) }), round({ tree: sameTree })]
    expect(judgeRounds(ababa).streak).toBe(2)
  })

  it('a duplicate round that does not count still breaks the chain', () => {
    const sameTree = 'c'.repeat(40)
    const chain = [
      round({ tree: sameTree }),
      round({ tree: sameTree, cloud: { verdict: 'red' as const, red_list: ['x'] } }),
    ]
    const report = judgeRounds(chain)
    expect(report.streak).toBe(0)
    expect(report.switchable).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// POO-622 复审补钉——record/judge 的 CLI 层（参数解析、文件 IO）：readSide 读
// parseArgs 的 values（等号写法不再静默丢成 absent）、green 带红名单拒绝、
// rounds 文件真实写读。
// ---------------------------------------------------------------------------
describe('gate-dual-track CLI', () => {
  const script = join(import.meta.dir, 'gate-dual-track.ts')
  const sha40 = 'a'.repeat(40)
  const tree40 = 'b'.repeat(40)

  function runCli(args: string[]) {
    const result = spawnSync('bun', [script, ...args], { encoding: 'utf8' })
    return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr }
  }

  it('record writes a parseable round, including --cloud-verdict=green equals form', () => {
    const dir = mkdtempSync(join(tmpdir(), 'poo622-dual-track-cli-'))
    const roundsPath = join(dir, 'nested', 'rounds.jsonl')
    try {
      // 等号写法＋空格写法混用：等号此前会被手工 argv 扫描静默丢成 absent。
      const result = runCli([
        'record',
        '--sha', sha40,
        '--tree', tree40,
        '--cloud-verdict=green',
        '--cloud-log', '/tmp/cloud.log',
        '--cloud-run-url', 'https://example.invalid/runs/1',
        '--local-verdict', 'red',
        '--local-red-list', 'apps/a.test.ts:超时, apps/b.test.ts:超时',
        '--local-log', '/tmp/local.log',
        '--attribution', JSON.stringify([{ test: 'apps/a.test.ts:超时', evidence: '三条证据链', side: 'local' }]),
        '--round-label', 'r1',
        '--rounds', roundsPath,
      ])
      expect(result.status).toBe(0)
      expect(result.stdout).toContain('recorded')
      const rounds = parseRounds(readFileSync(roundsPath, 'utf8'))
      expect(rounds).toHaveLength(1)
      expect(rounds[0]!.cloud.verdict).toBe('green')
      expect(rounds[0]!.cloud.log).toBe('/tmp/cloud.log')
      expect(rounds[0]!.cloud.run_url).toBe('https://example.invalid/runs/1')
      expect(rounds[0]!.local.verdict).toBe('red')
      expect(rounds[0]!.local.red_list).toEqual(['apps/a.test.ts:超时', 'apps/b.test.ts:超时'])
      expect(rounds[0]!.round_label).toBe('r1')
      expect(rounds[0]!.attributions).toHaveLength(1)
      // judge 读同一份文件：1 轮 < 3 → 不可切（exit 1），输出带逐轮判定与连续数。
      const judged = runCli(['judge', '--rounds', roundsPath])
      expect(judged.status).toBe(1)
      expect(judged.stdout).toContain('judge: 1 轮记录')
      expect(judged.stdout).toContain('未归因')
      expect(judged.stdout).toContain('连续算数轮数=0')
      expect(judged.stdout).toContain('不可切')
      // --out 落盘判定文本。
      const outPath = join(dir, 'judge.txt')
      runCli(['judge', '--rounds', roundsPath, '--out', outPath])
      expect(readFileSync(outPath, 'utf8')).toContain('连续算数轮数=0')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('record refuses green verdicts that carry a red list (记录自洽)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'poo622-dual-track-cli-'))
    const roundsPath = join(dir, 'rounds.jsonl')
    try {
      const result = runCli([
        'record', '--sha', sha40, '--tree', tree40,
        '--cloud-verdict', 'green', '--cloud-red-list', 'apps/x.test.ts:红',
        '--local-verdict', 'green',
        '--rounds', roundsPath,
      ])
      expect(result.status).toBe(2)
      expect(result.stderr).toContain('cloud verdict=green 时 red_list 必须为空')
      expect(result.stderr).toContain('apps/x.test.ts:红')
      // 拒绝时不得落盘半条记录。
      expect(() => readFileSync(roundsPath, 'utf8')).toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('record rejects malformed sha/tree and unknown verdicts (strict parse)', () => {
    const badSha = runCli(['record', '--sha', 'short', '--tree', tree40, '--rounds', join(tmpdir(), 'unused.jsonl')])
    expect(badSha.status).toBe(2)
    expect(badSha.stderr).toContain('--sha 必须')
    const badVerdict = runCli(['record', '--sha', sha40, '--tree', tree40, '--cloud-verdict', 'pass', '--rounds', join(tmpdir(), 'unused.jsonl')])
    expect(badVerdict.status).toBe(2)
    expect(badVerdict.stderr).toContain('只认 green|red|absent')
    const unknownFlag = runCli(['record', '--sha', sha40, '--tree', tree40, '--cloud-verdict', 'green', '--wat', 'x', '--rounds', join(tmpdir(), 'unused.jsonl')])
    expect(unknownFlag.status).toBe(2)
  })
})
