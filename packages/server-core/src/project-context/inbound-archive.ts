/**
 * POO-552 (U4/D1) — archive one inbound chat attachment into the session's
 * bound project library (后台归档，永不阻塞回合).
 *
 * Flow (Plan §3 D1-归项目 + §5 U4 验收):
 *   门禁 isProjectSessionAuthorizedNow → 资料库 maxUploadBytes → 同名查重
 *   改名 `<stem> (2)<ext>`（查重 50 次转时间戳后缀）→
 *   chatTransferUploadOneFile mode:'create'（source.kind='session'，
 *   note=来自{平台}聊天：<会话标题>，服务端截 512）。
 *
 * Closed outcome vocabulary, NEVER throws (Plan §6: 归档失败→不重试不影响
 * 会话回一行): the no_project case is decided by the SessionManager (only it
 * knows the binding), so this module answers `not_authorized` / `too_large` /
 * failed. Zero admin calls on the unauthorized path.
 */

import { stat } from 'node:fs/promises'
import type { RequestContext } from '@polo-ai/server-core/transport'
import type { HandlerDeps } from '../handlers/handler-deps'
import { chatTransferUploadOneFile, isProjectSessionAuthorizedNow, pcCapabilities, pcListAssets } from './service'
import { fetchSameNameAssetIndex, streamFileSizeAndSha256 } from './chat-transfer-registry'

/** The caller-visible request (ISessionManager optional method contract). */
export interface ArchiveSessionAttachmentRequest {
  workspaceId: string
  /** The session's immutable space binding (the gate compares it live). */
  productSpaceId: string
  /** The session's immutable project binding (the upload target). */
  projectId: string
  /** 会话标题 — rides the provenance note; may be empty. */
  sessionTitle: string
  /**
   * Absolute local path of the bytes to archive — the caller (pipeline)
   * passes `originalPath ?? storedPath` so the UNRESIZED original lands in
   * the library.
   */
  storedPath: string
  name: string
  /** Platform key (`lark` today) — used for the provenance note only. */
  platform: string
}

export type ArchiveSessionAttachmentResult =
  | {
      status: 'archived'
      assetId: string
      version: number
      name: string
      /**
       * POO-552 (U5): set by the SessionManager wrapper after this module
       * answers — the bound project's display name for the chat receipt
       * (resolved on the archived path only; project id when lookup fails).
       */
      projectName?: string
    }
  | { status: 'skipped'; reason: 'not_authorized' | 'too_large'; maxBytes?: number }
  | { status: 'failed'; reason: string }

/** Same-name rename candidates tried before the timestamp suffix (Plan D1). */
const SAME_NAME_MAX_RENAMES = 50

/** Display names for the provenance note (`来自{平台}聊天`). */
const PLATFORM_LABELS: Record<string, string> = {
  lark: '飞书',
  telegram: 'Telegram',
  whatsapp: 'WhatsApp',
  wechat: '微信',
}

function platformLabel(platform: string): string {
  return PLATFORM_LABELS[platform] ?? platform
}

/** Minimal RequestContext for the service path (same discipline as the connector tools). */
function archiveRequestContext(workspaceId: string): RequestContext {
  return { clientId: 'session-inbound-archive', workspaceId, webContentsId: null }
}

/** `<stem> (n)<ext>` for n ≥ 2, `<stem>-<yyyyMMddHHmmss><ext>` after 50. */
function archiveCandidateName(original: string, attempt: number, now: number): string {
  const dot = original.lastIndexOf('.')
  const stem = dot > 0 ? original.slice(0, dot) : original
  const ext = dot > 0 ? original.slice(dot) : ''
  if (attempt <= SAME_NAME_MAX_RENAMES) return `${stem} (${attempt})${ext}`
  const d = new Date(now)
  const pad = (n: number): string => String(n).padStart(2, '0')
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  return `${stem}-${stamp}${ext}`
}

/**
 * Archive one inbound chat attachment into the project library. Never
 * throws; every failure lands `failed` with a short reason string.
 */
