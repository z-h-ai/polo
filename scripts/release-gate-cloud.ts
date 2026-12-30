#!/usr/bin/env bun

// POO-622 — 云门触发/等待脚本（POO-621 定案 Q8 失联口径 + 评审修订 r2 第 5 条）。
//
// 发车会话在本机跑门禁的旧义务，切云后退化成「触发云端跑、等云端结论」：
//
//   bun scripts/release-gate-cloud.ts run --ref release/v0.126.0 \
//     --expected-sha <40位头提交> [--round-label <标签>] [--with-boot-probe] \
//     [--budget-minutes 150] [--repo z-h-ai/polo]
//
// 断线接手（等待超时后重新附着同一 run 续等，不重复派发）：
//
//   bun scripts/release-gate-cloud.ts run --attach <runId> --ref <分支> \
//     --expected-sha <40位>
//
// 认领键（r2 第 5 条）：事件 ＋ head_sha == expected_sha ＋ head 分支匹配 ＋
// 派发后时间窗；push 路（release/**、hotfix/** 推送自动出的 shadow 轮）认领同键
// （event 不限，同 sha 同分支同窗内的 run 就是这次门禁）。判据按 job 名读 macos
// 结论——ubuntu（portable）只记录不判（r2.1 第 1 条）。
//
// 出口码（success/failure 之外一律失联类 2）：
//   0 = macos job success（门禁绿；marker job 已推 gate-green 标记）
//   1 = macos job failure（门禁红＝真红，必须处理）
//   2 = 失联类，按结论分动作：
//       - 等待超时（仍在跑，预算 150 分钟耗尽）→ 给出 --attach 同一 run 的续等命令
//       - run 被新 run 取代（cancelled 且有更新的同键 run）→ 本进程改认最新续等
//       - startup_failure → 自动重派发一次（同 ref 同 expected_sha；再失败则上报）
//       - action_required → 上报用户（Q8：停下等，用户明说放行才可带病发车）
//
// gh 命令面沿仓内既有用法（.release-lane.json 的 ci_running：gh run list
// --repo z-h-ai/polo --workflow <file> --json …）。
//
// 回报纪律：末行四字段汇总（gate-summary.ts 同款格式）＋结论行带 run 链接与
// 树哈希；全量过程日志落盘，不进上下文。

import { mkdirSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { formatGateSummary } from './gate-summary'

export const GATE_WORKFLOW_FILE = 'release-gate.yml'
export const DEFAULT_GATE_REPO = 'z-h-ai/polo'
export const DEFAULT_BUDGET_MINUTES = 150
export const POLL_SECONDS = 60
// 本机时钟与 GitHub createdAt 的容差：run 创建略晚于派发请求，放宽 5 分钟吃
// 网络与对表误差——只放宽不收紧，认领键挡陈年 run 靠的是窗的下界。
export const CLAIM_CLOCK_SKEW_MS = 5 * 60 * 1000

const SHA_PATTERN = /^[a-f0-9]{40}$/

export interface GateRunListItem {
  databaseId: number
  status: string
  conclusion: string | null
  headSha: string
  headBranch: string
  event: string
  createdAt: string
  url: string
}

export interface GateRunView {
  status: string
  conclusion: string | null
  url: string
  jobs?: Array<{ name: string; conclusion: string | null; status: string }>
}

/** Parse `gh run list --json …` output; anything unparseable throws (读不到就停). */
export function parseGateRuns(stdout: string): GateRunListItem[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch (error) {
    throw new Error(`gh run list 输出不是合法 JSON（读不到就停，不猜）：${error instanceof Error ? error.message : String(error)}`)
  }
  if (!Array.isArray(parsed)) {
    throw new Error('gh run list 输出不是数组（读不到就停，不猜）')
  }
  return parsed as GateRunListItem[]
}

export interface ClaimKey {
  event: 'workflow_dispatch' | 'push' | 'any'
  expectedSha: string
  headBranch: string
  /** 时间窗下界（ms）：dispatch 路为派发时刻−容差；attach 路为 0（run 已指名）。 */
  notBeforeMs: number
  /** 时间窗上界（ms）：预算截止，防捡起窗外的陈年 run。 */
  notAfterMs: number
}

/**
 * 认领：同键 run 里挑最新一条（databaseId 最大＝创建最晚）。push 路认领同键：
 * event 不限时，同 sha 同分支同窗内的 push 轮与派发轮是同一次门禁的两条入口。
 */
export function claimGateRun(runs: GateRunListItem[], key: ClaimKey): GateRunListItem | null {
  let best: GateRunListItem | null = null
  for (const run of runs) {
    if (run.headSha !== key.expectedSha) continue
    if (run.headBranch !== key.headBranch) continue
    if (key.event !== 'any' && run.event !== key.event) continue
    const createdAt = Date.parse(run.createdAt)
    if (Number.isNaN(createdAt)) continue
    if (createdAt < key.notBeforeMs || createdAt > key.notAfterMs) continue
    if (best === null || run.databaseId > best.databaseId) best = run
  }
  return best
}

/**
 * 判据（r2.1 第 1 条）：按 job 名读 macos 结论；ubuntu/portable 只记录。
 * macos job 不存在（run 没跑到它）＝读不到就停，返回 null 由上层按失联处理。
 */
export function macosJobConclusion(view: GateRunView): string | null {
  const job = view.jobs?.find((j) => j.name === 'macos')
  return job ? job.conclusion : null
}

export function portableJobConclusion(view: GateRunView): string | null {
  const job = view.jobs?.find((j) => j.name === 'portable')
  return job ? job.conclusion : null
}

export type GateExitAction =
  | { kind: 'green' }
  | { kind: 'red' }
  | { kind: 'reattach'; message: string }
  | { kind: 'adopt-newest'; message: string }
  | { kind: 'redispatch'; message: string }
  | { kind: 'escalate'; message: string }

/**
 * 出口分动作（r2.1 复核采纳项）：macos success=0；failure=1；其余一律 2，按
 * 结论分流——cancelled 且有更新同键 run → 认领最新；startup_failure → 重派发
 * 一次；action_required → 上报用户；其余（含预算耗尽仍在跑）→ 续等同一 run。
 */
export function exitActionFor(view: GateRunView, macosConclusion: string | null, budgetLeftMs: number, newerSameKeyRunExists: boolean): GateExitAction {
  if (macosConclusion === 'success') return { kind: 'green' }
  if (macosConclusion === 'failure') return { kind: 'red' }
  if (view.conclusion === 'cancelled' && newerSameKeyRunExists) {
    return { kind: 'adopt-newest', message: `run 被新 run 取代（并发排队语义），改认领最新同键 run 续等` }
  }
  if (view.conclusion === 'startup_failure') {
    return { kind: 'redispatch', message: 'run 结论 startup_failure（runner 池起跑失败），重派发一次' }
  }
  if (view.conclusion === 'action_required') {
    return {
      kind: 'escalate',
      message: 'run 停在 action_required：门禁未给结论。POO-621 定案 Q8 失联口径＝停下等；用户明说放行才可带病发车，卡与发布记录如实记载',
    }
  }
  if (budgetLeftMs <= 0) {
    return { kind: 'reattach', message: '等待预算耗尽而 run 未到终态，按失联退出（续等用 --attach 同一 run）' }
  }
  return { kind: 'reattach', message: `run 未到终态（status=${view.status}），继续轮询` }
}

// ── 以下为进程/IO 层（测试只打上面的纯判定面）────────────────────────────

function gh(args: string[], timeoutMs = 60_000): { exitCode: number; stdout: string; stderr: string } {
  const proc = Bun.spawnSync(['gh', ...args], { stdout: 'pipe', stderr: 'pipe', timeout: timeoutMs })
  return { exitCode: proc.exitCode ?? -1, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() }
}

function log(file: string, line: string): void {
  process.stdout.write(`${line}\n`)
  try {
    appendFileSync(file, `${line}\n`)
  } catch {
    // 日志落盘失败不改变结论；四字段里的日志路径如实输出，读不到就停。
  }
}

function localTreeOf(expectedSha: string): string {
  const rev = Bun.spawnSync(['git', 'rev-parse', `${expectedSha}^{tree}`], { stdout: 'pipe', stderr: 'pipe', timeout: 30_000 })
  if (rev.exitCode !== 0) return '<树哈希本地不可得：本仓没有这个提交>'
  return rev.stdout.toString().trim()
}

function usage(): string {
  return [
    'Usage:',
    '  bun scripts/release-gate-cloud.ts run --ref <分支> --expected-sha <40位头提交>',
    '        [--round-label <标签>] [--with-boot-probe] [--budget-minutes 150]',
    '        [--repo z-h-ai/polo] [--attach <runId>]',
  ].join('\n')
}

/** 结论行：四字段汇总（gate-summary 同款）＋ run 链接 ＋ 树哈希。 */
function printVerdict(logFile: string, green: boolean, counts: string, exitLabel: string, runUrl: string, sha: string): void {
  const summary = formatGateSummary({
    verdict: green ? 'green' : 'red',
    counts,
    countsKey: '结论',
    failures: green ? [] : [exitLabel],
    failuresKey: '出口',
    logPath: logFile,
  })
  process.stdout.write(`${summary}\n`)
  process.stdout.write(`run=${runUrl === '' ? '<无>' : runUrl}\n`)
  process.stdout.write(`树哈希=${sha === '' ? '<无>' : localTreeOf(sha)}\n`)
}

function failLostContact(logFile: string, exitLabel: string, message: string, runUrl = '', sha = ''): never {
  log(logFile, message)
  printVerdict(logFile, false, message, exitLabel, runUrl, sha)
  process.exit(2)
}

async function runCommand(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      ref: { type: 'string' },
      'expected-sha': { type: 'string' },
      'round-label': { type: 'string', default: '' },
      'with-boot-probe': { type: 'boolean', default: false },
      'budget-minutes': { type: 'string', default: String(DEFAULT_BUDGET_MINUTES) },
      repo: { type: 'string', default: DEFAULT_GATE_REPO },
      attach: { type: 'string' },
    },
    strict: true,
  })
  const branch = values.ref?.trim() ?? ''
  const expectedSha = (values['expected-sha'] ?? '').trim().toLowerCase()
  if (branch === '') throw new Error(`Missing --ref\n${usage()}`)
  if (!SHA_PATTERN.test(expectedSha)) throw new Error(`--expected-sha 必须是 40 位十六进制提交号（认领键的一部分），收到：${values['expected-sha']}`)
  const budgetMinutes = Number(values['budget-minutes'])
  if (!Number.isFinite(budgetMinutes) || budgetMinutes <= 0) throw new Error(`--budget-minutes 必须是正数，收到：${values['budget-minutes']}`)
  const repo = values.repo!

  const deadline = Date.now() + budgetMinutes * 60_000
  const logDir = join(tmpdir(), 'poo622-release-gate-cloud')
  mkdirSync(logDir, { recursive: true })
  const logFile = join(logDir, `gate-${expectedSha.slice(0, 12)}-${Date.now()}.log`)
  log(logFile, `release-gate-cloud: ref=${branch} expected_sha=${expectedSha} round=${values['round-label'] || '-'} boot_probe=${values['with-boot-probe'] ? 'yes' : 'no'} repo=${repo} budget=${budgetMinutes}min`)
  log(logFile, `日志=${logFile}`)

  // 派发（或附着）→ 认领 → 轮询到终态 → 按 macos 结论分流出口。
  let attachId: number | null = null
  let dispatchAt = 0
  if (values.attach) {
    attachId = Number(values.attach)
    if (!Number.isInteger(attachId) || attachId <= 0) throw new Error(`--attach 必须是 run id（数字），收到：${values.attach}`)
    log(logFile, `attach: 直接附着 run ${attachId}（续等路，不重复派发；认领键仍按 sha+分支核对）`)
  } else {
    dispatchAt = Date.now()
    const flags = [
      '-f', `ref=${branch}`,
      '-f', `expected_sha=${expectedSha}`,
      '-f', `round_label=${values['round-label'] ?? ''}`,
      '-f', `with_boot_probe=${values['with-boot-probe'] ? 'true' : 'false'}`,
    ]
    const dispatched = gh(['workflow', 'run', GATE_WORKFLOW_FILE, '--repo', repo, '--ref', branch, ...flags], 60_000)
    if (dispatched.exitCode !== 0) failLostContact(logFile, 'dispatch-failed', `gh workflow run 失败：${dispatched.stderr.trim()}`)
    log(logFile, `dispatched: workflow ${GATE_WORKFLOW_FILE} on ${branch} at ${new Date(dispatchAt).toISOString()}`)
  }

  let claimedId: number | null = attachId
  let redispatched = false

  while (true) {
    // 认领：无指名 run 时按认领键挑最新；有指名（attach/已认领）直接用。
    if (claimedId === null) {
      const runsOut = gh(['run', 'list', '--repo', repo, '--workflow', GATE_WORKFLOW_FILE, '--limit', '30', '--json', 'databaseId,status,conclusion,headSha,headBranch,event,createdAt,url'], 60_000)
      if (runsOut.exitCode !== 0) failLostContact(logFile, 'list-failed', `gh run list 失败：${runsOut.stderr.trim()}`)
      const runs = parseGateRuns(runsOut.stdout)
      const key: ClaimKey = {
        event: 'any',
        expectedSha,
        headBranch: branch,
        notBeforeMs: dispatchAt === 0 ? 0 : dispatchAt - CLAIM_CLOCK_SKEW_MS,
        notAfterMs: deadline,
      }
      const found = claimGateRun(runs, key)
      if (found === null) {
        if (Date.now() >= deadline) failLostContact(logFile, 'no-claimed-run', `等待预算（${budgetMinutes} 分钟）内没有出现认领键匹配的 run`)
        log(logFile, 'claim: 暂无认领键匹配的 run，稍后重试（run 创建有延迟）')
        await Bun.sleep(POLL_SECONDS * 1000)
        continue
      }
      claimedId = found.databaseId
      log(logFile, `claimed: run ${found.databaseId}（${found.event}，${found.url}）`)
    }

    const viewOut = gh(['run', 'view', String(claimedId), '--repo', repo, '--json', 'status,conclusion,url,jobs'], 60_000)
    if (viewOut.exitCode !== 0) {
      if (Date.now() >= deadline) failLostContact(logFile, 'view-failed', `run ${claimedId} 读不到结论且预算耗尽（失联类）：${viewOut.stderr.trim()}`)
      log(logFile, `gh run view ${claimedId} 失败：${viewOut.stderr.trim()}（稍后重试）`)
      await Bun.sleep(POLL_SECONDS * 1000)
      continue
    }
    let view: GateRunView
    try {
      view = JSON.parse(viewOut.stdout) as GateRunView
    } catch (error) {
      failLostContact(logFile, 'view-parse-failed', `run ${claimedId} 状态输出解析失败（读不到就停）：${error instanceof Error ? error.message : String(error)}`)
    }

    const macosConclusion = macosJobConclusion(view)
    const portableConclusion = portableJobConclusion(view)
    log(logFile, `run ${claimedId}: status=${view.status} conclusion=${view.conclusion ?? '-'} macos=${macosConclusion ?? '-'} portable=${portableConclusion ?? '-'}（ubuntu 只记录不判）`)

    if (view.status !== 'completed') {
      if (Date.now() >= deadline) {
        log(logFile, `等待预算耗尽（${budgetMinutes} 分钟），run ${claimedId} 仍在 ${view.status}。重新附着同一 run 续等（不重复派发）：bun scripts/release-gate-cloud.ts run --attach ${claimedId} --ref ${branch} --expected-sha ${expectedSha}`)
        printVerdict(logFile, false, `预算耗尽，run ${claimedId} 未到终态`, 'budget-exhausted', view.url, expectedSha)
        process.exit(2)
      }
      await Bun.sleep(Math.min(POLL_SECONDS * 1000, Math.max(1000, deadline - Date.now())))
      continue
    }

    // run 已到终态：是否有更新的同键在途 run（被新 run 取代的判据）。
    const newerSameKey = (() => {
      const runsOut = gh(['run', 'list', '--repo', repo, '--workflow', GATE_WORKFLOW_FILE, '--limit', '30', '--json', 'databaseId,status,headSha,headBranch,event,createdAt'], 60_000)
      if (runsOut.exitCode !== 0) return false
      const newer = claimGateRun(parseGateRuns(runsOut.stdout), { event: 'any', expectedSha, headBranch: branch, notBeforeMs: 0, notAfterMs: Number.MAX_SAFE_INTEGER })
      return newer !== null && newer.databaseId > claimedId! && newer.status !== 'completed'
    })()
    const action = exitActionFor(view, macosConclusion, deadline - Date.now(), newerSameKey)

    if (action.kind === 'green' || action.kind === 'red') {
      const green = action.kind === 'green'
      const detail = green
        ? 'macos 门禁绿；marker 已推 refs/release/gate-green/<head_sha>（读取方 fetch 后按树等核对）'
        : 'macos 门禁红＝真红，必须处理（POO-621 定案 Q5）'
      printVerdict(logFile, green, detail, action.kind, view.url, expectedSha)
      process.exit(green ? 0 : 1)
    }
    if (action.kind === 'escalate') {
      failLostContact(logFile, 'action_required', action.message, view.url, expectedSha)
    }
    if (action.kind === 'adopt-newest') {
      log(logFile, action.message)
      claimedId = null
      continue
    }
    if (action.kind === 'redispatch') {
      if (redispatched) {
        failLostContact(logFile, 'startup_failure-again', 'startup_failure 重派发已用过一次，不再重试（失联类上报，Q8 停下等）', view.url, expectedSha)
      }
      redispatched = true
      log(logFile, action.message)
      const again = gh(['workflow', 'run', GATE_WORKFLOW_FILE, '--repo', repo, '--ref', branch, '-f', `ref=${branch}`, '-f', `expected_sha=${expectedSha}`, '-f', `round_label=${values['round-label'] ?? ''}`, '-f', 'with_boot_probe=false'], 60_000)
      if (again.exitCode !== 0) failLostContact(logFile, 'redispatch-failed', `startup_failure 重派发失败：${again.stderr.trim()}`, view.url, expectedSha)
      claimedId = null
      continue
    }
    // reattach（预算未尽、run 未到终态的轮询续跑）。
    log(logFile, action.message)
    await Bun.sleep(POLL_SECONDS * 1000)
  }
}

if (import.meta.main) {
  const [command, ...argv] = process.argv.slice(2)
  if (command !== 'run') {
    process.stderr.write(`${usage()}\n`)
    process.exit(2)
  }
  try {
    await runCommand(argv)
  } catch (error) {
    process.stderr.write(`release-gate-cloud: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(2)
  }
}
