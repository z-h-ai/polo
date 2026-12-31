#!/usr/bin/env bun

// POO-466: online gate proving that a release tag was issued by the release
// lane issuer (git-flow-release-finish). The remote lane ref
// `refs/release/lane` must exist and point at the exact commit the tag
// targets; anything else is not a number the issuer handed out.
//
// The gate follows the repository switch: a `.release-lane.json` whose
// `enabled` is not true turns the whole release lane off (the pre-push hook
// reads the same file), which is the rollback path for the mechanism.

import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'

export const RELEASE_LANE_REF = 'refs/release/lane'
export const DEFAULT_LANE_REMOTE = 'origin'
export const LANE_CONFIG_PATH = resolve(import.meta.dir, '..', '.release-lane.json')

// POO-622 — 云门（POO-621 评审修订 r2/r2.1）：绿标记与用户放行载体的引用面。
// 绿标记是轻量引用（读取方 fetch 后用 git 算树哈希，避开 annotated 双行坑）；
// override 指向一个标注提交（放行人/理由/期望树写在提交说明里）。
export const GATE_GREEN_REF_GLOB = 'refs/release/gate-green/*'
export const GATE_OVERRIDE_REF_PREFIX = 'refs/release/gate-override/'

const COMMIT_PATTERN = /^[a-f0-9]{40}$/
// `git ls-remote` on a flaky network: bounded and retried. Only the transport
// is retried; the verdict itself does not depend on the attempt.
const LS_REMOTE_TIMEOUT_MS = 30_000
const LS_REMOTE_ATTEMPTS = 3

export interface ReleaseLaneInput {
  laneSha: string
  commit: string
  tag: string
}

export type ReleaseLaneVerdict =
  | { ok: true; tag: string; commit: string; laneSha: string }
  | { ok: false; reason: 'lane-missing' | 'commit-mismatch'; message: string }

/**
 * Pure decision: the lane must exist and point at the tagged commit.
 * `laneSha` is the value read from `refs/release/lane` ('' when the ref does
 * not exist); `commit` is the commit the tag targets. Malformed input SHAs
 * throw — the gate must fail closed.
 */
export function evaluateReleaseLane(input: ReleaseLaneInput): ReleaseLaneVerdict {
  const laneSha = input.laneSha.trim()
  const commit = input.commit.trim().toLowerCase()
  const tag = input.tag.trim()
  if (!COMMIT_PATTERN.test(commit)) {
    throw new Error(`Release commit SHA is invalid: ${input.commit}`)
  }
  if (laneSha === '') {
    return {
      ok: false,
      reason: 'lane-missing',
      message: `远端发号道 ${RELEASE_LANE_REF} 不存在：tag ${tag} 不是发号器发出的号，或者它的发布已经收尾（窗口已交还）`,
    }
  }
  if (!COMMIT_PATTERN.test(laneSha)) {
    throw new Error(`读不到合法的发号道值（${RELEASE_LANE_REF} 的值无法解析：${input.laneSha}）`)
  }
  if (laneSha !== commit) {
    return {
      ok: false,
      reason: 'commit-mismatch',
      message: `远端发号道 ${RELEASE_LANE_REF} 指向 ${laneSha}，而 tag ${tag} 的提交是 ${commit}：不是发号器发出的号（窗口上在发的是另一个版本，或这个版本已被接管）`,
    }
  }
  return { ok: true, tag, commit, laneSha }
}

/** What a human should do next for each way the gate can refuse a tag. */
export const RELEASE_LANE_NEXT_STEP: Record<Exclude<ReleaseLaneVerdict, { ok: true }>['reason'], string> = {
  'lane-missing':
    '先在本机跑 git-flow-release-finish --status 看窗口。窗口空闲说明这个版本的发布已经收尾（--done 或 --abandon 过），不能再恢复它的草稿。',
  'commit-mismatch':
    '窗口上在发的是另一个版本，等它发完（git-flow-release-finish --done）后再处理这个版本。',
}
export const RELEASE_LANE_UNREADABLE_NEXT_STEP =
  '这是「读不到」不是「没发出」：多半是网络抖动，重跑本 job（Re-run failed jobs），不要改任何东西。'

/**
 * Parse `git ls-remote <remote> <lane-ref>` output. Empty output means the
 * ref does not exist remotely (''). Anything unparseable throws (fail
 * closed) — the CLI separates that from the missing-ref case.
 */
export function parseLaneSha(lsRemoteOutput: string): string {
  const lines = lsRemoteOutput
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
  if (lines.length === 0) return ''
  const sha = lines[0]!.split(/\s+/)[0] ?? ''
  if (!COMMIT_PATTERN.test(sha)) {
    throw new Error(`读不到合法的发号道值（git ls-remote 输出无法解析：${lines[0]!}）`)
  }
  return sha
}

/**
 * The repository switch, read the same way everywhere (the pre-push hook and
 * the issuer's own `lane_enabled` agree): on exactly when `enabled === true`.
 * A missing file, or one that cannot be read, keeps the gate on — only a
 * parsed config whose `enabled` is not the boolean `true` turns it off.
 */
export function isLaneEnabled(configPath: string = LANE_CONFIG_PATH): boolean {
  if (!existsSync(configPath)) return true
  try {
    const config = JSON.parse(readFileSync(configPath, 'utf8')) as { enabled?: unknown } | null
    return config?.enabled === true
  } catch {
    return true
  }
}

// ── POO-622 云门三态（off|shadow|enforce）────────────────────────────────────
// 语义（同步进 .release-lane.json.keys.md）：缺失（无文件或键缺失）＝ off＝现状；
// 非法值＝报错拒绝（fail-closed，不静默）。shadow＝只记录；enforce＝发布流水线
// preflight 以 git 读取核对「tag 提交树哈希 == 某 gate-green 标记指向提交的树哈希」。

export type CloudGateMode = 'off' | 'shadow' | 'enforce'

export function readCloudGateMode(configPath: string = LANE_CONFIG_PATH): CloudGateMode {
  if (!existsSync(configPath)) return 'off'
  let config: { cloud_gate?: unknown } | null
  try {
    config = JSON.parse(readFileSync(configPath, 'utf8')) as { cloud_gate?: unknown } | null
  } catch (error) {
    throw new Error(`读不了 .release-lane.json（${configPath}），cloud_gate 按「读不到就停」拒绝核对：${error instanceof Error ? error.message : String(error)}`)
  }
  const value = config?.cloud_gate
  if (value === undefined) return 'off'
  if (value === 'off' || value === 'shadow' || value === 'enforce') return value
  throw new Error(`cloud_gate 非法值 ${JSON.stringify(value)}（只认 off|shadow|enforce；缺失=off；非法值拒绝，不静默）`)
}

