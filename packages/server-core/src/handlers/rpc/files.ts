import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  readdir,
  stat,
  unlink,
} from 'fs/promises'
import { constants as fsConstants, existsSync } from 'fs'
import {
  isAbsolute,
  join,
  resolve,
  dirname,
  parse as parsePath,
  relative,
  sep,
  basename,
} from 'path'
import { homedir, tmpdir } from 'os'
import { validatePathFormat } from '../../utils/path-validation'
import { createHash, randomUUID } from 'crypto'
import {
  RPC_CHANNELS,
  type FileAttachment,
  type DirectoryListingResult,
  type DescribeAttachmentRequest,
  type DescribeAttachmentResult,
  type SessionEvent,
  type StoreAttachmentByPathInput,
} from '@polo-ai/shared/protocol'
import type { StoredAttachment } from '@polo-ai/core/types'
import { readFileAttachment, getFileType, getMimeType, validateImageForClaudeAPI, IMAGE_LIMITS, IMAGE_TRANSCODE_UNSUPPORTED, LEGACY_OFFICE_CONVERT_LIMITS, type ConvertLegacyOfficeResult, type ExtractDocumentTextResult } from '@polo-ai/shared/utils'
import { validateSessionId } from '@polo-ai/shared/sessions'
import { pathlessDiagSummary, writeDiagEvent } from '@polo-ai/shared/diagnostics'
import { resizeImageForAPI, inspectImageBuffer } from '@polo-ai/server-core/services'
import type { PlatformServices } from '../../runtime/platform'
import { CONFIG_DIR } from '@polo-ai/shared/config/paths'
import { sanitizeFilename, validateFilePath, getWorkspaceAllowedDirs, realpathDirs } from '@polo-ai/server-core/handlers'
import {
  convertLegacyOfficeFile,
  legacyExtensionKind,
} from './legacy-office-converter'
import { resolveBranchSessionFileFallback } from '../../sessions/branch-session-files'
import type { RpcServer } from '@polo-ai/server-core/transport'
import type { HandlerDeps } from '../handler-deps'
import { pushTyped, requestClientOpenFileDialog } from '@polo-ai/server-core/transport'
import type { SessionStorage } from '@polo-ai/shared/sessions'
// POO-376: the conversion runner moved VERBATIM to ./document-text-runner so
// the project file line tools' facade can share the exact pipeline (one
// worker lifecycle, one process-wide serial queue). The names below are
// re-exported for this module's existing tests and callers.
import {
  convertDocumentTextInWorker,
  documentTextWorkerFactory,
  enqueueDocumentTextConversion,
  EXTRACT_DOCUMENT_TEXT_LIMITS,
  type DocumentTextWorkerHandle,
  type LocalDocumentTextResult,
} from './document-text-runner'

export { convertDocumentTextInWorker, documentTextWorkerFactory, enqueueDocumentTextConversion, EXTRACT_DOCUMENT_TEXT_LIMITS }

/** POO-487 review D2: the raw-binary read's size guard (stat-before-read).
 * Generous enough for any real document the viewers open (the 100 MB text
 * extractor bound), tight enough that a picked-at-random multi-GB file can
 * never stream into memory. */
export const READ_BINARY_MAX_BYTES = 100 * 1024 * 1024
export type { DocumentTextWorkerHandle, LocalDocumentTextResult }

export const HANDLED_CHANNELS = [
  RPC_CHANNELS.file.READ,
  RPC_CHANNELS.file.READ_DATA_URL,
  RPC_CHANNELS.file.READ_PREVIEW_DATA_URL,
  RPC_CHANNELS.file.READ_BINARY,
  RPC_CHANNELS.file.EXTRACT_DOCUMENT_TEXT,
  RPC_CHANNELS.file.CONVERT_LEGACY_OFFICE,
  RPC_CHANNELS.file.OPEN_DIALOG,
  RPC_CHANNELS.file.READ_ATTACHMENT,
  RPC_CHANNELS.file.READ_USER_ATTACHMENT,
  RPC_CHANNELS.file.STORE_ATTACHMENT,
  RPC_CHANNELS.file.GENERATE_THUMBNAIL,
  RPC_CHANNELS.file.DESCRIBE_ATTACHMENT,
  RPC_CHANNELS.file.STORE_ATTACHMENT_BY_PATH,
  RPC_CHANNELS.fs.SEARCH,
  RPC_CHANNELS.fs.LIST_DIRECTORY,
] as const

const PRIVATE_DIRECTORY_MODE = 0o700
const PRIVATE_FILE_MODE = 0o600

/**
 * POO-304 (D9): image formats Chromium cannot decode — `file:readDataUrl`
 * transcodes them through the platform image processor (Electron:
 * `nativeImage`; macOS decodes HEIC, Windows HEIC depends on the system HEIF
 * codec) instead of serving bytes the <img> would drop.
 */
const TRANSCODE_IMAGE_EXTENSIONS = new Set(['heic', 'heif', 'tiff', 'tif'])

/** POO-255: the STORE_ATTACHMENT phases a failure can be pinned to. Values
 * ride the diag log's `attachment_store_failed` whitelist as `stage`. */
type AttachmentStoreStage =
  | 'validate'
  | 'resolve_session'
  | 'prepare_dir'
  | 'image_process'
  | 'write_file'
  | 'office_convert'

/**
 * POO-255: map one STORE_ATTACHMENT failure onto a stable diagnostic code.
 * Pure: judged from the error's fixed message shape and the phase it was
 * thrown in — never from the attachment's name, its path or the store root.
 * Unknown shapes fall through to `unknown`.
 */
function classifyAttachmentStoreError(stage: AttachmentStoreStage, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  if (message.startsWith('Cannot attach empty file')) return 'empty_file'
  if (message.startsWith('Cannot determine workspace')) return 'no_workspace'
  if (message.startsWith('Security Error:')) return 'invalid_session_id'
  if (message.startsWith('Session storage resolver is unavailable')) return 'storage_unavailable'
  if (message.startsWith('Workspace not found')) return 'workspace_not_found'
  if (message.startsWith('Session not found')) return 'session_not_found'
  if (message.startsWith('Session storage identity mismatch')) return 'identity_mismatch'
  if (message.startsWith('Refusing ')) return 'unsafe_path'
  if (message.startsWith('Attachment corrupted: size mismatch')) return 'size_mismatch'
  if (message.startsWith('Image processing is unavailable')) return 'image_processor_unavailable'
  if (message.startsWith('Image too large') || message.startsWith('Image still too large')) return 'image_resize_failed'
  if (message.startsWith('Failed to convert')) return 'convert_failed'
  if (message.startsWith('Attachment has no content')) return 'no_content'
  if (stage === 'prepare_dir') {
    // mkdir / chmod failures carry the Node syscall; anything else in this
    // phase came from the directory setup itself.
    return (error as NodeJS.ErrnoException | undefined)?.syscall === 'chmod' ? 'chmod_failed' : 'mkdir_failed'
  }
  if (stage === 'image_process') return 'invalid_image'
  if (stage === 'write_file') return 'write_failed'
  return 'unknown'
}

/**
 * POO-413 (PERF-M2): the in-thread fallback's markitdown-js loader. The module
 * name is held in a VARIABLE on purpose: a literal would let esbuild resolve
 * (and bundle) markitdown-js back INTO the electron main bundle — the ~17 MB
 * this card removes. A mutable bundle property like the runner's
 * documentTextWorkerFactory: unit tests substitute the loader, production
 * always requires the real module (only hosts WITHOUT the worker chunk reach
 * this — standalone server / source runs; the packaged app is gated).
 */
export const officeConversionFallback = {
  loadMarkItDown: (): typeof import('markitdown-js') => {
    const moduleName = ['markitdown', '-js'].join('')
    return require(moduleName) as typeof import('markitdown-js')
  },
}

/**
 * POO-413 (PERF-M2): the ONE Office→markdown conversion BOTH attachment store
 * handlers run, through the POO-318 worker pipeline — the conversion now
 * happens on a `worker_threads` worker (the same chunk, runner and
 * process-wide serial queue `file:extract-document-text` and the project file
 * line tools use) instead of blocking the main process's event loop for the
 * whole parse.
 *
 * The result mapping is IDENTICAL to the previous in-thread
 * `new MarkItDown().convert(path)` shape:
 * - conversion text (worker `ok`) → returned to the caller, which writes it
 *   as the attachment's `.md` artifact verbatim;
 * - empty/blank text (worker `unsupported`, or an empty in-thread fallback
 *   answer) → "Conversion returned empty result", exactly the error the old
 *   code threw for a null/empty textContent;
 * - `timeout` / `failed` → an error carrying the runner's failure reason
 *   (POO-413 review M3: this conversion opts into `includeFailureReason`;
 *   the `file:extract-document-text` channel does NOT opt in and keeps its
 *   closed status set). The outer handlers keep wrapping these into the
 *   `Failed to convert "<name>" to readable format: …` chain. POO-413
 *   review (N2), what that buys in the DIAGNOSTIC record: reasons WITHOUT a
 *   path separator — worker errors, timeouts, path-free converter messages —
 *   reach `errorSummary` verbatim; markitdown's own no-converter failure
 *   carries the file path (`Cannot convert <path>. No suitable converter
 *   found.`), and the POO-255 pathless summary still scrubs that whole
 *   reason to `[omitted]` — the path never enters the diag log, and the
 *   errorCode classification is unchanged.
 *
 * Bounds inherited from the shared runner: a 20 s conversion budget (a real
 * `worker.terminate()` on expiry) and a 2 M character cap on the body. There
 * is deliberately NO size interception here: neither store handler caps the
 * attachment's bytes (only the empty check; the 5 MB IMAGE_LIMITS apply to
 * images alone), so a legal > 100 MB office attachment keeps working — it
 * just gets the executor's budget and truncation.
 */
