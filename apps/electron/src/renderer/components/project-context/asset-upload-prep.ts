import { IncrementalSha256 } from '../../../shared/sha256'
import { mimeFromName } from '@polo-ai/shared/protocol'

/**
 * Local file preparation for the project-context upload RPC (POO-196).
 *
 * The renderer hands the upload a LOCAL PATH (never a transfer URL — the
 * trusted side streams the bytes). Before the RPC can fire, this module:
 * reads the file once, measures it, derives a display mime from the
 * extension and computes the SHA-256 integrity digest the contract requires.
 *
 * POO-373: the extension→mime table now lives in shared protocol
 * (`@polo-ai/shared/protocol`) as the single source — the chat-transfer tool
 * path derives the same mime server-side. `mimeFromName` is re-exported
 * here unchanged so UI callers keep their import shape.
 *
 * Implementation note (chunking): the renderer-facing electronAPI exposes
 * only a whole-file `readFileBinary` — there is no chunked read RPC — so the
 * read cannot be split today. The exposure is bounded instead: the caller
 * gates on the server-advertised `limits.maxUploadBytes` BEFORE reading, and
 * a read that still comes back oversized is refused without ever reaching
 * the wire. If a ranged read API lands later, this is the one module to
 * swap for chunked hashing (IncrementalSha256 already supports it).
 */

export type AssetUploadPrepFailure =
  | 'too_large'
  | 'read_failed'

export class AssetUploadPrepError extends Error {
  readonly failure: AssetUploadPrepFailure
  /**
   * POO-383 (PFR-51): the server-advertised ceiling the refusal was judged
   * against — the oversized copy interpolates it as a number. Present only
   * on the `too_large` refusal.
   */
  readonly limitBytes?: number
  constructor(failure: AssetUploadPrepFailure, cause?: unknown, limitBytes?: number) {
    super(failure)
    this.name = 'AssetUploadPrepError'
    this.failure = failure
    if (limitBytes !== undefined) this.limitBytes = limitBytes
    if (cause) (this as { cause?: unknown }).cause = cause
  }
}

const SHA256_CHUNK_BYTES = 1024 * 1024

export { mimeFromName }

export function basenameOfPath(filePath: string): string {
  const normalized = filePath.replace(/[\\/]+$/, '')
  const lastSlash = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'))
  return lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized
}

export interface PreparedAssetUpload {
  filePath: string
  name: string
  sizeBytes: number
  mime: string
  /** Lowercase hex SHA-256 of the file bytes (contract `checksumSha256`). */
  digestSha256: string
}

/** The two observable prep stages (staged-feedback UX): the whole-file read,
 * then the integrity digest. `pcUploadFile` has no progress events (a single
 * request/response RPC), so these renderer-side stages are what the user gets. */
export type AssetUploadPrepPhase = 'reading' | 'verifying'

/**
 * Reads the picked file once and derives everything the upload RPC needs.
 * `maxBytes` is the server-advertised limit — enforced here so an oversized
 * pick fails locally with actionable copy instead of a wire rejection.
 * `onPhase` reports the stage transition (read → digest) so slow files show
 * WHICH step is running instead of one frozen 「正在读取」 line.
 */
export async function prepareAssetUploadFile(
  filePath: string,
  maxBytes: number,
  options: { signal?: AbortSignal; onPhase?: (phase: AssetUploadPrepPhase) => void } = {},
): Promise<PreparedAssetUpload> {
  options.onPhase?.('reading')
  let bytes: Uint8Array
  try {
    bytes = await window.electronAPI.readFileBinary(filePath)
  } catch (cause) {
    throw new AssetUploadPrepError('read_failed', cause)
  }
  if (options.signal?.aborted) throw new AssetUploadPrepError('read_failed')
  if (bytes.byteLength <= 0 || bytes.byteLength > maxBytes) {
    throw new AssetUploadPrepError('too_large', undefined, maxBytes)
  }

  // Incremental SHA-256 over fixed chunks: identical digest to a one-shot
  // crypto.subtle.digest, but the hashing stays cancellable and never
  // doubles the file's memory footprint.
  options.onPhase?.('verifying')
  const hash = new IncrementalSha256()
  for (let offset = 0; offset < bytes.byteLength; offset += SHA256_CHUNK_BYTES) {
    if (options.signal?.aborted) throw new AssetUploadPrepError('read_failed')
    hash.update(bytes.subarray(offset, Math.min(bytes.byteLength, offset + SHA256_CHUNK_BYTES)))
  }

  const name = basenameOfPath(filePath)
  return {
    filePath,
    name,
    sizeBytes: bytes.byteLength,
    mime: mimeFromName(name),
    digestSha256: hash.digestHex(),
  }
}

/** Locale-aware size rendering for the upload dialog and list rows. */
export function formatAssetBytes(t: (key: string, options?: Record<string, unknown>) => string, sizeBytes: number): string {
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) {
    return t('projectContext.size.bytes', { value: 0 })
  }
  if (sizeBytes < 1024) return t('projectContext.size.bytes', { value: sizeBytes })
  if (sizeBytes < 1024 * 1024) return t('projectContext.size.kilobytes', { value: Math.round(sizeBytes / 1024) })
  if (sizeBytes < 1024 * 1024 * 1024) {
    return t('projectContext.size.megabytes', { value: Math.round((sizeBytes / (1024 * 1024)) * 10) / 10 })
  }
  return t('projectContext.size.gigabytes', { value: Math.round((sizeBytes / (1024 * 1024 * 1024)) * 10) / 10 })
}
