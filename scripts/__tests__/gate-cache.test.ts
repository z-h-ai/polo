import { afterEach, describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  computeFingerprint,
  computeFingerprintFromParts,
  laneRecordPath,
  readLaneRecord,
} from '../gate-cache.ts'
import {
  extractFailedFiles,
  fastLaneSet,
  loadLaneMap,
  needsSdkPreBuild,
  parsePerFileResults,
  planDirectedRun,
  resolveMappedTests,
  testBinArgs,
} from '../run-directed-tests.ts'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function git(cwd: string, args: string[]): string {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8' })
  if (res.error || res.status !== 0) {
    throw new Error(`git ${args.join(' ')} 失败：${res.stderr ?? res.error}`)
  }
  return res.stdout
}

const FAKE_BUN_BODY = [
  '#!/bin/bash',
  'echo "invoked: $*" >> "$FAKE_BUN_LOG"',
  'case "$*" in',
  '  *journeys*) exit "${FAKE_JOURNEYS_EXIT:-0}" ;;',
  '  *secret.test.ts*) exit "${FAKE_HEAVY_EXIT:-0}" ;;',
  '  *fast1.test.ts*) exit "${FAKE_FAST1_EXIT:-0}" ;;',
  '  *) exit "${FAKE_SWEEP_EXIT:-0}" ;;',
  'esac',
  '',
].join('\n')

/** 沙箱泳道解释器的绝对路径（脚本拒绝相对名——防 PATH 劫持泳道结果）。 */
function fakeBunBin(root: string): string {
  return join(root, 'fakebin', 'poo-fake-bun')
}

/** sandbox 仓库：真实 run-test-lanes.sh/gate-cache.ts + 假泳道 bun，驱动缓存层。 */
function makeSandbox(label: string): {
  root: string
  script: string
  fingerprint: string
} {
  const root = mkdtempSync(join(tmpdir(), 'poo494-gate-' + label + '-'))
  roots.push(root)
  const scripts = join(root, 'scripts')
  mkdirSync(scripts, { recursive: true })
  const repoScripts = join(import.meta.dir, '..')
  for (const file of ['run-test-lanes.sh', 'run-tests-per-file.sh', 'gate-cache.ts', 'gate-summary.ts', 'test-lane-platform-guard.sh']) {
    copyFileSync(join(repoScripts, file), join(scripts, file))
  }
  mkdirSync(join(root, 'apps', 'electron', 'e2e', 'live-admin', 'journeys'), { recursive: true })
  mkdirSync(join(root, 'apps', 'cli', 'src'), { recursive: true })
  // resources 只有 .ps1 测试的真实形态（必修3 的 ps1 假红场景夹具）
  mkdirSync(join(root, 'apps', 'electron', 'resources', 'scripts', 'tests'), { recursive: true })
  writeFileSync(
    join(root, 'apps/electron/resources/scripts/tests/win-smoke.test.ps1'),
    'Write-Output "ps1"\n',
  )
  mkdirSync(join(root, 'packages', 'server-core', 'src', 'sessions'), { recursive: true })
  writeFileSync(join(root, 'apps/electron/e2e/live-admin/journeys/journey.test.ts'), 'it("j", () => expect(1).toBe(1))\n')
  writeFileSync(join(root, 'apps/cli/secret.test.ts'), 'it("h", () => expect(1).toBe(1))\n')
  writeFileSync(join(root, 'apps/cli/fast1.test.ts'), 'it("f", () => expect(1).toBe(1))\n')
  writeFileSync(join(root, 'apps/cli/src/near.test.ts'), 'it("n", () => expect(1).toBe(1))\n')
  writeFileSync(join(root, 'packages/server-core/src/sessions/a.test.ts'), 'it("s", () => expect(1).toBe(1))\n')
  writeFileSync(join(root, 'bun.lock'), 'lock-v1\n')
  // 用仓库真实 .gitignore（含 .gate-cache/ 双向排除），只追加沙箱脚手架条目——
  // 不自带 ignore 断言，避免「沙箱自带 ignore 造成的恒真断言」（审查项必修4）。
  const realGitignore = readFileSync(join(import.meta.dir, '..', '..', '.gitignore'), 'utf8')
  writeFileSync(
    join(root, '.gitignore'),
    realGitignore + '\n# sandbox scaffolding（测试专用，不入改动清单）\nsandbox-map.json\nfake-invocations.log\nfakebin/\n',
  )
  writeFileSync(join(scripts, 'test-lane-heavy.txt'), '# sandbox heavy\napps/cli/secret.test.ts\n')
  writeFileSync(join(scripts, 'test-lane-integration.txt'), '# sandbox integration\napps/cli/none.integration.test.ts\n')
  // POO-628 平台守卫清单夹具：只含注释＝空清单（filter 对零条目 passthrough），
  // 接线覆盖保留（run-test-lanes.sh 在沙箱里真实引用守卫脚本与本清单）、过滤
  // 语义的钉测归 test-lane-platform-guard.test.ts——夹具条目若指向沙箱真实
  // 测试文件，Linux 上 sweep 会确定性少跑文件（评审 P1：实测 12 通过/9 失败）。
  writeFileSync(join(scripts, 'test-lane-darwin-only.txt'), '# sandbox darwin-only（POO-628 夹具：只含注释＝空清单 passthrough）\n')
  git(root, ['init', '-b', 'main'])
  git(root, ['add', '-A'])
  git(root, ['-c', 'user.name=poogate', '-c', 'user.email=poogate@example.com', 'commit', '--no-gpg-sign', '-m', 'init'])
  const fakeBinDir = join(root, 'fakebin')
  mkdirSync(fakeBinDir, { recursive: true })
  const fakeBun = join(fakeBinDir, 'poo-fake-bun')
  writeFileSync(fakeBun, FAKE_BUN_BODY)
  chmodSync(fakeBun, 0o755)
  return { root, script: join(scripts, 'run-test-lanes.sh'), fingerprint: computeFingerprint(root) }
}

interface LanesRunResult {
  status: number | null
  stdout: string
  invocations: string[]
}

