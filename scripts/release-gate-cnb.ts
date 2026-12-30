#!/usr/bin/env bun

// POO-623 — CNB 备援测试段触发器（GitHub 不可用时的显式选择，不自动切）。
//
// 链路：本地 git 直推 CNB 远端（不经 GitHub）→ `cnb build start-build`
// （--sha 钉提交号，--sync false 拿构建号）→ 轮询 `cnb build get-build-status`
// 到终态 → 四字段汇总（scripts/gate-summary.ts 同款格式）＋结论行带树哈希
// （与 POO-622 树绑定口径一致：期望提交树 vs 构建提交树，不一致=红）。
//
// 流水线本体在 .cnb.yml（dev 与 gate/* 两个分支键，push 与 api_trigger_gate
// 双触发）；本脚本只负责「推上去＋触发＋等结论」。分支键必须与直推分支名
// 一致（CNB checkout 只取触发分支），所以主用 dev，冒烟/补轮走 gate/*。
//
// 出口码（POO-621 派发契约）：绿=0；红=1；失联/等待超时/本地设置缺失=2
// （凭据或仓库缺失时打一次性启用指引后退出，绝不臆造凭据）。
//
// 凭据边界：git 推送经 cnb CLI 的 credential helper（`git -c
// credential.helper='!<cnb> git-credential' push`，一次性 -c，不写仓库
// 配置）；token 只存在于 cnb CLI 本地登录态，不落盘、不进日志。
//
// 安全边界（硬性）：缺省只读不动远端——--dry-run 打印将要执行的命令＋树
// 哈希后退出；真实触发必须显式不带 --dry-run。本脚本不做任何 GitHub 操作。
//
// 用法：
//   bun scripts/release-gate-cnb.ts --dry-run          # 只打印计划（零远端写入）
//   bun scripts/release-gate-cnb.ts                    # 当前分支头推 CNB 跑一轮
//   bun scripts/release-gate-cnb.ts --branch gate/poo623-smoke --sha <40位>
//   选项：--repo z-h-ai/polo --git-url https://cnb.cool/z-h-ai/polo.git
//        --cnb-cli <路径>（缺省 $CNB_CLI 或 PATH 上的 cnb）
//        --timeout-mins 150 --poll-secs 30 --force --title "..."

import { parseArgs } from 'node:util'
import { formatGateSummary } from './gate-summary'

// ---------------------------------------------------------------------------
// 常量（启用面：z-h-ai/polo 为 CNB 备援仓，源仓库在 GitHub z-h-ai/polo）
// ---------------------------------------------------------------------------

export const CNB_REPO = 'z-h-ai/polo'
export const CNB_EVENT = 'api_trigger_gate'
export const CNB_GIT_URL = 'https://cnb.cool/z-h-ai/polo.git'
export const DEFAULT_BRANCH = 'dev'
/** POO-621：云门等待预算 150 分钟，CNB 备援沿用同一口径。 */
export const DEFAULT_TIMEOUT_MINS = 150
export const DEFAULT_POLL_SECS = 30
/** 结论行固定带的标注：CNB 无 mac 机器，测试段结论不覆盖 mac 专属段。 */
export const MAC_COVERAGE_NOTE = '不含macOS段'

export type BuildStatus = 'success' | 'failure' | 'cancel' | 'running' | 'unknown'
export type GateVerdict = 'GREEN' | 'RED' | 'LOST'

export interface ExecResult {
  code: number
  stdout: string
  stderr: string
}
export type Exec = (cmd: string[], opts?: { timeoutMs?: number }) => Promise<ExecResult>

// ---------------------------------------------------------------------------
// 纯函数（单测面；执行器可注入——零网络零真实 cnb 的干跑）
// ---------------------------------------------------------------------------

export function resolveCnbCli(flagValue?: string): string {
  return flagValue || process.env.CNB_CLI || 'cnb'
}

export function assertFullSha(sha: string): string {
  if (!/^[0-9a-f]{40}$/i.test(sha)) {
    throw new Error(`提交号必须是 40 位十六进制（POO-621 派发契约），收到：${sha}`)
  }
  return sha.toLowerCase()
}

