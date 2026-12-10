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
import { Worker } from 'node:worker_threads'
import {
  isAbsolute,
  join,
  resolve,
  dirname,
  parse as parsePath,
  relative,
  sep,
} from 'path'
import { homedir } from 'os'
import { validatePathFormat } from '../../utils/path-validation'
import { randomUUID } from 'crypto'
import { RPC_CHANNELS, type FileAttachment, type DirectoryListingResult } from '@polo-ai/shared/protocol'
import type { StoredAttachment } from '@polo-ai/core/types'
import { readFileAttachment, validateImageForClaudeAPI, IMAGE_LIMITS, IMAGE_TRANSCODE_UNSUPPORTED, type ExtractDocumentTextResult } from '@polo-ai/shared/utils'
import { validateSessionId } from '@polo-ai/shared/sessions'
import { pathlessDiagSummary, writeDiagEvent } from '@polo-ai/shared/diagnostics'
import { resizeImageForAPI, inspectImageBuffer } from '@polo-ai/server-core/services'
import { sanitizeFilename, validateFilePath, getWorkspaceAllowedDirs } from '@polo-ai/server-core/handlers'
import { MarkItDown } from 'markitdown-js'
import type { RpcServer } from '@polo-ai/server-core/transport'
import type { HandlerDeps } from '../handler-deps'
import { requestClientOpenFileDialog } from '@polo-ai/server-core/transport'
import type { SessionStorage } from '@polo-ai/shared/sessions'
// Type-only on purpose: the VALUE side of the worker entry (and its
// markitdown-js bundle) must stay out of the main bundle — the worker is a
// separately built chunk (POO-318).
import type { DocumentTextWorkerReply, DocumentTextWorkerRequest } from './document-text-worker'

