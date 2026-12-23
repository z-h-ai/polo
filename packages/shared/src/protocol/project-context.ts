import { z } from 'zod'
import {
  PC_FACT_KINDS,
  PC_FACT_VIEWS,
  PC_LIST_LIMIT_MAX,
  PC_LIST_PROCESSING_FILTERS,
  PC_QUERY_MAX_CHARS,
  PC_SEARCH_SCOPES,
  PC_TAG_MAX_CHARS,
  PcCapabilitiesResponseSchema,
  PcCreateEntryInputSchema,
  PcDeleteEntryInputSchema,
  PcEditLeaseDtoSchema,
  PcEntryRevisionInputSchema,
  PcReadPageResponseSchema,
  PcReadResponseSchema,
  PcRelatedEntriesRequestSchema,
  PcRestoreEntryVersionInputSchema,
  PcRestoreInputSchema,
  PcScopedSearchResponseSchema,
  PcSearchResponseSchema,
  PcSetConfirmedInputSchema,
  PcSetPinnedInputSchema,
  PcUpdateAssetInputSchema,
  PcUpdateEntryInputSchema,
} from '../admin/project-context-contract'

/**
 * Enterprise Project Context (POO-196) wire contracts — the client side.
 *
 * Project assets are an ADMIN control-plane domain (adjudication r1): polo-admin
 * owns membership, metadata, object authorization and the index projection, so
 * every wire shape the AdminClient exchanges is GENERATED in
 * `../admin/project-context-contract.ts` and re-exported here untouched. This
 * file adds only what the RPC boundary needs on top:
 *
 * - the LOCAL_ONLY channel payload schemas (workspace-scoped inputs wrapping
 *   the generated contract schemas);
 * - the `pc_*` transport error codes, re-exported for the transport whitelist
 *   in `./types.ts` (same mechanism as KB_ERROR_CODES);
 * - the persisted `projectAssetRefs` snapshot and the internal-only
 *   `projectModelContext` that travel with a user message (mirrors
 *   the project asset references).
 *
 * Bytes never transit the RPC: the renderer hands over a local file path and
 * the trusted main/server side streams it through the short-lived, object-bound
 * URLs the admin grants — no transfer URL is ever exposed to the renderer.
 */

// The generated contract is the single source of truth for DTO shapes, limits
// and error codes. Re-exporting keeps protocol consumers (transport whitelist,
// electron preload types, server-core) on `@polo-ai/shared/protocol` without a
// second import path — and without ever hand-copying a field.
export * from '../admin/project-context-contract'

// POO-422 (rule 03): the pc_* LOCAL wire codes live in the zod-free leaf
// `./project-context-codes.ts` so the transport whitelist and the Electron
// preload graph can import them without evaluating this module's schema
// chain. Re-exported here — the public surface and the module instance of
// each constant are unchanged.
export { PC_LOCAL_ERROR_CODES, type PcLocalErrorCode } from './project-context-codes'

/**
 * The workspace gate message shape. Every project-context RPC names the local
 * workspace it runs against (same non-blank bound as the KB scope).
 */
const nonBlank = (maxLength: number) => z.string()
  .max(maxLength)
  .refine(value => value.trim().length > 0, 'Must be a non-blank string')

export const PcWorkspaceIdSchema = nonBlank(512)
export const PcProductSpaceIdSchema = nonBlank(512)
// POO-205: the project (not the space) owns its shared-file area — every
// asset RPC now addresses BOTH the organization space and the project inside
// it, so a project's files are unreachable from any other project or space.
export const PcProjectIdSchema = nonBlank(512)
export const PcAssetIdSchema = nonBlank(128)
export const PcUploadIdSchema = nonBlank(128)
// POO-261 r1: fact-entry ids use the same bound as asset ids (entry uuids).
export const PcEntryIdSchema = nonBlank(128)

/** Workspace-only scope shared by every channel. */
export const PcIpcWorkspaceScopeSchema = z.object({
  workspaceId: PcWorkspaceIdSchema,
}).strict()
export type PcIpcWorkspaceScopeInput = z.output<typeof PcIpcWorkspaceScopeSchema>

const PcIpcAssetScopeSchema = PcIpcWorkspaceScopeSchema.extend({
  productSpaceId: PcProductSpaceIdSchema,
  projectId: PcProjectIdSchema,
}).strict()

const PcOptionalVersionSchema = z.number().int().min(1).optional()