/** git 直推命令（不经 GitHub）：一次性 -c 挂 cnb credential helper，token 不落仓库配置。 */
export function buildPushArgs(opts: {
  cnbCli: string
  gitUrl: string
  branch: string
  sha: string
  force?: boolean
}): string[] {
  return [
    'git',
    '-c',
    `credential.helper=!${opts.cnbCli} git-credential`,
    'push',
    ...(opts.force ? ['--force'] : []),
    opts.gitUrl,
    `${opts.sha}:refs/heads/${opts.branch}`,
  ]
}

/** 触发命令：--sha 钉提交号，--sync false 立即拿构建号再轮询。 */
export function buildStartBuildArgs(opts: {
  cnbCli: string
  repo: string
  branch: string
  sha: string
  event?: string
  title?: string
}): string[] {
  return [
    opts.cnbCli,
    'build',
    'start-build',
    '-v',
    '--repo',
    opts.repo,
    '--branch',
    opts.branch,
    '--event',
    opts.event ?? CNB_EVENT,
    '--sha',
    opts.sha,
    '--title',
    opts.title ?? `CNB 备援测试段门禁 ${opts.sha.slice(0, 7)} ${opts.branch}`,
    '--sync',
    'false',
  ]
}

export function buildPollArgs(opts: { cnbCli: string; repo: string; sn: string }): string[] {
  return [opts.cnbCli, 'build', 'get-build-status', '-v', '--repo', opts.repo, '--sn', opts.sn]
}

/**
 * 从 start-build 输出抽构建号与链接。CLI 的 -v 输出是 JSON；解析失败再退
 * 正则（构建号形如 cnb-4fe-1kb34dr64）。抽不到返回空对象（由调用方按失联
 * 处理）。
 */