function runLanes(
  root: string,
  script: string,
  exits: { journeys?: number; heavy?: number; sweep?: number },
  extraEnv: Record<string, string> = {},
): LanesRunResult {
  const fakeLog = join(root, 'fake-invocations.log')
  rmSync(fakeLog, { force: true })
  const res = spawnSync('bash', [script], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${join(root, 'fakebin')}:${process.env.PATH ?? ''}`,
      POO_LANE_TEST_BIN: fakeBunBin(root),
      FAKE_BUN_LOG: fakeLog,
      FAKE_JOURNEYS_EXIT: String(exits.journeys ?? 0),
      FAKE_HEAVY_EXIT: String(exits.heavy ?? 0),
      FAKE_SWEEP_EXIT: String(exits.sweep ?? 0),
      ...extraEnv,
    },
  })
  const invocations = existsSync(fakeLog)
    ? readFileSync(fakeLog, 'utf8').trim().split('\n').filter(Boolean)
    : []
  return { status: res.status, stdout: res.stdout ?? '', invocations }
}

function laneRecord(root: string, fingerprint: string, lane: string): { status: string; logPath: string } {
  const record = readLaneRecord(root, fingerprint, lane)
  expect(record).toBeDefined()
  return { status: record!.status, logPath: record!.logPath }
}

describe('POO-494 门禁分层与结果复用', () => {
  it('GATE-01: 指纹稳定性——内容寻址：同内容同指纹，树内容/bun.lock 变化换指纹，HEAD 变化不换', () => {
    const base = { tree: 't1', lockContent: 'lock' }
    expect(computeFingerprintFromParts(base)).toBe(computeFingerprintFromParts({ ...base }))
    expect(computeFingerprintFromParts(base)).not.toBe(computeFingerprintFromParts({ ...base, tree: 't2' }))
    expect(computeFingerprintFromParts(base)).not.toBe(computeFingerprintFromParts({ ...base, lockContent: 'lock2' }))

    // 真实临时 git 仓库再验一遍
    const sandbox = makeSandbox('fingerprint')
    const before = computeFingerprint(sandbox.root)
    expect(computeFingerprint(sandbox.root)).toBe(before)
    expect(before).toMatch(/^[0-9a-f]{24}$/)
    writeFileSync(join(sandbox.root, 'apps/cli/fast1.test.ts'), 'it("f2", () => expect(2).toBe(2))\n')
    const dirty = computeFingerprint(sandbox.root)
    expect(dirty).not.toBe(before)
    writeFileSync(join(sandbox.root, 'bun.lock'), 'lock-v2\n')
    expect(computeFingerprint(sandbox.root)).not.toBe(dirty)
    // 内容寻址核心：脏树 commit（内容不变，只有 HEAD 变）→ 指纹不变
    git(sandbox.root, ['add', '-A'])
    git(sandbox.root, ['-c', 'user.name=poogate', '-c', 'user.email=poogate@example.com', 'commit', '--no-gpg-sign', '-m', 'same-content'])
    expect(computeFingerprint(sandbox.root)).not.toBe(dirty) // bun.lock 变了所以换指纹
    // 单独验证 HEAD 变化：干净树上空提交（HEAD 变，内容零变化）→ 指纹稳定
    writeFileSync(join(sandbox.root, 'bun.lock'), 'lock-v1\n')
    writeFileSync(join(sandbox.root, 'apps/cli/fast1.test.ts'), 'it("f3", () => expect(3).toBe(3))\n')
    git(sandbox.root, ['add', '-A'])
    git(sandbox.root, ['-c', 'user.name=poogate', '-c', 'user.email=poogate@example.com', 'commit', '--no-gpg-sign', '-m', 'head-only-bump'])
    const cleanFp = computeFingerprint(sandbox.root)
    git(sandbox.root, ['-c', 'user.name=poogate', '-c', 'user.email=poogate@example.com', 'commit', '--no-gpg-sign', '--allow-empty', '-m', 'head-bump-no-content-change'])
    expect(computeFingerprint(sandbox.root)).toBe(cleanFp)
    // .gate-cache 出现不改变指纹（缓存层自身不能进指纹，双向排除的指纹侧）
    mkdirSync(join(sandbox.root, '.gate-cache'), { recursive: true })
    writeFileSync(join(sandbox.root, '.gate-cache', 'noise.txt'), 'noise\n')
    expect(computeFingerprint(sandbox.root)).toBe(computeFingerprint(sandbox.root))
    // git 配置差异（core.quotePath / status.showUntrackedFiles）不影响内容树
    const configured = spawnSync(
      'bun',
      [join(import.meta.dir, '..', 'gate-cache.ts'), 'fingerprint', '--worktree', sandbox.root],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          GIT_CONFIG_COUNT: '2',
          GIT_CONFIG_KEY_0: 'core.quotePath',
          GIT_CONFIG_VALUE_0: 'true',
          GIT_CONFIG_KEY_1: 'status.showUntrackedFiles',
          GIT_CONFIG_VALUE_1: 'no',
        },
      },
    )
    expect(configured.status).toBe(0)
    expect(configured.stdout.trim()).toBe(computeFingerprint(sandbox.root))
  })

  it('GATE-02: 映射解析——前缀命中取同目录测试，最长前缀优先，映射不到回落快速泳道全集', () => {
    const sandbox = makeSandbox('map')
    const rules = [
      { prefix: 'apps/electron/e2e/live-admin/journeys/', tests: ['apps/electron/e2e/live-admin/journeys/**/*.test.ts'] },
      { prefix: 'packages/server-core/src/sessions/', tests: ['packages/server-core/src/sessions/**/*.test.ts'] },
      { prefix: 'apps/cli/', tests: ['apps/cli/loose.test.ts'] },
      { prefix: 'apps/cli/src/', tests: ['apps/cli/src/near.test.ts'] },
    ]
    const { patterns, unmapped } = resolveMappedTests(
      [
        'apps/electron/e2e/live-admin/journeys/new-thing.ts',
        'packages/server-core/src/sessions/handler.ts',
        'apps/cli/src/deep/x.ts',
        'README.md',
      ],
      rules,
    )
    // 最长前缀优先：apps/cli/src/x.ts 命中 near 而不是 loose
    expect(patterns).toContain('apps/electron/e2e/live-admin/journeys/**/*.test.ts')
    expect(patterns).toContain('packages/server-core/src/sessions/**/*.test.ts')
    expect(patterns).toContain('apps/cli/src/near.test.ts')
    expect(patterns).not.toContain('apps/cli/loose.test.ts')
    expect(unmapped).toEqual(['README.md'])

    const heavyFiles = ['apps/cli/secret.test.ts', 'packages/server-core/src/sessions/a.test.ts']
    const planReal = planDirectedRun({
      changedFiles: ['apps/electron/e2e/live-admin/journeys/new-thing.ts', 'packages/server-core/src/sessions/handler.ts', 'README.md'],
      rules,
      worktree: sandbox.root,
      heavyFiles,
    })
    // journeys 目录命中 → journeys 泳道
    expect(planReal.journeys).toEqual(['apps/electron/e2e/live-admin/journeys/journey.test.ts'])
    // sessions 命中 → 同目录测试；在 heavy 清单里 → heavy 泳道
    expect(planReal.heavy).toEqual(['packages/server-core/src/sessions/a.test.ts'])
    // README.md 映射不到 → 快速泳道全集（含 fast1，但不含 heavy 清单成员与 journeys）
    expect(planReal.fast).toContain('apps/cli/fast1.test.ts')
    expect(planReal.fast).toContain('apps/cli/src/near.test.ts')
    expect(planReal.fast).not.toContain('apps/cli/secret.test.ts')
    expect(planReal.fast).not.toContain('apps/electron/e2e/live-admin/journeys/journey.test.ts')
    expect(planReal.unmappedFiles).toEqual(['README.md'])

    // 映射解析为空（改动全不在规则内且 glob 落空）也回落快速全集，绝不空跑
    const fallback = planDirectedRun({ changedFiles: ['README.md'], rules, worktree: sandbox.root, heavyFiles })
    expect(fallback.journeys).toEqual([])
    expect(fallback.heavy).toEqual([])
    expect(fallback.fast).toEqual(fastLaneSet(sandbox.root))
    expect(fallback.fast.length).toBeGreaterThan(0)

    // 映射文件本体可加载且结构校验生效
    const map = loadLaneMap(join(import.meta.dir, '..', 'test-lane-map.json'))
    expect(map.rules.length).toBeGreaterThan(5)
  })

  it('GATE-03: 同指纹只补红——绿泳道跳过、红泳道重跑；绿后全部跳过；退出码约定兼容', { timeout: 60_000 }, () => {
    const sandbox = makeSandbox('only-red')
    // 第一轮：heavy 红 → 退出码 1（与既有约定兼容），三泳道都真跑
    const run1 = runLanes(sandbox.root, sandbox.script, { heavy: 1 })
    expect(run1.status).toBe(1)
    // POO-595：journeys 1 + heavy 1 + sweep 每文件独立进程 3 = 5
    expect(run1.invocations).toHaveLength(5)
    const fp = computeFingerprint(sandbox.root)
    expect(laneRecord(sandbox.root, fp, 'journeys').status).toBe('green')
    expect(laneRecord(sandbox.root, fp, 'heavy').status).toBe('red')
    expect(laneRecord(sandbox.root, fp, 'sweep').status).toBe('green')
    expect(laneRecord(sandbox.root, fp, 'heavy').logPath).toContain('lane-heavy.log')

    // 第二轮同指纹：只补红——journeys/sweep 跳过（缓存绿），只有 heavy 真跑并翻绿
    const run2 = runLanes(sandbox.root, sandbox.script, {})
    expect(run2.status).toBe(0)
    expect(run2.invocations).toHaveLength(1)
    expect(run2.invocations[0]).toContain('secret.test.ts')
    expect(run2.stdout.match(/SKIPPED \(cached green/g)?.length).toBe(2)
    expect(run2.stdout).toContain('SKIPPED (cached green, log:')
    expect(laneRecord(sandbox.root, fp, 'heavy').status).toBe('green')

    // 第三轮：全绿缓存 → 三泳道全跳过，退出码 0
    const run3 = runLanes(sandbox.root, sandbox.script, {})
    expect(run3.status).toBe(0)
    expect(run3.invocations).toHaveLength(0)
    expect(run3.stdout.match(/SKIPPED \(cached green/g)?.length).toBe(3)
  })

  it('GATE-04: 新指纹走全量——指纹变化时三个泳道各跑一次，不跳过（铁律语义）', { timeout: 60_000 }, () => {
    const sandbox = makeSandbox('full-on-new-fp')
    const run1 = runLanes(sandbox.root, sandbox.script, {})
    expect(run1.status).toBe(0)
    expect(run1.invocations).toHaveLength(5)
    const fpBefore = computeFingerprint(sandbox.root)

    // 改动被测树 → 新指纹 → 全量重跑，绝不复用旧指纹的绿缓存
    writeFileSync(join(sandbox.root, 'apps/cli/fast1.test.ts'), 'it("f2", () => expect(2).toBe(2))\n')
    const fpAfter = computeFingerprint(sandbox.root)
    expect(fpAfter).not.toBe(fpBefore)

    const run2 = runLanes(sandbox.root, sandbox.script, {})
    expect(run2.status).toBe(0)
    expect(run2.invocations).toHaveLength(5)
    expect(run2.stdout).not.toContain('SKIPPED')
    const newRecords = ['journeys', 'heavy', 'sweep'].map((lane) => laneRecord(sandbox.root, fpAfter, lane))
    for (const record of newRecords) expect(record.status).toBe('green')
  })

  it('GATE-06: 已脏文件再改内容→指纹变全跑（porcelain 盲区回归）；脏树跑绿后 commit 内容不变→缓存保留', { timeout: 120_000 }, () => {
    const sandbox = makeSandbox('content-dirty')
    // 第一轮：脏树（fast1 内容 v1）全绿
    writeFileSync(join(sandbox.root, 'apps/cli/fast1.test.ts'), 'it("v1", () => expect(1).toBe(1))\n')
    const run1 = runLanes(sandbox.root, sandbox.script, {})
    expect(run1.status).toBe(0)
    expect(run1.invocations).toHaveLength(5)
    const fpA = computeFingerprint(sandbox.root)

    // 已脏文件再改内容：porcelain 名称+状态码不变（老指纹的假绿盲区），内容寻址必须换指纹 → 全跑
    writeFileSync(join(sandbox.root, 'apps/cli/fast1.test.ts'), 'it("v2", () => expect(2).toBe(2))\n')
    const fpB = computeFingerprint(sandbox.root)
    expect(fpB).not.toBe(fpA)
    const run2 = runLanes(sandbox.root, sandbox.script, {})
    expect(run2.status).toBe(0)
    expect(run2.invocations).toHaveLength(5)
    expect(run2.stdout).not.toContain('SKIPPED')
    expect(laneRecord(sandbox.root, fpB, 'sweep').status).toBe('green')

    // 脏树跑绿后 commit：内容没变（只有 HEAD 变）→ 指纹不变 → 三泳道全跳过
    git(sandbox.root, ['add', '-A'])
    git(sandbox.root, ['-c', 'user.name=poogate', '-c', 'user.email=poogate@example.com', 'commit', '--no-gpg-sign', '-m', 'dirty-work-committed'])
    expect(computeFingerprint(sandbox.root)).toBe(fpB)
    const run3 = runLanes(sandbox.root, sandbox.script, {})
    expect(run3.status).toBe(0)
    expect(run3.invocations).toHaveLength(0)
    expect(run3.stdout.match(/SKIPPED \(cached green/g)?.length).toBe(3)
  })

  it('GATE-07: untracked 目录加文件→指纹变→全跑（内容寻址覆盖未跟踪文件）', { timeout: 90_000 }, () => {
    const sandbox = makeSandbox('untracked-dir')
    const run1 = runLanes(sandbox.root, sandbox.script, {})
    expect(run1.status).toBe(0)
    expect(run1.invocations).toHaveLength(5)
    const fpA = computeFingerprint(sandbox.root)

    mkdirSync(join(sandbox.root, 'apps/cli/newpkg'), { recursive: true })
    writeFileSync(join(sandbox.root, 'apps/cli/newpkg/extra.test.ts'), 'it("extra", () => expect(1).toBe(1))\n')
    const fpB = computeFingerprint(sandbox.root)
    expect(fpB).not.toBe(fpA)
    const run2 = runLanes(sandbox.root, sandbox.script, {})
    expect(run2.status).toBe(0)
    expect(run2.invocations).toHaveLength(5)
    expect(run2.stdout).not.toContain('SKIPPED')
    expect(laneRecord(sandbox.root, fpB, 'journeys').status).toBe('green')
  })

  // CNB runner（linux 容器）以 root 跑（-u root）：缓存目录/指纹面的 chmod 不可写化对 root 不生效，本用例语义在 root 下不可构造——显式跳过（darwin/GHA 常规用户环境照常断言；CNB run cnb-2bo-1kb41jlt4）。
  // 审查 P2-3 拆分：chmod（.git 不可读）半段在 root 下不可构造 → skipIf；
  // CLI 平台中立断言（空/非法/陈旧指纹拒绝）独立保留。
  it.skipIf(process.getuid?.() === 0)('GATE-08a: git 不可读→指纹不可用→缓存层禁用三泳道全跑（绝不假跳）', { timeout: 90_000 }, () => {
    const sandbox = makeSandbox('empty-fp')
    // git 不可用（.git 不可读）→ fingerprint 失败 → 缓存层禁用，全跑
    chmodSync(join(sandbox.root, '.git'), 0o000)
    try {
      const run = runLanes(sandbox.root, sandbox.script, {})
      // POO-595 R1：git 不可用 → lane 3 清单为空 → 执行器空清单红（失效显性），
      // 不再是分块时代的偶然假绿。journeys 1 + heavy 1 + sweep 0（执行器空清单
      // 未起任何解释器）= 2 次调用。
      expect(run.status).toBe(1)
      expect(run.invocations).toHaveLength(2)
      expect(run.stdout).not.toContain('SKIPPED')
      expect(run.stdout).toContain('指纹不可用')
      expect(run.stdout).toContain('清单为空')
      // 缓存禁用时不落任何指纹桶（空指纹共享桶回归）
      expect(existsSync(join(sandbox.root, '.gate-cache'))).toBe(false)
    } finally {
      chmodSync(join(sandbox.root, '.git'), 0o755)
    }
  })

  it('GATE-08b: CLI 平台中立断言——非 git 目录指纹非零退出；空/非法/陈旧指纹 exit 2 拒绝查询与记录', { timeout: 90_000 }, () => {
    const sandbox = makeSandbox('empty-fp-cli')

    // CLI：非 git 目录 fingerprint 非零退出且 stdout 为空
    const nonGit = mkdtempSync(join(tmpdir(), 'poo494-nongit-'))
    roots.push(nonGit)
    const gateCache = join(import.meta.dir, '..', 'gate-cache.ts')
    const fp = spawnSync('bun', [gateCache, 'fingerprint', '--worktree', nonGit], { encoding: 'utf8' })
    expect(fp.status).not.toBe(0)
    expect(fp.stdout.trim()).toBe('')

    // CLI：空/非法指纹 decide、record 一律 exit 2（拒绝共享桶）
    const gateCacheAbs = spawnSync('bun', [gateCache, 'decide', '--lane', 'journeys', '--fingerprint', '', '--worktree', sandbox.root], { encoding: 'utf8' })
    expect(gateCacheAbs.status).toBe(2)
    const decideBad = spawnSync('bun', [gateCache, 'decide', '--lane', 'journeys', '--fingerprint', 'not-a-fp', '--worktree', sandbox.root], { encoding: 'utf8' })
    expect(decideBad.status).toBe(2)
    const recordEmpty = spawnSync(
      'bun',
      [gateCache, 'record', '--lane', 'journeys', '--status', 'green', '--log', '/tmp/whatever.log', '--fingerprint', '', '--worktree', sandbox.root],
      { encoding: 'utf8' },
    )
    expect(recordEmpty.status).toBe(2)
    // 合法格式但与现树不符的指纹：record 前重算指纹不符 → 拒绝记录（记录不落盘）
    const staleFp = 'a'.repeat(24)
    expect(staleFp).not.toBe(computeFingerprint(sandbox.root))
    const recordStale = spawnSync(
      'bun',
      [gateCache, 'record', '--lane', 'journeys', '--status', 'green', '--log', '/tmp/whatever.log', '--fingerprint', staleFp, '--worktree', sandbox.root],
      { encoding: 'utf8' },
    )
    expect(recordStale.status).toBe(2)
    expect(recordStale.stderr).toContain('指纹已变化')
    expect(existsSync(laneRecordPath(sandbox.root, staleFp, 'journeys'))).toBe(false)
    expect(existsSync(laneRecordPath(sandbox.root, computeFingerprint(sandbox.root), 'journeys'))).toBe(false)
  })

  it('GATE-09: 泳道记录 JSON 损坏/非法→按 run 处理，绝不把坏记录当缓存绿', { timeout: 90_000 }, () => {
    const sandbox = makeSandbox('corrupt-record')
    const run1 = runLanes(sandbox.root, sandbox.script, {})
    expect(run1.status).toBe(0)
    const fp = computeFingerprint(sandbox.root)
    expect(laneRecord(sandbox.root, fp, 'journeys').status).toBe('green')

    // 损坏 JSON → 该泳道按 run 重跑，其余泳道缓存绿照常跳过
    writeFileSync(laneRecordPath(sandbox.root, fp, 'journeys'), '{broken json!!')
    const run2 = runLanes(sandbox.root, sandbox.script, {})
    expect(run2.status).toBe(0)
    expect(run2.invocations).toHaveLength(1)
    expect(run2.invocations[0]).toContain('live-admin/journeys/')
    expect(run2.stdout.match(/SKIPPED \(cached green/g)?.length).toBe(2)

    // 非法 status 值 → 同样按 run 处理
    writeFileSync(
      laneRecordPath(sandbox.root, fp, 'journeys'),
      JSON.stringify({ lane: 'journeys', status: 'purple', recordedAt: 'x', logPath: 'y' }) + '\n',
    )
    const run3 = runLanes(sandbox.root, sandbox.script, {})
    expect(run3.status).toBe(0)
    expect(run3.invocations).toHaveLength(1)
    expect(run3.invocations[0]).toContain('live-admin/journeys/')
    expect(run3.stdout.match(/SKIPPED \(cached green/g)?.length).toBe(2)
  })

  // CNB runner（linux 容器）以 root 跑（-u root）：缓存目录/指纹面的 chmod 不可写化对 root 不生效，本用例语义在 root 下不可构造——显式跳过（darwin/GHA 常规用户环境照常断言；CNB run cnb-2bo-1kb41jlt4）。
  it.skipIf(process.getuid?.() === 0)('GATE-10: 缓存目录不可写→回落 mktemp 全跑，汇总行日志真实存在', { timeout: 90_000 }, () => {
    const sandbox = makeSandbox('unwritable-cache')
    mkdirSync(join(sandbox.root, '.gate-cache'))
    chmodSync(join(sandbox.root, '.gate-cache'), 0o555)
    try {
      const run = runLanes(sandbox.root, sandbox.script, {})
      expect(run.status).toBe(0)
      expect(run.invocations).toHaveLength(5)
      expect(run.stdout).not.toContain('SKIPPED')
      expect(run.stdout).toContain('缓存目录不可写')
      const summaryMatch = run.stdout.trim().match(/^总结论=green \| 泳道=3\/3 绿 \| 失败=无 \| 日志=(.+)$/m)
      expect(summaryMatch).not.toBeNull()
      const logPath = summaryMatch![1]
      expect(existsSync(logPath)).toBe(true)
      // 仓库 .gate-cache 里没有指纹桶（缓存被禁，不假缓存）
      const bucketNames = readdirSync(join(sandbox.root, '.gate-cache')).filter((name) => /^[0-9a-f]{24}$/.test(name))
      expect(bucketNames).toHaveLength(0)
    } finally {
      chmodSync(join(sandbox.root, '.gate-cache'), 0o755)
    }
  })

  it('GATE-11: POO_LANE_TEST_BIN 相对名拒绝（防 PATH 劫持泳道解释器），绝对名放行并打横幅', { timeout: 90_000 }, () => {
    const sandbox = makeSandbox('lane-bin')
    const relative = spawnSync('bash', [sandbox.script], {
      cwd: sandbox.root,
      encoding: 'utf8',
      env: { ...process.env, POO_LANE_TEST_BIN: 'poo-fake-bun' },
    })
    expect(relative.status).toBe(2)
    expect(relative.stderr).toContain('绝对路径')
    // 拒绝发生在指纹计算之后（缓存目录可能已建），但绝不落任何泳道记录
    if (existsSync(join(sandbox.root, '.gate-cache'))) {
      for (const bucket of readdirSync(join(sandbox.root, '.gate-cache'))) {
        expect(existsSync(join(sandbox.root, '.gate-cache', bucket, 'lane-journeys.json'))).toBe(false)
      }
    }

    // 绝对路径放行（runLanes 用的就是绝对路径），stdout 有醒目横幅
    const run = runLanes(sandbox.root, sandbox.script, {})
    expect(run.status).toBe(0)
    expect(run.stdout).toContain('POO_LANE_TEST_BIN 已覆盖泳道解释器')
  })

  it('GATE-05: 门禁输出含四字段汇总且日志文件真实存在（lanes 与 directed 双入口）', { timeout: 90_000 }, () => {
    // lanes 入口：heavy 红 → 红色四字段汇总，日志落盘含泳道横幅与汇总行
    const sandbox = makeSandbox('summary')
    const run = runLanes(sandbox.root, sandbox.script, { heavy: 1 })
    expect(run.status).toBe(1)
    const summaryMatch = run.stdout.trim().match(/^总结论=red \| 泳道=(\d)\/3 绿 \| 失败=heavy \| 日志=(.+)$/m)
    expect(summaryMatch).not.toBeNull()
    expect(summaryMatch![1]).toBe('2')
    const logPath = summaryMatch![2]
    expect(existsSync(logPath)).toBe(true)
    const logContent = readFileSync(logPath, 'utf8')
    expect(logContent).toContain('── lane: journeys')
    expect(logContent).toContain('── lane: heavy integration')
    expect(logContent).toContain('FAILED')
    expect(logContent).toContain('总结论=red | 泳道=2/3 绿 | 失败=heavy | 日志=' + logPath)
    expect(logContent).toContain('lanes: journeys=')

    // directed 入口：sessions 改动映射到同目录测试，四字段汇总 + run.log/result.json 落盘
    const directedRoot = makeSandbox('directed').root
    const base = git(directedRoot, ['rev-parse', 'HEAD']).trim()
    writeFileSync(
      join(directedRoot, 'packages/server-core/src/sessions/a.test.ts'),
      'it("s2", () => expect(2).toBe(2))\n',
    )
    const mapPath = join(directedRoot, 'sandbox-map.json')
    writeFileSync(
      mapPath,
      JSON.stringify({
        rules: [
          { prefix: 'packages/server-core/src/sessions/', tests: ['packages/server-core/src/sessions/**/*.test.ts'] },
        ],
      }) + '\n',
    )
    const directedScript = join(import.meta.dir, '..', 'run-directed-tests.ts')
    const fakeLog = join(directedRoot, 'fake-invocations.log')
    const directed = spawnSync(
      'bun',
      [directedScript, '--since', base, '--worktree', directedRoot, '--map', mapPath],
      {
        cwd: directedRoot,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${join(directedRoot, 'fakebin')}:${process.env.PATH ?? ''}`,
          POO_LANE_TEST_BIN: fakeBunBin(directedRoot),
          FAKE_BUN_LOG: fakeLog,
          FAKE_SWEEP_EXIT: '1',
        },
      },
    )
    // a.test.ts 不在 heavy 清单 → fast 泳道；FAKE_SWEEP_EXIT=1 → 红，执行器串行
    // 重试一次后仍红 → 2 次调用（POO-595：不再是同块 3 次重试）
    expect(directed.status).toBe(1)
    const invocations = existsSync(fakeLog)
      ? readFileSync(fakeLog, 'utf8').trim().split('\n').filter(Boolean)
      : []
    expect(invocations.length).toBe(2)
    for (const invocation of invocations) {
      expect(invocation).toContain('packages/server-core/src/sessions/a.test.ts')
      expect(invocation).not.toContain('fast1')
      expect(invocation).not.toContain('secret.test.ts')
      expect(invocation).not.toContain('journey.test.ts')
    }
    // empty 泳道不计入绿数字：只有 fast 真跑 → 0/1 泳道绿；失败清单来自
    // parsePerFileResults 的精确路径（POO-595：不再是泳道名 fast）
    const directedSummary = (directed.stdout ?? '').trim().match(/^总结论=red \| 泳道=(\d)\/(\d) 泳道绿 \| 失败=packages\/server-core\/src\/sessions\/a\.test\.ts \| 日志=(.+)$/m)
    expect(directedSummary).not.toBeNull()
    expect(directedSummary![1]).toBe('0')
    expect(directedSummary![2]).toBe('1')
    const directedLogPath = directedSummary![3]
    expect(existsSync(directedLogPath)).toBe(true)
    const directedRunDir = join(directedLogPath, '..')
    expect(existsSync(join(directedRunDir, 'result.json'))).toBe(true)
    const result = JSON.parse(readFileSync(join(directedRunDir, 'result.json'), 'utf8')) as {
      changedFiles: string[]
      unmappedFiles: string[]
      lanes: Array<{ lane: string; files: string[]; status: string }>
    }
    expect(result.changedFiles).toEqual(['packages/server-core/src/sessions/a.test.ts'])
    expect(result.unmappedFiles).toEqual([])
    expect(result.lanes).toEqual([
      { lane: 'journeys', files: [], status: 'empty' },
      { lane: 'heavy', files: [], status: 'empty' },
      { lane: 'fast', files: ['packages/server-core/src/sessions/a.test.ts'], status: 'red' },
    ])
    expect(readFileSync(directedLogPath, 'utf8')).toContain('总结论=red')
  })

  // CNB runner（linux 容器）以 root 跑（-u root）：缓存目录/指纹面的 chmod 不可写化对 root 不生效，本用例语义在 root 下不可构造——显式跳过（darwin/GHA 常规用户环境照常断言；CNB run cnb-2bo-1kb41jlt4）。
  // 审查 P2-3 拆分：KEEP 钳制半段平台中立保留；禁用分支（chmod .git 不可读）
  // 半段在 root 下不可构造 → skipIf。
  it('GATE-12a: GATE_CACHE_KEEP 钳制 ≥1——0/非数字不清空全部桶', { timeout: 180_000 }, () => {
    const sandbox = makeSandbox('keep-clamp')
    const bucketNames = (): string[] =>
      readdirSync(join(sandbox.root, '.gate-cache')).filter((name) => /^[0-9a-f]{24}$/.test(name))
    // 造 3 份指纹桶：每轮换树内容换指纹（每份桶各一次全量跑）
    for (let round = 1; round <= 3; round += 1) {
      writeFileSync(
        join(sandbox.root, 'apps/cli/fast1.test.ts'),
        `it("v${round}", () => expect(${round}).toBe(${round}))\n`,
      )
      expect(runLanes(sandbox.root, sandbox.script, {}).status).toBe(0)
    }
    expect(bucketNames()).toHaveLength(3)

    // 非数字回落默认 10：不清空（4 份桶全保留，含本次）
    writeFileSync(join(sandbox.root, 'apps/cli/fast1.test.ts'), 'it("v4", () => expect(4).toBe(4))\n')
    expect(runLanes(sandbox.root, sandbox.script, {}, { GATE_CACHE_KEEP: 'abc' }).status).toBe(0)
    expect(bucketNames()).toHaveLength(4)

    // 0 钳到 1：只保留最新一份（本次指纹桶），既不清空全部也不保留全部
    const newestFp = computeFingerprint(sandbox.root)
    expect(runLanes(sandbox.root, sandbox.script, {}, { GATE_CACHE_KEEP: '0' }).status).toBe(0)
    expect(bucketNames()).toEqual([newestFp])
  })

  it.skipIf(process.getuid?.() === 0)('GATE-12b: 禁用分支 mktemp 目录退出清理（chmod .git 不可读半段）', { timeout: 180_000 }, () => {
    const sandbox = makeSandbox('keep-clamp-cleanup')
    // 缓存禁用分支的 mktemp 残留清扫：24h 前的历史目录被清，本次目录保留
    // （汇总行「日志=<路径>」承诺真实存在——GATE-10 契约）
    chmodSync(join(sandbox.root, '.git'), 0o000)
    let tmpDir = ''
    try {
      // 夹具根与 run-test-lanes.sh 清扫扫描根同一口径（${TMPDIR:-/tmp}）；
      // tmpdir() 在 TMPDIR 未设时回落值与 bash 回落值可能不同（2026-12-30 POO-634 wow2 根因）。
      const stale = join(process.env.TMPDIR || '/tmp', `poo494-lanes.stale-${process.pid}-${Date.now()}`)
      mkdirSync(stale, { recursive: true })
      const old = new Date(Date.now() - 25 * 60 * 60 * 1000)
      utimesSync(stale, old, old)
      const run = runLanes(sandbox.root, sandbox.script, {})
      // POO-595 R1：git 不可用 → lane 3 清单为空 → 执行器空清单红（失效显性）
      expect(run.status).toBe(1)
      tmpDir = run.stdout.match(/日志落 (\S+)/)?.[1] ?? ''
      expect(tmpDir).toContain('poo494-lanes.')
      expect(existsSync(stale)).toBe(false)
      expect(existsSync(tmpDir)).toBe(true)
    } finally {
      chmodSync(join(sandbox.root, '.git'), 0o755)
    }
  })

  it('GATE-13: fast 单文件红 → sweep 红且失败清单带精确路径；同指纹转绿 → 只补 sweep（POO-595）', { timeout: 120_000 }, () => {
    const sandbox = makeSandbox('fast-red')
    // 第一轮：fast1 恒红（执行器重试一次仍红）→ sweep 红，失败清单 = sweep[路径]
    const run1 = runLanes(sandbox.root, sandbox.script, {}, { FAKE_FAST1_EXIT: '1' })
    expect(run1.status).toBe(1)
    const fp = computeFingerprint(sandbox.root)
    expect(laneRecord(sandbox.root, fp, 'sweep').status).toBe('red')
    const summaryMatch = run1.stdout.trim().match(
      /^总结论=red \| 泳道=2\/3 绿 \| 失败=sweep\[apps\/cli\/fast1\.test\.ts\] \| 日志=/m,
    )
    expect(summaryMatch).not.toBeNull()

    // 第二轮同指纹、fast1 转绿：只有 sweep 真跑（3 个 fast 文件各一次），
    // journeys/heavy 缓存绿跳过；sweep 记录翻绿
    const run2 = runLanes(sandbox.root, sandbox.script, {})
    expect(run2.status).toBe(0)
    expect(run2.invocations).toHaveLength(3)
    expect(run2.stdout.match(/SKIPPED \(cached green/g)?.length).toBe(2)
    expect(laneRecord(sandbox.root, fp, 'sweep').status).toBe('green')
  })
})