// ── POO-628 判据绑定面（POO-621 r3/r3.2）：cloud_gate_backend ────────────────
// 语义（同步进 .release-lane.json.keys.md 六组合表）：只在 cloud_gate ≠ off 时
// 被读（off×任意 backend＝不读、零变化）；缺失＝github（沿用现行为）；非法值＝
// 报错拒绝（fail-closed，不静默）。github＝判据读 GHA release-gate（gate-green
// 树等核对，现状）；cnb＝判据读 CNB 构建历史元数据（核对体见下方
// cloudGateCnbForRun／fetchCnbBuildRecords／evaluateCnbGate）。
export type CloudGateBackend = 'github' | 'cnb'

/**
 * 评审 P2-4：发号道校验通过后置值（shadow|enforce）。顶层 catch 据此分流——
 * 已过发号道且 shadow 时，核对阶段的任何抛错都只 notice＋exit 0（不拦），
 * 不会被误判成「校验拒绝」；enforce 仍按拒绝走。
 */
let laneGatePassedMode: 'shadow' | 'enforce' | null = null

export function readCloudGateBackend(configPath: string = LANE_CONFIG_PATH): CloudGateBackend {
  if (!existsSync(configPath)) return 'github'
  let config: { cloud_gate_backend?: unknown } | null
  try {
    config = JSON.parse(readFileSync(configPath, 'utf8')) as { cloud_gate_backend?: unknown } | null
  } catch (error) {
    throw new Error(`读不了 .release-lane.json（${configPath}），cloud_gate_backend 按「读不到就停」拒绝核对：${error instanceof Error ? error.message : String(error)}`)
  }
  const value = config?.cloud_gate_backend
  if (value === undefined) return 'github'
  if (value === 'github' || value === 'cnb') return value
  throw new Error(`cloud_gate_backend 非法值 ${JSON.stringify(value)}（只认 github|cnb；缺失=github 沿用现行为；非法值拒绝，不静默）`)
}

// CNB_TOKEN 凭据双传输（r3.2 第 4 条），同一判定核心：
//   - CI：GitHub secret `CNB_TOKEN`（electron-release.yml 的 preflight 与
//     recover-draft 两处 check 步骤经 env 注入，令牌权限＝只读 repo-cnb-history:r）。
//   - 本机：~/.config/polo-release/cnb-token 令牌文件（权限 600，shell 导出
//     CNB_TOKEN），或回退 cnb CLI 登录态。
/** enforce+cnb 未配 token 的单独拒绝与配 token 指引（与「重跑轮次」指引分开）。 */
export const CNB_TOKEN_NEXT_STEP =
  '配置 CNB_TOKEN 后重跑本 job：CI 在 GitHub secret 配 CNB_TOKEN（只读 PAT，权限 repo-cnb-history:r）；本机在 ~/.config/polo-release/cnb-token 放令牌文件（权限 600）并导出 CNB_TOKEN，或回退 cnb CLI 登录态。'

// ── POO-628 第二批：backend=cnb 判据核对体（CNB 构建历史元数据查询，r3.2）────
// 绑定依据＝平台元数据（构建历史记录的 sha＋status），不解析日志文本（推送方
// 自己的日志可以造）、不按 sourceRef 过滤、不跨 CNB fetch。信任链：绿标记→
// 「构建历史里存在一条 event=push、status=success 且 sha 的树 == tag 树的记录」
// ——记录由平台登记，会话挑不了「没绿过的树」。
export const CNB_BUILD_LOGS_URL = 'https://api.cnb.cool/z-h-ai/polo/-/build/logs'
/**
 * event=push 过滤是信任链承重件（r3.2 轻量复核修订）：CNB POST start-build 允许
 * 对任意 sha 附带 config 造构建，本机登录态若含 trigger 权限即可给没跑过测试的
 * 树造 success——平台强制此类构建的 event 以 api_trigger 开头，event≠push 的
 * 记录一律不作证（查询参数与客户端复滤双保险，钉测防日后放宽）。
 */
export const CNB_EVENT_PUSH = 'push'
/**
 * 请求 pageSize（r3.2 参数）。实测（2026-12-30 真网）：服务端按自身默认页大小
 * 返回并在响应顶层带 hasMore——翻页终止判定用 hasMore（见 fetchCnbBuildRecords），
 * pageSize 被忽略的问题随 hasMore 自然消解，页数启发式退役。
 */
export const CNB_PAGE_SIZE = 100
export const CNB_REQUEST_TIMEOUT_MS = 15_000
/** 总预算 60s（落在 local-release-lane 子进程 150s 预算内，r3.2 第 4 条）——也是翻页失控的兜底闸。 */
export const CNB_TOTAL_BUDGET_MS = 60_000
/** enforce+cnb 全部不中（查不到绿证）的下一步：换提交重跑轮次。 */
export const CNB_RERUN_ROUND_NEXT_STEP =
  '换提交重跑 CNB 轮次（空提交即可，树不变；同 sha 重推不产生新构建，需换提交或在 CNB 构建页重建）后重跑本 job。'

export interface CnbBuildRecord {
  sn?: string
  sha?: string
  status?: string
  event?: string
}

export interface CnbLogsEnvelope {
  records: CnbBuildRecord[]
  hasMore: boolean
}

/**
 * build/logs 响应体 → {records, hasMore}（2026-12-30 真网实测形状，单一大形状：
 * 顶层 {hasMore: boolean, data: [记录], timestamp}，记录字段 sn/sha/status/event/
 * sourceRef/buildLogUrl/createTime）。形状认不出＝null——HTTP 200 的非 JSON 体
 * 按「不可达」处理（不是「查不到」，评审修6），fail-closed。
 */
export function parseCnbLogsEnvelope(text: string): CnbLogsEnvelope | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(text.trim())
  } catch {
    return null
  }
  const isRec = (value: unknown): value is Record<string, unknown> =>
    value != null && typeof value === 'object' && !Array.isArray(value)
  if (!isRec(parsed) || !Array.isArray(parsed.data)) return null
  const str = (value: unknown): string | undefined => (typeof value === 'string' || typeof value === 'number' ? String(value) : undefined)
  const records: CnbBuildRecord[] = []
  for (const item of parsed.data) {
    if (!isRec(item)) continue
    records.push({
      sn: str(item.sn) ?? str(item.buildSn),
      sha: str(item.sha) ?? str(item.commitSha) ?? str(item.commitId),
      status: str(item.status) ?? str(item.conclusion),
      event: str(item.event) ?? str(item.triggerEvent) ?? str(item.eventType),
    })
  }
  return { records, hasMore: parsed.hasMore === true }
}

