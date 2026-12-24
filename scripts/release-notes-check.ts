#!/usr/bin/env bun

// POO-492: CI reconciliation for release notes (spec M2 second half). Every
// card ID claimed in the release notes must have its changes in the diff this
// tag actually landed on main — a note that claims a card the train does not
// carry stops the release here.
//
// Release-notes source, in order: `--notes-file`, the RELEASE_NOTES env var,
// then the tag commit's own message (git-flow-release-finish writes the notes
// into `release: <version> - <notes>`; the repo's tags are lightweight, so the
// commit message IS the notes).
//
// What "the card's changes are in this release" means after a squash merge:
// the lane pushes main and the tag atomically, so at preflight time
// `main..<tag>` is empty — the release's content on main is exactly the
// first-parent diff `<tag>^..<tag>`. Card→file attribution reuses the manifest
// rule (git-flow lane_manifest): extract card refs from commit subjects,
// group files per card. The per-card commits only survive squash on the
// release branch, so the attribution uses that branch ONLY when its tree is
// byte-identical to the tag's (a drifted branch must not vouch for files that
// never shipped); otherwise a card is verified by its ID appearing in the
// diff's added lines. A release-notes text with no card refs passes (old
// notes format).
//
// The gate follows the repository switch: `.release-lane.json` `enabled`
// not true skips the whole lane family, same rule as release-lane-check.ts
// and the pre-push hook.

import { existsSync, readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { isLaneEnabled, LANE_CONFIG_PATH } from './release-lane-check'

// Card references: `[A-Z]{2,5}-[0-9]+`, plus this repo's notes shorthand
// `POO-481/482` (one prefix, slash-separated numbers all share it).
const CARD_GROUP_PATTERN = /\b([A-Z]{2,5}-[0-9]+(?:\/[0-9]+)*)\b/g

export interface NotesCommitEntry {
  subject: string
  files: string[]
}

export interface ReconcileInput {
  cards: string[]
  diffFiles: string[]
  commits: NotesCommitEntry[]
  diffAddedText: string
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
 * Pure reconciliation. A claimed card is verified when either (a) the release
 * branch's commits attribute at least one file of the release diff to it, or
 * (b) its ID appears in the diff's added lines. Everything else is missing.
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
  const addedRefs = new Set(extractCardRefs(input.diffAddedText))
  const missing: string[] = []
  for (const card of input.cards) {
    if (verified[card]!.length === 0 && addedRefs.has(card)) {
      verified[card]!.push('(diff 内容引用)')
    }
    if (verified[card]!.length === 0) missing.push(card)
  }
  return { verified, missing }
}

/** The first-parent base of a commit: what main held before this release. */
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

/**
 * The release branch whose tree is byte-identical to the tag's, if any.
 * Lane flow names them release/<version> or release/pre-<version>; CI sees
 * them as remote refs, a release-prep checkout as local branches. A drifted
 * tip or deleted branch means no per-commit attribution.
 */
function exactReleaseBranch(remote: string, tag: string, commit: string): string | undefined {
  // Lane flow names the branch after the full tag (release/pre-v0.93.0).
  for (const name of [`release/pre-${tag}`, `release/${tag}`]) {
    for (const ref of [`refs/remotes/${remote}/${name}`, `refs/heads/${name}`]) {
      const resolve = Bun.spawnSync(['git', 'rev-parse', '--verify', '--quiet', ref], {
        stdout: 'pipe',
        stderr: 'pipe',
      })
      if (resolve.exitCode !== 0) continue
      const sameTree = Bun.spawnSync(['git', 'diff', '--quiet', ref, commit], {
        stdout: 'pipe',
        stderr: 'pipe',
      })
      if (sameTree.exitCode === 0) return ref
    }
  }
  return undefined
}

// GitHub Actions reads `::error::`/`::notice::` as run annotations; the same
// escaping as release-lane-check.ts so a card ID cannot shape the annotation.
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
  announce('error', '发布说明对账未通过', message, nextStep)
  process.exit(1)
}

export const RELEASE_NOTES_MISSING_NEXT_STEP =
  '发布说明写了车上没有的卡：tag 已发不可挪，用 git-flow-release-finish --abandon 作废本班后重新取号发车，或经发版负责人裁决后再发。'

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

  const base = values.base ?? firstParent(commit)
  const diffFiles = gitOutput(['diff', '--name-only', base, commit], '列发布差异文件')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
  const diffAddedText = gitOutput(['diff', '--unified=0', base, commit], '读发布差异内容')

  const branch = exactReleaseBranch(values.remote!, tag, commit)
  let commits: NotesCommitEntry[] = []
  if (branch !== undefined) {
    commits = parseCommitSubjectsAndFiles(
      gitOutput(['log', '--format=%x00%s', '--name-only', `${base}..${branch}`], '按卡归组文件'),
    )
  }

  const verdict = reconcileCards({ cards, diffFiles, commits, diffAddedText })
  if (verdict.missing.length > 0) {
    refuse(
      `说明里的卡号在本次 ${base.slice(0, 12)}..${commit.slice(0, 12)} 差异中找不到改动：${verdict.missing.join('、')}`
        + `（说明共引 ${cards.length} 张卡，差异 ${diffFiles.length} 个文件${branch === undefined ? '；发布分支不存在或已漂移，按差异内容对账' : `；按 ${branch} 主题归组对账`}）`,
      RELEASE_NOTES_MISSING_NEXT_STEP,
    )
  }
  announce(
    'notice',
    '发布说明对账通过',
    `说明里的 ${cards.length} 张卡（${cards.join('、')}）都在本次差异中${branch === undefined ? '' : `（按 ${branch} 主题归组）`}。`,
  )
}

if (import.meta.main) {
  const [command, ...argv] = process.argv.slice(2)
  try {
    if (command !== 'check') {
      throw new Error(
        'Usage: bun scripts/release-notes-check.ts check --tag vX.Y.Z --commit <sha> [--base <sha>] [--remote origin] [--notes-file path] [--config .release-lane.json]',
      )
    }
    await runCheck(argv)
  } catch (error) {
    if (process.env.GITHUB_ACTIONS === 'true' && error instanceof Error && error.stack) {
      process.stdout.write(`::debug::${annotationText(error.stack)}\n`)
    }
    refuse(error instanceof Error ? error.message : String(error), '核对本次发布的 tag、提交与说明参数后重跑；仍失败则请发版负责人处理。')
  }
}
