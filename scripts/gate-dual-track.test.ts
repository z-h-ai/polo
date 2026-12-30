import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'bun:test'
import {
  filterLocalRedByGuardList,
  guardListBlobFor,
  judgeRound,
  judgeRounds,
  parseRedList,
  parseRounds,
  validateRedListEntry,
  type DualTrackRound,
} from './gate-dual-track'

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
        // POO-628 条目语法：「路径::用例名」（旧单冒号写法已被 record 校验拒绝）。
        '--local-red-list', 'apps/a.test.ts::超时, apps/b.test.ts::超时',
        '--local-log', '/tmp/local.log',
        '--attribution', JSON.stringify([{ test: 'apps/a.test.ts::超时', evidence: '三条证据链', side: 'local' }]),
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
      expect(rounds[0]!.local.red_list).toEqual(['apps/a.test.ts::超时', 'apps/b.test.ts::超时'])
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
        '--cloud-verdict', 'green', '--cloud-red-list', 'apps/x.test.ts::红',
        '--local-verdict', 'green',
        '--rounds', roundsPath,
      ])
      expect(result.status).toBe(2)
      expect(result.stderr).toContain('cloud verdict=green 时 red_list 必须为空')
      expect(result.stderr).toContain('apps/x.test.ts::红')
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

// ---------------------------------------------------------------------------
// POO-628 — 平台守卫口径与判据绑定面（POO-621 r3/r3.1/r3.2）：
// 条目语法（拒绝泳道级、文件级/「路径::用例名」落盘）、guard_list_blob 进轮次
// 记录、清单变更 judge 重新计数、judge 清单口径过滤、结论权注记随 backend。
// ---------------------------------------------------------------------------
describe('validateRedListEntry（POO-628 条目语法）', () => {
  it('拒绝泳道级汇总条目并提示用 executor results.tsv 展开', () => {
    expect(() => validateRedListEntry('sweep[apps/a.test.ts; apps/b.test.ts]')).toThrow(/泳道级汇总|results\.tsv/)
    expect(() => validateRedListEntry('heavy[apps/a.test.ts]')).toThrow(/results\.tsv/)
  })
  it('文件级与「路径::用例名」都收；绝对路径/反斜杠/单冒号拒绝', () => {
    expect(() => validateRedListEntry('apps/a.test.ts')).not.toThrow()
    expect(() => validateRedListEntry('apps/a.test.ts::嵌套 describe 里的用例名')).not.toThrow()
    expect(() => validateRedListEntry('/abs/a.test.ts')).toThrow(/仓库相对路径/)
    expect(() => validateRedListEntry('apps\\a.test.ts')).toThrow(/仓库相对路径/)
    expect(() => validateRedListEntry('apps/a.test.ts:单冒号')).toThrow(/双冒号/)
    expect(() => validateRedListEntry('apps/a.test.ts::')).toThrow(/两段都不能为空/)
    expect(() => validateRedListEntry('::用例名')).toThrow(/两段都不能为空/)
  })
  it('parseRedList 逐条校验后返回数组；空串返回空数组', () => {
    expect(parseRedList(' apps/a.test.ts , apps/b.test.ts::x ')).toEqual(['apps/a.test.ts', 'apps/b.test.ts::x'])
    expect(parseRedList('')).toEqual([])
    expect(() => parseRedList('sweep[ok]')).toThrow(/泳道级汇总/)
  })
})

