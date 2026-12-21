/**
 * POO-450 (U9, mechanism 3): the pure model behind the result card, the
 * compare panel, the review checklist and the undo — everything derives from
 * the `FileEditChangeRecord`s the assistant's `edit_file_at` turn produced.
 *
 * - `inverseOf` builds the reverse op the U4 engine applies for an undo
 *   (replace-text 反向、set-style 用 styleBefore、set-value 用 before);
 *   `truncated` records cannot be inverted (the checklist row disables its
 *   restore and explains why — plan 机制 3).
 * - `splitDiffParts` finds the changed middle of an after-string so the
 *   compare surfaces color ONLY the words that changed (plan 机制 3).
 * - `buildUndoOps` assembles one `applyEdits` batch (reason 'undo') in
 *   REVERSE application order, tagging each op with its record id via
 *   `point` so the engine's notDone entries map back to the rows.
 * - `formatChangeLocate` renders the localized position label (PPT 第 N 页 ·
 *   形状名 / Word 第 N 段 · 段落前缀 / Excel 工作表 · 单元格 / 文本 第 N 行).
 *
 * No React, no clock, no bridge — unit-testable in isolation.
 */

import type { FileEditChangeRecord, FileEditChangeSet, FileEditOp } from '@polo-ai/shared/protocol'

/* ------------------------------------------------------------------ */
/* Inverse ops (mechanism 5: 撤销 = 用同一引擎做逆操作，不回退版本)        */
/* ------------------------------------------------------------------ */

/**
 * Whether the record can be inverted at all. `truncated` records lost part of
 * the before/after text (≤500 chars) — the inverse would write a PARTIAL
 * string back, so they are refused (the UI disables the row). A set-style
 * record without any styleBefore field has nothing to restore to. A PURE
 * deletion (empty after) has no find text for its inverse — the engine would
 * answer `unsupported`, so the row is refused up front (P2 review).
 */
export function canInvertChangeRecord(record: FileEditChangeRecord): boolean {
  if (record.truncated) return false
  if (record.op === 'replace-text') return record.after.length > 0
  if (record.op === 'set-value') return true
  // set-style: restore needs at least one captured prior style field.
  return !!record.styleBefore && Object.keys(record.styleBefore).length > 0
}

/**
 * The inverse op for one record (mechanism 3), or null when the record is
 * not invertible (`canInvertChangeRecord`). Pure.
 */
export function inverseOf(record: FileEditChangeRecord): FileEditOp | null {
  if (!canInvertChangeRecord(record)) return null
  switch (record.op) {
    case 'replace-text': {
      // The forward op replaced `before` with `after`; the inverse finds the
      // after text (when there is one — a pure deletion has none) and writes
      // the original text back. set.text may be '' (undoing an insertion).
      return {
        anchor: record.anchor,
        ...(record.after.length > 0 ? { find: record.after } : {}),
        set: { text: record.before },
      }
    }
    case 'set-style': {
      const style = record.styleBefore!
      return {
        anchor: record.anchor,
        // Only the text-located docx anchor benefits from a find hint; pptx
        // anchors carry shape/paragraph indices and xlsx anchors the range —
        // a find there would just narrow the engine's validation surface.
        ...(record.anchor.kind === 'docx' && record.after.length > 0 ? { find: record.after } : {}),
        set: {
          ...(style.bold !== undefined ? { bold: style.bold } : {}),
          ...(style.fontSize !== undefined ? { fontSize: style.fontSize } : {}),
          ...(style.color !== undefined ? { color: style.color } : {}),
        },
      }
    }
    case 'set-value':
      // P2 (撤销保真): valueBefore carries the engine's ORIGINAL cell value
      // WITH its JSON type — an inverse built from `before` alone would turn
      // a number/boolean cell into text (downstream formulas break). Absent
      // on pre-fix records: fall back to the string form.
      return {
        anchor: record.anchor,
        set: { value: record.valueBefore !== undefined ? record.valueBefore : record.before },
      }
  }
}

export interface BuildUndoOpsResult {
  /** Ops for ONE `applyEdits` call (reason 'undo'), reverse order, `point` = record id. */
  ops: FileEditOp[]
  /** Records refused by `canInvertChangeRecord` (the rows stay and explain). */
  skipped: FileEditChangeRecord[]
  /** The records each op answers, aligned with `ops` by index. */
  answered: FileEditChangeRecord[]
}

/**
 * Assemble the undo batch for the given records (in application order). The
 * ops apply in REVERSE — a later change may overlap an earlier one, and the
 * engine validates each anchor against the file as it stands.
 */
export function buildUndoOps(records: readonly FileEditChangeRecord[]): BuildUndoOpsResult {
  const ops: FileEditOp[] = []
  const answered: FileEditChangeRecord[] = []
  const skipped: FileEditChangeRecord[] = []
  for (let index = records.length - 1; index >= 0; index--) {
    const record = records[index]!
    const op = inverseOf(record)
    if (!op) {
      skipped.push(record)
      continue
    }
    // point = the record id — the engine echoes it on notDone entries, so a
    // partial undo maps the failures back to their rows.
    ops.push({ ...op, point: record.id })
    answered.push(record)
  }
  return { ops, answered, skipped }
}