/** 响应体 → 记录数组（信封形状认不出＝空列表→「查不到」→拒绝，fail-closed）。 */
export function extractCnbBuildRecords(text: string): CnbBuildRecord[] {
  return parseCnbLogsEnvelope(text)?.records ?? []
}

const SHA40_PATTERN = /^[0-9a-f]{40}$/

/**
 * 一条记录是否够格作证（承重件钉死）：event 必须＝push（api_trigger 造的
 * success 不作证）、status＝success、sha 是 40 位十六进制。其余状态（running/
 * failure/cancel）与形状不明的记录一律忽略。
 */
export function cnbRecordCredible(record: CnbBuildRecord): boolean {
  return record.event === CNB_EVENT_PUSH && record.status === 'success' && record.sha !== undefined && SHA40_PATTERN.test(record.sha)
}

export interface CnbGateEvidence {
  sn?: string
  sha: string
  tree: string
}

export type CnbGateVerdict =
  | { ok: true; evidences: CnbGateEvidence[]; message: string }
  | { ok: false; reason: 'no-green-evidence'; message: string }

/**
 * 纯判定（r3.2 第 1 条）：对每条够格记录在被测检出里 `git rev-parse <sha>^{tree}`
 * （treeOf 注入，对象缺失返回 null＝该记录不作证跳过）；任一树与 tag 树相等即
 * 放行（结论行带作证记录的 sha/sn）；全部不中＝拒绝（「重跑轮次」指引在调用方）。
 */
export function evaluateCnbGate(input: {
  tag: string
  tagTree: string
  records: CnbBuildRecord[]
  treeOf: (sha: string) => string | null
}): CnbGateVerdict {
  const credible = input.records.filter(cnbRecordCredible)
  const evidences: CnbGateEvidence[] = []
  for (const record of credible) {
    const sha = record.sha!.toLowerCase()
    const tree = input.treeOf(sha)
    if (tree === null) continue // 对象缺失的记录不作证（r3.2）
    if (tree === input.tagTree) {
      evidences.push({ sn: record.sn, sha, tree })
    }
  }
  if (evidences.length > 0) {
    const shown = evidences
      .slice(0, 3)
      .map((evidence) => `${evidence.sha.slice(0, 12)}${evidence.sn ? `（构建 ${evidence.sn}）` : ''}→${evidence.tree}`)
      .join('；')
    return {
      ok: true,
      evidences,
      message: `CNB 构建历史有 event=push 且 success 的记录树 == tag ${input.tag} 提交的树（${shown}${evidences.length > 3 ? `；…共 ${evidences.length} 条作证` : ''}）：这份内容在 CNB 跑绿过`,
    }
  }
  return {
    ok: false,
    reason: 'no-green-evidence',
    message: `CNB 构建历史（默认最近 30 天）里没有 event=push 且 success、且 sha 在本仓可解析为其树的记录与 tag ${input.tag} 的树 ${input.tagTree} 相等（够格记录 ${credible.length} 条，无一树等）：tag 的内容没有 CNB 绿证`,
  }
}

/** fetch 返回的最小形状（测试注入用；与全局 fetch 兼容）。 */
export interface CnbFetchLike {
  (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }): Promise<{
    ok: boolean
    status: number
    text: () => Promise<string>
  }>
}

export type CnbFetchResult =
  | { ok: true; records: CnbBuildRecord[]; pages: number }
  | { ok: false; message: string }

/**
 * 翻页拉取构建历史（r3.2 参数，评审修6 翻正）：不传 createTime/endTime（用接口
 * 默认最近 30 天，避开按天与时区边界）；**终止条件＝响应顶层 hasMore 字段**
 * （2026-12-30 真网实测形状）——pageSize 被服务端忽略的问题随 hasMore 自然消解，
 * 页数启发式退役；60s 总预算是翻页失控的兜底闸（超出＝不可达）。HTTP 200 但
 * 非 JSON 体／响应体读取失败＝不可达（不是「查不到」，fail-closed）。查询参数
 * event=push 与客户端复滤双保险（承重件，参数名若与平台实际不符，客户端复滤
 * 仍保住信任链）。
 */
export async function fetchCnbBuildRecords(
  fetchImpl: CnbFetchLike,
  token: string,
  opts?: { budgetMs?: number },
): Promise<CnbFetchResult> {
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.cnb.api+json',
  }
  const deadline = Date.now() + (opts?.budgetMs ?? CNB_TOTAL_BUDGET_MS)
  const records: CnbBuildRecord[] = []
  let page = 0
  // 终止：hasMore=false（实测形状）；预算兜底（hasMore 恒真时 60s 内必然退出＝不可达）。
  while (true) {
    page += 1
    if (Date.now() > deadline) {
      return { ok: false, message: `CNB 构建历史查询超出总预算 ${CNB_TOTAL_BUDGET_MS / 1000}s（已翻 ${page - 1} 页、已收 ${records.length} 条，响应仍 hasMore=true）：按不可达处理（重跑本 job）` }
    }
    const url = `${CNB_BUILD_LOGS_URL}?event=${CNB_EVENT_PUSH}&page=${page}&pageSize=${CNB_PAGE_SIZE}`
    let response: Awaited<ReturnType<CnbFetchLike>>
    try {
      response = await fetchImpl(url, { headers, signal: AbortSignal.timeout(CNB_REQUEST_TIMEOUT_MS) })
    } catch (error) {
      return { ok: false, message: `读不到 CNB 构建历史（${url}）：${error instanceof Error ? error.message : String(error)}` }
    }
    if (!response.ok) {
      return { ok: false, message: `读不到 CNB 构建历史（HTTP ${response.status}，${url}）：凭据或权限问题按不可达处理` }
    }
    // 体读取包 try/catch（评审 P2：此前在 try 外，抛错落顶层 catch 被误判成
    // 校验拒绝；这里读不到体＝传输异常＝不可达）。
    let body: string
    try {
      body = await response.text()
    } catch (error) {
      return { ok: false, message: `读不到 CNB 构建历史响应体（HTTP ${response.status}，${url}）：${error instanceof Error ? error.message : String(error)}——按不可达处理` }
    }
    const envelope = parseCnbLogsEnvelope(body)
    if (envelope === null) {
      return { ok: false, message: `CNB 构建历史响应不是可解析的 JSON（HTTP 200，${url}）：按不可达处理（重跑本 job）` }
    }
    records.push(...envelope.records)
    if (envelope.hasMore !== true) break
  }
  return { ok: true, records, pages: page }
}

/** Parse `git ls-remote <remote> 'refs/release/gate-green/*'` output（多行）。 */
export function parseGateGreenRefs(lsRemoteOutput: string): Array<{ ref: string; sha: string }> {
  const refs: Array<{ ref: string; sha: string }> = []
  const lines = lsRemoteOutput
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
  for (const line of lines) {
    const [sha, ref] = line.split(/\s+/)
    if (!sha || !ref || !COMMIT_PATTERN.test(sha) || !ref.startsWith('refs/release/gate-green/')) {
      throw new Error(`读不到合法的云门绿标记列表（git ls-remote 输出无法解析：${line}）`)
    }
    refs.push({ ref, sha })
  }
  return refs
}