/* ------------------------------------------------------------------ */
/* Channel input schemas (LOCAL_ONLY RPC payloads)                     */
/* ------------------------------------------------------------------ */

export const PcListCapabilitiesInputSchema = PcIpcAssetScopeSchema.extend({}).strict()
export type PcListCapabilitiesInput = z.output<typeof PcListCapabilitiesInputSchema>

export const PcGetSummaryInputSchema = PcIpcAssetScopeSchema.extend({}).strict()
export type PcGetSummaryInput = z.output<typeof PcGetSummaryInputSchema>

export const PcListAssetsInputSchema = PcIpcAssetScopeSchema.extend({
  view: z.enum(['active', 'trash']).optional(),
  tag: z.string().max(PC_TAG_MAX_CHARS).optional(),
  pinned: z.enum(['true', 'false']).optional(),
  /** POO-261 r1: `"true"` keeps only files whose CURRENT version is a fact
   * source; `"false"` filters nothing (same as absent). */
  factSource: z.enum(['true', 'false']).optional(),
  /** Current-version content state filter, pushed through to the admin list
   * endpoint so filtering happens BEFORE pagination (consensus X10). */
  processing: z.enum(PC_LIST_PROCESSING_FILTERS).optional(),
  q: z.string().max(PC_QUERY_MAX_CHARS).optional(),
  limit: z.number().int().min(1).max(PC_LIST_LIMIT_MAX).optional(),
  cursor: z.string().max(256).optional(),
}).strict()
export type PcListAssetsInput = z.output<typeof PcListAssetsInputSchema>

export const PcGetAssetInputSchema = PcIpcAssetScopeSchema.extend({
  assetId: PcAssetIdSchema,
  /**
   * POO-450 U3 (POL-403): `true` rides the admin's optional `includeEditLease`
   * query parameter — the response asset gains its `editLease` key (present
   * only when the parameter rode the request; null = no valid marker). Without
   * the key the frozen old shape is requested key-for-key (PEL-08).
   */
  includeEditLease: z.literal(true).optional(),
}).strict()
export type PcGetAssetInput = z.output<typeof PcGetAssetInputSchema>

/* ------------------------------------------------------------------ */
/* POO-450 U3 — the asset edit lease ("正在编辑") channel               */
/* ------------------------------------------------------------------ */

/**
 * POO-450 U3 (POL-403): acquire / renew / release the asset's edit lease.
 * The op picks the admin command; the outcome rides the STRUCTURED result
 * below — never a throw with details (the Electron context bridge strips
 * them), so the renderer can always branch on the downgrade without touching
 * HTTP codes.
 */
export const PcEditLeaseInputSchema = PcIpcAssetScopeSchema.extend({
  assetId: PcAssetIdSchema,
  op: z.enum(['acquire', 'renew', 'release']),
}).strict()
export type PcEditLeaseInput = z.output<typeof PcEditLeaseInputSchema>

/**
 * POO-450 U3 (POL-403) — the edit lease outcome (Plan interface E). The lease
 * DTO is the GENERATED contract's `PcEditLeaseDtoSchema` (re-exported above):
 * `lease` is null when a valid holder blocked the call but the 409 annex was
 * missing or off-contract (the renderer then shows a generic "someone is
 * editing"). `unavailable` means the backend lease feature cannot be reached
 * at all — the renderer must keep editing allowed (UEE-34) and reuse its last
 * known state. `release` answers `{ released }` (idempotent false when
 * nothing of ours was held).
 */
export const PcEditLeaseResultSchema = z.union([
  z.object({
    status: z.literal('held'),
    lease: PcEditLeaseDtoSchema.nullable(),
  }).strict(),
  z.object({
    status: z.literal('held-by-other'),
    lease: PcEditLeaseDtoSchema.nullable(),
  }).strict(),
  z.object({
    status: z.literal('unavailable'),
    reason: z.enum(['not-deployed', 'feature-disabled', 'network']),
  }).strict(),
  z.object({ status: z.literal('forbidden') }).strict(),
  z.object({ released: z.boolean() }).strict(),
])
export type PcEditLeaseResult = z.output<typeof PcEditLeaseResultSchema>

/**
 * The single upload RPC (the renderer never holds a transfer URL): the
 * trusted side creates the asset/upload grants, streams `filePath` straight
 * to the granted URL and completes the upload, answering with the same
 * `{ published, asset }` the admin complete endpoint returns. `mode:
 * 'replace'` requires `assetId` + `expectedRevision` (CAS against the
 * revision the caller saw); those fields must be absent for 'create'.
 */