/* ------------------------------------------------------------------ */
/* Change-set reads                                                    */
/* ------------------------------------------------------------------ */

/**
 * Whether a record id is already undone within the change sets. Pure.
 */
export function isChangeRecordUndone(changeSets: readonly FileEditChangeSet[], recordId: string): boolean {
  return changeSets.some((set) => set.undoneIds.includes(recordId))
}

/** Records of the sets that are not undone yet, oldest set first. */
export function flattenActiveChangeRecords(changeSets: readonly FileEditChangeSet[]): FileEditChangeRecord[] {
  const active: FileEditChangeRecord[] = []
  for (const set of changeSets) {
    for (const record of set.records) {
      if (!set.undoneIds.includes(record.id)) active.push(record)
    }
  }
  return active
}

/** 未撤销记录总数 — the quiet header marker's N (0 hides it). */
export function countActiveChangeRecords(changeSets: readonly FileEditChangeSet[]): number {
  return flattenActiveChangeRecords(changeSets).length
}

/** Filter a change list down to its not-yet-undone records (display order kept). */
export function filterActiveChangeRecords(
  changeSets: readonly FileEditChangeSet[],
  records: readonly FileEditChangeRecord[],
): FileEditChangeRecord[] {
  return records.filter((record) => !isChangeRecordUndone(changeSets, record.id))
}

/* ------------------------------------------------------------------ */
/* splitDiffParts — 「旧 → 新只给变化的词上色」 (mechanism 3)              */
/* ------------------------------------------------------------------ */

/** [head, changed, tail] of the AFTER string: only `changed` differs. */
export type SplitDiffParts = [string, string, string]

/**
 * Split the after-text into its unchanged head, the changed middle and the
 * unchanged tail (longest common prefix, then longest common suffix of the
 * remainders). Identical strings yield [after, '', ''] — nothing to color.
 */
export function splitDiffParts(before: string, after: string): SplitDiffParts {
  let prefix = 0
  const maxPrefix = Math.min(before.length, after.length)
  while (prefix < maxPrefix && before[prefix] === after[prefix]) prefix += 1
  let suffix = 0
  const maxSuffix = Math.min(before.length - prefix, after.length - prefix)
  while (
    suffix < maxSuffix
    && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) suffix += 1
  return [
    after.slice(0, prefix),
    after.slice(prefix, after.length - suffix),
    after.slice(after.length - suffix),
  ]
}

/* ------------------------------------------------------------------ */
/* Locate labels (mechanism 3: 位置标签本地化)                           */
/* ------------------------------------------------------------------ */

/** The translate seam — a minimal `t` so this module stays framework-free. */
export type ChangeLocateTranslate = (key: string, values?: Record<string, unknown>) => string

/**
 * The human-facing position label for a record's `locate` block:
 * PPT「第 N 页 · 形状名」/ Word「第 N 段 · 段落前缀」/ Excel「工作表 · 单元格」/
 * 文本「第 N 行」/ PDF「第 N 页」. Falls back to the file name when the record
 * carries nothing usable (whole-file rows still fill `locate`).
 */
export function formatChangeLocate(record: FileEditChangeRecord, t: ChangeLocateTranslate): string {
  const locate = record.locate
  if (locate.sheetName || locate.cell) {
    return t('fileEditor.locate.sheetCell', { sheet: locate.sheetName ?? '', cell: locate.cell ?? '' })
  }
  if (locate.slideIndex !== undefined || locate.shapeName) {
    const page = (locate.slideIndex ?? 0) + 1
    if (locate.shapeName) return t('fileEditor.locate.pageShape', { page, shape: locate.shapeName })
    return t('fileEditor.locate.page', { page })
  }
  if (locate.paragraph !== undefined) {
    if (locate.paragraphLead) return t('fileEditor.locate.paragraphLead', { paragraph: locate.paragraph, lead: locate.paragraphLead })
    return t('fileEditor.locate.paragraph', { paragraph: locate.paragraph })
  }
  if (locate.line !== undefined) {
    return t('fileEditor.locate.line', { line: locate.line })
  }
  return t('fileEditor.locate.unknown')
}

/** The engine's per-op notDone reason — the checklist explains it inline. */
export function changeNotDoneReasonLabel(reason: string, t: ChangeLocateTranslate): string {
  switch (reason) {
    case 'anchor_not_found':
    case 'anchor_ambiguous':
      return t('fileEditor.undo.rowChangedSince')
    case 'too_many_matches':
      return t('fileEditor.undo.rowTooManyMatches')
    case 'unsupported':
      return t('fileEditor.undo.rowUnsupported')
    case 'formula_cell':
      return t('fileEditor.undo.rowFormulaCell')
    default:
      return t('fileEditor.undo.rowChangedSince')
  }
}
