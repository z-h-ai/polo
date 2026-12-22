#!/usr/bin/env bun

// POO-466: online gate proving that a release tag was issued by the release
// lane issuer (git-flow-release-finish). The remote lane ref
// `refs/release/lane` must exist and point at the exact commit the tag
// targets; anything else is not a number the issuer handed out.

import { parseArgs } from 'node:util'

export const RELEASE_LANE_REF = 'refs/release/lane'
export const DEFAULT_LANE_REMOTE = 'origin'

const COMMIT_PATTERN = /^[a-f0-9]{40}$/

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
      message: `远端发号道 ${RELEASE_LANE_REF} 不存在 —— tag ${tag} 不是发号器发出的号`,
    }
  }
  if (!COMMIT_PATTERN.test(laneSha)) {
    throw new Error(`读不到合法的发号道值（${RELEASE_LANE_REF} 的值无法解析：${input.laneSha}）`)
  }
  if (laneSha !== commit) {
    return {
      ok: false,
      reason: 'commit-mismatch',
      message: `远端发号道 ${RELEASE_LANE_REF} 指向 ${laneSha}，而 tag ${tag} 的提交是 ${commit} —— 不是发号器发出的号`,
    }
  }
  return { ok: true, tag, commit, laneSha }
}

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

async function runCheck(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      tag: { type: 'string' },
      commit: { type: 'string' },
      remote: { type: 'string', default: DEFAULT_LANE_REMOTE },
      ref: { type: 'string', default: RELEASE_LANE_REF },
    },
    strict: true,
  })
  for (const required of ['tag', 'commit'] as const) {
    if (!values[required]) throw new Error(`Missing --${required}`)
  }
  // 读不到：ls-remote itself failed (network/auth), which must be reported
  // differently from a lane that simply does not exist (exit 0, no output).
  const lsRemote = Bun.spawnSync([
    'git',
    'ls-remote',
    values.remote!,
    values.ref!,
  ], { stdout: 'pipe', stderr: 'pipe' })
  if (lsRemote.exitCode !== 0) {
    throw new Error(
      `读不到远端发号道 ${values.ref}（git ls-remote ${values.remote} 退出码 ${lsRemote.exitCode}）：${lsRemote.stderr.toString().trim()}`,
    )
  }
  const verdict = evaluateReleaseLane({
    laneSha: parseLaneSha(lsRemote.stdout.toString()),
    commit: values.commit!,
    tag: values.tag!,
  })
  if (!verdict.ok) {
    throw new Error(verdict.message)
  }
  process.stdout.write(
    `发号道校验通过：${RELEASE_LANE_REF} == ${verdict.commit}，tag ${verdict.tag} 由发号器发出\n`,
  )
}

if (import.meta.main) {
  const [command, ...argv] = process.argv.slice(2)
  if (command !== 'check') {
    throw new Error(
      'Usage: bun scripts/release-lane-check.ts check --tag vX.Y.Z --commit <sha> [--remote origin] [--ref refs/release/lane]',
    )
  }
  await runCheck(argv)
}