export const PcUploadFileInputSchema = z.object({
  workspaceId: PcWorkspaceIdSchema,
  productSpaceId: PcProductSpaceIdSchema,
  projectId: PcProjectIdSchema,
  mode: z.enum(['create', 'replace']),
  filePath: z.string().min(1),
  name: nonBlank(512),
  tags: z.array(z.string().min(1).max(64)).max(8).default([]),
  source: z.object({
    kind: z.enum(['file', 'url', 'session', 'connector']),
    note: z.string().max(512).optional(),
  }).strict().optional(),
  sizeBytes: z.number().int().min(1),
  mime: z.string().max(128).optional(),
  checksumSha256: z.string().regex(/^[0-9a-f]{64}$/),
  assetId: z.string().min(1).optional(),
  expectedRevision: z.number().int().min(1).optional(),
  /**
   * POO-385: the renderer-generated id that ties this PUT to a
   * `pc:prepareUpload`-registered control — progress events carry it back and
   * `pc:cancelUpload` aborts this call's byte stream through it. Absent = the
   * legacy single-RPC shape with no progress and no cancel (unchanged).
   */
  uploadToken: z.string().min(8).max(128).optional(),
  /**
   * POO-450 (U5): the bytes come from the project's registered local copy
   * edited IN PLACE — the service advances that record's version instead of
   * re-registering the copy (a re-register answers `same_file` and leaves
   * the record stale). Optional request parameter per the contract header;
   * old servers reject it, so callers must tolerate that failure.
   */
  editedInPlace: z.literal(true).optional(),
}).strict()
export type PcUploadFileInput = z.output<typeof PcUploadFileInputSchema>

/* ------------------------------------------------------------------ */
/* POO-385 — the upload engine channels (prepare / progress / cancel)  */
/* ------------------------------------------------------------------ */

/**
 * POO-385: ONE streamed size+sha256 pass over a local file in the MAIN
 * process (the renderer never whole-reads a file to hash it again). The
 * optional `uploadToken` pre-registers this upload's control so the later
 * `pcUploadFile({ uploadToken })` rides the SAME abort signal and pushes
 * `pc:uploadProgress` back to THIS client. `mime` derives from the file
 * name (declared wins when the caller knows better) — the same single
 * source (`mimeFromName`) every other upload entry reads.
 */
export const PcPrepareUploadInputSchema = z.object({
  filePath: z.string().min(1).max(4_096),
  mime: z.string().min(1).max(128).optional(),
  uploadToken: z.string().min(8).max(128).optional(),
}).strict()
export type PcPrepareUploadInput = z.output<typeof PcPrepareUploadInputSchema>

export const PcPrepareUploadResponseSchema = z.object({
  sizeBytes: z.number().int().min(0),
  mime: z.string().min(1).max(128),
  checksumSha256: z.string().regex(/^[0-9a-f]{64}$/),
}).strict()
export type PcPrepareUploadResponse = z.output<typeof PcPrepareUploadResponseSchema>

/** POO-385: throttled PUT progress (≥200 ms between pushes), keyed by the
 * upload token the renderer chose. */
export const PcUploadProgressEventSchema = z.object({
  uploadToken: z.string().min(8).max(128),
  sentBytes: z.number().int().min(0),
  totalBytes: z.number().int().min(1),
}).strict()
export type PcUploadProgressEvent = z.output<typeof PcUploadProgressEventSchema>

export const PcCancelUploadInputSchema = z.object({
  uploadToken: z.string().min(8).max(128),
}).strict()
export type PcCancelUploadInput = z.output<typeof PcCancelUploadInputSchema>

/** `cancelled:false` = no in-flight control under this token (already settled
 * or never prepared) — a benign late cancel, not an error. */
export const PcCancelUploadResponseSchema = z.object({
  cancelled: z.boolean(),
}).strict()
export type PcCancelUploadResponse = z.output<typeof PcCancelUploadResponseSchema>

export const PcUpdateAssetIpcSchema = z.object({
  workspaceId: PcWorkspaceIdSchema,
  productSpaceId: PcProductSpaceIdSchema,
  projectId: PcProjectIdSchema,
  assetId: PcAssetIdSchema,
  input: PcUpdateAssetInputSchema,
}).strict()
export type PcUpdateAssetIpcInput = z.output<typeof PcUpdateAssetIpcSchema>

