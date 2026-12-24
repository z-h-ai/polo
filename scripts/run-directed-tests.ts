#!/usr/bin/env bun
/**
 * POO-494 — 定向测试模式（单功能修复的分层门禁入口）。
 *
 * 用法：
 *   bun scripts/run-directed-tests.ts --since <base-ref> [--worktree <dir>]
 *     [--map <映射文件>] [--log-dir <目录>]
 *
 * 流程：--since 取改动文件清单（tracked diff + untracked，排除 .gate-cache）→
 * scripts/test-lane-map.json 前缀映射（最长前缀命中）→ 映射不到的改动默认回落
 * 快速泳道全集（宁多勿漏）→ 按清单归属归类泳道纪律（journeys 目录→串行
 * isolate；heavy 清单→每文件串行 60s；其余→快速泳道分块重试，与
 * run-test-lanes.sh 同参数）→ 跑选中集合，结果 JSON + 全量日志落盘，
 * 末行四字段汇总（总结论 / 泳道绿数 / 失败清单 / 日志路径）。
 *
 * 多卡列车的发布门禁不用本入口——必须一次全量隔离套件（bun run test，铁律，
 * 12-18 v0.78.0 教训）；定向只服务单功能修复的快速回归。
 * POO_LANE_TEST_BIN 仅供测试替换 bun test 解释器。
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { formatGateSummary } from './gate-summary.ts'

export const JOURNEYS_PREFIX = 'apps/electron/e2e/live-admin/journeys/'
export const SDK_PREFIX = 'packages/sdk/'
export const DEFAULT_HEAVY_MANIFEST = 'scripts/test-lane-heavy.txt'
export const DEFAULT_INTEGRATION_MANIFEST = 'scripts/test-lane-integration.txt'
export const DEFAULT_LANE_MAP = join(import.meta.dir, 'test-lane-map.json')
const FAST_CHUNK = 50
const FAST_ATTEMPTS = 3
const JOURNEYS_WATCHDOG_MS = 600_000
const HEAVY_WATCHDOG_MS = 300_000
const FAST_WATCHDOG_MS = 900_000

export type LaneName = 'journeys' | 'heavy' | 'fast'

export interface LaneMapRule {
  prefix: string
  tests: string[]
}

export interface LaneMap {
  rules: LaneMapRule[]
}

export interface DirectedPlan {
  journeys: string[]
  heavy: string[]
  fast: string[]
  mappedFiles: string[]
  unmappedFiles: string[]
}

export function loadLaneMap(path: string): LaneMap {
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<LaneMap>
  if (!Array.isArray(parsed.rules)) throw new Error(`映射文件缺 rules 数组：${path}`)
  for (const rule of parsed.rules) {
    if (typeof rule?.prefix !== 'string' || !Array.isArray(rule.tests)) {
      throw new Error(`映射规则必须含 prefix 与 tests 数组：${JSON.stringify(rule)}`)
    }
  }
  return { rules: parsed.rules }
}

/** 改动清单：tracked diff（工作区 vs 基线）+ untracked（排除 .gate-cache）。 */
export function gitChangedFiles(worktree: string, base: string): string[] {
  const tracked = spawnSync('git', ['diff', '--name-only', base], {
    cwd: worktree,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  if (tracked.error || tracked.status !== 0) {
    throw new Error(`git diff ${base} 失败：${(tracked.stderr ?? '').trim() || '未知错误'}`)
  }
  const others = spawnSync('git', ['ls-files', '--others', '--exclude-standard'], {
    cwd: worktree,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  const untracked = others.status === 0
    ? (others.stdout ?? '').split('\n').filter(Boolean).filter((f) => !f.startsWith('.gate-cache/'))
    : []
  return [...new Set([...(tracked.stdout ?? '').split('\n').filter(Boolean), ...untracked])]
}

/** 最长前缀命中：每个改动文件归属一条规则，取其 tests glob 并集；未命中 → unmapped。 */
export function resolveMappedTests(
  changedFiles: string[],
  rules: LaneMapRule[],
): { patterns: string[]; unmapped: string[] } {
  const patterns = new Set<string>()
  const unmapped: string[] = []
  for (const file of changedFiles) {
    let best: LaneMapRule | undefined
    for (const rule of rules) {
      if (file.startsWith(rule.prefix) && (!best || rule.prefix.length > best.prefix.length)) {
        best = rule
      }
    }
    if (best) {
      for (const pattern of best.tests) patterns.add(pattern)
    } else {
      unmapped.push(file)
    }
  }
  return { patterns: [...patterns].sort(), unmapped: unmapped.sort() }
}

/** 展开测试文件 glob（相对 worktree），排序去重。 */
export function resolveGlobs(patterns: string[], worktree: string): string[] {
  const found = new Set<string>()
  for (const pattern of patterns) {
    const glob = new Bun.Glob(pattern)
    for (const path of glob.scanSync({ cwd: worktree, onlyFiles: true })) {
      found.add(path)
    }
  }
  return [...found].sort()
}

/** 读清单文件（# 注释与空行跳过）。 */
export function manifestEntries(path: string): string[] {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'))
}

/**
 * 快速泳道全集：与 run-test-lanes.sh lane 3 同口径——git ls-files 的 *.test.ts(x)
 * 剔除 journeys 目录、heavy/重集成清单与 sdk（示例测试另有前置构建）。
 */
export function fastLaneSet(worktree: string): string[] {
  const res = spawnSync('git', ['ls-files', '*.test.ts', '*.test.tsx'], {
    cwd: worktree,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  if (res.error || res.status !== 0) {
    throw new Error(`git ls-files 失败：${(res.stderr ?? '').trim() || '未知错误'}`)
  }
  const excluded = new Set([
    ...manifestEntries(join(worktree, DEFAULT_HEAVY_MANIFEST)),
    ...manifestEntries(join(worktree, DEFAULT_INTEGRATION_MANIFEST)),
  ])
  return (res.stdout ?? '')
    .split('\n')
    .filter(Boolean)
    .filter((file) => !file.startsWith(JOURNEYS_PREFIX))
    .filter((file) => !excluded.has(file))
    .filter((file) => !file.startsWith(SDK_PREFIX))
    .sort()
}

/** 泳道纪律按清单归属：journeys 目录 → journeys；heavy 清单 → heavy；其余 → fast。 */
export function classifyLane(file: string, heavyFiles: Set<string>): LaneName {
  if (file.startsWith(JOURNEYS_PREFIX)) return 'journeys'
  if (heavyFiles.has(file)) return 'heavy'
  return 'fast'
}

export function planDirectedRun(options: {
  changedFiles: string[]
  rules: LaneMapRule[]
  worktree: string
  heavyFiles: string[]
}): DirectedPlan {
  const heavySet = new Set(options.heavyFiles)
  const { patterns, unmapped } = resolveMappedTests(options.changedFiles, options.rules)
  const mappedFiles = resolveGlobs(patterns, options.worktree)
  const journeys = new Set<string>()
  const heavy = new Set<string>()
  const fast = new Set<string>()
  for (const file of mappedFiles) {
    const lane = classifyLane(file, heavySet)
    if (lane === 'journeys') journeys.add(file)
    else if (lane === 'heavy') heavy.add(file)
    else fast.add(file)
  }
  // 宁多勿漏：有映射不到的改动、或映射解析结果为空时，回落快速泳道全集。
  if (unmapped.length > 0 || mappedFiles.length === 0) {
    for (const file of fastLaneSet(options.worktree)) fast.add(file)
  }
  return {
    journeys: [...journeys].sort(),
    heavy: [...heavy].sort(),
    fast: [...fast].sort(),
    mappedFiles,
    unmappedFiles: unmapped,
  }
}

// ---------------------------------------------------------------------------
// 执行
// ---------------------------------------------------------------------------

interface LaneRun {
  lane: LaneName
  files: string[]
  status: 'green' | 'red' | 'empty'
}

function testBinArgs(): string[] {
  return (process.env.POO_LANE_TEST_BIN ?? 'bun').split(' ').filter(Boolean)
}

/** 跑一条 bun test 命令：全量输出进日志，stdout 只回传结论（落盘纪律）。 */
function runTest(args: string[], cwd: string, watchdogMs: number, log: string[]): number {
  const cmd = [...testBinArgs(), 'test', ...args]
  const res = spawnSync(cmd[0], cmd.slice(1), {
    cwd,
    encoding: 'utf8',
    timeout: watchdogMs,
    killSignal: 'SIGKILL',
    maxBuffer: 64 * 1024 * 1024,
  })
  const output = (res.stdout ?? '') + (res.stderr ?? '')
  log.push(output)
  if (res.error) {
    log.push(`[spawn] ${String(res.error)}\n`)
    return 1
  }
  return res.status ?? 1
}

function runJourneysLane(files: string[], worktree: string, log: string[]): boolean {
  console.log(`── directed lane: journeys (sequential isolate, ${files.length} file(s))`)
  const code = runTest(['--isolate', '--timeout=15000', ...files], worktree, JOURNEYS_WATCHDOG_MS, log)
  console.log(`── directed lane: journeys → ${code === 0 ? 'ok' : `FAILED (exit ${code})`}`)
  return code === 0
}

function runHeavyLane(files: string[], worktree: string, log: string[]): boolean {
  console.log(`── directed lane: heavy (sequential, 60s per test, ${files.length} file(s))`)
  let failed = false
  for (const file of files) {
    const code = runTest(['--timeout=60000', file], worktree, HEAVY_WATCHDOG_MS, log)
    if (code !== 0) {
      console.log(`── directed lane: heavy FAILED (exit ${code}): ${file}`)
      failed = true
    }
  }
  console.log(`── directed lane: heavy → ${failed ? 'FAILED' : 'ok'}`)
  return !failed
}

function runFastLane(files: string[], worktree: string, log: string[]): boolean {
  let failed = false
  for (let start = 0; start < files.length; start += FAST_CHUNK) {
    const chunk = files.slice(start, start + FAST_CHUNK)
    console.log(`── directed lane: fast chunk (isolate, ${chunk.length} file(s))`)
    let ok = false
    for (let attempt = 1; attempt <= FAST_ATTEMPTS; attempt += 1) {
      const code = runTest(
        ['--isolate', '--timeout=30000', ...chunk],
        worktree,
        FAST_WATCHDOG_MS,
        log,
      )
      if (code === 0) {
        ok = true
        break
      }
      log.push(`[retry] fast chunk attempt ${attempt} failed (exit ${code})\n`)
    }
    if (!ok) failed = true
  }
  console.log(`── directed lane: fast → ${failed ? 'FAILED' : 'ok'}`)
  return !failed
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      since: { type: 'string' },
      worktree: { type: 'string' },
      map: { type: 'string' },
      'log-dir': { type: 'string' },
    },
    strict: true,
  })
  if (!values.since) {
    console.error('用法：bun scripts/run-directed-tests.ts --since <base-ref> [--worktree <dir>] [--map <file>]')
    process.exit(2)
  }
  const worktree = resolve(values.worktree ?? process.cwd())
  const verify = spawnSync('git', ['rev-parse', '--verify', `${values.since}^{commit}`], {
    cwd: worktree,
    encoding: 'utf8',
  })
  if (verify.error || verify.status !== 0) {
    console.error(`--since 基线不可解析为提交：${values.since}`)
    process.exit(2)
  }

  const laneMap = loadLaneMap(values.map ?? DEFAULT_LANE_MAP)
  const heavyFiles = manifestEntries(join(worktree, DEFAULT_HEAVY_MANIFEST))
  const changedFiles = gitChangedFiles(worktree, values.since)
  const plan = planDirectedRun({
    changedFiles,
    rules: laneMap.rules,
    worktree,
    heavyFiles,
  })

  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  const runDir = resolve(values['log-dir'] ?? join(worktree, '.gate-cache', 'directed'), `run-${stamp}`)
  mkdirSync(runDir, { recursive: true })
  const logPath = join(runDir, 'run.log')
  const log: string[] = [
    `# directed run (POO-494) since=${values.since}\n`,
    `# changed (${changedFiles.length}): ${changedFiles.join(' ') || '-'}\n`,
    `# mapped (${plan.mappedFiles.length}) unmapped (${plan.unmappedFiles.length}): ${plan.unmappedFiles.join(' ') || '-'}\n`,
    '\n',
  ]
  console.log(
    `── directed: since=${values.since} changed=${changedFiles.length} mapped=${plan.mappedFiles.length} unmapped=${plan.unmappedFiles.length}${plan.unmappedFiles.length > 0 ? '（回落快速泳道全集）' : ''}`,
  )

  const laneRuns: LaneRun[] = []
  const runOne = (lane: LaneName, files: string[], run: () => boolean): void => {
    if (files.length === 0) {
      laneRuns.push({ lane, files, status: 'empty' })
      return
    }
    laneRuns.push({ lane, files, status: run() ? 'green' : 'red' })
  }
  runOne('journeys', plan.journeys, () => runJourneysLane(plan.journeys, worktree, log))
  runOne('heavy', plan.heavy, () => runHeavyLane(plan.heavy, worktree, log))
  runOne('fast', plan.fast, () => runFastLane(plan.fast, worktree, log))

  const failedLanes = laneRuns.filter((lane) => lane.status === 'red').map((lane) => lane.lane)
  const greenLanes = laneRuns.filter((lane) => lane.status !== 'red').length
  const verdict = failedLanes.length === 0 ? 'green' : 'red'
  const summaryLine = formatGateSummary({
    verdict,
    counts: `${greenLanes}/${laneRuns.length} 泳道绿`,
    countsKey: '泳道',
    failures: failedLanes,
    failuresKey: '失败',
    logPath,
  })

  const resultPath = join(runDir, 'result.json')
  writeFileSync(
    resultPath,
    JSON.stringify(
      {
        since: values.since,
        generatedAt: new Date().toISOString(),
        changedFiles,
        mappedFiles: plan.mappedFiles,
        unmappedFiles: plan.unmappedFiles,
        lanes: laneRuns,
        exitCode: failedLanes.length === 0 ? 0 : 1,
      },
      null,
      2,
    ) + '\n',
  )
  // 落盘纪律：全量日志只进 run.log，stdout 只回传四字段汇总（红泳道给末尾摘录）。
  for (const lane of laneRuns) {
    if (lane.status === 'red') {
      const tail = log.join('').trimEnd().split('\n').slice(-40).join('\n')
      console.log(`── 失败泳道 ${lane.lane} 日志末尾摘录（全文：${logPath}）:\n${tail}`)
    }
  }
  writeFileSync(logPath, log.join('') + summaryLine + '\n')
  console.log(summaryLine)
  process.exit(failedLanes.length === 0 ? 0 : 1)
}

if (import.meta.main) {
  await main()
}
