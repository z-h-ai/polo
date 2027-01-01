#!/usr/bin/env bun

// POO-623/628 — CNB 测试主力直推＋认领＋轮询器（测试段主力执行位，POO-621 r3：
// 用户裁决 CNB 升测试主力；跑与不跑仍是显式选择，不自动切；判据绑定与
// .cnb.yml blob 机器守卫第二批实现）。
//
// 链路（只推不触发，POO-623 审查定案）：本地 git 直推 CNB 命名远端 cnb
// （不经 GitHub）→ push 事件自动触发 .cnb.yml 构建 → `cnb build
// get-build-logs --sha <sha> --sourceRef <分支>` 认领该构建拿构建号 →
// 轮询 `cnb build get-build-status` 到终态 → 四字段汇总＋结论行带树哈希。
// 不走 start-build/api 触发：同一推送会同时产生 push 构建与 api 构建，
// 两条构建抢同一把锁（先到先占），后到的排队 30 分钟后假红。
//
// 树绑定（POO-622 口径）：get-build-status 的 data 只有 status/pipelinesStatus
// （2026-12-30 实测无 sha），终态后改调 `get-build-logs --sn <构建号>` 读
// 构建提交号，本地 git cat-file 换算树与期望树比对；拿不到构建树时结论行
// 写「构建树=(未核对)」且退出 2，绝不放行 GREEN。
//
// 流水线本体在 .cnb.yml（dev 与 gate/* 两个分支键，只有 push 事件）；本
// 脚本只负责「推上去＋认领＋等结论」。分支键必须与直推分支名一致（CNB
// checkout 只取触发分支），所以主用 dev，冒烟/补轮走 gate/*。
//
// 出口码（POO-621 派发契约）：绿=0；红=1；失联/等待超时/本地设置缺失=2
// （四字段 verdict 用 lost 区分失联面；凭据或仓库缺失时打一次性启用指引
// 后退出，绝不臆造凭据）。
//
// 凭据边界：git 推送经 cnb CLI 的 credential helper（`git -c
// credential.helper='!<cnb> git-credential' push cnb …`，一次性 -c，不写
// 仓库配置）；token 只存在于 cnb CLI 本地登录态，不落盘、不进日志。
//
// 安全边界（硬性）：缺省只读不动远端——--dry-run 打印将要执行的命令＋树
// 哈希后退出；真实推送必须显式不带 --dry-run。本脚本不做任何 GitHub 操作。
//
// 用法：
//   bun scripts/release-gate-cnb.ts --dry-run          # 只打印计划（零远端写入）
//   bun scripts/release-gate-cnb.ts                    # 当前分支头推 CNB 跑一轮
//   bun scripts/release-gate-cnb.ts --branch gate/poo623-smoke --sha <40位>
//   选项：--repo z-h-ai/polo --git-url https://cnb.cool/z-h-ai/polo.git
//        --cnb-cli <路径>（缺省 $CNB_CLI 或 PATH 上的 cnb）
//        --timeout-mins 360 --poll-secs 30 --force --title "..."
//        --reclaim-new（POO-673 附带修）：只认「本次推送新触发的构建」——同
//        sha 重推不产生 ref 变化（git up-to-date，无 push 事件），CNB 不会
//        触发新构建；缺省认领会捞到旧构建轮询旧结论（重挂语义，适合「推送
//        后脚本中断、重新接上看进度」）。真重跑＝换 gate 分支名或追加新提交
//        后配本参数断言 freshness；捞不到新构建＝显性失联＋重跑指引。

import { parseArgs } from 'node:util'
import { formatGateSummary } from './gate-summary'

// ---------------------------------------------------------------------------
// 常量（启用面：z-h-ai/polo 为 CNB 主力测试仓，源仓库在 GitHub z-h-ai/polo）
// ---------------------------------------------------------------------------

export const CNB_REPO = 'z-h-ai/polo'
export const CNB_GIT_URL = 'https://cnb.cool/z-h-ai/polo.git'
/** git 推送用的命名远端（启用指引第 3 步：git remote add cnb <CNB_GIT_URL>）。 */
export const CNB_REMOTE = 'cnb'
/**
 * 轮询等待预算。流水线段预算合计 330 分钟（toolchain 20 + install 30 +
 * validate 30 + lanes 150 + isolated 90 + summary 10），预算必须盖住它。
 */
export const DEFAULT_TIMEOUT_MINS = 360
export const DEFAULT_POLL_SECS = 30
/** push 事件构建登记有延迟，认领（get-build-logs 按 sha+分支查询）预算。 */
export const CLAIM_BUDGET_SECS = 300
/** 三个 gate 段（阶段明细里没全出现＝等锁超时或段未跑到，不是测试红）。 */
export const GATE_STAGE_NAMES = ['gate-validate-ci', 'gate-test-lanes', 'gate-isolated']
/** 结论行固定带的标注：CNB 无 mac 机器，测试段结论不覆盖 mac 专属段。 */
export const MAC_COVERAGE_NOTE = '不含 macOS 段，mac 结论未覆盖'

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

/** 分支必须落在已配置流水线的分支键上（dev 或 gate/*），否则 CNB 不会跑。 */
export function assertGateBranch(branch: string): string {
  if (branch === 'dev' || branch.startsWith('gate/')) return branch
  throw new Error(
    `分支 ${branch} 不在流水线分支键上（只认 dev 或 gate/*，见 .cnb.yml）；用 --branch 指定合法分支`,
  )
}

/**
 * git 直推命令（不经 GitHub）：命名远端 + 一次性 -c 挂 cnb credential
 * helper，token 不落仓库配置。先 `-c credential.helper=`（置空）清掉已
 * 累积的 helper 再追加——实测（2026-12-30）osxkeychain 等全局 helper 会
 * 先于脚本 helper 被调用，钥匙串里的旧 cnb.cool 条目会抢先出旧 token。
 */