export const PcSetConfirmedIpcSchema = z.object({
  workspaceId: PcWorkspaceIdSchema,
  productSpaceId: PcProductSpaceIdSchema,
  projectId: PcProjectIdSchema,
  assetId: PcAssetIdSchema,
  input: PcSetConfirmedInputSchema,
}).strict()
export type PcSetConfirmedIpcInput = z.output<typeof PcSetConfirmedIpcSchema>

export const PcSetPinnedIpcSchema = z.object({
  workspaceId: PcWorkspaceIdSchema,
  productSpaceId: PcProductSpaceIdSchema,
  projectId: PcProjectIdSchema,
  assetId: PcAssetIdSchema,
  input: PcSetPinnedInputSchema,
}).strict()
export type PcSetPinnedIpcInput = z.output<typeof PcSetPinnedIpcSchema>

export const PcTrashAssetIpcSchema = z.object({
  workspaceId: PcWorkspaceIdSchema,
  productSpaceId: PcProductSpaceIdSchema,
  projectId: PcProjectIdSchema,
  assetId: PcAssetIdSchema,
  expectedRevision: z.number().int().min(1),
}).strict()
export type PcTrashAssetIpcInput = z.output<typeof PcTrashAssetIpcSchema>

export const PcRestoreIpcSchema = z.object({
  workspaceId: PcWorkspaceIdSchema,
  productSpaceId: PcProductSpaceIdSchema,
  projectId: PcProjectIdSchema,
  assetId: PcAssetIdSchema,
  input: PcRestoreInputSchema,
}).strict()
export type PcRestoreIpcInput = z.output<typeof PcRestoreIpcSchema>

/**
 * Download-to-disk RPC: the trusted side fetches the short-lived attachment
 * grant and streams the object to `targetPath`, answering with the absolute
 * `savedPath` the renderer may reveal/open.
 */
export const PcDownloadAssetInputSchema = z.object({
  workspaceId: PcWorkspaceIdSchema,
  productSpaceId: PcProductSpaceIdSchema,
  projectId: PcProjectIdSchema,
  assetId: PcAssetIdSchema,
  version: PcOptionalVersionSchema,
  targetPath: z.string().min(1),
}).strict()
export type PcDownloadAssetInput = z.output<typeof PcDownloadAssetInputSchema>

export const PcDownloadFileOutputSchema = z.object({
  savedPath: z.string(),
}).strict()
export type PcDownloadFileOutput = z.output<typeof PcDownloadFileOutputSchema>

export const PcReadAssetIpcSchema = z.object({
  workspaceId: PcWorkspaceIdSchema,
  productSpaceId: PcProductSpaceIdSchema,
  projectId: PcProjectIdSchema,
  assetId: PcAssetIdSchema,
  version: PcOptionalVersionSchema,
  /** POO-261 r1: present = paged read (PcReadPageResponse shape); absent =
   * the frozen legacy read shape. Character offset into the readable text,
   * ≥ 0. */
  offset: z.number().int().min(0).optional(),
}).strict()
export type PcReadAssetIpcInput = z.output<typeof PcReadAssetIpcSchema>

export const PcGetPreviewUrlIpcSchema = z.object({
  workspaceId: PcWorkspaceIdSchema,
  productSpaceId: PcProductSpaceIdSchema,
  projectId: PcProjectIdSchema,
  assetId: PcAssetIdSchema,
  version: PcOptionalVersionSchema,
}).strict()
export type PcGetPreviewUrlIpcInput = z.output<typeof PcGetPreviewUrlIpcSchema>

/**
 * POO-261 C6 (D10): fetch ONE project file's CURRENT version into the
 * on-device project folder (`~/Polo/项目文件/<空间>/<项目>/`). The renderer
 * contributes ids only — the space/project NAME path components are derived
 * on the trusted side from the committed fence and the session record
 * (red line ⑦), and `sessionId` must be bound to the requested project.
 * Local registry/disk failures ride the `pc_local_file_failed` code.
 */