async function convertOfficeAttachmentText(
  safePath: string,
  logger: HandlerDeps['platform']['logger'],
): Promise<string> {
  const text = await enqueueDocumentTextConversion(async () => {
    let workerScript: string | null = null
    try {
      workerScript = documentTextWorkerFactory.resolveScript()
    } catch (chunkError) {
      // Standalone-server / source-run hosts have no worker chunk beside the
      // entry (the packaged electron app always does — gated by
      // assert-production-electron-output). Convert on the CURRENT thread so
      // those hosts keep working; a synchronous parse there blocks that
      // process's loop, which is exactly what it did before POO-413.
      logger.warn(
        'Office conversion: document text worker chunk unavailable, converting in-thread:',
        chunkError instanceof Error ? chunkError.message : chunkError,
      )
    }
    if (workerScript === null) {
      const { MarkItDown } = officeConversionFallback.loadMarkItDown()
      const converted = await new MarkItDown().convert(safePath)
      return converted?.textContent ?? ''
    }
    // M3: this LOCAL consumer opts into the failure reason — unlike the
    // `file:extract-document-text` channel, the raw message is allowed to
    // reach the thrown error and through the outer wraps into the diagnostic
    // record. N2 caveat: the record's pathless summary only KEEPS reasons
    // without a path separator (worker errors, timeouts, path-free converter
    // messages); markitdown's own no-converter failure carries the file path
    // and is scrubbed to `[omitted]` as before.
    const result = await convertDocumentTextInWorker(workerScript, safePath, logger, { includeFailureReason: true })
    if (result.status === 'ok') {
      // POO-413 review (L9): the runner caps the body at its character limit;
      // the truncation is surfaced in the log so silent data loss is
      // discoverable from a support package.
      if (result.truncated) {
        logger.warn(`Office conversion: the converted text was truncated at ${EXTRACT_DOCUMENT_TEXT_LIMITS.maxChars} characters`)
      }
      return result.text
    }
    if (result.status === 'unsupported') return ''
    if (result.status === 'timeout') {
      throw new Error(result.reason ?? `Conversion timed out after ${EXTRACT_DOCUMENT_TEXT_LIMITS.timeoutMs} ms`)
    }
    throw new Error(result.reason ?? 'Conversion failed in the document-text worker')
  })
  // The empty mapping is single-sited here for BOTH paths — identical to the
  // old `if (!result || !result.textContent) throw` shape.
  if (!text) throw new Error('Conversion returned empty result')
  return text
}

/** POO-330 (D1): describeAttachment's bounded folder walk — at most this many
 * files are counted; beyond it the walk stops with `truncated: true`. Mutable
 * bundle so unit tests can shrink the cap; production always runs 10,000. */
export const DESCRIBE_FOLDER_STATS_LIMITS = {
  maxFiles: 10_000,
}

/**
 * POO-332: the containment dirs the two POO-330 attachment channels
 * (DESCRIBE_ATTACHMENT + STORE_ATTACHMENT_BY_PATH) hand to validateFilePath —
 * realpathed so BOTH entries judge a source path against the SAME
 * symlink-resolved spellings and the attach-time `allowed` verdict can never
 * drift from the send-time store verdict. validateFilePath already realpaths
 * the FILE (`realpathSync.native`) but compares it against the RAW dirs
 * (POO-304 U2 keeps that wording for its other consumers); on macOS the raw
 * base spellings hide symlink ancestors (/var → /private/var, /tmp likewise),
 * so a source under the raw `$TMPDIR` — where the acceptance fixtures root
 * (`tmpdir()/polo-ai-e2e`, journeys/skill-import.ts fixturesBaseDir) lives —
 * realpaths to `/private/var/…` and was judged outside-scope: describe
 * answered `allowed:false` and the by-path store rejected with "Access
 * denied: file path is outside allowed directories", silently dropping the
 * staged-by-position attachment from the send. The home/temp/workspace dirs
 * are passed in their REAL spellings as extra dirs (validateFilePath adds the
 * raw home/tmp itself — unchanged): its documented base set
 * 「home ∪ tmp ∪ caller dirs」 stays exactly as documented, the sensitive list
 * still runs inside validateFilePath after containment, and the function
 * itself is untouched.
 */
// POO-552 (U6/D2): exported for the send_chat_file session callback — D2's
// source boundary is "与 upload_project_files 同边界", and reusing THIS list
// is what makes the two verdicts structurally incapable of diverging.
export function attachmentFlowAllowedDirs(workspaceId: string | null | undefined): string[] {
  return realpathDirs([homedir(), tmpdir(), ...getWorkspaceAllowedDirs(workspaceId)])
}

/** POO-330 (D1): path-flow copy chunk — the source is streamed in blocks of
 * this size, never read whole into the main process (POO-318's lesson). */
const STREAM_COPY_CHUNK_BYTES = 1024 * 1024

/**
 * POO-330 (A4/D1-5): minimum interval between two `attachment_store_progress`
 * emissions for one stream copy (plan: 节流不低于 200ms). Mutable bundle so
 * unit tests can shrink the budget; production always runs 200.
 */
export const ATTACHMENT_STORE_PROGRESS_LIMITS = {
  minIntervalMs: 200,
}

/** POO-330 (A4): the throttled per-copy progress emitter contract. */
export interface AttachmentStoreProgressSink {
  onBlock: (copiedBytes: number) => void
  /** Unconditional final emission (the copy's last block / total size). */
  onDone: (copiedBytes: number) => void
}

/**
 * POO-330 (A4): build the throttled `attachment_store_progress` emitter for
 * ONE stream copy. The FIRST block goes out immediately (the composer's chip
 * appears at once), later blocks at most every
 * {@link ATTACHMENT_STORE_PROGRESS_LIMITS.minIntervalMs}, and `onDone` always
 * emits the final byte count. Returns null when the caller passed no
 * progressKey — the event is purely a UI affordance, never required.
 */
export function createAttachmentStoreProgressSink(
  progressKey: string | undefined,
  emit: (progressKey: string, copiedBytes: number) => void,
): AttachmentStoreProgressSink | null {
  if (!progressKey) return null
  let lastSentAt = Number.NEGATIVE_INFINITY
  let lastSentBytes = -1
  const maybeSend = (copiedBytes: number, force: boolean) => {
    if (copiedBytes === lastSentBytes) return
    const now = Date.now()
    if (!force && now - lastSentAt < ATTACHMENT_STORE_PROGRESS_LIMITS.minIntervalMs) return
    lastSentAt = now
    lastSentBytes = copiedBytes
    emit(progressKey, copiedBytes)
  }
  return {
    onBlock: copiedBytes => maybeSend(copiedBytes, false),
    onDone: copiedBytes => maybeSend(copiedBytes, true),
  }
}

/** The session attachment store a path-flow (or base64) store writes into. */
interface ResolvedSessionAttachmentStore {
  storage: SessionStorage
  sessionsRoot: string
  attachmentsDir: string
  isProjectSession: boolean
}

/**
 * ONE session-attachment-dir setup for both attachment store handlers
 * (POO-330 A1 extracted it from STORE_ATTACHMENT verbatim — same checks, same
 * order, same error messages so the POO-255 diag classification is unchanged):
 * caller workspace → sessionId validation → storage resolver → session identity
 * (the caller's workspace must be able to derive the session's real directory)
 * → symlink-refusing artifact-path assertions → private attachments dir.
 * `workspaceId` is the CALLER's already-resolved workspace id.
 */
