#!/usr/bin/env bun

// POO-593 U0: release content guard — the pre-tag final content checks run
// against the INDEX tree (staged content only: unstaged edits and untracked
// files are invisible to this gate, which is the point — it checks what the
// tag will actually contain).
//
// Subcommands:
//   check                       read the index tree of the current git repo
//   check --dir <目录>          scan a directory tree (replay mode, used on a
//                               `git archive` unpack); static checks only
//   replay --tag <tag> [--parent <rev>]
//                               `git archive <tag>` into a fresh os.tmpdir()
//                               dir, run the check-dir logic there; with
//                               --parent also compare the exports table
//                               (mainline source = <rev>, result = <tag>, no
//                               release-branch side)
//   --json                      machine-readable output
//
// Phase selection: the GIT_FLOW_RELEASE_BRANCH env var present = post-merge
// phase (all checks run); absent = static phase (conflict markers, JSON
// duplicate keys, validation-mode capability table, exports static entries).
// An EMPTY value still counts as present (= merged phase, 设计「有＝合并后」);
// the merge-time checks then fail closed on the missing branch name. The
// current branch name is never read.
//
// Exit codes: any finding = 1; all green = 0; git unavailable / repo
// unreadable = red (exit 1, fail-closed). Undecidable states (unsupported
// expression syntax, missing workflow structure) are also red.
//
// Checks:
//   1. conflict markers (line-start `<<<<<<< `/`>>>>>>> `, and diff3
//      `|||||||` / `=======` only when the same file ALSO has a start or end
//      marker — a lone document divider or markdown table row is fine)
//   2. JSON duplicate keys over every staged `.json` (own linear tokenizer —
//      JSON.parse silently keeps the last duplicate, which is the bug this
//      check exists for; bun.lock is JSONC and does not match `*.json`).
//      Strict JSON grammar: trailing content after the root value, misspelled
//      literals and non-JSON numbers (`01`, `1e`, `tru`) are all red.
//   3. validation-mode capability table over
//      .github/workflows/electron-artifact-full.yml (see
//      ./release-validation-modes.ts — the single source of truth)
//   4. exports table of packages/shared/package.json: static entries (every
//      literal `./src/` target must exist in the tree) always; post-merge the
//      key set must not drop keys from HEAD or the release branch unless the
//      result tree has no code references left. Parsed loosely (the tokenizer
//      tolerates duplicate keys, so a dup-key finding does not blind this
//      check); wildcard keys and condition-object values are not resolved.
//      Known gap (accepted): a wildcard key's reference check greps the
//      prefix before `*`, so it can be wrongly exempted when references are
//      built dynamically (e.g. import('@polo-ai/shared/' + name)) — the leak
//      is documented here instead of silently dropped. A SOURCE-side package
//      json that fails to parse is red (never treated as an empty key set).
//   5. renderer real build (post-merge, only when <root>/node_modules
//      exists): `bun run electron:build:renderer`, full log to os.tmpdir().
//      Timeout cap 10 minutes: a timeout is 「未执行」 and NOT red — keeping
//      the version dispatcher from wedging beats blocking on a hung build.
//   6. release-notes reconciliation (post-merge). Requires the release tool
//      to hand over RELEASE_NOTES (design Q4-4A); without it the check is
//      「未执行：发版工具未升级」 and never runs — the old script would
//      wrongly fall back to the HEAD commit message. POO-593 U6 contract:
//      the subprocess runs
//      `release-notes-check.ts check --tag v<version> --release-branch
//      <GIT_FLOW_RELEASE_BRANCH> --commit <branch tip> --diff-tree
//      <write-tree> --base <online predecessor> --config <root>/.release-lane.json
//      --json` and prints one line {"status":"pass"|"hint"|"skip"|"fail",
//      "reason":<串>} — pass/hint/skip exit 0 (dispatched to green note /
//      ⚠ hint ≠ pass / ⚠ undeterminable), fail exits 1 and lands here as a
//      red finding. An unparseable or unknown-shape exit-0 output is
//      「未执行：对账输出不认识」 (never red). Subprocess timeouts
//      (online_version 30s, reconciliation 60s) are 「未执行」 and not red.
//      `git write-tree` failing is an index-level breakage and stays red.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { parseArgs } from 'node:util'
import { load } from 'js-yaml'
import {
  AUDIT_PRODUCING_MODES,
  ExpressionUnsupportedError,
  LEGAL_MODES,
  envValueToExpression,
  evaluatePossible,
  isAuditProducingMode,
  isLegalMode,
  isTruthy,
  resolveEntryValidationModes,
  stripExpressionWrapper,
  type ExprValue,
  type WorkflowInputDecl,
} from './release-validation-modes'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type CheckName =
  | 'git'
  | 'file-read'
  | 'conflict-markers'
  | 'json-duplicate-keys'
  | 'validation-modes'
  | 'exports-static'
  | 'exports-merge'
  | 'renderer-build'
  | 'release-notes'

export interface GuardFinding {
  check: CheckName
  file?: string
  line?: number
  /** Locator when there is no line number (e.g. `include[0] macos/x64`). */
  locator?: string
  problem: string
  fix: string
}

export interface GuardNote {
  check: CheckName | 'phase'
  message: string
}

export interface GuardReport {
  mode: 'index' | 'dir' | 'replay'
  phase: 'static' | 'merged'
  findings: GuardFinding[]
  notes: GuardNote[]
  meta: {
    conflictFilesScanned?: number
    jsonFilesScanned?: number
    exportsStaticChecked?: number
    matrixLegs?: number
    auditCoveredLegs?: number
    rendererLogPath?: string
    notesLogPath?: string
  }
}

export interface ExportEntry {
  key: string
  keyLine: number
  /** String literal value, or null for condition objects / non-strings. */
  strValue: string | null
}

export interface DupKeyRecord {
  /** Container path (dot-joined keys, '' at the top level). */
  path: string
  key: string
  firstLine: number
  dupLines: number[]
  count: number
}

// ---------------------------------------------------------------------------
// JSON tokenizer + DOM (strict JSON; line-number aware; duplicate-key aware).
// Deliberately NOT JSON.parse — duplicate keys must survive extraction so the
// exports check can still read a file that check 2 is reporting.
// ---------------------------------------------------------------------------

type JsonNode =
  | { type: 'obj'; byKey: Map<string, JsonNode> }
  | { type: 'arr'; items: JsonNode[] }
  | { type: 'str'; value: string; line: number }
  | { type: 'lit'; value: string; line: number }

interface JsonDocument {
  root: JsonNode | null
  error: string | null
  dupRecords: DupKeyRecord[]
}

export function parseJsonDocument(src: string): JsonDocument {
  const dupRecords: DupKeyRecord[] = []
  interface Frame {
    type: 'obj' | 'arr'
    keys: Map<string, { firstLine: number; count: number; dupLines: number[] }>
  }
  const frames: Frame[] = []
  // keyPathStack[i] = the key under which frame[i]'s container is bound in its parent
  const keyPathStack: string[] = []
  let i = 0
  let line = 1
  let error: string | null = null
  const n = src.length

  const fail = (message: string): void => {
    if (error === null) error = `${message}（第 ${line} 行附近）`
  }

  const skipWs = (): void => {
    while (i < n) {
      const c = src[i]
      if (c === '\n') {
        line++
        i++
      } else if (c === ' ' || c === '\t' || c === '\r') {
        i++
      } else {
        break
      }
    }
  }

  // Shared sticky scanner for string bodies (POO-593 U0 review 建议15): jump
  // segment-by-segment to the next special spot instead of walking one char
  // at a time — the naive per-char loop cost ~1s across a full-tree index
  // scan. The alternation tries the escape pair `\\.` FIRST, so an escaped
  // quote `\"` is consumed as a pair and never reads as the terminator. Reset
  // per call; parseJsonDocument is synchronous.
  const STRING_SPECIAL = /\\.|["\n]/g

  const readString = (): string | null => {
    // src[i] === '"'; returns the DECODED value, null on unterminated string
    i++
    let raw = ''
    STRING_SPECIAL.lastIndex = i
    for (;;) {
      const m = STRING_SPECIAL.exec(src)
      if (m === null) {
        i = n
        fail('字符串没有闭合')
        return null
      }
      raw += src.slice(i, m.index)
      const hit = m[0]
      if (hit === '"') {
        i = m.index + 1
        try {
          return JSON.parse('"' + raw + '"')
        } catch {
          fail('字符串转义非法')
          return ''
        }
      }
      if (hit === '\n') {
        // raw newline: strict JSON forbids it — record the failure but keep
        // scanning so this file's duplicate keys still get reported
        line++
        i = m.index + 1
        fail('字符串未闭合就换行（严格 JSON 不允许）')
        continue
      }
      // escape pair (\x): keep it raw; JSON.parse validates it below
      raw += hit
      i = m.index + hit.length
    }
  }

  const emitDupsAndPop = (frame: Frame): string => {
    // path of THIS container = its ancestor slots plus its own binding key
    const path = keyPathStack.filter((k) => k !== '').join('.')
    for (const [key, seen] of frame.keys) {
      if (seen.count >= 2) {
        dupRecords.push({ path, key, firstLine: seen.firstLine, dupLines: [...seen.dupLines], count: seen.count })
      }
    }
    frames.pop()
    keyPathStack.pop()
    return path
  }

  const bailObj = (byKey: Map<string, JsonNode>): JsonNode => {
    const frame = frames[frames.length - 1]
    if (frame && frame.type === 'obj') emitDupsAndPop(frame)
    return { type: 'obj', byKey }
  }

  const parseValue = (pendingKey: string | null): JsonNode => {
    skipWs()
    if (i >= n) {
      fail('意外结束')
      return { type: 'lit', value: '', line }
    }
    const c = src[i]
    if (c === '"') {
      const startLine = line
      const v = readString()
      return { type: 'str', value: v ?? '', line: startLine }
    }
    if (c === '{') {
      i++
      const byKey = new Map<string, JsonNode>()
      const frame: Frame = { type: 'obj', keys: new Map() }
      frames.push(frame)
      keyPathStack.push(pendingKey ?? '')
      skipWs()
      if (i < n && src[i] === '}') {
        i++
        emitDupsAndPop(frame)
        return { type: 'obj', byKey }
      }
      for (;;) {
        skipWs()
        if (i >= n || src[i] !== '"') {
          fail('对象键缺失或不是字符串')
          return bailObj(byKey)
        }
        const keyLine = line
        const key = readString()
        if (key === null) return bailObj(byKey)
        skipWs()
        if (i >= n || src[i] !== ':') {
          fail('对象键后缺少冒号')
          return bailObj(byKey)
        }
        i++
        const seen = frame.keys.get(key)
        if (seen) {
          seen.count++
          seen.dupLines.push(keyLine)
        } else {
          frame.keys.set(key, { firstLine: keyLine, count: 1, dupLines: [] })
        }
        const value = parseValue(key)
        if (!byKey.has(key)) byKey.set(key, value)
        if (frames[frames.length - 1] !== frame) {
          // an inner bail consumed our frame bookkeeping; stop here
          return { type: 'obj', byKey }
        }
        skipWs()
        if (i < n && src[i] === ',') {
          i++
          continue
        }
        if (i < n && src[i] === '}') {
          i++
          break
        }
        fail('对象成员之间缺少逗号或缺少闭合花括号')
        break
      }
      emitDupsAndPop(frame)
      return { type: 'obj', byKey }
    }
    if (c === '[') {
      i++
      const items: JsonNode[] = []
      const frame: Frame = { type: 'arr', keys: new Map() }
      frames.push(frame)
      keyPathStack.push(pendingKey ?? '')
      skipWs()
      if (i < n && src[i] === ']') {
        i++
        frames.pop()
        keyPathStack.pop()
        return { type: 'arr', items }
      }
      for (;;) {
        items.push(parseValue(null))
        if (frames[frames.length - 1] !== frame) return { type: 'arr', items }
        skipWs()
        if (i < n && src[i] === ',') {
          i++
          continue
        }
        if (i < n && src[i] === ']') {
          i++
          break
        }
        fail('数组元素之间缺少逗号或缺少闭合方括号')
        break
      }
      frames.pop()
      keyPathStack.pop()
      return { type: 'arr', items }
    }
    const start = i
    const startLine = line
    while (i < n && !'{}[],:" \t\r\n'.includes(src[i])) i++
    if (i === start) {
      fail(`意外字符「${src[i] ?? ''}」`)
      i++
      return { type: 'lit', value: '', line: startLine }
    }
    // 严格 JSON 文法（POO-593 U0 review 阻断1）：字面量只认 true|false|null，
    // 数字按 `-?0|[1-9]\d*`（可选小数与指数）——`01`、`1e`、`tru` 都红。
    // 宽松之处只在重复键容错，文法本身不放松。
    const word = src.slice(start, i)
    if (!/^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)$/.test(word)) {
      fail(`字面量「${word}」不是合法 JSON 字面量/数字（只认 true|false|null 与 JSON 数字文法）`)
    }
    return { type: 'lit', value: word, line: startLine }
  }

  skipWs()
  const root = parseValue(null)
  // 根值解析完还必须校验收尾（阻断1）：skipWs 之后还有内容＝红——
  // `{"a":1}}`（多右括号）、`{}{}`（两对象相连）以前会静默通过。
  skipWs()
  if (i < n) {
    fail('根值之后还有多余内容')
  }
  return { root, error, dupRecords }
}

