#!/usr/bin/env bun

// POO-492: CI reconciliation for release notes (spec M2 second half). Every
// card ID claimed in the release notes must have its changes in the diff this
// release actually carries.
//
// Release-notes source, in order: `--notes-file`, the RELEASE_NOTES env var,
// then the tag commit's own message (git-flow-release-finish writes the notes
// into `release: <version> - <notes>`; the repo's tags are lightweight, so the
// commit message IS the notes).
//
// Baseline (POO-492 review P0-1): the diff is `--base <线上前序版本 tag>..<本版
// tag>` — the workflow passes the contract preflight's `previous_tag`. A
// release's legitimate content can have landed on main through an earlier
// merge, so a first-parent fallback is only a last resort for local runs
// without `--base`; when the workflow cannot produce a predecessor tag
// (bootstrap) the check says so and degrades to hint mode (see below).
//
// Card→file attribution (review P0-2): ONLY the release branch's commit
// subjects, grouped over `base..<release-branch>`. Real release branches
// drift from the tag tree by hundreds of files or get deleted by the issuer,
// so no tree identity is required; a missing/unreadable branch simply skips
// the attribution path (no error). A card that attributes no diff file is
// missing. The old "the card ID appears in the diff text" fallback is gone
// (review P0-3): notes text inside a diff proves nothing about the train.
//
// Calibration replay + degradation gate (review P0-4): a real release's notes
// can legitimately name a card whose per-card commits carry different
// subjects (the card rode an earlier merge, or history's notes were written
// loosely). Until a read-only replay of the last 15 version tags reconciles
// clean, this gate runs in HINT mode: the refusal becomes a GitHub `::warning`
// annotation and exit 0. `replay` prints the same calibration on demand:
//   bun scripts/release-notes-check.ts replay
//
// Card references (review P0-5): only this project's prefixes (POO-/POL-),
// plus the notes shorthand `POO-481/482` (one prefix, slash-separated numbers
// all share it). Tokens like GPT-6 or GLM-5 are not card IDs.
//
// The gate follows the repository switch: `.release-lane.json` `enabled`
// not true skips the whole lane family, same rule as release-lane-check.ts
// and the pre-push hook.

