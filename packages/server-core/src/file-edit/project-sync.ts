/**
 * POO-450 (U5): publish an in-place project-file edit as a NEW immutable
 * version — the same grant → PUT → complete chain as every other upload
 * (`pcUploadFile`), with `editedInPlace: true` telling the service to
 * ADVANCE the local registry record instead of re-registering the copy
 * (the bytes never moved; a re-register would answer `same_file` and leave
 * the record stale).
 *
 * Conflict semantics: a `pc_revision_conflict` (someone published first) is
 * a STRUCTURED result, never a throw — the renderer owns the merge decision
 * (合并我的修改 / 用新版本 / 看看差别, UEE-18). Transport failures map to
 * `retry` and the entry stays queued in the journal.
 */

import { createHash } from 'crypto'
import { readFileSync, statSync } from 'fs'
import { basename } from 'path'
import { pcUploadFile } from '../project-context/service'
import type { HandlerDeps } from '../handlers/handler-deps'
import type { RequestContext } from '../transport/types'
import type { FileSyncPendingConflict } from '@polo-ai/shared/protocol'
import { enqueuePendingUpload, markPendingUploadAttempt, removePendingUpload } from './journal'

const MIME_BY_EXTENSION: Record<string, string> = {
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.txt': 'text/plain',
  '.json': 'application/json',
  '.csv': 'text/csv',
}

function mimeFor(realPath: string): string {
  const dot = realPath.lastIndexOf('.')
  const ext = dot >= 0 ? realPath.slice(dot).toLowerCase() : ''
  return MIME_BY_EXTENSION[ext] ?? 'application/octet-stream'
}

export interface PublishProjectFileEditInput {
  realPath: string
  productSpaceId: string
  projectId: string
  assetId: string
  /** The revision the editor last saw; absent publishes without CAS. */
  expectedRevision?: number
  reason: 'self-save' | 'ai-edit' | 'undo' | 'restore' | 'merge' | 'revert'
}

export type PublishProjectFileEditResult =
  | { status: 'published'; assetId: string; version: number; name: string; revision?: number }
  | { status: 'conflict'; currentRevision?: number }
  | { status: 'retry'; reason: 'network' | 'unavailable' | 'io-error' | 'forbidden'; detail?: string }
  | { status: 'missing' }

export interface PublishDeps {
  deps: HandlerDeps
  ctx: RequestContext
}

function errorCodeOf(error: unknown): string | null {
  return typeof (error as { code?: unknown })?.code === 'string' ? (error as { code: string }).code : null
}