/**
 * One finding per duplicated (nesting level, key): file, key name, the lines
 * where it recurs, the first-occurrence line and the total occurrence count.
 * A malformed file yields a parse-failure finding — the check is red on it
 * (fail-closed); a file that cannot be parsed as JSON must never pass.
 */
export function findDuplicateJsonKeys(file: string, content: string): GuardFinding[] {
  const doc = parseJsonDocument(content)
  const findings: GuardFinding[] = []
  if (doc.error !== null) {
    findings.push({
      check: 'json-duplicate-keys',
      file,
      problem: `JSON 解析失败：${doc.error}`,
      fix: '修成严格 JSON（JSONC 请改后缀，别叫 .json）',
    })
  }
  for (const rec of doc.dupRecords) {
    const where = rec.path === '' ? '顶层' : `「${rec.path}」下`
    findings.push({
      check: 'json-duplicate-keys',
      file,
      line: rec.dupLines[0],
      problem: `键「${rec.key}」在${where}重复了 ${rec.count} 次（首次第 ${rec.firstLine} 行，重复行 ${rec.dupLines.join('、')}）；JSON.parse 只留最后一个，行为随键序漂移`,
      fix: '删掉重复键，只留意图中的一个',
    })
  }
  return findings
}

/**
 * Extract the `exports` map from a package.json body, tolerating duplicate
 * keys (first occurrence wins) and without requiring the file to parse clean.
 * Returns entries in file order; strValue is null for non-string values
 * (condition objects), which the guard does not resolve.
 */
export function extractExportsEntries(content: string): { entries: ExportEntry[]; error: string | null } {
  const doc = parseJsonDocument(content)
  if (doc.error !== null || doc.root === null || doc.root.type !== 'obj') {
    return { entries: [], error: doc.error ?? '根不是 JSON 对象' }
  }
  const exportsNode = doc.root.byKey.get('exports')
  if (!exportsNode) return { entries: [], error: null }
  if (exportsNode.type !== 'obj') return { entries: [], error: 'exports 不是对象' }
  // re-walk the exports object in file order: byKey loses order, so pull
  // entries from a second targeted pass over the raw text is overkill — the
  // DOM keeps first-wins semantics; file order is nice-to-have only. To keep
  // order we re-parse just the exports subtree keys via insertion order of
  // byKey, which Map preserves.
  const entries: ExportEntry[] = []
  for (const [key, value] of exportsNode.byKey) {
    const isStr = value.type === 'str'
    entries.push({
      key,
      keyLine: isStr ? (value as { line: number }).line : 0,
      strValue: isStr ? (value as { value: string }).value : null,
    })
  }
  return { entries, error: null }
}

/** First string value bound to `key` at the TOP level of a package.json. */
export function extractTopLevelString(content: string, key: string): string | null {
  const doc = parseJsonDocument(content)
  if (doc.root === null || doc.root.type !== 'obj') return null
  const node = doc.root.byKey.get(key)
  return node && node.type === 'str' ? node.value : null
}

// ---------------------------------------------------------------------------
// Check 1: conflict markers
// ---------------------------------------------------------------------------

type MarkerKind = 'start' | 'end' | 'diff3' | 'separator-paired'

const MARKER_FIX: Record<MarkerKind, string> = {
  start: '合并未完成：解决冲突后删除整段冲突块（含行首开始标记）',
  end: '合并未完成：解决冲突后删除整段冲突块（含行首结束标记）',
  diff3: 'diff3 冲突残留：删除该基线段与其分隔行',
  'separator-paired': '该分隔线与本文件的冲突标记成对出现，属于冲突块：解决冲突后整块删除（文档里孤立的分隔线不算）',
}

const MARKER_PROBLEM: Record<MarkerKind, string> = {
  start: '行首开始标记',
  end: '行首结束标记',
  diff3: '行首 diff3 基线分隔 `|||||||`',
  'separator-paired': '行首 `=======` 与同文件冲突开始标记成对',
}

/**
 * Line-scan one text body. `=======` and the diff3 baseline separator
 * `|||||||` at line start only count when the SAME file also has a start
 * (`<<<<<<< `) or end (`>>>>>>> `) marker — a lone document divider or a
 * markdown table rule is fine (POO-593 U0 review 建议7; the markdown empty
 * table row `|||||||||` used to false-red here).
 */
export function scanConflictMarkersInText(content: string): { line: number; kind: MarkerKind }[] {
  const lines = content.split('\n')
  const out: { line: number; kind: MarkerKind }[] = []
  let hasBlockMarker = false
  const pairedLines: number[] = []
  lines.forEach((text, idx) => {
    if (/^(<<<<<<<|>>>>>>>) /.test(text)) {
      hasBlockMarker = true
      out.push({ line: idx + 1, kind: text.startsWith('<<<<<<< ') ? 'start' : 'end' })
      return
    }
    if (/^\|{7}/.test(text) || /^=======$/.test(text)) pairedLines.push(idx + 1)
  })
  if (hasBlockMarker) {
    for (const line of pairedLines) {
      out.push({ line, kind: /^=======$/.test(lines[line - 1]) ? 'separator-paired' : 'diff3' })
    }
  }
  out.sort((a, b) => a.line - b.line)
  return out
}

export function markerFinding(file: string, hit: { line: number; kind: MarkerKind }): GuardFinding {
  return {
    check: 'conflict-markers',
    file,
    line: hit.line,
    problem: MARKER_PROBLEM[hit.kind],
    fix: MARKER_FIX[hit.kind],
  }
}

// ---------------------------------------------------------------------------
// Subprocess plumbing
// ---------------------------------------------------------------------------

export interface RunResult {
  status: number | null
  stdout: string
  stderr: string
  spawnError?: string
  /** opts.timeoutMs elapsed and the child was killed (spawnSync ETIMEDOUT). */
  timedOut?: boolean
}

export type RunFn = (
  cmd: string[],
  opts?: { cwd?: string; timeoutMs?: number; input?: string; env?: Record<string, string> },
) => RunResult

export const defaultRun: RunFn = (cmd, opts = {}) => {
  const r = spawnSync(cmd[0], cmd.slice(1), {
    cwd: opts.cwd,
    timeout: opts.timeoutMs,
    input: opts.input,
    env: opts.env ? { ...process.env, ...opts.env } : process.env,
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
  })
  return {
    status: r.status,
    stdout: r.stdout ?? '',
    stderr: r.stderr ?? '',
    spawnError: r.error ? String(r.error) : undefined,
    timedOut: (r.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT',
  }
}

// ---------------------------------------------------------------------------
// Subprocess timeouts (POO-593 U0 review 建议11): each cap turns its check
// into a 「未执行」 note, never a red — 防 the release dispatcher (发号器)
// wedging beats blocking on a hung child. The reconciliation and renderer
// caps keep the post-merge phase bounded; the online-version cap bounds a
// network call.
// ---------------------------------------------------------------------------

/** 渲染层真实打包上限：10 分钟（真实安装依赖后的完整 vite 构建很重）。 */
const RENDERER_BUILD_TIMEOUT_MS = 10 * 60 * 1000
/** 发布说明对账子进程上限：60 秒（本地 git 差异计算，不该更久）。 */
const NOTES_RECON_TIMEOUT_MS = 60_000
/** 线上前序版本命令（走网络）上限：30 秒。 */
const ONLINE_VERSION_TIMEOUT_MS = 30_000

/** git grep failed for a real reason (not "no match"): the guard fails closed. */
export class GuardGitError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'GuardGitError'
  }
}