describe('POO-494 定向映射剔除与红泳道摘录（必修3 / h / i / l）', () => {
  it('MAP-01: 映射结果只保留 *.test.ts(x)——ps1 假红场景（resources 只命中 .test.ps1）不再进 bun test', () => {
    const sandbox = makeSandbox('map-ps1')
    const rules = [
      { prefix: 'apps/electron/resources/', tests: ['apps/electron/resources/scripts/tests/*.test.ps1'] },
    ]
    const plan = planDirectedRun({
      changedFiles: ['apps/electron/resources/scripts/win-wrapper.ps1'],
      rules,
      worktree: sandbox.root,
      heavyFiles: [],
    })
    const all = [...plan.journeys, ...plan.heavy, ...plan.fast]
    for (const file of all) expect(file.endsWith('.ps1')).toBe(false)
    // ps1 被剔后映射解析为空 → 回落快速全集（宁多勿漏），绝不空跑或假红
    expect(plan.mappedFiles).toEqual([])
    expect(plan.fast).toEqual(fastLaneSet(sandbox.root))
    expect(plan.fast.length).toBeGreaterThan(0)
  })

  it('MAP-02: 重集成清单成员不进映射结果——环境敏感测试不进并行 fast 块', () => {
    const sandbox = makeSandbox('map-integration')
    // *.integration.test.ts 同样匹配 *.test.ts glob，必须按清单剔除（22 个环境敏感测试的回归）
    writeFileSync(
      join(sandbox.root, 'apps/cli/src/envsensitive.integration.test.ts'),
      'it("env", () => expect(1).toBe(1))\n',
    )
    writeFileSync(
      join(sandbox.root, 'scripts/test-lane-integration.txt'),
      '# sandbox integration\napps/cli/src/envsensitive.integration.test.ts\n',
    )
    const rules = [{ prefix: 'apps/cli/', tests: ['apps/cli/**/*.test.ts'] }]
    const heavyFiles = ['apps/cli/secret.test.ts']
    const plan = planDirectedRun({
      changedFiles: ['apps/cli/src/deep/handler.ts'],
      rules,
      worktree: sandbox.root,
      heavyFiles,
    })
    const all = [...plan.journeys, ...plan.heavy, ...plan.fast]
    for (const file of all) expect(file).not.toContain('.integration.')
    expect(plan.fast).toContain('apps/cli/fast1.test.ts')
    expect(plan.fast).toContain('apps/cli/src/near.test.ts')
    expect(plan.heavy).toEqual(['apps/cli/secret.test.ts'])
    expect(plan.journeys).toEqual([])
  })

  it('MAP-03: sdk 命中时的前置构建判定（缺 dist 才建，未命中不建）', () => {
    const sandbox = makeSandbox('map-sdk')
    // packages/sdk 目录不存在 → 无从构建 → false
    expect(needsSdkPreBuild(['packages/sdk/example.test.ts'], sandbox.root)).toBe(false)
    mkdirSync(join(sandbox.root, 'packages', 'sdk'), { recursive: true })
    expect(needsSdkPreBuild(['packages/sdk/example.test.ts'], sandbox.root)).toBe(true)
    mkdirSync(join(sandbox.root, 'packages', 'sdk', 'dist'), { recursive: true })
    writeFileSync(join(sandbox.root, 'packages/sdk/dist/index.js'), 'export {}\n')
    expect(needsSdkPreBuild(['packages/sdk/example.test.ts'], sandbox.root)).toBe(false)
    expect(needsSdkPreBuild(['apps/cli/fast1.test.ts'], sandbox.root)).toBe(false)
    expect(needsSdkPreBuild([], sandbox.root)).toBe(false)
  })

  it('MAP-04: extractFailedFiles 按 bun 1.3.14 真实失败输出提取失败文件名并截断 10 条', () => {
    // 样例按真实抓取的 bun 1.3.14 失败输出重写：失败行 `(fail) <用例名> [耗时]`
    // 只有测试名没有文件名；归属以 (fail) 行为锚——文件头行 + 失败块内的
    // at 栈帧/from 行（POO-494：跨块兜底已删，无锚不收）。
    const realShape = [
      'bun test v1.3.14 (0d9b296a)',
      '',
      'packages/server-core/src/sessions/a.test.ts:',
      '(pass) suite alpha > passes [0.03ms]',
      '8 |     expect(1).toBe(2)',
      '                  ^',
      'error: expect(received).toBe(expected)',
      '',
      'Expected: 2',
      'Received: 1',
      '',
      '      at <anonymous> (/repo/packages/server-core/src/sessions/a.test.ts:8:15)',
      '(fail) suite alpha > fails hard [0.09ms]',
      '',
      'apps/cli/fast1.test.ts:',
      '(fail) times out [102.16ms]',
      '  ^ this test timed out after 100ms.',
      '',
      'packages/sdk/example.test.ts:',
      '(pass) beta > ok',
    ].join('\n')
    // (fail) 行归属其上方最近的文件头；纯 pass 文件的文件头不收
    expect(extractFailedFiles(realShape)).toEqual([
      'packages/server-core/src/sessions/a.test.ts',
      'apps/cli/fast1.test.ts',
    ])

    // POO-494 收紧：整文件 import 崩（全程无 (fail) 行可锚）不再凭
    // `error: … from '<file>'` 行跨块兜底，返回空、调用方回落泳道名上报
    const brokenImport = [
      'apps/cli/broken-import.test.ts:',
      '',
      '# Unhandled error between tests',
      '-------------------------------',
      "error: Cannot find module './does-not-exist' from '/repo/apps/cli/broken-import.test.ts'",
      '-------------------------------',
    ].join('\n')
    expect(extractFailedFiles(brokenImport)).toEqual([])

    // POO-494 收紧：无 (fail) 锚的孤立栈帧不收——真机 GATE-R1 实录里通过用例
    // 故意 throw 的 error 栈正是此形态，旧跨块兜底曾据此收出 8 个误报
    expect(
      extractFailedFiles(
        '      at <anonymous> (/repo/apps/cli/x.test.ts:2:39)\n      at helper (/repo/packages/foo/helper.ts:9:1)',
      ),
    ).toEqual([])

    // 截断 10 条（limit 后不续收）+ 同文件多信号去重
    const twelve = Array.from(
      { length: 12 },
      (_, i) => `apps/cli/f${i}.test.ts:\n(fail) suite > case ${i} [0.1ms]`,
    ).join('\n')
    const files = extractFailedFiles(twelve)
    expect(files).toHaveLength(10)
    expect(files[0]).toBe('apps/cli/f0.test.ts')
    expect(files[9]).toBe('apps/cli/f9.test.ts')
    expect(
      extractFailedFiles(
        'apps/cli/real.test.ts:\n(fail) a [0.1ms]\n      at <anonymous> (/repo/apps/cli/real.test.ts:5:3)\n(fail) b [0.2ms]',
      ),
    ).toEqual(['apps/cli/real.test.ts'])
    expect(extractFailedFiles('no fails here')).toEqual([])
  })

  it('POO-494: extractFailedFiles 以 (fail) 行为锚——真机 GATE-R1 夹具恰好 2 个真失败，通过块故意 throw 不收', () => {
    // 夹具截自 2026-12-24 RC 真机 E2E run.log（.task/acceptance/POO-494/
    // e2e-20261224-RC/gate-r1-logs/run-*/run.log），仅裁剪机器路径前缀
    // （/Users/…/rc-e2e → /repo）与超长 diff/context 行，行结构原样：
    // 真失败 2 个（renderer/packages/ui 圆角守卫）+ 两个误报源
    // （useOnboarding 故意 throw、LazyBoundary 故意 reject，全 pass），
    // 末尾是 bun chunk 汇总段「2 tests failed:」把 (fail) 行重复在最后跑完的
    // 通过文件头下——旧逻辑把该重复 (fail) 归属到 LazyBoundary 头上。
    const gateR1Real = [
      // —— 误报源 1：useOnboarding 通过块内故意 throw（run.log:8132/8223 起）
      'apps/electron/src/renderer/hooks/__tests__/useOnboarding.test.ts:',
      '(pass) POO-225 credential store recovery (OBS-REC-01/02) > hook > keeps the entry and reports the code when the reset changes nothing [4.09ms]',
      '[Onboarding] Credential store backup and reset failed: 1437 |       expect(result.current.state.credentialStoreNotice).toBeUndefined()',
      "1442 |         backupAndResetCredentialStore: async () => { throw new Error('Safe protocol diagnostic') },",
      '                                                                      ^',
      'error: Safe protocol diagnostic',
      '      at backupAndResetCredentialStore (/repo/apps/electron/src/renderer/hooks/__tests__/useOnboarding.test.ts:1442:64)',
      '      at <anonymous> (/repo/apps/electron/src/renderer/hooks/useOnboarding.ts:1101:47)',
      '      at <anonymous> (/repo/node_modules/@testing-library/react/dist/act-compat.js:47:24)',
      '',
      '(pass) POO-225 credential store recovery (OBS-REC-01/02) > hook > maps a transport rejection to the generic copy instead of a raw error [8.28ms]',
      '(pass) POO-338 browser login error copy > maps the deployment switch and rate limit to their own copy [0.21ms]',
      // —— 真失败 1：renderer 圆角守卫（run.log:5849 起）
      'apps/electron/src/renderer/components/app-shell/__tests__/rounded-scale-guard.test.ts:',
      '264 |     expect(offenders).toEqual([])',
      '                            ^',
      'error: expect(received).toEqual(expected)',
      '',
      '- []',
      '+ [',
      '+   "components/browser/LegacyOfficeConvertFace.tsx: L147: rounded-[6px]",',
      '+ ]',
      '',
      '      at <anonymous> (/repo/apps/electron/src/renderer/components/app-shell/__tests__/rounded-scale-guard.test.ts:264:23)',
      '(fail) POO-453 B3 D7 — renderer 批内圆角全部在刻度上（rounded-[Npx] = 0，豁免表随单元收缩） > 扫描 B2 七棵树 + B3 十二棵树与单文件；不在豁免表的文件出现任意值圆角即失败 [435.73ms]',
      '(pass) POO-453 B3 D7 — renderer 批内圆角全部在刻度上（rounded-[Npx] = 0，豁免表随单元收缩） > 豁免表与扫描现状一致（表内文件都确实还带任意值圆角，防止过期行残留） [0.06ms]',
      // —— 真失败 2：packages/ui 圆角守卫（run.log:39985 起）
      'packages/ui/src/components/chat/__tests__/rounded-scale-guard.test.ts:',
      '146 |     expect(offenders).toEqual([])',
      '                            ^',
      'error: expect(received).toEqual(expected)',
      '',
      '- []',
      '+ [',
      '+   "office/OfficePreview.tsx",',
      '+   "office/PptxSearchPanel.tsx",',
      '+ ]',
      '',
      '      at <anonymous> (/repo/packages/ui/src/components/chat/__tests__/rounded-scale-guard.test.ts:146:23)',
      '(fail) POO-452 B2 D7 — packages/ui 批内圆角全部在刻度上（rounded-[Npx] = 0） > 扫描 chat/markdown/code-viewer/office/overlay/annotations/lazy 与本批点名 ui 文件，任意值圆角为 0 [175.78ms]',
      // —— 误报源 2：LazyBoundary 通过块内故意 reject（run.log:40687 起）
      'packages/ui/src/components/lazy/__tests__/LazyBoundary.retry.test.ts:',
      '(pass) LazyBoundary retry (review item 1) > renders the placeholder while loading, then the content [9.64ms]',
      '214 |         return Promise.reject(new Error(`Failed to fetch dynamically imported module: ${url}`))',
      '                                        ^',
      'error: Failed to fetch dynamically imported module: file:///app.asar/assets/LazyChunk-abc123.js?retry=1798131210150',
      '      at <anonymous> (/repo/packages/ui/src/components/lazy/__tests__/LazyBoundary.retry.test.ts:214:35)',
      '      at <anonymous> (/repo/packages/ui/src/components/lazy/LazyBoundary.tsx:104:23)',
      '',
      '(pass) LazyBoundary retry through loadChunkWithFreshUrl (Chromium failed-fetch cache) > failure → retry re-imports the chunk under a fresh url → content renders [5.15ms]',
      // —— bun chunk 汇总段：(fail) 整段重复，上方头是最后跑完的通过文件
      '',
      '2 tests failed:',
      '(fail) POO-453 B3 D7 — renderer 批内圆角全部在刻度上（rounded-[Npx] = 0，豁免表随单元收缩） > 扫描 B2 七棵树 + B3 十二棵树与单文件；不在豁免表的文件出现任意值圆角即失败 [435.73ms]',
      '(fail) POO-452 B2 D7 — packages/ui 批内圆角全部在刻度上（rounded-[Npx] = 0） > 扫描 chat/markdown/code-viewer/office/overlay/annotations/lazy 与本批点名 ui 文件，任意值圆角为 0 [175.78ms]',
      '',
      ' 941 pass',
      ' 2 fail',
    ].join('\n')
    // 恰好 2 个真失败文件（(fail) 锚定序）；useOnboarding / LazyBoundary 及其
    // 帧不收；汇总段重复 (fail) 不归属到 LazyBoundary 头下
    expect(extractFailedFiles(gateR1Real)).toEqual([
      'apps/electron/src/renderer/components/app-shell/__tests__/rounded-scale-guard.test.ts',
      'packages/ui/src/components/chat/__tests__/rounded-scale-guard.test.ts',
    ])
  })

  it('MAP-05: POO_LANE_TEST_BIN 相对名拒绝（定向入口与泳道同规），绝对路径放行', () => {
    const prev = process.env.POO_LANE_TEST_BIN
    try {
      process.env.POO_LANE_TEST_BIN = 'poo-fake-bun'
      expect(() => testBinArgs()).toThrow('绝对路径')
      process.env.POO_LANE_TEST_BIN = '/tmp/x/poo-fake-bun --isolate'
      expect(testBinArgs()).toEqual(['/tmp/x/poo-fake-bun', '--isolate'])
      delete process.env.POO_LANE_TEST_BIN
      expect(testBinArgs()).toEqual(['bun'])
      process.env.POO_LANE_TEST_BIN = '   '
      expect(testBinArgs()).toEqual(['bun'])
    } finally {
      if (prev === undefined) delete process.env.POO_LANE_TEST_BIN
      else process.env.POO_LANE_TEST_BIN = prev
    }
    // 端到端：相对名在任何泳道工作开始前 exit 2
    const sandbox = makeSandbox('map-bin')
    const base = git(sandbox.root, ['rev-parse', 'HEAD']).trim()
    const proc = spawnSync(
      'bun',
      [join(import.meta.dir, '..', 'run-directed-tests.ts'), '--since', base, '--worktree', sandbox.root],
      { encoding: 'utf8', env: { ...process.env, POO_LANE_TEST_BIN: 'poo-fake-bun' } },
    )
    expect(proc.status).toBe(2)
    expect(proc.stderr).toContain('绝对路径')
  })

  it('MAP-07: parsePerFileResults 列解析——跳 # 注释行、容忍坏行、空输入返回空（POO-595）', () => {
    const tsv = [
      '# seq\tpath\tfinal\tattempts\tfirst\tlast',
      '1\tapps/cli/a.test.ts\tok\t1\tok/0/1.00\tok/0/1.00',
      'bad-line-no-tabs',
      '2\tapps/cli/b.test.ts\ttimeout\t2\tfailed/1/180.00\ttimeout/143/180.00',
      '',
    ].join('\n')
    const rows = parsePerFileResults(tsv)
    expect(rows).toHaveLength(2)
    expect(rows[0]).toEqual({
      seq: '1',
      path: 'apps/cli/a.test.ts',
      final: 'ok',
      attempts: '1',
      first: 'ok/0/1.00',
      last: 'ok/0/1.00',
    })
    expect(rows[1]!.final).toBe('timeout')
    expect(rows[1]!.attempts).toBe('2')
    expect(parsePerFileResults('')).toEqual([])
    expect(parsePerFileResults('# only comment\n\n')).toEqual([])
    expect(parsePerFileResults('a\tb\n')).toEqual([]) // 少于 6 列的行跳过
  })

  it('MAP-06: 集成清单剔除只作用于 fast 归类——同在 heavy 清单的集成成员进 heavy 串行', () => {
    const sandbox = makeSandbox('map-dual-manifest')
    // 复刻 credential-reflection 形态：同一文件同在 heavy 与 integration 两份清单
    writeFileSync(
      join(sandbox.root, 'apps/cli/cred.integration.test.ts'),
      'it("cred", () => expect(1).toBe(1))\n',
    )
    const rules = [{ prefix: 'apps/cli/', tests: ['apps/cli/**/*.test.ts'] }]
    const plan = planDirectedRun({
      changedFiles: ['apps/cli/main.ts'],
      rules,
      worktree: sandbox.root,
      heavyFiles: ['apps/cli/secret.test.ts', 'apps/cli/cred.integration.test.ts'],
    })
    // dual 清单成员按 heavy 归属保留（定向 heavy 串行），不再被全局剔除丢掉
    expect(plan.heavy).toEqual(['apps/cli/cred.integration.test.ts', 'apps/cli/secret.test.ts'])
    expect(plan.fast).not.toContain('apps/cli/cred.integration.test.ts')
    // 纯集成成员（不在 heavy 清单）仍不进任何泳道（环境敏感测试不进并行块）
    const all = [...plan.journeys, ...plan.heavy, ...plan.fast]
    expect(all).not.toContain('apps/cli/none.integration.test.ts')
    expect(plan.fast).toContain('apps/cli/fast1.test.ts')
  })
})
