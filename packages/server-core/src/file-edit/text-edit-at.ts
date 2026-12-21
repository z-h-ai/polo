/**
 * POO-450 (U4): text engine for `file:edit applyEdits` — markdown, json,
 * code, any UTF-8 file. Operates on the LF-normalized content the write
 * pipeline handed over and returns the edited content; the CALLER writes it
 * back through `writeTextFile`, so EOL/BOM restoration, the per-file lock,
 * the rev check, history and the structured refusals all stay in ONE place
 * (same normalize semantics as U2's pipeline — readTextFile/writeTextFile).
 *
 * Rules (plan mechanism 2 + interface A):
 * - `text` anchor: validate the selection's find text at (line, col),
 *   tolerating a ±5 line drift; the record anchors the position actually
 *   edited (1-based). A find that spans lines is located on the JOINED
 *   current text (review P1-3 — the old line-by-line matcher answered
 *   `anchor_not_found` for every cross-line selection).
 * - `whole-file`: replace every occurrence of `find`, at most `max`
 *   (default 200, schema caps at 200); beyond that the op is refused with
 *   `too_many_matches` and NOTHING changes. Ops COMPOSE: whole-file sees
 *   the text shaped by the previous ops of the same batch (review P1-3 —
 *   it used to search the original content and silently drop them).
 * - Style/value sets have no representation in plain text → `unsupported`.
 * - An op that fails validation never touches the file — only applied ops
 *   shape the output.
 */

import type { FileEditChangeRecord, FileEditNotDone, FileEditOp } from '@polo-ai/shared/protocol'

export const TEXT_EDIT_LIMITS = {
  /** Anchor drift tolerance in lines (plan mechanism 2). */
  driftLines: 5,
  /** Default whole-file cap when the op omits `max`. */
  wholeFileDefaultMax: 200,
  /** Change-record before/after cap (plan mechanism 3; schema max 500). */
  recordCap: 500,
} as const

export interface TextEditOutcome {
  /** Edited content (LF-normalized) — empty edits yield `input` unchanged. */
  output: string
  changes: FileEditChangeRecord[]
  notDone: FileEditNotDone[]
}

export interface ApplyTextEditsOptions {
  /** `${toolUseId ?? reason}` — the change-record id prefix (plan: id = `${originKey}:${序号}`). */
  originKey: string
}

interface RawRecord {
  anchor: FileEditChangeRecord['anchor']
  before: string
  after: string
  op: FileEditChangeRecord['op']
  locate: FileEditChangeRecord['locate']
  truncated?: boolean
}

/** Both-ends truncation keeps the head and tail of a long span visible. */
function capText(text: string): { text: string; truncated: boolean } {
  if (text.length <= TEXT_EDIT_LIMITS.recordCap) return { text, truncated: false }
  const head = TEXT_EDIT_LIMITS.recordCap - 260 // head + '…' + tail ≤ 500
  return { text: `${text.slice(0, head)}…${text.slice(-(TEXT_EDIT_LIMITS.recordCap - head - 1))}`, truncated: true }
}

function notDoneEntry(op: FileEditOp, reason: FileEditNotDone['reason'], detail?: string): FileEditNotDone {
  const entry: FileEditNotDone = { reason }
  if (op.point !== undefined) entry.point = op.point
  if (detail) entry.detail = detail.slice(0, 500)
  return entry
}

/** Style/value keys a plain-text op cannot represent. */
function unsupportedSetKeys(op: FileEditOp): string[] {
  return Object.keys(op.set).filter((k) => k !== 'text')
}

function lineColOf(text: string, offset: number): { line: number; col: number } {
  let line = 1
  let lastNewline = -1
  for (let i = 0; i < offset; i++) {
    if (text.charCodeAt(i) === 10) {
      line++
      lastNewline = i
    }
  }
  return { line, col: offset - lastNewline }
}

