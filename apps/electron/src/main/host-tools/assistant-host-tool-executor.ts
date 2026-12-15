/**
 * POO-286 U5: desktop-host executor for the main-assistant host tools
 * (`polo_image_generate`, `polo_image_batch`, `polo_publish_airdrop`).
 *
 * This is the Electron-main implementation of the U1 port
 * (`AssistantHostToolExecutor`), wiring the U3 billing dispatcher and the
 * existing App-side services together:
 *
 * - `image` runs every item through `AppSdkImageService.generate/batch` with
 *   `createAssistantImageDispatcher` as the dispatch (one admission, one
 *   provider request, one settlement per item — never retried; an aborted
 *   caller yields `request_cancelled`). The service's `storage` is a NARROW
 *   adapter over the session working directory (plan D8): it is NOT an
 *   `AppSdkStorage` rooted at the workdir, because `AppSdkStorage.commit`
 *   walks the whole tree to recompute quota on every write — slow on large
 *   workdirs (`node_modules`) and fatal after a paid generation when it trips
 *   over an unreadable entry. `SessionWorkdirError` maps to
 *   `AppSdkStorageError` only as a race-condition fallback; U4 prevalidates
 *   every path against the same boundary.
 * - `airdrop.status/bind/deployFiles` forward to the shared `getAppSdkPublish()`
 *   singleton (same token store and ticket issuer as the App bridge). Deploy
 *   files arrive as lazy binary readers — bytes are read inside this process
 *   and handed to `deployFiles` directly, never through base64 (plan D12).
 *   Failures keep the existing `publish_*` codes from `AppSdkPublishError`.
 */

import { join } from 'node:path'
import type {
  AssistantHostToolDeployFile,
  AssistantHostToolDeployInput,
  AssistantHostToolExecutor,
  AssistantHostToolImageInput,
  AssistantImageFile,
  AssistantImageItemResult,
} from '@polo-ai/shared/agent/assistant-host-tools'
import { PublishFileReadError, publishFileReadFailureDetail } from '@polo-ai/shared/agent/assistant-host-tools'
import { SessionWorkdirError, readSessionWorkdirFile, writeSessionWorkdirFile, type SessionWorkdir, type SessionWorkdirErrorCode } from '@polo-ai/shared/agent/session-workdir'
import type { ManagedBillingHooks } from '@polo-ai/shared/credentials/managed-billing-observation'
import type { PoloErrorCode, ImageBatchResult, ImageGenerateWireInput, ImageResult } from '../../../../../packages/sdk/src/protocol'
import {
  IMAGE_MAX_N,
  IMAGE_MAX_REFERENCE_PATHS,
  IMAGE_PROMPT_MAX_BYTES,
  MODEL_ID_PATTERN,
  validImageGenerateInput,
  validImageOutputDir,
  validImageSize,
  validStoragePath,
} from '../../../../../packages/sdk/src/protocol'
import { AppSdkImageError, AppSdkImageService, type ImageGenerateDispatcher, type ImageStorage } from '../app-sdk-image'
import { AppSdkPublish, AppSdkPublishError } from '../app-sdk-publish'
import { AppSdkStorageError, STORAGE_MAX_WRITE_BYTES, detectImageMimeType } from '../app-sdk-storage'
import { createAssistantImageDispatcher } from './assistant-image-dispatcher'

/** The publish surface the executor's airdrop methods need (structural for tests). */
type PublishPort = Pick<AppSdkPublish, 'status' | 'bind' | 'deployFiles'>

export interface AssistantHostToolExecutorOptions {
  /**
   * Test seam: the publish adapter. Defaults to the shared `getAppSdkPublish()`
   * singleton — never construct a second one in production.
   */
  publish?: PublishPort
  /**
   * Test seam: the image dispatch factory. Defaults to
   * `createAssistantImageDispatcher`, which routes the provider request through
   * the managed credential proxy with one billing run per item.
   */
  createDispatcher?: (options: { connectionSlug: string; billing: ManagedBillingHooks }) => ImageGenerateDispatcher
}

/**
 * `SessionWorkdirErrorCode` → `PoloErrorCode`. The session-side codes describe
 * the same failures the sandbox storage codes do, so the mapping is one to one.
 */