import { existsSync, readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { compare } from 'semver'
import { isStrictSemver } from './strict-semver'
import { isLaneEnabled, LANE_CONFIG_PATH } from './release-lane-check'

// Card references: project prefixes only (POO-/POL-), plus this repo's notes
// shorthand `POO-481/482`.
const CARD_GROUP_PATTERN = /\b((?:POO|POL)-[0-9]+(?:\/[0-9]+)*)\b/g

// How many recent version tags the calibration replay covers (review P0-4).
export const REPLAY_TAG_LIMIT = 15

export interface NotesCommitEntry {
  subject: string
  files: string[]
}

export interface ReconcileInput {
  cards: string[]
  diffFiles: string[]
  commits: NotesCommitEntry[]
}

export interface ReconcileVerdict {
  verified: Record<string, string[]>
  missing: string[]
}

/** Extract unique card references, expanding the `POO-481/482` shorthand. */
export function extractCardRefs(text: string): string[] {
  const cards: string[] = []
  for (const match of text.matchAll(CARD_GROUP_PATTERN)) {
    const [prefix] = match[1]!.split('-')
    for (const part of match[1]!.split('/')) {
      const card = part.includes('-') ? part : `${prefix}-${part}`
      if (!cards.includes(card)) cards.push(card)
    }
  }
  return cards
}

/**
 * Parse `git log --format=%x00%s --name-only` output: each entry starts at a
 * NUL, its first line is the subject, the following lines are the files that
 * commit touched (merges list none).
 */
export function parseCommitSubjectsAndFiles(output: string): NotesCommitEntry[] {
  const entries: NotesCommitEntry[] = []
  for (const rawEntry of output.split('\u0000')) {
    if (rawEntry.trim() === '') continue
    const lines = rawEntry.split('\n').map((line) => line.trimEnd())
    const subject = (lines.shift() ?? '').trim()
    const files = lines.map((line) => line.trim()).filter((line) => line !== '')
    if (subject !== '') entries.push({ subject, files })
  }
  return entries
}

/**
 * Pure reconciliation. A claimed card is verified only when the release
 * branch's commits attribute at least one file of the release diff to it;
 * branch commits may not vouch for files outside the diff. Everything else is
 * missing — the diff-text fallback of the first draft is gone.
 */
export function reconcileCards(input: ReconcileInput): ReconcileVerdict {
  const diffFiles = new Set(input.diffFiles)
  const verified: Record<string, string[]> = {}
  for (const card of input.cards) verified[card] ??= []
  for (const commit of input.commits) {
    for (const card of extractCardRefs(commit.subject)) {
      if (!(card in verified)) continue
      const attributed = commit.files.filter((file) => diffFiles.has(file))
      for (const file of attributed) {
        if (!verified[card]!.includes(file)) verified[card]!.push(file)
      }
    }
  }
  const missing: string[] = []
  for (const card of input.cards) {
    if (verified[card]!.length === 0) missing.push(card)
  }
  return { verified, missing }
}

function gitOutput(args: string[], what: string): string {
  const result = Bun.spawnSync(['git', '-c', 'core.quotepath=false', ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (result.exitCode !== 0) {
    throw new Error(`git ${args[0]} 失败（${what}）：${result.stderr.toString().trim()}`)
  }
  return result.stdout.toString()
}

/** The first-parent base of a commit: local-run fallback when --base is absent. */
function firstParent(commit: string): string {
  const rev = Bun.spawnSync(
    ['git', 'rev-parse', '--verify', '--quiet', `${commit}^`],
    { stdout: 'pipe', stderr: 'pipe' },
  )
  if (rev.exitCode !== 0) {
    throw new Error(`读不到 ${commit} 的上一主干提交（tag 不能是根提交）`)
  }
  return rev.stdout.toString().trim()
}

/** Resolve a revision, '' when it does not resolve. */
function resolveRev(rev: string): string {
  const result = Bun.spawnSync(['git', 'rev-parse', '--verify', '--quiet', rev], {
    stdout: 'pipe',
    stderr: 'pipe',
  })
  return result.exitCode === 0 ? result.stdout.toString().trim() : ''
}

/** Version tags (vX.Y.Z only), sorted ascending by SemVer. */
export function versionTags(): string[] {
  return gitOutput(['tag', '--list'], '列 tag')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^v/.test(line) && isStrictSemver(line.slice(1)))
    .sort((left, right) => compare(left.slice(1), right.slice(1)))
}

/**
 * The release branch named after the tag (release/<tag> or
 * release/pre-<tag>), local or remote — no tree-identity requirement (review
 * P0-2): real branches drift or get deleted, and a drifted branch may still
 * carry the per-card commits the squash destroyed. A missing branch just
 * means no attribution path.
 */
export function releaseBranch(remote: string, tag: string): string | undefined {
  for (const name of [`release/pre-${tag}`, `release/${tag}`]) {
    for (const ref of [`refs/remotes/${remote}/${name}`, `refs/heads/${name}`]) {
      if (resolveRev(ref) !== '') return ref
    }
  }
  return undefined
}

export interface ReconcileRange {
  base: string
  commit: string
  notes: string
  remote: string
  tag?: string
}

/** One tag's reconciliation: claimed cards, diff files, subject verdict. */
function reconcileRange(range: ReconcileRange): ReconcileVerdict & { cards: string[]; diffFiles: string[] } {
  const cards = extractCardRefs(range.notes)
  const diffFiles = gitOutput(['diff', '--name-only', range.base, range.commit], '列发布差异文件')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
  const branch = range.tag === undefined ? undefined : releaseBranch(range.remote, range.tag)
  const commits =
    branch === undefined
      ? []
      : parseCommitSubjectsAndFiles(
          gitOutput(['log', '--format=%x00%s', '--name-only', `${range.base}..${branch}`], '按卡归组文件'),
        )
  return { cards, diffFiles, ...reconcileCards({ cards, diffFiles, commits }) }
}

export interface ReplayEntry {
  tag: string
  /** The predecessor tag the baseline was taken from ('' when none). */
  base: string
  status: 'pass' | 'old-format' | 'blocked' | 'skipped'
  cards: string[]
  missing: string[]
  reason?: string
}

export interface ReplayResult {
  entries: ReplayEntry[]
  /** Tags actually reconciled (skipped ones excluded). */
  replayed: number
  blocked: number
  passed: number
  blockedTags: string[]
}

/**
 * Read-only calibration: reconcile the last `limit` version tags (excluding
 * the current one) with baseline = version predecessor. This is the evidence
 * behind the hint-mode gate — until it reconciles clean, the gate degrades.
 */
export function replayHistory(options: { remote: string; excludeTag?: string; limit?: number }): ReplayResult {
  const limit = options.limit ?? REPLAY_TAG_LIMIT
  const tags = versionTags().filter((tag) => tag !== options.excludeTag)
  const window = tags.slice(-limit)
  const entries: ReplayEntry[] = []
  for (const tag of window) {
    const index = tags.indexOf(tag)
    const base = index > 0 ? tags[index - 1]! : ''
    const entry: ReplayEntry = { tag, base, status: 'skipped', cards: [], missing: [] }
    try {
      if (base === '') {
        entry.reason = '没有前序版本 tag，无法定基线'
        entries.push(entry)
        continue
      }
      if (resolveRev(base) === '' || resolveRev(`${tag}^{commit}`) === '') {
        entry.reason = `读不到 ${base} 或 ${tag} 的提交`
        entries.push(entry)
        continue
      }
      entry.base = base
      const notes = gitOutput(['show', '-s', '--format=%B', `${tag}^{commit}`], `读 ${tag} 发布说明`)
      const verdict = reconcileRange({ base, commit: `${tag}^{commit}`, notes, remote: options.remote, tag })
      entry.cards = verdict.cards
      if (verdict.cards.length === 0) {
        entry.status = 'old-format'
      } else {
        entry.missing = verdict.missing
        entry.status = verdict.missing.length > 0 ? 'blocked' : 'pass'
      }
    } catch (error) {
      entry.reason = error instanceof Error ? error.message : String(error)
    }
    entries.push(entry)
  }
  const judged = entries.filter((entry) => entry.status !== 'skipped')
  const blockedEntries = judged.filter((entry) => entry.status === 'blocked')
  return {
    entries,
    replayed: judged.length,
    blocked: blockedEntries.length,
    passed: judged.length - blockedEntries.length,
    blockedTags: blockedEntries.map((entry) => entry.tag),
  }
}

/** One line per replayed tag, plus the summary the gate quotes. */
export function replayReport(result: ReplayResult): string {
  const lines: string[] = []
  for (const entry of result.entries) {
    const base = entry.base === '' ? '（无前序）' : entry.base
    if (entry.status === 'skipped') {
      lines.push(`回放 ${tagLabel(entry.tag, base)}：跳过——${entry.reason ?? '未知原因'}`)
    } else if (entry.status === 'old-format') {
      lines.push(`回放 ${tagLabel(entry.tag, base)}：过（旧格式，说明无卡号段）`)
    } else if (entry.status === 'blocked') {
      lines.push(
        `回放 ${tagLabel(entry.tag, base)}：拦——${entry.missing.join('、')} 未归组`
          + `（说明引 ${entry.cards.length} 张卡）`,
      )
    } else {
      lines.push(`回放 ${tagLabel(entry.tag, base)}：过（${entry.cards.join('、')} 全部归组）`)
    }
  }
  lines.push(`历史回放 ${result.replayed} 拦 ${result.blocked} 过 ${result.passed}`)
  return lines.join('\n')
}

function tagLabel(tag: string, base: string): string {
  return base === '' ? `${tag}` : `${tag}（基线 ${base}）`
}

// GitHub Actions reads `::error::`/`::warning::`/`::notice::` as run
// annotations; the same escaping as release-lane-check.ts so a card ID cannot
// shape the annotation.
function annotationText(text: string): string {
  return text.replace(/%/g, '%25').replace(/\r/g, '').replace(/\n/g, '%0A').replace(/::/g, '%3A%3A')
}
function announce(kind: 'error' | 'warning' | 'notice', title: string, text: string, nextStep?: string): void {
  if (process.env.GITHUB_ACTIONS === 'true') {
    const step = nextStep === undefined ? '' : ` 下一步：${nextStep}`
    process.stdout.write(`::${kind} title=${title}::${annotationText(text + step)}\n`)
    return
  }
  const stream = kind === 'notice' ? process.stdout : process.stderr
  stream.write(`${title}：${text}\n`)
  if (nextStep !== undefined) stream.write(`  下一步：${nextStep}\n`)
}

function refuse(message: string, nextStep: string): never {
  announce('error', '发布说明对账未通过', message, nextStep)
  process.exit(1)
}

export const RELEASE_NOTES_MISSING_NEXT_STEP =
  '发布说明写了车上没有的卡：tag 已发不可挪，用 git-flow-release-finish --abandon 作废本班后重新取号发车，或经发版负责人裁决后再发。'

export const RELEASE_NOTES_HINT_NEXT_STEP =
  '对账处于提示模式（历史回放未清零）：跑 bun scripts/release-notes-check.ts replay 逐个核对被拦的历史 tag——历史说明失真的记为提醒；确属本版新增却被拦的，修发布分支命名与归组后重放，回放清零门禁自动转回拦截。'

/** Degradation reasons the hint mode reports verbatim. */
function hintMode(reason: string, missing: string[], replay: ReplayResult): never {
  const missingNote =
    missing.length > 0 ? `本次未归组卡（提醒，不拦截）：${missing.join('、')}。` : ''
  announce(
    'warning',
    '发布说明对账（提示模式）',
    `对账为提示模式：历史回放 ${replay.replayed} 拦 ${replay.blocked} 过 ${replay.passed}。`
      + `原因：${reason}。${missingNote}`
      + `被拦的历史 tag：${replay.blockedTags.join('、') || '（无）'}。`,
    RELEASE_NOTES_HINT_NEXT_STEP,
  )
  process.exit(0)
}

async function runCheck(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      tag: { type: 'string' },
      commit: { type: 'string' },
      base: { type: 'string' },
      remote: { type: 'string', default: 'origin' },
      'notes-file': { type: 'string' },
      config: { type: 'string', default: LANE_CONFIG_PATH },
    },
    strict: true,
  })
  for (const required of ['tag', 'commit'] as const) {
    if (!values[required]) throw new Error(`Missing --${required}`)
  }
  if (!isLaneEnabled(values.config)) {
    announce('notice', '发号器已关闭', `${values.config} 的 enabled 不是 true，跳过发布说明对账。`)
    return
  }
  const commit = values.commit!.trim().toLowerCase()
  const tag = values.tag!.trim()

  let notes = ''
  if (values['notes-file']) {
    if (!existsSync(values['notes-file'])) {
      throw new Error(`读不到发布说明文件：${values['notes-file']}`)
    }
    notes = readFileSync(values['notes-file'], 'utf8')
  } else if (process.env.RELEASE_NOTES) {
    notes = process.env.RELEASE_NOTES
  } else {
    notes = gitOutput(['show', '-s', '--format=%B', commit], '读发布说明')
  }

  const cards = extractCardRefs(notes)
  if (cards.length === 0) {
    announce('notice', '发布说明对账通过（旧格式）', '说明没有卡号段，按旧格式说明放行。')
    return
  }

  // Baseline (review P0-1): the online predecessor tag the workflow passes
  // from the contract preflight. An absent or unresolvable --base is a
  // degradation reason, never a guessed baseline; the first-parent fallback
  // exists only for local runs that did not pass --base at all.
  let base = ''
  let baselineReason = ''
  if (values.base === undefined) {
    base = firstParent(commit)
    baselineReason = '未传 --base，退回第一父差异（本机调试用；CI 一律传前序版本 tag）'
  } else {
    const requested = values.base.trim()
    if (requested === '') {
      baselineReason = '读不到线上前序版本 tag（bootstrap 或契约预检未给出 previous_tag）'
    } else {
      const resolved = resolveRev(requested)
      if (resolved === '') {
        baselineReason = `读不到基线 tag ${requested} 的提交`
      } else {
        base = resolved
      }
    }
  }

  if (baselineReason !== '') {
    hintMode(baselineReason, cards, replayHistory({ remote: values.remote!, excludeTag: tag }))
  }

  const verdict = reconcileRange({ base, commit, notes, remote: values.remote!, tag })
  if (verdict.missing.length > 0) {
    const replay = replayHistory({ remote: values.remote!, excludeTag: tag })
    if (replay.blocked > 0) {
      hintMode(
        `历史回放里 ${replay.blocked} 个合法历史 tag 会被当前口径拦下（误拦未清零）`,
        verdict.missing,
        replay,
      )
    }
    refuse(
      `说明里的卡号在本次 ${base.slice(0, 12)}..${commit.slice(0, 12)} 差异中找不到改动：${verdict.missing.join('、')}`
        + `（说明共引 ${cards.length} 张卡，差异 ${verdict.diffFiles.length} 个文件`
        + `${releaseBranch(values.remote!, tag) === undefined ? '；发布分支不存在，无归组路径' : '；按发布分支提交主题归组'}）`,
      RELEASE_NOTES_MISSING_NEXT_STEP,
    )
  }
  const branch = releaseBranch(values.remote!, tag)
  announce(
    'notice',
    '发布说明对账通过',
    `说明里的 ${cards.length} 张卡（${cards.join('、')}）都在本次 ${base.slice(0, 12)}..${commit.slice(0, 12)} 差异中`
      + `${branch === undefined ? '' : `（按 ${branch} 主题归组）`}。`,
  )
}

