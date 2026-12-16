import { mimeFromName } from '@polo-ai/shared/protocol'

/**
 * Local file preparation for the project-context upload RPC (POO-196).
 *
 * The renderer hands the upload a LOCAL PATH (never a transfer URL). Before
 * the RPC can fire, this module measures the file, derives a display mime
 * from the extension and obtains the SHA-256 integrity digest the contract
 * requires.
 *
 * POO-385: the size + digest come from ONE streamed pass in the MAIN process
 * (`pc:prepareUpload` → `streamFileSizeAndSha256`, 1 MiB chunks) — the
 * renderer no longer whole-reads the file (`readFileBinary` is gone from
 * this path: a 200 MB pick no longer doubles into renderer memory, and the
 * hashing scales with the main process's streamed reader). The
 * server-advertised `maxUploadBytes` ceiling is STILL judged HERE (超限判定
 * 留在渲染层): an oversized pick fails locally with actionable copy instead
 * of a wire rejection.
 *
 * `mimeFromName` stays the single mime source (`@polo-ai/shared/protocol`);
 * the main process derives the same mime for its own answer — the renderer's
 * value keeps feeding the UI unchanged.
 *
 * The prep also mints the upload's control token (`uploadToken`) and
 * registers it main-process side, so the later `pcUploadFile({ uploadToken })`
 * carries progress events and is cancellable (`pc:cancelUpload`).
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
  /**
   * POO-385: the control token minted for THIS upload — pass it on the
   * `pcUploadFile` input to get progress events and cancellation. Present
   * only when the main process confirmed the registration.
   */
  uploadToken?: string
}

/** The two observable prep stages (staged-feedback UX): the main process's
 * streamed size+digest pass, then the limit judgment. `pcUploadFile` streams
 * its own progress events through `pc:uploadProgress` (POO-385), so these
 * stages keep telling the user WHICH step is running while the engine works. */
export type AssetUploadPrepPhase = 'reading' | 'verifying'

/** A uuid-shaped control token, tolerating an environment without
 * `crypto.randomUUID` (the tests' happy-dom registry). */
function newUploadToken(): string {
  const c = globalThis.crypto as { randomUUID?: () => string } | undefined
  if (typeof c?.randomUUID === 'function') return c.randomUUID()
  return `tok-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}-${Math.random().toString(36).slice(2, 12)}`
}

/**
 * Prepares what the upload RPC needs: PATH, size, mime, integrity digest
 * (all measured in the MAIN process now) and the control token. `maxBytes`
 * is the server-advertised limit — enforced here so an oversized pick fails
 * locally with actionable copy instead of a wire rejection. `onPhase`
 * reports the stage transition so slow files show WHICH step is running.
 */
export async function prepareAssetUploadFile(
  filePath: string,
  maxBytes: number,
  options: { signal?: AbortSignal; onPhase?: (phase: AssetUploadPrepPhase) => void } = {},
): Promise<PreparedAssetUpload> {
  options.onPhase?.('reading')
  const uploadToken = newUploadToken()
  let prepared: { sizeBytes: number; mime: string; checksumSha256: string }
  try {
    prepared = await window.electronAPI.pcPrepareUpload({ filePath, uploadToken })
  } catch (cause) {
    throw new AssetUploadPrepError('read_failed', cause)
  }
  if (options.signal?.aborted) {
    void window.electronAPI.pcCancelUpload({ uploadToken }).catch(() => {})
    throw new AssetUploadPrepError('read_failed')
  }
  if (prepared.sizeBytes <= 0 || prepared.sizeBytes > maxBytes) {
    // The measured size is final — the ceiling judgment stays the
    // renderer's, with the same interpolated limit copy as before. The
    // prepared control is dropped best-effort so nothing lingers
    // main-process side for a file that will never upload.
    void window.electronAPI.pcCancelUpload({ uploadToken }).catch(() => {})
    throw new AssetUploadPrepError('too_large', undefined, maxBytes)
  }

  options.onPhase?.('verifying')

  const name = basenameOfPath(filePath)
  return {
    filePath,
    name,
    sizeBytes: prepared.sizeBytes,
    mime: mimeFromName(name),
    digestSha256: prepared.checksumSha256,
    uploadToken,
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