export const PcFetchProjectFileInputSchema = PcIpcAssetScopeSchema.extend({
  /** Absent when the files pane fetches before any chat session exists —
   * the trusted side falls back to the project id for the folder name. */
  sessionId: nonBlank(512).optional(),
  assetId: PcAssetIdSchema,
  /**
   * POO-304 (D5): `true` = the caller has already cleared the >50 MB
   * confirmation (the row-menu 「下载到本机」 and the Agent `original:true`
   * read pass it; the tab's click-through flow leaves it absent so the FIRST
   * oversized ask returns `needsConfirm` instead of spending the bytes).
   */
  largeFileConfirmed: z.boolean().optional(),
  /**
   * POO-304 (D5): `true` = when the asset record or the download grant is
   * unreachable because the admin service is down, answer from the local
   * registry copy (read-only, no network) with `unverified: true` instead of
   * failing. Only the tab content flow passes it — the row menu and the tool
   * keep the strict error.
   */
  offlineFallback: z.boolean().optional(),
}).strict()
export type PcFetchProjectFileInput = z.output<typeof PcFetchProjectFileInputSchema>

/**
 * POO-304 (D5): the fetch answer is now a UNION —
 * - the saved shape (the legacy `{path, version, name, reused}`), optionally
 *   carrying `unverified: true` when the copy came from the offline fallback
 *   and its currency could not be checked against the server;
 * - the oversized gate's `needsConfirm` shape: NO bytes were written and the
 *   registry was not touched; the caller re-asks with
 *   `largeFileConfirmed: true` to proceed.
 */
export const PcFetchProjectFileOutputSchema = z.union([
  z.object({
    /** Absolute local path — the renderer may reveal/open it. */
    path: z.string().min(1),
    version: z.number().int().min(1),
    name: z.string(),
    /** True when the registered copy was already the current version and was
     * reused without a download. */
    reused: z.boolean(),
    /** 收口 (rule 15 盲区门): the REUSED copy's byte size on disk — the
     * render gates judge registered oversized copies against the same 100 MB
     * rule (a fresh download carries no size here; its grant already drove
     * the >50 MB confirm gate). */
    sizeBytes: z.number().int().positive().optional(),
    /** POO-304 (D5): true when the copy came from the OFFLINE registry
     * fallback — present on disk, but the server could not be asked whether
     * it is still the current version. */
    unverified: z.literal(true).optional(),
  }).strict(),
  z.object({
    needsConfirm: z.literal(true),
    /** The download grant's size in bytes (decimal MB threshold arithmetic). */
    sizeBytes: z.number().int().positive(),
    version: z.number().int().min(1),
    name: z.string(),
  }).strict(),
])
export type PcFetchProjectFileOutput = z.output<typeof PcFetchProjectFileOutputSchema>

export const PcSearchAssetsInputSchema = PcIpcAssetScopeSchema.extend({
  q: nonBlank(PC_QUERY_MAX_CHARS),
  tag: z.string().max(PC_TAG_MAX_CHARS).optional(),
  /** POO-261 r1: scope the search. Absent = the frozen legacy whole-surface
   * response (tag-bearing asset hits); present = the scoped response whose
   * hits discriminate on `kind` (asset | entry), and the `tag` branch never
   * applies. */
  scope: z.enum(PC_SEARCH_SCOPES).optional(),
  limit: z.number().int().min(1).max(PC_LIST_LIMIT_MAX).optional(),
}).strict()
export type PcSearchAssetsInput = z.output<typeof PcSearchAssetsInputSchema>

export const PcRebuildInputSchema = PcIpcAssetScopeSchema.extend({}).strict()
export type PcRebuildInput = z.output<typeof PcRebuildInputSchema>

/**
 * POO-215 U5: retry the index pipeline for ONE failed asset (admin
 * `POST …/assets/{assetId}/index-retry`, C4 — the response reuses the
 * rebuild shape `{ jobId }`, no new error code). Scope + assetId only.
 */
export const PcIndexRetryInputSchema = PcIpcAssetScopeSchema.extend({
  assetId: PcAssetIdSchema,
}).strict()
export type PcIndexRetryInput = z.output<typeof PcIndexRetryInputSchema>

/**
 * POO-215 U6: the capabilities `parsing` block is a poo215-contract-r1
 * addition. The GENERATED contract keeps it required (it mirrors the new
 * admin), but the CLIENT must tolerate an older admin
 * (poo196-contract-r2) that answers without it — so the read path parses
 * through this projection where `parsing` is optional, and the upload UI
 * degrades to static conservative copy when it is absent. The GENERATED
 * file itself is byte-checked (`--check`) and never hand-edited.
 */
