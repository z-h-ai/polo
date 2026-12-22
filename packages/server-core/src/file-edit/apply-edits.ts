/**
 * POO-450 (U4): `file:edit applyEdits` — the dispatcher that turns ops into
 * one engine run and ONE write through the U2 pipeline (the same per-file
 * lock, rev check, history and structured refusals; never a direct write).
 *
 * Routing by the TARGET FILE's format:
 * - UTF-8 text (`text`/`whole-file` anchors) → in-process `text-edit-at`;
 *   the edited LF content goes back through `writeTextFile` with the read's
 *   EOL/BOM restored.
 * - pptx/docx/xlsx → `office_edit_at.py` via `office-edit-process`; the
 *   engine writes a temp artifact, the TS side verifies the zip's central
 *   directory, then `writeBinaryFile` (same pipeline primitive, engine
 *   100MB cap) lands it.
 * - pdf → per-op `notDone/unsupported` (reference-only in this card).
 * - cross-format anchors are refused per-op and never reach the engine.
 *
 * Result mapping (plan interface A): applied / partial / nothing-to-do
 * carry `rev` + finalized change records (`id = ${originKey}:${n}`,
 * before/after capped at 500 with `truncated`, `point` re-attached from the
 * originating op); engine failures map to `failed/engine-*`; the pipeline's
 * refused / conflict / grant-required / io-error pass through unchanged.
 */

import { existsSync, readFileSync, realpathSync, statSync, unlinkSync } from 'node:fs'
import { basename } from 'node:path'
import { z } from 'zod'
import type {
  FileEditApplyResult,
  FileEditChangeRecord,
  FileEditNotDone,
  FileEditRequest,
} from '@polo-ai/shared/protocol'
import {
  FileEditAnchorSchema,
  FileEditChangeRecordSchema,
  FileEditNotDoneSchema,
} from '@polo-ai/shared/protocol'
import { runOfficeEditEngine, outPathFor, OFFICE_ENGINE_LIMITS, type RawOfficeChange } from './office-edit-process'
import { applyTextEdits } from './text-edit-at'
import {
  describeFile,
  readTextFile,
  writeBinaryFile,
  writeTextFile,
  type WritePipelineContext,
} from './write-pipeline'

type ApplyEditsRequest = Extract<FileEditRequest, { op: 'applyEdits' }>
type OfficeEditOp = ApplyEditsRequest['edits'][number]

const OFFICE_EXTENSIONS = new Set(['.pptx', '.docx', '.xlsx'])
/** The engine contract: each emitted record carries its input-op index
 * (kept in the output since review P1-5 — it is what re-attaches `point`). */
interface IndexedRaw extends RawOfficeChange {
  _editIndex: number
}

export async function applyEditsTo(request: ApplyEditsRequest, ctx: WritePipelineContext): Promise<FileEditApplyResult> {
  // Existence + regular file first: the engines need a readable source.
  // Review P3: the ENGINES and pipeline receive the validated REAL path —
  // the raw request.path is only a hint (symlinks must not split the
  // engine's read target from the pipeline's write target).
  let realPath: string
  try {
    realPath = realpathSync.native(request.path)
  } catch {
    return { status: 'refused', reason: 'missing' }
  }
  let st
  try {
    st = statSync(realPath)
  } catch {
    return { status: 'refused', reason: 'missing' }
  }
  if (!st.isFile()) return { status: 'refused', reason: 'not-regular-file' }

  const extension = extensionOf(realPath)
  const described = await describeFile(realPath, ctx)

  // Concurrency pre-check (the write re-checks for TOCTOU after the engine).
  if (request.baseRev && described.rev && request.baseRev !== described.rev) {
    return { status: 'conflict', currentRev: described.rev }
  }
  const originKey = request.origin?.toolUseId ?? request.reason

  if (OFFICE_EXTENSIONS.has(extension)) {
    return await applyOfficeEdits(request, realPath, ctx, originKey)
  }
  if (extension === '.pdf') {
    return pdfNotDone(request, described.rev)
  }
  return await applyTextRoute(request, realPath, ctx, originKey)
}

