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
  // 每条读取失败的原因都随 message 打印（note 不再静默丢弃）。
  const markersText = known
    .map((marker) => `${marker.ref}→${marker.tree}${marker.note ? `（${marker.note}）` : ''}`)
    .join('；')
  const missingText =
    missing.length > 0
      ? `；另有 ${missing.length} 个标记对象读不到（已忽略；${missing.map((marker) => `${marker.ref}：${marker.note ?? '原因未记录'}`).join('；')}）`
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

/**
 * 单个绿标记的树解析（复核修订）：ls-remote 已给出 sha，先本地 rev-parse
 * （preflight 全量检出常已有对象，零 fetch）；本地缺对象才 fetch 进一次性私有
 * 命名空间。fetch 失败区分归因——远端已无该引用＝对象真缺失，按「忽略并提示」
 * 记 null 树；其余（网络性）＝fatal，整个核对按 unreadable 停（下一步重跑本
 * job），失败原因随 note 打印。
 */
type MarkerTreeRead = { ref: string; tree: string } | { ref: string; tree: null; note: string; fatal: boolean }

function markerTreeForRef(remote: string, ref: string, sha: string, cwd: string): MarkerTreeRead {
  const local = gitRun(['rev-parse', '--verify', `${sha}^{tree}`], cwd)
  if (local.exitCode === 0) {
    return { ref, tree: local.stdout.trim() }
  }
  const tmpRef = privateFetchRef(sha)
  const fetched = gitRun(['fetch', '--force', '--no-tags', remote, `${ref}:${tmpRef}`], cwd)
  if (fetched.exitCode !== 0) {
    const reason = fetched.stderr.trim().split('\n')[0] ?? ''
    if (/couldn't find remote ref/i.test(fetched.stderr)) {
      return { ref, tree: null, note: `远端已无该引用（对象缺失，已忽略）：${reason}`, fatal: false }
    }
    return { ref, tree: null, note: `fetch 失败（网络性，读不到就停）：${reason}`, fatal: true }
  }
  const tree = gitRun(['rev-parse', '--verify', `${tmpRef}^{tree}`], cwd)
  if (tree.exitCode !== 0) {
    gitRun(['update-ref', '-d', tmpRef], cwd)
    return { ref, tree: null, note: `fetch 成功后仍读不到树（读不到就停）：${tree.stderr.trim().split('\n')[0] ?? ''}`, fatal: true }
  }
  const result = { ref, tree: tree.stdout.trim() }
  gitRun(['update-ref', '-d', tmpRef], cwd)
  return result
}

/**
 * POO-622 云门核对（cloud_gate 非 off 时在发号道校验通过后执行）。全部走 git 面
 * （ls-remote / fetch / rev-parse / show），零新增 API 权限——electron-release.yml
 * preflight 只有 contents: read、checkout 已 fetch-depth: 0，够用（评审实证）。
 * 读取面（复核修订）：标记先本地解析、缺对象才 fetch 进一次性私有命名空间；
 * fetch 失败按网络性/对象缺失归因（网络性→unreadable＋「重跑本 job」，对象缺失
 * →忽略并提示）；每条失败原因随 note 打印；override 只在绿标记未命中时才读
 * （绿标记命中即放行，override 只兜底，不预读）。读不到就停：tag 提交的树在
 * 本地读不到（不该发生，preflight 是全量检出）按拒绝处理。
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

  const markers = listRemoteRefs(remote, GATE_GREEN_REF_GLOB)
  if (!markers.ok) {
    return { outcome: 'unreadable', verdict: null, message: markers.message }
  }
  const markerReads: MarkerTreeRead[] = markers.refs.map(({ ref, sha }) => markerTreeForRef(remote, ref, sha, cwd))
  const fatal = markerReads.find((read): read is Extract<MarkerTreeRead, { tree: null }> => read.tree === null && read.fatal)
  if (fatal) {
    return { outcome: 'unreadable', verdict: null, message: `读不到云门绿标记 ${fatal.ref} 的对象（${fatal.note}）：核对未完成，不能判绿也不能判红` }
  }
  const markerTrees: CloudGateMarker[] = markerReads.map((read) =>
    read.tree === null ? { ref: read.ref, tree: null, note: read.note } : { ref: read.ref, tree: read.tree },
  )

  // 绿标记先行判定（override 只兜底）：树等命中即放行，连 override 引用都不读。
  const greenOnly = evaluateCloudGate({ tag, tagTree, markers: markerTrees, override: null })
  if (greenOnly.ok) {
    return { outcome: 'pass', verdict: greenOnly, message: greenOnly.message }
  }

  // 绿未中才读 override：单引用 ls-remote（轻量引用单行，parseLaneSha 的既有
  // 实现适用）；提交本地常不在，缺对象才 fetch 进同一款一次性私有命名空间。
  let override: CloudGateOverride | null = null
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
      const fetched = gitRun(['fetch', '--force', '--no-tags', remote, `${overrideRef}:${tmpRef}`], cwd)
      if (fetched.exitCode !== 0) {
        fetchErr = fetched.stderr.trim()
      } else {
        messageResult = gitRun(['show', '-s', '--format=%B', tmpRef], cwd)
        gitRun(['update-ref', '-d', tmpRef], cwd)
      }
    }
    if (messageResult === null || messageResult.exitCode !== 0) {
      const reason = messageResult === null ? fetchErr : messageResult.stderr.trim()
      return { outcome: 'unreadable', verdict: null, message: `读不到 gate-override 标注提交的内容（${overrideRef}）：${reason}` }
    }
    const parsed = parseGateOverrideMessage(messageResult.stdout)
    if (parsed === null) {
      const invalidMessage = `gate-override 标注提交（${overrideRef}）缺 approver / reason / expected-tree 字段，视为无效`
      return { outcome: 'fail', verdict: { ok: false, reason: 'override-invalid', message: invalidMessage }, message: invalidMessage }
    }
    override = { ref: overrideRef, ...parsed }
  } else if (!overrideRead.ok) {
    return { outcome: 'unreadable', verdict: null, message: overrideRead.message }
  }

  const verdict = evaluateCloudGate({ tag, tagTree, markers: markerTrees, override })
  return { outcome: verdict.ok ? 'pass' : 'fail', verdict, message: verdict.message }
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
  // 两层闸分工（POO-621 r2 第 2 条）：主闸在取号前（会话等云门绿再收尾，含树
  // 预演），这里的机器闸在 preflight——tag 已推后拦纪律违规。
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
    refuse(error instanceof Error ? error.message : String(error), '核对本次发布的 tag 与提交参数后重跑；仍失败则请发版负责人处理。')
  }
}