export function buildPushArgs(opts: {
  cnbCli: string
  remote: string
  branch: string
  sha: string
  force?: boolean
}): string[] {
  return [
    'git',
    '-c',
    'credential.helper=',
    '-c',
    `credential.helper=!${opts.cnbCli} git-credential`,
    'push',
    ...(opts.force ? ['--force'] : []),
    opts.remote,
    `${opts.sha}:refs/heads/${opts.branch}`,
  ]
}

/** 认领命令：push 事件自动触发的构建按提交号＋触发分支查（拿构建号）。 */
export function buildClaimArgs(opts: { cnbCli: string; repo: string; branch: string; sha: string }): string[] {
  return [
    opts.cnbCli,
    'build',
    'get-build-logs',
    '-v',
    '--repo',
    opts.repo,
    '--sha',
    opts.sha,
    '--sourceRef',
    opts.branch,
  ]
}

/** 终态后按构建号再查一次：get-build-status 不带提交号（实测），从这里读构建 sha。 */
export function buildLogsBySnArgs(opts: { cnbCli: string; repo: string; sn: string }): string[] {
  return [opts.cnbCli, 'build', 'get-build-logs', '-v', '--repo', opts.repo, '--sn', opts.sn]
}

// ── POO-628（r3.2 第 2 条）机器守卫：拒推 .cnb.yml blob ≠ origin/dev 的分支 ──
// 残余伪造面（与 GHA「推改过 workflow 的分支」同款同级）：推一个自带流水线
// 定义的分支到 CNB 造 success 构建＝显性可审计伪造。守卫把「顺手抄近路」拦在
// 机器上：被推提交的 .cnb.yml 必须与 origin/dev 的逐字节一致（blob 相等），
// 要改流水线先改 dev。手推绕过脚本属显性（push 留痕可审计）。设计内代价：
// .cnb.yml 变更后比它旧的提交（如「最近发布提交」补轮）被拒——先合 .cnb.yml
// 变更进 dev 再补轮。
export interface CnbYmlGuardBlobs {
  /** 被推提交的 .cnb.yml blob（git rev-parse <sha>:.cnb.yml；读不到＝null）。 */
  headBlob: string | null
  /** origin/dev 的 .cnb.yml blob（git rev-parse origin/dev:.cnb.yml；读不到＝null）。 */
  devBlob: string | null
}

export function cnbYmlGuardVerdict(blobs: CnbYmlGuardBlobs): { ok: true } | { ok: false; message: string } {
  if (blobs.devBlob === null) {
    return {
      ok: false,
      message:
        '读不到 origin/dev 的 .cnb.yml（git rev-parse origin/dev:.cnb.yml 失败）——守卫需要与 dev 比对，先 git fetch origin dev 后重跑',
    }
  }
  if (blobs.headBlob === null) {
    return {
      ok: false,
      message: '读不到被推提交的 .cnb.yml（git rev-parse <sha>:.cnb.yml 失败）——被推提交里没有流水线定义，拒推',
    }
  }
  if (blobs.headBlob !== blobs.devBlob) {
    return {
      ok: false,
      message: `.cnb.yml 与 origin/dev 不一致（被推提交 ${blobs.headBlob.slice(0, 12)} ≠ dev ${blobs.devBlob.slice(0, 12)}）——自带流水线的分支造绿属显性可审计伪造，守卫拒推；要改流水线先改 dev。注：.cnb.yml 变更后比它旧的提交（如「最近发布提交」补轮）被拒属设计内`,
    }
  }
  return { ok: true }
}

export function buildPollArgs(opts: { cnbCli: string; repo: string; sn: string }): string[] {
  return [opts.cnbCli, 'build', 'get-build-status', '-v', '--repo', opts.repo, '--sn', opts.sn]
}

// ── CNB CLI -v 输出解析（2026-12-30 首跑实测收敛）──────────────────────────
// 实测：`-v` 的 stdout 是一份完整 JSON 文档（无前缀行、stderr 为空）——
// {status(HTTP 码), trace, header, contentType, data}；build/logs 载荷在
// data.data（记录数组，顶层另带 hasMore/timestamp），status 载荷在
// data.status + data.pipelinesStatus（键值对象）。首跑教训：构建尚未登记时
// 接口返回「成功＋空记录」，旧实现掉到正则兜底把 JSON 头字段 x-cnb-page-size
// 抓成 sn=cnb-page-size——现在只认结构化记录，正则抓取退役（抓不到＝null，
// 调用方按「未登记继续重试／查不到」处理，fail-closed 方向不变）。

export interface CnbBuildLogRecord {
  sn?: string
  sha?: string
  status?: string
  event?: string
  sourceRef?: string
  targetRef?: string
  createTime?: string
  buildLogUrl?: string
}

/** CLI -v 输出 → 顶层 JSON 对象（strict；非 JSON＝传输异常，返回 null）。 */
export function parseCnbCliJson(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text.trim())
    return parsed != null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

/**
 * build/logs 的 -v 输出 → 构建记录数组。主路径＝data.data[]（实测形状）；
 * data 本身是数组时也认（belt，防 CLI 包装层差异）。形状整体认不出＝空数组
 * （fail-closed：空＝没查到，绝不猜）。
 */
