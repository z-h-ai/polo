/**
 * POO-450 (U9, mechanism 5): the undo executor. Assembles the inverse ops for
 * a set of change records (ai-change-model.ts) and sends ONE `file:edit
 * applyEdits` with `reason: 'undo'` — the SAME U4 engine and write pipeline
 * every other write uses (按文件锁、rev 校验、历史、上传触发），never a
 * version rollback. The result maps back to the attempted records so the
 * callers can mark `undoneIds` and explain the rows that did not survive
 * (后来又改过).
 */

import type { FileEditChangeRecord, FileEditNotDone } from '@polo-ai/shared/protocol'
import { buildUndoOps } from './ai-change-model'
import * as fileEditorRegistry from './fileEditorRegistry'

/** The file:edit surface the undo needs (window.electronAPI in production). */
interface FileEditApplyBridge {
  fileEdit(request:
    | {
        op: 'applyEdits'
        path: string
        edits: unknown[]
        reason: 'undo'
        origin: { kind: 'user' }
        baseRev?: string
      }
    // U13 并入项 A: the trusted-side change-set mirror of a successful undo.
    | {
        op: 'changeSets'
        action: 'markUndone'
        path: string
        changeSetId: string
        recordIds: string[]
      }
  ): Promise<{ op: string; result: unknown }>
}

function applyBridge(): FileEditApplyBridge {
  const electronAPI = (window as unknown as { electronAPI?: Partial<FileEditApplyBridge> }).electronAPI
  if (!electronAPI || typeof electronAPI.fileEdit !== 'function') {
    throw new Error('file-editor: electronAPI.fileEdit is unavailable')
  }
  return electronAPI as FileEditApplyBridge
}

export type UndoFailureKind = 'nothing-invertible' | 'conflict' | 'no-match' | 'failed'

export interface UndoOutcome {
  /** applied = every attempted record restored; partial = some did not. */
  status: 'applied' | 'partial' | 'failed'
  /** Records successfully restored (already mirrored into the registry). */
  undoneIds: string[]
  /** The engine's per-op rejections (point = record id). */
  notDone: FileEditNotDone[]
  /** Records refused before the call (non-invertible). */
  skipped: FileEditChangeRecord[]
  /** Whole-call failure — the callers show the localized copy. */
  failure?: { kind: UndoFailureKind }
}

type ApplyResult = Extract<import('@polo-ai/shared/protocol').FileEditApplyResult, { status: 'applied' | 'partial' | 'nothing-to-do' }>
  | Extract<import('@polo-ai/shared/protocol').FileEditApplyResult, { status: 'failed' }>
  | Extract<import('@polo-ai/shared/protocol').FileEditApplyResult, { status: 'conflict' | 'refused' | 'grant-required' | 'io-error' }>

/**
 * Undo the given records (application order) with one engine batch. Marks the
 * succeeded ids in the registry on success (the quiet marker and the panels
 * read the same truth). Conflict = the file moved underneath us — nothing is
 * marked, the caller explains.
 */
