import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import type { ChatTransferControlInput, ChatTransferControlResult } from '@polo-ai/shared/protocol'
import { pushTyped } from '@polo-ai/server-core/transport'
import type { RpcServer } from '@polo-ai/server-core/transport'
import type { RequestContext } from '@polo-ai/server-core/transport'
import { homedir, tmpdir } from 'os'
import type { HandlerDeps } from '../handler-deps'
import type { ISessionManager } from '../session-manager-interface'
import { realpathDirs, validateFilePath } from '../utils'
import { sessionOutsideActiveScope } from './sessions'
import {
  chatTransferUploadOneFile,
  pcCapabilities,
  pcSummary,
  pcListAssets,
  pcGetAsset,
  pcUploadFile,
  pcUpdateAsset,
  pcSetConfirmed,
  pcSetPinned,
  pcTrashAsset,
  pcRestoreAsset,
  pcEditLease,
  pcDownloadAsset,
  pcReadAsset,
  pcGetPreviewUrl,
  pcSearchAssets,
  pcRebuild,
  pcIndexRetry,
  pcStageZipBatch,
  pcScanFolder,
  pcStageCleanup,
  pcListAssetVersions,
  pcListFacts,
  pcGetDigest,
  pcCreateEntry,
  pcGetEntry,
  pcUpdateEntry,
  pcDeleteEntry,
  pcListEntryVersions,
  pcGetEntryVersion,
  pcRestoreEntryVersion,
  pcArchiveEntry,
  pcUnarchiveEntry,
  pcRestoreEntry,
  pcRelatedEntries,
  pcFetchProjectFile,
  parsePcInput,
  pcError,
} from '../../project-context/service'
import { PC_LIST_PROCESSING_FILTERS } from '@polo-ai/shared/admin/project-context-contract'
// POO-261 C2: the entry-family wire schemas live at the protocol layer (C1)
// and wrap the GENERATED contract inputs — parsing here goes through them so
// no field is ever hand-copied at the RPC boundary.
import {
  PcArchiveEntryIpcSchema,
  PcCreateEntryIpcSchema,
  PcDeleteEntryIpcSchema,
  PcEditLeaseInputSchema,
  PcFetchProjectFileInputSchema,
  PcGetAssetInputSchema,
  PcGetDigestInputSchema,
  PcGetEntryInputSchema,
  PcGetEntryVersionInputSchema,
  PcListAssetVersionsInputSchema,
  PcListEntryVersionsInputSchema,
  PcListFactsInputSchema,
  PcPrepareUploadInputSchema,
  PcCancelUploadInputSchema,
  PcRelatedEntriesIpcSchema,
  PcRestoreEntryIpcSchema,
  PcRestoreEntryVersionIpcSchema,
  PcUnarchiveEntryIpcSchema,
  PcUpdateEntryIpcSchema,
} from '@polo-ai/shared/protocol'
import { cleanStagingRoot } from '../../project-context/batch-staging'
import { resolveChatTransferJob, beginChatTransferCancel, beginChatTransferRetry } from '../../project-context/chat-transfer-registry'
import { runChatTransferJob } from '../../project-context/chat-transfer-upload'
import { cancelPcUpload, preparePcUpload, releasePcUploadControl } from '../../project-context/upload-engine'
import { z } from 'zod'

/**
 * POO-196 project-context RPC handlers (adjudication D3.4).
 *
 * Every channel is LOCAL_ONLY and gated by the trusted enterprise scope in
 * the service layer — the handler bodies are thin: parse the shared schema,
 * delegate, map failures to stable pc_* codes. The scope gate re-proves the
 * committed fence on EVERY entry (never once per session), the requested
 * productSpaceId must equal the committed space, and (POO-205) a non-blank
 * projectId rides every payload: the project — inside the organization
 * space — owns the asset scope, and the admin route re-validates
 * project ⊆ organization ⊕ membership.
 */