export function extractCnbLogRecords(text: string): CnbBuildLogRecord[] {
  const top = parseCnbCliJson(text)
  if (!top) return []
  const payload = isRecord(top.data) ? top.data : top
  const list = Array.isArray(payload.data) ? payload.data : []
  return list.filter(isRecord).map((r) => ({
    sn: str(r.sn) ?? str(r.buildSn),
    sha: str(r.sha) ?? str(r.commitSha) ?? str(r.commitId),
    status: str(r.status) ?? str(r.conclusion),
    event: str(r.event) ?? str(r.triggerEvent) ?? str(r.eventType),
    sourceRef: str(r.sourceRef) ?? str(r.sourceBranch),
    targetRef: str(r.targetRef),
    createTime: str(r.createTime),
    buildLogUrl: str(r.buildLogUrl) ?? str(r.webUrl) ?? str(r.url),
  }))
}

/**
 * 认领（首跑实测口径）：sha 完全相等（大小写不敏感）＋sourceRef 等于 --branch
 * ＋event=push（api_trigger 造的记录拒收——信任链承重件），取 createTime 最新
 * 一条。excludeSns（--reclaim-new，POO-673）：推前快照的既有构建号集合——
 * 只接受不在集合里的构建，即「本次推送新触发的构建」。查无匹配＝null：
 * 调用方继续重试到认领预算（push 构建登记有延迟），预算耗尽按「未查到构建」
 * 走既有指引——绝不从文本抓 sn 顶数。
 */
export function parseBuildClaim(
  text: string,
  opts: { sha: string; branch: string; excludeSns?: ReadonlySet<string> },
): { sn: string; url?: string; sha?: string; createTime?: string } | null {
  const wantSha = opts.sha.toLowerCase()
  const candidates = extractCnbLogRecords(text).filter(
    (r) =>
      r.event === 'push' &&
      r.sn &&
      r.sha?.toLowerCase() === wantSha &&
      r.sourceRef === opts.branch &&
      !opts.excludeSns?.has(r.sn),
  )
  if (candidates.length === 0) return null
  candidates.sort((a, b) => (b.createTime ?? '').localeCompare(a.createTime ?? ''))
  const best = candidates[0]!
  return { sn: best.sn!, url: best.buildLogUrl, sha: best.sha, createTime: best.createTime }
}

/**
 * --reclaim-new 的推前快照：同 sha＋分支＋event=push 的既有构建号全集。
 * 2026-12-31 班教训：同 sha 重推不会产生 ref 变化（git 视为 up-to-date，无
 * push 事件），CNB 不触发新构建；缺省认领会捞到旧构建并轮询旧结论，操作者
 * 误以为「重跑了一轮」。本快照让 --reclaim-new 只认推后新增的构建，捞不到
 * 新构建＝显性失联＋重跑指引，绝不把旧结论冒充新轮次。
 */
export function collectClaimSns(text: string, opts: { sha: string; branch: string }): Set<string> {
  const wantSha = opts.sha.toLowerCase()
  const sns = new Set<string>()
  for (const r of extractCnbLogRecords(text)) {
    if (r.event === 'push' && r.sn && r.sha?.toLowerCase() === wantSha && r.sourceRef === opts.branch) {
      sns.add(r.sn)
    }
  }
  return sns
}

/**
 * build/logs -v 输出 → {sn, url, sha}（结构化记录，首条带任一关键字段的）。
 * 只认结构化记录——正则抓取已退役（sn=cnb-page-size 事故，见上方首跑教训）；
 * 抽不到返回空对象（由调用方按失联处理，绝不猜）。
 */
export function parseBuildLogsOutput(text: string): { sn?: string; url?: string; sha?: string } {
  for (const r of extractCnbLogRecords(text)) {
    if (r.sn || r.sha || r.buildLogUrl) return { sn: r.sn, url: r.buildLogUrl, sha: r.sha }
  }
  return {}
}

export interface StageStatusInfo {
  name: string
  status: string
}
export interface PipelineStatusInfo {
  name: string
  status: string
  /** 阶段级明细（pipelinesStatus[*].stages，实测有阶段名与状态）；失败清单列到阶段级。 */
  stages: StageStatusInfo[]
}
export interface BuildStatusReport {
  status: BuildStatus
  /** 构建提交号（响应里带才填；用于树哈希二次比对） */
  sha?: string
  /** 逐流水线（名，状态，阶段明细）摘录；失败清单用 */
  pipelines: PipelineStatusInfo[]
}

/**
 * get-build-status -v 输出 → 构建状态（实测形状：stdout 单份 JSON 文档，顶层
 * status 是 HTTP 码（200），构建状态在 data.status，pipelinesStatus 是键值
 * 对象）——绝不能拿顶层值当结论；data 里没有提交号（实测），树绑定走
 * get-build-logs --sn。非 JSON（传输异常）＝unknown＋无明细（非终态，轮询
 * 继续／按失联兜底，绝不猜一个结论）。
 */
export function parseBuildStatusJson(text: string): BuildStatusReport {
  const top = parseCnbCliJson(text)
  if (!top) return { status: 'unknown', pipelines: [] }
  const data = (isRecord(top.data) ? top.data : top) as Record<string, unknown>
  const pipelinesRaw = (data.pipelinesStatus ?? {}) as Record<string, Record<string, unknown>>
  const pipelines = Object.values(pipelinesRaw).map((p) => ({
    name: str(p.name) ?? '(unknown)',
    status: str(p.status) ?? '(unknown)',
    stages: extractStages(p.stages),
  }))
  return {
    status: normalizeBuildStatus(str(data.status) ?? ''),
    sha: str(data.sha),
    pipelines,
  }
}

/**
 * pipelinesStatus[*].stages → 阶段级（名，状态）明细。兼容数组与键值对象
 * （值为对象 {name,status} 或直接是状态字符串）两种形状。
 */