export async function undoChangeRecords(realPath: string, records: readonly FileEditChangeRecord[]): Promise<UndoOutcome> {
  const { ops, answered, skipped } = buildUndoOps(records)
  const attemptedIds = answered.map((record) => record.id)
  if (ops.length === 0) {
    return { status: skipped.length > 0 ? 'partial' : 'failed', undoneIds: [], notDone: [], skipped, ...(skipped.length === 0 ? { failure: { kind: 'nothing-invertible' as const } } : {}) }
  }
  // The rev the registry last saw (initial load, the applied event or the
  // previous undo) — a stale one surfaces as `conflict` instead of a lost
  // update. Missing rev → omit (trusted single-user local files).
  const meta = fileEditorRegistry.getWriteMeta(realPath)
  let result: ApplyResult
  try {
    const response = await applyBridge().fileEdit({
      op: 'applyEdits',
      path: realPath,
      edits: ops,
      ...(meta.baseRev ? { baseRev: meta.baseRev } : {}),
      reason: 'undo',
      origin: { kind: 'user' },
    })
    if (response.op !== 'applyEdits') {
      return { status: 'failed', undoneIds: [], notDone: [], skipped, failure: { kind: 'failed' } }
    }
    result = response.result as ApplyResult
  } catch {
    // Transport fault — the structured contract means expected outcomes ride
    // the return value; a rejection is not an expected outcome.
    return { status: 'failed', undoneIds: [], notDone: [], skipped, failure: { kind: 'failed' } }
  }

  if (result.status === 'conflict') {
    fileEditorRegistry.reportConflict(realPath, result.currentRev)
    return { status: 'failed', undoneIds: [], notDone: [], skipped, failure: { kind: 'conflict' } }
  }
  if (result.status === 'nothing-to-do') {
    // Every op matched nothing — the file no longer carries the changed text.
    return { status: 'failed', undoneIds: [], notDone: result.notDone ?? [], skipped, failure: { kind: 'no-match' } }
  }
  if (result.status !== 'applied' && result.status !== 'partial') {
    return { status: 'failed', undoneIds: [], notDone: [], skipped, failure: { kind: 'failed' } }
  }

  const notDonePoints = new Set((result.notDone ?? []).map((entry) => entry.point).filter((point): point is string => typeof point === 'string'))
  const undoneIds = attemptedIds.filter((id) => !notDonePoints.has(id))
  if (undoneIds.length > 0) {
    // Group BEFORE the registry marks them undone (the grouping reads the
    // pre-undo undoneIds).
    const storeMirror = groupUndoneIdsByChangeSet(realPath, undoneIds)
    fileEditorRegistry.markChangeRecordsUndone(realPath, undoneIds, result.rev)
    // The file's bytes changed under the viewers — they re-read on the bump.
    fileEditorRegistry.bumpContentRevision(realPath, 'undo')
    // U13 并入项 A: mirror the undo into the trusted-side change-set store so
    // a restarted client's quiet badge / ⌘Z rebuild agrees (best-effort —
    // the registry truth is already updated; the mirror retry rides the next
    // undo of the same set).
    void persistUndoneToChangeSetStore(realPath, storeMirror)
  }
  return {
    status: result.status === 'applied' && skipped.length === 0 ? 'applied' : 'partial',
    undoneIds,
    notDone: result.notDone ?? [],
    skipped,
  }
}

/**
 * U13 并入项 A: per change set, the newly-undone record ids (records the set
 * knows that the caller undid and that were not already undone). Callers
 * capture this BEFORE the registry marks them undone.
 */
function groupUndoneIdsByChangeSet(realPath: string, undoneIds: readonly string[]): Array<{ toolUseId: string; recordIds: string[] }> {
  const sets = fileEditorRegistry.getSnapshot(realPath)?.changeSets ?? []
  const idSet = new Set(undoneIds)
  const grouped: Array<{ toolUseId: string; recordIds: string[] }> = []
  for (const set of sets) {
    const hits = set.records
      .filter((record) => idSet.has(record.id) && !set.undoneIds.includes(record.id))
      .map((record) => record.id)
    if (hits.length > 0) grouped.push({ toolUseId: set.toolUseId, recordIds: hits })
  }
  return grouped
}

/**
 * U13 并入项 A: tell the trusted-side store (`file:edit changeSets
 * markUndone`) which records a change set lost. Fire-and-forget: a transport
 * failure only means the mirror catches up on the next undo of the same set.
 */
function persistUndoneToChangeSetStore(realPath: string, grouped: Array<{ toolUseId: string; recordIds: string[] }>): Promise<void> {
  if (grouped.length === 0) return Promise.resolve()
  const calls = grouped.map((group) => applyBridge().fileEdit({
    op: 'changeSets',
    action: 'markUndone',
    path: realPath,
    // The store keys sets by their correlation id (toolUseId).
    changeSetId: group.toolUseId,
    recordIds: group.recordIds,
  }).catch(() => { /* best-effort mirror */ }))
  return Promise.all(calls).then(() => undefined)
}