export const PcCapabilitiesCompatSchema = PcCapabilitiesResponseSchema.extend({
  parsing: PcCapabilitiesResponseSchema.shape.parsing.optional(),
}).strict()
export type PcCapabilitiesCompat = z.output<typeof PcCapabilitiesCompatSchema>

/* ------------------------------------------------------------------ */
/* POO-261 r1: paged read / scoped search compat projections           */
/* ------------------------------------------------------------------ */

/**
 * POO-261 r1 read: the admin answers the frozen legacy shape when the request
 * carries no `offset`, and the paged shape (`name`/`layer`/`nextOffset`) when
 * it does. The transport parses through this union and branches on the
 * presence of `nextOffset` — same protocol-layer projection discipline as
 * `PcCapabilitiesCompatSchema`; the GENERATED contract file stays untouched.
 */
export const PcReadResponseCompatSchema = z.union([
  PcReadResponseSchema,
  PcReadPageResponseSchema,
])
export type PcReadResponseCompat = z.output<typeof PcReadResponseCompatSchema>

/**
 * POO-261 r1 search: no `scope` → the frozen legacy tag-bearing response;
 * `scope` present → the scoped response whose hits discriminate on `kind`
 * (asset | entry). A shape never parses as the other (legacy hits carry
 * `tags` and no `kind`; scoped hits carry `kind` and the envelope carries
 * `scope`), so the union is unambiguous.
 */
export const PcSearchResponseCompatSchema = z.union([
  PcSearchResponseSchema,
  PcScopedSearchResponseSchema,
])
export type PcSearchResponseCompat = z.output<typeof PcSearchResponseCompatSchema>

/* ------------------------------------------------------------------ */
/* POO-261 r1: fact sources, entry family, facts page, digest          */
/* (LOCAL_ONLY channel payloads over the generated contract)           */
/* ------------------------------------------------------------------ */

/** POO-261 r1: version history of ONE asset (admin
 * `GET …/assets/{assetId}/versions`) — rows newest first, names resolved at
 * read time. Scope + assetId only; the response is the contract's
 * `PcAssetVersionsResponseSchema` (re-exported above). */
export const PcListAssetVersionsInputSchema = PcIpcAssetScopeSchema.extend({
  assetId: PcAssetIdSchema,
}).strict()
export type PcListAssetVersionsInput = z.output<typeof PcListAssetVersionsInputSchema>

/** The unified facts page (`GET /facts`): `view` selects active/archived/
 * trash, `kind` splits entries vs files (archived and trash list entries
 * only). Filters optional — the contract defaults apply server-side; the
 * response is `PcFactsResponseSchema`. */
export const PcListFactsInputSchema = PcIpcAssetScopeSchema.extend({
  view: z.enum(PC_FACT_VIEWS).optional(),
  kind: z.enum(PC_FACT_KINDS).optional(),
  q: z.string().max(PC_QUERY_MAX_CHARS).optional(),
  limit: z.number().int().min(1).max(PC_LIST_LIMIT_MAX).optional(),
  cursor: z.string().max(256).optional(),
}).strict()
export type PcListFactsInput = z.output<typeof PcListFactsInputSchema>

/** Cached project digest (`GET /digest`): `ready=false` means the client
 * phrases "content is still being organized" from `fileNames`; the response
 * is `PcDigestResponseSchema`. Scope only. */
export const PcGetDigestInputSchema = PcIpcAssetScopeSchema.extend({}).strict()
export type PcGetDigestInput = z.output<typeof PcGetDigestInputSchema>

/**
 * POO-261 r1 fact-entry family. Every command RPC wraps the GENERATED input
 * schema under `input` (same discipline as `PcUpdateAssetIpcSchema`) — no
 * field is ever hand-copied. All CAS commands ride `expectedRevision`; every
 * mutation answers `PcEntryMutationResponseSchema`, the history channels
 * answer `PcEntryVersionsResponseSchema` / `PcEntryVersionResponseSchema`
 * (re-exported above, nothing to add at this layer).
 */

/** `POST /entries` — create from the entry editor or the distill card. */
export const PcCreateEntryIpcSchema = PcIpcAssetScopeSchema.extend({
  input: PcCreateEntryInputSchema,
}).strict()
export type PcCreateEntryIpcInput = z.output<typeof PcCreateEntryIpcSchema>