// git grep -z -n record shape (verified empirically): newline-terminated
// records of `path\0line\0text`; no match = exit 1 with empty output.
function gitGrepRecordsOrThrow(run: RunFn, r: RunResult, what: string): { file: string; line: number; text: string }[] {
  if (r.spawnError !== undefined || r.status === null || r.status > 1) {
    throw new GuardGitError(`git grep ${what}失败：exit=${r.status} ${r.stderr.trim().slice(0, 200)} ${r.spawnError ?? ''}`)
  }
  if (r.status !== 0) return []
  const out: { file: string; line: number; text: string }[] = []
  for (const record of r.stdout.split('\n')) {
    if (record === '') continue
    const parts = record.split('\0')
    if (parts.length < 3) continue
    out.push({ file: parts[0], line: Number(parts[1]), text: parts.slice(2).join('\0') })
  }
  return out
}

/** `git grep --cached -z -n -I -E` over the index (conflict-marker scan). */
function grepIndexMatches(root: string, patterns: string[], run: RunFn): { file: string; line: number; text: string }[] {
  const args = ['grep', '--cached', '-z', '-n', '-I', '-E']
  for (const p of patterns) args.push('-e', p)
  const r = run(['git', ...args], { cwd: root })
  return gitGrepRecordsOrThrow(run, r, '(index 冲突标记)')
}

/** `git grep -z -n -F` for fixed strings, on the index (--cached) or a rev. */
function grepFixedLineHits(root: string, patterns: string[], opts: { cached?: boolean; rev?: string }, run: RunFn): { file: string; text: string }[] {
  if (patterns.length === 0) return []
  const args = ['grep', '-z', '-n', '-F']
  if (opts.cached) args.push('--cached')
  for (const p of patterns) args.push('-e', p)
  if (opts.rev) args.push(opts.rev)
  const r = run(['git', ...args], { cwd: root })
  return gitGrepRecordsOrThrow(run, r, opts.rev ? `(rev ${opts.rev})` : '(index 引用)').map(({ file, text }) => ({
    // grepping a rev prefixes every path with `<rev>:` — strip it so renderer
    // detection and display see the plain tree-relative path
    file: opts.rev && file.startsWith(opts.rev + ':') ? file.slice(opts.rev.length + 1) : file,
    text,
  }))
}

export interface ReferenceRequest {
  key: string
  patterns: string[]
  matchPatterns: string[]
}

/**
 * Batched reference lookup: ONE git grep serves every lost key (a per-key
 * grep over a 20k-file tree × 53 keys is minutes; a single pass is seconds).
 * git sees the loose grep patterns; each matched line is attributed to a key
 * only when its text contains one of the key's exact quote-bounded match
 * patterns, so a longer specifier never counts for a shorter key.
 */
export type ReferenceSearch = (requests: ReferenceRequest[]) => Map<string, string[]>

function batchedReferenceSearch(root: string, opts: { cached?: boolean; rev?: string }, run: RunFn): ReferenceSearch {
  return (requests) => {
    const result = new Map<string, string[]>()
    if (requests.length === 0) return result
    const allPatterns = [...new Set(requests.flatMap((r) => r.patterns))]
    const hits = grepFixedLineHits(root, allPatterns, opts, run)
    for (const request of requests) {
      const files = new Set(hits.filter((h) => request.matchPatterns.some((p) => h.text.includes(p))).map((h) => h.file))
      result.set(request.key, [...files])
    }
    return result
  }
}

// ---------------------------------------------------------------------------
// Check 4: exports table
// ---------------------------------------------------------------------------

export interface MergeSource {
  label: string
  keys: string[]
}

export interface LostExport {
  key: string
  sourceLabels: string[]
  referencedInResult: boolean
  referenceFiles: string[]
  rendererRelated: boolean
}

const RENDERER_PREFIX = 'apps/electron/src/renderer/'

/**
 * Patterns that decide whether a key is still referenced. `grep` patterns go
 * to git (loose — bare specifiers keep the single-pass grep cheap over big
 * trees); `match` patterns are the exact quote-bounded variants used to
 * attribute each matched line to a key, so `'@polo-ai/shared/agent/modes'`
 * never counts for the `'@polo-ai/shared/agent'` key.
 */
export function referencePatterns(key: string): { grep: string[]; match: string[]; wildcard: boolean } {
  const pkgPath = key === '.' ? '@polo-ai/shared' : `@polo-ai/shared/${key.replace(/^\.\//, '')}`
  const star = pkgPath.indexOf('*')
  if (star >= 0) {
    // Wildcard keys cannot be grepped literally; match the prefix before the
    // first `*`. KNOWN GAP (accepted by the plan): a wildcard key may be
    // wrongly exempted when references are assembled dynamically, because the
    // literal prefix never appears in source. Documented here on purpose.
    const prefix = pkgPath.slice(0, star)
    return { grep: [prefix], match: [`'${prefix}`, `"${prefix}`, prefix], wildcard: true }
  }
  return { grep: [pkgPath], match: [`'${pkgPath}'`, `"${pkgPath}"`], wildcard: false }
}

/**
 * Post-merge exports comparison: the result tree's key set must keep every
 * key from each source, unless the result tree has no references left to the
 * key's import specifier. Findings are renderer-related first, then by
 * sub-path. Wildcard-key losses are exempted when the prefix grep finds
 * nothing (see the known-gap comment on referencePatterns).
 */
export function checkExportsMerge(opts: {
  sources: MergeSource[]
  resultEntries: ExportEntry[]
  searchReferences: ReferenceSearch
}): { lost: LostExport[]; findings: GuardFinding[] } {
  const resultKeys = new Set(opts.resultEntries.map((e) => e.key))
  const resultLineByKey = new Map<string, number>()
  for (const e of opts.resultEntries) {
    if (e.keyLine > 0 && !resultLineByKey.has(e.key)) resultLineByKey.set(e.key, e.keyLine)
  }
  const lost: LostExport[] = []
  const missingKeys: string[] = []
  const seenKeys = new Set<string>()
  for (const source of opts.sources) {
    for (const key of source.keys) {
      if (resultKeys.has(key) || seenKeys.has(key)) continue
      seenKeys.add(key)
      missingKeys.push(key)
    }
  }
  const references = opts.searchReferences(
    missingKeys.map((key) => {
      const patterns = referencePatterns(key)
      return { key, patterns: patterns.grep, matchPatterns: patterns.match }
    }),
  )
  const findings: GuardFinding[] = []
  for (const key of missingKeys) {
    const labels = opts.sources.filter((s) => s.keys.includes(key)).map((s) => s.label)
    const files = references.get(key) ?? []
    const rendererRelated = files.some((f) => f.startsWith(RENDERER_PREFIX))
    const entry: LostExport = {
      key,
      sourceLabels: labels,
      referencedInResult: files.length > 0,
      referenceFiles: files,
      rendererRelated,
    }
    lost.push(entry)
    if (files.length === 0) {
      // tolerated loss: nothing in the result tree imports this key anymore
      continue
    }
    const filesSummary = files.slice(0, 3).join(', ') + (files.length > 3 ? ` 等 ${files.length} 个文件` : '')
    findings.push({
      check: 'exports-merge',
      file: 'packages/shared/package.json',
      line: resultLineByKey.get(key) ?? undefined,
      locator: key,
      problem: `出口表丢键：${key}（来自 ${labels.join('、')}）在结果树仍有引用：${filesSummary}${entry.rendererRelated ? '（含渲染层）' : ''}`,
      fix: '把该出口键加回结果树的 exports；或先清干净结果树里对它的全部引用',
    })
  }
  findings.sort((a, b) => {
    const ra = lost.find((l) => l.key === a.locator)?.rendererRelated ? 1 : 0
    const rb = lost.find((l) => l.key === b.locator)?.rendererRelated ? 1 : 0
    if (ra !== rb) return rb - ra
    return (a.locator ?? '').localeCompare(b.locator ?? '')
  })
  return { lost, findings }
}

export function checkExportsStatic(
  entries: ExportEntry[],
  existsInTree: (treePath: string) => boolean,
): { findings: GuardFinding[]; checked: number } {
  const findings: GuardFinding[] = []
  let checked = 0
  for (const entry of entries) {
    if (entry.strValue === null) continue // condition object — not resolved
    if (!entry.strValue.startsWith('./src/')) continue
    if (entry.strValue.includes('*')) continue // wildcard target — not resolved
    if (!entry.key.startsWith('.')) continue // keys look like `./x` (or `.`)
    checked++
    const target = `packages/shared/${entry.strValue.slice(2)}`
    if (!existsInTree(target)) {
      findings.push({
        check: 'exports-static',
        file: 'packages/shared/package.json',
        line: entry.keyLine > 0 ? entry.keyLine : undefined,
        locator: entry.key,
        problem: `出口表键 ${entry.key} 指向的目标文件在树里不存在：${target}`,
        fix: '把目标文件补回树里，或把该出口键改指存在的文件',
      })
    }
  }
  return { findings, checked }
}

/**
 * Source-side exports keys for the merge-time comparison (POO-593 U0 review
 * 应修5). A source file (HEAD / release branch / replay parent) that fails to
 * parse must be RED — treating it as an empty key set would silently pass a
 * merge that dropped everything. Throws GuardGitError; callers fail closed.
 */
function exportKeysOrThrow(content: string, sourceLabel: string): string[] {
  const extracted = extractExportsEntries(content)
  if (extracted.error !== null) {
    throw new GuardGitError(`来处「${sourceLabel}」的 packages/shared/package.json 解析失败：${extracted.error}——不得当空键集（fail-closed）`)
  }
  return extracted.entries.map((e) => e.key)
}

// ---------------------------------------------------------------------------
// Check 3: validation-mode capability table over the artifact workflow
// ---------------------------------------------------------------------------

const WORKFLOW_REL_PATH = '.github/workflows/electron-artifact-full.yml'
/** 发号机制仓库侧配置（对账读 online_version，子进程经 --config 读同一份）。 */
const LANE_CONFIG_FILE = '.release-lane.json'
const AUDIT_STEP_NAME = 'Require macOS Developer ID signing audit'

export interface ValidationLegPlan {
  index: number
  label: string
  explicit: boolean
  modes: ExprValue[]
  error: string | null
}

export interface ValidationModePlan {
  legs: ValidationLegPlan[]
  envExpr: string
  auditIf: string
  auditCovered: number[]
}