export async function publishProjectFileEdit(
  input: PublishProjectFileEditInput,
  publish: PublishDeps,
): Promise<PublishProjectFileEditResult> {
  let sizeBytes: number
  let checksumSha256: string
  try {
    const st = statSync(input.realPath)
    if (!st.isFile()) return { status: 'missing' }
    sizeBytes = st.size
    // The digest is the file's CURRENT bytes — the same value pcUploadFile's
    // complete step verifies, computed here so the journal entry can carry it.
    checksumSha256 = createHash('sha256').update(readFileSync(input.realPath)).digest('hex')
  } catch {
    return { status: 'missing' }
  }

  const uploadInput = {
    workspaceId: publish.ctx.workspaceId ?? '',
    productSpaceId: input.productSpaceId,
    projectId: input.projectId,
    mode: 'replace' as const,
    tags: [],
    filePath: input.realPath,
    name: basename(input.realPath),
    sizeBytes,
    checksumSha256,
    mime: mimeFor(input.realPath),
    assetId: input.assetId,
    ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
    editedInPlace: true as const,
    source: { kind: 'session' as const },
  }

  const journalEntry = enqueuePendingUpload({
    realPath: input.realPath,
    productSpaceId: input.productSpaceId,
    projectId: input.projectId,
    assetId: input.assetId,
    ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
    name: uploadInput.name,
    mime: uploadInput.mime,
    sizeBytes,
    checksumSha256,
    reason: input.reason,
  })

  try {
    const result = await pcUploadFile(publish.deps, publish.ctx, uploadInput)
    const asset = (result as { asset?: { id?: unknown; name?: unknown; currentVersion?: unknown; revision?: unknown } } | null)?.asset
    const version = typeof asset?.currentVersion === 'number' ? asset.currentVersion : 0
    removePendingUpload(journalEntry.id)
    return {
      status: 'published',
      assetId: typeof asset?.id === 'string' ? asset.id : input.assetId,
      version,
      name: typeof asset?.name === 'string' ? asset.name : uploadInput.name,
      // U13: the new CAS token rides back so the renderer's NEXT publish
      // carries a current expectedRevision (冲突绝不静默覆盖).
      ...(typeof asset?.revision === 'number' && asset.revision >= 1 ? { revision: asset.revision } : {}),
    }
  } catch (error) {
    const code = errorCodeOf(error)
    const detail = error instanceof Error ? error.message : String(error)
    if (code === 'pc_revision_conflict') {
      // The queue entry STAYS — the renderer decides merge vs. overwrite and
      // re-publishes with the fresh revision (syncPending keeps retrying it).
      markPendingUploadAttempt(journalEntry.id, detail)
      const current = (error as { details?: { currentRevision?: unknown } }).details
      const currentRevision = typeof current?.currentRevision === 'number' ? current.currentRevision : undefined
      return { status: 'conflict', ...(currentRevision !== undefined ? { currentRevision } : {}) }
    }
    markPendingUploadAttempt(journalEntry.id, detail)
    if (code === 'pc_network_unreachable' || code === 'pc_file_unreadable') {
      return { status: 'retry', reason: code === 'pc_file_unreadable' ? 'io-error' : 'network', detail }
    }
    if (code === 'pc_forbidden' || code === 'pc_not_authorized') {
      return { status: 'retry', reason: 'forbidden', detail }
    }
    if (code === 'pc_admin_unavailable' || code === 'pc_feature_disabled' || code === 'pc_service_unavailable') {
      return { status: 'retry', reason: 'unavailable', detail }
    }
    return { status: 'retry', reason: 'unavailable', detail }
  }
}

export async function syncPendingUploads(
  publish: PublishDeps,
  options: { maxAttempts?: number } = {},
): Promise<{ attempted: number; remaining: number; conflicts: FileSyncPendingConflict[] }> {
  const { listPendingUploads } = await import('./journal')
  const entries = listPendingUploads()
  const max = options.maxAttempts ?? 3
  const conflicts: FileSyncPendingConflict[] = []
  let attempted = 0
  for (const entry of entries) {
    if (attempted >= max) break
    if (entry.attempts >= 10) continue // poisoned entry: wait for the renderer's decision
    attempted += 1
    const result = await publishProjectFileEdit({
      realPath: entry.realPath,
      productSpaceId: entry.productSpaceId,
      projectId: entry.projectId,
      assetId: entry.assetId,
      ...(entry.expectedRevision !== undefined ? { expectedRevision: entry.expectedRevision } : {}),
      reason: entry.reason,
    }, publish)
    if (result.status === 'conflict') {
      // U13: realPath + the current revision ride back so the renderer can
      // route the conflict onto the file's three-option card.
      conflicts.push({
        assetId: entry.assetId,
        ...(entry.realPath ? { realPath: entry.realPath } : {}),
        ...(result.currentRevision !== undefined ? { currentRevision: result.currentRevision } : {}),
      })
    }
  }
  const remaining = listPendingUploads().length
  return { attempted, remaining, conflicts }
}

/**
 * U13 退出冲洗: drain the pending-upload journal before the app quits —
 * bounded at `timeoutMs` (Plan: before-quit 等待 ≤3s). Never throws: a
 * timed-out or failed drain leaves the journal intact and the NEXT launch's
 * 启动补传 retries (the journal is the durability, not this await).
 */
export async function flushPendingUploadsBeforeQuit(
  publish: PublishDeps,
  timeoutMs = 3_000,
): Promise<{ drained: true; attempted: number; remaining: number } | { drained: false; reason: 'timeout' | 'unavailable' }> {
  try {
    const drained = await Promise.race([
      syncPendingUploads(publish).then((outcome) => ({ drained: true as const, attempted: outcome.attempted, remaining: outcome.remaining })),
      new Promise<{ drained: false; reason: 'timeout' }>((resolve) => {
        setTimeout(() => resolve({ drained: false, reason: 'timeout' }), timeoutMs)
      }),
    ])
    return drained
  } catch {
    return { drained: false, reason: 'unavailable' }
  }
}