export function extractStages(raw: unknown): StageStatusInfo[] {
  if (Array.isArray(raw)) {
    return raw.filter(isRecord).map((s) => ({
      name: str(s.name) ?? '(unknown)',
      status: str(s.status) ?? '(unknown)',
    }))
  }
  if (isRecord(raw)) {
    return Object.entries(raw).map(([key, v]) =>
      isRecord(v)
        ? { name: str(v.name) ?? key, status: str(v.status) ?? '(unknown)' }
        : { name: key, status: str(v) ?? '(unknown)' },
    )
  }
  return []
}

/** 失败清单：阶段级优先（pipeline/stage:status），无阶段明细再退流水线级。 */
export function buildFailureEntries(report: BuildStatusReport): string[] {
  const entries: string[] = []
  for (const p of report.pipelines) {
    const failedStages = p.stages.filter((s) => !isPassStatus(s.status))
    if (failedStages.length > 0) {
      entries.push(...failedStages.map((s) => `${p.name}/${s.name}:${s.status}`))
    } else if (!isPassStatus(p.status)) {
      entries.push(`${p.name}:${p.status}`)
    }
  }
  return entries
}

function isPassStatus(raw: string): boolean {
  return ['success', 'skipped'].includes(raw.trim().toLowerCase())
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

/**
 * cnb status 的登录判定。实测（2026-12-30）：未登录时退出码是 0，靠
 * stdout 里的「未登录」字样区分——所以判定＝退出码为 0 且不含「未登录」。
 */
export function isCnbLoggedIn(res: ExecResult): boolean {
  return res.code === 0 && !res.stdout.includes('未登录')
}

export type RepoLookupKind = 'ok' | 'unauthorized' | 'notFound' | 'error'

/**
 * repositories get-by-id 的失败分类：401＝未登录（给登录指引），404＝仓库
 * 缺失（给建仓指引），其余按仓库不可见处理。
 */
export function classifyRepoLookup(res: ExecResult): RepoLookupKind {
  if (res.code === 0) return 'ok'
  const text = `${res.stdout}\n${res.stderr}`
  if (/\b401\b/.test(text) || /未登录|unauthorized|not\s*logged\s*in/i.test(text)) return 'unauthorized'
  if (/\b404\b/.test(text) || /not\s*found/i.test(text)) return 'notFound'
  return 'error'
}

/**
 * git remote -v 输出 → 远端（名，fetch 地址）清单。行形状：
 * `name<TAB>url (fetch)`。
 */
export function parseGitRemoteList(text: string): Array<{ name: string; url: string }> {
  const out: Array<{ name: string; url: string }> = []
  for (const line of text.split('\n')) {
    const m = line.match(/^(\S+)\t(\S+)\s+\(fetch\)$/)
    if (m) out.push({ name: m[1] as string, url: m[2] as string })
  }
  return out
}

/** 找指向 CNB 主机的远端：优先命名远端 cnb，其次任意指向该主机的远端。 */
export function resolveCnbRemote(
  remoteListText: string,
  host: string,
): { name: string; url: string } | undefined {
  const remotes = parseGitRemoteList(remoteListText)
  return (
    remotes.find((r) => r.name === CNB_REMOTE && r.url.includes(host)) ??
    remotes.find((r) => r.url.includes(host))
  )
}

/** git cat-file commit 输出 → 顶层 tree 行的树哈希。 */
export function parseCommitTree(commitObjectText: string): string | undefined {
  const m = commitObjectText.match(/^tree ([0-9a-f]{40})$/im)
  return m?.[1]?.toLowerCase()
}

/** 四字段汇总的失联形态：出口 2 时总结论用「失联」（POO-622 侧已定该词，
 * 两边必须同词）；gate-summary.ts 是共享文件只认 green/red，失联行在脚本
 * 内本地格式化，四段形状（总结论/数字/失败清单/日志）保持一致。 */
export function formatLostSummary(opts: { failures: string[]; logPath: string }): string {
  const failures = opts.failures.length > 0 ? opts.failures.join(',') : '无'
  return [`总结论=失联`, `段=CNB测试段 失联`, `失败=${failures}`, `日志=${opts.logPath}`].join(' | ')
}

/** 结论行：四字段汇总之后单起一行，带树哈希与 mac 覆盖标注（POO-622 口径）。
 * 构建树只在核对过后才填——拿不到时不把期望树冒充构建树，写 (未核对)。 */
export function buildConclusionLine(opts: {
  verdict: GateVerdict
  expectedTree: string
  builtSha?: string
  builtTree?: string
  sn?: string
  url?: string
}): string {
  const builtSha = opts.builtSha ?? '(响应未带)'
  const builtTree = opts.builtTree ?? '(未核对)'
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
  remoteMissing?: boolean
  pushFailed?: boolean
  cli: string
  repo: string
  gitUrl: string
}): string {
  const reasons: string[] = []
  if (opts.authMissing) reasons.push('cnb CLI 未登录或不可用')
  if (opts.repoMissing) reasons.push(`CNB 仓库 ${opts.repo} 不存在或不可见`)
  if (opts.remoteMissing) reasons.push(`本仓 git 远端没有指向 ${hostOf(opts.gitUrl)} 的远端（缺 cnb 命名远端）`)
  if (opts.pushFailed) reasons.push('git 直推被拒（凭据或权限）')
  const head = `CNB 备援尚未启用（${reasons.join('；') || '原因不明'}）。一次性启用步骤（只需一次，本脚本不代填凭据）：`
  const lines = [
    head,
    `  1. 登录检查：${opts.cli} status；未登录则 ${opts.cli} login`,
    `  2. 建仓（用户在 CNB 网页端亲自建——CLI 建仓被 CNB 高风险门禁拦，2026-12-30 实测`,
    `     errcode 10025「only supported by the user in person」＋缺 group-resource:rw 作用域）：`,
    `     在 ${opts.repo.split('/')[0]} 组下建 ${opts.repo.split('/')[1]}，可见性 Private（参照 polo-admin 先例），`,
    `     描述建议：「polo 业务仓的 CNB 备援镜像（测试段流水线用），源仓库在 GitHub z-h-ai/polo」`,
    `  3. 加命名远端＋配凭据（脚本按命名远端 ${CNB_REMOTE} 推送，凭据按一次性 -c 携带，不写仓库配置；`,
    `     -c 按「先置空 credential.helper= 再追加」顺序，避免全局 helper 抢先）：`,
    `     git remote add ${CNB_REMOTE} ${opts.gitUrl}`,
    `     要持久化可自行（先对该键设空串重置、再 --add 追加 cnb helper；实测 osxkeychain 等全局`,
    `     helper 会先于后配 helper 被调用，--unset-all 在键不存在时退出码 5 且清不掉通用 osxkeychain）：`,
    `     git config --global credential.https://cnb.cool.helper ''`,
    `     git config --global --add credential.https://cnb.cool.helper '!<cnb CLI 绝对路径> git-credential'`,
    `     （或改用命名远端＋一次性 -c——脚本默认路径，推荐）`,
    `  4. 自检（零远端写入）：bun scripts/release-gate-cnb.ts --dry-run`,
    `  5. 真跑：bun scripts/release-gate-cnb.ts --branch <分支名> [--sha <40位提交号>]`,
    `  背景与分工：.agents/skills/polo-ai-client-release-lane/references/cnb-fallback.md`,
  ]
  return lines.join('\n')
}