export interface ValidationModesResult {
  findings: GuardFinding[]
  plan: ValidationModePlan | null
}

export function computeValidationModePlan(doc: unknown): { plan: ValidationModePlan | null; structuralError: string | null } {
  const jobs = (doc as { jobs?: Record<string, unknown> } | null)?.jobs
  const build = jobs && typeof jobs === 'object' ? (jobs as Record<string, unknown>).build : undefined
  if (!build || typeof build !== 'object') {
    return { plan: null, structuralError: '读不到 jobs.build' }
  }
  const buildObj = build as Record<string, unknown>
  const strategy = buildObj.strategy as Record<string, unknown> | undefined
  const matrix = strategy && typeof strategy === 'object' ? (strategy as Record<string, unknown>).matrix : undefined
  if (!matrix || typeof matrix !== 'object' || Array.isArray(matrix)) {
    return { plan: null, structuralError: '读不到 jobs.build.strategy.matrix（应为对象）' }
  }
  const matrixObj = matrix as Record<string, unknown>
  // fail-closed（建议9）：include 以外的键——exclude、维度数组形态——都无法
  // 逐腿枚举「有效模式」，直接红，不做部分解析
  const nonIncludeKeys = Object.keys(matrixObj).filter((k) => k !== 'include')
  if (nonIncludeKeys.length > 0) {
    return { plan: null, structuralError: `strategy.matrix 出现 include 以外的键（${nonIncludeKeys.join('、')}）：exclude／维度数组形态无法逐腿判定有效模式` }
  }
  const include = matrixObj.include
  if (!Array.isArray(include) || include.length === 0) {
    return { plan: null, structuralError: '读不到 jobs.build.strategy.matrix.include（应为非空数组）' }
  }
  const env = buildObj.env as Record<string, unknown> | undefined
  const envRaw = env && typeof env === 'object' ? env.POLO_AI_ARTIFACT_VALIDATION_MODE : undefined
  if (typeof envRaw !== 'string') {
    return { plan: null, structuralError: '读不到 jobs.build.env.POLO_AI_ARTIFACT_VALIDATION_MODE（应为字符串）' }
  }
  // GitHub 只有包在 `${{ }}` 内才是表达式（建议8）；`POLO_AI_ARTIFACT_
  // VALIDATION_MODE: signing` 这类字面量直接当字面模式名，不进求值器
  const envExpr = envValueToExpression(envRaw)

  const inputsRaw = (doc as { on?: { workflow_call?: { inputs?: Record<string, Record<string, unknown>> } } }).on?.workflow_call?.inputs
  const inputDecls: Record<string, WorkflowInputDecl> = {}
  if (inputsRaw && typeof inputsRaw === 'object') {
    for (const [name, decl] of Object.entries(inputsRaw)) {
      const type = typeof decl.type === 'string' ? decl.type : 'other'
      inputDecls[name] =
        type === 'boolean'
          ? { type: 'boolean' }
          : type === 'string'
            ? { type: 'string', default: typeof decl.default === 'string' ? decl.default : '' }
            : { type: 'other' }
    }
  }

  const legs: ValidationLegPlan[] = []
  include.forEach((entry, index) => {
    const label =
      entry && typeof entry === 'object' && typeof (entry as Record<string, unknown>).platform === 'string'
        ? `include[${index}] ${(entry as Record<string, unknown>).platform}/${String((entry as Record<string, unknown>).arch ?? '*')}`
        : `include[${index}]`
    if (!entry || typeof entry !== 'object') {
      legs.push({ index, label, explicit: false, modes: [], error: 'matrix 条目不是对象' })
      return
    }
    try {
      const modes = resolveEntryValidationModes(entry as Record<string, unknown>, envExpr, inputDecls)
      legs.push({ index, label, explicit: typeof (entry as Record<string, unknown>).validation_mode === 'string', modes, error: null })
    } catch (err) {
      legs.push({
        index,
        label,
        explicit: false,
        modes: [],
        error: err instanceof ExpressionUnsupportedError ? err.message : String(err),
      })
    }
  })

  const stepsRaw = buildObj.steps
  let auditIf: string | null = null
  let auditStepFound = false
  if (Array.isArray(stepsRaw)) {
    for (const step of stepsRaw) {
      if (step && typeof step === 'object' && (step as Record<string, unknown>).name === AUDIT_STEP_NAME) {
        auditStepFound = true
        const rawIf = (step as Record<string, unknown>).if
        if (typeof rawIf === 'string') auditIf = stripExpressionWrapper(rawIf)
        break
      }
    }
  }
  if (!auditStepFound) {
    return { plan: null, structuralError: `找不到「${AUDIT_STEP_NAME}」一步，无法核对不变量 b` }
  }
  if (auditIf === null) {
    return { plan: null, structuralError: `「${AUDIT_STEP_NAME}」一步缺字符串 if 表达式` }
  }

  const auditCovered: number[] = []
  for (const leg of legs) {
    if (leg.error !== null) continue
    const entry = include[leg.index] as Record<string, unknown>
    let possibles: ExprValue[]
    try {
      possibles = evaluatePossible(auditIf, { matrix: entry, inputDecls })
    } catch {
      continue // surfaced via analyze below as an audit-if evaluation failure
    }
    // The step runs whenever the expression is truthy; with enumerated
    // boolean inputs we conservatively treat "truthy in any branch" as covered.
    if (possibles.some((v) => isTruthy(v))) auditCovered.push(leg.index)
  }

  return { plan: { legs, envExpr, auditIf, auditCovered }, structuralError: null }
}

export function analyzeValidationModes(doc: unknown, workflowLabel: string): ValidationModesResult {
  const base = { check: 'validation-modes' as const, file: workflowLabel }
  const { plan, structuralError } = computeValidationModePlan(doc)
  const findings: GuardFinding[] = []
  if (plan === null) {
    findings.push({
      ...base,
      problem: structuralError ?? '工作流结构无法解析',
      fix: `恢复 ${WORKFLOW_REL_PATH} 的 matrix/env/审计步结构（终检要求能判定每条腿的有效模式）`,
    })
    return { findings, plan: null }
  }

  for (const leg of plan.legs) {
    if (leg.error !== null) {
      findings.push({
        ...base,
        locator: leg.label,
        problem: `无法判定 ${leg.label} 的有效模式：${leg.error}`,
        fix: '给该腿显式写 validation_mode，或把表达式改回守卫支持的子集（( ) && || == != 与单引号字面量）',
      })
      continue
    }
    // 不变量 (a)＋(b)（POO-593 U0 review 阻断2）：有效模式求值结果含非字符
    // 串（布尔等）时，两条不变量都无法核对——(a) 无法证明 ∈ 合法集，
    // (b) 无法证明恒产审计——都必须红，不能拿 typeof 过滤混过去。
    const hasNonString = leg.modes.some((m) => typeof m !== 'string')
    if (hasNonString) {
      findings.push({
        ...base,
        locator: leg.label,
        problem: `${leg.label} 的有效模式求值结果含非字符串（${leg.modes.join(' / ')}），无法核对「∈合法集（${LEGAL_MODES.join(' / ')}）」不变量`,
        fix: '给该腿显式写 validation_mode，或给表达式补上字符串兜底（如 || \'smoke\'）',
      })
      if (isAuditProducingCovered(plan, leg.index)) {
        findings.push({
          ...base,
          locator: leg.label,
          problem: `${leg.label} 被「${AUDIT_STEP_NAME}」（if: ${plan.auditIf}）覆盖，但其可能的有效模式（${leg.modes.join(' / ')}）含非字符串结果，无法证明恒产签名审计`,
          fix: '把该腿改成 signing（完整 Developer ID 审计）',
        })
      }
      continue
    }
    const illegal = leg.modes.filter((m): m is string => typeof m === 'string' && !isLegalMode(m))
    if (illegal.length > 0) {
      findings.push({
        ...base,
        locator: leg.label,
        problem: `${leg.label} 的有效模式 ${leg.modes.join(' / ')} 不在合法集（${LEGAL_MODES.join(' / ')}）`,
        fix: isAuditProducingCovered(plan, leg.index) ? '把该腿改成产审计模式（signing / full / bootstrap），例如 signing' : '把该腿改成合法模式（smoke / signing / full / bootstrap）',
      })
      continue
    }
    if (isAuditProducingCovered(plan, leg.index)) {
      const notAudit = leg.modes.filter((m): m is string => typeof m === 'string' && !isAuditProducingMode(m))
      if (notAudit.length > 0 || leg.modes.length === 0) {
        findings.push({
          ...base,
          locator: leg.label,
          problem: `${leg.label} 被「${AUDIT_STEP_NAME}」（if: ${plan.auditIf}）覆盖，但其可能的有效模式（${leg.modes.join(' / ')}）含有不产签名审计记录的模式`,
          fix: '把该腿改成 signing（完整 Developer ID 审计）',
        })
      }
    }
  }

  // audit-if evaluation failures that computeValidationModePlan could not attribute
  const include = ((doc as { jobs?: { build?: { strategy?: { matrix?: { include?: unknown[] } } } } }).jobs?.build?.strategy?.matrix?.include ?? []) as unknown[]
  const inputsRaw = (doc as { on?: { workflow_call?: { inputs?: Record<string, Record<string, unknown>> } } }).on?.workflow_call?.inputs
  const inputDecls: Record<string, WorkflowInputDecl> = {}
  if (inputsRaw && typeof inputsRaw === 'object') {
    for (const [name, decl] of Object.entries(inputsRaw)) {
      const type = typeof decl.type === 'string' ? decl.type : 'other'
      inputDecls[name] =
        type === 'boolean' ? { type: 'boolean' } : type === 'string' ? { type: 'string', default: typeof decl.default === 'string' ? decl.default : '' } : { type: 'other' }
    }
  }
  for (const leg of plan.legs) {
    if (leg.error !== null) continue
    const entry = include[leg.index]
    if (!entry || typeof entry !== 'object') continue
    try {
      evaluatePossible(plan.auditIf, { matrix: entry as Record<string, unknown>, inputDecls })
    } catch (err) {
      findings.push({
        ...base,
        locator: leg.label,
        problem: `审计步 if（${plan.auditIf}）对 ${leg.label} 不可判定：${err instanceof ExpressionUnsupportedError ? err.message : String(err)}`,
        fix: '把审计步 if 改回守卫支持的子集',
      })
    }
  }

  findings.sort((a, b) => (a.locator ?? '').localeCompare(b.locator ?? ''))
  return { findings, plan }
}