/**
 * override 标注提交的说明格式（逐字段一行；缺任一字段视为无效）：
 *   approver: <放行人>
 *   reason: <理由>
 *   expected-tree: <40位树哈希>
 */
export function parseGateOverrideMessage(message: string): { approver: string; reason: string; expectedTree: string } | null {
  let approver = ''
  let reason = ''
  let expectedTree = ''
  for (const line of message.split('\n')) {
    const match = /^(approver|reason|expected-tree)\s*:\s*(.*)\s*$/i.exec(line)
    if (!match) continue
    const key = match[1]!.toLowerCase()
    const value = match[2]!.trim()
    if (key === 'approver') approver = value
    else if (key === 'reason') reason = value
    else expectedTree = value.toLowerCase()
  }
  if (approver === '' || reason === '' || !COMMIT_PATTERN.test(expectedTree)) return null
  return { approver, reason, expectedTree }
}

export interface CloudGateMarker {
  ref: string
  /** 标记指向提交的树哈希；null＝对象读不到（分支已删等，忽略并在输出提示）。 */
  tree: string | null
  note?: string
}

export interface CloudGateOverride {
  ref: string
  approver: string
  reason: string
  expectedTree: string
}

export interface CloudGateEvaluateInput {
  tag: string
  tagTree: string
  markers: CloudGateMarker[]
  override: CloudGateOverride | null
}

export type CloudGateVerdict =
  | { ok: true; via: 'gate-green' | 'gate-override'; message: string }
  | {
      ok: false
      reason: 'no-marker' | 'tree-mismatch' | 'override-invalid' | 'override-tree-mismatch'
      message: string
    }

/**
 * Pure decision（POO-621 评审修订 r2 第 1 条）：树等才放行——发号器把发布分支
 * squash 进 main 再打 tag、热修 no-ff 合并，提交号必然不等，只有内容一致
 * （树哈希相等）才证明「这份内容跑过云门」。绿标记未中时再看 override：
 * 用户明说放行的载体，标注内容如实回显；期望树与当前 tag 树不一致仍拒绝。
 */
export function evaluateCloudGate(input: CloudGateEvaluateInput): CloudGateVerdict {
  const matched = input.markers.find((marker) => marker.tree !== null && marker.tree === input.tagTree)
  if (matched) {
    return {
      ok: true,
      via: 'gate-green',
      message: `云门绿标记 ${matched.ref} 的树 ${matched.tree} == tag ${input.tag} 提交的树：这份内容跑过云门`,
    }
  }
  if (input.override) {
    if (input.override.expectedTree === input.tagTree) {
      return {
        ok: true,
        via: 'gate-override',
        message: `云门未过，按 gate-override 放行（${input.override.ref}）：放行人=${input.override.approver}；理由=${input.override.reason}；期望树=${input.override.expectedTree}（与 tag ${input.tag} 的树一致）`,
      }
    }
    return {
      ok: false,
      reason: 'override-tree-mismatch',
      message: `gate-override（${input.override.ref}，放行人=${input.override.approver}；理由=${input.override.reason}）的期望树 ${input.override.expectedTree} ≠ tag ${input.tag} 提交的树 ${input.tagTree}：override 是为另一次内容开的，不能挪用`,
    }
  }
  if (input.markers.length === 0) {
    return {
      ok: false,
      reason: 'no-marker',
      message: `远端没有任何 ${GATE_GREEN_REF_GLOB} 绿标记：tag ${input.tag} 的内容没有云门绿记录`,
    }
  }
  const known = input.markers.filter((marker) => marker.tree !== null)
  const missing = input.markers.filter((marker) => marker.tree === null)
  // 每条读取失败的原因都随 message 打印（note 不再静默丢弃）；标记清单截断
  // （复核 P3h）：marker 不自动清理后数量会涨，拒绝信息最多列 5 条＋「…共 N 条」。
  const MAX_LISTED_MARKERS = 5
  const knownLines = known.map((marker) => `${marker.ref}→${marker.tree}${marker.note ? `（${marker.note}）` : ''}`)
  const markersText =
    knownLines.slice(0, MAX_LISTED_MARKERS).join('；') +
    (knownLines.length > MAX_LISTED_MARKERS ? `；…共 ${knownLines.length} 条已比对` : '')
  const missingLines = missing.map((marker) => `${marker.ref}：${marker.note ?? '原因未记录'}`)
  const missingText =
    missing.length > 0
      ? `；另有 ${missing.length} 个标记对象读不到（已忽略；${missingLines.slice(0, MAX_LISTED_MARKERS).join('；')}${missingLines.length > MAX_LISTED_MARKERS ? `；…共 ${missingLines.length} 条` : ''}）`
      : ''
  return {
    ok: false,
    reason: 'tree-mismatch',
    message: `tag ${input.tag} 提交的树 ${input.tagTree} 与全部云门绿标记的树不一致（${markersText}${missingText}）：这份内容没有对最终头跑过云门`,
  }
}

/** What a human should do next for each way the cloud gate can refuse a tag. */
export const CLOUD_GATE_NEXT_STEP: Record<Exclude<CloudGateVerdict, { ok: true }>['reason'], string> = {
  'no-marker':
    '先对最终头触发云门并等绿：bun scripts/release-gate-cloud.ts run --ref <发布分支> --expected-sha <40位头提交>；取号前再做树预演 git merge-tree --write-tree main <发布分支>。',
  'tree-mismatch':
    '树不一致＝main 已前移或热修回流进了发布分支：先并 main 进发布分支、重跑云门，再收尾；用户明说放行才可推 refs/release/gate-override/<tag>（标注提交含放行人/理由/期望树）。',
  'override-invalid':
    'override 标注提交缺字段（approver / reason / expected-tree 各一行），视为无效：重开一个标注完整的 override。',
  'override-tree-mismatch':
    '这个 override 是为另一次内容开的：作废它（推 override 前先确认内容）或为本次内容重走云门。',
}
/** 云门读取面失败（ls-remote / fetch 的网络性失败）的下一步：与发号道同口径。 */
export const CLOUD_GATE_UNREADABLE_NEXT_STEP =
  '这是「读不到」不是「没绿」：多半是网络抖动，重跑本 job（Re-run failed jobs），不要改任何东西。'

export type RemoteLaneRead = { ok: true; sha: string } | { ok: false; message: string }

