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
import { pcGetAsset, pcUploadFile } from '../project-context/service'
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
  /**
   * Review R3 #2: the sha256 of the bytes this change was applied ON TOP OF —
   * the caller's pre-change knowledge (the tool facade hashes the target
   * before the apply; the renderer passes the server checksum it last saw /
   * the registry baseline). When no CAS revision rides along, the publish
   * validates the server's CURRENT checksum against it: a mismatch means a
   * colleague published newer bytes and this upload would silently replace
   * them → structured `conflict`, journal entry kept for the three-option
   * card. WITHOUT a baseline the publish fails closed (never blind).
   */
  baselineChecksumSha256?: string
  reason: 'self-save' | 'ai-edit' | 'undo' | 'restore' | 'merge' | 'revert'
}

export type PublishProjectFileEditResult =
  | {
      status: 'published'
      assetId: string
      version: number
      name: string
      revision?: number
      /** R7 H4: the sha256 of the bytes THIS publish actually uploaded (the
       * publish-time digest, the same value the completed upload verified).
       * The renderer's receipt gate reads it — 「回执认证的是这批字节」. */
      checksumSha256: string
    }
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

/**
 * Review P1-7: deterministic CONTEXT/SCOPE gate refusals — the workspace
 * binding or the trusted pc scope was not resolvable for THIS ctx. Retrying
 * the same entry later (fixed ctx, next launch's 补传) can succeed, so these
 * must NOT burn the entry's poison counter.
 */
const SCOPE_GATE_ERROR_CODES: ReadonlySet<string> = new Set([
  'workspace_context_mismatch',
  'PRODUCT_SPACE_CONTEXT_REQUIRED',
])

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

  const name = basename(input.realPath)
  const mime = mimeFor(input.realPath)

  const journalEntry = enqueuePendingUpload({
    realPath: input.realPath,
    productSpaceId: input.productSpaceId,
    projectId: input.projectId,
    assetId: input.assetId,
    ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
    ...(input.baselineChecksumSha256 !== undefined ? { baselineChecksumSha256: input.baselineChecksumSha256 } : {}),
    // Review P1-7: the entry carries the workspace so a journal-wide flush
    // (before-quit, startup 补传) can build a ctx that RESOLVES the
    // workspace — the old null-workspace ctx failed every entry forever.
    ...(publish.ctx.workspaceId ? { workspaceId: publish.ctx.workspaceId } : {}),
    name,
    mime,
    sizeBytes,
    checksumSha256,
    reason: input.reason,
  })

  // Review P1-6 + R3 #2: a publish WITHOUT a CAS token is never sent blind —
  // pcUploadFile rejects expectedRevision 0 outright. The old fallback
  // resolved the CURRENT revision and used it as `expectedRevision`, which
  // made the comparison vacuous (a stale local copy published straight over
  // a colleague's newer version). Now the caller's PRE-CHANGE checksum is
  // validated against the server's CURRENT checksum first: a mismatch is a
  // structured `conflict` (the journal entry stays for the three-option
  // card), and WITHOUT a baseline the publish fails closed to `retry`.
  let expectedRevision = input.expectedRevision
  if (expectedRevision === undefined) {
    if (typeof input.baselineChecksumSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(input.baselineChecksumSha256)) {
      return { status: 'retry', reason: 'unavailable', detail: 'no baseline checksum — publish would be blind' }
    }
    try {
      const assetResult = await pcGetAsset(publish.deps, publish.ctx, {
        workspaceId: publish.ctx.workspaceId ?? '',
        productSpaceId: input.productSpaceId,
        projectId: input.projectId,
        assetId: input.assetId,
      })
      const asset = (assetResult as { asset?: { revision?: unknown; current?: { checksumSha256?: unknown } } } | null)?.asset
      const revision = asset?.revision
      const serverChecksum = typeof asset?.current?.checksumSha256 === 'string' ? asset.current.checksumSha256 : null
      if (serverChecksum === null) {
        // Cannot verify what the server holds — sending would be blind.
        return { status: 'retry', reason: 'unavailable', detail: 'asset checksum unavailable — publish would be blind' }
      }
      if (serverChecksum !== input.baselineChecksumSha256) {
        // The server moved past the bytes this change was applied on. The
        // journal entry STAYS — the renderer's three-option card owns the
        // decision (合并我的修改 / 用新版本 / 看看差别).
        markPendingUploadAttempt(journalEntry.id, `baseline mismatch — server holds ${serverChecksum.slice(0, 12)}…, change was applied on ${input.baselineChecksumSha256.slice(0, 12)}…`)
        const currentRevision = typeof revision === 'number' && Number.isInteger(revision) && revision >= 1 ? revision : undefined
        return { status: 'conflict', ...(currentRevision !== undefined ? { currentRevision } : {}) }
      }
      if (typeof revision === 'number' && Number.isInteger(revision) && revision >= 1) {
        expectedRevision = revision
      }
    } catch (error) {
      const code = errorCodeOf(error)
      const detail = error instanceof Error ? error.message : String(error)
      if (!code || !SCOPE_GATE_ERROR_CODES.has(code)) {
        markPendingUploadAttempt(journalEntry.id, detail)
      }
      if (code === 'pc_network_unreachable') return { status: 'retry', reason: 'network', detail }
      if (code === 'pc_forbidden' || code === 'pc_not_authorized') return { status: 'retry', reason: 'forbidden', detail }
      return { status: 'retry', reason: 'unavailable', detail }
    }
    if (expectedRevision === undefined) {
      return { status: 'retry', reason: 'unavailable', detail: 'asset revision unavailable — publish would be blind' }
    }
  }

  const uploadInput = {
    workspaceId: publish.ctx.workspaceId ?? '',
    productSpaceId: input.productSpaceId,
    projectId: input.projectId,
    mode: 'replace' as const,
    tags: [],
    filePath: input.realPath,
    name,
    sizeBytes,
    checksumSha256,
    mime,
    assetId: input.assetId,
    expectedRevision,
    editedInPlace: true as const,
    source: { kind: 'session' as const },
  }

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
      // R7 H4: the exact bytes this upload landed — the receipt's gate value.
      checksumSha256,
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
    // Review P1-7: scope/context gate refusals do not count toward the
    // poison limit — the entry waits for a ctx that can resolve.
    if (!code || !SCOPE_GATE_ERROR_CODES.has(code)) {
      markPendingUploadAttempt(journalEntry.id, detail)
    }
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
    // Review P1-7: the entry's OWN workspace drives the ctx — a journal-
    // wide flush (null-workspace ctx from before-quit) must still answer a
    // pcUploadFile that can resolve the workspace (the old ctx made every
    // quit-flush attempt fail with workspace_context_mismatch).
    const entryCtx: RequestContext = entry.workspaceId
      ? { ...publish.ctx, workspaceId: entry.workspaceId }
      : publish.ctx
    const result = await publishProjectFileEdit({
      realPath: entry.realPath,
      productSpaceId: entry.productSpaceId,
      projectId: entry.projectId,
      assetId: entry.assetId,
      ...(entry.expectedRevision !== undefined ? { expectedRevision: entry.expectedRevision } : {}),
      ...(entry.baselineChecksumSha256 !== undefined ? { baselineChecksumSha256: entry.baselineChecksumSha256 } : {}),
      reason: entry.reason,
    }, { deps: publish.deps, ctx: entryCtx })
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