/* ------------------------------------------------------------------ */
/* text route                                                          */
/* ------------------------------------------------------------------ */

async function applyTextRoute(request: ApplyEditsRequest, realPath: string, ctx: WritePipelineContext, originKey: string): Promise<FileEditApplyResult> {
  const read = await readTextFile(realPath, ctx)
  if (read.status === 'failed') {
    if (read.reason === 'out-of-scope' || read.reason === 'sensitive' || read.reason === 'missing' || read.reason === 'not-regular-file') {
      return { status: 'refused', reason: read.reason }
    }
    // too-large / not-utf8: this dispatcher has no engine for them.
    return { status: 'failed', reason: 'unsupported-format' }
  }

  const outcome = applyTextEdits(read.content, request.edits, { originKey })
  if (outcome.changes.length === 0) {
    return { status: 'nothing-to-do', rev: read.rev, changes: [], notDone: outcome.notDone }
  }
  const written = await writeTextFile(
    {
      path: realPath,
      content: outcome.output,
      baseRev: request.baseRev ?? read.rev,
      eol: read.eol,
      bom: read.bom,
      reason: request.reason,
      origin: request.origin,
    },
    ctx,
  )
  return mapWritten(written, outcome.changes, outcome.notDone)
}

/* ------------------------------------------------------------------ */
/* pdf route                                                           */
/* ------------------------------------------------------------------ */

function pdfNotDone(request: ApplyEditsRequest, rev: string | null): FileEditApplyResult {
  const notDone: FileEditNotDone[] = request.edits.map((op) => {
    const entry: FileEditNotDone = { reason: 'unsupported', detail: 'PDF is reference-only in this card — produce a new file instead' }
    if (op.point !== undefined) entry.point = op.point
    return entry
  })
  if (!rev) return { status: 'refused', reason: 'missing' }
  return { status: 'nothing-to-do', rev, changes: [], notDone }
}

/* ------------------------------------------------------------------ */
/* office route                                                        */
/* ------------------------------------------------------------------ */