const WORKDIR_STORAGE_CODES: Record<SessionWorkdirErrorCode, PoloErrorCode> = {
  working_directory_unavailable: 'storage_unavailable',
  path_outside_working_directory: 'storage_path_invalid',
  path_not_found: 'storage_not_found',
  path_too_large: 'storage_too_large',
  io_failed: 'storage_io_failed',
}

function toStorageError(error: unknown, path: string): AppSdkStorageError {
  if (error instanceof AppSdkStorageError) return error
  if (error instanceof SessionWorkdirError) {
    return new AppSdkStorageError(WORKDIR_STORAGE_CODES[error.code], `${error.code}: ${path}`)
  }
  return new AppSdkStorageError('storage_io_failed', String(error))
}

/**
 * POO-286 D8: the narrow workdir → `ImageStorage` adapter. Reads and writes go
 * through the strict session-workdir boundary (containment, symlink and size
 * checks live in `@polo-ai/shared/agent/session-workdir`, never here);
 * `SessionWorkdirError` becomes `AppSdkStorageError` so
 * `AppSdkImageService.batch` keeps its per-item fault isolation. `modifiedAt`
 * is not part of the image path's contract (the service reads `data`,
 * `mimeType`, `path` and `bytes` only), so it stays 0 instead of paying an
 * extra stat per reference image and per written file.
 */
function sessionWorkdirAsImageStorage(workdir: SessionWorkdir): ImageStorage {
  return {
    async readRawBytes(path: string, maxBytes: number = STORAGE_MAX_WRITE_BYTES) {
      try {
        const read = await readSessionWorkdirFile(workdir, path, maxBytes)
        const mimeType = detectImageMimeType(read.data)
        return { data: read.data, ...(mimeType ? { mimeType } : {}), modifiedAt: 0, bytes: read.bytes }
      } catch (error) {
        throw toStorageError(error, path)
      }
    },
    async writeBytes(path, bytes, options) {
      // The storage interface types `path` as `unknown`; the service always
      // sends a string, and anything else is the sandbox's own invalid-path case.
      const rawPath = typeof path === 'string' ? path : 'invalid path'
      try {
        if (typeof path !== 'string') throw new AppSdkStorageError('storage_path_invalid', 'not a valid session path')
        const written = await writeSessionWorkdirFile(workdir, path, bytes, options?.maxBytes !== undefined ? { maxBytes: options.maxBytes } : undefined)
        return { path: written.relativePath, bytes: written.bytes, modifiedAt: 0 }
      } catch (error) {
        throw toStorageError(error, rawPath)
      }
    },
  }
}

/**
 * POO-286 review R3: failed items carry a model-facing message. Same contract
 * as the single-tool path: `Image request rejected: <code>`, plus the concrete
 * cause when this layer diagnosed one.
 */
function imageItemFailure(code: PoloErrorCode, detail?: string): AssistantImageItemResult {
  const message = detail
    ? `Image request rejected: ${code} (${detail})`
    : `Image request rejected: ${code}`
  return { ok: false, code, message }
}

/**
 * The diagnosed cause carried by a service error. `AppSdkImageError.message`
 * is `${code}: ${detail}` and the row text already names the code, so the
 * prefix is stripped; any other error contributes its message as is.
 */
function failureDetail(error: unknown, code: PoloErrorCode): string | undefined {
  if (!(error instanceof Error) || !error.message) return undefined
  const prefix = `${code}: `
  return error.message.startsWith(prefix) ? error.message.slice(prefix.length) : error.message
}

/**
 * Diagnoses WHY `validImageGenerateInput` rejected an item, mirroring its
 * check order (prompt → model → size → n → referenceImagePaths → outputDir).
 * The size case is the real-device report: a dimensions string outside the
 * supported range must say so instead of returning a bare code.
 */
