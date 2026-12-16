import { mimeFromName } from '@polo-ai/shared/protocol'
import path from 'node:path'

import { streamFileSizeAndSha256 } from './chat-transfer-registry'

/**
 * POO-385 — the unified project-context upload engine's main-process core.
 *
 * ONE streamed size+sha256 pass over a local file (the renderer never
 * whole-reads a file to hash it), ONE cancel handle, ONE throttled progress
 * tap:
 *
 * - `pc:prepareUpload` → {@link preparePcUpload}: the streamed pass, plus a
 *   control registration when the caller supplied an `uploadToken` — the
 *   renderer picks the token (uuid), `pcUploadFile({ uploadToken })` later
 *   picks the SAME signal up, so cancel reaches the byte stream and progress
 *   events ride the token back;
 * - `pcUploadFile` → {@link attachPcUploadControl} (the throttled onProgress
 *   + the abort signal, both optional inputs `putProjectContextFile` already
 *   supports) and {@link releasePcUploadControl} when the call settles;
 * - `pc:cancelUpload` → {@link cancelPcUpload}: aborts the signal; the PUT
 *   fails and the service maps it to the stable `pc_upload_cancelled` code
 *   (POO-383's code vocabulary).
 *
 * The chunked hashing itself is POO-330/POO-370's
 * `streamFileSizeAndSha256` — imported verbatim, that file is NOT moved or
 * modified here (POO-370's territory; the import lands in the engine so the
 * merge stays one-sided).
 */

/** Minimum wall-clock distance between two pushed progress events. */
export const PC_UPLOAD_PROGRESS_MIN_INTERVAL_MS = 200

/** How long a prepared-but-never-uploaded control lingers before the sweep
 * drops it (an upload that never started must not leak its handle; the TTL
 * only bounds memory, never correctness). */
const PC_UPLOAD_CONTROL_TTL_MS = 30 * 60_000

interface PcUploadControl {
  controller: AbortController
  /** The caller-supplied sink (server.push bound to the preparing client). */
  notify: (event: { uploadToken: string; sentBytes: number; totalBytes: number }) => void
  lastSentAt: number
  createdAt: number
}

const controls = new Map<string, PcUploadControl>()

/** Test seam: wipe every control between tests (no real timer is armed —
 * the sweep runs on registration/cancel instead of a timer). */
export function resetPcUploadEngineForTests(): void {
  controls.clear()
}

/** Drops controls whose upload never came (dialog closed, renderer died).
 * Called on register/cancel — no timer to clean up. */
function sweepExpiredControls(now: number): void {
  for (const [token, control] of controls) {
    if (now - control.createdAt > PC_UPLOAD_CONTROL_TTL_MS) controls.delete(token)
  }
}

/**
 * Registers the control for `uploadToken` (idempotent per token — a second
 * prepare with the same token keeps the FIRST controller so an early cancel
 * cannot be lost) and returns the streaming prepare: size + sha256 in one
 * chunked pass (1 MiB blocks; the main process never holds the whole file),
 * mime derived from the file name (declared wins).
 */
export async function preparePcUpload(
  input: { filePath: string; mime?: string; uploadToken?: string },
  options: { notify?: (event: { uploadToken: string; sentBytes: number; totalBytes: number }) => void } = {},
): Promise<{ sizeBytes: number; mime: string; checksumSha256: string }> {
  if (input.uploadToken) {
    const now = Date.now()
    sweepExpiredControls(now)
    if (!controls.has(input.uploadToken)) {
      controls.set(input.uploadToken, {
        controller: new AbortController(),
        notify: options.notify ?? (() => {}),
        lastSentAt: 0,
        createdAt: now,
      })
    }
  }
  const name = path.basename(input.filePath)
  const mime = input.mime ?? mimeFromName(name)
  const { size, sha256 } = await streamFileSizeAndSha256(input.filePath, {
    ...(input.uploadToken ? { signal: controls.get(input.uploadToken)?.controller.signal } : {}),
  })
  return { sizeBytes: size, mime, checksumSha256: sha256 }
}

/**
 * The control a `pcUploadFile({ uploadToken })` call rides: the registered
 * abort signal (cancel reaches the byte stream) and a THROTTLED onProgress
 * (first byte-tick passes immediately, later ticks at most every
 * {@link PC_UPLOAD_PROGRESS_MIN_INTERVAL_MS} — the same discipline the chat
 * transfer's progress tap uses). `null` when no prepare registered this
 * token: the legacy no-progress/no-cancel shape, byte-for-byte.
 */
export function attachPcUploadControl(
  uploadToken: string,
  totalBytes: number,
): { onProgress: (sentBytes: number) => void; signal: AbortSignal } | null {
  const control = controls.get(uploadToken)
  if (!control) return null
  return {
    signal: control.controller.signal,
    onProgress: (sentBytes: number) => {
      const now = Date.now()
      if (now - control.lastSentAt < PC_UPLOAD_PROGRESS_MIN_INTERVAL_MS) return
      control.lastSentAt = now
      try {
        control.notify({ uploadToken, sentBytes, totalBytes })
      } catch {
        // A progress observer must never break the byte channel.
      }
    },
  }
}

/** Drops the control once the upload call settled (any outcome). A later
 * cancel under the same token then answers `{ cancelled: false }` — a benign
 * late cancel, not an error. */
export function releasePcUploadControl(uploadToken: string | undefined): void {
  if (uploadToken) controls.delete(uploadToken)
}

/**
 * `pc:cancelUpload` — aborts the in-flight control's signal. The answer
 * says whether something was actually aborted; the caller treats `false`
 * as "already settled", never as a failure.
 */
export function cancelPcUpload(uploadToken: string): { cancelled: boolean } {
  const now = Date.now()
  sweepExpiredControls(now)
  const control = controls.get(uploadToken)
  if (!control) return { cancelled: false }
  control.controller.abort()
  return { cancelled: true }
}
