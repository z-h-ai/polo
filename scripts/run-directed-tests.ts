#!/usr/bin/env bun
/**
 * POO-494 — 定向测试模式（单功能修复的分层门禁入口）。
 *
 * 用法：
 *   bun scripts/run-directed-tests.ts --since <base-ref> [--worktree <dir>]
 *     [--map <映射文件>] [--log-dir <目录>]
 *
 * 流程：--since 取改动文件清单（tracked diff + untracked，排除 .gate-cache）→
 * scripts/test-lane-map.json 前缀映射（最长前缀命中）→ 映射结果只保留
 * *.test.ts(x)（.ps1 命中会让 bun test filters no match 假红，经实证）；重集成
 * 清单剔除只作用于 fast 归类——环境敏感测试不进并行块，同在 heavy 清单的成员
 * 保留 heavy 串行归属 → 映射不到的改动默认回落快速泳道全集
 * （宁多勿漏）→ sdk 命中时先补 packages/sdk 前置构建（dist 缺失才建）→ 按清单
 * 归属归类泳道纪律（journeys 目录→串行 isolate；heavy 清单→每文件串行 60s；
 * 其余→每文件独立进程（POO-595 执行器 scripts/run-tests-per-file.sh，单文件
 * 计时＋串行重试一次，与 run-test-lanes.sh 的 lane 3 同款）→ 跑选中集合，结果 JSON +
 * 全量日志落盘，末行四字段汇总（总结论 / 真跑泳道的绿数 / 失败清单优先取失败
 * 文件名截 10 条 / 日志路径；空泳道不计入绿数字）。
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
const JOURNEYS_WATCHDOG_MS = 600_000
const HEAVY_WATCHDOG_MS = 300_000
const SDK_BUILD_WATCHDOG_MS = 300_000
// POO-595：fast 泳道交给每文件独立执行器（scripts/run-tests-per-file.sh）。
// 外层兜底 = 执行器自身预算（FAST_TEST_BUDGET_SECS，与执行器同一 env、同一回落
// 规则，R9）+ 60s 清场余量；killSignal 必须 SIGTERM——执行器的 trap 靠它清进程
// 组，SIGKILL 会留孤儿。
const FAST_EXECUTOR = join(import.meta.dir, 'run-tests-per-file.sh')
const FAST_BUDGET_SECS = (() => {
  const raw = process.env.FAST_TEST_BUDGET_SECS
  const n = Number(raw)
  return raw !== undefined && raw.trim() !== '' && Number.isFinite(n) && n > 0 ? Math.floor(n) : 5400
})()
const FAST_OUTER_WATCHDOG_MS = (FAST_BUDGET_SECS + 60) * 1000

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

/** bun test 只认 *.test.ts(x)；.ps1 等其他测试形态进 bun test 会 filters no match 假红。 */
export function isBunTestFile(file: string): boolean {
  return /\.test\.tsx?$/.test(file)
}

/**
 * packages/sdk 的示例测试依赖 dist 产物：映射命中 sdk 时先补一次与
 * run-test-lanes.sh 同款的前置构建（dist 缺失才建，已有产物不重复建）。
 */
export function needsSdkPreBuild(files: string[], worktree: string): boolean {
  if (!files.some((file) => file.startsWith(SDK_PREFIX))) return false
  const sdkDir = join(worktree, 'packages', 'sdk')
  if (!existsSync(sdkDir)) return false
  return !existsSync(join(sdkDir, 'dist', 'index.js'))
}