function describeImageInputRejection(item: AssistantHostToolImageInput['items'][number]): string {
  const promptBytes = typeof item.prompt === 'string' ? Buffer.byteLength(item.prompt, 'utf-8') : 0
  if (typeof item.prompt !== 'string' || !item.prompt.trim() || promptBytes < 1 || promptBytes > IMAGE_PROMPT_MAX_BYTES) {
    return 'prompt is empty, not valid text, or too long'
  }
  if (item.model !== undefined && (typeof item.model !== 'string' || !MODEL_ID_PATTERN.test(item.model))) {
    return `model "${String(item.model)}" is not allowed`
  }
  if (item.size !== undefined && !validImageSize(item.size)) {
    return `size "${String(item.size)}" is not supported`
  }
  if (item.n !== undefined && (!Number.isInteger(item.n) || (item.n as number) < 1 || (item.n as number) > IMAGE_MAX_N)) {
    return `n ${String(item.n)} is out of range (1-${IMAGE_MAX_N})`
  }
  if (item.referenceImagePaths !== undefined
    && (!Array.isArray(item.referenceImagePaths) || item.referenceImagePaths.length > IMAGE_MAX_REFERENCE_PATHS
      || !item.referenceImagePaths.every(validStoragePath))) {
    return 'a reference image path is not valid'
  }
  if (item.outputDir !== undefined && !validImageOutputDir(item.outputDir)) {
    return `outputDir "${String(item.outputDir)}" is not a valid output path`
  }
  return 'invalid image generation input'
}

/** `ImageResult` → the U1 item shape: workdir-relative `path` plus `absolutePath` (plan D9). */
function toAssistantItem(workdir: SessionWorkdir, result: ImageResult): AssistantImageItemResult {
  const metas = result.allImages ?? [{
    path: result.path,
    mimeType: result.mimeType,
    bytes: result.bytes,
    ...(result.width !== undefined ? { width: result.width } : {}),
    ...(result.height !== undefined ? { height: result.height } : {}),
  }]
  const files: AssistantImageFile[] = metas.map(meta => ({
    path: meta.path,
    absolutePath: join(workdir.root, meta.path),
    mimeType: meta.mimeType,
    bytes: meta.bytes,
    ...(meta.width !== undefined ? { width: meta.width } : {}),
    ...(meta.height !== undefined ? { height: meta.height } : {}),
  }))
  return { ok: true, requestId: result.requestId, settlement: result.settlement, files }
}

/**
 * Builds the executor installed by `./install.ts`. Stateless apart from the
 * batch concurrency of the image service; every billing resource (proxy,
 * lease) is created per `image()` call and disposed by the dispatcher.
 */