function isAuditProducingCovered(plan: ValidationModePlan, legIndex: number): boolean {
  return plan.auditCovered.includes(legIndex)
}

// ---------------------------------------------------------------------------
// Check 5: renderer real build (injectable run for tests)
// ---------------------------------------------------------------------------

export interface RendererBuildResult {
  finding?: GuardFinding
  notes: GuardNote[]
  logPath?: string
}

export function runRendererBuild(opts: { root: string; run?: RunFn; logDir?: string }): RendererBuildResult {
  const run = opts.run ?? defaultRun
  if (!existsSync(join(opts.root, 'node_modules'))) {
    return { notes: [{ check: 'renderer-build', message: '渲染层真实打包：未执行：无依赖目录（工作树根没有 node_modules）' }] }
  }
  const logDir = opts.logDir ?? tmpdir()
  const logPath = join(logDir, `release-content-guard-renderer-${timestampSlug()}.log`)
  const r = run(['bun', 'run', 'electron:build:renderer'], { cwd: opts.root, timeoutMs: RENDERER_BUILD_TIMEOUT_MS })
  const logBody = [
    `$ bun run electron:build:renderer (cwd=${opts.root})`,
    `exit=${r.status}${r.timedOut ? ' (timeout)' : ''}`,
    '--- stdout ---',
    r.stdout,
    '--- stderr ---',
    r.stderr,
  ].join('\n')
  try {
    writeFileSync(logPath, logBody)
  } catch {
    // log write failure must not mask the verdict
  }
  // 超时（或无法启动）＝该检查未执行，不红（建议11）：发号器不被卡死优先于拦截
  if (r.timedOut || r.status === null) {
    return {
      notes: [{ check: 'renderer-build', message: `渲染层真实打包：未执行（超时${RENDERER_BUILD_TIMEOUT_MS / 1000}秒或无法启动，exit=${r.status}）` }],
      logPath,
    }
  }
  if (r.status === 0) {
    return { notes: [{ check: 'renderer-build', message: `渲染层真实打包：通过（全量日志 ${logPath}）` }], logPath }
  }
  return {
    finding: {
      check: 'renderer-build',
      file: 'apps/electron',
      locator: logPath,
      problem: `渲染层真实打包失败（exit=${r.status}）`,
      fix: `本地跑 bun run electron:build:renderer，按日志修复（全量日志 ${logPath}）`,
    },
    notes: [],
    logPath,
  }
}

// ---------------------------------------------------------------------------
// Check 6: release-notes reconciliation (POO-593 U6: the pre-issuance CLI
// contract lives in the file-header note; mockable via opts.run)
// ---------------------------------------------------------------------------

export interface NotesReconResult {
  finding?: GuardFinding
  notes: GuardNote[]
  logPath?: string
}

function tryExtractJson(text: string): unknown | undefined {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return undefined
  try {
    return JSON.parse(text.slice(start, end + 1))
  } catch {
    return undefined
  }
}

function timestampSlug(): string {
  return new Date().toISOString().replace(/[:.]/g, '-')
}

/** 对账 --json 里的 reason 字段（有就摘一句进 note，方便不看日志定位）。 */
function notesReasonSuffix(parsed: unknown): string {
  const reason = (parsed as { reason?: unknown } | null)?.reason
  return typeof reason === 'string' && reason.trim() !== '' ? `：${reason.trim().slice(0, 160)}` : ''
}

export function runNotesReconciliation(opts: {
  root: string
  releaseBranch: string
  env: NodeJS.ProcessEnv
  run?: RunFn
  logDir?: string
  notesScriptPath?: string
}): NotesReconResult {
  const run = opts.run ?? defaultRun
  const notes: GuardNote[] = []
  const logLines: string[] = []
  const note = (message: string): void => {
    notes.push({ check: 'release-notes', message })
    logLines.push(`NOTE ${message}`)
  }
  const logDir = opts.logDir ?? tmpdir()
  const logPath = join(logDir, `release-content-guard-notes-${timestampSlug()}.log`)

  // 设计 Q4-4A：发版工具把说明文本经 RELEASE_NOTES 交给对账（只在合并后那
  // 一次直调周围导出）。缺它＝发版工具未升级——旧脚本会回退读 HEAD 提交
  // 信息（语义不对），所以不照跑，打「未执行」不拦（建议12）。
  if (opts.env.RELEASE_NOTES === undefined) {
    note('发布说明对账：未执行：发版工具未升级（缺 RELEASE_NOTES 输入，不照跑）')
    return { notes, logPath: writeLog(logPath, logLines) }
  }

  const version = extractTopLevelString(readFileSyncSafe(join(opts.root, 'package.json')) ?? '', 'version')
  if (!version) {
    note('发布说明对账：未执行：读不到根 package.json 的 version')
    return { notes, logPath: writeLog(logPath, logLines) }
  }

  // online previous tag: `.release-lane.json` `online_version` command array
  let laneOnline: string | null = null
  const laneRaw = readFileSyncSafe(join(opts.root, LANE_CONFIG_FILE))
  if (laneRaw === null) {
    note('发布说明对账：未执行：读不到 .release-lane.json')
  } else {
    try {
      const lane = JSON.parse(laneRaw) as { online_version?: unknown }
      const cmd = Array.isArray(lane.online_version) && lane.online_version.every((s) => typeof s === 'string') ? (lane.online_version as string[]) : null
      if (!cmd || cmd.length === 0) {
        note('发布说明对账：未执行：.release-lane.json 没有 online_version 命令')
      } else {
        // 30 秒上限（建议11）：走网络的查询，超时＝未执行不拦
        const r = run(cmd, { cwd: opts.root, timeoutMs: ONLINE_VERSION_TIMEOUT_MS })
        const out = r.stdout.trim()
        if (r.timedOut) {
          note(`发布说明对账：未执行：线上前序版本命令超时（${ONLINE_VERSION_TIMEOUT_MS / 1000} 秒，提示不拦）`)
        } else if (r.status !== 0 || out === '') {
          note(`发布说明对账：未执行：线上前序版本命令失败（exit=${r.status}，提示不拦）`)
        } else {
          laneOnline = out.startsWith('v') ? out : `v${out}`
        }
      }
    } catch (err) {
      note(`发布说明对账：未执行：.release-lane.json 读不出来（${String(err).slice(0, 80)}）`)
    }
  }
  if (laneOnline === null) {
    return { notes, logPath: writeLog(logPath, logLines) }
  }

  const tagVerify = run(['git', 'rev-parse', '--verify', '--quiet', `${laneOnline}^{commit}`], { cwd: opts.root })
  if (tagVerify.status !== 0) {
    note(`发布说明对账：未执行：线上前序 tag ${laneOnline} 在本地不存在（提示不拦）`)
    return { notes, logPath: writeLog(logPath, logLines) }
  }

  const branchSha = run(['git', 'rev-parse', '--verify', '--quiet', `refs/heads/${opts.releaseBranch}`], { cwd: opts.root })
  if (branchSha.status !== 0) {
    note(`发布说明对账：未执行：发布分支 ${opts.releaseBranch} 在本地不存在（提示不拦）`)
    return { notes, logPath: writeLog(logPath, logLines) }
  }

  const tree = run(['git', 'write-tree'], { cwd: opts.root })
  if (tree.status !== 0 || tree.stdout.trim() === '') {
    logLines.push(`git write-tree exit=${tree.status} stderr=${tree.stderr.trim().slice(0, 400)}`)
    return {
      finding: {
        check: 'release-notes',
        problem: 'git write-tree 失败：索引含未合并条目或仓库状态异常，无法对账',
        fix: '解决索引里的未合并路径（git status 看冲突），把合并做完再发',
      },
      notes,
      logPath: writeLog(logPath, logLines),
    }
  }

  // The subprocess must not depend on cwd: resolve the sibling script and the
  // lane config from the guard's own anchors, so the merged phase works the
  // same from any working directory (and in temp-repo integration tests).
  const scriptPath = opts.notesScriptPath ?? join(import.meta.dir, 'release-notes-check.ts')
  const cmd = [
    'bun',
    scriptPath,
    'check',
    '--tag',
    `v${version}`,
    '--release-branch',
    opts.releaseBranch,
    '--commit',
    branchSha.stdout.trim(),
    '--diff-tree',
    tree.stdout.trim(),
    '--base',
    laneOnline,
    '--config',
    join(opts.root, LANE_CONFIG_FILE),
    '--json',
  ]
  const envPatch: Record<string, string> = { RELEASE_NOTES: opts.env.RELEASE_NOTES }
  logLines.push(`$ ${cmd.join(' ')}`)
  // 60 秒上限（建议11）：对账是本地 git 差异计算，超时＝不可判，不拦
  const r = run(cmd, { cwd: opts.root, env: envPatch, timeoutMs: NOTES_RECON_TIMEOUT_MS })
  logLines.push(`exit=${r.status}`, '--- stdout ---', r.stdout, '--- stderr ---', r.stderr)
  if (r.timedOut) {
    note(`发布说明对账：未执行：对账脚本超时（${NOTES_RECON_TIMEOUT_MS / 1000} 秒，不拦）`)
    return { notes, logPath: writeLog(logPath, logLines) }
  }
  if (r.spawnError !== undefined) {
    note(`发布说明对账：未执行：无法启动对账脚本（${r.spawnError.slice(0, 80)}）`)
    return { notes, logPath: writeLog(logPath, logLines) }
  }
  const parsed = tryExtractJson(r.stdout)
  if (r.status === 0) {
    if (parsed === undefined || parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      note('发布说明对账：未执行：对账脚本退出 0 但输出解析不出 --json 对象（不拦）')
      return { notes, logPath: writeLog(logPath, logLines) }
    }
    // 三态分流（POO-593 U6 契约，与 release-notes-check.ts 的 --json 输出
    // 逐字对齐）：status ∈ pass|hint|skip 时退出 0，本处打绿/⚠ 提示≠通过/
    // ⚠ 不可判；fail 走退出 1（下方按「退出非 0 且输出可解析」判红）。
    const status = typeof (parsed as { status?: unknown }).status === 'string' ? (parsed as { status: string }).status : null
    if (status === 'pass') {
      notes.push({ check: 'release-notes', message: '发布说明对账：通过' })
    } else if (status === 'hint') {
      notes.push({ check: 'release-notes', message: `⚠ 发布说明对账：提示≠通过（status=hint${notesReasonSuffix(parsed)}）——不拦，但发布前最好补齐` })
    } else if (status === 'skip') {
      notes.push({ check: 'release-notes', message: `⚠ 发布说明对账：不可判（status=skip${notesReasonSuffix(parsed)}）——不拦` })
    } else {
      note('发布说明对账：未执行：对账输出不认识（status 不是 pass/hint/skip，不拦）')
    }
    return { notes, logPath: writeLog(logPath, logLines) }
  }
  if (parsed !== undefined) {
    // the upgraded script ran and refused: red with its verdict
    return {
      finding: {
        check: 'release-notes',
        file: scriptPath,
        locator: logPath,
        problem: `发布说明对账不通过：${r.stdout.trim().slice(0, 300)}`,
        fix: '按对账输出补齐发布说明或补上缺的卡对应改动',
      },
      notes,
      logPath: writeLog(logPath, logLines),
    }
  }
  note('发布说明对账：未执行：对账脚本未升级（不认识 POO-593 旗标，输出非 JSON，不拦；对账脚本缺失或异常退出）')
  return { notes, logPath: writeLog(logPath, logLines) }
}