/** Manifest of every channel this module registers (registration coverage
 * test consumes this; keep in sync with the server.handle calls below). */
export const PROJECT_CONTEXT_HANDLED_CHANNELS = [
  RPC_CHANNELS.projectContext.LIST_CAPABILITIES,
  RPC_CHANNELS.projectContext.GET_SUMMARY,
  RPC_CHANNELS.projectContext.LIST_ASSETS,
  RPC_CHANNELS.projectContext.GET_ASSET,
  RPC_CHANNELS.projectContext.UPLOAD_FILE,
  RPC_CHANNELS.projectContext.UPDATE_ASSET,
  RPC_CHANNELS.projectContext.SET_CONFIRMED,
  RPC_CHANNELS.projectContext.SET_PINNED,
  RPC_CHANNELS.projectContext.TRASH_ASSET,
  RPC_CHANNELS.projectContext.RESTORE_ASSET,
  RPC_CHANNELS.projectContext.DOWNLOAD_ASSET,
  RPC_CHANNELS.projectContext.READ_ASSET,
  RPC_CHANNELS.projectContext.GET_PREVIEW_URL,
  RPC_CHANNELS.projectContext.SEARCH_ASSETS,
  RPC_CHANNELS.projectContext.REBUILD,
  // POO-385: the upload engine — prepare (streamed size+sha256 in the MAIN
  // process) and cancel. UPLOAD_PROGRESS is a server→client push, not a
  // handled channel, so it has no manifest row here.
  RPC_CHANNELS.projectContext.PREPARE_UPLOAD,
  RPC_CHANNELS.projectContext.CANCEL_UPLOAD,
  // POO-215 U5 index retry — the handler below (line ~224) shipped without a
  // manifest row, surfacing only when POO-253 touched routing classification.
  RPC_CHANNELS.projectContext.INDEX_RETRY,
  RPC_CHANNELS.projectContext.STAGE_ZIP_BATCH,
  RPC_CHANNELS.projectContext.SCAN_FOLDER,
  RPC_CHANNELS.projectContext.STAGE_CLEANUP,
  // POO-261 C2: fact sources, entry family, facts page and digest.
  RPC_CHANNELS.projectContext.LIST_ASSET_VERSIONS,
  RPC_CHANNELS.projectContext.LIST_FACTS,
  RPC_CHANNELS.projectContext.CREATE_ENTRY,
  RPC_CHANNELS.projectContext.GET_ENTRY,
  RPC_CHANNELS.projectContext.UPDATE_ENTRY,
  RPC_CHANNELS.projectContext.DELETE_ENTRY,
  RPC_CHANNELS.projectContext.LIST_ENTRY_VERSIONS,
  RPC_CHANNELS.projectContext.GET_ENTRY_VERSION,
  RPC_CHANNELS.projectContext.RESTORE_ENTRY_VERSION,
  RPC_CHANNELS.projectContext.ARCHIVE_ENTRY,
  RPC_CHANNELS.projectContext.UNARCHIVE_ENTRY,
  RPC_CHANNELS.projectContext.RESTORE_ENTRY,
  RPC_CHANNELS.projectContext.RELATED_ENTRIES,
  RPC_CHANNELS.projectContext.GET_DIGEST,
  // POO-261 C6: fetch-to-local project folder (Agent original reads and the
  // 「下载到本机」 menu action).
  RPC_CHANNELS.projectContext.FETCH_PROJECT_FILE,
  // POO-450 U3: the asset edit lease commands (acquire / renew / release).
  RPC_CHANNELS.projectContext.EDIT_LEASE,
  // POO-332: chat-side transfer controls (upload_project_files jobs).
  RPC_CHANNELS.chatTransfer.CANCEL,
  RPC_CHANNELS.chatTransfer.RETRY,
] as const

const WorkspaceScopeSchema = z.object({
  workspaceId: z.string().min(1).max(512),
  productSpaceId: z.string().min(1).max(128),
  // POO-205: the project is the asset scope key — required on EVERY channel
  // (extend chains below carry it to the asset-level payloads too).
  projectId: z.string().min(1).max(128),
}).strict()

