import { afterEach, describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  computeFingerprint,
  computeFingerprintFromParts,
  readLaneRecord,
} from '../gate-cache.ts'
import {
  fastLaneSet,
  loadLaneMap,
  planDirectedRun,
  resolveMappedTests,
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
  '  *) exit "${FAKE_SWEEP_EXIT:-0}" ;;',
  'esac',
  '',
].join('\n')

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
  for (const file of ['run-test-lanes.sh', 'gate-cache.ts', 'gate-summary.ts']) {
    copyFileSync(join(repoScripts, file), join(scripts, file))
  }
  mkdirSync(join(root, 'apps', 'electron', 'e2e', 'live-admin', 'journeys'), { recursive: true })
  mkdirSync(join(root, 'apps', 'cli', 'src'), { recursive: true })
  mkdirSync(join(root, 'packages', 'server-core', 'src', 'sessions'), { recursive: true })
  writeFileSync(join(root, 'apps/electron/e2e/live-admin/journeys/journey.test.ts'), 'it("j", () => expect(1).toBe(1))\n')
  writeFileSync(join(root, 'apps/cli/secret.test.ts'), 'it("h", () => expect(1).toBe(1))\n')
  writeFileSync(join(root, 'apps/cli/fast1.test.ts'), 'it("f", () => expect(1).toBe(1))\n')
  writeFileSync(join(root, 'apps/cli/src/near.test.ts'), 'it("n", () => expect(1).toBe(1))\n')
  writeFileSync(join(root, 'packages/server-core/src/sessions/a.test.ts'), 'it("s", () => expect(1).toBe(1))\n')
  writeFileSync(join(root, 'bun.lock'), 'lock-v1\n')
  // 测试脚手架不入改动清单：directed 的 untracked 扫描按 .gitignore 排除
  writeFileSync(join(root, '.gitignore'), '.gate-cache/\nsandbox-map.json\nfake-invocations.log\nfakebin/\n')
  writeFileSync(join(scripts, 'test-lane-heavy.txt'), '# sandbox heavy\napps/cli/secret.test.ts\n')
  writeFileSync(join(scripts, 'test-lane-integration.txt'), '# sandbox integration\napps/cli/none.integration.test.ts\n')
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

