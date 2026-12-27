/**
 * POO-552 (U3/D1) — ingest one inbound chat attachment into a session.
 *
 * The messaging gateway downloads chat media to the adapter's tmp dir
 * (`localPath`); this module turns that tmp file into the session's durable
 * attachment pair and hands back the `FileAttachment[]` (3rd sendMessage
 * arg, `storedPath`, no base64) + `StoredAttachment[]` (4th arg) shapes the
 * desktop path flow already produces — 由 storeAttachmentFromPath 同一条
 * 管线落地，字段同构（易错清单 10：绝不手工拼 StoredAttachment）。
 *
 * Source discipline: `localPath` must be a REGULAR file (lstat — symlinks
 * rejected), non-empty, and realpath-contained INSIDE the OS tmpdir. Anything
 * else fails closed with the closed reason vocabulary — the gateway falls
 * back to the legacy inline read + a one-line chat explanation, so a wrong
 * reason only changes wording, never trust.
 *
 * Degradation: a host without an imageProcessor still ingests small images
 * unresized — the missing processor is represented by the same
 * "cannot find sharp" error the real runtime throws, which the shared image
 * pipeline already maps onto its processor-unavailable path.
 */

import { lstat, realpath, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import type { FileAttachment } from '@polo-ai/shared/protocol'
import type { StoredAttachment } from '@polo-ai/core/types'
import { getFileType, getMimeType } from '@polo-ai/shared/utils'
import type { HandlerDeps } from '../handlers/handler-deps'
import { storeAttachmentFromPath } from '../handlers/rpc/files'

/** The caller-visible request (ISessionManager optional method contract). */
export interface IngestInboundChatAttachmentRequest {
  sessionId: string
  workspaceId: string
  /** Adapter tmp file (already downloaded bytes). Read-only for this module. */
  localPath: string
  /** Display/storage name (sanitized downstream by the store). */
  name: string
  /** From the adapter when known; otherwise derived from the extension. */
  mimeType?: string
  /** Platform key (`lark` today) — diagnostics only, never a trust input. */
  platform: string
}

export type IngestInboundChatAttachmentResult =
  | { ok: true; fileAttachment: FileAttachment; storedAttachment: StoredAttachment }
  | { ok: false; reason: 'source_rejected' | 'source_unreadable' | 'empty' | 'store_failed' }

/**
 * Stand-in for a host whose platform services carry no imageProcessor. The
 * error text matches the predicate the shared image pipeline uses to detect
 * a missing sharp install, so the EXISTING degradation branch runs: small
 * images pass through unresized, oversized ones fail with the recorded
 * image_processor_unavailable code.
 */
const IMAGE_PROCESSOR_UNAVAILABLE_STUB = {
  getMetadata: async () => {
    throw new Error("Cannot find package 'sharp' from 'polo-ai-server-core'")
  },
  process: async () => {
    throw new Error("Cannot find package 'sharp' from 'polo-ai-server-core'")
  },
}

/**
 * Ingest one downloaded chat attachment into the session's attachment dir.
 * Never throws — every failure lands in the closed reason vocabulary.
 */
export async function ingestInboundChatAttachment(
  deps: HandlerDeps,
  input: IngestInboundChatAttachmentRequest,
): Promise<IngestInboundChatAttachmentResult> {
  // ------------------------------------------------------------------
  // 1. Source gate — tmpdir-contained regular file, non-empty, no symlinks.
  // ------------------------------------------------------------------
  if (!input.localPath || !isAbsolute(input.localPath)) {
    return { ok: false, reason: 'source_rejected' }
  }
  let sourceInfo: import('node:fs').Stats
  try {
    sourceInfo = await lstat(input.localPath)
  } catch {
    return { ok: false, reason: 'source_unreadable' }
  }
  if (!sourceInfo.isFile()) {
    // Symlinks and directories (and sockets/fifos/devices) are never sources.
    return { ok: false, reason: 'source_rejected' }
  }
  if (sourceInfo.size === 0) {
    return { ok: false, reason: 'empty' }
  }
  try {
    // Realpath containment catches symlinked ANCESTORS too: the tmp file must
    // live (byte-level) under the OS tmpdir, not merely spell like it.
    const [realSource, realTmp] = await Promise.all([realpath(input.localPath), realpath(tmpdir())])
    const rel = relative(realTmp, realSource)
    if (rel === '' || rel.startsWith(`..${sep}`) || rel === '..' || isAbsolute(rel)) {
      return { ok: false, reason: 'source_rejected' }
    }
  } catch {
    return { ok: false, reason: 'source_unreadable' }
  }

  // ------------------------------------------------------------------
  // 2. Store through the desktop path-flow pipeline (same code, same diag).
  // ------------------------------------------------------------------
  const type = getFileType(input.localPath)
  const mimeType = input.mimeType ?? getMimeType(input.localPath)
  const effectiveDeps: HandlerDeps = deps.platform.imageProcessor
    ? deps
    : ({ ...deps, platform: { ...deps.platform, imageProcessor: IMAGE_PROCESSOR_UNAVAILABLE_STUB } })

  let stored: StoredAttachment
  try {
    stored = await storeAttachmentFromPath(effectiveDeps, input.workspaceId, input.sessionId, {
      sourcePath: input.localPath,
      name: input.name,
      mimeType,
      type,
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    deps.platform.logger.warn(
      `ingestInboundChatAttachment: store failed (platform=${input.platform}, name=${input.name}): ${message}`,
    )
    if (message.startsWith('Cannot attach empty file')) return { ok: false, reason: 'empty' }
    if (
      message.startsWith('Access denied')
      || message.startsWith('Refusing')
      || message.startsWith('Security Error')
      || message.startsWith('Session storage identity mismatch')
    ) {
      return { ok: false, reason: 'source_rejected' }
    }
    return { ok: false, reason: 'store_failed' }
  }

  // ------------------------------------------------------------------
  // 3. Project onto the sendMessage shapes (storedPath, no base64).
  // ------------------------------------------------------------------
  const fileAttachment: FileAttachment = {
    type: stored.type,
    path: stored.storedPath,
    name: stored.name,
    mimeType: stored.mimeType,
    size: stored.size,
    storedPath: stored.storedPath,
  }
  return { ok: true, fileAttachment, storedAttachment: stored }
}