/**
 * Read the lane value from the remote. A lane that does not exist is
 * `ok: true` with '' — only a transport failure (including every attempt
 * timing out) is `ok: false`.
 */
export function readRemoteLane(
  remote: string,
  ref: string = RELEASE_LANE_REF,
  attempts: number = LS_REMOTE_ATTEMPTS,
  timeoutMs: number = LS_REMOTE_TIMEOUT_MS,
): RemoteLaneRead {
  let lastError = ''
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const lsRemote = Bun.spawnSync(['git', 'ls-remote', remote, ref], {
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: timeoutMs,
    })
    if (lsRemote.exitCode === 0) {
      try {
        return { ok: true, sha: parseLaneSha(lsRemote.stdout.toString()) }
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) }
      }
    }
    const stderr = lsRemote.stderr.toString().trim()
    // Bun leaves signalCode undefined on a normal exit; a kill sets it.
    const killed = lsRemote.signalCode != null ? String(lsRemote.signalCode) : ''
    lastError =
      stderr !== ''
        ? stderr
        : killed !== ''
          ? `${timeoutMs / 1000} 秒内没有返回（按 ${killed} 中止）`
          : `退出码 ${lsRemote.exitCode ?? '未知'}`
    if (attempt < attempts) Bun.sleepSync(1000 * attempt)
  }
  return { ok: false, message: `读不到远端发号道 ${ref}（git ls-remote ${remote}）：${lastError}` }
}

export type RemoteRefsRead =
  | { ok: true; refs: Array<{ ref: string; sha: string }> }
  | { ok: false; message: string }

/** `git ls-remote <remote> <glob>` 的多行版（云门绿标记列表），重试与超时同 readRemoteLane。 */
export function listRemoteRefs(
  remote: string,
  pattern: string,
  attempts: number = LS_REMOTE_ATTEMPTS,
  timeoutMs: number = LS_REMOTE_TIMEOUT_MS,
): RemoteRefsRead {
  let lastError = ''
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const lsRemote = Bun.spawnSync(['git', 'ls-remote', remote, pattern], { stdout: 'pipe', stderr: 'pipe', timeout: timeoutMs })
    if (lsRemote.exitCode === 0) {
      try {
        return { ok: true, refs: parseGateGreenRefs(lsRemote.stdout.toString()) }
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) }
      }
    }
    const stderr = lsRemote.stderr.toString().trim()
    const killed = lsRemote.signalCode != null ? String(lsRemote.signalCode) : ''
    lastError = stderr !== '' ? stderr : killed !== '' ? `${timeoutMs / 1000} 秒内没有返回（按 ${killed} 中止）` : `退出码 ${lsRemote.exitCode ?? '未知'}`
    if (attempt < attempts) Bun.sleepSync(1000 * attempt)
  }
  return { ok: false, message: `读不到远端云门绿标记列表（git ls-remote ${remote} ${pattern}）：${lastError}` }
}

// GitHub Actions reads `::error::`/`::notice::` and shows them as run
// annotations; everywhere else the same text goes to the terminal. `%`, `:``
// and newlines are escaped so a tag name cannot shape the annotation.
function annotationText(text: string): string {
  return text.replace(/%/g, '%25').replace(/\r/g, '').replace(/\n/g, '%0A').replace(/::/g, '%3A%3A')
}
function announce(kind: 'error' | 'notice', title: string, text: string, nextStep?: string): void {
  if (process.env.GITHUB_ACTIONS === 'true') {
    const step = nextStep === undefined ? '' : ` 下一步：${nextStep}`
    process.stdout.write(`::${kind} title=${title}::${annotationText(text + step)}\n`)
    return
  }
  const stream = kind === 'error' ? process.stderr : process.stdout
  stream.write(`${title}：${text}\n`)
  if (nextStep !== undefined) stream.write(`  下一步：${nextStep}\n`)
}

function refuse(message: string, nextStep: string): never {
  announce('error', '发号道校验未通过', message, nextStep)
  process.exit(1)
}

function refuseCloudGate(message: string, reason: keyof typeof CLOUD_GATE_NEXT_STEP, nextStep?: string): never {
  announce('error', '云门树校验未通过', message, nextStep ?? CLOUD_GATE_NEXT_STEP[reason])
  process.exit(1)
}

interface GitRunResult {
  exitCode: number
  stdout: string
  stderr: string
}