/** `GET /entries/{entryId}` — the full entry (list rows carry the summary). */
export const PcGetEntryInputSchema = PcIpcAssetScopeSchema.extend({
  entryId: PcEntryIdSchema,
}).strict()
export type PcGetEntryInput = z.output<typeof PcGetEntryInputSchema>

/** `PATCH /entries/{entryId}` — whole-replacement edit with CAS. */
export const PcUpdateEntryIpcSchema = PcIpcAssetScopeSchema.extend({
  entryId: PcEntryIdSchema,
  input: PcUpdateEntryInputSchema,
}).strict()
export type PcUpdateEntryIpcInput = z.output<typeof PcUpdateEntryIpcSchema>

/** `DELETE /entries/{entryId}` — move to the trash (CAS; 30-day retention). */
export const PcDeleteEntryIpcSchema = PcIpcAssetScopeSchema.extend({
  entryId: PcEntryIdSchema,
  input: PcDeleteEntryInputSchema,
}).strict()
export type PcDeleteEntryIpcInput = z.output<typeof PcDeleteEntryIpcSchema>

/** `GET /entries/{entryId}/versions` — history rows, newest first. */
export const PcListEntryVersionsInputSchema = PcIpcAssetScopeSchema.extend({
  entryId: PcEntryIdSchema,
}).strict()
export type PcListEntryVersionsInput = z.output<typeof PcListEntryVersionsInputSchema>

/** `GET /entries/{entryId}/versions/{version}` — one history row with the
 * full body. */
export const PcGetEntryVersionInputSchema = PcIpcAssetScopeSchema.extend({
  entryId: PcEntryIdSchema,
  version: z.number().int().min(1),
}).strict()
export type PcGetEntryVersionInput = z.output<typeof PcGetEntryVersionInputSchema>

/** `POST /entries/{entryId}/restore-version` — bring an old version back by
 * writing a NEW `restore` history row (history is never rewritten). */
export const PcRestoreEntryVersionIpcSchema = PcIpcAssetScopeSchema.extend({
  entryId: PcEntryIdSchema,
  input: PcRestoreEntryVersionInputSchema,
}).strict()
export type PcRestoreEntryVersionIpcInput = z.output<typeof PcRestoreEntryVersionIpcSchema>

/** `POST /entries/{entryId}/archive` — archived entries are read-only. */
export const PcArchiveEntryIpcSchema = PcIpcAssetScopeSchema.extend({
  entryId: PcEntryIdSchema,
  input: PcEntryRevisionInputSchema,
}).strict()
export type PcArchiveEntryIpcInput = z.output<typeof PcArchiveEntryIpcSchema>

/** `POST /entries/{entryId}/unarchive`. */
export const PcUnarchiveEntryIpcSchema = PcIpcAssetScopeSchema.extend({
  entryId: PcEntryIdSchema,
  input: PcEntryRevisionInputSchema,
}).strict()
export type PcUnarchiveEntryIpcInput = z.output<typeof PcUnarchiveEntryIpcSchema>

/** `POST /entries/{entryId}/restore` — out of the trash back to
 * `preTrashStatus`; 410 `pc_trash_expired` past the retention window. */
export const PcRestoreEntryIpcSchema = PcIpcAssetScopeSchema.extend({
  entryId: PcEntryIdSchema,
  input: PcEntryRevisionInputSchema,
}).strict()
export type PcRestoreEntryIpcInput = z.output<typeof PcRestoreEntryIpcSchema>

/** `POST /entries/related` — the save-time precheck the entry editor and the
 * distill card run per draft. `pc_library_not_ready` degrades quietly; the
 * response is `PcRelatedEntriesResponseSchema`. */
export const PcRelatedEntriesIpcSchema = PcIpcAssetScopeSchema.extend({
  input: PcRelatedEntriesRequestSchema,
}).strict()
export type PcRelatedEntriesIpcInput = z.output<typeof PcRelatedEntriesIpcSchema>

/* ------------------------------------------------------------------ */
/* POO-210 batch upload staging (LOCAL_ONLY, transport-layer only)     */
/* ------------------------------------------------------------------ */

/**
 * D5's submit budget: the batch checklist's DEFAULT selection never exceeds
 * this many entries. The overflow stays listed and unchecked — the caller
 * explains (`defaultedDown`), never silently drops.
 */
export const PC_BATCH_SUBMIT_MAX = 500