function readFileSyncSafe(path: string): string | null {
  try {
    if (!existsSync(path)) return null
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

function writeLog(logPath: string, lines: string[]): string {
  try {
    writeFileSync(logPath, lines.join('\n') + '\n')
  } catch {
    // best effort
  }
  return logPath
}

// ---------------------------------------------------------------------------
// Tree sources
// ---------------------------------------------------------------------------

interface IndexEntry {
  path: string
  sha: string
  stage: string
}

function listIndexEntries(root: string, run: RunFn): IndexEntry[] {
  const r = run(['git', 'ls-files', '-s', '-z'], { cwd: root })
  if (r.status !== 0 || r.spawnError !== undefined) {
    throw new GuardGitError(`git ls-files -s 失败：exit=${r.status} ${r.stderr.trim().slice(0, 200)}`)
  }
  const out: IndexEntry[] = []
  for (const record of r.stdout.split('\0')) {
    if (record === '') continue
    const tab = record.indexOf('\t')
    if (tab < 0) continue
    const meta = record.slice(0, tab).split(' ')
    if (meta.length !== 3) continue
    out.push({ path: record.slice(tab + 1), sha: meta[1], stage: meta[2] })
  }
  return out
}

/** `git cat-file --batch` streaming over the wanted shas (index blobs only). */
async function readIndexBlobs(root: string, wanted: { path: string; sha: string }[]): Promise<{ contents: Map<string, string>; missingShas: string[] }> {
  const contents = new Map<string, string>()
  const missingShas: string[] = []
  if (wanted.length === 0) return { contents, missingShas }
  const proc = Bun.spawn(['git', 'cat-file', '--batch'], {
    cwd: root,
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const writeAll = (async () => {
    // Bun's stdin is a FileSink (not a web Writer)
    proc.stdin.write(wanted.map((w) => w.sha + '\n').join(''))
    await proc.stdin.end()
  })()
  // Collect the whole response first, then slice by exact byte offsets —
  // slicing a partially-received string would corrupt multi-byte UTF-8 at
  // chunk boundaries (and re-measuring the buffer per chunk is quadratic).
  const output = Buffer.from(await new Response(proc.stdout).arrayBuffer())
  await writeAll
  await proc.exited
  if (proc.exitCode !== 0) {
    throw new GuardGitError(`git cat-file --batch 失败：exit=${proc.exitCode}`)
  }
  let offset = 0
  while (offset < output.length) {
    const nl = output.indexOf(0x0a, offset)
    if (nl < 0) break
    const header = output.subarray(offset, nl).toString('utf8')
    offset = nl + 1
    const parts = header.split(' ')
    if (parts.length === 3 && parts[1] === 'blob') {
      const size = Number(parts[2])
      if (!Number.isFinite(size) || offset + size > output.length) {
        throw new GuardGitError(`git cat-file --batch 响应被截断（${header}）`)
      }
      contents.set(parts[0], output.subarray(offset, offset + size).toString('utf8'))
      offset += size + 1 // trailing \n after the body
    } else {
      // `missing`（或其它非 blob 应答）：记入缺失，调用方对账走红（建议16）
      missingShas.push(parts[0] ?? header)
    }
  }
  return { contents, missingShas }
}

function walkFiles(root: string, prefix = ''): { relative: string; absolute: string }[] {
  const out: { relative: string; absolute: string }[] = []
  const entries = readdirSync(join(root, prefix), { withFileTypes: true })
  for (const entry of entries) {
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    if (entry.isDirectory()) {
      if (entry.name === '.git') continue
      out.push(...walkFiles(root, rel))
      continue
    }
    if (entry.isFile()) {
      out.push({ relative: rel, absolute: join(root, rel) })
      continue
    }
    if (entry.isSymbolicLink()) {
      // follow file symlinks, skip symlinked dirs (cycle safety)
      const st = statSync(join(root, rel))
      if (st.isFile()) out.push({ relative: rel, absolute: join(root, rel) })
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// Orchestrators
// ---------------------------------------------------------------------------

const CONFLICT_GREP_PATTERNS = ['^(<<<<<<<|>>>>>>>) ']
// diff3 基线分隔与 ======= 同规则：只在成对语境（同文件有开头/结尾标记）计入
const PAIRED_GREP_PATTERNS = ['^\\|{7}', '^=======$']

function staticPhaseNote(mode: GuardReport['mode'], phase: 'static' | 'merged', releaseBranch?: string): GuardNote {
  return {
    check: 'phase',
    message:
      phase === 'merged'
        ? `阶段：合并后（GIT_FLOW_RELEASE_BRANCH=${releaseBranch ?? ''}）——做全部检查`
        : `阶段：静态（GIT_FLOW_RELEASE_BRANCH 未设置；${mode} 模式只做：冲突标记、JSON 重复键、验证档、出口表静态条）`,
  }
}

/**
 * Phase selection from GIT_FLOW_RELEASE_BRANCH only (建议10): the var PRESENT
 * (even as an empty string) = post-merge phase — the release tool exports it
 * only around the one post-merge direct call (设计「有＝合并后」). undefined =
 * static phase. An empty value selects the merged phase with no branch name;
 * the merge-time checks then fail closed on the missing branch (which the
 * design accepts: the variable existing at all means the release tool is on
 * the merged path). The current branch name is never read.
 */
export function phaseFromGitFlowEnv(value: string | undefined): { phase: 'static' | 'merged'; releaseBranch?: string } {
  if (value === undefined) return { phase: 'static' }
  return { phase: 'merged', releaseBranch: value === '' ? undefined : value }
}

export async function indexModeReport(root: string, opts: { phase: 'static' | 'merged'; releaseBranch?: string; run?: RunFn }): Promise<GuardReport> {
  const run = opts.run ?? defaultRun
  const findings: GuardFinding[] = []
  const notes: GuardNote[] = [staticPhaseNote('index', opts.phase, opts.releaseBranch)]
  const meta: GuardReport['meta'] = {}

  // fail-closed: repo must be readable
  const toplevel = run(['git', 'rev-parse', '--show-toplevel'], { cwd: root })
  if (toplevel.status !== 0 || toplevel.stdout.trim() === '') {
    findings.push({
      check: 'git',
      problem: `读不到 git 仓库（git rev-parse --show-toplevel 失败：${(toplevel.stderr || toplevel.stdout).trim().slice(0, 200)}）`,
      fix: '在 git 仓库里运行本守卫；仓库不可读时终检按红处理',
    })
    return { mode: 'index', phase: opts.phase, findings, notes, meta }
  }

  let entries: IndexEntry[]
  try {
    entries = listIndexEntries(root, run)
  } catch (err) {
    findings.push({ check: 'git', problem: String(err instanceof Error ? err.message : err), fix: '修复 git 仓库读取问题后重跑' })
    return { mode: 'index', phase: opts.phase, findings, notes, meta }
  }

  const stageZero = new Map<string, string>()
  for (const entry of entries) {
    if (entry.stage === '0') {
      stageZero.set(entry.path, entry.sha)
      continue
    }
    findings.push({
      check: 'git',
      file: entry.path,
      problem: `索引里存在未合并条目（stage=${entry.stage}）：合并还没做完`,
      fix: '解决冲突并重新 git add 后再发',
    })
  }

  // check 1: conflict markers via `git grep --cached`
  try {
    const blockHits = grepIndexMatches(root, CONFLICT_GREP_PATTERNS, run)
    // diff3 与 ======= 与文本扫描同规则（建议7）：同文件存在开头或结尾标记才计入
    const filesWithBlockMarker = new Set(blockHits.map((h) => h.file))
    const pairedHits = grepIndexMatches(root, PAIRED_GREP_PATTERNS, run).filter((h) => filesWithBlockMarker.has(h.file))
    for (const hit of blockHits) {
      findings.push(markerFinding(hit.file, { line: hit.line, kind: hit.text.startsWith('<<<<<<< ') ? 'start' : 'end' }))
    }
    for (const hit of pairedHits) {
      findings.push(markerFinding(hit.file, { line: hit.line, kind: hit.text.startsWith('======') ? 'separator-paired' : 'diff3' }))
    }
    meta.conflictFilesScanned = stageZero.size
  } catch (err) {
    findings.push({ check: 'git', problem: String(err instanceof Error ? err.message : err), fix: '修复 git grep 读取问题后重跑' })
  }

  // check 2: duplicate JSON keys over every staged .json (index blobs only)
  const jsonPaths = [...stageZero.keys()].filter((p) => p.endsWith('.json'))
  meta.jsonFilesScanned = jsonPaths.length
  let sharedPackageJson: string | null = null
  try {
    const { contents, missingShas } = await readIndexBlobs(
      root,
      jsonPaths.map((p) => ({ path: p, sha: stageZero.get(p)! })),
    )
    // 读文件对账（建议16，索引侧）：cat-file 拿不到的索引对象计数并走红——
    // ls 到的 .json 数必须与实际检查数一致（fail-closed）
    if (missingShas.length > 0) {
      const shaToPath = new Map(jsonPaths.map((p) => [stageZero.get(p)!, p] as const))
      const shown = missingShas.slice(0, 5).map((s) => shaToPath.get(s) ?? s).join('、')
      findings.push({
        check: 'file-read',
        problem: `索引对象读取缺失 ${missingShas.length} 个 .json（如 ${shown}）：cat-file 拿不到内容，重复键检查覆盖不完整`,
        fix: '修复 git 对象库（git fsck）后重跑（fail-closed）',
      })
    }
    const byPath = new Map<string, string>()
    for (const p of jsonPaths) {
      const content = contents.get(stageZero.get(p)!)
      if (content === undefined) continue
      byPath.set(p, content)
      findings.push(...findDuplicateJsonKeys(p, content))
    }
    sharedPackageJson = byPath.get('packages/shared/package.json') ?? null
  } catch (err) {
    findings.push({ check: 'git', problem: String(err instanceof Error ? err.message : err), fix: '修复 git cat-file 读取问题后重跑' })
  }

  // check 4 (static): exports table targets must exist in the index tree
  if (sharedPackageJson === null) {
    findings.push({
      check: 'exports-static',
      file: 'packages/shared/package.json',
      problem: '索引里读不到 packages/shared/package.json，出口表静态条无法核对',
      fix: '把 packages/shared/package.json 加进索引',
    })
  } else {
    const extracted = extractExportsEntries(sharedPackageJson)
    if (extracted.error !== null) {
      findings.push({
        check: 'exports-static',
        file: 'packages/shared/package.json',
        problem: `出口表解析失败：${extracted.error}`,
        fix: '修复 packages/shared/package.json 的 JSON 结构',
      })
    } else {
      const res = checkExportsStatic(extracted.entries, (treePath) => stageZero.has(treePath))
      findings.push(...res.findings)
      meta.exportsStaticChecked = res.checked
    }
  }

  // check 3: validation-mode capability table over the workflow blob
  const workflowRaw = run(['git', 'show', `:${WORKFLOW_REL_PATH}`], { cwd: root })
  if (workflowRaw.status !== 0) {
    findings.push({
      check: 'validation-modes',
      file: WORKFLOW_REL_PATH,
      problem: `索引里读不到 ${WORKFLOW_REL_PATH}，验证档无法核对`,
      fix: '把发布工作流加回索引（终检 fail-closed）',
    })
  } else {
    try {
      const doc = load(workflowRaw.stdout)
      const res = analyzeValidationModes(doc, WORKFLOW_REL_PATH)
      findings.push(...res.findings)
      meta.matrixLegs = res.plan?.legs.length
      meta.auditCoveredLegs = res.plan?.auditCovered.length
    } catch (err) {
      findings.push({
        check: 'validation-modes',
        file: WORKFLOW_REL_PATH,
        problem: `工作流 YAML 解析失败：${String(err instanceof Error ? err.message : err).slice(0, 200)}`,
        fix: '修成可解析的 YAML',
      })
    }
  }

  if (opts.phase !== 'merged') {
    return { mode: 'index', phase: opts.phase, findings, notes, meta }
  }

  // ---- post-merge phase ----

  // check 4 (merge-time): exports keys must survive from HEAD and the release branch
  if (opts.releaseBranch === undefined) {
    findings.push({ check: 'exports-merge', problem: '合并后阶段但没有 GIT_FLOW_RELEASE_BRANCH，出口表合并比对无法进行', fix: '设置 GIT_FLOW_RELEASE_BRANCH 后重跑' })
  } else {
    try {
      const headPkg = run(['git', 'show', 'HEAD:packages/shared/package.json'], { cwd: root })
      const branchPkg = run(['git', 'show', `${opts.releaseBranch}:packages/shared/package.json`], { cwd: root })
      const resultPkg = sharedPackageJson
      if (headPkg.status !== 0) throw new GuardGitError(`读 HEAD:packages/shared/package.json 失败：${headPkg.stderr.trim().slice(0, 120)}`)
      if (branchPkg.status !== 0) throw new GuardGitError(`读 ${opts.releaseBranch}:packages/shared/package.json 失败：${branchPkg.stderr.trim().slice(0, 120)}`)
      if (resultPkg === null) throw new GuardGitError('索引里没有 packages/shared/package.json（结果树一侧）')
      const searchReferences = batchedReferenceSearch(root, { cached: true }, run)
      const merge = checkExportsMerge({
        sources: [
          { label: 'HEAD', keys: exportKeysOrThrow(headPkg.stdout, 'HEAD') },
          { label: opts.releaseBranch, keys: exportKeysOrThrow(branchPkg.stdout, opts.releaseBranch) },
        ],
        resultEntries: extractExportsEntries(resultPkg).entries,
        searchReferences,
      })
      findings.push(...merge.findings)
      for (const l of merge.lost.filter((x) => !x.referencedInResult)) {
        notes.push({
          check: 'exports-merge',
          message: `出口表合并：键 ${l.key} 从 ${l.sourceLabels.join('、')} 丢失，但结果树已无引用（豁免）`,
        })
      }
    } catch (err) {
      findings.push({
        check: 'exports-merge',
        problem: `出口表合并比对无法进行：${String(err instanceof Error ? err.message : err).slice(0, 200)}`,
        fix: '确认 HEAD 与发布分支都可读后重跑（读不到按红处理）',
      })
    }
  }

  // check 5: renderer real build
  const renderer = runRendererBuild({ root, run })
  if (renderer.finding) findings.push(renderer.finding)
  notes.push(...renderer.notes)
  meta.rendererLogPath = renderer.logPath

  // check 6: release-notes reconciliation
  if (opts.releaseBranch === undefined) {
    notes.push({ check: 'release-notes', message: '发布说明对账：未执行：没有 GIT_FLOW_RELEASE_BRANCH' })
  } else {
    const recon = runNotesReconciliation({ root, releaseBranch: opts.releaseBranch, env: process.env, run })
    if (recon.finding) findings.push(recon.finding)
    notes.push(...recon.notes)
    meta.notesLogPath = recon.logPath
  }

  return { mode: 'index', phase: opts.phase, findings, notes, meta }
}

export function dirModeReport(root: string): GuardReport {
  // Static checks only, over a directory tree (replay / archive-unpack mode).
  const findings: GuardFinding[] = []
  const notes: GuardNote[] = [staticPhaseNote('dir', 'static')]
  const meta: GuardReport['meta'] = {}

  const files = walkFiles(root)
  meta.conflictFilesScanned = files.length
  const jsonFiles: { relative: string; content: string }[] = []
  const binaryJson: string[] = []
  const unreadable: string[] = []
  let textFilesChecked = 0
  let binaryCount = 0
  for (const file of files) {
    let buf: Buffer
    try {
      buf = readFileSync(file.absolute)
    } catch {
      unreadable.push(file.relative)
      continue
    }
    if (buf.includes(0)) {
      // 二进制：冲突扫描按设计跳过；但二进制 `.json` 连重复键检查都做不了，
      // 计数并对账走红（建议16，fail-closed）
      binaryCount++
      if (file.relative.endsWith('.json')) binaryJson.push(file.relative)
      continue
    }
    textFilesChecked++
    const content = buf.toString('utf8')
    for (const hit of scanConflictMarkersInText(content)) findings.push(markerFinding(file.relative, hit))
    if (file.relative.endsWith('.json')) jsonFiles.push({ relative: file.relative, content })
  }
  // 读文件对账（建议16）：walkFiles 列到的每个文件都必须落到「已检查／二进
  // 制／读失败」三桶之一且加总相等；对不上＝记账有洞，红（fail-closed）。
  // 普通二进制文件不红（回放树里有图标等资产是常态），二进制 .json 与读失
  // 败才红。
  if (textFilesChecked + binaryCount + unreadable.length !== files.length) {
    findings.push({
      check: 'file-read',
      problem: `文件读取对账不一致：列到 ${files.length} 个文件，只核对 ${textFilesChecked} 个文本、${binaryCount} 个二进制、${unreadable.length} 个读取失败`,
      fix: '排查文件系统读取问题后重跑（fail-closed）',
    })
  }
  if (binaryJson.length > 0 || unreadable.length > 0) {
    const shown = [...binaryJson, ...unreadable].slice(0, 5).join('、')
    findings.push({
      check: 'file-read',
      problem: `${binaryJson.length} 个二进制 .json 与 ${unreadable.length} 个读失败文件无法检查（${shown}）：内容未核对`,
      fix: '二进制内容请改后缀别叫 .json；读失败排查权限后重跑（fail-closed）',
    })
  }
  meta.jsonFilesScanned = jsonFiles.length
  for (const f of jsonFiles) findings.push(...findDuplicateJsonKeys(f.relative, f.content))

  const sharedRaw = readFileSyncSafe(join(root, 'packages/shared/package.json'))
  if (sharedRaw === null) {
    findings.push({
      check: 'exports-static',
      file: 'packages/shared/package.json',
      problem: '树里读不到 packages/shared/package.json，出口表静态条无法核对',
      fix: '确认解包树完整（终检 fail-closed）',
    })
  } else {
    const extracted = extractExportsEntries(sharedRaw)
    if (extracted.error !== null) {
      findings.push({
        check: 'exports-static',
        file: 'packages/shared/package.json',
        problem: `出口表解析失败：${extracted.error}`,
        fix: '修复 packages/shared/package.json 的 JSON 结构',
      })
    } else {
      const res = checkExportsStatic(extracted.entries, (treePath) => existsSync(join(root, treePath)))
      findings.push(...res.findings)
      meta.exportsStaticChecked = res.checked
    }
  }

  const workflowRaw = readFileSyncSafe(join(root, WORKFLOW_REL_PATH))
  if (workflowRaw === null) {
    findings.push({
      check: 'validation-modes',
      file: WORKFLOW_REL_PATH,
      problem: `树里读不到 ${WORKFLOW_REL_PATH}，验证档无法核对`,
      fix: '确认解包树完整（终检 fail-closed）',
    })
  } else {
    try {
      const doc = load(workflowRaw)
      const res = analyzeValidationModes(doc, WORKFLOW_REL_PATH)
      findings.push(...res.findings)
      meta.matrixLegs = res.plan?.legs.length
      meta.auditCoveredLegs = res.plan?.auditCovered.length
    } catch (err) {
      findings.push({
        check: 'validation-modes',
        file: WORKFLOW_REL_PATH,
        problem: `工作流 YAML 解析失败：${String(err instanceof Error ? err.message : err).slice(0, 200)}`,
        fix: '修成可解析的 YAML',
      })
    }
  }

  return { mode: 'dir', phase: 'static', findings, notes, meta }
}

function replayReport(tag: string, parent: string | undefined, run: RunFn): GuardReport {
  const findings: GuardFinding[] = []
  const notes: GuardNote[] = []
  const meta: GuardReport['meta'] = {}
  const repoRoot = run(['git', 'rev-parse', '--show-toplevel'], { cwd: process.cwd() })
  if (repoRoot.status !== 0 || repoRoot.stdout.trim() === '') {
    findings.push({ check: 'git', problem: '读不到 git 仓库，无法回放（fail-closed）', fix: '在 git 仓库里运行 replay' })
    return { mode: 'replay', phase: 'static', findings, notes, meta }
  }
  const root = repoRoot.stdout.trim()
  const tagVerify = run(['git', 'rev-parse', '--verify', '--quiet', `${tag}^{commit}`], { cwd: root })
  if (tagVerify.status !== 0) {
    findings.push({ check: 'git', problem: `tag ${tag} 在本地不可解析，无法回放（fail-closed）`, fix: '确认 tag 存在后重跑' })
    return { mode: 'replay', phase: 'static', findings, notes, meta }
  }

  const tmpBase = mkdtempSync(join(tmpdir(), 'release-content-guard-replay-'))
  try {
    const archivePath = join(tmpBase, 'archive.tar')
    const archive = run(['git', 'archive', '--format=tar', '--output', archivePath, tag], { cwd: root })
    if (archive.status !== 0) {
      findings.push({ check: 'git', problem: `git archive ${tag} 失败：${archive.stderr.trim().slice(0, 200)}`, fix: '确认 tag 树可归档后重跑' })
      return { mode: 'replay', phase: 'static', findings, notes, meta }
    }
    const extractDir = join(tmpBase, 'tree')
    mkdirSync(extractDir, { recursive: true })
    const untar = run(['tar', '-xf', archivePath, '-C', extractDir], { cwd: root })
    if (untar.status !== 0) {
      findings.push({ check: 'git', problem: `解包 git archive 失败：${untar.stderr.trim().slice(0, 200)}`, fix: '检查 tar 可用性后重跑' })
      return { mode: 'replay', phase: 'static', findings, notes, meta }
    }
    const inner = dirModeReport(extractDir)
    findings.push(...inner.findings)
    notes.push(...inner.notes)
    notes[0] = { check: 'phase', message: `阶段：回放 replay --tag ${tag}${parent ? ` --parent ${parent}` : ''}（解包树只做静态四查）` }
    Object.assign(meta, inner.meta)

    if (parent !== undefined) {
      const parentVerify = run(['git', 'rev-parse', '--verify', '--quiet', `${parent}^{commit}`], { cwd: root })
      if (parentVerify.status !== 0) {
        findings.push({ check: 'exports-merge', problem: `--parent ${parent} 在本地不可解析，出口表合并比对无法进行（fail-closed）`, fix: '确认来处 rev 存在后重跑' })
        return { mode: 'replay', phase: 'static', findings, notes, meta }
      }
      const parentPkg = run(['git', 'show', `${parent}:packages/shared/package.json`], { cwd: root })
      const tagPkg = readFileSyncSafe(join(extractDir, 'packages/shared/package.json'))
      if (parentPkg.status !== 0 || tagPkg === null) {
        findings.push({
          check: 'exports-merge',
          problem: `出口表合并比对读不到两侧文件（parent=${parentPkg.status === 0 ? 'ok' : 'fail'}，tag=${tagPkg === null ? 'missing' : 'ok'}）`,
          fix: '确认两侧都有 packages/shared/package.json 后重跑',
        })
        return { mode: 'replay', phase: 'static', findings, notes, meta }
      }
      const searchReferences = batchedReferenceSearch(root, { rev: tag }, run)
      const merge = checkExportsMerge({
        sources: [{ label: `parent ${parent}`, keys: exportKeysOrThrow(parentPkg.stdout, `parent ${parent}`) }],
        resultEntries: extractExportsEntries(tagPkg).entries,
        searchReferences,
      })
      findings.push(...merge.findings)
      for (const l of merge.lost.filter((x) => !x.referencedInResult)) {
        notes.push({
          check: 'exports-merge',
          message: `出口表合并（回放）：键 ${l.key} 从 ${l.sourceLabels.join('、')} 丢失，但 ${tag} 树已无引用（豁免）`,
        })
      }
    }
    return { mode: 'replay', phase: 'static', findings, notes, meta }
  } finally {
    rmSync(tmpBase, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// Rendering + CLI
// ---------------------------------------------------------------------------

const CHECK_TITLES: Record<CheckName, string> = {
  git: 'git 可用性／索引',
  'file-read': '文件读取对账',
  'conflict-markers': '检查一 冲突标记',
  'json-duplicate-keys': '检查二 JSON 重复键',
  'validation-modes': '检查三 验证档（能力表）',
  'exports-static': '检查四 出口表（静态条）',
  'exports-merge': '检查四 出口表（合并时）',
  'renderer-build': '检查五 渲染层真实打包',
  'release-notes': '检查六 发布说明对账',
}

const RENDER_LIMIT = 20

function findingLine(f: GuardFinding): string {
  const where = f.file ? `${f.file}:${f.line ?? f.locator ?? '?'}` : (f.locator ?? '-')
  return `${CHECK_TITLES[f.check]}｜${where}｜${f.problem}｜${f.fix}`
}

export function renderHuman(report: GuardReport): string {
  const lines: string[] = []
  lines.push(`发布终检（POO-593）｜模式：${report.mode}｜树：${report.mode === 'index' ? '索引（git ls-files + cat-file / git grep --cached）' : report.mode === 'dir' ? '目录树' : 'git archive 解包'}`)
  for (const note of report.notes) {
    if (note.check === 'phase') lines.push(note.message)
  }
  const order: CheckName[] = ['git', 'file-read', 'conflict-markers', 'json-duplicate-keys', 'validation-modes', 'exports-static', 'exports-merge', 'renderer-build', 'release-notes']
  for (const check of order) {
    const all = report.findings.filter((f) => f.check === check)
    if (all.length === 0) continue
    lines.push(`${CHECK_TITLES[check]}：${all.length} 处`)
    for (const f of all.slice(0, RENDER_LIMIT)) lines.push(`  ${findingLine(f)}`)
    if (all.length > RENDER_LIMIT) lines.push(`  （仅列前 ${RENDER_LIMIT} 条／共 ${all.length} 处）`)
  }
  for (const note of report.notes) {
    if (note.check !== 'phase') lines.push(note.message)
  }
  const extra: string[] = []
  if (report.meta.exportsStaticChecked !== undefined) extra.push(`出口表静态条核对 ${report.meta.exportsStaticChecked} 条字面量目标`)
  if (report.meta.matrixLegs !== undefined) extra.push(`matrix 腿 ${report.meta.matrixLegs} 条、审计步覆盖 ${report.meta.auditCoveredLegs ?? 0} 条`)
  if (report.meta.jsonFilesScanned !== undefined) extra.push(`扫了 ${report.meta.jsonFilesScanned} 个 .json`)
  if (extra.length > 0) lines.push(`统计：${extra.join('；')}`)
  if (report.findings.length === 0) {
    lines.push('结果：全绿 → 通过（exit 0）')
  } else {
    lines.push(`结果：${report.findings.length} 处命中 → 红灯（exit 1）`)
  }
  return lines.join('\n')
}

export function renderJson(report: GuardReport): string {
  return JSON.stringify(
    {
      mode: report.mode,
      phase: report.phase,
      red: report.findings.length > 0,
      totalFindings: report.findings.length,
      findings: report.findings,
      notes: report.notes,
      meta: report.meta,
    },
    null,
    2,
  ) + '\n'
}

const USAGE = `用法：
  bun scripts/release-content-guard.ts check [--json]
      在当前 git 仓库读索引树（只看已暂存内容）。GIT_FLOW_RELEASE_BRANCH 存在＝合并后阶段（全量检查）。
  bun scripts/release-content-guard.ts check --dir <目录> [--json]
      扫一个目录树（回放模式；只做静态四查）。
  bun scripts/release-content-guard.ts replay --tag <tag> [--parent <rev>] [--json]
      git archive <tag> 解到临时目录跑静态四查；--parent 另做出口表合并比对。
退出码：任一命中＝1；全绿＝0；git 不可用／读不到仓库＝1（fail-closed）。`

async function main(argv: string[]): Promise<number> {
  let parsed
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        dir: { type: 'string' },
        tag: { type: 'string' },
        parent: { type: 'string' },
        json: { type: 'boolean', default: false },
      },
    })
  } catch (err) {
    process.stderr.write(`${String(err instanceof Error ? err.message : err)}\n\n${USAGE}\n`)
    return 1
  }
  const { positionals, values } = parsed
  const sub = positionals[0]
  // process.stdout.write returns boolean — the annotation must say so (建议14)
  const out = (text: string): boolean => process.stdout.write(text)

  try {
    if (sub === 'check' && values.dir) {
      const dir = resolve(values.dir)
      if (!existsSync(dir)) {
        process.stderr.write(`目录不存在：${dir}\n`)
        return 1
      }
      const report = dirModeReport(dir)
      out(values.json ? renderJson(report) : renderHuman(report) + '\n')
      return report.findings.length > 0 ? 1 : 0
    }
    if (sub === 'check') {
      const cwd = process.cwd()
      const root = defaultRun(['git', 'rev-parse', '--show-toplevel'], { cwd })
      if (root.status !== 0) {
        process.stderr.write(`读不到 git 仓库（fail-closed）：${root.stderr.trim()}\n`)
        return 1
      }
      const { phase, releaseBranch } = phaseFromGitFlowEnv(process.env.GIT_FLOW_RELEASE_BRANCH)
      const report = await indexModeReport(root.stdout.trim(), { phase, releaseBranch })
      out(values.json ? renderJson(report) : renderHuman(report) + '\n')
      return report.findings.length > 0 ? 1 : 0
    }
    if (sub === 'replay') {
      if (!values.tag) {
        process.stderr.write(`replay 需要 --tag <tag>\n\n${USAGE}\n`)
        return 1
      }
      const report = replayReport(values.tag, values.parent, defaultRun)
      out(values.json ? renderJson(report) : renderHuman(report) + '\n')
      return report.findings.length > 0 ? 1 : 0
    }
    process.stderr.write(`未知子命令「${sub ?? ''}」\n\n${USAGE}\n`)
    return 1
  } catch (err) {
    // fail-closed: an unexpected crash of the guard itself must not read as green
    process.stderr.write(`守卫内部错误（fail-closed，按红处理）：${String(err instanceof Error ? err.stack ?? err.message : err)}\n`)
    return 1
  }
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2))
}