function gitRun(args: string[], cwd: string, timeoutMs = 120_000): GitRunResult {
  const proc = Bun.spawnSync(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe', timeout: timeoutMs })
  return { exitCode: proc.exitCode ?? -1, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() }
}

/**
 * 一次性私有临时命名空间（复核修订）：不用 FETCH_HEAD——IDE 与其他进程的并发
 * fetch 会改写它，取到别人的对象；临时引用名带 sha 前缀＋pid＋时间戳，进程内
 * 单调唯一，用完即删。前缀与云门引用面无交集，不会被 pre-push/云门读取误认。
 */
function privateFetchRef(sha: string): string {
  return `refs/poo622-gate-read/${sha.slice(0, 12)}-${process.pid}-${Date.now()}`
}

type MarkerTreeRead = { ref: string; tree: string } | { ref: string; tree: null; note: string; fatal: boolean }

/**
 * 单个绿标记的树解析（复核修订 + 复审 P3）：ls-remote 已给出 sha，先本地
 * rev-parse（preflight 全量检出常已有对象，零 fetch）；本地缺对象才 fetch 进
 * 一次性私有命名空间。fetch 失败用 `git ls-remote --exit-code` 归类（P3c：
 * 2＝远端已无该引用＝对象真缺失→「忽略并提示」；0/128/其他＝引用还在、网络性
 * →fatal，整个核对 unreadable＋「重跑本 job」；stderr 文本判据退役）。临时
 * 引用 try/finally 必删（P3a）；进程被超时杀掉清不掉的残留由下一次云门读取
 * 开头的 sweepStalePrivateFetchRefs 兜底。失败原因随 note 打印。
 */
export function markerTreeForRef(remote: string, ref: string, sha: string, cwd: string): MarkerTreeRead {
  const local = gitRun(['rev-parse', '--verify', `${sha}^{tree}`], cwd)
  if (local.exitCode === 0) {
    return { ref, tree: local.stdout.trim() }
  }
  const tmpRef = privateFetchRef(sha)
  try {
    const fetched = gitRun(['fetch', '--force', '--no-tags', remote, `${ref}:${tmpRef}`], cwd)
    if (fetched.exitCode !== 0) {
      const reason = fetched.stderr.trim().split('\n')[0] ?? ''
      const probe = gitRun(['ls-remote', '--exit-code', remote, ref], cwd, LS_REMOTE_TIMEOUT_MS)
      if (probe.exitCode === 2) {
        return { ref, tree: null, note: `远端已无该引用（对象缺失，已忽略）：${reason}`, fatal: false }
      }
      return { ref, tree: null, note: `fetch 失败（网络性，读不到就停；ls-remote --exit-code=${probe.exitCode}）：${reason}`, fatal: true }
    }
    const tree = gitRun(['rev-parse', '--verify', `${tmpRef}^{tree}`], cwd)
    if (tree.exitCode !== 0) {
      return { ref, tree: null, note: `fetch 成功后仍读不到树（读不到就停）：${tree.stderr.trim().split('\n')[0] ?? ''}`, fatal: true }
    }
    return { ref, tree: tree.stdout.trim() }
  } finally {
    gitRun(['update-ref', '-d', tmpRef], cwd)
  }
}

/**
 * 清扫上一次被杀进程残留的一次性临时引用（P3a 兜底）：命名空间只由云门读取
 * 写入，残留引用都是已死进程的 fetch 副本，全部删除是幂等的。
 */
function sweepStalePrivateFetchRefs(cwd: string): void {
  const listed = gitRun(['for-each-ref', '--format=%(refname)', 'refs/poo622-gate-read/'], cwd)
  if (listed.exitCode !== 0) return
  for (const ref of listed.stdout.split('\n').map((line) => line.trim())) {
    if (ref !== '') gitRun(['update-ref', '-d', ref], cwd)
  }
}

/**
 * POO-622 云门核对（cloud_gate 非 off 且 backend=github 时执行，现状路径；
 * POO-628：backend=cnb 走 cloudGateCnbForRun，判据来源＝release-gate-cnb.ts
 * 生态）。backend=github 时全部走 git 面（ls-remote / fetch / rev-parse / show），
 * 零新增 API 权限——electron-release.yml preflight 只有 contents: read、checkout
 * 已 fetch-depth: 0，够用（评审实证）。
 * 读取面（复核修订 + 复审 P3）：开头清扫残留临时引用；标记先本地解析、缺对象
 * 才 fetch 进一次性私有命名空间（try/finally 必删）；fetch 失败用 ls-remote
 * --exit-code 归因（2＝对象缺失→忽略并提示；其余网络性→unreadable＋「重跑本
 * job」）并即中止不再读剩余标记；每条失败原因随 note 打印；override 只在绿
 * 标记未命中时才读（绿标记命中即放行，override 只兜底，不预读）。读不到就停：
 * tag 提交的树在本地读不到（不该发生，preflight 是全量检出）按拒绝处理。
 */
function cloudGateVerdictForRun(
  remote: string,
  tag: string,
  commit: string,
  cwd: string,
): { outcome: 'pass' | 'fail' | 'unreadable'; verdict: CloudGateVerdict | null; message: string } {
  const tagTreeResult = gitRun(['rev-parse', '--verify', `${commit}^{tree}`], cwd)
  if (tagTreeResult.exitCode !== 0) {
    return { outcome: 'unreadable', verdict: null, message: `读不到 tag ${tag} 提交（${commit}）的树哈希（git rev-parse 失败）：${tagTreeResult.stderr.trim()}` }
  }
  const tagTree = tagTreeResult.stdout.trim()

  // 先清上一次被杀进程的一次性临时引用残留（P3a 兜底），再开始读标记。
  sweepStalePrivateFetchRefs(cwd)

  const markers = listRemoteRefs(remote, GATE_GREEN_REF_GLOB)
  if (!markers.ok) {
    return { outcome: 'unreadable', verdict: null, message: markers.message }
  }
  // 逐个解析，fatal 即中止（P3b）：断网时不在剩余标记上继续空耗（每个 fetch
  // 最坏 3×30s 重试，N 个标记就是 N×90s——第一个 fatal 就该停）。
  const markerTrees: CloudGateMarker[] = []
  for (const { ref, sha } of markers.refs) {
    const read = markerTreeForRef(remote, ref, sha, cwd)
    if (read.tree === null && read.fatal) {
      return { outcome: 'unreadable', verdict: null, message: `读不到云门绿标记 ${read.ref} 的对象（${read.note}）：核对未完成，不能判绿也不能判红` }
    }
    markerTrees.push(read.tree === null ? { ref: read.ref, tree: null, note: read.note } : { ref: read.ref, tree: read.tree })
  }

  // 绿标记先行判定（override 只兜底）：树等命中即放行，连 override 引用都不读。
  const greenOnly = evaluateCloudGate({ tag, tagTree, markers: markerTrees, override: null })
  if (greenOnly.ok) {
    return { outcome: 'pass', verdict: greenOnly, message: greenOnly.message }
  }

  // 绿未中才读 override（POO-628：读取逻辑抽成 readGateOverride，backend=cnb
  // 路径同样复用——override 机制沿用，Plan r3 §2／评审 P1）。
  const overrideRead = readGateOverride(remote, tag, cwd)
  let override: CloudGateOverride | null = null
  if (overrideRead.kind === 'ok') {
    override = overrideRead.override
  } else if (overrideRead.kind === 'unreadable') {
    return { outcome: 'unreadable', verdict: null, message: overrideRead.message }
  } else if (overrideRead.kind === 'invalid') {
    return { outcome: 'fail', verdict: { ok: false, reason: 'override-invalid', message: overrideRead.message }, message: overrideRead.message }
  }

  const verdict = evaluateCloudGate({ tag, tagTree, markers: markerTrees, override })
  return { outcome: verdict.ok ? 'pass' : 'fail', verdict, message: verdict.message }
}

export type OverrideRead =
  | { kind: 'ok'; override: CloudGateOverride }
  | { kind: 'none' }
  | { kind: 'unreadable'; message: string }
  | { kind: 'invalid'; message: string }

/**
 * 读 gate-override/<tag>（用户明说放行的载体）：单引用 ls-remote（轻量引用单行，
 * parseLaneSha 的既有实现适用）；提交本地常不在，缺对象才 fetch 进一次性私有
 * 命名空间。标注缺字段＝invalid（fail-closed）；引用不存在＝none（override 只
 * 兜底，不预读的调用方在绿标记命中时不会走到这里）；传输失败＝unreadable。
 */
export function readGateOverride(remote: string, tag: string, cwd: string): OverrideRead {
  const overrideRef = `${GATE_OVERRIDE_REF_PREFIX}${tag}`
  const overrideRead = readRemoteLane(remote, overrideRef, 1)
  if (overrideRead.ok && overrideRead.sha !== '') {
    const overrideSha = overrideRead.sha
    let messageResult: GitRunResult | null = null
    let fetchErr = ''
    if (gitRun(['rev-parse', '--verify', `${overrideSha}^{commit}`], cwd).exitCode === 0) {
      messageResult = gitRun(['show', '-s', '--format=%B', overrideSha], cwd)
    } else {
      const tmpRef = privateFetchRef(overrideSha)
      try {
        const fetched = gitRun(['fetch', '--force', '--no-tags', remote, `${overrideRef}:${tmpRef}`], cwd)
        if (fetched.exitCode !== 0) {
          fetchErr = fetched.stderr.trim()
        } else {
          messageResult = gitRun(['show', '-s', '--format=%B', tmpRef], cwd)
        }
      } finally {
        gitRun(['update-ref', '-d', tmpRef], cwd)
      }
    }
    if (messageResult === null || messageResult.exitCode !== 0) {
      const reason = messageResult === null ? fetchErr : messageResult.stderr.trim()
      return { kind: 'unreadable', message: `读不到 gate-override 标注提交的内容（${overrideRef}）：${reason}` }
    }
    const parsed = parseGateOverrideMessage(messageResult.stdout)
    if (parsed === null) {
      return { kind: 'invalid', message: `gate-override 标注提交（${overrideRef}）缺 approver / reason / expected-tree 字段，视为无效` }
    }
    return { kind: 'ok', override: { ref: overrideRef, ...parsed } }
  }
  if (!overrideRead.ok) {
    return { kind: 'unreadable', message: overrideRead.message }
  }
  return { kind: 'none' }
}

/**
 * POO-628 backend=cnb 的云门核对（r3.2 判据核对体；评审 P2-5：导出＋IO 注入，
 * 模式分派钉测零真网）。读取顺序＝总闸 → cloud_gate 三态 → backend → 核对；
 * 走到这里时 mode 一定非 off。流程：本地算 tag 树 → CNB API 翻页列构建历史
 * （event=push 承重件；hasMore 终止、预算兜底、200 非 JSON＝不可达）→ 对每条
 * success 记录在被测检出里 rev-parse sha^{tree}（对象缺失不作证）→ 树等即放
 * 行；全部不中仍读 override（Plan r3 §2 机制沿用，评审 P1）——有效且期望树等
 * ＝放行并如实回显、无效＝拒绝、读不到＝按不可达口径；全无＝拒绝＋换提交重
 * 跑轮次指引。三态分语义（r3.2 第 3 条）：未配 CNB_TOKEN / 查不到绿证 / 接口
 * 不可达——shadow 下一律 notice 不拦（双轨期正是 secret 未配时段）；enforce
 * 下拒绝且三态指引各不同（配 token / 重跑轮次 / 重跑本 job）。
 */
export interface CnbCheckIo {
  log: (kind: 'error' | 'notice', title: string, text: string, nextStep?: string) => void
  exit: (code: number) => never
  fetchImpl: CnbFetchLike
  gitRun: (args: string[], cwd: string) => GitRunResult
  readOverride: () => OverrideRead
}

export async function cloudGateCnbCheck(input: {
  mode: 'shadow' | 'enforce'
  tag: string
  commit: string
  cwd: string
  token: string
  remote: string
  io: CnbCheckIo
}): Promise<void> {
  const { mode, tag, io } = input
  const refuse = (message: string, nextStep: string): never => {
    io.log('error', '云门 CNB 核对未通过', message, nextStep)
    io.exit(1)
  }
  const shadowNote = (title: string, text: string, nextStep?: string): void => {
    io.log('notice', `${title}（shadow 只记录，不拦）`, text, nextStep)
  }
  const passAnnounce = (text: string): void => {
    // 结论行带翻页数与记录数（评审修6：轮次记录与构建日志互证的面）。
    io.log('notice', mode === 'enforce' ? '云门 CNB 树校验通过' : '云门 CNB 树校验通过（shadow 只记录，不拦）', text)
  }

  if (input.token === '') {
    if (mode === 'enforce') {
      refuse(
        `enforce+cnb：未配 CNB_TOKEN，无法核对 tag ${tag} 的 CNB 构建历史（这是「未配置」，不是「没绿」，指引与重跑轮次分开）`,
        CNB_TOKEN_NEXT_STEP,
      )
    }
    shadowNote('云门 CNB 核对未配置', `未配 CNB_TOKEN，跳过 tag ${tag} 的 CNB 构建历史核对`, CNB_TOKEN_NEXT_STEP)
    return
  }
  // 本地先算 tag 树（preflight 是全量检出；读不到按不可达口径停）。
  const tagTreeResult = input.io.gitRun(['rev-parse', '--verify', `${input.commit}^{tree}`], input.cwd)
  if (tagTreeResult.exitCode !== 0) {
    const message = `读不到 tag ${tag} 提交（${input.commit}）的树哈希（git rev-parse 失败）：${tagTreeResult.stderr.trim()}`
    if (mode === 'enforce') refuse(message, CLOUD_GATE_UNREADABLE_NEXT_STEP)
    shadowNote('云门 CNB 核对读不到', message, CLOUD_GATE_UNREADABLE_NEXT_STEP)
    return
  }
  const tagTree = tagTreeResult.stdout.trim()

  const fetched = await fetchCnbBuildRecords(input.io.fetchImpl, input.token)
  if (!fetched.ok) {
    // 接口不可达（含 200 非 JSON 体）：shadow 只记录；enforce 拒绝＋「重跑本
    // job」（沿 CLOUD_GATE_UNREADABLE 口径——这是「读不到」不是「没绿」）。
    if (mode === 'enforce') refuse(fetched.message, CLOUD_GATE_UNREADABLE_NEXT_STEP)
    shadowNote('云门 CNB 核对读不到', fetched.message, CLOUD_GATE_UNREADABLE_NEXT_STEP)
    return
  }
  const scanNote = `（翻页 ${fetched.pages}、记录 ${fetched.records.length}）`

  const treeOf = (sha: string): string | null => {
    const result = input.io.gitRun(['rev-parse', '--verify', `${sha}^{tree}`], input.cwd)
    return result.exitCode === 0 ? result.stdout.trim() : null // 对象缺失＝不作证
  }
  const verdict = evaluateCnbGate({ tag, tagTree, records: fetched.records, treeOf })
  if (verdict.ok) {
    passAnnounce(`${verdict.message}${scanNote}`)
    return
  }

  // CNB 无绿证仍读 override（机制沿用，评审 P1）：有效且期望树等＝放行并如实
  // 回显；无效＝拒绝（fail-closed）；期望树不等＝拒绝（为另一次内容开的不能
  // 挪用）；读不到＝按不可达口径。
  const overrideRead = input.io.readOverride()
  if (overrideRead.kind === 'ok') {
    const overrideVerdict = evaluateCloudGate({ tag, tagTree, markers: [], override: overrideRead.override })
    if (overrideVerdict.ok) {
      passAnnounce(`${overrideVerdict.message}${scanNote}`)
      return
    }
    if (mode === 'enforce') refuse(overrideVerdict.message, CLOUD_GATE_NEXT_STEP['override-tree-mismatch'])
    shadowNote('云门 CNB override 期望树不等', overrideVerdict.message, CLOUD_GATE_NEXT_STEP['override-tree-mismatch'])
    return
  }
  if (overrideRead.kind === 'invalid') {
    if (mode === 'enforce') refuse(overrideRead.message, CLOUD_GATE_NEXT_STEP['override-invalid'])
    shadowNote('云门 CNB override 标注无效', overrideRead.message, CLOUD_GATE_NEXT_STEP['override-invalid'])
    return
  }
  if (overrideRead.kind === 'unreadable') {
    if (mode === 'enforce') refuse(overrideRead.message, CLOUD_GATE_UNREADABLE_NEXT_STEP)
    shadowNote('云门 CNB override 读不到', overrideRead.message, CLOUD_GATE_UNREADABLE_NEXT_STEP)
    return
  }
  // 无 override 载体：维持「无绿证」拒绝＋换提交重跑轮次指引。
  if (mode === 'enforce') refuse(verdict.message, CNB_RERUN_ROUND_NEXT_STEP)
  shadowNote('云门 CNB 核对无绿证', verdict.message, CNB_RERUN_ROUND_NEXT_STEP)
}

async function runCheck(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      tag: { type: 'string' },
      commit: { type: 'string' },
      remote: { type: 'string', default: DEFAULT_LANE_REMOTE },
      ref: { type: 'string', default: RELEASE_LANE_REF },
      config: { type: 'string', default: LANE_CONFIG_PATH },
      cwd: { type: 'string', default: process.cwd() },
    },
    strict: true,
  })
  for (const required of ['tag', 'commit'] as const) {
    if (!values[required]) throw new Error(`Missing --${required}`)
  }
  // 仓开关先关总闸（enabled=false＝整条发号机制家族关闭，云门也在内）；云门三态
  // 再读：缺失＝off（现状零变化）；非法值＝报错拒绝（fail-closed，不静默）。
  if (!isLaneEnabled(values.config)) {
    announce('notice', '发号器已关闭', `${values.config} 的 enabled 不是 true，跳过发号道校验。`)
    return
  }
  const cloudGateMode = readCloudGateMode(values.config)
  const lane = readRemoteLane(values.remote!, values.ref!)
  if (!lane.ok) {
    refuse(lane.message, RELEASE_LANE_UNREADABLE_NEXT_STEP)
  }
  const verdict = evaluateReleaseLane({
    laneSha: lane.sha,
    commit: values.commit!,
    tag: values.tag!,
  })
  if (!verdict.ok) {
    refuse(verdict.message, RELEASE_LANE_NEXT_STEP[verdict.reason])
  }
  announce(
    'notice',
    '发号道校验通过',
    `${values.ref} == ${verdict.commit}，tag ${verdict.tag} 由发号器发出`,
  )
  if (cloudGateMode === 'off') return
  // POO-628 读取顺序（六组合语义，keys.md）：总闸 → cloud_gate 三态 → backend
  // → 核对。off 在上一步已返回——backend 键不读、零变化（此时非法值也不报）。
  const backend = readCloudGateBackend(values.config)
  if (backend === 'cnb') {
    // POO-628（评审 P2-4）：发号道已过＝「核对阶段的任何抛错」都不该被顶层
    // catch 误判成校验拒绝——shadow 下必须 notice＋exit 0。旗标给顶层 catch
    // 分流（enforce 仍按拒绝走）。
    laneGatePassedMode = cloudGateMode
    await cloudGateCnbCheck({
      mode: cloudGateMode,
      tag: values.tag!,
      commit: values.commit!,
      cwd: values.cwd!,
      token: (process.env.CNB_TOKEN ?? '').trim(),
      remote: values.remote!,
      io: {
        log: announce,
        exit: (code) => process.exit(code),
        fetchImpl: globalThis.fetch as CnbFetchLike,
        gitRun,
        readOverride: () => readGateOverride(values.remote!, values.tag!, values.cwd!),
      },
    })
    return
  }
  // backend=github（现状）：两层闸分工（POO-621 r2 第 2 条）——主闸在取号前
  // （会话等云门绿再收尾，含树预演），这里的机器闸在 preflight——tag 已推后拦纪律违规。
  const gate = cloudGateVerdictForRun(values.remote!, values.tag!, values.commit!, values.cwd!)
  if (gate.outcome === 'pass') {
    announce('notice', '云门树校验通过', gate.message)
    return
  }
  if (gate.outcome === 'unreadable') {
    // 读不到就停：enforce 拒绝（下一步＝重跑本 job，与发号道同口径）；shadow
    // 不拦但必须如实记录（不静默变绿）。
    if (cloudGateMode === 'enforce') refuseCloudGate(gate.message, 'tree-mismatch', CLOUD_GATE_UNREADABLE_NEXT_STEP)
    announce('notice', '云门树校验读不到（shadow 只记录，不拦；重跑本 job 再核对）', gate.message)
    return
  }
  const reason = gate.verdict && !gate.verdict.ok ? gate.verdict.reason : 'tree-mismatch'
  if (cloudGateMode === 'enforce') {
    refuseCloudGate(gate.message, reason)
  }
  announce('notice', '云门树校验未过（shadow 只记录，不拦）', gate.message)
}