async function applyOfficeEdits(request: ApplyEditsRequest, realPath: string, ctx: WritePipelineContext, originKey: string): Promise<FileEditApplyResult> {
  const described = await describeFile(realPath, ctx)
  if (described.sizeBytes > OFFICE_ENGINE_LIMITS.fileCapBytes) {
    return { status: 'failed', reason: 'too-large' }
  }
  const format = extensionOf(realPath).slice(1) // pptx | docx | xlsx

  // Cross-format anchors are refused up front; they never reach the engine.
  const notDone: FileEditNotDone[] = []
  const engineEdits: { edit: OfficeEditOp; index: number }[] = []
  for (const [index, op] of request.edits.entries()) {
    if (op.anchor.kind !== format) {
      const entry: FileEditNotDone = {
        reason: 'unsupported',
        detail: `anchor ${op.anchor.kind} does not match the ${format} file`,
      }
      if (op.point !== undefined) entry.point = op.point
      notDone.push(entry)
      continue
    }
    engineEdits.push({ edit: op, index })
  }
  if (engineEdits.length === 0) {
    if (!described.rev) return { status: 'refused', reason: 'missing' }
    return { status: 'nothing-to-do', rev: described.rev, changes: [], notDone }
  }

  const artifact = outPathFor(realPath)
  try {
    const result = await runOfficeEditEngine({
      file: realPath,
      edits: engineEdits.map(({ edit }) => edit),
      outPath: artifact,
      timeoutMs: OFFICE_ENGINE_LIMITS.timeoutMs,
    })
    if (!result.ok) {
      ctx.logger?.warn?.('[file-edit] office engine failed:', result.failure.reason, result.failure.detail ?? '')
      // too-large is the caller's shape; engine-unavailable / -timeout / -error map 1:1.
      return { status: 'failed', reason: result.failure.reason }
    }

    // Review P1-5: validate + reshape the WHOLE engine output BEFORE any
    // write — the engine keeps `_editIndex` on every record (merged() no
    // longer pops it), so `point` re-attaches from the originating op, and
    // a malformed batch answers failed('engine-error') with the FILE
    // UNTOUCHED (the old shape-after-write ordering could leave the file
    // changed while the tool reported an error and no change set).
    const engineChanges = result.outcome.changes as unknown as IndexedRaw[]
    const engineNotDone = result.outcome.notDone as unknown as { _editIndex: number; reason: FileEditNotDone['reason']; detail?: string }[]
    const changes: FileEditChangeRecord[] = []
    for (const [position, raw] of engineChanges.entries()) {
      const shaped = finalizeOfficeChange(raw, `${originKey}:${position + 1}`)
      const parsed = FileEditChangeRecordSchema.safeParse(shaped)
      if (!parsed.success) {
        ctx.logger?.error?.('[file-edit] office engine produced a malformed change record:', JSON.stringify(parsed.error.issues).slice(0, 400))
        return { status: 'failed', reason: 'engine-error' }
      }
      changes.push(parsed.data)
    }
    const mergedNotDone = mergeOfficeNotDone(engineNotDone, engineEdits, notDone)
    for (const entry of mergedNotDone) {
      const parsed = FileEditNotDoneSchema.safeParse(entry)
      if (!parsed.success) {
        ctx.logger?.error?.('[file-edit] office engine produced a malformed notDone entry:', JSON.stringify(parsed.error.issues).slice(0, 400))
        return { status: 'failed', reason: 'engine-error' }
      }
    }

    if (changes.length === 0) {
      if (!described.rev) return { status: 'refused', reason: 'missing' }
      return { status: 'nothing-to-do', rev: described.rev, changes: [], notDone: mergedNotDone }
    }
    if (!existsSync(artifact)) {
      ctx.logger?.error?.('[file-edit] office engine reported changes but wrote no artifact:', artifact)
      return { status: 'failed', reason: 'engine-error' }
    }
    const content = readFileSync(artifact)
    if (!verifyZipIntegrity(content)) {
      ctx.logger?.error?.('[file-edit] office engine artifact failed the zip integrity check:', artifact)
      return { status: 'failed', reason: 'engine-error' }
    }
    const written = await writeBinaryFile(
      {
        path: realPath,
        content,
        // Review P1-4: the office route defaults its CAS token to the
        // revision it DESCRIBED — same as the text route — so a concurrent
        // edit during the ≤120s engine run conflicts instead of overwriting.
        baseRev: request.baseRev ?? described.rev ?? undefined,
        reason: request.reason,
        origin: request.origin,
      },
      ctx,
    )
    return mapWritten(written, changes, mergedNotDone)
  } finally {
    try {
      if (existsSync(artifact)) unlinkSync(artifact)
    } catch {
      /* best effort */
    }
  }
}

function mergeOfficeNotDone(
  engineNotDone: { _editIndex: number; reason: FileEditNotDone['reason']; detail?: string }[],
  engineEdits: { edit: OfficeEditOp; index: number }[],
  crossFormat: FileEditNotDone[],
): FileEditNotDone[] {
  const merged = [...crossFormat]
  for (const entry of engineNotDone) {
    const op = engineEdits[entry._editIndex]?.edit
    const shaped: FileEditNotDone = { reason: entry.reason }
    if (op?.point !== undefined) shaped.point = op.point
    if (entry.detail) shaped.detail = entry.detail.slice(0, 500)
    merged.push(shaped)
  }
  return merged
}

/** The engine's anchor output, validated before it rides a change record. */
const EngineAnchorShape = FileEditAnchorSchema