const AssetIdSchema = WorkspaceScopeSchema.extend({
  assetId: z.string().min(1).max(128),
}).strict()

const ReadQuerySchema = AssetIdSchema.extend({
  version: z.coerce.number().int().min(1).optional(),
  // POO-261 r1: present = paged read (PcReadPageResponse shape); absent = the
  // frozen legacy read shape. Pure passthrough to the admin route.
  offset: z.number().int().min(0).optional(),
}).strict()

const ListQuerySchema = WorkspaceScopeSchema.extend({
  view: z.enum(['active', 'trash']).optional(),
  tag: z.string().max(64).optional(),
  pinned: z.enum(['true', 'false']).optional(),
  // POO-261 r1: "true" keeps only files whose CURRENT version is a fact
  // source; "false" filters nothing (same as absent). Pure passthrough — the
  // list response shape is unchanged.
  factSource: z.enum(['true', 'false']).optional(),
  // The renderer always sends the status filter as `processing` (POO-261 X10:
  // filtered before pagination); the strict schema dropped it, so every
  // status-filtered list died in pc_validation_error at the local wire while
  // the fixture-backed e2e stayed green (found by the POO-328 staging
  // walkthrough). Same vocabulary the admin list accepts.
  processing: z.enum(PC_LIST_PROCESSING_FILTERS).optional(),
  q: z.string().max(2_048).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  cursor: z.string().max(512).optional(),
}).strict()

const SearchQuerySchema = WorkspaceScopeSchema.extend({
  q: z.string().min(1).max(2_048),
  tag: z.string().max(64).optional(),
  // POO-261 r1: present = scoped response (asset|entry hits); absent = the
  // frozen legacy tag-bearing shape. Pure passthrough.
  scope: z.enum(['files', 'facts']).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
}).strict()

const UploadFileSchema = z.object({
  workspaceId: z.string().min(1).max(512),
  productSpaceId: z.string().min(1).max(128),
  projectId: z.string().min(1).max(128),
  mode: z.enum(['create', 'replace']),
  filePath: z.string().min(1).max(4_096),
  name: z.string().min(1).max(512),
  tags: z.array(z.string().min(1).max(64)).max(8).default([]),
  source: z.object({
    kind: z.enum(['file', 'url', 'session']),
    note: z.string().max(512).optional(),
  }).strict().optional(),
  sizeBytes: z.number().int().min(1),
  mime: z.string().min(1).max(128).optional(),
  checksumSha256: z.string().regex(/^[0-9a-f]{64}$/),
  assetId: z.string().min(1).max(128).optional(),
  expectedRevision: z.number().int().min(1).optional(),
  // POO-385: the pc:prepareUpload-registered control token (progress + cancel).
  uploadToken: z.string().min(8).max(128).optional(),
}).strict()

const DownloadSchema = AssetIdSchema.extend({
  version: z.coerce.number().int().min(1).optional(),
  targetPath: z.string().min(1).max(4_096),
}).strict()

// POO-385: the upload engine channels parse through the SAME protocol
// schemas the wire declares (no hand-copied fields at the boundary).
const PrepareUploadSchema = PcPrepareUploadInputSchema
const CancelUploadSchema = PcCancelUploadInputSchema

const TrashSchema = AssetIdSchema.extend({
  expectedRevision: z.number().int().min(1),
}).strict()

const StageZipSchema = WorkspaceScopeSchema.extend({
  zipPath: z.string().min(1).max(4_096),
  maxEntryBytes: z.number().int().min(1),
}).strict()

const ScanFolderSchema = WorkspaceScopeSchema.extend({
  folderPath: z.string().min(1).max(4_096),
  maxEntryBytes: z.number().int().min(1),
}).strict()

const StageCleanupSchema = z.object({
  batchId: z.string().regex(/^[0-9a-f]{32}$/),
}).strict()