function hostOf(gitUrl: string): string {
  try {
    return new URL(gitUrl).host
  } catch {
    return 'cnb.cool'
  }
}

// ---------------------------------------------------------------------------
// 解析小件
// ---------------------------------------------------------------------------

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** 输出里可能混有非 JSON 行；取第一个能整体解析成对象的子串。 */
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
    let proc: Bun.Subprocess<'pipe', 'pipe', 'pipe'>
    try {
      proc = Bun.spawn(cmd, {
        stdout: 'pipe',
        stderr: 'pipe',
        ...(opts?.timeoutMs ? { timeout: opts.timeoutMs } : {}),
      })
    } catch (error) {
      // spawn 异常（ENOENT 等）归一为 127：顶层不炸栈，按本地设置缺失走
      // 指引＋退出 2（2026-12-30 实测：ENOENT 直接抛异常，无此归一时是
      // 无指引的栈＋退出码 1）。
      return {
        code: 127,
        stdout: '',
        stderr: `spawn 失败（按命令不存在处理）：${error instanceof Error ? error.message : String(error)}`,
      }
    }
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
  --branch <名>          直推的分支（缺省当前分支；须与 .cnb.yml 分支键匹配：dev 或 gate/*）
  --sha <40位>           钉住的提交号（缺省当前 HEAD）
  --repo <路径>          CNB 仓库（缺省 ${CNB_REPO}）
  --git-url <url>        CNB git 远端（缺省 ${CNB_GIT_URL}；推送用命名远端，本值用于校验远端主机）
  --cnb-cli <路径>       cnb CLI（缺省 $CNB_CLI 或 PATH 上的 cnb）
  --title <文本>         （保留参数，当前链路不触发构建，仅留兼容）
  --timeout-mins <n>     轮询预算（缺省 ${DEFAULT_TIMEOUT_MINS}，盖住流水线段预算合计 330 分钟）
  --poll-secs <n>        轮询间隔（缺省 ${DEFAULT_POLL_SECS}）
  --force                git push --force（非快进时用，缺省关）
  --reclaim-new          只认「本次推送新触发的构建」作认领结果（真重跑断言，POO-673）。
                         注意：同 sha 重推不产生 ref 变化（git up-to-date，无 push 事件），
                         CNB 不会触发新构建——预算耗尽按失联退出并给重跑指引（换 gate 分支名
                         或追加新提交）；要「重挂旧构建看结论」就别加本参数（缺省行为）。
  --dry-run              只打印计划与树哈希，零远端写入
  --help                 本说明
出口码：绿=0 红=1 失联/本地设置缺失=2（失联面四字段总结论=失联）`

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
  reclaimNew: boolean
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
      'reclaim-new': { type: 'boolean' },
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
    reclaimNew: values['reclaim-new'] === true,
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

/** 本地换算提交树（git cat-file）；拿不到返回 undefined（树未核对面）。 */
async function commitTree(deps: RunDeps, sha: string): Promise<string | undefined> {
  const res = await deps.exec(['git', 'cat-file', 'commit', sha], { timeoutMs: 15_000 })
  if (res.code !== 0) return undefined
  return parseCommitTree(res.stdout)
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

  // 分支：优先 --branch；否则取当前分支——读取失败直接报错，绝不静默回落
  // dev（推错分支＝流水线不跑或跑错线）。
  let branch: string | undefined
  try {
    branch = opts.branch ?? (await git(deps, ['rev-parse', '--abbrev-ref', 'HEAD']))
  } catch (error) {
    deps.log(
      `无法确定当前分支（${error instanceof Error ? error.message : String(error)}）；请用 --branch 显式指定（须为 dev 或 gate/*）`,
    )
    return 2
  }
  if (!branch || branch === 'HEAD') {
    deps.log('当前在分离 HEAD 上，请用 --branch 显式指定分支（须与 .cnb.yml 分支键匹配：dev 或 gate/*）')
    return 2
  }
  try {
    branch = assertGateBranch(branch)
  } catch (error) {
    deps.log(error instanceof Error ? error.message : String(error))
    return 2
  }

  let expectedTree: string
  try {
    expectedTree = await git(deps, ['rev-parse', `${sha}^{tree}`])
  } catch (error) {
    deps.log(`树哈希不可得（${error instanceof Error ? error.message : String(error)}）`)
    return 2
  }

  const pushArgs = buildPushArgs({ cnbCli, remote: CNB_REMOTE, branch, sha, force: opts.force })
  const claimArgs = buildClaimArgs({ cnbCli, repo: opts.repo, branch, sha })

  if (opts.dryRun) {
    deps.log('dry-run：以下命令将被执行（本次未写任何远端）：')
    deps.log(`  ${pushArgs.join(' ')}`)
    deps.log(`  认领：${claimArgs.join(' ')}（push 事件自动触发构建后按 sha+分支认领，预算 ${CLAIM_BUDGET_SECS}s）`)
    if (opts.reclaimNew) {
      deps.log('  --reclaim-new：推前快照同构建 sn，认领只接受推后新增的构建（同 sha 重推不触发新构建——预算耗尽显性失联＋重跑指引）')
    }
    deps.log(`  轮询：${['<cnb>', 'build', 'get-build-status', '-v', '--repo', opts.repo, '--sn', '<sn>'].join(' ')}（每 ${opts.pollSecs}s，至多 ${opts.timeoutMins}m）`)
    deps.log(`  树绑定：终态后 ${['<cnb>', 'build', 'get-build-logs', '-v', '--repo', opts.repo, '--sn', '<sn>'].join(' ')} 读构建提交号 → git cat-file 换算树比对`)
    deps.log(`期望树=${expectedTree}（提交 ${sha}，分支 ${branch}）→ 结论行带该树哈希`)
    // dry-run 是零写入自检：远端未配不拦计划（退出仍 0），但注明启用步骤
    // 未完成，免得「计划正确」被误读为「可以直接真跑」。
    let remoteReady = false
    try {
      remoteReady = resolveCnbRemote(await git(deps, ['remote', '-v']), hostOf(opts.gitUrl)) !== undefined
    } catch {
      remoteReady = false
    }
    if (!remoteReady) {
      deps.log('注：本仓尚未配置指向 cnb.cool 的远端（启用步骤 3：git remote add cnb …）；dry-run 仅本地自检')
    }
    // POO-628 守卫结论预览（评审 P3：dry-run 也可见，但不拦计划——退出仍 0）。
    let dryHeadBlob: string | null = null
    let dryDevBlob: string | null = null
    try {
      dryHeadBlob = (await git(deps, ['rev-parse', `${sha}:.cnb.yml`])).trim()
    } catch {
      dryHeadBlob = null
    }
    try {
      dryDevBlob = (await git(deps, ['rev-parse', 'origin/dev:.cnb.yml'])).trim()
    } catch {
      dryDevBlob = null
    }
    const dryGuard = cnbYmlGuardVerdict({ headBlob: dryHeadBlob, devBlob: dryDevBlob })
    deps.log(`守卫预览：${dryGuard.ok ? 'OK（.cnb.yml 与 origin/dev 一致）' : `将拒推——${dryGuard.message}`}`)
    return 0
  }

  // —— 以下为真实路径 ——

  const status = await deps.exec([cnbCli, 'status'], { timeoutMs: 15_000 })
  if (!isCnbLoggedIn(status)) {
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
  const repoKind = classifyRepoLookup(repoInfo)
  if (repoKind !== 'ok') {
    if (repoKind === 'error') {
      deps.log(`仓库查询失败（退出码 ${repoInfo.code}）：${(repoInfo.stderr || repoInfo.stdout).trim().slice(-500)}`)
    }
    deps.log(
      enableGuide(
        repoKind === 'unauthorized'
          ? { authMissing: true, cli: cnbCli, repo: opts.repo, gitUrl: opts.gitUrl }
          : { repoMissing: true, cli: cnbCli, repo: opts.repo, gitUrl: opts.gitUrl },
      ),
    )
    return 2
  }

  // 推送目标必须是命名远端：cnb CLI 的 git-credential 按 host 出凭据，URL
  // 形式的临时远端在 polo 仓（origin→github.com）下会查不到 cnb.cool 凭据。
  const remoteList = await git(deps, ['remote', '-v'])
  const remote = resolveCnbRemote(remoteList, hostOf(opts.gitUrl))
  if (!remote) {
    deps.log(
      enableGuide({
        remoteMissing: true,
        cli: cnbCli,
        repo: opts.repo,
        gitUrl: opts.gitUrl,
      }),
    )
    return 2
  }
  const pushArgsRemote = buildPushArgs({ cnbCli, remote: remote.name, branch, sha, force: opts.force })

  // POO-628 机器守卫（真实路径前置）：被推提交的 .cnb.yml 必须与 origin/dev
  // 的 blob 一致（标准路径里被推提交＝分支头＝HEAD）。读不到 dev＝拒推；比对
  // 对象是被推提交本身（CNB checkout 取的就是它），比 HEAD 更贴语义。
  let headBlob: string | null = null
  let devBlob: string | null = null
  try {
    headBlob = (await git(deps, ['rev-parse', `${sha}:.cnb.yml`])).trim()
  } catch {
    headBlob = null
  }
  try {
    devBlob = (await git(deps, ['rev-parse', 'origin/dev:.cnb.yml'])).trim()
  } catch {
    devBlob = null
  }
  const ymlGuard = cnbYmlGuardVerdict({ headBlob, devBlob })
  if (!ymlGuard.ok) {
    deps.log(`拒推（POO-628 守卫）：${ymlGuard.message}`)
    return 2
  }

  // --reclaim-new（POO-673 附带修）：推前快照同 sha+分支的既有构建号。同 sha
  // 重推不产生 ref 变化（git up-to-date，无 push 事件），CNB 不触发新构建——
  // 缺省认领会捞到旧构建轮询旧结论，操作者误以为「重跑了一轮」。快照让本
  // 参数只认推后新增的构建；快照本身查不了＝守不住「只认新构建」的承诺，
  // 显性失联退出 2（绝不带着不可靠快照去断言新构建，也绝不静默退化成接受
  // 任意构建——那正是本参数要拦的假重跑）。
  let preExistingSns: ReadonlySet<string> = new Set<string>()
  if (opts.reclaimNew) {
    let snapshot: Set<string> | null = null
    for (let attempt = 0; attempt < 3 && snapshot === null; attempt++) {
      if (attempt > 0) await deps.sleep(opts.pollSecs * 1_000)
      const res = await deps.exec(claimArgs, { timeoutMs: 30_000 })
      if (res.code === 0) snapshot = collectClaimSns(res.stdout, { sha, branch })
    }
    if (snapshot === null) {
      const logPath = `https://cnb.cool/${opts.repo}/-/builds`
      const reason = '--reclaim-new：推前快照查询连续失败，无法断言「只认推后新增的构建」——拒绝本轮（防挂旧构建的假重跑）'
      deps.log(reason)
      deps.log(formatLostSummary({ failures: [reason], logPath }))
      deps.log(buildConclusionLine({ verdict: 'LOST', expectedTree, url: logPath }))
      return 2
    }
    preExistingSns = snapshot
    if (preExistingSns.size > 0) {
      deps.log(
        `--reclaim-new：推前已有 ${preExistingSns.size} 条同构建（${[...preExistingSns].join('、')}），认领只接受推后新增的构建`,
      )
    }
  }

  // 首推是全量历史（本仓 pack 约 880MB），给足 60 分钟；后续为增量。
  const push = await deps.exec(pushArgsRemote, { timeoutMs: 3_600_000 })
  if (push.code !== 0) {
    deps.log(`git 直推 CNB 失败（退出码 ${push.code}）：${push.stderr.trim().slice(-2000)}`)
    deps.log(
      enableGuide({ pushFailed: true, cli: cnbCli, repo: opts.repo, gitUrl: opts.gitUrl }),
    )
    return 2
  }
  deps.log(`已直推 ${sha.slice(0, 7)} → ${remote.url}（远端 ${remote.name}）分支 ${branch}；push 事件将自动触发构建`)

  // 认领：push 构建的登记有延迟，容忍重试到预算为止。只认结构化匹配
  // （sha＋sourceRef＋event=push，createTime 最新；--reclaim-new 时再排除
  // 推前快照）——首跑教训：登记前接口返回「成功＋空记录」，绝不为凑 sn
  // 退化到文本抓取。
  const claimDeadline = deps.now() + CLAIM_BUDGET_SECS * 1_000
  let claimed: { sn?: string; url?: string } = {}
  while (deps.now() < claimDeadline) {
    const res = await deps.exec(claimArgs, { timeoutMs: 30_000 })
    if (res.code === 0) {
      const parsed = parseBuildClaim(res.stdout, { sha, branch, excludeSns: preExistingSns })
      if (parsed) {
        claimed = parsed
        break
      }
    }
    await deps.sleep(opts.pollSecs * 1_000)
  }
  const sn = claimed.sn
  if (!sn) {
    const logPath = `https://cnb.cool/${opts.repo}/-/builds`
    if (opts.reclaimNew) {
      deps.log(
        `认领失败：--reclaim-new 预算 ${CLAIM_BUDGET_SECS}s 内未等到「推后新增的构建」` +
          `（推前已有 ${preExistingSns.size} 条同构建）。同 sha 重推不产生 ref 变化（git up-to-date、无 push 事件），` +
          'CNB 不会触发新构建——真重跑二选一：①换一个 gate 分支名直推（新分支首推必触发）；' +
          '②在该分支追加新提交后推（新 sha 必触发）。要重挂旧构建看结论，去掉 --reclaim-new 再跑（缺省认领语义）。',
      )
      deps.log(formatLostSummary({ failures: ['--reclaim-new：未等到推后新增的构建（同 sha 重推不触发新构建）'], logPath }))
      deps.log(buildConclusionLine({ verdict: 'LOST', expectedTree, url: logPath }))
      return 2
    }
    deps.log(`认领构建失败（push 事件可能未触发流水线，预算 ${CLAIM_BUDGET_SECS}s 内未查到构建）`)
    deps.log(formatLostSummary({ failures: ['构建未认领（无 sn）'], logPath }))
    deps.log(buildConclusionLine({ verdict: 'LOST', expectedTree, url: logPath }))
    return 2
  }
  const url = claimed.url ?? `https://cnb.cool/${opts.repo}/-/build/logs/${sn}`
  deps.log(`已认领构建 sn=${sn} 日志=${url}`)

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
        deps.log(formatLostSummary({ failures: [`轮询不可达 sn=${sn}`], logPath: url }))
        deps.log(buildConclusionLine({ verdict: 'LOST', expectedTree, sn, url }))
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
    deps.log(formatLostSummary({ failures: [terminal], logPath: url }))
    deps.log(buildConclusionLine({ verdict: 'LOST', expectedTree, sn, url }))
    return 2
  }

  // 树绑定（POO-622 口径）：get-build-status 的 data 只有 status/pipelinesStatus
  // （实测无 sha），终态后按 sn 再查一次 get-build-logs 读构建提交号，本地
  // 换算树与期望树比对。核对只在成功路径强制（负责人裁决）：构建本身红时
  // 查不到 sha 也报 RED，不报 LOST。
  let builtSha: string | undefined
  try {
    const logsRes = await deps.exec(buildLogsBySnArgs({ cnbCli, repo: opts.repo, sn }), {
      timeoutMs: 30_000,
    })
    if (logsRes.code === 0) builtSha = parseBuildLogsOutput(logsRes.stdout).sha
  } catch {
    builtSha = undefined
  }
  const builtTree = builtSha ? await commitTree(deps, builtSha) : undefined

  // 终态裁决（顺序即裁决顺序）：
  // 1) 超时归类统一（终审）：三个 gate 段在本流水线里永远 exit 0——任一段
  //    缺失或状态非 success 都说明它没正常跑完（等锁超时/被超时杀/未跑到），
  //    一律判失联退出 2，不按测试红处理；测试红只来自判定段 summary 的退出
  //    码（它失败时构建红，走第 2 步）。
  // 2) 构建红或阶段级闸失败 → RED 退出 1。阶段级闸（P0 复核）：判定段在
  //    stages 末尾，endStages 失败不影响流水线状态（官方语法手册）——所以
  //    构建状态 success 不代表三段全绿，gate 三段全 success 而明细里仍有
  //    error（如 summary 段）时也不放行。
  // 3) 成功路径强制树核对：拿不到构建树 → LOST 退出 2 不放行 GREEN；不匹配
  //    → RED 退出 1；匹配 → GREEN 退出 0。
  const stageStatusByName = new Map<string, string>()
  for (const p of report.pipelines) {
    for (const s of p.stages) {
      if (GATE_STAGE_NAMES.includes(s.name) && !stageStatusByName.has(s.name)) {
        stageStatusByName.set(s.name, s.status)
      }
    }
  }
  const nonSuccessStages = GATE_STAGE_NAMES.filter((name) => {
    const status = stageStatusByName.get(name)
    return status === undefined || status.trim().toLowerCase() !== 'success'
  })
  const failureEntries = buildFailureEntries(report)
  const buildRed = report.status === 'failure'
  const stageRed = report.status === 'success' && failureEntries.length > 0
  const treeMismatch = builtTree !== undefined && builtTree !== expectedTree

  if (nonSuccessStages.length > 0) {
    const detail = nonSuccessStages
      .map((name) => `${name}=${stageStatusByName.get(name) ?? '(明细缺失)'}`)
      .join('、')
    const reason = `gate 段未全部成功（${detail}）——等锁超时、段被超时杀或未跑到，不按测试红处理`
    deps.log(reason)
    deps.log(formatLostSummary({ failures: [reason], logPath: url }))
    deps.log(buildConclusionLine({ verdict: 'LOST', expectedTree, builtSha, sn, url }))
    return 2
  }

  if (buildRed || stageRed) {
    const mismatchEntry = [`树不匹配 期望=${expectedTree} 构建=${builtTree}`]
    const failures =
      failureEntries.length > 0
        ? treeMismatch
          ? [...mismatchEntry, ...failureEntries]
          : failureEntries
        : treeMismatch
          ? mismatchEntry
          : [`build-status=${report.status}`]
    deps.log(
      formatGateSummary({
        verdict: 'red',
        counts: 'CNB测试段 红',
        countsKey: '段',
        failures,
        failuresKey: '失败',
        logPath: url,
      }),
    )
    deps.log(buildConclusionLine({ verdict: 'RED', expectedTree, builtSha, builtTree, sn, url }))
    return 1
  }

  if (!builtSha || !builtTree) {
    deps.log('构建树未核对（构建提交号或本地对象不可得）——不放行 GREEN')
    deps.log(formatLostSummary({ failures: ['构建树未核对'], logPath: url }))
    deps.log(buildConclusionLine({ verdict: 'LOST', expectedTree, builtSha, sn, url }))
    return 2
  }

  if (treeMismatch) {
    deps.log(
      formatGateSummary({
        verdict: 'red',
        counts: 'CNB测试段 红',
        countsKey: '段',
        failures: [`树不匹配 期望=${expectedTree} 构建=${builtTree}`],
        failuresKey: '失败',
        logPath: url,
      }),
    )
    deps.log(buildConclusionLine({ verdict: 'RED', expectedTree, builtSha, builtTree, sn, url }))
    return 1
  }

  deps.log(
    formatGateSummary({
      verdict: 'green',
      counts: 'CNB测试段 3段流水线绿',
      countsKey: '段',
      failures: [],
      failuresKey: '失败',
      logPath: url,
    }),
  )
  deps.log(buildConclusionLine({ verdict: 'GREEN', expectedTree, builtSha, builtTree, sn, url }))
  return 0
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

/** 从 argv 提取 --cnb-cli 的值（两种写法都认：--cnb-cli /x 与 --cnb-cli=/x），
 * 顶层兜底打指引时带实际路径语义。 */
export function cnbCliFromArgv(argv: string[]): string | undefined {
  const eq = argv.find((a) => a.startsWith('--cnb-cli='))
  if (eq !== undefined) return eq.slice('--cnb-cli='.length) || undefined
  const i = argv.indexOf('--cnb-cli')
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : undefined
}

if (import.meta.main) {
  const argv = Bun.argv.slice(2)
  if (argv.includes('--help')) {
    console.log(USAGE)
    process.exit(0)
  }
  let code: number
  try {
    code = await run(argv)
  } catch (error) {
    // 顶层兜底：任何未预期异常按本地设置缺失处理——打指引退出 2，不炸栈
    // （2026-12-30 实测：ENOENT 裸抛是无指引栈＋退出码 1）。指引里的 CLI
    // 路径按 --cnb-cli 实际值解析，不是泛化的「cnb」。
    console.log(`运行异常（按本地设置缺失处理）：${error instanceof Error ? error.message : String(error)}`)
    console.log(
      enableGuide({
        authMissing: true,
        cli: resolveCnbCli(cnbCliFromArgv(argv)),
        repo: CNB_REPO,
        gitUrl: CNB_GIT_URL,
      }),
    )
    code = 2
  }
  process.exit(code)
}