export function parseStartBuildOutput(text: string): { sn?: string; url?: string } {
  const fromJson = parseLooseJson(text)
  if (fromJson) {
    const data = (fromJson.data ?? fromJson) as Record<string, unknown>
    const sn = str(data.sn) ?? str(data.buildSn) ?? str(data.buildNumber)
    const url =
      str(data.buildLogUrl) ?? str(data.url) ?? str(data.webUrl) ?? str(data.link) ?? undefined
    if (sn || url) return { sn, url }
  }
  const snMatch = text.match(/\b(cnb-[0-9a-zA-Z]+-[0-9a-zA-Z]+)\b/)
  const urlMatch = text.match(/https?:\/\/[^\s"']+/)
  return { sn: snMatch?.[1], url: urlMatch?.[0] }
}

export interface BuildStatusReport {
  status: BuildStatus
  /** 构建提交号（响应里带才填；用于树哈希二次比对） */
  sha?: string
  /** 逐流水线（名，状态）摘录；失败清单用 */
  pipelines: Array<{ name: string; status: string }>
}

/**
 * get-build-status -v 输出 → 构建状态。注意顶层 JSON 的 status 是 HTTP
 * 码（200），构建状态在 data.status —— 绝不能拿顶层值当结论。
 */
export function parseBuildStatusJson(text: string): BuildStatusReport {
  const top = parseLooseJson(text)
  const data = (top?.data ?? top ?? {}) as Record<string, unknown>
  if (!top) {
    // 非 JSON：退化为文本嗅探（只认 data: 之后的 status: 行，避开 CLI 的
    // 顶层「status: 200」HTTP 行）。
    const m = text.match(/^\s{2,}status:\s*(\S+)\s*$/m)
    return { status: normalizeBuildStatus(m?.[1] ?? ''), pipelines: [] }
  }
  const pipelinesRaw = (data.pipelinesStatus ?? {}) as Record<
    string,
    { name?: unknown; status?: unknown }
  >
  const pipelines = Object.values(pipelinesRaw).map((p) => ({
    name: str(p.name) ?? '(unknown)',
    status: str(p.status) ?? '(unknown)',
  }))
  return {
    status: normalizeBuildStatus(str(data.status) ?? ''),
    sha: str(data.sha),
    pipelines,
  }
}

export function normalizeBuildStatus(raw: string): BuildStatus {
  const v = raw.trim().toLowerCase()
  if (v === 'success' || v === 'ok') return 'success'
  if (v === 'error' || v === 'failure' || v === 'fail' || v === 'failed') return 'failure'
  if (v === 'cancel' || v === 'cancelled' || v === 'canceled') return 'cancel'
  if (v === 'pending' || v === 'running' || v === 'queue' || v === 'init') return 'running'
  return 'unknown'
}

/** 出口码契约（POO-621）：绿=0、红=1、其余（取消/失联/未知）=2。 */
export function verdictExitCode(status: BuildStatus): number {
  if (status === 'success') return 0
  if (status === 'failure') return 1
  return 2
}

export function statusToVerdict(status: BuildStatus): GateVerdict {
  if (status === 'success') return 'GREEN'
  if (status === 'failure') return 'RED'
  return 'LOST'
}

/** 结论行：四字段汇总之后单起一行，带树哈希与 mac 覆盖标注（POO-622 口径）。 */
export function buildConclusionLine(opts: {
  verdict: GateVerdict
  expectedTree: string
  builtSha?: string
  builtTree?: string
  sn?: string
  url?: string
}): string {
  const builtSha = opts.builtSha ?? '(响应未带，按 --sha 钉定)'
  const builtTree = opts.builtTree ?? opts.expectedTree
  const sn = opts.sn ? ` sn=${opts.sn}` : ''
  const url = opts.url ? ` 日志=${opts.url}` : ''
  return (
    `结论 CNB_GATE ${opts.verdict} 期望树=${opts.expectedTree} ` +
    `构建树=${builtTree} 构建=${builtSha}${sn}${url} （${MAC_COVERAGE_NOTE}）`
  )
}

/**
 * 一次性启用指引（POO-621 定案 7：凭据属启用面，脚本缺失凭据时打指引，
 * 不阻塞主力线；绝不臆造凭据或代填 token）。
 *
 * 建仓实测注（2026-12-30）：CLI 建仓被 CNB 高风险门禁拦——
 * errcode 10025「High-risk operation, only supported by the user in person.
 * Application cnb_cli is missing required scopes: group-resource:rw」——
 * 建仓必须用户在 CNB 网页端亲自完成，指引据此写。
 */
export function enableGuide(opts: {
  authMissing?: boolean
  repoMissing?: boolean
  pushFailed?: boolean
  cli: string
  repo: string
  gitUrl: string
}): string {
  const reasons: string[] = []
  if (opts.authMissing) reasons.push('cnb CLI 未登录或不可用')
  if (opts.repoMissing) reasons.push(`CNB 仓库 ${opts.repo} 不存在或不可见`)
  if (opts.pushFailed) reasons.push('git 直推被拒（凭据或权限）')
  const head = `CNB 备援尚未启用（${reasons.join('；') || '原因不明'}）。一次性启用步骤（只需一次，本脚本不代填凭据）：`
  const lines = [
    head,
    `  1. 登录检查：${opts.cli} status；未登录则 ${opts.cli} login`,
    `  2. 建仓（用户在 CNB 网页端亲自建——CLI 建仓被 CNB 高风险门禁拦，2026-12-30 实测`,
    `     errcode 10025「only supported by the user in person」＋缺 group-resource:rw 作用域）：`,
    `     在 ${opts.repo.split('/')[0]} 组下建 ${opts.repo.split('/')[1]}，可见性 Private（参照 polo-admin 先例），`,
    `     描述建议：「polo 业务仓的 CNB 备援镜像（测试段流水线用），源仓库在 GitHub z-h-ai/polo」`,
    `  3. git 凭据走 cnb CLI credential helper（本脚本按一次性 -c 携带，不写仓库配置；`,
    `     要持久化可自行：git config --global credential.https://cnb.cool.helper '!<cnb CLI 绝对路径> git-credential'）`,
    `  4. 自检（零远端写入）：bun scripts/release-gate-cnb.ts --dry-run`,
    `  5. 真跑：bun scripts/release-gate-cnb.ts --branch <分支名> [--sha <40位提交号>]`,
    `  背景与分工：.agents/skills/polo-ai-client-release-lane/references/cnb-fallback.md`,
  ]
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// 解析小件
// ---------------------------------------------------------------------------

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined
}

/** 输出里可能混有非 JSON 行；取第一个能整体解析成对象的子串。 */
function parseLooseJson(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trim()
  if (trimmed.startsWith('{')) {
    try {
      return JSON.parse(trimmed) as Record<string, unknown>
    } catch {
      /* fallthrough */
    }
  }
  const start = text.indexOf('{')
  if (start < 0) return undefined
  // 从最早的花括号起做递增尝试（JSON 外可能有 CLI 前缀行）。
  let depth = 0
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(start, i + 1)) as Record<string, unknown>
        } catch {
          return undefined
        }
      }
    }
  }
  return undefined
}