/** POO-332: the chatTransfer control channels' payload — session + opaque id. */
const ChatTransferControlInputSchema = z.object({
  sessionId: z.string().min(1).max(512),
  transferId: z.string().min(1).max(128),
}).strict()

function parseOrThrow<T>(schema: { safeParse(input: unknown): { success: boolean; data?: T } }, raw: unknown): T {
  return parsePcInput(schema, raw)
}

/**
 * POO-385: the streamed prepare's local failures answer the stable
 * `pc_file_unreadable` code (the POO-383 four-class vocabulary the renderer
 * already maps) — a missing/unreadable source is the file's problem, never a
 * service outage.
 */
function mapPrepareUploadError(error: unknown): Error {
  const code = (error as { code?: unknown } | null)?.code
  // The streamed hasher aborts with its own coded shape (`code: 'aborted'`);
  // errno shapes mean the source itself is unreadable.
  if (code === 'aborted') {
    return pcError('pc_upload_cancelled', 'The upload was cancelled')
  }
  if (typeof code === 'string' && ['ENOENT', 'EACCES', 'EPERM', 'EISDIR', 'ENOTDIR'].includes(code)) {
    return pcError('pc_file_unreadable', 'The file could not be read')
  }
  return pcError('pc_file_unreadable', 'The file could not be read')
}