export function applyTextEdits(content: string, edits: FileEditOp[], options: ApplyTextEditsOptions): TextEditOutcome {
  const changes: FileEditChangeRecord[] = []
  const notDone: FileEditNotDone[] = []
  let seq = 0
  const id = (): string => `${options.originKey}:${++seq}`

  let lines = content.split('\n')
  let mutated = false
  // Review P1-3: ops compose — every op (anchored AND whole-file) reads the
  // text AS SHAPED BY THE PREVIOUS OPS, never the original input.
  const currentText = (): string => lines.join('\n')

  for (const op of edits) {
    const styleKeys = unsupportedSetKeys(op)
    if (styleKeys.length > 0) {
      notDone.push(notDoneEntry(op, 'unsupported', `plain text has no ${styleKeys.join('/')} representation`))
      continue
    }
    const replacement = op.set.text
    if (replacement === undefined) {
      notDone.push(notDoneEntry(op, 'unsupported', 'text ops need set.text'))
      continue
    }

    if (op.anchor.kind === 'whole-file') {
      if (!op.find) {
        notDone.push(notDoneEntry(op, 'anchor_not_found', 'whole-file ops need find'))
        continue
      }
      applyWholeFile(op, replacement)
      continue
    }

    if (op.anchor.kind === 'text') {
      if (!op.find) {
        notDone.push(notDoneEntry(op, 'anchor_not_found', 'text anchor ops need find'))
        continue
      }
      applyAnchored(op, replacement)
      continue
    }

    notDone.push(notDoneEntry(op, 'unsupported', `anchor ${op.anchor.kind} belongs to the Office engine`))
  }

  return { output: mutated ? lines.join('\n') : content, changes, notDone }

  /* ---------------- whole-file ---------------- */

  function applyWholeFile(op: FileEditOp, replacement: string): void {
    const max = op.max ?? TEXT_EDIT_LIMITS.wholeFileDefaultMax
    const find = op.find!
    const text = currentText()
    const first = text.indexOf(find)
    if (first < 0) {
      notDone.push(notDoneEntry(op, 'anchor_not_found', 'find does not occur in the file'))
      return
    }
    // Count non-overlapping occurrences on the CURRENT text.
    let count = 0
    for (let at = first; at >= 0; count++) {
      at = text.indexOf(find, at + find.length)
    }
    if (count > max) {
      notDone.push(notDoneEntry(op, 'too_many_matches', `${count} occurrences exceed the cap of ${max}`))
      return
    }
    let out = ''
    let read = 0
    for (let at = first; at >= 0; at = text.indexOf(find, at + find.length)) {
      out += text.slice(read, at) + replacement
      read = at + find.length
      const matchStart = out.length - replacement.length
      const { line, col } = lineColOf(out, matchStart)
      changes.push(finalize(op, { kind: 'text', line, col }, find, replacement, { line }))
    }
    out += text.slice(read)
    lines = out.split('\n')
    mutated = true
  }

  /* ---------------- anchored ---------------- */

  function applyAnchored(op: FileEditOp, replacement: string): void {
    const { line: hintLine, col } = op.anchor.kind === 'text' ? op.anchor : { line: 1, col: 1 }
    const find = op.find!
    // Review P1-3: a find that spans lines (or a replacement that does) can
    // never match inside one line — locate it on the JOINED current text
    // instead (the line anchor stays an approximation, drift window kept).
    if (find.includes('\n') || replacement.includes('\n')) {
      applySpanned(op, hintLine, col, find, replacement)
      return
    }
    const lineAt = (n: number): string | null => (n >= 1 && n <= lines.length ? lines[n - 1] : null)

    // 1. exact position (the selection's own line/col)
    const exact = lineAt(hintLine)
    if (exact !== null && exact.slice(col - 1).startsWith(find)) {
      applyAt(op, hintLine, col, replacement)
      return
    }
    // 2. ±5 line drift — nearest line wins, ties go to the leftmost match
    const from = Math.max(1, hintLine - TEXT_EDIT_LIMITS.driftLines)
    const to = Math.min(lines.length, hintLine + TEXT_EDIT_LIMITS.driftLines)
    let best: { line: number; col: number } | null = null
    for (let n = from; n <= to; n++) {
      const at = lineAt(n)!.indexOf(find)
      if (at < 0) continue
      const distance = Math.abs(n - hintLine)
      if (!best || distance < Math.abs(best.line - hintLine)) best = { line: n, col: at + 1 }
    }
    if (best) {
      applyAt(op, best.line, best.col, replacement)
      return
    }
    notDone.push(notDoneEntry(op, 'anchor_not_found', `find not present within ±${TEXT_EDIT_LIMITS.driftLines} lines of ${hintLine}:${col}`))
  }

  /** Multi-line find/replacement, located on the joined current text within
   * the same ±drift window. The record anchors the match's START in the
   * EDITED text (same convention as single-line ops). */
  function applySpanned(op: FileEditOp, hintLine: number, col: number, find: string, replacement: string): void {
    const text = currentText()
    const offsetOfLine = (line: number): number => {
      let offset = 0
      for (let n = 1; n < line; n++) {
        const at = text.indexOf('\n', offset)
        if (at < 0) return text.length
        offset = at + 1
      }
      return offset
    }
    const lineOfOffset = (offset: number): number => {
      let line = 1
      for (let i = 0; i < offset; i++) {
        if (text.charCodeAt(i) === 10) line++
      }
      return line
    }
    // 1. exact hint position.
    const hintOffset = offsetOfLine(hintLine) + (col - 1)
    if (text.slice(hintOffset).startsWith(find)) {
      applySpannedAt(op, text, hintOffset, find, replacement)
      return
    }
    // 2. nearest match within the ±drift window (ties → leftmost).
    const winStart = offsetOfLine(Math.max(1, hintLine - TEXT_EDIT_LIMITS.driftLines))
    const winEnd = offsetOfLine(Math.min(lines.length + 1, hintLine + TEXT_EDIT_LIMITS.driftLines + 1))
    let best: { at: number; distance: number } | null = null
    for (let at = text.indexOf(find, winStart); at >= 0 && at < winEnd; at = text.indexOf(find, at + 1)) {
      const distance = Math.abs(lineOfOffset(at) - hintLine)
      if (!best || distance < best.distance) best = { at, distance }
    }
    if (best) {
      applySpannedAt(op, text, best.at, find, replacement)
      return
    }
    notDone.push(notDoneEntry(op, 'anchor_not_found', `multi-line find not present within ±${TEXT_EDIT_LIMITS.driftLines} lines of ${hintLine}:${col}`))
  }

  function applySpannedAt(op: FileEditOp, text: string, at: number, find: string, replacement: string): void {
    const out = text.slice(0, at) + replacement + text.slice(at + find.length)
    lines = out.split('\n')
    mutated = true
    const { line, col } = lineColOf(out, at)
    changes.push(finalize(op, { kind: 'text', line, col }, find, replacement, { line }))
  }

  function applyAt(op: FileEditOp, line: number, col: number, replacement: string): void {
    const original = lines[line - 1]
    const start = col - 1
    lines[line - 1] = original.slice(0, start) + replacement + original.slice(start + op.find!.length)
    mutated = true
    changes.push(finalize(op, { kind: 'text', line, col }, op.find!, replacement, { line }))
  }

  /* ---------------- record shaping ---------------- */

  function finalize(op: FileEditOp, anchor: RawRecord['anchor'], before: string, after: string, locate: RawRecord['locate']): FileEditChangeRecord {
    const cappedBefore = capText(before)
    const cappedAfter = capText(after)
    const record: FileEditChangeRecord = {
      id: id(),
      anchor,
      before: cappedBefore.text,
      after: cappedAfter.text,
      op: 'replace-text',
      locate,
    }
    if (cappedBefore.truncated || cappedAfter.truncated) record.truncated = true
    return record
  }
}