function runLanes(root: string, script: string, exits: { journeys?: number; heavy?: number; sweep?: number }): LanesRunResult {
  const fakeLog = join(root, 'fake-invocations.log')
  rmSync(fakeLog, { force: true })
  const res = spawnSync('bash', [script], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${join(root, 'fakebin')}:${process.env.PATH ?? ''}`,
      POO_LANE_TEST_BIN: 'poo-fake-bun',
      FAKE_BUN_LOG: fakeLog,
      FAKE_JOURNEYS_EXIT: String(exits.journeys ?? 0),
      FAKE_HEAVY_EXIT: String(exits.heavy ?? 0),
      FAKE_SWEEP_EXIT: String(exits.sweep ?? 0),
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
  it('GATE-01: 指纹稳定性——同内容同指纹，HEAD/工作区状态/bun.lock 任一变化即换指纹', () => {
    const base = { head: 'h1', status: '', lockContent: 'lock' }
    expect(computeFingerprintFromParts(base)).toBe(computeFingerprintFromParts({ ...base }))
    expect(computeFingerprintFromParts(base)).not.toBe(computeFingerprintFromParts({ ...base, head: 'h2' }))
    expect(computeFingerprintFromParts(base)).not.toBe(computeFingerprintFromParts({ ...base, status: ' M f.ts' }))
    expect(computeFingerprintFromParts(base)).not.toBe(computeFingerprintFromParts({ ...base, lockContent: 'lock2' }))

    // 真实临时 git 仓库再验一遍
    const sandbox = makeSandbox('fingerprint')
    const before = computeFingerprint(sandbox.root)
    expect(computeFingerprint(sandbox.root)).toBe(before)
    writeFileSync(join(sandbox.root, 'apps/cli/fast1.test.ts'), 'it("f2", () => expect(2).toBe(2))\n')
    const dirty = computeFingerprint(sandbox.root)
    expect(dirty).not.toBe(before)
    writeFileSync(join(sandbox.root, 'bun.lock'), 'lock-v2\n')
    expect(computeFingerprint(sandbox.root)).not.toBe(dirty)
    git(sandbox.root, ['add', '-A'])
    git(sandbox.root, ['-c', 'user.name=poogate', '-c', 'user.email=poogate@example.com', 'commit', '--no-gpg-sign', '-m', 'bump'])
    expect(computeFingerprint(sandbox.root)).not.toBe(dirty)
    // .gate-cache 出现不改变指纹（缓存层自身不能进指纹）
    mkdirSync(join(sandbox.root, '.gate-cache'), { recursive: true })
    writeFileSync(join(sandbox.root, '.gate-cache', 'noise.txt'), 'noise\n')
    expect(computeFingerprint(sandbox.root)).toBe(computeFingerprint(sandbox.root))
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
    expect(run1.invocations).toHaveLength(3)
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
    expect(run1.invocations).toHaveLength(3)
    const fpBefore = computeFingerprint(sandbox.root)

    // 改动被测树 → 新指纹 → 全量重跑，绝不复用旧指纹的绿缓存
    writeFileSync(join(sandbox.root, 'apps/cli/fast1.test.ts'), 'it("f2", () => expect(2).toBe(2))\n')
    const fpAfter = computeFingerprint(sandbox.root)
    expect(fpAfter).not.toBe(fpBefore)

    const run2 = runLanes(sandbox.root, sandbox.script, {})
    expect(run2.status).toBe(0)
    expect(run2.invocations).toHaveLength(3)
    expect(run2.stdout).not.toContain('SKIPPED')
    const newRecords = ['journeys', 'heavy', 'sweep'].map((lane) => laneRecord(sandbox.root, fpAfter, lane))
    for (const record of newRecords) expect(record.status).toBe('green')
  })

  it('GATE-05: 门禁输出含四字段汇总且日志文件真实存在（lanes 与 directed 双入口）', { timeout: 60_000 }, () => {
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
          POO_LANE_TEST_BIN: 'poo-fake-bun',
          FAKE_BUN_LOG: fakeLog,
          FAKE_SWEEP_EXIT: '1',
        },
      },
    )
    // a.test.ts 不在 heavy 清单 → fast 泳道；FAKE_SWEEP_EXIT=1 → 红（3 次重试同块）
    expect(directed.status).toBe(1)
    const invocations = existsSync(fakeLog)
      ? readFileSync(fakeLog, 'utf8').trim().split('\n').filter(Boolean)
      : []
    expect(invocations.length).toBe(3)
    for (const invocation of invocations) {
      expect(invocation).toContain('packages/server-core/src/sessions/a.test.ts')
      expect(invocation).not.toContain('fast1')
      expect(invocation).not.toContain('secret.test.ts')
      expect(invocation).not.toContain('journey.test.ts')
    }
    const directedSummary = (directed.stdout ?? '').trim().match(/^总结论=red \| 泳道=(\d)\/3 泳道绿 \| 失败=fast \| 日志=(.+)$/m)
    expect(directedSummary).not.toBeNull()
    expect(directedSummary![1]).toBe('2')
    const directedLogPath = directedSummary![2]
    expect(existsSync(directedLogPath)).toBe(true)
    const directedRunDir = join(directedLogPath, '..')
    expect(existsSync(join(directedRunDir, 'result.json'))).toBe(true)
    const result = JSON.parse(readFileSync(join(directedRunDir, 'result.json'), 'utf8')) as {
      changedFiles: string[]
      unmappedFiles: string[]
      lanes: Array<{ lane: string; status: string }>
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
})