// ---------------------------------------------------------------------------
// 执行器（可注入）
// ---------------------------------------------------------------------------

export interface RunDeps {
  exec: Exec
  /** 轮询间隔等待（注入以便测试瞬时完成） */
  sleep: (ms: number) => Promise<void>
  now: () => number
  log: (line: string) => void
}

export const defaultDeps: RunDeps = {
  exec: async (cmd, opts) => {
    const proc = Bun.spawn(cmd, {
      stdout: 'pipe',
      stderr: 'pipe',
      ...(opts?.timeoutMs ? { timeout: opts.timeoutMs } : {}),
    })
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    return { code: await proc.exited, stdout, stderr }
  },
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
  log: (line) => console.log(line),
}

// ---------------------------------------------------------------------------
// CLI 主流程
// ---------------------------------------------------------------------------

const USAGE = `用法：bun scripts/release-gate-cnb.ts [选项]
  --branch <名>          推送与触发的分支（缺省当前分支；须与 .cnb.yml 分支键匹配：dev 或 gate/*）
  --sha <40位>           钉住的提交号（缺省当前 HEAD）
  --repo <路径>          CNB 仓库（缺省 ${CNB_REPO}）
  --git-url <url>        CNB git 远端（缺省 ${CNB_GIT_URL}）
  --cnb-cli <路径>       cnb CLI（缺省 $CNB_CLI 或 PATH 上的 cnb）
  --title <文本>         构建标题
  --timeout-mins <n>     轮询预算（缺省 ${DEFAULT_TIMEOUT_MINS}，POO-621 口径）
  --poll-secs <n>        轮询间隔（缺省 ${DEFAULT_POLL_SECS}）
  --force                git push --force（非快进时用，缺省关）
  --dry-run              只打印计划与树哈希，零远端写入
  --help                 本说明
出口码：绿=0 红=1 失联/本地设置缺失=2`

interface ResolvedOptions {
  branch?: string
  sha?: string
  repo: string
  gitUrl: string
  cnbCliFlag?: string
  title?: string
  timeoutMins: number
  pollSecs: number
  force: boolean
  dryRun: boolean
}

function parseArgv(argv: string[]): ResolvedOptions {
  const { values } = parseArgs({
    args: argv,
    options: {
      branch: { type: 'string' },
      sha: { type: 'string' },
      repo: { type: 'string' },
      'git-url': { type: 'string' },
      'cnb-cli': { type: 'string' },
      title: { type: 'string' },
      'timeout-mins': { type: 'string' },
      'poll-secs': { type: 'string' },
      force: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      help: { type: 'boolean' },
    },
    allowPositionals: false,
  })
  const num = (raw: string | undefined, fallback: number): number => {
    const n = Number(raw ?? fallback)
    return Number.isFinite(n) && n > 0 ? n : fallback
  }
  return {
    branch: values.branch,
    sha: values.sha,
    repo: values.repo ?? CNB_REPO,
    gitUrl: values['git-url'] ?? CNB_GIT_URL,
    cnbCliFlag: values['cnb-cli'],
    title: values.title,
    timeoutMins: num(values['timeout-mins'], DEFAULT_TIMEOUT_MINS),
    pollSecs: num(values['poll-secs'], DEFAULT_POLL_SECS),
    force: values.force === true,
    dryRun: values['dry-run'] === true,
  }
}

async function git(
  deps: RunDeps,
  args: string[],
  opts: { timeoutMs?: number } = {},
): Promise<string> {
  const res = await deps.exec(['git', ...args], { timeoutMs: opts.timeoutMs ?? 15_000 })
  if (res.code !== 0) {
    throw new Error(`git ${args.join(' ')} 失败（退出码 ${res.code}）：${res.stderr.trim()}`)
  }
  return res.stdout.trim()
}