export function registerProjectContextHandlers(
  server: RpcServer,
  deps: HandlerDeps<ISessionManager>,
): void {
  server.handle(RPC_CHANNELS.projectContext.LIST_CAPABILITIES, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parseOrThrow(WorkspaceScopeSchema, rawInput)
    return pcCapabilities(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectContext.GET_SUMMARY, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parseOrThrow(WorkspaceScopeSchema, rawInput)
    return pcSummary(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectContext.LIST_ASSETS, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parseOrThrow(ListQuerySchema, rawInput)
    return pcListAssets(deps, ctx, input)
  })

  // POO-450 U3: parse through the WIRE schema so `includeEditLease` (and any
  // future optional passthrough) is declared once, in the protocol file —
  // the POO-385 "no hand-copied fields at the boundary" discipline.
  server.handle(RPC_CHANNELS.projectContext.GET_ASSET, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parseOrThrow(PcGetAssetInputSchema, rawInput)
    return pcGetAsset(deps, ctx, input)
  })

  // POO-450 U3 (POL-403): the edit lease commands. The service answers the
  // structured outcome (held / held-by-other / unavailable / forbidden /
  // released) — expected downgrades ride the return value, never a throw
  // with details the context bridge would strip.
  server.handle(RPC_CHANNELS.projectContext.EDIT_LEASE, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parseOrThrow(PcEditLeaseInputSchema, rawInput)
    return pcEditLease(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectContext.UPLOAD_FILE, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parseOrThrow(UploadFileSchema, rawInput)
    return pcUploadFile(deps, ctx, input)
  })

  // POO-385: ONE streamed size+sha256 pass over the file in THIS process —
  // the renderer never whole-reads a file to hash it. A token on the input
  // pre-registers the upload's control (abort signal + progress tap bound
  // to THIS client via server.push); pcUploadFile({ uploadToken }) picks
  // the same control up later.
  server.handle(RPC_CHANNELS.projectContext.PREPARE_UPLOAD, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parseOrThrow(PrepareUploadSchema, rawInput)
    // POO-385 review F3: the streamed hash reads whatever bytes sit at
    // `filePath` — fence the path BEFORE the first read (the POO-330 read
    // boundary: containment home ∪ temp + the sensitive list, realpath
    // resolved). A refusal is the CALLER'S input problem, answered with the
    // stable `pc_validation_error` and the fence's own wording — deliberately
    // NOT `pc_file_unreadable` (that stays "an unreadable SOURCE", the file's
    // problem) and NOT `pc_forbidden` (the renderer reads that as a
    // share-capability invalidation, PFC-09 — a bad local path must not lock
    // the page's write classifier or trigger a capability refresh).
    let safeFilePath: string
    try {
      // The base dirs go in their REAL spellings (POO-330's exact wording —
      // `realpathDirs`): validateFilePath realpaths the FILE but compares it
      // against the raw dirs, so on macOS a $TMPDIR source under /var →
      // /private/var would be refused by the raw spellings.
      safeFilePath = await validateFilePath(input.filePath, realpathDirs([homedir(), tmpdir()]))
    } catch (error) {
      throw pcError('pc_validation_error', error instanceof Error ? error.message : 'Invalid file path')
    }
    const fenced = { ...input, filePath: safeFilePath }
    if (fenced.uploadToken) {
      try {
        return await preparePcUpload(fenced, {
          notify: (event) => {
            // Per-client push (the preparing renderer), never a broadcast.
            server.push(RPC_CHANNELS.projectContext.UPLOAD_PROGRESS, { to: 'client', clientId: ctx.clientId }, event)
          },
        })
      } catch (error) {
        // The prepare died (missing file, unreadable): the control must not
        // linger — a later cancel would answer cancelled:true for nothing.
        releasePcUploadControl(fenced.uploadToken)
        throw mapPrepareUploadError(error)
      }
    }
    return preparePcUpload(fenced)
  })

  server.handle(RPC_CHANNELS.projectContext.CANCEL_UPLOAD, async (_ctx: RequestContext, rawInput: unknown) => {
    const input = parseOrThrow(CancelUploadSchema, rawInput)
    return cancelPcUpload(input.uploadToken)
  })

  server.handle(RPC_CHANNELS.projectContext.UPDATE_ASSET, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parseOrThrow(AssetIdSchema.extend({ input: z.record(z.string(), z.unknown()) }).strict(), rawInput)
    return pcUpdateAsset(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectContext.SET_CONFIRMED, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parseOrThrow(AssetIdSchema.extend({ input: z.record(z.string(), z.unknown()) }).strict(), rawInput)
    return pcSetConfirmed(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectContext.SET_PINNED, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parseOrThrow(AssetIdSchema.extend({ input: z.record(z.string(), z.unknown()) }).strict(), rawInput)
    return pcSetPinned(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectContext.TRASH_ASSET, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parseOrThrow(TrashSchema, rawInput)
    return pcTrashAsset(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectContext.RESTORE_ASSET, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parseOrThrow(AssetIdSchema.extend({ input: z.record(z.string(), z.unknown()) }).strict(), rawInput)
    return pcRestoreAsset(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectContext.DOWNLOAD_ASSET, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parseOrThrow(DownloadSchema, rawInput)
    return pcDownloadAsset(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectContext.READ_ASSET, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parseOrThrow(ReadQuerySchema, rawInput)
    return pcReadAsset(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectContext.GET_PREVIEW_URL, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parseOrThrow(ReadQuerySchema, rawInput)
    return pcGetPreviewUrl(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectContext.SEARCH_ASSETS, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parseOrThrow(SearchQuerySchema, rawInput)
    return pcSearchAssets(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectContext.REBUILD, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parseOrThrow(WorkspaceScopeSchema, rawInput)
    return pcRebuild(deps, ctx, input)
  })

  // POO-215 U5: single-asset index retry (admin index-retry endpoint).
  server.handle(RPC_CHANNELS.projectContext.INDEX_RETRY, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parseOrThrow(AssetIdSchema, rawInput)
    return pcIndexRetry(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectContext.STAGE_ZIP_BATCH, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parseOrThrow(StageZipSchema, rawInput)
    return pcStageZipBatch(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectContext.SCAN_FOLDER, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parseOrThrow(ScanFolderSchema, rawInput)
    return pcScanFolder(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectContext.STAGE_CLEANUP, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parseOrThrow(StageCleanupSchema, rawInput)
    return pcStageCleanup(deps, ctx, input)
  })

  // POO-261 C2: fact sources, entry family, facts page and digest. The
  // channel payloads parse through the C1 protocol IPC schemas, which wrap
  // the GENERATED contract inputs — the service layer re-proves the fence on
  // every entry exactly like the asset surface above.
  server.handle(RPC_CHANNELS.projectContext.LIST_ASSET_VERSIONS, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parseOrThrow(PcListAssetVersionsInputSchema, rawInput)
    return pcListAssetVersions(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectContext.LIST_FACTS, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parseOrThrow(PcListFactsInputSchema, rawInput)
    return pcListFacts(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectContext.GET_DIGEST, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parseOrThrow(PcGetDigestInputSchema, rawInput)
    return pcGetDigest(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectContext.CREATE_ENTRY, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parseOrThrow(PcCreateEntryIpcSchema, rawInput)
    return pcCreateEntry(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectContext.GET_ENTRY, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parseOrThrow(PcGetEntryInputSchema, rawInput)
    return pcGetEntry(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectContext.UPDATE_ENTRY, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parseOrThrow(PcUpdateEntryIpcSchema, rawInput)
    return pcUpdateEntry(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectContext.DELETE_ENTRY, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parseOrThrow(PcDeleteEntryIpcSchema, rawInput)
    return pcDeleteEntry(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectContext.LIST_ENTRY_VERSIONS, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parseOrThrow(PcListEntryVersionsInputSchema, rawInput)
    return pcListEntryVersions(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectContext.GET_ENTRY_VERSION, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parseOrThrow(PcGetEntryVersionInputSchema, rawInput)
    return pcGetEntryVersion(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectContext.RESTORE_ENTRY_VERSION, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parseOrThrow(PcRestoreEntryVersionIpcSchema, rawInput)
    return pcRestoreEntryVersion(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectContext.ARCHIVE_ENTRY, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parseOrThrow(PcArchiveEntryIpcSchema, rawInput)
    return pcArchiveEntry(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectContext.UNARCHIVE_ENTRY, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parseOrThrow(PcUnarchiveEntryIpcSchema, rawInput)
    return pcUnarchiveEntry(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectContext.RESTORE_ENTRY, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parseOrThrow(PcRestoreEntryIpcSchema, rawInput)
    return pcRestoreEntry(deps, ctx, input)
  })

  server.handle(RPC_CHANNELS.projectContext.RELATED_ENTRIES, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parseOrThrow(PcRelatedEntriesIpcSchema, rawInput)
    return pcRelatedEntries(deps, ctx, input)
  })

  // POO-261 C6: the session binding is validated inside the service (the
  // session record must carry the requested project AND a project name —
  // the local folder path components never come from the renderer).
  server.handle(RPC_CHANNELS.projectContext.FETCH_PROJECT_FILE, async (ctx: RequestContext, rawInput: unknown) => {
    const input = parseOrThrow(PcFetchProjectFileInputSchema, rawInput)
    return pcFetchProjectFile(deps, ctx, input)
  })

  // ------------------------------------------------------------------
  // POO-332 — chatTransfer:cancel / chatTransfer:retry (accept-and-return).
  // The job table lives in THIS process (chat-transfer-registry.ts); the
  // renderer sends only opaque ids. Session-scope authorization rides the
  // ONE shared Main-owned predicate (R38-3 discipline); each retried upload
  // re-runs the FULL pc scope gate inside the service call (D6).
  // ------------------------------------------------------------------
  const callerWorkspaceIdOf = (ctx: RequestContext): string | null | undefined => {
    if (ctx.workspaceId) return ctx.workspaceId
    if (ctx.webContentsId == null) return undefined
    return deps.windowManager?.getWorkspaceForWindow(ctx.webContentsId) ?? null
  }

  server.handle(RPC_CHANNELS.chatTransfer.CANCEL, async (ctx: RequestContext, rawInput: unknown): Promise<ChatTransferControlResult> => {
    const input = parseOrThrow(ChatTransferControlInputSchema, rawInput)
    if (sessionOutsideActiveScope(deps.sessionManager, input.sessionId, callerWorkspaceIdOf(ctx))) {
      throw pcError('PRODUCT_SPACE_CONTEXT_REQUIRED', 'The session is outside the caller scope')
    }
    const job = resolveChatTransferJob(input.transferId)
    if (!job || job.sessionId !== input.sessionId) return { status: 'not_found' }
    const outcome = beginChatTransferCancel(input.transferId, {
      sessionId: job.sessionId,
      workspaceId: job.workspaceId,
      productSpaceId: job.productSpaceId,
      projectId: job.projectId,
    })
    return { status: outcome }
  })

  server.handle(RPC_CHANNELS.chatTransfer.RETRY, async (ctx: RequestContext, rawInput: unknown): Promise<ChatTransferControlResult> => {
    const input = parseOrThrow(ChatTransferControlInputSchema, rawInput)
    if (sessionOutsideActiveScope(deps.sessionManager, input.sessionId, callerWorkspaceIdOf(ctx))) {
      throw pcError('PRODUCT_SPACE_CONTEXT_REQUIRED', 'The session is outside the caller scope')
    }
    const job = resolveChatTransferJob(input.transferId)
    if (!job || job.sessionId !== input.sessionId) return { status: 'not_found' }
    const outcome = beginChatTransferRetry(input.transferId, {
      sessionId: job.sessionId,
      workspaceId: job.workspaceId,
      productSpaceId: job.productSpaceId,
      projectId: job.projectId,
    })
    if (outcome.status !== 'started') return { status: outcome.status }
    // The retry pass runs detached in THIS process: the channel returns
    // `started` immediately and progress keeps flowing on the same session
    // event stream. Every per-file upload re-runs the full pc scope gate.
    const retryJob = outcome.job
    const ctxForRetry: RequestContext = { clientId: 'chat-transfer-retry', workspaceId: retryJob.workspaceId, webContentsId: null }
    void runChatTransferJob(retryJob, {
      toolUseId: retryJob.toolUseId ?? '',
      emitProgress: (event) => {
        pushTyped(server, RPC_CHANNELS.sessions.EVENT, { to: 'workspace', workspaceId: retryJob.workspaceId }, event)
      },
      // POO-332 T4: a retry NEVER re-asks the decision (P11) and a replace
      // item keeps its FROZEN same-name binding (assetId + expectedRevision
      // from the check) — retrying it must not create a duplicate asset.
      uploadOne: (item, signal, onProgress) => chatTransferUploadOneFile(deps, ctxForRetry, {
        workspaceId: retryJob.workspaceId,
        productSpaceId: retryJob.productSpaceId,
        projectId: retryJob.projectId,
        filePath: item.sourcePath,
        name: item.name,
        sizeBytes: item.sizeBytes ?? 1,
        checksumSha256: item.sha256 ?? '',
        mode: item.replaceAssetId !== undefined ? 'replace' : 'create',
        ...(item.replaceAssetId !== undefined
          ? { assetId: item.replaceAssetId, expectedRevision: item.replaceExpectedRevision }
          : {}),
        sourceNote: `来自对话${retryJob.sessionTitle ? `：${retryJob.sessionTitle}` : ''}`,
        signal,
        onProgress,
      }),
    }).catch((error: unknown) => {
      // POO-373 (追加3): the executor's own finally lands the job terminal —
      // a rejected retry pass only means the EVENT surface failed; never
      // leave the rejection unhandled.
      deps.platform.logger.error(
        `chat-transfer retry pass for session ${retryJob.sessionId} failed:`,
        error instanceof Error ? error.message : error,
      )
    })
    return { status: 'started' }
  })

  // POO-210: a crashed previous process leaves staging debris under the
  // shared tmp root; this process owns no batches until its first stage
  // call, so registration time is the one safe moment to sweep it.
  void cleanStagingRoot()
}