async function resolveSessionAttachmentStore(
  deps: HandlerDeps,
  workspaceId: string,
  sessionId: string,
  setStage: (stage: AttachmentStoreStage) => void,
  /** POO-255: the project-session flag is decided the moment the store root
   * is known — BEFORE the identity check can throw — so a failure unwinding
   * through this helper still records it. */
  onStoreRootKnown?: (isProjectSession: boolean) => void,
): Promise<ResolvedSessionAttachmentStore> {
  // SECURITY: Validate sessionId to prevent path traversal attacks
  // This must happen before using sessionId in any file path operations
  validateSessionId(sessionId)

  const storage = deps.sessionStorage
  if (!storage) throw new Error('Session storage resolver is unavailable')
  setStage('resolve_session')
  const workspace = deps.sessionManager.getWorkspaces()
    .find(candidate => candidate.id === workspaceId)
  if (!workspace) throw new Error(`Workspace not found: ${workspaceId}`)
  const managedSessionPath = deps.sessionManager.getSessionPath(sessionId)
  if (!managedSessionPath) throw new Error(`Session not found: ${sessionId}`)
  const storeRoot = deps.sessionManager.getSessionStoreRoot(sessionId)
  onStoreRootKnown?.(storeRoot != null && storeRoot !== workspace.rootPath)
  // POO-205 C5: the session's real directory must be one the CALLER's
  // workspace can derive — the legacy root or one of its project stores.
  const sessionPath = storeRoot
    ? storage.listSessionDirCandidates(workspace.rootPath, sessionId)
      .find(candidate => resolve(candidate) === resolve(managedSessionPath))
    : undefined
  if (!storeRoot || !sessionPath) {
    throw new Error(`Session storage identity mismatch: ${sessionId}`)
  }
  // Every storage path is derived from the session's ACTUAL store root
  // (project sessions live under project-sessions/{projectId}/) — never
  // from `workspace.rootPath`, which would point them at the legacy root.
  const sessionsRoot = storage.getSessionsRoot(storeRoot)
  await assertSafeSessionArtifactPath(storage, sessionsRoot, sessionPath, false)
  setStage('prepare_dir')
  const attachmentsDir = storage.getAttachmentsPath(storeRoot, sessionId)
  await assertSafeSessionArtifactPath(storage, sessionsRoot, attachmentsDir, true)
  try {
    await mkdir(attachmentsDir, {
      recursive: false,
      mode: PRIVATE_DIRECTORY_MODE,
    })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  await assertSafeSessionArtifactPath(storage, sessionsRoot, attachmentsDir, false)
  if (process.platform !== 'win32') {
    await chmod(attachmentsDir, PRIVATE_DIRECTORY_MODE)
  }
  return {
    storage,
    sessionsRoot,
    attachmentsDir,
    isProjectSession: storeRoot !== workspace.rootPath,
  }
}

/**
 * POO-330 (D1): bounded directory walk for `file:describeAttachment` — the
 * folder's stats WITHOUT reading contents: symlinks are never followed
 * (Dirent type comes from readdir, so a symlinked child is skipped before any
 * stat), the file count stops at {@link DESCRIBE_FOLDER_STATS_LIMITS.maxFiles}
 * and reports `truncated`. Unreadable subtrees are skipped, not fatal.
 */
async function describeFolderStats(
  dirPath: string,
): Promise<{ fileCount: number; totalBytes: number; truncated: boolean }> {
  let fileCount = 0
  let totalBytes = 0
  let truncated = false
  const queue: string[] = [dirPath]
  while (queue.length > 0) {
    const current = queue.shift()!
    let entries: import('fs').Dirent[]
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      // Permissions / vanished mid-walk — skip the subtree, stay bounded.
      continue
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        queue.push(join(current, entry.name))
        continue
      }
      if (!entry.isFile()) continue
      if (fileCount >= DESCRIBE_FOLDER_STATS_LIMITS.maxFiles) {
        truncated = true
        queue.length = 0
        break
      }
      fileCount += 1
      try {
        const info = await stat(join(current, entry.name))
        totalBytes += info.size
      } catch {
        // Vanished between readdir and stat — still counted, size unknown (0).
      }
    }
  }
  return { fileCount, totalBytes, truncated }
}

/**
 * POO-330 (D1): CHUNKED + ASYNC stream copy of a local regular file into the
 * session attachment dir, with the source sha256 computed alongside. Same
 * defenses as {@link writePrivateSessionArtifact} (symlink-refusing path
 * assertions, O_EXCL|O_NOFOLLOW creation, private file mode, unlink-on-error)
 * but the bytes flow in {@link STREAM_COPY_CHUNK_BYTES} blocks — the main
 * process never holds the whole file (POO-318's stall lesson).
 */
async function streamCopyIntoSessionArtifact(
  storage: SessionStorage,
  sessionsRoot: string,
  destPath: string,
  sourcePath: string,
  /** POO-330 (A4): called once per copied block with the running byte total. */
  onProgress?: (copiedBytes: number) => void,
): Promise<{ sha256: string; size: number }> {
  await assertSafeSessionArtifactPath(storage, sessionsRoot, destPath, true)
  const flags = fsConstants.O_WRONLY
    | fsConstants.O_CREAT
    | fsConstants.O_EXCL
    | (fsConstants.O_NOFOLLOW ?? 0)
  const dest = await open(destPath, flags, PRIVATE_FILE_MODE)
  const source = await open(sourcePath, 'r')
  const hash = createHash('sha256')
  let size = 0
  try {
    await assertSafeSessionArtifactPath(storage, sessionsRoot, destPath, false)
    const destInfo = await dest.stat()
    if (!destInfo.isFile()) throw new Error(`Refusing non-file attachment target: ${destPath}`)
    const chunk = Buffer.alloc(STREAM_COPY_CHUNK_BYTES)
    for (;;) {
      const { bytesRead } = await source.read(chunk, 0, chunk.length, null)
      if (bytesRead === 0) break
      const block = chunk.subarray(0, bytesRead)
      hash.update(block)
      let offset = 0
      while (offset < block.length) {
        const { bytesWritten } = await dest.write(block, offset, block.length - offset)
        if (bytesWritten <= 0) throw new Error('Attachment copy stalled: destination is not accepting writes')
        offset += bytesWritten
      }
      size += bytesRead
      onProgress?.(size)
    }
    await dest.sync()
    if (process.platform !== 'win32') await chmod(destPath, PRIVATE_FILE_MODE)
  } catch (error) {
    await dest.close().catch(() => {})
    await source.close().catch(() => {})
    await assertSafeSessionArtifactPath(storage, sessionsRoot, destPath, false)
      .then(() => unlink(destPath))
      .catch(() => {})
    throw error
  }
  const result = { sha256: hash.digest('hex'), size }
  await dest.close()
  await source.close()
  return result
}

/**
 * ONE image validation + resize pipeline for both attachment store handlers
 * (POO-330 A1 extracted it from STORE_ATTACHMENT verbatim — same checks, same
 * order, same error messages). Only called for images: this is the ONE place
 * attachment bytes are held in memory, bounded by the same IMAGE_LIMITS the
 * base64 flow always enforced. Returns the model-facing buffer and whether a
 * resize happened — the CALLER decides where each version lands on disk.
 */
async function processImageForAttachment(
  decoded: Buffer,
  mimeType: string,
  originalSize: number,
  platform: PlatformServices,
): Promise<{ buffer: Buffer; wasResized: boolean }> {
  const log = platform.logger
  const imageInspection = await inspectImageBuffer(decoded, platform.imageProcessor)
  const imageSize = imageInspection.status === 'ok'
    ? { width: imageInspection.width, height: imageInspection.height }
    : null

  // Determine if we should resize
  let shouldResize = false
  let targetSize: { width: number; height: number } | undefined

  if (imageInspection.status === 'processor_unavailable') {
    log.warn('Image processing unavailable while validating attachment:', imageInspection.error?.message ?? 'unknown error')
    if (decoded.length > IMAGE_LIMITS.MAX_SIZE) {
      throw new Error('Image processing is unavailable, so oversized images cannot be validated or resized automatically. Please attach a smaller image.')
    }
  } else if (imageInspection.status === 'invalid_image') {
    throw new Error(imageInspection.error?.message || 'Invalid or unsupported image file')
  } else {
    // Validate image for Claude API
    const validation = validateImageForClaudeAPI(decoded.length, imageSize!.width, imageSize!.height)

    shouldResize = validation.needsResize ?? false
    targetSize = validation.suggestedSize

    if (!validation.valid && validation.errorCode === 'dimension_exceeded') {
      // Image exceeds 8000px limit - calculate resize to fit within limits
      const maxDim = IMAGE_LIMITS.MAX_DIMENSION
      const scale = Math.min(maxDim / imageSize!.width, maxDim / imageSize!.height)
      targetSize = {
        width: Math.floor(imageSize!.width * scale),
        height: Math.floor(imageSize!.height * scale),
      }
      shouldResize = true
      log.info(`Image exceeds ${maxDim}px limit (${imageSize!.width}x${imageSize!.height}), will resize to ${targetSize.width}x${targetSize.height}`)
    } else if (!validation.valid && validation.errorCode === 'size_exceeded') {
      // File >5MB — try resize+compress instead of rejecting
      shouldResize = true
      log.info(`Image exceeds 5MB (${(decoded.length / 1024 / 1024).toFixed(1)}MB), will attempt resize`)
    } else if (!validation.valid) {
      throw new Error(validation.error)
    }
  }

  if (!shouldResize) return { buffer: decoded, wasResized: false }

  const isPhoto = mimeType === 'image/jpeg'

  if (targetSize) {
    // Dimension-exceeded: resize to specific target dimensions
    log.info(`Resizing image from ${imageSize!.width}x${imageSize!.height} to ${targetSize.width}x${targetSize.height}`)
    try {
      let resized: Buffer = await platform.imageProcessor.process(decoded, {
        resize: { width: targetSize.width, height: targetSize.height },
        format: isPhoto ? 'jpeg' : 'png',
        quality: isPhoto ? IMAGE_LIMITS.JPEG_QUALITY_HIGH : undefined,
      })

      // Re-validate final size after resize
      if (resized.length > IMAGE_LIMITS.MAX_SIZE) {
        resized = await platform.imageProcessor.process(resized, { format: 'jpeg', quality: IMAGE_LIMITS.JPEG_QUALITY_FALLBACK })
        if (resized.length > IMAGE_LIMITS.MAX_SIZE) {
          throw new Error(`Image still too large after resize (${(resized.length / 1024 / 1024).toFixed(1)}MB). Please use a smaller image.`)
        }
      }
      log.info(`Image resized: ${originalSize} -> ${resized.length} bytes (${Math.round((1 - resized.length / originalSize) * 100)}% reduction)`)
      return { buffer: resized, wasResized: true }
    } catch (resizeError) {
      log.error('Image resize failed:', resizeError)
      const reason = resizeError instanceof Error ? resizeError.message : String(resizeError)
      throw new Error(`Image too large (${imageSize!.width}x${imageSize!.height}) and automatic resize failed: ${reason}. Please manually resize it before attaching.`)
    }
  }

  // Size-exceeded or optimal resize — use shared utility for full pipeline
  const result = await resizeImageForAPI(decoded, { isPhoto })
  if (!result) {
    throw new Error(`Image too large (${(decoded.length / 1024 / 1024).toFixed(1)}MB) and could not be compressed enough. Please use a smaller image.`)
  }
  log.info(`Image resized: ${originalSize} -> ${result.buffer.length} bytes (${Math.round((1 - result.buffer.length / originalSize) * 100)}% reduction)`)
  return { buffer: result.buffer, wasResized: true }
}