/**
 * 主流程。返回出口码；所有本地设置/凭据问题走 2＋启用指引，绝不臆造凭据。
 */
export async function run(argv: string[], deps: RunDeps = defaultDeps): Promise<number> {
  let opts: ResolvedOptions
  try {
    opts = parseArgv(argv)
  } catch (error) {
    deps.log(`参数错误：${error instanceof Error ? error.message : String(error)}`)
    deps.log(USAGE)
    return 2
  }
  const cnbCli = resolveCnbCli(opts.cnbCliFlag)

  let sha: string
  try {
    sha = assertFullSha(opts.sha ?? (await git(deps, ['rev-parse', 'HEAD'])))
  } catch (error) {
    deps.log(error instanceof Error ? error.message : String(error))
    return 2
  }
  let branch: string
  try {
    branch = opts.branch ?? (await git(deps, ['rev-parse', '--abbrev-ref', 'HEAD']))
  } catch {
    branch = DEFAULT_BRANCH
  }
  if (!branch || branch === 'HEAD') {
    deps.log('当前在分离 HEAD 上，请用 --branch 显式指定分支（须与 .cnb.yml 分支键匹配：dev 或 gate/*）')
    return 2
  }

  let expectedTree: string
  try {
    expectedTree = await git(deps, ['rev-parse', `${sha}^{tree}`])
  } catch (error) {
    deps.log(`树哈希不可得（${error instanceof Error ? error.message : String(error)}）`)
    return 2
  }

  const pushArgs = buildPushArgs({ cnbCli, gitUrl: opts.gitUrl, branch, sha, force: opts.force })
  const startArgs = buildStartBuildArgs({
    cnbCli,
    repo: opts.repo,
    branch,
    sha,
    title: opts.title,
  })

  if (opts.dryRun) {
    deps.log('dry-run：以下命令将被执行（本次未写任何远端）：')
    deps.log(`  ${pushArgs.join(' ')}`)
    deps.log(`  ${startArgs.join(' ')}`)
    deps.log(`  轮询：${['<cnb>', 'build', 'get-build-status', '-v', '--repo', opts.repo, '--sn', '<sn>'].join(' ')}（每 ${opts.pollSecs}s，至多 ${opts.timeoutMins}m）`)
    deps.log(`期望树=${expectedTree}（提交 ${sha}，分支 ${branch}）→ 结论行带该树哈希`)
    return 0
  }

  // —— 以下为真实路径 ——

  const status = await deps.exec([cnbCli, 'status'], { timeoutMs: 15_000 })
  if (status.code !== 0) {
    deps.log(
      enableGuide({
        authMissing: true,
        cli: cnbCli,
        repo: opts.repo,
        gitUrl: opts.gitUrl,
      }),
    )
    return 2
  }
  const repoInfo = await deps.exec([cnbCli, 'repositories', 'get-by-id', '--repo', opts.repo], {
    timeoutMs: 30_000,
  })
  if (repoInfo.code !== 0) {
    deps.log(
      enableGuide({
        repoMissing: true,
        cli: cnbCli,
        repo: opts.repo,
        gitUrl: opts.gitUrl,
      }),
    )
    return 2
  }

  // 首推是全量历史（本仓 pack 约 880MB），给足 60 分钟；后续为增量。
  const push = await deps.exec(pushArgs, { timeoutMs: 3_600_000 })
  if (push.code !== 0) {
    deps.log(`git 直推 CNB 失败（退出码 ${push.code}）：${push.stderr.trim().slice(-2000)}`)
    deps.log(
      enableGuide({ pushFailed: true, cli: cnbCli, repo: opts.repo, gitUrl: opts.gitUrl }),
    )
    return 2
  }
  deps.log(`已直推 ${sha.slice(0, 7)} → ${opts.gitUrl} 分支 ${branch}`)

  const start = await deps.exec(startArgs, { timeoutMs: 60_000 })
  if (start.code !== 0) {
    deps.log(`start-build 失败（退出码 ${start.code}）：${(start.stderr || start.stdout).trim().slice(-2000)}`)
    return 2
  }
  const started = parseStartBuildOutput(start.stdout)
  const sn = started.sn
  if (!sn) {
    deps.log(`start-build 未返回构建号（失联类），原始输出：${start.stdout.trim().slice(-2000)}`)
    return 2
  }
  const url = started.url ?? `https://cnb.cool/${opts.repo}/-/build/logs/${sn}`
  deps.log(`构建已触发 sn=${sn} 日志=${url}`)

  // 轮询到终态；连读失败（网络抖动等）容忍 3 次以内。
  const deadline = deps.now() + opts.timeoutMins * 60_000
  let consecutiveErrors = 0
  let report: BuildStatusReport | undefined
  while (deps.now() < deadline) {
    const res = await deps.exec(buildPollArgs({ cnbCli, repo: opts.repo, sn }), {
      timeoutMs: 30_000,
    })
    if (res.code !== 0) {
      consecutiveErrors++
      if (consecutiveErrors > 3) {
        deps.log(`连续 ${consecutiveErrors} 次轮询失败，按失联处理：${res.stderr.trim().slice(-500)}`)
        deps.log(
          formatGateSummary({
            verdict: 'red',
            counts: 'CNB测试段 失联',
            countsKey: '段',
            failures: [`轮询不可达 sn=${sn}`],
            failuresKey: '失败',
            logPath: url,
          }),
        )
        deps.log(
          buildConclusionLine({
            verdict: 'LOST',
            expectedTree,
            sn,
            url,
          }),
        )
        return 2
      }
      await deps.sleep(opts.pollSecs * 1_000)
      continue
    }
    consecutiveErrors = 0
    report = parseBuildStatusJson(res.stdout)
    if (report.status === 'running' || report.status === 'unknown') {
      await deps.sleep(opts.pollSecs * 1_000)
      continue
    }
    break
  }

  if (!report || (report.status !== 'success' && report.status !== 'failure')) {
    // 超时或取消：失联类，停下等（POO-621 失联政策）。
    const terminal = report?.status === 'cancel' ? '被取消' : `等待超时（${opts.timeoutMins} 分钟）`
    deps.log(`CNB 构建 ${sn} ${terminal}`)
    deps.log(
      formatGateSummary({
        verdict: 'red',
        counts: 'CNB测试段 失联',
        countsKey: '段',
        failures: [terminal],
        failuresKey: '失败',
        logPath: url,
      }),
    )
    deps.log(buildConclusionLine({ verdict: 'LOST', expectedTree, sn, url }))
    return 2
  }

  // 树绑定（POO-622 口径）：构建响应带 sha 时核对构建树 == 期望树。
  let builtTree = expectedTree
  let mismatch = false
  if (report.sha) {
    try {
      builtTree = await git(deps, ['rev-parse', `${report.sha}^{tree}`])
      mismatch = builtTree !== expectedTree
    } catch {
      // 本地没有该提交对象（例如 --sha 与推送分支不一致的异常路径）——记失联面
      mismatch = true
      builtTree = '(本地无该提交对象，树不可比)'
    }
  }
  const verdict: GateVerdict = mismatch ? 'RED' : statusToVerdict(report.status)
  const exitCode = mismatch ? 1 : verdictExitCode(report.status)

  const failedPipelines = report.pipelines
    .filter((p) => !['success', 'skipped'].includes(p.status.toLowerCase()))
    .map((p) => `${p.name}:${p.status}`)
  deps.log(
    formatGateSummary({
      verdict: verdict === 'GREEN' ? 'green' : 'red',
      counts: `CNB测试段 ${verdict === 'GREEN' ? '3段流水线绿' : '红'}`,
      countsKey: '段',
      failures:
        verdict === 'GREEN'
          ? []
          : mismatch
            ? [`树不匹配 期望=${expectedTree} 构建=${builtTree}`]
            : failedPipelines.length > 0
              ? failedPipelines
              : [`build-status=${report.status}`],
      failuresKey: '失败',
      logPath: url,
    }),
  )
  deps.log(
    buildConclusionLine({
      verdict,
      expectedTree,
      builtSha: report.sha,
      builtTree,
      sn,
      url,
    }),
  )
  return exitCode
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

if (import.meta.main) {
  const argv = Bun.argv.slice(2)
  if (argv.includes('--help')) {
    console.log(USAGE)
    process.exit(0)
  }
  const code = await run(argv)
  process.exit(code)
}