export function planDirectedRun(options: {
  changedFiles: string[]
  rules: LaneMapRule[]
  worktree: string
  heavyFiles: string[]
}): DirectedPlan {
  const heavySet = new Set(options.heavyFiles)
  // 重集成清单（环境敏感，spawn 真实服务子进程链）不进并行 fast 块。剔除只作用于
  // fast 归类：同在 heavy 清单的成员保留 heavy 串行归属（credential-reflection 类
  // 文件曾因全局剔除在定向模式下哪里都不跑，修复前走 heavy 串行）；两份清单都
  // 不在的纯集成成员照旧不进定向结果（环境敏感测试仍由 bun run test:integration 单独跑）。
  const integrationSet = new Set(
    manifestEntries(join(options.worktree, DEFAULT_INTEGRATION_MANIFEST)),
  )
  const { patterns, unmapped } = resolveMappedTests(options.changedFiles, options.rules)
  // 映射结果只保留 bun test 能跑的 *.test.ts(x)：
  //   - .ps1 命中（resources 映射只有 .test.ps1）→ bun test filters no match 假红（已实证）；
  //   - 集成清单成员的剔除见 fast 归类分支（不全局剔，保 heavy 覆盖）。
  const mappedFiles = resolveGlobs(patterns, options.worktree).filter(isBunTestFile)
  const journeys = new Set<string>()
  const heavy = new Set<string>()
  const fast = new Set<string>()
  for (const file of mappedFiles) {
    const lane = classifyLane(file, heavySet)
    if (lane === 'journeys') journeys.add(file)
    else if (lane === 'heavy') heavy.add(file)
    else if (!integrationSet.has(file)) fast.add(file)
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

/**
 * 泳道解释器参数（POO_LANE_TEST_BIN 仅供测试替换 bun test 解释器）。必须绝对
 * 路径——裸/相对名会走 PATH 解析，谁都能往 PATH 里塞一个假解释器劫持泳道结果
 * （与 run-test-lanes.sh 同规同拒绝）。覆盖为空/空白视同未设置。
 */
export function testBinArgs(bin: string | undefined = process.env.POO_LANE_TEST_BIN): string[] {
  if (bin === undefined || bin.trim() === '') return ['bun']
  const trimmed = bin.trim()
  if (!trimmed.startsWith('/')) {
    throw new Error(
      `POO_LANE_TEST_BIN 必须是绝对路径，收到：${bin}——拒绝相对名（会走 PATH 解析，可能跑进别人的假解释器）`,
    )
  }
  return trimmed.split(' ').filter(Boolean)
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

/** POO-595：解析每文件执行器的 results.tsv（制表符分隔，首行 # 注释）。
 *  坏行跳过不抛错（红文件摘录摘不到时调用方回落 extractFailedFiles）。 */
export interface PerFileResult {
  seq: string
  path: string
  final: string
  attempts: string
  first: string
  last: string
}

export function parsePerFileResults(text: string): PerFileResult[] {
  const rows: PerFileResult[] = []
  for (const line of text.split('\n')) {
    if (line === '' || line.startsWith('#')) continue
    const parts = line.split('\t')
    if (parts.length < 6 || !parts[0] || !parts[1] || !parts[2]) continue
    rows.push({ seq: parts[0]!, path: parts[1]!, final: parts[2]!, attempts: parts[3] ?? '', first: parts[4] ?? '', last: parts[5] ?? '' })
  }
  return rows
}

/** fast 泳道（POO-595）：清单交给每文件执行器——每文件独立进程、单文件计时、
 *  串行重试一次；红文件清单优先读 fastDir/results.tsv（调用方 parsePerFileResults），
 *  摘不到回落 extractFailedFiles。外层兜底 SIGTERM（见 FAST_OUTER_WATCHDOG_MS）。 */
function runFastLane(files: string[], worktree: string, log: string[], fastDir: string): boolean {
  console.log(`── directed lane: fast (per-file executor, ${files.length} file(s))`)
  mkdirSync(fastDir, { recursive: true })
  const manifest = join(fastDir, 'fast-files.txt')
  writeFileSync(manifest, files.join('\n') + '\n')
  const res = spawnSync(
    'bash',
    [FAST_EXECUTOR, '--list', manifest, '--worktree', worktree, '--log-dir', fastDir],
    {
      cwd: worktree,
      encoding: 'utf8',
      timeout: FAST_OUTER_WATCHDOG_MS,
      killSignal: 'SIGTERM',
      maxBuffer: 64 * 1024 * 1024,
    },
  )
  const output = (res.stdout ?? '') + (res.stderr ?? '')
  log.push(output)
  if (res.error) log.push(`[spawn] ${String(res.error)}\n`)
  const code = res.status ?? 1
  console.log(`── directed lane: fast → ${code === 0 ? 'ok' : `FAILED (exit ${code})`}`)
  return code === 0
}

/**
 * 从泳道日志提取失败的测试文件名，截断 limit 条。
 *
 * bun 1.3.14 真实输出里失败行是 `(fail) <套件> > <用例> [耗时]`——只有测试名，
 * 没有文件名；失败归属一律以 (fail) 行为锚（POO-494：此前跨块兜底把通过用例
 * 内故意 throw 的 error 栈帧也当失败收，真机 GATE-R1 实录 10 收 8 误报）：
 *   1. (fail) 行归属其上方最近的文件头行「<路径>.test.ts(x):」；chunk 末尾
 *      汇总段「N tests failed:」起 (fail) 行只是整段重复、上方头是最后跑完的
 *      通过文件（真机 GATE-R1 实证），该标记行同作边界、段内不做头归属；
 *   2. 失败块内（上一 (pass)/(fail)/文件头边界以来、含 (fail) 行确认的那块）
 *      的 `at <fn> (<绝对路径>.test.ts:<行>:<列>)` 栈帧与
 *      `error: … from '<绝对路径>.test.ts'` 行：先暂存，块被 (fail) 行确认才收，
 *      被 (pass) 行/文件头关块即弃——通过块内的栈帧一律不收。
 * 摘不到（spawn 崩溃、非 bun 输出、整文件 import 崩而无 (fail) 行）返回空，
 * 调用方回落泳道名。
 */
export function extractFailedFiles(logText: string, limit = 10): string[] {
  const lines = logText.split('\n')
  const found: string[] = []
  const headerSeen = new Set<string>()
  // 同一文件相对/绝对两种形态按路径后缀归一（绝对帧优先转成已见的相对头形态）。
  const canonical = (file: string): string =>
    [...headerSeen].find((h) => file === h || file.endsWith(`/${h}`)) ?? file
  const seen = (file: string): boolean =>
    found.some((f) => f === file || file.endsWith(`/${f}`) || f.endsWith(`/${file}`))
  const collect = (file: string): void => {
    if (found.length >= limit) return
    const normalized = canonical(file)
    if (!seen(normalized)) found.push(normalized)
  }
  let currentFile: string | undefined
  let pending: string[] = [] // 上一边界以来暂存的帧/from 文件，待 (fail) 行确认
  let inFailBlock = false // (fail) 行已确认、下一边界之前的失败块
  for (const line of lines) {
    const trimmed = line.trim()
    const header = trimmed.match(/^(\S+\.test\.tsx?):$/)
    if (header) {
      currentFile = header[1]
      headerSeen.add(currentFile)
      pending = []
      inFailBlock = false
      continue
    }
    if (/^\(pass\)\s/.test(trimmed)) {
      pending = []
      inFailBlock = false
      continue
    }
    // chunk 末尾「N tests failed:」汇总段：段内 (fail) 行是整段重复，其上方
    // 头是最后跑完的（通过）文件，头归属不可靠 → 清 currentFile 只留失败块。
    if (/^\d+ tests? failed:$/.test(trimmed)) {
      currentFile = undefined
      pending = []
      inFailBlock = false
      continue
    }
    if (/^\(fail\)\s/.test(trimmed)) {
      if (currentFile) collect(currentFile)
      for (const file of pending) collect(file)
      pending = []
      inFailBlock = true
      continue
    }
    // 栈帧兼容两种形态：`at <fn> (<path>:L:C)` 与 `at <path>:L:C`；
    // from 行是 import 崩溃形态。块未被 (fail) 锚定时只暂存不收。
    const frame = trimmed.match(/at\s+(?:[^(]*\()?(\S+\.test\.tsx?):\d+:\d+\)?/)?.[1]
    const from = trimmed.match(/^error:.*from '(\S+\.test\.tsx?)'$/)?.[1]
    for (const file of [frame, from]) {
      if (!file) continue
      if (inFailBlock) collect(file)
      else if (!pending.includes(file)) pending.push(file)
    }
  }
  return found.slice(0, limit)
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
  // 泳道解释器覆盖先于一切工作校验：相对名直接拒绝（防 PATH 劫持泳道结果）。
  try {
    testBinArgs()
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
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
  // 目录名带 pid：同秒两次运行互不覆盖（并行会话各跑各的定向门禁）。
  const runDir = resolve(
    values['log-dir'] ?? join(worktree, '.gate-cache', 'directed'),
    `run-${stamp}-${process.pid}`,
  )
  mkdirSync(runDir, { recursive: true })
  const logPath = join(runDir, 'run.log')
  const header: string[] = [
    `# directed run (POO-494) since=${values.since}\n`,
    `# changed (${changedFiles.length}): ${changedFiles.join(' ') || '-'}\n`,
    `# mapped (${plan.mappedFiles.length}) unmapped (${plan.unmappedFiles.length}): ${plan.unmappedFiles.join(' ') || '-'}\n`,
    '\n',
  ]
  console.log(
    `── directed: since=${values.since} changed=${changedFiles.length} mapped=${plan.mappedFiles.length} unmapped=${plan.unmappedFiles.length}${plan.unmappedFiles.length > 0 ? '（回落快速泳道全集）' : ''}`,
  )

  // sdk 命中时补前置构建（与 run-test-lanes.sh 同款：packages/sdk 存在且缺
  // dist/index.js 才建），让示例测试量的是代码而不是缺失的产物。
  const plannedFiles = [...plan.journeys, ...plan.heavy, ...plan.fast]
  if (needsSdkPreBuild(plannedFiles, worktree)) {
    console.log('── directed: building packages/sdk (example tests need dist)')
    const sdkBuild = spawnSync('bun', ['run', '--cwd', 'packages/sdk', 'build'], {
      cwd: worktree,
      encoding: 'utf8',
      timeout: SDK_BUILD_WATCHDOG_MS,
      killSignal: 'SIGKILL',
      maxBuffer: 64 * 1024 * 1024,
    })
    header.push(
      `[sdk-prebuild] bun run --cwd packages/sdk build → exit ${sdkBuild.status ?? 'unknown'}\n`,
    )
    if (sdkBuild.status !== 0) {
      console.log('  sdk build failed; example tests may fail')
      header.push(`[sdk-prebuild] stderr: ${(sdkBuild.stderr ?? '').trim().split('\n').slice(-8).join('\n')}\n`)
    }
  }

  // 每条泳道自己的日志：红泳道摘录取本泳道末尾，不混其他泳道输出。
  // secs 供「── 耗时:」行（POO-595）。
  const laneRuns: Array<LaneRun & { log: string[]; secs: number }> = []
  const fastDir = join(runDir, 'fast')
  const runOne = (lane: LaneName, files: string[], run: (laneLog: string[]) => boolean): void => {
    if (files.length === 0) {
      laneRuns.push({ lane, files, status: 'empty', log: [], secs: 0 })
      return
    }
    const laneLog: string[] = []
    const t0 = Date.now()
    const ok = run(laneLog)
    laneRuns.push({
      lane,
      files,
      status: ok ? 'green' : 'red',
      log: laneLog,
      secs: Math.round((Date.now() - t0) / 1000),
    })
  }
  runOne('journeys', plan.journeys, (laneLog) => runJourneysLane(plan.journeys, worktree, laneLog))
  runOne('heavy', plan.heavy, (laneLog) => runHeavyLane(plan.heavy, worktree, laneLog))
  runOne('fast', plan.fast, (laneLog) => runFastLane(plan.fast, worktree, laneLog, fastDir))

  const redLanes = laneRuns.filter((lane) => lane.status === 'red')
  const decidedLanes = laneRuns.filter((lane) => lane.status !== 'empty')
  const failedLanes = redLanes.map((lane) => lane.lane)
  // empty 泳道（无文件可跑）不计入绿数字：分母只数真跑的泳道，避免「2/3 绿」里
  // 混进两条空泳道撑数字。
  const greenLanes = decidedLanes.filter((lane) => lane.status === 'green').length
  const verdict = failedLanes.length === 0 ? 'green' : 'red'
  // 失败清单（POO-595）：fast 泳道优先读执行器 results.tsv 的红文件精确路径
  // （failed 原样、timeout 带 (timeout)、未执行带 (未执行)，截 10 条），摘不到
  // 回落 extractFailedFiles，再回落泳道名。
  const redFileLists = redLanes.map((lane) => {
    if (lane.lane === 'fast' && existsSync(join(fastDir, 'results.tsv'))) {
      const red = parsePerFileResults(readFileSync(join(fastDir, 'results.tsv'), 'utf8'))
        .filter((row) => row.final !== 'ok')
        .map((row) =>
          row.final === 'timeout' ? `${row.path}(timeout)` : row.final === 'notrun' ? `${row.path}(未执行)` : row.path,
        )
      if (red.length > 0) return red
    }
    return extractFailedFiles(lane.log.join(''))
  })
  const failedFiles = [...new Set(redFileLists.flat())]
  const failures = failedFiles.length > 0
    ? [...failedFiles.slice(0, 10), ...(failedFiles.length > 10 ? [`…等 ${failedFiles.length - 10} 条未列`] : [])]
    : failedLanes
  const summaryLine = formatGateSummary({
    verdict,
    counts: `${greenLanes}/${decidedLanes.length} 泳道绿`,
    countsKey: '泳道',
    failures,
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
        // 结果 JSON 不带泳道日志（日志在 run.log）；字段保持四键供机器解析。
        lanes: laneRuns.map(({ lane, files, status }) => ({ lane, files, status })),
        exitCode: failedLanes.length === 0 ? 0 : 1,
      },
      null,
      2,
    ) + '\n',
  )
  // 落盘纪律：全量日志只进 run.log，stdout 只回传四字段汇总（红泳道给本泳道末尾摘录）。
  for (const lane of laneRuns) {
    if (lane.status === 'red') {
      const tail = lane.log.join('').trimEnd().split('\n').slice(-40).join('\n')
      console.log(`── 失败泳道 ${lane.lane} 日志末尾摘录（全文：${logPath}）:\n${tail}`)
    }
  }
  writeFileSync(logPath, header.join('') + laneRuns.map((lane) => lane.log.join('')).join('') + summaryLine + '\n')
  // 耗时行（POO-595）：紧挨四字段行之前；空泳道计 0s。
  const laneSecs = (name: LaneName): number => laneRuns.find((lane) => lane.lane === name)?.secs ?? 0
  const totalSecs = laneRuns.reduce((sum, lane) => sum + lane.secs, 0)
  console.log(
    `── 耗时: journeys=${laneSecs('journeys')}s heavy=${laneSecs('heavy')}s fast=${laneSecs('fast')}s 合计=${totalSecs}s`,
  )
  console.log(summaryLine)
  process.exit(redLanes.length === 0 ? 0 : 1)
}

if (import.meta.main) {
  await main()
}
