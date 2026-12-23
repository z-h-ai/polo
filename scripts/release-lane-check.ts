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

async function runCheck(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      tag: { type: 'string' },
      commit: { type: 'string' },
      remote: { type: 'string', default: DEFAULT_LANE_REMOTE },
      ref: { type: 'string', default: RELEASE_LANE_REF },
      config: { type: 'string', default: LANE_CONFIG_PATH },
    },
    strict: true,
  })
  for (const required of ['tag', 'commit'] as const) {
    if (!values[required]) throw new Error(`Missing --${required}`)
  }
  if (!isLaneEnabled(values.config)) {
    announce('notice', '发号器已关闭', `${values.config} 的 enabled 不是 true，跳过发号道校验。`)
    return
  }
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
}

if (import.meta.main) {
  const [command, ...argv] = process.argv.slice(2)
  try {
    if (command !== 'check') {
      throw new Error(
        'Usage: bun scripts/release-lane-check.ts check --tag vX.Y.Z --commit <sha> [--remote origin] [--ref refs/release/lane] [--config .release-lane.json]',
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