function runReplay(argv: string[]): void {
  const { values } = parseArgs({
    args: argv,
    options: {
      remote: { type: 'string', default: 'origin' },
      limit: { type: 'string', default: String(REPLAY_TAG_LIMIT) },
    },
    strict: true,
  })
  const limit = Number(values.limit)
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new Error(`--limit 必须是正整数：${values.limit}`)
  }
  const result = replayHistory({ remote: values.remote!, limit })
  process.stdout.write(replayReport(result) + '\n')
}

if (import.meta.main) {
  const [command, ...argv] = process.argv.slice(2)
  try {
    if (command === 'replay') {
      runReplay(argv)
    } else if (command === 'check') {
      await runCheck(argv)
    } else {
      throw new Error(
        'Usage: bun scripts/release-notes-check.ts check --tag vX.Y.Z --commit <sha> --base <前序版本 tag> [--remote origin] [--notes-file path] [--config .release-lane.json]\n'
          + '       bun scripts/release-notes-check.ts replay [--limit 15] [--remote origin]',
      )
    }
  } catch (error) {
    if (process.env.GITHUB_ACTIONS === 'true' && error instanceof Error && error.stack) {
      process.stdout.write(`::debug::${annotationText(error.stack)}\n`)
    }
    refuse(error instanceof Error ? error.message : String(error), '核对本次发布的 tag、提交与说明参数后重跑；仍失败则请发版负责人处理。')
  }
}