describe('guardListBlobFor / filterLocalRedByGuardList（POO-628 纯函数）', () => {
  const sha40 = 'a'.repeat(40)
  it('git 成功出 40 位哈希；失败/非哈希输出回落空串（--verify 防回显口径）', () => {
    const ok = guardListBlobFor(sha40, () => ({ exitCode: 0, stdout: `f${'e'.repeat(39)}\n` }))
    expect(ok).toBe('f' + 'e'.repeat(39))
    const missing = guardListBlobFor(sha40, () => ({ exitCode: 128, stdout: '' }))
    expect(missing).toBe('')
    // rev-parse 不带 --verify 时会把参数回显到 stdout——非 40 位一律拒绝。
    const echoed = guardListBlobFor(sha40, () => ({ exitCode: 0, stdout: `${sha40}:scripts/test-lane-darwin-only.txt\n` }))
    expect(echoed).toBe('')
  })
  it('清单口径过滤：清单内文件的本机红滤掉（按路径段，「::」取路径段），清单空＝不过滤', () => {
    const guard = ['apps/guarded.test.ts', 'packages/g.test.ts']
    const reds = ['apps/guarded.test.ts::用例一', 'apps/free.test.ts', 'packages/g.test.ts']
    const { kept, filtered } = filterLocalRedByGuardList(reds, guard)
    expect(kept).toEqual(['apps/free.test.ts'])
    expect(filtered).toEqual(['apps/guarded.test.ts::用例一', 'packages/g.test.ts'])
    expect(filterLocalRedByGuardList(reds, [])).toEqual({ kept: reds, filtered: [] })
  })
})

describe('judgeRounds 清单口径与 blob 口径链（POO-628）', () => {
  const sha40 = 'a'.repeat(40)
  // 评审 P3：清单口径按「该轮 blob 对应的清单内容」解析（gitShow 注入）。
  const manifestWithGuarded = 'apps/guarded.test.ts # darwin 夹具\n'
  it('清单内本机红不算分歧：无归因也算数；清单外未归因红仍不算数', () => {
    const guardedRed = round({ local: { verdict: 'red', red_list: ['apps/guarded.test.ts::用例'] } })
    const report = judgeRounds([guardedRed], { gitShow: () => manifestWithGuarded })
    expect(report.perRound[0]!.counts).toBe(true)
    expect(report.perRound[0]!.reason).toContain('守卫清单口径滤掉本机红 1 条')
    const foreignRed = round({ local: { verdict: 'red', red_list: ['apps/other.test.ts::用例'] } })
    const foreign = judgeRounds([foreignRed], { gitShow: () => manifestWithGuarded })
    expect(foreign.perRound[0]!.counts).toBe(false)
    expect(foreign.perRound[0]!.reason).toContain('未归因')
  })
  it('按轮解析：清单在该轮 sha 不存在（gitShow null）＝该轮不过滤（旧轮无清单不误滤）', () => {
    const guardedRed = round({ local: { verdict: 'red', red_list: ['apps/guarded.test.ts::用例'] } })
    const noManifest = judgeRounds([guardedRed], { gitShow: () => null })
    expect(noManifest.perRound[0]!.counts).toBe(false)
    expect(noManifest.perRound[0]!.reason).toContain('未归因')
    // 同一红：只对 sha 匹配的那一轮按清单过滤，另一轮（不同 sha、无清单）不滤。
    const perRound = [guardedRed, round({ sha: 'b'.repeat(40), local: { verdict: 'red', red_list: ['apps/guarded.test.ts::用例'] } })]
    const report = judgeRounds(perRound, { gitShow: (sha) => (sha === guardedRed.sha ? manifestWithGuarded : null) })
    expect(report.perRound[0]!.counts).toBe(true)
    expect(report.perRound[1]!.counts).toBe(false)
  })
  it('连续轮次 blob 不同＝口径变更重新起算；缺失字段（旧轮）与新轮不连算', () => {
    const blob = 'c'.repeat(40)
    // 用显式 sha 构造三轮同 blob 绿轮 → 可切。
    const s = (c: string) => (c + sha40).slice(0, 40)
    const three = [
      { ...round({ sha: s('1') }), guard_list_blob: blob },
      { ...round({ sha: s('2') }), guard_list_blob: blob },
      { ...round({ sha: s('3') }), guard_list_blob: blob },
    ]
    expect(judgeRounds(three).switchable).toBe(true)
    expect(judgeRounds(three).streak).toBe(3)
    // 中间轮换清单 → 链断在中间轮，只有最新一轮算数。
    const mixed = [{ ...three[0]!, guard_list_blob: blob }, { ...three[1]!, guard_list_blob: 'd'.repeat(40) }, three[2]!]
    expect(judgeRounds(mixed).streak).toBe(1)
    expect(judgeRounds(mixed).switchable).toBe(false)
    // 旧轮无字段（空串）与新轮 blob 不连算。
    const legacy = [{ ...round({ sha: s('1') }) }, three[1]!, three[2]!]
    expect(judgeRounds(legacy).streak).toBe(2)
  })
  it('结论权注记随 backend：github＝macos 挡车；cnb＝判据来源 release-gate-cnb.ts', () => {
    expect(judgeRounds([round()]).authorityNote).toContain('macos job 挡车')
    const cnb = judgeRounds([round()], { backend: 'cnb' })
    expect(cnb.authorityNote).toContain('release-gate-cnb.ts')
    expect(cnb.authorityNote).toContain('通报面')
  })
})