export async function archiveSessionAttachment(
  deps: HandlerDeps,
  input: ArchiveSessionAttachmentRequest,
): Promise<ArchiveSessionAttachmentResult> {
  try {
    // --------------------------------------------------------------
    // 1. Gate — the SYNCHRONOUS session-authorization judgment, zero admin
    // calls. A drifted fence/space/account or a missing binding skips.
    // --------------------------------------------------------------
    const authorized = isProjectSessionAuthorizedNow({
      workspaceId: input.workspaceId,
      sessionProductSpaceId: input.productSpaceId,
      sessionProjectId: input.projectId,
    })
    if (!authorized) return { status: 'skipped', reason: 'not_authorized' }

    // The bytes must exist and be readable before anything else runs.
    const bytesInfo = await stat(input.storedPath).catch(() => null)
    if (!bytesInfo || !bytesInfo.isFile()) {
      return { status: 'failed', reason: 'source_unreadable' }
    }

    const ctx = archiveRequestContext(input.workspaceId)

    // --------------------------------------------------------------
    // 2. Library cap — a known maxUploadBytes skips BEFORE the upload.
    // A failed capabilities call degrades to upload-time enforcement
    // (payload_too_large → too_large) rather than skipping outright.
    // --------------------------------------------------------------
    let knownMaxBytes: number | undefined
    try {
      const capabilities = await pcCapabilities(deps, ctx, {
        workspaceId: input.workspaceId,
        productSpaceId: input.productSpaceId,
        projectId: input.projectId,
      }) as { limits?: { maxUploadBytes?: number } } | null
      knownMaxBytes = capabilities?.limits?.maxUploadBytes
    } catch {
      knownMaxBytes = undefined
    }
    if (knownMaxBytes !== undefined && bytesInfo.size > knownMaxBytes) {
      return { status: 'skipped', reason: 'too_large', maxBytes: knownMaxBytes }
    }

    // --------------------------------------------------------------
    // 3. Same-name check — create mode must never shadow an existing
    // asset, so the final name walks `<stem> (2)…(50)` then a timestamp.
    // --------------------------------------------------------------
    let finalName = input.name
    try {
      const sameName = await fetchSameNameAssetIndex(async (pageQuery) => {
        const page = await pcListAssets(deps, ctx, {
          workspaceId: input.workspaceId,
          productSpaceId: input.productSpaceId,
          projectId: input.projectId,
          ...pageQuery,
        })
        const payload = page as { assets?: Array<{ id: string; name: string; revision: number }>; nextCursor?: string | null }
        return {
          assets: (payload.assets ?? []).map(asset => ({ id: asset.id, name: asset.name, revision: asset.revision })),
          nextCursor: payload.nextCursor ?? undefined,
        }
      })
      if (sameName.has(input.name)) {
        const now = Date.now()
        // 查重 50 次：`<stem> (2)…(51)` 共 50 个候选，全部占用后转时间戳后缀。
        for (let n = 2; n <= SAME_NAME_MAX_RENAMES + 1; n += 1) {
          const candidate = archiveCandidateName(input.name, n, now)
          if (!sameName.has(candidate)) {
            finalName = candidate
            break
          }
          if (n === SAME_NAME_MAX_RENAMES + 1) {
            // The timestamp candidate is generated fresh per call; if even
            // that collides (same-second archive of the same name), stamp
            // milliseconds until it does not.
            finalName = `${archiveCandidateName(input.name, SAME_NAME_MAX_RENAMES + 2, now)}-${now % 1000}`
          }
        }
      }
    } catch {
      // A failed same-name pull must not block archiving: create under the
      // original name (the admin contract tolerates duplicates) rather than
      // losing the archive.
      finalName = input.name
    }

    // --------------------------------------------------------------
    // 4. Upload — chunked size+sha256 first, then the create-mode upload
    // through the chat-transfer primitive (the FULL scope gate re-runs
    // inside; a mid-flight auth loss lands below as skipped/failed).
    // --------------------------------------------------------------
    const hashed = await streamFileSizeAndSha256(input.storedPath)
    const sourceNote = input.sessionTitle.trim().length > 0
      ? `来自${platformLabel(input.platform)}聊天：${input.sessionTitle.trim()}`
      : `来自${platformLabel(input.platform)}聊天`

    const result = await chatTransferUploadOneFile(deps, ctx, {
      workspaceId: input.workspaceId,
      productSpaceId: input.productSpaceId,
      projectId: input.projectId,
      filePath: input.storedPath,
      name: finalName,
      sizeBytes: hashed.size,
      checksumSha256: hashed.sha256,
      mode: 'create',
      assetSourceKind: 'session',
      sourceNote,
    })

    if (result.ok) {
      return { status: 'archived', assetId: result.assetId, version: result.version, name: result.name }
    }
    if (result.reason === 'payload_too_large') {
      return {
        status: 'skipped',
        reason: 'too_large',
        ...(knownMaxBytes !== undefined ? { maxBytes: knownMaxBytes } : {}),
      }
    }
    if (result.reason === 'not_authorized' || result.reason === 'no_write_permission') {
      // The authorization was valid at the gate but expired/was revoked
      // mid-flight — the same closed "not archived" verdict, never a retry.
      return { status: 'skipped', reason: 'not_authorized' }
    }
    return { status: 'failed', reason: result.reason }
  } catch (error) {
    deps.platform.logger?.warn?.(
      `archiveSessionAttachment: unexpected failure (name=${input.name}): ${error instanceof Error ? error.message : String(error)}`,
    )
    return { status: 'failed', reason: 'unexpected_error' }
  }
}
