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
// Baseline (POO-492 review P0-1, round 2 P1a): the diff is
// `--base <线上前序版本 tag>..<本版 tag>` — the workflow passes the contract
// preflight's `previous_tag`. A run without `--base` keeps the first-parent
// baseline and STILL reconciles (a local check must produce a verdict, not
// only a hint). Only an empty or unresolvable `--base` (bootstrap, or a
// baseline tag that does not resolve) degrades to hint mode — never a guessed
// baseline (see below).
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
// Skipped ≠ distorted ≠ false-blocked (round 2 P1b): a tag whose release
// branch no longer exists has no attribution path at all — the replay marks
// it skipped (undeterminable) and never counts it as blocked. Tags a human
// adjudicated as historical distortion (the notes claim cards whose content
// actually shipped through other paths, e.g. an earlier dual-parent merge)
// are listed in `.release-lane.json` under
// `notes_check_confirmed_distortion_tags`: the replay excludes them, and
// checking one of them degrades to hint mode per that adjudication instead of
// refusing. The list is maintained by the release owner, and every entry
// requires manual verification before it is added. A hard refusal additionally
// demands a calibrated replay (at least one replayed tag passed through
// subject attribution) so an empty replay can never read as "clean history".
//
// The verdict is also the workflow step output `result` (`pass`/`hint`, round
// 2 P1b): the lane's auto_deploy condition requires `pass` — `hint` counts as
// not passed.
//
// Card references (review P0-5): only this project's prefixes (POO-/POL-),
// plus the notes shorthand `POO-481/482` (one prefix, slash-separated numbers
// all share it). Tokens like GPT-6 or GLM-5 are not card IDs.
//
// The gate follows the repository switch: `.release-lane.json` `enabled`
// not true skips the whole lane family, same rule as release-lane-check.ts
// and the pre-push hook.
//
// Pre-issuance mode (POO-593 U6): the content guard's post-merge phase calls
// this script with `--release-branch <发布分支>` and `--diff-tree <树对象>`
// BEFORE the tag exists. The two flags DEFINE the mode and must appear
// TOGETHER (U6 review 应修7: the guard always passes both; passing only one
// is a parameter error that exits 2 through the Usage path, it can never
// silently degrade to the legacy path). The diff end becomes the tree object
// (`git write-tree` on the caller side — git accepts a tree object just
// fine), card attribution still runs over `base..<release-branch>` commit
// subjects, and the `--commit` flag is accepted but never read: there is no
// release commit yet, so no commit-message notes fallback and NO time filter
// (发号前没有 tag 时刻可言；the switch is pinned at the reconcileRange call
// site below — see the source pin in release-notes-check.test.ts). An
// explicit branch that does not resolve is a SKIP (the release
// tool named it authoritatively — undeterminable, not a hint), while the
// legacy tag-derived lookup keeps its hint ladder. `--json` turns the whole
// verdict into one machine-readable line
// `{"status":"pass"|"hint"|"skip"|"fail","reason":<串>}` — pass/hint/skip
// exit 0, fail exits 1; without `--json` the human output and behavior are
// byte-for-byte what they were before.

import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { compare } from 'semver'
import { isStrictSemver } from './strict-semver'
import { isLaneEnabled, LANE_CONFIG_PATH } from './release-lane-check'

// Card references: project prefixes only (POO-/POL-), plus this repo's notes
// shorthand `POO-481/482`.
const CARD_GROUP_PATTERN = /\b((?:POO|POL)-[0-9]+(?:\/[0-9]+)*)\b/g

// Attribution may rest on these (review round 2 P2-5): dependency-churn files
// ride every train, so a branch commit whose only diff overlap is one of them
// vouches for nothing.
const NON_ATTRIBUTABLE_FILES = /(?:^|\/)(?:package\.json|bun\.lock|package-lock\.json)$/

// How many recent version tags the calibration replay covers (review P0-4).
export const REPLAY_TAG_LIMIT = 15

export interface NotesCommitEntry {
  subject: string
  files: string[]
  /** Commit time as UNIX seconds when the log carried %ct (absent = no time filter). */
  time?: number
}