async function assertSafeSessionArtifactPath(
  storage: SessionStorage,
  sessionsRoot: string,
  path: string,
  allowMissing: boolean,
): Promise<void> {
  storage.assertSafeFilePath?.(path, allowMissing)
  const normalizedRoot = resolve(sessionsRoot)
  const normalizedPath = resolve(path)
  const fromRoot = relative(normalizedRoot, normalizedPath)
  if (
    fromRoot === '..'
    || fromRoot.startsWith(`..${sep}`)
    || isAbsolute(fromRoot)
  ) {
    throw new Error(`Refusing attachment path outside session storage: ${path}`)
  }

  const rootInfo = await lstat(normalizedRoot)
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    throw new Error(`Refusing unsafe sessions root: ${normalizedRoot}`)
  }
  const canonicalRoot = await realpath(normalizedRoot)
  let current = normalizedRoot
  for (const segment of fromRoot ? fromRoot.split(sep) : []) {
    current = join(current, segment)
    let info
    try {
      info = await lstat(current)
    } catch (error) {
      if (allowMissing && (error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    if (info.isSymbolicLink()) {
      throw new Error(`Refusing symlink in attachment storage: ${current}`)
    }
    const canonical = await realpath(current)
    const canonicalRelative = relative(canonicalRoot, canonical)
    if (
      canonicalRelative === '..'
      || canonicalRelative.startsWith(`..${sep}`)
      || isAbsolute(canonicalRelative)
    ) {
      throw new Error(`Refusing attachment path outside canonical storage: ${current}`)
    }
  }
}

async function writePrivateSessionArtifact(
  storage: SessionStorage,
  sessionsRoot: string,
  path: string,
  content: string | Uint8Array,
): Promise<void> {
  await assertSafeSessionArtifactPath(storage, sessionsRoot, path, true)
  const flags = fsConstants.O_WRONLY
    | fsConstants.O_CREAT
    | fsConstants.O_EXCL
    | (fsConstants.O_NOFOLLOW ?? 0)
  const handle = await open(path, flags, PRIVATE_FILE_MODE)
  try {
    await assertSafeSessionArtifactPath(storage, sessionsRoot, path, false)
    const info = await handle.stat()
    if (!info.isFile()) throw new Error(`Refusing non-file attachment target: ${path}`)
    await handle.writeFile(content)
    await handle.sync()
    if (process.platform !== 'win32') await chmod(path, PRIVATE_FILE_MODE)
  } catch (error) {
    await handle.close().catch(() => {})
    await assertSafeSessionArtifactPath(storage, sessionsRoot, path, false)
      .then(() => unlink(path))
      .catch(() => {})
    throw error
  }
  await handle.close()
}

/**
 * POO-359: `validateFilePath`, plus the read-only legacy-branch fallback.
 *
 * `validateFilePath` itself does NOT fail on a missing file — the ENOENT
 * surfaces later at `readFile`. So after validation this checks existence:
 * when the path is missing AND sits inside a session content dir, the
 * ancestor chain (`branchFromSessionPath`) of a branch created before
 * POO-359 content copying may still hold the file. The fallback candidate is
 * re-run through the FULL gate (`validateFilePath`: containment, sensitive
 * list, realpath) — this widens what resolves, never what is authorized.
 */
async function validateFilePathWithBranchFallback(path: string, allowedDirs: string[]): Promise<string> {
  const safePath = await validateFilePath(path, allowedDirs)
  if (existsSync(safePath)) return safePath
  const fallback = resolveBranchSessionFileFallback(safePath, allowedDirs)
  if (!fallback) return safePath // keep the caller's original ENOENT behavior
  return validateFilePath(fallback, allowedDirs)
}

/**
 * POO-552 (U3): the desktop path-flow attachment store, extracted VERBATIM
 * from the `file:storeAttachmentByPath` handler so the chat-ingest path
 * (`ingestInboundChatAttachment`) reuses the exact same pipeline — same
 * session-dir defenses, same image pipeline, same Office conversion, same
 * POO-255 diagnostic record. `workspaceId` may be null/undefined: the
 * caller-resolved value the desktop handler used to derive mid-function; the
 * 'Cannot determine workspace' rejection keeps its original position AFTER
 * the source-path shape check.
 */
export async function storeAttachmentFromPath(
  deps: HandlerDeps,
  workspaceId: string | null | undefined,
  sessionId: string,
  input: StoreAttachmentByPathInput,
  options?: { emitProgress?: (event: SessionEvent) => void },
): Promise<StoredAttachment> {
  // Track files we've written for cleanup on error — same pattern as STORE_ATTACHMENT
  const filesToCleanup: string[] = []
  let stage: AttachmentStoreStage = 'validate'
  let isProjectSession = false

  try {
    if (!input || typeof input.sourcePath !== 'string' || !input.sourcePath) {
      throw new Error('Cannot attach without a source path')
    }

    // Get workspace slug from the calling window (caller-resolved since U3)
    if (!workspaceId) {
      throw new Error('Cannot determine workspace for attachment storage')
    }

    // Path validation FIRST (allowed dirs + sensitive list), then the
    // regular-file check — a directory or special file is never a source.
    // POO-332: attachmentFlowAllowedDirs, the same realpathed wording as
    // DESCRIBE_ATTACHMENT — the attach-time `allowed` verdict and the
    // send-time store verdict must be incapable of disagreeing (a
    // staged-by-position attachment the store rejects is unrecoverable for
    // the renderer: it never received the bytes). Untouched:
    // validateFilePath itself, its check order and the sensitive list.
    stage = 'validate'
    const sourcePath = await validateFilePath(input.sourcePath, attachmentFlowAllowedDirs(workspaceId))
    const sourceInfo = await stat(sourcePath)
    if (!sourceInfo.isFile()) {
      throw new Error('Refusing non-file attachment source')
    }
    if (sourceInfo.size === 0) {
      throw new Error('Cannot attach empty file')
    }

    stage = 'resolve_session'
    const resolved = await resolveSessionAttachmentStore(
      deps,
      workspaceId,
      sessionId,
      s => { stage = s },
      flag => { isProjectSession = flag },
    )
    const { storage, sessionsRoot, attachmentsDir } = resolved

    // Generate unique ID for this attachment
    const id = randomUUID()
    const safeName = sanitizeFilename(input.name)
    const storedPath = join(attachmentsDir, `${id}_${safeName}`)

    let wasResized = false
    let finalSize: number
    let contentSha256: string | undefined
    let originalPath: string | undefined

    if (input.type === 'image') {
      // Images only: the ORIGINAL bytes are read into memory for the current
      // validation + resize pipeline (bounded by the same IMAGE_LIMITS the
      // base64 flow always enforced); the sha256 of those bytes is the
      // attachment's ground-truth content hash.
      stage = 'image_process'
      const original = await readFile(sourcePath)
      contentSha256 = createHash('sha256').update(original).digest('hex')
      const processed = await processImageForAttachment(original, input.mimeType, sourceInfo.size, deps.platform)
      wasResized = processed.wasResized
      finalSize = processed.buffer.length

      stage = 'write_file'
      await writePrivateSessionArtifact(storage, sessionsRoot, storedPath, processed.buffer)
      filesToCleanup.push(storedPath)
      if (wasResized) {
        // The model-facing (resized) version occupies storedPath; keep the
        // untouched original beside it and hand its path back.
        originalPath = join(attachmentsDir, `${id}_original_${safeName}`)
        await writePrivateSessionArtifact(storage, sessionsRoot, originalPath, original)
        filesToCleanup.push(originalPath)
      }
    } else {
      stage = 'write_file'
      // POO-330 (A4): throttled per-block progress for the composer's
      // storing chip — first block immediate, then ≥200 ms apart, one
      // completion emission after the copy. Client-targeted (the invoking
      // renderer is the one showing the chip); transient, never persisted.
      // Images take the in-memory branch above and skip progress events —
      // their copy is bounded by the same IMAGE_LIMITS the base64 flow
      // always enforced.
      const progressSink = createAttachmentStoreProgressSink(input.progressKey, (key, copiedBytes) => {
        options?.emitProgress?.({
          type: 'attachment_store_progress',
          sessionId,
          progressKey: key,
          copiedBytes,
          totalBytes: sourceInfo.size,
        } satisfies SessionEvent)
      })
      const copied = await streamCopyIntoSessionArtifact(
        storage,
        sessionsRoot,
        storedPath,
        sourcePath,
        progressSink ? bytes => progressSink.onBlock(bytes) : undefined,
      )
      progressSink?.onDone(copied.size)
      filesToCleanup.push(storedPath)
      finalSize = copied.size
      contentSha256 = copied.sha256
    }

    // Thumbnail — IMAGES ONLY in the path flow (PDFs/Office get the icon fallback)
    let thumbnailPath: string | undefined
    let thumbnailBase64: string | undefined
    if (input.type === 'image') {
      const thumbPath = join(attachmentsDir, `${id}_thumb.png`)
      try {
        const pngBuffer = await deps.platform.imageProcessor.process(storedPath, {
          resize: { width: 200, height: 200 },
          format: 'png',
        })
        await writePrivateSessionArtifact(storage, sessionsRoot, thumbPath, pngBuffer)
        thumbnailPath = thumbPath
        thumbnailBase64 = pngBuffer.toString('base64')
        filesToCleanup.push(thumbPath)
      } catch (thumbError) {
        // Thumbnail generation failed (corrupt image) — icon fallback
        deps.platform.logger.info('Thumbnail generation failed (using fallback):', thumbError instanceof Error ? thumbError.message : thumbError)
      }
    }

    // Convert Office files to markdown FROM THE STORED COPY (D1-3) —
    // Claude can't read raw Office binary.
    // POO-413 (PERF-M2): the conversion runs on the document-text worker now
    // (convertOfficeAttachmentText); the mapping, the written markdown and
    // every message here are unchanged.
    let markdownPath: string | undefined
    if (input.type === 'office') {
      stage = 'office_convert'
      const mdFileName = `${id}_${safeName}.md`
      const mdPath = join(attachmentsDir, mdFileName)
      try {
        const markdown = await convertOfficeAttachmentText(storedPath, deps.platform.logger)
        await writePrivateSessionArtifact(storage, sessionsRoot, mdPath, markdown)
        markdownPath = mdPath
        filesToCleanup.push(mdPath)
        deps.platform.logger.info(`Converted Office file to markdown: ${mdPath}`)
      } catch (convertError) {
        // Conversion failed - throw so user knows the file can't be processed
        const errorMsg = convertError instanceof Error ? convertError.message : String(convertError)
        deps.platform.logger.error('Office to markdown conversion failed:', errorMsg)
        throw new Error(`Failed to convert "${input.name}" to readable format: ${errorMsg}`)
    }
    }

    // Return StoredAttachment metadata + the path-flow extras.
    // NOTE (D1-3): NO resizedBase64 — resized bytes stay on the server side.
    return {
      id,
      type: input.type,
      name: input.name,
      mimeType: input.mimeType,
      size: finalSize,
      originalSize: wasResized ? sourceInfo.size : undefined,
      storedPath,
      thumbnailPath,
      thumbnailBase64,
      markdownPath,
      wasResized,
      originalPath,
      contentSha256,
    }
  } catch (error) {
    // Clean up any files we've written before the error
    if (filesToCleanup.length > 0) {
      deps.platform.logger.info(`Cleaning up ${filesToCleanup.length} orphaned file(s) after storage error`)
      await Promise.all(filesToCleanup.map(f => unlink(f).catch(() => {})))
    }

    const message = error instanceof Error ? error.message : 'Unknown error'
    deps.platform.logger.error('storeAttachmentFromPath error:', message)
    const pathless = pathlessDiagSummary(message, error)
    let errorSummary = pathless
    if (pathless === message) {
      if (input?.name) errorSummary = errorSummary.split(input.name).join('[name]')
      if (sessionId) errorSummary = errorSummary.split(sessionId).join('[session]')
      if (workspaceId) errorSummary = errorSummary.split(workspaceId).join('[workspace]')
    }
    writeDiagEvent({
      event: 'attachment_store_failed',
      stage,
      errorCode: classifyAttachmentStoreError(stage, error),
      errorSummary,
      isProjectSession,
      attachmentType: input?.type,
    })
    throw new Error(`Failed to store attachment: ${message}`)
  }
}

export function registerFilesHandlers(server: RpcServer, deps: HandlerDeps): void {
  // Read a file (with path validation to prevent traversal attacks)
  server.handle(RPC_CHANNELS.file.READ, async (ctx, path: string) => {
    try {
      const workspaceId = ctx.workspaceId ?? deps.windowManager?.getWorkspaceForWindow(ctx.webContentsId!)
      const safePath = await validateFilePathWithBranchFallback(path, getWorkspaceAllowedDirs(workspaceId))
      const content = await readFile(safePath, 'utf-8')
      return content
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      // ENOENT is expected for optional config files (e.g. automations.json)
      if (error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT') {
        deps.platform.logger.debug('readFile: file not found:', path)
      } else {
        deps.platform.logger.error('readFile error:', path, message)
      }
      throw new Error(`Failed to read file: ${message}`)
    }
  })

  // Read an image file as a data URL for in-app image preview overlays.
  // Returns data:{mime};base64,{content} — used by ImagePreviewOverlay and markdown image blocks.
  server.handle(RPC_CHANNELS.file.READ_DATA_URL, async (ctx, path: string) => {
    try {
      const workspaceId = ctx.workspaceId ?? deps.windowManager?.getWorkspaceForWindow(ctx.webContentsId!)
      const safePath = await validateFilePathWithBranchFallback(path, getWorkspaceAllowedDirs(workspaceId))
      const ext = safePath.split('.').pop()?.toLowerCase() ?? ''

      // POO-304 (D9): no Chromium codec for these — transcode to a JPEG the
      // page can display (capped at 4096², "inside" keeps the aspect). Decode
      // failure (device codec missing / corrupt file) surfaces as the CODED
      // error; the renderer shows the localized unsupported face and the raw
      // message stays in the log.
      if (TRANSCODE_IMAGE_EXTENSIONS.has(ext)) {
        try {
          const jpeg = await deps.platform.imageProcessor.process(safePath, {
            resize: { width: 4096, height: 4096 },
            fit: 'inside',
            format: 'jpeg',
            quality: 90,
          })
          return `data:image/jpeg;base64,${jpeg.toString('base64')}`
        } catch (transcodeError) {
          deps.platform.logger.warn(
            `readDataUrl: cannot transcode ${ext} on this device:`,
            transcodeError instanceof Error ? transcodeError.message : transcodeError,
          )
          throw new Error(IMAGE_TRANSCODE_UNSUPPORTED)
        }
      }

      const buffer = await readFile(safePath)

      // Map previewable image extensions to MIME types.
      // (HEIC/HEIF/TIFF never reach this map — they transcode above.)
      const mimeMap: Record<string, string> = {
        png: 'image/png',
        jpg: 'image/jpeg',
        jpeg: 'image/jpeg',
        gif: 'image/gif',
        webp: 'image/webp',
        svg: 'image/svg+xml',
        bmp: 'image/bmp',
        ico: 'image/x-icon',
        avif: 'image/avif',
      }
      const mime = mimeMap[ext] || 'application/octet-stream'
      const base64 = buffer.toString('base64')
      return `data:${mime};base64,${base64}`
    } catch (error) {
      // The coded unsupported error IS the interface contract — rethrow it
      // verbatim so the renderer can map it onto the localized face.
      if (error instanceof Error && error.message === IMAGE_TRANSCODE_UNSUPPORTED) throw error
      const message = error instanceof Error ? error.message : 'Unknown error'
      deps.platform.logger.error('readFileDataUrl error:', message)
      throw new Error(`Failed to read file as data URL: ${message}`)
    }
  })

  // Read an image file as a small preview data URL for lightweight thumbnail rendering.
  // Returns a PNG data URL resized to fit within maxSize×maxSize.
  server.handle(RPC_CHANNELS.file.READ_PREVIEW_DATA_URL, async (ctx, path: string, maxSize = 64) => {
    try {
      const workspaceId = ctx.workspaceId ?? deps.windowManager?.getWorkspaceForWindow(ctx.webContentsId!)
      const safePath = await validateFilePathWithBranchFallback(path, getWorkspaceAllowedDirs(workspaceId))
      const size = Number.isFinite(maxSize) ? Math.max(16, Math.min(256, Math.floor(maxSize))) : 64
      const preview = await deps.platform.imageProcessor.process(safePath, {
        resize: { width: size, height: size },
        fit: 'inside',
        format: 'png',
      })
      return `data:image/png;base64,${preview.toString('base64')}`
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      deps.platform.logger.error('readFilePreviewDataUrl error:', message)
      throw new Error(`Failed to read file preview: ${message}`)
    }
  })

  // Read a file as raw binary (Uint8Array) for react-pdf.
  // The WS transport codec preserves Uint8Array payloads over JSON envelopes.
  // POO-487 review D2: STAT before the read — a directory pick, a vanished
  // file or an oversized payload fails FAST with a closed error instead of
  // streaming an unbounded read into memory (the avatar picker renders the
  // failure as its own localized read-error copy, never "save failed").
  server.handle(RPC_CHANNELS.file.READ_BINARY, async (ctx, path: string) => {
    try {
      const workspaceId = ctx.workspaceId ?? deps.windowManager?.getWorkspaceForWindow(ctx.webContentsId!)
      const safePath = await validateFilePathWithBranchFallback(path, getWorkspaceAllowedDirs(workspaceId))
      const info = await stat(safePath)
      if (!info.isFile()) throw new Error('not a regular file')
      if (info.size > READ_BINARY_MAX_BYTES) {
        throw new Error(`file exceeds ${READ_BINARY_MAX_BYTES} bytes`)
      }
      const buffer = await readFile(safePath)
      // Return as Uint8Array (serializes to ArrayBuffer over IPC)
      return new Uint8Array(buffer)
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      deps.platform.logger.error('readFileBinary error:', message)
      throw new Error(`Failed to read file as binary: ${message}`)
    }
  })

  // POO-304 (D8 / rule 11): the Office preview's TEXT VERSION — the ONE new
  // channel this card adds. The renderer's fallback chain calls it when a
  // document render fails (or an .xlsx is over the library's 25 MiB). Bounds
  // mirror the Plan: validateFilePath first, then a 100 MB size cap, a 20 s
  // conversion budget and a 2 M character cap on the body; the raw converter
  // error NEVER crosses the wire — only the closed status set does.
  server.handle(RPC_CHANNELS.file.EXTRACT_DOCUMENT_TEXT, async (ctx, path: string): Promise<ExtractDocumentTextResult> => {
    const workspaceId = ctx.workspaceId ?? deps.windowManager?.getWorkspaceForWindow(ctx.webContentsId!)
    let safePath: string
    try {
      safePath = await validateFilePathWithBranchFallback(path, getWorkspaceAllowedDirs(workspaceId))
    } catch (validationError) {
      deps.platform.logger.warn(
        'extractDocumentText: path validation refused:',
        path,
        validationError instanceof Error ? validationError.message : validationError,
      )
      return { status: 'failed' }
    }

    const info = await stat(safePath).catch(() => null)
    if (!info || !info.isFile()) return { status: 'failed' }
    if (info.size > EXTRACT_DOCUMENT_TEXT_LIMITS.maxBytes) {
      deps.platform.logger.warn(`extractDocumentText: file exceeds ${EXTRACT_DOCUMENT_TEXT_LIMITS.maxBytes} bytes:`, path)
      return { status: 'failed' }
    }

    // One conversion at a time (see enqueueDocumentTextConversion) against a
    // wall-clock budget. POO-318: the conversion runs in a worker_threads
    // worker — the synchronous xlsx parse blocks the WORKER's loop now, and
    // budget expiry calls worker.terminate() (its 'exit' event is observed
    // before this handler resolves). The renderer still only ever sees the
    // closed status set; the raw converter error text goes to this log only.
    try {
      return await enqueueDocumentTextConversion(async () => {
        const workerScript = documentTextWorkerFactory.resolveScript()
        return await convertDocumentTextInWorker(workerScript, safePath, deps.platform.logger)
      })
    } catch (workerError) {
      // resolveScript's explicit chunk-missing error, a worker construction
      // failure, or an abnormal exit — all map to 'failed'. There is
      // deliberately NO in-process fallback: the point of POO-318 is to keep
      // heavy parses off the main loop.
      deps.platform.logger.error(
        'extractDocumentText failed:',
        workerError instanceof Error ? workerError.message : workerError,
      )
      return { status: 'failed' }
    }
  })

  // POO-449 (U10 / UEV-12): legacy Office (.doc/.xls/.ppt) → modern format,
  // so the existing viewers can open what they cannot render. Bounds mirror
  // the text extractor: validateFilePath first, then the 100 MB source cap
  // and the 20 s budget; the SOURCE file is only ever read, and the product
  // lands under the host-injected app-data root under an idempotent
  // sha-prefixed name — the renderer never names an output path. Same
  // discipline as EXTRACT_DOCUMENT_TEXT: one conversion at a time through
  // the process-wide serial queue, and only the closed status set crosses
  // the wire.
  server.handle(RPC_CHANNELS.file.CONVERT_LEGACY_OFFICE, async (ctx, path: string): Promise<ConvertLegacyOfficeResult> => {
    const workspaceId = ctx.workspaceId ?? deps.windowManager?.getWorkspaceForWindow(ctx.webContentsId!)
    if (!legacyExtensionKind(path)) return { status: 'unsupported' }

    let safePath: string
    try {
      safePath = await validateFilePathWithBranchFallback(path, getWorkspaceAllowedDirs(workspaceId))
    } catch (validationError) {
      deps.platform.logger.warn(
        'convertLegacyOffice: path validation refused:',
        path,
        validationError instanceof Error ? validationError.message : validationError,
      )
      return { status: 'failed' }
    }

    const info = await stat(safePath).catch(() => null)
    if (!info || !info.isFile()) return { status: 'failed' }
    if (info.size > LEGACY_OFFICE_CONVERT_LIMITS.maxBytes) {
      deps.platform.logger.warn(`convertLegacyOffice: file exceeds ${LEGACY_OFFICE_CONVERT_LIMITS.maxBytes} bytes:`, path)
      return { status: 'too-large' }
    }

    // The product directory: the desktop host injects its userData dir;
    // headless hosts and tests fall back to CONFIG_DIR (repo convention).
    const configDir = process.env.POLO_AI_CONFIG_DIR || CONFIG_DIR
    const outputDir = deps.legacyOfficeConvertedRoot ?? join(configDir, 'legacy-office-converted')

    try {
      return await enqueueDocumentTextConversion(async () => {
        const kind = legacyExtensionKind(safePath)
        if (!kind) return { status: 'unsupported' }
        // Review P3-9: the sha256 is computed ONCE inside the converter (the
        // idempotency key) — the previous pre-log hash streamed the whole
        // source a second time. The log names the OUTCOME instead.
        const result = await convertLegacyOfficeFile({
          sourcePath: safePath,
          outputDir,
          logger: deps.platform.logger,
        })
        if (result.status === 'ok') {
          deps.platform.logger.info(`convertLegacyOffice: ${kind} → ${result.path}`)
        }
        return result
      })
    } catch (conversionError) {
      deps.platform.logger.error(
        'convertLegacyOffice failed:',
        conversionError instanceof Error ? conversionError.message : conversionError,
      )
      return { status: 'failed' }
    }
  })

  // Open native file dialog for selecting files to attach (routed to client).
  // POO-487 review D2: the avatar picker passes { scope: 'avatar-image' } —
  // SINGLE selection, image formats only — so the system box cannot offer
  // multi-picks or non-image files for the avatar at all. No argument (the
  // attachment flow) keeps the historic all-files multi-select behavior.
  server.handle(RPC_CHANNELS.file.OPEN_DIALOG, async (ctx, options?: { scope?: 'avatar-image' }) => {
    const avatarScope = options?.scope === 'avatar-image'
    const result = await requestClientOpenFileDialog(server, ctx.clientId, avatarScope
      ? {
          properties: ['openFile'],
          filters: [
            { name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp'] },
          ],
        }
      : {
          properties: ['openFile', 'multiSelections'],
          filters: [
            // Allow all files by default - the agent can figure out how to handle them
            { name: 'All Files', extensions: ['*'] },
            { name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico', 'avif'] },
            { name: 'Documents', extensions: ['pdf', 'docx', 'xlsx', 'pptx', 'doc', 'xls', 'ppt', 'txt', 'md', 'rtf'] },
            { name: 'Code', extensions: ['js', 'ts', 'tsx', 'jsx', 'py', 'json', 'css', 'html', 'xml', 'yaml', 'yml', 'sh', 'sql', 'go', 'rs', 'rb', 'php', 'java', 'c', 'cpp', 'h', 'swift', 'kt'] },
          ],
        })
    return result.canceled ? [] : result.filePaths
  })

  // Read file and return as FileAttachment with Quick Look thumbnail
  server.handle(RPC_CHANNELS.file.READ_ATTACHMENT, async (ctx, path: string) => {
    try {
      const workspaceId = ctx.workspaceId ?? deps.windowManager?.getWorkspaceForWindow(ctx.webContentsId!)
      const safePath = await validateFilePathWithBranchFallback(path, getWorkspaceAllowedDirs(workspaceId))
      // Use shared utility that handles file type detection, encoding, etc.
      const attachment = await readFileAttachment(safePath)
      if (!attachment) return null

      // Generate thumbnail for image preview
      // Only works for image formats the processor supports — PDFs/Office files get icon fallback
      try {
        const thumbBuffer = await deps.platform.imageProcessor.process(safePath, {
          resize: { width: 200, height: 200 },
          format: 'png',
        })
        ;(attachment as { thumbnailBase64?: string }).thumbnailBase64 = thumbBuffer.toString('base64')
      } catch (thumbError) {
        // Thumbnail generation failed (non-image file or corrupt) — icon fallback
        deps.platform.logger.info('Thumbnail generation failed (using fallback):', thumbError instanceof Error ? thumbError.message : thumbError)
      }

      return attachment
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      deps.platform.logger.error('readFileAttachment error:', message)
      return null
    }
  })

  // Read a user-attached file (bypasses workspace-dir validation).
  // Used only by renderer draft hydration: the path was written to drafts.json by a
  // previous user-initiated OS-picker / Finder-drag attach, so the path implies consent.
  // NOT exposed to agent code — no equivalent MCP tool. Kept separate from readFileAttachment
  // on purpose to preserve the agent-facing read's narrow trust boundary.
  const USER_ATTACHMENT_MAX_BYTES = 50 * 1024 * 1024
  server.handle(RPC_CHANNELS.file.READ_USER_ATTACHMENT, async (_ctx, path: string) => {
    try {
      if (!path || typeof path !== 'string' || !isAbsolute(path)) return null
      const info = await stat(path).catch(() => null)
      if (!info || !info.isFile()) return null
      if (info.size > USER_ATTACHMENT_MAX_BYTES) {
        deps.platform.logger.warn(`[readUserAttachment] file exceeds ${USER_ATTACHMENT_MAX_BYTES} bytes, skipping: ${path}`)
        return null
      }
      const attachment = readFileAttachment(path)
      if (!attachment) return null
      try {
        const thumbBuffer = await deps.platform.imageProcessor.process(path, {
          resize: { width: 200, height: 200 },
          format: 'png',
        })
        ;(attachment as { thumbnailBase64?: string }).thumbnailBase64 = thumbBuffer.toString('base64')
      } catch {
        // Non-image or corrupt — icon fallback, same as readFileAttachment
      }
      return attachment
    } catch (error) {
      deps.platform.logger.error('readUserAttachment error:', error instanceof Error ? error.message : error)
      return null
    }
  })

  // Generate thumbnail from base64 data (for drag-drop files where we don't have a path)
  server.handle(RPC_CHANNELS.file.GENERATE_THUMBNAIL, async (_ctx, base64: string, _mimeType: string): Promise<string | null> => {
    try {
      const buffer = Buffer.from(base64, 'base64')
      const thumbBuffer = await deps.platform.imageProcessor.process(buffer, {
        resize: { width: 200, height: 200 },
        format: 'png',
      })
      return thumbBuffer.toString('base64')
    } catch (error) {
      deps.platform.logger.info('generateThumbnail failed:', error instanceof Error ? error.message : error)
      return null
    }
  })

  // Store an attachment to disk and generate thumbnail/markdown conversion
  // This is the core of the persistent file attachment system
  server.handle(RPC_CHANNELS.file.STORE_ATTACHMENT, async (ctx, sessionId: string, attachment: FileAttachment): Promise<StoredAttachment> => {
    // Track files we've written for cleanup on error
    const filesToCleanup: string[] = []
    // POO-255: the failure phase, the caller's workspace id and the project-
    // session flag must survive into the catch block for the structured
    // diagnostic event (`attachment_store_failed`).
    let workspaceId: string | null | undefined
    let stage: AttachmentStoreStage = 'validate'
    let isProjectSession = false

    try {
      // Reject empty files early
      if (attachment.size === 0) {
        throw new Error('Cannot attach empty file')
      }

      // Get workspace slug from the calling window
      workspaceId = ctx.workspaceId ?? deps.windowManager?.getWorkspaceForWindow(ctx.webContentsId!)
      if (!workspaceId) {
        throw new Error('Cannot determine workspace for attachment storage')
      }
      // POO-330 (A1): the session-dir setup (identity + private attachments
      // dir) is shared verbatim with the path-flow store handler; `setStage`
      // keeps the POO-255 diag phase mapping identical, and `onStoreRootKnown`
      // keeps the project-session flag recorded even when the identity check
      // throws (decided the moment the store root is known).
      const resolved = await resolveSessionAttachmentStore(
        deps,
        workspaceId,
        sessionId,
        s => { stage = s },
        flag => { isProjectSession = flag },
      )
      const { storage, sessionsRoot, attachmentsDir } = resolved

      // Generate unique ID for this attachment
      const id = randomUUID()
      const safeName = sanitizeFilename(attachment.name)
      const storedFileName = `${id}_${safeName}`
      const storedPath = join(attachmentsDir, storedFileName)

      // Track if image was resized (for return value)
      let wasResized = false
      let finalSize = attachment.size
      let resizedBase64: string | undefined

      // 1. Save the file (with image validation and resizing)
      stage = 'write_file'
      if (attachment.base64) {
        // Images, PDFs, Office files - decode from base64
        let decoded: Buffer = Buffer.from(attachment.base64, 'base64')
        // Validate decoded size matches expected (allow small variance for encoding overhead)
        if (Math.abs(decoded.length - attachment.size) > 100) {
          throw new Error(`Attachment corrupted: size mismatch (expected ${attachment.size}, got ${decoded.length})`)
        }

        stage = 'image_process'
        // For images: validate and resize if needed for Claude API compatibility
        // POO-330 (A1): the pipeline lives in processImageForAttachment, shared
        // verbatim with the path-flow store handler.
        if (attachment.type === 'image') {
          const processed = await processImageForAttachment(decoded, attachment.mimeType, attachment.size, deps.platform)
          decoded = processed.buffer
          if (processed.wasResized) {
            wasResized = true
            finalSize = decoded.length

            // Store resized base64 to return to renderer
            // This is used when sending to Claude API instead of original large base64
            resizedBase64 = decoded.toString('base64')
          }
        }

        stage = 'write_file'
        await writePrivateSessionArtifact(storage, sessionsRoot, storedPath, decoded)
        filesToCleanup.push(storedPath)
      } else if (attachment.text) {
        // Text files - save as UTF-8
        await writePrivateSessionArtifact(storage, sessionsRoot, storedPath, attachment.text)
        filesToCleanup.push(storedPath)
      } else {
        throw new Error('Attachment has no content (neither base64 nor text)')
      }

      // 2. Generate thumbnail (images only — PDFs/Office get icon fallback)
      let thumbnailPath: string | undefined
      let thumbnailBase64: string | undefined
      const thumbFileName = `${id}_thumb.png`
      const thumbPath = join(attachmentsDir, thumbFileName)
      try {
        const pngBuffer = await deps.platform.imageProcessor.process(storedPath, {
          resize: { width: 200, height: 200 },
          format: 'png',
        })
        await writePrivateSessionArtifact(storage, sessionsRoot, thumbPath, pngBuffer)
        thumbnailPath = thumbPath
        thumbnailBase64 = pngBuffer.toString('base64')
        filesToCleanup.push(thumbPath)
      } catch (thumbError) {
        // Thumbnail generation failed (non-image or corrupt) — icon fallback
        deps.platform.logger.info('Thumbnail generation failed (using fallback):', thumbError instanceof Error ? thumbError.message : thumbError)
      }

      // 3. Convert Office files to markdown (for sending to Claude)
      // This is required for Office files - Claude can't read raw Office binary
      // POO-413 (PERF-M2): the conversion runs on the document-text worker now
      // (convertOfficeAttachmentText); the mapping, the written markdown and
      // every message here are unchanged.
      let markdownPath: string | undefined
      stage = 'office_convert'
      if (attachment.type === 'office') {
        const mdFileName = `${id}_${safeName}.md`
        const mdPath = join(attachmentsDir, mdFileName)
        try {
          const markdown = await convertOfficeAttachmentText(storedPath, deps.platform.logger)
          await writePrivateSessionArtifact(storage, sessionsRoot, mdPath, markdown)
          markdownPath = mdPath
          filesToCleanup.push(mdPath)
          deps.platform.logger.info(`Converted Office file to markdown: ${mdPath}`)
        } catch (convertError) {
          // Conversion failed - throw so user knows the file can't be processed
          // Claude can't read raw Office binary, so a failed conversion = unusable file
          const errorMsg = convertError instanceof Error ? convertError.message : String(convertError)
          deps.platform.logger.error('Office to markdown conversion failed:', errorMsg)
          throw new Error(`Failed to convert "${attachment.name}" to readable format: ${errorMsg}`)
        }
      }

      // Return StoredAttachment metadata
      // Include wasResized flag so UI can show notification
      // Include resizedBase64 so renderer uses resized image for Claude API
      return {
        id,
        type: attachment.type,
        name: attachment.name,
        mimeType: attachment.mimeType,
        size: finalSize, // Use final size (may differ if resized)
        originalSize: wasResized ? attachment.size : undefined, // Track original if resized
        storedPath,
        thumbnailPath,
        thumbnailBase64,
        markdownPath,
        wasResized,
        resizedBase64, // Only set when wasResized=true, used for Claude API
      }
    } catch (error) {
      // Clean up any files we've written before the error
      if (filesToCleanup.length > 0) {
        deps.platform.logger.info(`Cleaning up ${filesToCleanup.length} orphaned file(s) after storage error`)
        await Promise.all(filesToCleanup.map(f => unlink(f).catch(() => {})))
      }

      const message = error instanceof Error ? error.message : 'Unknown error'
      deps.platform.logger.error('storeAttachment error:', message)
      // POO-255: one structured failure record — phase, code and flags only.
      // A message carrying a path separator is omitted wholesale (the stored
      // name is `<id>_<sanitized name>`, so a name the sanitizer rewrote rides
      // the path past the exact-name replacement, and roots outside the home
      // directory are untouched by the scrubbing rules); errno/syscall tokens
      // survive for triage. The success path never writes an event.
      const pathless = pathlessDiagSummary(message, error)
      let errorSummary = pathless
      if (pathless === message) {
        if (attachment?.name) errorSummary = errorSummary.split(attachment.name).join('[name]')
        if (sessionId) errorSummary = errorSummary.split(sessionId).join('[session]')
        if (workspaceId) errorSummary = errorSummary.split(workspaceId).join('[workspace]')
      }
      writeDiagEvent({
        event: 'attachment_store_failed',
        stage,
        errorCode: classifyAttachmentStoreError(stage, error),
        errorSummary,
        isProjectSession,
        attachmentType: attachment?.type,
      })
      throw new Error(`Failed to store attachment: ${message}`)
    }
  })

  // POO-330 (D1): describe a LOCAL file/folder POSITION for the renderer's
  // path-flow gate. Read-only metadata — file CONTENT never crosses; only
  // images get a small in-memory thumbnail. `allowed` mirrors
  // validateFilePath (allowed dirs ∪ not on the sensitive list); the renderer
  // falls back to the base64 flow whenever it is false.
  // POO-332: containment runs through attachmentFlowAllowedDirs — REALPATHED
  // dirs, the exact same wording as storeAttachmentByPath below — so the
  // attach-time `allowed` verdict and the send-time store verdict are
  // incapable of drifting apart on symlink-ancestor spellings (see the
  // helper's comment for the真机 E2E zip drop this closed).
  server.handle(RPC_CHANNELS.file.DESCRIBE_ATTACHMENT, async (ctx, input: DescribeAttachmentRequest): Promise<DescribeAttachmentResult> => {
    try {
      if (!input || typeof input.path !== 'string' || !isAbsolute(input.path)) {
        return { status: 'missing' }
      }
      const requestedPath = input.path
      const info = await lstat(requestedPath).catch(() => null)
      if (!info) return { status: 'missing' }
      const name = basename(requestedPath)
      const workspaceId = ctx.workspaceId ?? deps.windowManager?.getWorkspaceForWindow(ctx.webContentsId!)
      const allowed = await validateFilePath(requestedPath, attachmentFlowAllowedDirs(workspaceId))
        .then(() => true)
        .catch(() => false)

      if (info.isDirectory()) {
        if (!allowed || input.includeFolderStats === false) {
          return {
            status: 'directory',
            allowed,
            path: requestedPath,
            name,
            fileCount: 0,
            totalBytes: 0,
            truncated: false,
            statsIncluded: false,
          }
        }
        const stats = await describeFolderStats(requestedPath)
        return { status: 'directory', allowed, path: requestedPath, name, ...stats, statsIncluded: true }
      }

      // Sockets / fifos / devices are not attachable positions.
      if (!info.isFile()) return { status: 'missing' }

      const type = getFileType(requestedPath)
      const mimeType = getMimeType(requestedPath)
      let thumbnailBase64: string | undefined
      if (type === 'image') {
        // Images ONLY (D1-3) — every other type gets the renderer's icon fallback.
        try {
          const thumbBuffer = await deps.platform.imageProcessor.process(requestedPath, {
            resize: { width: 200, height: 200 },
            format: 'png',
          })
          thumbnailBase64 = thumbBuffer.toString('base64')
        } catch (thumbError) {
          deps.platform.logger.info('describeAttachment thumbnail failed (using fallback):', thumbError instanceof Error ? thumbError.message : thumbError)
        }
      }
      return {
        status: 'file',
        allowed,
        path: requestedPath,
        name,
        size: info.size,
        mimeType,
        type,
        thumbnailBase64,
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error'
      deps.platform.logger.error('describeAttachment error:', message)
      throw new Error(`Failed to describe attachment: ${message}`)
    }
  })

  // POO-330 (D1): store an attachment FROM A LOCAL PATH — the renderer never
  // reads the bytes. Same session-dir defenses as STORE_ATTACHMENT (identity
  // check, symlink-refusing artifact paths, private modes), but non-image
  // sources are CHUNKED + ASYNC stream copies with the source sha256 computed
  // alongside (`contentSha256`). Only IMAGES are read into memory (current
  // validation + resize); on resize the model-facing version occupies
  // `storedPath` and the original is kept beside it as `originalPath`. The
  // return value intentionally carries NO resizedBase64 — bytes never travel
  // back to the renderer.
  //
  // POO-552 (U3): the whole flow lives in the exported
  // {@link storeAttachmentFromPath} so the chat-ingest path
  // (sessions/inbound-chat-attachment.ts) rides the IDENTICAL pipeline; this
  // handler is now the thin RPC wrapper (workspace resolution + the
  // client-targeted progress sink).
  server.handle(RPC_CHANNELS.file.STORE_ATTACHMENT_BY_PATH, async (ctx, sessionId: string, input: StoreAttachmentByPathInput): Promise<StoredAttachment> => {
    const workspaceId = ctx.workspaceId ?? deps.windowManager?.getWorkspaceForWindow(ctx.webContentsId!)
    return storeAttachmentFromPath(deps, workspaceId, sessionId, input, {
      emitProgress: event => {
        pushTyped(server, RPC_CHANNELS.sessions.EVENT, { to: 'client', clientId: ctx.clientId }, event)
      },
    })
  })

  // Filesystem search for @ mention file selection.
  // Parallel BFS walk that skips ignored directories BEFORE entering them,
  // avoiding reading node_modules/etc. contents entirely. Uses withFileTypes
  // to get entry types without separate stat calls.
  server.handle(RPC_CHANNELS.fs.SEARCH, async (_ctx, basePath: string, query: string) => {
    deps.platform.logger.info('[FS_SEARCH] called:', basePath, query)
    const MAX_RESULTS = 50

    // Directories to never recurse into
    const SKIP_DIRS = new Set([
      'node_modules', '.git', '.svn', '.hg', 'dist', 'build',
      '.next', '.nuxt', '.cache', '__pycache__', 'vendor',
      '.idea', '.vscode', 'coverage', '.nyc_output', '.turbo', 'out',
    ])

    const lowerQuery = query.toLowerCase()
    const results: Array<{ name: string; path: string; type: 'file' | 'directory'; relativePath: string }> = []

    try {
      // BFS queue: each entry is a relative path prefix ('' for root)
      let queue = ['']

      while (queue.length > 0 && results.length < MAX_RESULTS) {
        // Process current level: read all directories in parallel
        const nextQueue: string[] = []

        const dirResults = await Promise.all(
          queue.map(async (relDir) => {
            const absDir = relDir ? join(basePath, relDir) : basePath
            try {
              return { relDir, entries: await readdir(absDir, { withFileTypes: true }) }
            } catch {
              // Skip dirs we can't read (permissions, broken symlinks, etc.)
              return { relDir, entries: [] as import('fs').Dirent[] }
            }
          })
        )

        for (const { relDir, entries } of dirResults) {
          if (results.length >= MAX_RESULTS) break

          for (const entry of entries) {
            if (results.length >= MAX_RESULTS) break

            const name = entry.name
            // Skip hidden files/dirs and ignored directories
            if (name.startsWith('.') || SKIP_DIRS.has(name)) continue

            const relativePath = relDir ? `${relDir}/${name}` : name
            const isDir = entry.isDirectory()

            // Queue subdirectories for next BFS level
            if (isDir) {
              nextQueue.push(relativePath)
            }

            // Check if name or path matches the query
            const lowerName = name.toLowerCase()
            const lowerRelative = relativePath.toLowerCase()
            if (lowerName.includes(lowerQuery) || lowerRelative.includes(lowerQuery)) {
              results.push({
                name,
                path: join(basePath, relativePath),
                type: isDir ? 'directory' : 'file',
                relativePath,
              })
            }
          }
        }

        queue = nextQueue
      }

      // Sort: directories first, then by name length (shorter = better match)
      results.sort((a, b) => {
        if (a.type !== b.type) return a.type === 'directory' ? -1 : 1
        return a.name.length - b.name.length
      })

      deps.platform.logger.info('[FS_SEARCH] returning', results.length, 'results')
      return results
    } catch (err) {
      deps.platform.logger.error('[FS_SEARCH] error:', err)
      return []
    }
  })

  // List directories in a given path (for remote directory browsing).
  // Returns only directories (not files) — this is a folder picker.
  server.handle(RPC_CHANNELS.fs.LIST_DIRECTORY, async (_ctx, dirPath: string) => {
    // Resolve ~ to server's home directory (thin clients don't know the server's home)
    if (dirPath === '~' || dirPath.startsWith('~/')) {
      dirPath = dirPath === '~' ? homedir() : join(homedir(), dirPath.slice(2))
    }

    // Reject cross-platform and relative paths before resolve() can concatenate with cwd
    const pathCheck = validatePathFormat(dirPath)
    if (!pathCheck.valid) {
      throw new Error(pathCheck.reason!)
    }

    // Normalize (collapses .. segments, trailing slashes, etc.)
    const resolved = resolve(dirPath)

    // Read entries, filter to directories
    const raw = await readdir(resolved, { withFileTypes: true })

    const entries: Array<{ name: string; path: string; isSymlink: boolean }> = []
    for (const entry of raw) {
      const fullPath = join(resolved, entry.name)
      const isSymlink = entry.isSymbolicLink()

      if (entry.isDirectory()) {
        entries.push({ name: entry.name, path: fullPath, isSymlink: false })
      } else if (isSymlink) {
        // Follow symlink — check if target is a directory
        try {
          const target = await stat(fullPath)
          if (target.isDirectory()) {
            entries.push({ name: entry.name, path: fullPath, isSymlink: true })
          }
        } catch {
          // Broken symlink — skip silently
        }
      }
    }

    // Sort alphabetically (case-insensitive), cap at 500
    entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))
    const totalEntries = entries.length
    const truncated = totalEntries > 500
    if (truncated) entries.length = 500

    // Compute parent path
    const parentPath = resolved === parsePath(resolved).root ? null : dirname(resolved)

    // Compute breadcrumbs server-side
    const breadcrumbs: Array<{ name: string; path: string }> = []
    let current = resolved
    while (true) {
      const parsed = parsePath(current)
      const name = parsed.base || parsed.root
      breadcrumbs.unshift({ name, path: current })
      if (current === parsed.root) break
      current = dirname(current)
    }

    return {
      currentPath: resolved,
      parentPath,
      breadcrumbs,
      platform: process.platform as DirectoryListingResult['platform'],
      truncated,
      totalEntries,
      entries,
    } satisfies DirectoryListingResult
  })
}