if (import.meta.main) {
  const [command, ...argv] = process.argv.slice(2)
  try {
    if (command !== 'check') {
      throw new Error(
        'Usage: bun scripts/release-lane-check.ts check --tag vX.Y.Z --commit <sha> [--remote origin] [--ref refs/release/lane] [--config .release-lane.json] [--cwd <repo>]',
      )
    }
    await runCheck(argv)
  } catch (error) {
    // Anything thrown (bad arguments, malformed SHA) is a refusal too, and
    // gets the same annotation instead of a raw stack in the run log. The
    // stack itself stays available as a debug annotation.
    if (process.env.GITHUB_ACTIONS === 'true' && error instanceof Error && error.stack) {
      process.stdout.write(`::debug::${annotationText(error.stack)}\n`)
    }
    // 评审 P2-4：已过发号道的 shadow＝云门核对阶段的抛错只记录不拦（exit 0）；
    // 其余（参数错误、发号道失败、enforce）照旧按拒绝处理。
    if (laneGatePassedMode === 'shadow') {
      announce(
        'notice',
        '云门 CNB 核对异常（shadow 只记录，不拦）',
        error instanceof Error ? error.message : String(error),
        '重跑本 job 再核对。',
      )
      process.exit(0)
    }
    refuse(error instanceof Error ? error.message : String(error), '核对本次发布的 tag 与提交参数后重跑；仍失败则请发版负责人处理。')
  }
}