export const HANDLED_CHANNELS = [
  RPC_CHANNELS.file.READ,
  RPC_CHANNELS.file.READ_DATA_URL,
  RPC_CHANNELS.file.READ_PREVIEW_DATA_URL,
  RPC_CHANNELS.file.READ_BINARY,
  RPC_CHANNELS.file.EXTRACT_DOCUMENT_TEXT,
  RPC_CHANNELS.file.OPEN_DIALOG,
  RPC_CHANNELS.file.READ_ATTACHMENT,
  RPC_CHANNELS.file.READ_USER_ATTACHMENT,
  RPC_CHANNELS.file.STORE_ATTACHMENT,
  RPC_CHANNELS.file.GENERATE_THUMBNAIL,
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

/**
 * POO-304 (D8): bounds of `file:extract-document-text` — 100 MB in bytes
 * (decimal, rule 15's wording), a 20 s conversion budget, a 2 M character cap
 * on the returned body. Mutable bundle so the unit test can shrink the budget;
 * production always runs the values below.
 */
export const EXTRACT_DOCUMENT_TEXT_LIMITS = {
  maxBytes: 100_000_000,
  timeoutMs: 20_000,
  maxChars: 2_000_000,
}

/**
 * POO-318 — the worker chunk the electron main build emits NEXT to main.cjs
 * (`apps/electron/dist/document-text-worker.cjs`), so `__dirname` resolves it
 * identically in dev and in packaged apps (asar is disabled; electron-builder
 * ships the whole dist directory via its files rules).
 */
const DOCUMENT_TEXT_WORKER_CHUNK = 'document-text-worker.cjs'

/**
 * The minimal Worker surface the conversion runner uses — structural so the
 * unit tests can substitute an in-process fake for the real thread (the
 * narrow test seam: markitdown-js runs in the worker's OWN module registry,
 * where a `mock.module` in the test registry cannot reach it).
 */
export interface DocumentTextWorkerHandle {
  postMessage(message: DocumentTextWorkerRequest): void
  on(event: 'message', listener: (reply: DocumentTextWorkerReply) => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
  on(event: 'exit', listener: (exitCode: number) => void): unknown
  terminate(): Promise<number>
}

/**
 * POO-318 — the ONE place a document-text conversion worker comes into
 * existence. Production uses the real `worker_threads.Worker` against the
 * chunk beside the bundled main; tests replace `create` (in-process fake) and
 * `resolveScript` (fixture path). Both are mutable bundle properties on
 * purpose — the same pattern as EXTRACT_DOCUMENT_TEXT_LIMITS.
 */
export const documentTextWorkerFactory = {
  create: (workerScript: string): DocumentTextWorkerHandle => new Worker(workerScript),
  resolveScript: (): string => {
    // __dirname inside the BUNDLED main.cjs is the dist directory; under bun
    // test (source context) it is this source dir, where the chunk does not
    // exist — callers must inject a path through this seam.
    const candidate = join(__dirname, DOCUMENT_TEXT_WORKER_CHUNK)
    if (!existsSync(candidate)) {
      throw new Error(
        `document text worker chunk not found at ${candidate} — build the electron main bundle (bun run electron:build:main). Refusing to convert in-process (POO-318).`,
      )
    }
    return candidate
  },
}

/**
 * POO-318 — one conversion on one one-shot worker, against the wall-clock
 * budget. Every outcome terminates the thread:
 * - reply `{ ok: true }` → the body is truncated to the char cap HERE (the
 *   single truncation decision; empty → 'unsupported');
 * - reply `{ ok: false }` → the raw converter error text goes to the log only
 *   → 'failed';
 * - worker 'error' / abnormal 'exit' → 'failed';
 * - budget expiry → `worker.terminate()` — a REAL kill (markitdown-js'
 *   synchronous xlsx parse cannot be interrupted by a timer in-process, but
 *   terminate() stops the worker's loop) → 'timeout'. `terminate()` resolves
 *   only after the worker's 'exit' event, so a settled result implies the
 *   thread is gone and the serial queue's next conversion starts clean.
 */
function convertDocumentTextInWorker(
  workerScript: string,
  safePath: string,
  logger: HandlerDeps['platform']['logger'],
): Promise<ExtractDocumentTextResult> {
  return new Promise<ExtractDocumentTextResult>((resolveResult) => {
    const worker = documentTextWorkerFactory.create(workerScript)
    let settled = false
    let budgetTimer: ReturnType<typeof setTimeout> | undefined

    const settle = (result: ExtractDocumentTextResult): Promise<void> => {
      if (settled) return Promise.resolve()
      settled = true
      if (budgetTimer !== undefined) clearTimeout(budgetTimer)
      // One-shot lifecycle — the worker never answers twice. Await terminate
      // so the 'exit' event lands BEFORE the caller's promise resolves.
      return Promise.resolve(worker.terminate()).catch(() => {}).then(() => resolveResult(result))
    }

    budgetTimer = setTimeout(
      () => void settle({ status: 'timeout' }),
      EXTRACT_DOCUMENT_TEXT_LIMITS.timeoutMs,
    )

    worker.on('message', (reply) => {
      if (!reply || reply.ok !== true) {
        const message = reply && reply.ok === false ? reply.message : 'malformed worker reply'
        logger.error('extractDocumentText: worker conversion failed:', message)
        void settle({ status: 'failed' })
        return
      }
      if (!reply.text) {
        void settle({ status: 'unsupported' })
        return
      }
      const truncated = reply.text.length > EXTRACT_DOCUMENT_TEXT_LIMITS.maxChars
      void settle({
        status: 'ok',
        text: truncated ? reply.text.slice(0, EXTRACT_DOCUMENT_TEXT_LIMITS.maxChars) : reply.text,
        truncated,
      })
    })
    worker.on('error', (error) => {
      logger.error('extractDocumentText: worker errored:', error instanceof Error ? error.message : error)
      void settle({ status: 'failed' })
    })
    worker.on('exit', (exitCode) => {
      // Died without a reply and without the budget firing (crash / kill).
      if (!settled) {
        logger.error(`extractDocumentText: worker exited unexpectedly (code ${exitCode})`)
        void settle({ status: 'failed' })
      }
    })

    worker.postMessage({ path: safePath })
  })
}

/**
 * ONE conversion at a time (U4 review P1) — kept from the pre-POO-318 shape.
 * What changed in POO-318: the conversion itself now runs on a
 * `worker_threads` worker, so the OLD honest limitation is GONE —
 * markitdown-js' synchronous parse segments (the xlsx branch's sync
 * `XLSX.readFile`, measured in the U4 review at ~3.45 s of main-loop stall
 * for a 27.84 MiB xlsx) now block the WORKER's loop, and the budget expires
 * into a real `worker.terminate()` instead of abandoning a hung async tail
 * while the main loop stayed wedged. The queue remains: concurrent
 * conversions never STACK, now on worker threads.
 */
let documentTextConversion: Promise<unknown> = Promise.resolve()
function enqueueDocumentTextConversion<T>(task: () => Promise<T>): Promise<T> {
  // Whichever way the previous conversion settled, the next one starts fresh.
  const run = documentTextConversion.then(task, task)
  documentTextConversion = run.catch(() => undefined)
  return run
}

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

export function registerFilesHandlers(server: RpcServer, deps: HandlerDeps): void {
  // Read a file (with path validation to prevent traversal attacks)
  server.handle(RPC_CHANNELS.file.READ, async (ctx, path: string) => {
    try {
      const workspaceId = ctx.workspaceId ?? deps.windowManager?.getWorkspaceForWindow(ctx.webContentsId!)
      const safePath = await validateFilePath(path, getWorkspaceAllowedDirs(workspaceId))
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
      const safePath = await validateFilePath(path, getWorkspaceAllowedDirs(workspaceId))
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
      const safePath = await validateFilePath(path, getWorkspaceAllowedDirs(workspaceId))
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
  server.handle(RPC_CHANNELS.file.READ_BINARY, async (ctx, path: string) => {
    try {
      const workspaceId = ctx.workspaceId ?? deps.windowManager?.getWorkspaceForWindow(ctx.webContentsId!)
      const safePath = await validateFilePath(path, getWorkspaceAllowedDirs(workspaceId))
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
      safePath = await validateFilePath(path, getWorkspaceAllowedDirs(workspaceId))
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

  // Open native file dialog for selecting files to attach (routed to client)
  server.handle(RPC_CHANNELS.file.OPEN_DIALOG, async (ctx) => {
    const result = await requestClientOpenFileDialog(server, ctx.clientId, {
      properties: ['openFile', 'multiSelections'],
      filters: [
        // Allow all files by default - the agent can figure out how to handle them
        { name: 'All Files', extensions: ['*'] },
        { name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico', 'avif'] },
        { name: 'Documents', extensions: ['pdf', 'docx', 'xlsx', 'pptx', 'doc', 'xls', 'ppt', 'txt', 'md', 'rtf'] },
        { name: 'Code', extensions: ['js', 'ts', 'tsx', 'jsx', 'py', 'json', 'css', 'html', 'xml', 'yaml', 'yml', 'sh', 'sql', 'go', 'rs', 'rb', 'php', 'java', 'c', 'cpp', 'h', 'swift', 'kt'] },
      ]
    })
    return result.canceled ? [] : result.filePaths
  })

  // Read file and return as FileAttachment with Quick Look thumbnail
  server.handle(RPC_CHANNELS.file.READ_ATTACHMENT, async (ctx, path: string) => {
    try {
      const workspaceId = ctx.workspaceId ?? deps.windowManager?.getWorkspaceForWindow(ctx.webContentsId!)
      const safePath = await validateFilePath(path, getWorkspaceAllowedDirs(workspaceId))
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
      // SECURITY: Validate sessionId to prevent path traversal attacks
      // This must happen before using sessionId in any file path operations
      validateSessionId(sessionId)

      const storage = deps.sessionStorage
      if (!storage) throw new Error('Session storage resolver is unavailable')
      stage = 'resolve_session'
      const workspace = deps.sessionManager.getWorkspaces()
        .find(candidate => candidate.id === workspaceId)
      if (!workspace) throw new Error(`Workspace not found: ${workspaceId}`)
      const managedSessionPath = deps.sessionManager.getSessionPath(sessionId)
      if (!managedSessionPath) throw new Error(`Session not found: ${sessionId}`)
      const storeRoot = deps.sessionManager.getSessionStoreRoot(sessionId)
      // POO-255: decided the moment the store root is known — the catch block
      // records the flag only after the failure has already unwound, and the
      // identity-mismatch throw below never reaches its own successor lines.
      isProjectSession = storeRoot != null && storeRoot !== workspace.rootPath
      // POO-205 C5: the session's real directory must be one the CALLER's
      // workspace can derive — the legacy root or one of its project stores.
      // This keeps the trust anchor the pre-POO-205 comparison gave (a
      // session that belongs to another workspace is refused) while a project
      // session's project-sessions/{projectId}/ directory now matches instead
      // of tripping. Keeping the matched candidate as `sessionPath` ensures
      // the path validated below is the exact candidate matched above.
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
      stage = 'prepare_dir'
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
        if (attachment.type === 'image') {
          const imageInspection = await inspectImageBuffer(decoded, deps.platform.imageProcessor)
          const imageSize = imageInspection.status === 'ok'
            ? { width: imageInspection.width, height: imageInspection.height }
            : null

          // Determine if we should resize
          let shouldResize = false
          let targetSize: { width: number; height: number } | undefined

          if (imageInspection.status === 'processor_unavailable') {
            deps.platform.logger.warn('Image processing unavailable while validating attachment:', imageInspection.error?.message ?? 'unknown error')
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
              deps.platform.logger.info(`Image exceeds ${maxDim}px limit (${imageSize!.width}x${imageSize!.height}), will resize to ${targetSize.width}x${targetSize.height}`)
            } else if (!validation.valid && validation.errorCode === 'size_exceeded') {
              // File >5MB — try resize+compress instead of rejecting
              shouldResize = true
              deps.platform.logger.info(`Image exceeds 5MB (${(decoded.length / 1024 / 1024).toFixed(1)}MB), will attempt resize`)
            } else if (!validation.valid) {
              throw new Error(validation.error)
            }
          }

          // If resize is needed (either recommended or required), do it now
          if (shouldResize) {
            const isPhoto = attachment.mimeType === 'image/jpeg'

            if (targetSize) {
              // Dimension-exceeded: resize to specific target dimensions
              deps.platform.logger.info(`Resizing image from ${imageSize!.width}x${imageSize!.height} to ${targetSize.width}x${targetSize.height}`)
              try {
                decoded = await deps.platform.imageProcessor.process(decoded, {
                  resize: { width: targetSize.width, height: targetSize.height },
                  format: isPhoto ? 'jpeg' : 'png',
                  quality: isPhoto ? IMAGE_LIMITS.JPEG_QUALITY_HIGH : undefined,
                })
                wasResized = true
                finalSize = decoded.length

                // Re-validate final size after resize
                if (decoded.length > IMAGE_LIMITS.MAX_SIZE) {
                  decoded = await deps.platform.imageProcessor.process(decoded, { format: 'jpeg', quality: IMAGE_LIMITS.JPEG_QUALITY_FALLBACK })
                  finalSize = decoded.length
                  if (decoded.length > IMAGE_LIMITS.MAX_SIZE) {
                    throw new Error(`Image still too large after resize (${(decoded.length / 1024 / 1024).toFixed(1)}MB). Please use a smaller image.`)
                  }
                }
              } catch (resizeError) {
                deps.platform.logger.error('Image resize failed:', resizeError)
                const reason = resizeError instanceof Error ? resizeError.message : String(resizeError)
                throw new Error(`Image too large (${imageSize!.width}x${imageSize!.height}) and automatic resize failed: ${reason}. Please manually resize it before attaching.`)
              }
            } else {
              // Size-exceeded or optimal resize — use shared utility for full pipeline
              const result = await resizeImageForAPI(decoded, { isPhoto })
              if (!result) {
                throw new Error(`Image too large (${(decoded.length / 1024 / 1024).toFixed(1)}MB) and could not be compressed enough. Please use a smaller image.`)
              }
              decoded = result.buffer
              wasResized = true
              finalSize = decoded.length
            }

            deps.platform.logger.info(`Image resized: ${attachment.size} -> ${finalSize} bytes (${Math.round((1 - finalSize / attachment.size) * 100)}% reduction)`)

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
      let markdownPath: string | undefined
      stage = 'office_convert'
      if (attachment.type === 'office') {
        const mdFileName = `${id}_${safeName}.md`
        const mdPath = join(attachmentsDir, mdFileName)
        try {
          const markitdown = new MarkItDown()
          const result = await markitdown.convert(storedPath)
          if (!result || !result.textContent) {
            throw new Error('Conversion returned empty result')
          }
          await writePrivateSessionArtifact(storage, sessionsRoot, mdPath, result.textContent)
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