export interface ReconcileInput {
  cards: string[]
  diffFiles: string[]
  commits: NotesCommitEntry[]
  /**
   * The release commit's UNIX time (round 2 P2-5): a branch commit written at
   * or after it cannot vouch for this release. Absent = no time filter.
   */
  tagTime?: number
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
 * Parse `git log --format=%x00%ct%x1f%s --name-only` output: each entry starts
 * at a NUL, its first line is the commit time (UNIX seconds) and the subject
 * separated by a unit separator (\u001f — absent in legacy input), the
 * following lines are the files that commit touched (merges list none).
 */
export function parseCommitSubjectsAndFiles(output: string): NotesCommitEntry[] {
  const entries: NotesCommitEntry[] = []
  for (const rawEntry of output.split('\u0000')) {
    if (rawEntry.trim() === '') continue
    const lines = rawEntry.split('\n').map((line) => line.trimEnd())
    let firstLine = lines.shift() ?? ''
    let time: number | undefined
    const timeSeparator = firstLine.indexOf('\u001f')
    if (timeSeparator !== -1) {
      const parsed = Number(firstLine.slice(0, timeSeparator))
      if (Number.isFinite(parsed)) time = parsed
      firstLine = firstLine.slice(timeSeparator + 1)
    }
    const subject = firstLine.trim()
    const files = lines.map((line) => line.trim()).filter((line) => line !== '')
    if (subject !== '') {
      entries.push(time === undefined ? { subject, files } : { subject, files, time })
    }
  }
  return entries
}

/**
 * Pure reconciliation. A claimed card is verified only when the release
 * branch's commits attribute at least one file of the release diff to it;
 * branch commits may not vouch for files outside the diff, may not vouch
 * through dependency-churn files (round 2 P2-5), and may not vouch at all
 * when written at or after the release commit. Everything else is missing —
 * the diff-text fallback of the first draft is gone.
 */
export function reconcileCards(input: ReconcileInput): ReconcileVerdict {
  const diffFiles = new Set(input.diffFiles)
  const verified: Record<string, string[]> = {}
  for (const card of input.cards) verified[card] ??= []
  for (const commit of input.commits) {
    if (commit.time !== undefined && input.tagTime !== undefined && commit.time >= input.tagTime) {
      continue
    }
    for (const card of extractCardRefs(commit.subject)) {
      if (!(card in verified)) continue
      const attributed = commit.files.filter(
        (file) => diffFiles.has(file) && !NON_ATTRIBUTABLE_FILES.test(file),
      )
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
  /**
   * Legacy diff end and tag-time source. Pre-issuance mode (POO-593 U6)
   * leaves it undefined: no release commit exists yet, so `--commit` is
   * accepted by the CLI but never read (no message fallback, no time filter).
   */
  commit?: string
  /** Pre-issuance diff end: a tree object (`git write-tree` on the caller side). */
  diffTree?: string
  notes: string
  remote: string
  tag?: string
  /**
   * Pre-issuance explicit attribution branch (POO-593 U6 `--release-branch`,
   * resolved to refs/heads/<名>). When absent the legacy tag-derived lookup
   * applies; when that lookup also fails there is no attribution path.
   */
  branchRef?: string
  /** Pre-issuance: no tag moment exists — the time filter stays off. */
  noTimeFilter?: boolean
}

/** One tag's reconciliation: claimed cards, diff files, subject verdict. */
function reconcileRange(range: ReconcileRange): ReconcileVerdict & { cards: string[]; diffFiles: string[] } {
  const cards = extractCardRefs(range.notes)
  const diffEnd = range.diffTree ?? range.commit
  if (diffEnd === undefined) {
    throw new Error('对账缺少差异终点：需要 --diff-tree <树对象>（发号前）或 --commit <发布提交>（旧路径）')
  }
  const diffFiles = gitOutput(['diff', '--name-only', range.base, diffEnd], '列发布差异文件')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
  const branch = range.branchRef !== undefined
    ? range.branchRef
    : range.tag === undefined ? undefined : releaseBranch(range.remote, range.tag)
  // tagTime comes from the release commit in the legacy path only; in
  // pre-issuance mode it is never read and the filter stays off entirely.
  const tagTime = range.noTimeFilter === true || range.commit === undefined
    ? undefined
    : Number(gitOutput(['show', '-s', '--format=%ct', range.commit], '读发布提交时间').trim())
  const commits =
    branch === undefined
      ? []
      : parseCommitSubjectsAndFiles(
          gitOutput(['log', '--format=%x00%ct%x1f%s', '--name-only', `${range.base}..${branch}`], '按卡归组文件'),
        )
  return { cards, diffFiles, ...reconcileCards({ cards, diffFiles, commits, tagTime }) }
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
  /** Replayed tags that passed through subject attribution (old-format excluded). */
  passedWithCards: number
  blockedTags: string[]
  /** Confirmed-distortion tags present in this repo (excluded from the window). */
  excludedByList: string[]
}

/**
 * Read-only calibration: reconcile the last `limit` version tags (excluding
 * the current one and the confirmed-distortion list) with baseline = version
 * predecessor. This is the evidence behind the hint-mode gate — until it
 * reconciles clean, the gate degrades.
 */
export function replayHistory(options: {
  remote: string
  excludeTag?: string
  /** Confirmed-distortion tags (the lane config list): never judged. */
  excludeTags?: string[]
  limit?: number
}): ReplayResult {
  const limit = options.limit ?? REPLAY_TAG_LIMIT
  const listed = options.excludeTags ?? []
  const allTags = versionTags()
  const excluded = new Set([...listed, ...(options.excludeTag === undefined ? [] : [options.excludeTag])])
  const window = allTags.filter((tag) => !excluded.has(tag)).slice(-limit)
  const entries: ReplayEntry[] = []
  for (const tag of window) {
    // Round 2 P2-4: the predecessor comes from the UNFILTERED list, so a
    // window that slid past an excluded tag still baselines on the true
    // version predecessor.
    const base = allTags[allTags.indexOf(tag) - 1] ?? ''
    const entry: ReplayEntry = { tag, base: '', status: 'skipped', cards: [], missing: [] }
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
      entry.cards = extractCardRefs(notes)
      if (entry.cards.length === 0) {
        // Old format: nothing to attribute, so a missing branch is irrelevant.
        entry.status = 'old-format'
        entries.push(entry)
        continue
      }
      // Round 2 P1b: a deleted release branch leaves no attribution path —
      // undeterminable, which is neither a distortion nor a false block.
      if (releaseBranch(options.remote, tag) === undefined) {
        entry.reason = `发布分支不存在（release/pre-${tag} 与 release/${tag} 均无）——归组不可判，不计入拦截`
        entries.push(entry)
        continue
      }
      const verdict = reconcileRange({ base, commit: `${tag}^{commit}`, notes, remote: options.remote, tag })
      entry.missing = verdict.missing
      entry.status = verdict.missing.length > 0 ? 'blocked' : 'pass'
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
    passedWithCards: judged.filter((entry) => entry.status === 'pass').length,
    blockedTags: blockedEntries.map((entry) => entry.tag),
    excludedByList: allTags.filter((tag) => listed.includes(tag)),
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
  lines.push(`历史回放 ${result.replayed} 拦 ${result.blocked} 过 ${result.passed}（其中归组 ${result.passedWithCards}／旧格式 ${result.passed - result.passedWithCards}）`)
  if (result.excludedByList.length > 0) {
    lines.push(`清单排除（已确认历史失真，不回放不拦截）：${result.excludedByList.join('、')}`)
  }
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
  // POO-593 U6: under --json the verdict is the single-line object and the
  // exit code carries the red — the content guard parses stdout for `status`,
  // so no annotation rides along.
  if (process.argv.slice(2).includes('--json')) {
    process.stdout.write(JSON.stringify({ status: 'fail', reason: message }) + '\n')
    process.exit(1)
  }
  announce('error', '发布说明对账未通过', message, nextStep)
  process.exit(1)
}

/**
 * Parameter-shape error (POO-593 U6 review 应修7): thrown for argv that
 * cannot name a mode at all (e.g. --release-branch without --diff-tree).
 * Routed through the Usage path with exit 2 — distinct from a reconciliation
 * refusal (exit 1) so wrappers can tell "called wrong" from "found red".
 */
class UsageError extends Error {}

const USAGE =
  'Usage: bun scripts/release-notes-check.ts check --tag vX.Y.Z --commit <sha> --base <前序版本 tag> [--remote origin] [--notes-file path] [--config .release-lane.json]\n'
  + '       bun scripts/release-notes-check.ts check --tag vX.Y.Z --release-branch <发布分支> --diff-tree <树对象> --base <线上前序 tag> --json\n'
  + '           （POO-593 发号前模式：--release-branch 与 --diff-tree 必须成对出现；输出 {"status":"pass|hint|skip|fail","reason":...}，fail 退出 1，其余退出 0）\n'
  + '       bun scripts/release-notes-check.ts replay [--limit 15] [--remote origin] [--config .release-lane.json]'

/** POO-593 U6: the machine verdict the guard's runNotesReconciliation consumes. */
type NotesCheckStatus = 'pass' | 'hint' | 'skip' | 'fail'

/** One JSON line, no annotations — the guard slices stdout for its finding. */
function jsonVerdict(status: NotesCheckStatus, reason: string): void {
  process.stdout.write(JSON.stringify({ status, reason }) + '\n')
}

export const RELEASE_NOTES_MISSING_NEXT_STEP =
  '发布说明写了车上没有的卡：tag 已发不可挪，用 git-flow-release-finish --abandon 作废本班后重新取号发车，或经发版负责人裁决后再发。' +
  '注意归组口径：只认发布分支上早于发布提交、且改动文件与本次差异相交（package.json/bun.lock 等依赖文件不参与归组）的提交主题——命中这两条排除规则的卡会按缺失处理。'

export const RELEASE_NOTES_HINT_NEXT_STEP =
  '对账处于提示模式（不拦截）。出路按原因：发布分支缺失＝归组不可判（回放计 skipped，无需处理）；'
    + '历史说明与内容脱节＝经发版负责人人工核实后填入 .release-lane.json 的 notes_check_confirmed_distortion_tags 清单'
    + '（清单由发版负责人维护，填入前必须逐 tag 人工核实）；本次说明错写＝改正发布说明后作废本班重新发号。'
    + '核对口径：bun scripts/release-notes-check.ts replay'

/**
 * Expose the verdict as the workflow step output the lane docs reference
 * (round 2 P1b): the `auto_deploy` condition requires `pass` — `hint` counts
 * as not passed. A refusal exits 1 and needs no output.
 */
function emitStepOutput(result: 'pass' | 'hint'): void {
  const output = process.env.GITHUB_OUTPUT
  if (output === undefined || output === '') return
  appendFileSync(output, `result=${result}\n`)
}

/** Degradation reasons the hint mode reports verbatim. */
function hintMode(reason: string, missing: string[], replay: ReplayResult, json: boolean): never {
  if (json) {
    // hint≠pass: the reason carries the degradation cause plus this run's
    // unattributed cards as a reminder, mirroring the human message below.
    const missingNote = missing.length > 0 ? `；未归组卡（提醒，不拦截）：${missing.join('、')}` : ''
    jsonVerdict('hint', `${reason}${missingNote}`)
    process.exit(0)
  }
  emitStepOutput('hint')
  const missingNote =
    missing.length > 0 ? `本次未归组卡（提醒，不拦截）：${missing.join('、')}。` : ''
  const listNote =
    replay.excludedByList.length > 0
      ? `已按确认失真清单排除（不回放不拦截）：${replay.excludedByList.join('、')}。`
      : ''
  announce(
    'warning',
    '发布说明对账（提示模式）',
    `对账为提示模式：历史回放 ${replay.replayed} 拦 ${replay.blocked} 过 ${replay.passed}（其中归组 ${replay.passedWithCards}／旧格式 ${replay.passed - replay.passedWithCards}）。`
      + `原因：${reason}。${missingNote}${listNote}`
      + `被拦的历史 tag：${replay.blockedTags.join('、') || '（无）'}。`,
    RELEASE_NOTES_HINT_NEXT_STEP,
  )
  process.exit(0)
}

/**
 * The confirmed-distortion tag list (round 2 P1b):
 * `.release-lane.json` `notes_check_confirmed_distortion_tags` — tags whose
 * notes/train mismatch a human adjudicated as historical distortion. A
 * missing file, a parse failure, or a malformed entry yields [] — the listed
 * tags then re-enter the calibration replay (they may count as blocked) and
 * the gate falls back to hint mode; the safety net is that a hint never
 * counts as pass.
 */
export function readConfirmedDistortionTags(configPath: string = LANE_CONFIG_PATH): string[] {
  if (!existsSync(configPath)) return []
  let config: unknown
  try {
    config = JSON.parse(readFileSync(configPath, 'utf8'))
  } catch {
    return []
  }
  if (config === null || typeof config !== 'object') return []
  const raw = (config as Record<string, unknown>).notes_check_confirmed_distortion_tags
  if (!Array.isArray(raw)) return []
  const tags: string[] = []
  for (const entry of raw) {
    if (typeof entry === 'string' && entry.trim() !== '') tags.push(entry.trim())
  }
  return tags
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
      // POO-593 U6 pre-issuance mode: explicit release branch + index-tree
      // diff end + machine verdict. The first two must appear TOGETHER (U6
      // review 应修7); without either the legacy behavior below is
      // byte-for-byte unchanged.
      'release-branch': { type: 'string' },
      'diff-tree': { type: 'string' },
      json: { type: 'boolean', default: false },
    },
    strict: true,
  })
  const json = values.json === true
  const explicitBranch = values['release-branch']?.trim() || undefined
  const diffTree = values['diff-tree']?.trim() || undefined
  // POO-593 U6 review（应修7）：发号前模式由 --release-branch 与 --diff-tree
  // 成对定义（守卫总是同传）。只出现其一是参数错误——既不算发号前、也不许
  // 静默当旧路径跑——走 Usage 路径退出 2（与对账拒绝的 exit 1 区分开）。
  if ((explicitBranch === undefined) !== (diffTree === undefined)) {
    throw new UsageError(
      'POO-593 发号前模式的 --release-branch 与 --diff-tree 必须同时出现（守卫总是同传）；只传其一是参数错误',
    )
  }
  const preIssuance = explicitBranch !== undefined
  // U6 review（应修1）：显式判断替代「三元＋as const」（TS1355/TS7053）。
  // 必填规则与改写前一致：--tag 总是必填；--commit 只在旧路径必填（发号前
  // 模式差异终点是 --diff-tree，--commit 收下但从不读——守卫子进程总是传）。
  if (!values.tag) throw new Error('Missing --tag')
  if (!preIssuance && !values.commit) throw new Error('Missing --commit')
  if (!isLaneEnabled(values.config)) {
    if (json) {
      jsonVerdict('skip', `${values.config} 的 enabled 不是 true，发号器已关闭——对账不可判`)
      return
    }
    announce('notice', '发号器已关闭', `${values.config} 的 enabled 不是 true，跳过发布说明对账。`)
    return
  }
  const tag = values.tag!.trim()
  // POO-593 U6: in pre-issuance mode --commit is accepted but never used
  // (no notes fallback, no tagTime, no diff end — the tree object replaces
  // it). The guard's subprocess still passes it, so it must stay legal.
  const commit = values.commit === undefined ? undefined : values.commit.trim().toLowerCase()

  let notes = ''
  if (values['notes-file']) {
    if (!existsSync(values['notes-file'])) {
      throw new Error(`读不到发布说明文件：${values['notes-file']}`)
    }
    notes = readFileSync(values['notes-file'], 'utf8')
  } else if (process.env.RELEASE_NOTES) {
    notes = process.env.RELEASE_NOTES
  } else if (preIssuance) {
    // 发号前没有可回退的发布提交信息：说明必须由发版工具交给本检查（Q4-4A）。
    throw new Error('缺发布说明：--notes-file 或 RELEASE_NOTES 环境变量（发号前模式不回退读提交信息）')
  } else {
    notes = gitOutput(['show', '-s', '--format=%B', commit!], '读发布说明')
  }

  const cards = extractCardRefs(notes)
  if (cards.length === 0) {
    if (json) {
      jsonVerdict('pass', '说明没有卡号段，按旧格式说明放行')
      return
    }
    emitStepOutput('pass')
    announce('notice', '发布说明对账通过（旧格式）', '说明没有卡号段，按旧格式说明放行。')
    return
  }

  // Attribution branch (POO-593 U6): an explicit --release-branch wins over
  // the tag-derived lookup and is authoritative — one that does not resolve
  // is a SKIP (undeterminable), not a hint; the derived lookup keeps its hint
  // ladder below.
  let branchRef: string | undefined
  if (explicitBranch !== undefined) {
    const ref = `refs/heads/${explicitBranch}`
    if (resolveRev(ref) === '') {
      const reason = `显式发布分支 ${ref} 在本地不存在——归组不可判（不可判不计入拦截）`
      if (json) {
        jsonVerdict('skip', reason)
        return
      }
      announce('warning', '发布说明对账（不可判）', reason, '核对 GIT_FLOW_RELEASE_BRANCH 与本地分支后重跑。')
      return
    }
    branchRef = ref
  } else {
    branchRef = releaseBranch(values.remote!, tag)
  }

  const confirmed = readConfirmedDistortionTags(values.config)

  // Baseline (review P0-1, round 2 P1a): the online predecessor tag the
  // workflow passes from the contract preflight. A legacy run without --base
  // keeps the first-parent baseline and still reconciles; in pre-issuance
  // mode there is no release commit to parent from, so a missing/unresolvable
  // --base is a degradation reason, never a guessed baseline.
  let base = ''
  let baselineReason = ''
  if (values.base === undefined) {
    if (preIssuance) {
      baselineReason = '未传 --base（发号前模式没有第一父提交可回退）'
    } else {
      base = firstParent(commit!)
    }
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
    hintMode(baselineReason, cards, replayHistory({ remote: values.remote!, excludeTag: tag, excludeTags: confirmed }), json)
  }

  const diffEndLabel = diffTree ?? commit!
  const verdict = reconcileRange({
    base,
    commit: diffTree === undefined ? commit : undefined,
    diffTree,
    notes,
    remote: values.remote!,
    tag,
    branchRef,
    noTimeFilter: preIssuance,
  })
  if (verdict.missing.length > 0) {
    const replay = replayHistory({ remote: values.remote!, excludeTag: tag, excludeTags: confirmed })
    if (confirmed.includes(tag)) {
      hintMode(
        `本 tag ${tag} 在已确认历史失真清单（notes_check_confirmed_distortion_tags），按既有裁决降级为提示`,
        verdict.missing,
        replay,
        json,
      )
    }
    if (branchRef === undefined) {
      hintMode(
        `本版发布分支不存在（release/pre-${tag} 与 release/${tag} 均无），归组不可判——不可判不计入拦截，也不计入失真`,
        verdict.missing,
        replay,
        json,
      )
    }
    if (replay.blocked > 0) {
      hintMode(
        `历史回放里 ${replay.blocked} 个合法历史 tag 会被当前口径拦下（误拦未清零）`,
        verdict.missing,
        replay,
        json,
      )
    }
    // Round 2 P1b-e: an empty replay must never read as clean history — a
    // hard refusal requires calibration evidence that the attribution path
    // actually passed at least one historical tag.
    if (!(replay.replayed > 0 && replay.passedWithCards > 0)) {
      hintMode(
        '历史回放没有经归组通过的样本（全部跳过或旧格式），归组路径未经验证——空回放不当作干净历史',
        verdict.missing,
        replay,
        json,
      )
    }
    refuse(
      `说明里的卡号在本次 ${base.slice(0, 12)}..${diffEndLabel.slice(0, 12)} 差异中找不到改动：${verdict.missing.join('、')}`
        + `（说明共引 ${cards.length} 张卡，差异 ${verdict.diffFiles.length} 个文件；按 ${branchRef} 提交主题归组，历史回放已校准）`,
      RELEASE_NOTES_MISSING_NEXT_STEP,
    )
  }
  if (json) {
    jsonVerdict(
      'pass',
      `说明里的 ${cards.length} 张卡（${cards.join('、')}）都在本次 ${base.slice(0, 12)}..${diffEndLabel.slice(0, 12)} 差异中`
        + `（按 ${branchRef} 主题归组）`,
    )
    return
  }
  emitStepOutput('pass')
  announce(
    'notice',
    '发布说明对账通过',
    `说明里的 ${cards.length} 张卡（${cards.join('、')}）都在本次 ${base.slice(0, 12)}..${diffEndLabel.slice(0, 12)} 差异中`
      + `（按 ${branchRef} 主题归组）`
      + `${values.base === undefined && !preIssuance ? '；--base 未传，基线=第一父提交（本机调试口径）' : ''}。`,
  )
}

function runReplay(argv: string[]): void {
  const { values } = parseArgs({
    args: argv,
    options: {
      remote: { type: 'string', default: 'origin' },
      limit: { type: 'string', default: String(REPLAY_TAG_LIMIT) },
      config: { type: 'string', default: LANE_CONFIG_PATH },
    },
    strict: true,
  })
  const limit = Number(values.limit)
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new Error(`--limit 必须是正整数：${values.limit}`)
  }
  const confirmed = readConfirmedDistortionTags(values.config)
  const result = replayHistory({ remote: values.remote!, limit, excludeTags: confirmed })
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
      throw new Error(USAGE)
    }
  } catch (error) {
    // POO-593 U6 review（应修7）：参数形状错误走 Usage 文案退出 2——不是对账
    // 拒绝（exit 1），包装层可按退出码区分「调用方式错」与「对账红」。
    if (error instanceof UsageError) {
      process.stderr.write(`${error.message}\n\n${USAGE}\n`)
      process.exit(2)
    }
    if (process.env.GITHUB_ACTIONS === 'true' && error instanceof Error && error.stack) {
      process.stdout.write(`::debug::${annotationText(error.stack)}\n`)
    }
    refuse(error instanceof Error ? error.message : String(error), '核对本次发布的 tag、提交与说明参数后重跑；仍失败则请发版负责人处理。')
  }
}