function finalizeOfficeChange(raw: IndexedRaw, id: string): FileEditChangeRecord | null {
  const anchor = EngineAnchorShape.safeParse(raw.anchor)
  if (!anchor.success) return null
  const before = capText(raw.before)
  const after = capText(raw.after)
  const record: FileEditChangeRecord = {
    id,
    anchor: anchor.data,
    before: before.text,
    after: after.text,
    op: raw.op,
    locate: raw.locate as FileEditChangeRecord['locate'],
  }
  if (raw.styleBefore) record.styleBefore = raw.styleBefore as FileEditChangeRecord['styleBefore']
  if (raw.styleAfter) record.styleAfter = raw.styleAfter as FileEditChangeRecord['styleAfter']
  if (raw.valueBefore !== undefined) record.valueBefore = raw.valueBefore as FileEditChangeRecord['valueBefore']
  if (before.truncated || after.truncated) record.truncated = true
  return record
}

/* ------------------------------------------------------------------ */
/* shared shaping                                                      */
/* ------------------------------------------------------------------ */

function mapWritten(
  written: Awaited<ReturnType<typeof writeTextFile>>,
  changes: FileEditChangeRecord[],
  notDone: FileEditNotDone[],
): FileEditApplyResult {
  if (written.status !== 'written') return written
  const status = notDone.length === 0 ? 'applied' : ('partial' as const)
  return { status, rev: written.rev, changes, notDone }
}

/** Both-ends truncation; the schema caps records at 500 chars. */
function capText(text: string): { text: string; truncated: boolean } {
  if (text.length <= 500) return { text, truncated: false }
  return { text: `${text.slice(0, 240)}…${text.slice(-239)}`, truncated: true }
}

function extensionOf(path: string): string {
  const name = basename(path)
  const dot = name.lastIndexOf('.')
  return dot <= 0 ? '' : name.slice(dot).toLowerCase()
}

/* ------------------------------------------------------------------ */
/* zip integrity (TS-side gate before the pipeline write)              */
/* ------------------------------------------------------------------ */

const EOCD_SIGNATURE = 0x06054b50
const CENTRAL_SIGNATURE = 0x02014b50
const LOCAL_SIGNATURE = 0x04034b50

/**
 * Structural zip check WITHOUT a dependency: walk the end-of-central-
 * directory record, then every central-directory entry, then confirm each
 * entry's local header signature. Catches truncated/rewritten artifacts —
 * not full CRC (the engine's writers own that; openpyxl/python-pptx and
 * the viewer both read immediately after).
 */
export function verifyZipIntegrity(buffer: Buffer): boolean {
  if (buffer.byteLength < 22) return false
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength)

  // 1. EOCD — scan backwards past the max comment (65535 bytes).
  const scanStart = Math.max(0, buffer.byteLength - 22 - 65_535)
  let eocd = -1
  for (let i = buffer.byteLength - 22; i >= scanStart; i--) {
    if (view.getUint32(i, true) === EOCD_SIGNATURE) {
      eocd = i
      break
    }
  }
  if (eocd < 0) return false
  // EOCD layout: sig(4) disk(2) cdDisk(2) diskEntries(2) totalEntries(2)
  // cdSize(4) cdOffset(4) commentLen(2).
  const entryCount = view.getUint16(eocd + 10, true)
  const cdSize = view.getUint32(eocd + 12, true)
  const cdOffset = view.getUint32(eocd + 16, true)
  const commentLength = view.getUint16(eocd + 20, true)
  if (eocd + 22 + commentLength > buffer.byteLength) return false

  // 2. central directory entries.
  let at = cdOffset
  for (let index = 0; index < entryCount; index++) {
    if (at + 46 > buffer.byteLength || view.getUint32(at, true) !== CENTRAL_SIGNATURE) return false
    const fileNameLength = view.getUint16(at + 28, true)
    const extraLength = view.getUint16(at + 30, true)
    const commentLengthEntry = view.getUint16(at + 32, true)
    const localHeaderOffset = view.getUint32(at + 42, true)
    if (localHeaderOffset + 4 > buffer.byteLength || view.getUint32(localHeaderOffset, true) !== LOCAL_SIGNATURE) return false
    at += 46 + fileNameLength + extraLength + commentLengthEntry
  }
  return at - cdOffset === cdSize
}