export function createAssistantHostToolExecutor(options: AssistantHostToolExecutorOptions = {}): AssistantHostToolExecutor {
  const imageService = new AppSdkImageService()
  const createDispatcher = options.createDispatcher ?? createAssistantImageDispatcher
  let publishModule: typeof import('../app-sdk-service') | undefined
  // Resolved per call and lazily: the shared AppSdkPublish singleton (and the
  // token store it opens) must only be created when AirDrop is actually used,
  // and the app-sdk-service import must not be pulled in eagerly — it drags
  // the whole Electron main surface with it. In the desktop app the module is
  // already loaded by `index.ts`, so the first call here is a cache hit.
  const publish = async (): Promise<PublishPort> => {
    if (options.publish) return options.publish
    publishModule ??= await import('../app-sdk-service')
    return publishModule.getAppSdkPublish()
  }

  async function image(input: AssistantHostToolImageInput): Promise<AssistantImageItemResult[]> {
    const storage = sessionWorkdirAsImageStorage(input.workdir)
    const dispatch = createDispatcher({ connectionSlug: input.connectionSlug, billing: input.billing })
    const context = { storage, dispatch, signal: input.signal }
    // Per-item fault isolation starts here: a malformed item fails alone
    // instead of failing the whole batch envelope inside the service.
    const results: AssistantImageItemResult[] = new Array(input.items.length)
    const pending: Array<{ index: number; item: ImageGenerateWireInput }> = []
    for (const [index, item] of input.items.entries()) {
      if (input.signal.aborted) {
        results[index] = imageItemFailure('request_cancelled', 'aborted before dispatch')
        continue
      }
      if (!validImageGenerateInput(item)) {
        results[index] = imageItemFailure('image_invalid_input', describeImageInputRejection(item))
        continue
      }
      pending.push({ index, item })
    }
    if (pending.length === 1) {
      // One pending item has no isolation to preserve, so take the throwing
      // path: `batch()` drops a per-item failure's message at its isolation
      // boundary, and the dispatcher's diagnosed reason (e.g. which
      // `metering_unconfirmed` category was observed) would never reach the
      // model (real device 2026-12-05: `polo_image_generate` with a chat model
      // id returned the generic text instead of "model was refused").
      const [{ index, item }] = pending
      try {
        results[index] = toAssistantItem(input.workdir, await imageService.generate(item, context))
      } catch (error) {
        const code: PoloErrorCode = error instanceof AppSdkImageError || error instanceof AppSdkStorageError
          ? error.code
          : input.signal.aborted ? 'request_cancelled' : 'image_failed'
        results[index] = imageItemFailure(code, failureDetail(error, code))
      }
      return results
    }
    if (pending.length > 0) {
      let batch: ImageBatchResult
      try {
        batch = await imageService.batch({ items: pending.map(entry => entry.item) }, context)
      } catch (error) {
        // A batch-level throw means no item reached the provider (broken batch
        // envelope or a pre-abort): map it onto every pending item.
        const code: PoloErrorCode = error instanceof AppSdkImageError || error instanceof AppSdkStorageError
          ? error.code
          : input.signal.aborted ? 'request_cancelled' : 'image_failed'
        for (const entry of pending) results[entry.index] = imageItemFailure(code, failureDetail(error, code))
        return results
      }
      for (const outcome of batch.results) {
        const source = pending[outcome.index]!
        // Per-item service failures carry no message at this layer; the row
        // falls back to the shared `Image request rejected: <code>` text.
        results[source.index] = outcome.ok ? toAssistantItem(input.workdir, outcome.result) : imageItemFailure(outcome.code)
      }
    }
    for (let index = 0; index < results.length; index++) {
      results[index] ??= imageItemFailure('image_failed')
    }
    return results
  }

  return {
    image,
    airdrop: {
      /** Storage/token failures have no port-level variant: they throw for U4's orchestration to classify. */
      async status(accountId) {
        const status = await (await publish()).status(accountId)
        return status.bound && status.account ? { bound: true, account: status.account } : { bound: false }
      },
      async bind(accountId) {
        try {
          const bound = await (await publish()).bind(accountId)
          return { ok: true, account: bound.account }
        } catch (error) {
          // POO-379: carry the AppSdkPublishError reason (e.g.
          // "publish_bind_failed: ticket: FORBIDDEN" — never a token) so the
          // model-facing failure names the cause. A foreign error keeps the
          // bare code; its message is never leaked.
          if (error instanceof AppSdkPublishError) return { ok: false, code: error.code, detail: error.message }
          return { ok: false, code: 'publish_bind_failed' }
        }
      },
      async deployFiles(accountId: string, input: AssistantHostToolDeployInput, files: ReadonlyArray<AssistantHostToolDeployFile>) {
        try {
          const deployed = await (await publish()).deployFiles(accountId, input, files)
          return {
            ok: true,
            provider: 'airdrop',
            projectId: deployed.projectId,
            slug: deployed.slug,
            url: deployed.url,
            version: deployed.version,
            isPublic: deployed.isPublic,
            ...(deployed.verified !== undefined ? { verified: deployed.verified } : {}),
            ...(deployed.verifyStatus !== undefined ? { verifyStatus: deployed.verifyStatus } : {}),
          }
        } catch (error) {
          // POO-379: same detail passthrough as `bind`; foreign errors stay bare.
          if (error instanceof AppSdkPublishError) return { ok: false, code: error.code, detail: error.message }
          // POO-379 review round 2 (P2-2): a deploy-time read failure of an
          // approved file (digest mismatch / unreadable) used to surface as
          // the bare `publish_failed` with no explanation. Map the typed,
          // content-free error to its static detail so the model learns what
          // happened and that a retry re-reads the current files. The
          // canonical text lives in shared, next to the error class.
          if (error instanceof PublishFileReadError) {
            return { ok: false, code: 'publish_failed', detail: publishFileReadFailureDetail(error.reason) }
          }
          return { ok: false, code: 'publish_failed' }
        }
      },
    },
  }
}