describe('record/judge CLI 守卫口径（POO-628 CLI 层）', () => {
  const script = join(import.meta.dir, 'gate-dual-track.ts')
  const sha40b = 'a'.repeat(40)
  const tree40b = 'b'.repeat(40)
  function runCli(args: string[]) {
    const result = spawnSync('bun', [script, ...args], { encoding: 'utf8' })
    return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr }
  }
  it('record 拒绝泳道级条目并提示 results.tsv 展开（不落盘）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'poo628-dual-track-'))
    const roundsPath = join(dir, 'rounds.jsonl')
    try {
      const result = runCli([
        'record', '--sha', sha40b, '--tree', tree40b,
        '--cloud-verdict', 'green',
        '--local-verdict', 'red', '--local-red-list', 'sweep[a.test.ts; b.test.ts]',
        '--rounds', roundsPath,
      ])
      expect(result.status).toBe(2)
      expect(result.stderr).toContain('results.tsv')
      expect(() => readFileSync(roundsPath, 'utf8')).toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
  it('record 显式 --guard-list-blob 落盘进轮次；blob 缺席自动取（假 sha→空串）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'poo628-dual-track-'))
    const roundsPath = join(dir, 'rounds.jsonl')
    const blob = 'e'.repeat(40)
    try {
      const result = runCli([
        'record', '--sha', sha40b, '--tree', tree40b,
        '--cloud-verdict', 'green', '--local-verdict', 'green',
        '--guard-list-blob', blob,
        '--rounds', roundsPath,
      ])
      expect(result.status).toBe(0)
      const rounds = parseRounds(readFileSync(roundsPath, 'utf8'))
      expect(rounds[0]!.guard_list_blob).toBe(blob)
      expect(result.stdout).toContain('守卫清单blob=' + blob.slice(0, 12))
      const auto = runCli([
        'record', '--sha', 'f'.repeat(40), '--tree', tree40b,
        '--cloud-verdict', 'green', '--local-verdict', 'green',
        '--rounds', roundsPath,
      ])
      expect(auto.status).toBe(0)
      const rounds2 = parseRounds(readFileSync(roundsPath, 'utf8'))
      // 假 sha 在真实仓里 rev-parse 不到清单对象 → 自动取＝空串（缺席）。
      expect(rounds2[1]!.guard_list_blob).toBe('')
      expect(result.stderr).not.toContain('非法')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
  it('record 拒绝非 40 位显式 blob（fail-closed）', () => {
    const result = runCli([
      'record', '--sha', sha40b, '--tree', tree40b,
      '--cloud-verdict', 'green', '--local-verdict', 'green',
      '--guard-list-blob', 'not-a-blob',
      '--rounds', join(tmpdir(), 'unused-poo628.jsonl'),
    ])
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('--guard-list-blob')
  })
  it('judge --backend cnb 输出 CNB 结论权注记；非法 backend 拒绝', () => {
    const dir = mkdtempSync(join(tmpdir(), 'poo628-dual-track-'))
    const roundsPath = join(dir, 'rounds.jsonl')
    try {
      runCli(['record', '--sha', sha40b, '--tree', tree40b, '--cloud-verdict', 'green', '--local-verdict', 'green', '--rounds', roundsPath])
      const cnb = runCli(['judge', '--rounds', roundsPath, '--backend', 'cnb'])
      expect(cnb.stdout).toContain('release-gate-cnb.ts')
      expect(cnb.stdout).toContain('通报面')
      const bad = runCli(['judge', '--rounds', roundsPath, '--backend', 'gitlab'])
      expect(bad.status).toBe(2)
      expect(bad.stderr).toContain('--backend')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