/**
 * The batch upload entry list (zip unpack / folder scan). Deliberately NOT
 * part of the admin project-context contract: staging happens entirely on
 * the trusted local side — the admin never sees a batch, only the resulting
 * `pcUploadFile` calls, one per entry, in the unchanged single-file shape.
 * `reason` is the stable exclusion vocabulary the renderer maps to copy;
 * `stagedPath` is a real local file the upload RPC streams ("" for entries
 * that cannot be uploaded at all) — a zip entry name never becomes a
 * filesystem path here. A zip batch's LAST entry is the archive itself
 * (D3c): `included: false`, uploading the original file if the user checks it.
 */
export const PC_BATCH_EXCLUSION_REASONS = [
  'hidden',
  'dependency_dir',
  'binary_format',
  'empty',
  'too_large',
  'symlink',
] as const
export type PcBatchExclusionReason = (typeof PC_BATCH_EXCLUSION_REASONS)[number]

export const PcBatchSourceEntrySchema = z.object({
  entryId: z.string().min(1),
  sourcePath: z.string(),
  displayName: z.string().min(1),
  sizeBytes: z.number().int().min(0),
  included: z.boolean(),
  reason: z.enum(PC_BATCH_EXCLUSION_REASONS).nullable(),
  stagedPath: z.string(),
}).strict()
export type PcBatchSourceEntry = z.output<typeof PcBatchSourceEntrySchema>

export const PcStageZipBatchInputSchema = PcIpcAssetScopeSchema.extend({
  zipPath: z.string().min(1),
  maxEntryBytes: z.number().int().min(1),
}).strict()
export type PcStageZipBatchInput = z.output<typeof PcStageZipBatchInputSchema>

export const PcStagedZipBatchResponseSchema = z.object({
  batchId: z.string().regex(/^[0-9a-f]{32}$/),
  entries: z.array(PcBatchSourceEntrySchema),
  /** True when the entry count hit the scan ceiling — the caller must say so. */
  truncated: z.boolean(),
}).strict()
export type PcStagedZipBatchResponse = z.output<typeof PcStagedZipBatchResponseSchema>

export const PcScanFolderInputSchema = PcIpcAssetScopeSchema.extend({
  folderPath: z.string().min(1),
  maxEntryBytes: z.number().int().min(1),
}).strict()
export type PcScanFolderInput = z.output<typeof PcScanFolderInputSchema>

export const PcScanFolderResponseSchema = z.object({
  entries: z.array(PcBatchSourceEntrySchema),
  truncated: z.boolean(),
}).strict()
export type PcScanFolderResponse = z.output<typeof PcScanFolderResponseSchema>

export const PcStageCleanupInputSchema = z.object({
  batchId: z.string().regex(/^[0-9a-f]{32}$/),
}).strict()
export type PcStageCleanupInput = z.output<typeof PcStageCleanupInputSchema>

export const PcStageCleanupResponseSchema = z.object({
  cleaned: z.boolean(),
}).strict()
export type PcStageCleanupResponse = z.output<typeof PcStageCleanupResponseSchema>

/* ------------------------------------------------------------------ */
/* Message-borne payloads (project asset references)                  */
/* ------------------------------------------------------------------ */

/**
 * The persisted per-reference snapshot attached to a user message when the
 * composer carried an @ project-asset mention. The SERVER resolves each
 * mention at send time and stamps the outcome here — `status` tells the
 * renderer which references did not resolve (adjudication D7), and `snippet`
 * is a bounded excerpt of the resolved content. Persisted with the message
 * record; a point-in-time snapshot that later asset changes never rewrite.
 * The type lives here (not in @polo-ai/core) because only the client wire
 * needs it today.
 */
export const PcProjectAssetReferenceSchema = z.object({
  assetId: z.string().min(1),
  version: z.number().int().min(1),
  name: z.string().max(512),
  status: z.enum(['ok', 'missing', 'stale', 'failed']),
  snippet: z.string().max(2_000).nullable(),
}).strict()
export type ProjectAssetReference = z.output<typeof PcProjectAssetReferenceSchema>

/**
 * Server-assembled project-context injection for this turn — staged by the
 * SessionManager for a ONE-SHOT prompt injection, exactly like
 * the resolved project model context. Internal only: never persisted, never part of the message
 * record, and a client-supplied value is always dropped.
 */
export const PcProjectModelContextSchema = z.object({
  block: z.string(),
  docs: z.number().int().min(0),
  bytes: z.number().int().min(0),
}).strict()
export type PcProjectModelContext = z.output<typeof PcProjectModelContextSchema>
