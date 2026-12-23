// GENERATED FILE — do not edit by hand.
// Source of truth: polo-admin `src/lib/project-context/contracts.ts`.
// Contract: poo261-contract-r1 · source sha256: 9dfadf3903f1b8dec649b1644fd0fb0e6b79b96cd41b93cc0c680ea63f6eee9a
// Regenerate: `tsx scripts/export-project-context-contract.ts <this-file>` (polo-admin repo);
// `--check` verifies no drift between the two repos.
import { z } from 'zod'

/**
 * POO-196 project-context HTTP contract — the SINGLE SOURCE OF TRUTH.
 *
 * Every wire shape the admin project-context surface exchanges with the Polo
 * client lives here. `scripts/export-project-context-contract.ts` transforms
 * this file deterministically into the client's
 * `packages/shared/src/admin/project-context-contract.ts`, so neither repo
 * ever hand-maintains a second copy of a field. Rules that keep the transform
 * honest:
 *
 * - self-contained: `zod` is the ONLY import; no Prisma, no admin runtime
 *   types, no `@/` aliases;
 * - wire-neutral: no vendor vocabulary (COS / OpenViking / presign) appears
 *   in any identifier, error code or comment that the transform copies;
 * - every object schema is `.strict()` — an unknown field is a contract
 *   breach, not an extension point.
 *
 * Architecture (POO-196 adjudication r1, binding): polo-admin is the ONLY
 * control plane for enterprise project assets — membership, metadata,
 * object authorization, index projection, async jobs and audit all live
 * server-side. Bytes go directly between the client and object storage via
 * short-lived, admin-signed, object-and-action-bound URLs; no long-lived
 * credential is ever handed to a client. The database (Prisma) is the sole
 * metadata authority; object storage keeps version originals; the project
 * index library is a rebuildable projection.
 */

/** Bumped with every wire-visible change; the client artifact records it.
 * poo261-contract-r1 (POO-261 admin R1): the facts surface — fact entries and
 * their versions, scoped search, offset reads, /facts and /digest. Old-shape
 * responses are FROZEN (a v0.43.x client strict-parses them); new shapes ride
 * only new paths or a new request parameter. `tags`/`pinned`/`pinnedAt` on
 * PcAssetDto become optional (R1 keeps emitting them; v0.44 tolerates their
 * absence; R2 removes them). Evolution rule unchanged: append, never rename. */
export const PC_CONTRACT_VERSION = "poo261-contract-r1";

/**
 * The error codes this surface may put on the wire. The client's i18n and
 * recovery UI branch on these; the transport of the admin HTTP client maps
 * anything outside the list to a neutral generic failure. Codes are stable:
 * never rename, only append.
 */
export const PC_ERROR_CODES = [
  "pc_forbidden",
  "pc_not_found",
  "pc_feature_disabled",
  "pc_read_only",
  "pc_library_not_ready",
  "pc_validation_error",
  "pc_revision_conflict",
  "pc_replace_not_uploader",
  "pc_confirmed_required",
  "pc_upload_not_found",
  "pc_upload_expired",
  "pc_upload_too_large",
  "pc_upload_failed",
  "pc_content_not_indexed",
  "pc_trash_expired",
  // POL-403 edit lease: acquire/renew ran into ANOTHER member's still-valid
  // marker (or a release was attempted on one). 409; details.editLease
  // carries the current valid holder.
  "pc_edit_lease_held",
  // Client-side transport codes (adjudication D7): an unreachable admin and
  // a signed-out member are distinct, actionable states.
  "pc_service_unavailable",
  "pc_signin_required",
] as const;
export type PcErrorCode = (typeof PC_ERROR_CODES)[number];

/* ------------------------------------------------------------------ */
/* Shared vocabulary                                                   */
/* ------------------------------------------------------------------ */

export const PC_ROLES = ["owner", "manager", "member"] as const;
export type PcRole = (typeof PC_ROLES)[number];

/** Asset lifecycle. `purging`/`purged` exist server-side only — the wire
 * never advertises them; a purged asset reads as `pc_not_found`. */
export const PC_ASSET_STATUSES = ["active", "trashed"] as const;
export type PcAssetStatus = (typeof PC_ASSET_STATUSES)[number];

/** Content-processing state of one version. POO-215 semantic narrowing —
 * `unsupported` = stored and downloadable, never full-text searchable, and
 * the parse engine cannot handle the format either (no engine upgrade will
 * index it); `failed` = an engine-parsed import that did not complete — the
 * original stays downloadable and the single-asset index-retry endpoint
 * re-queues it (no percent progress exists; `processing` may last minutes
 * for large documents). */
export const PC_PROCESSING_STATES = ["processing", "indexed", "failed", "unsupported"] as const;
export type PcProcessingState = (typeof PC_PROCESSING_STATES)[number];

/** List-filter vocabulary for the CURRENT version's processing state.
 * `available` = indexed + unsupported (a stored file that cannot be indexed
 * is still usable — never relabelled as full-text searchable); an asset whose
 * first version is not published yet counts as `processing`. The list
 * endpoint applies this BEFORE pagination so a filter answers over the whole
 * library, not the loaded page. */
export const PC_LIST_PROCESSING_FILTERS = ["processing", "indexed", "failed", "unsupported", "available"] as const;
export type PcListProcessingFilter = (typeof PC_LIST_PROCESSING_FILTERS)[number];

/** POO-261 r1 — content layers. `fact` = a fact SOURCE: an asset whose
 * CURRENT version is confirmed, or a fact entry (always fact). `material` =
 * everything else. A file's layer follows its current version's confirmation
 * and can change when a replacement resets it. */
export const PC_FACT_LAYERS = ["fact", "material"] as const;
export type PcFactLayer = (typeof PC_FACT_LAYERS)[number];

/** POO-261 r1 — scoped search. `files` = every active file's current version
 * in the project (fact sources included); `facts` = active fact entries plus
 * the files whose current version is a fact source. */
export const PC_SEARCH_SCOPES = ["files", "facts"] as const;
export type PcSearchScope = (typeof PC_SEARCH_SCOPES)[number];

/** POO-261 r1 — fact entry lifecycle. `trashed` entries are recoverable for
 * the same 30-day retention as assets (PC_TRASH_RETENTION_MS), then purged
 * with their history. */
export const PC_ENTRY_STATUSES = ["active", "archived", "trashed"] as const;
export type PcEntryStatus = (typeof PC_ENTRY_STATUSES)[number];

/** POO-261 r1 — why a history row exists. Restoring an old version writes a
 * NEW `restore` row (history is never rewritten). */
export const PC_ENTRY_HISTORY_KINDS = ["create", "edit", "restore"] as const;
export type PcEntryHistoryKind = (typeof PC_ENTRY_HISTORY_KINDS)[number];

/** POO-261 r1 — derived source staleness (read-time only, never a stored
 * state): the referenced file version was replaced (`updated`) or the source
 * file is gone (`deleted`). */
export const PC_ENTRY_SOURCE_NOTICES = ["updated", "deleted"] as const;
export type PcEntrySourceNotice = (typeof PC_ENTRY_SOURCE_NOTICES)[number];

/** POO-261 r1 — the unified facts page views. Archived and trash views list
 * entries only (files have their own surface). */
export const PC_FACT_VIEWS = ["active", "archived", "trash"] as const;
export type PcFactView = (typeof PC_FACT_VIEWS)[number];
export const PC_FACT_KINDS = ["all", "entries", "files"] as const;
export type PcFactKind = (typeof PC_FACT_KINDS)[number];

/**
 * Preset tag ids. Tags on the wire are stable ids for presets plus
 * member-defined free names. `confirmed` is deliberately NOT expressible as a
 * tag: it is a controlled, version-bound state with its own endpoints
 * (adjudication D1) — a client cannot sneak it into `tags` and any attempt is
 * a validation error. Display names for preset ids come from the client i18n,
 * never from the wire.
 */
export const PC_PRESET_TAG_IDS = [
  "source",
  "stage",
  "requirement",
  "design",
  "tech",
  "meeting",
  "data",
] as const;
export type PcPresetTagId = (typeof PC_PRESET_TAG_IDS)[number];
/** Reserved id that members cannot use as a custom tag nor send in `tags`. */
export const PC_CONTROLLED_TAG_ID = "confirmed";

/** Bound tag entry the list/summary endpoints return: preset ids ride as-is,
 * custom names are normalized (trimmed, whitespace-collapsed) and lowercased
 * for the id slot while `label` carries the member-facing original. */
export const PcTagSchema = z
  .object({
    id: z.string().min(1).max(64),
    label: z.string().min(1).max(64),
    preset: z.boolean(),
  })
  .strict();
export type PcTag = z.output<typeof PcTagSchema>;

/* ------------------------------------------------------------------ */
/* Wire limits (validated here, enforced server-side beyond this)      */
/* ------------------------------------------------------------------ */

export const PC_NAME_MAX_CHARS = 512;
export const PC_TAG_MAX_COUNT = 8;
export const PC_TAG_MAX_CHARS = 64;
export const PC_QUERY_MAX_CHARS = 2_048;
export const PC_SOURCE_NOTE_MAX_CHARS = 512;
export const PC_LIST_LIMIT_MAX = 100;
export const PC_LIST_LIMIT_DEFAULT = 50;
/** Hard ceiling for `read` text bodies on the wire (bytes, UTF-8). */
export const PC_READ_MAX_BYTES = 512 * 1024;
/** Hard ceiling for the bounded project summary (chars). */
export const PC_SUMMARY_MAX_CHARS = 4_000;
export const PC_RECENT_LIMIT = 5;
/** Trash retention: 30 × 24 hours from `trashedAt` (adjudication D6). */
export const PC_TRASH_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/** POO-261 r1 — fact entry bounds (JS string length, matching the DB
 * `char_length` checks; titles additionally trimmed non-blank). */
export const PC_ENTRY_TITLE_MAX_CHARS = 200;
export const PC_ENTRY_BODY_MAX_CHARS = 10_000;
export const PC_ENTRY_BODY_PREVIEW_MAX_CHARS = 200;
/** POO-261 r1 — related-entries snippet bound (chars). */
export const PC_ENTRY_SNIPPET_MAX_CHARS = 200;
/** POO-261 r1 — related-entries answer size ceiling. */
export const PC_RELATED_ENTRIES_MAX = 5;
/** POO-261 r1 — digest file-name fallback list ceiling. */
export const PC_DIGEST_FILE_NAMES_MAX = 100;
/** Short-lived download/preview grants: default 60s, ceiling 300s (D3.1.6). */
export const PC_DOWNLOAD_TTL_DEFAULT_SECONDS = 60;
export const PC_DOWNLOAD_TTL_MAX_SECONDS = 300;
/** Upload PUT grants: default 10 minutes (D3.1.6). */
export const PC_UPLOAD_GRANT_TTL_SECONDS = 600;
/** POL-403 edit lease: one "editing" marker stays valid this long after its
 * last acquire/renew, then reads (and conflicts) as absent — a holder who
 * walks away never locks the file permanently. Server-side validity is the
 * single `expiresAt > now` comparison; this constant only sizes it. */
export const PC_EDIT_LEASE_TTL_SECONDS = 300;
/** POL-403 edit lease: the advised client renew cadence so an active editing
 * session never lapses. Advisory only — the server enforces no rate limit
 * and accepts a renew at any cadence. */
export const PC_EDIT_LEASE_RENEW_INTERVAL_SECONDS = 30;

/* ------------------------------------------------------------------ */
/* Primitives                                                          */
/* ------------------------------------------------------------------ */

const tagIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(PC_TAG_MAX_CHARS)
  .refine(
    (value) => value === normalizeTagId(value),
    "Tag id must already be normalized",
  );
const tagLabelSchema = z.string().trim().min(1).max(PC_TAG_MAX_CHARS);

/** Normalization shared by every tag entry point: presets keep their id,
 * custom names collapse internal whitespace. Exported for the service and
 * mirrored verbatim by the client contract (the transform copies it). */
export function normalizeTagId(raw: string): string {
  return raw.trim().replace(/\s+/g, " ").toLowerCase();
}

/** Validates a member-supplied tag list: deduped, bounded, never containing
 * the controlled id, custom ids never colliding with preset ids. Returns the
 * normalized `{ id, label, preset }` entries. */
export function parseTagList(
  raw: readonly string[],
): { ok: true; tags: PcTag[] } | { ok: false; reason: string } {
  if (raw.length > PC_TAG_MAX_COUNT) {
    return { ok: false, reason: `At most ${PC_TAG_MAX_COUNT} tags are allowed` };
  }
  const seen = new Set<string>();
  const tags: PcTag[] = [];
  for (const entry of raw) {
    const label = tagLabelSchema.safeParse(entry);
    if (!label.success) return { ok: false, reason: "Tag labels must be 1-64 characters" };
    const trimmed = label.data;
    const id = normalizeTagId(trimmed);
    if (id === PC_CONTROLLED_TAG_ID) {
      return { ok: false, reason: "This tag is managed by the project and cannot be set manually" };
    }
    if (seen.has(id)) continue;
    const preset = (PC_PRESET_TAG_IDS as readonly string[]).includes(id);
    if (!tagIdSchema.safeParse(id).success) {
      return { ok: false, reason: "Tag id normalization failed" };
    }
    seen.add(id);
    tags.push({ id, label: trimmed, preset });
  }
  return { ok: true, tags };
}

const nonBlank = (max: number) =>
  z.string().trim().min(1).max(max);

/* ------------------------------------------------------------------ */
/* Capability discovery                                                */
/* ------------------------------------------------------------------ */

export const PcCapabilitiesResponseSchema = z
  .object({
    featureEnabled: z.boolean(),
    /** Present only when featureEnabled is false: why the surface is closed. */
    disabledReason: z.enum(["not_configured", "storage_unavailable"]).optional(),
    role: z.enum(PC_ROLES),
    canManage: z.boolean(),
    /** Enterprise aggregate currently accepts project writes (D7). */
    canShare: z.boolean(),
    library: z.object({ status: z.enum(["none", "provisioning", "ready", "failed"]) }).strict(),
    /** User-actionable limits (no engine vocabulary, D1/R8a). */
    limits: z
      .object({
        maxUploadBytes: z.number().int().positive(),
        downloadUrlTtlSeconds: z.number().int().positive(),
      })
      .strict(),
    /** POO-215 (U6): the two-tier upload expectation, authored by the
     * server so the client never hard-codes what is searchable. Tokens are
     * stable format ids; display names come from the client i18n. */
    parsing: z
      .object({
        /** Formats the pipeline makes full-text searchable. */
        searchable: z.array(z.string().min(1).max(32)).max(64),
        /** Formats stored and downloadable but never searchable. */
        storeOnly: z.array(z.string().min(1).max(32)).max(64),
        /** Bounded expectation for engine-parsed imports (seconds); no
         * percent progress exists, clients phrase it as "may take minutes". */
        expectedParsingSeconds: z.number().int().positive(),
      })
      .strict(),
  })
  .strict();
export type PcCapabilitiesResponse = z.output<typeof PcCapabilitiesResponseSchema>;

/* ------------------------------------------------------------------ */
/* Asset & version DTOs                                                */
/* ------------------------------------------------------------------ */

export const PcVersionDtoSchema = z
  .object({
    version: z.number().int().min(1),
    sizeBytes: z.number().int().positive(),
    mime: z.string().min(1).max(128),
    checksumSha256: z.string().length(64).nullable(),
    createdAt: z.string(),
    createdById: z.string(),
    processing: z.enum(PC_PROCESSING_STATES),
    /** Confirmed is version-bound (D1): replacing the file resets it. */
    confirmedAt: z.string().nullable(),
    confirmedByUserId: z.string().nullable(),
  })
  .strict();
export type PcVersionDto = z.output<typeof PcVersionDtoSchema>;

/* ------------------------------------------------------------------ */
/* POL-403: the asset edit lease ("正在编辑" marker)                    */
/* ------------------------------------------------------------------ */

/** POL-403: who is editing one asset right now, on which device, until when.
 * One asset holds at most ONE valid marker (the lease table's primary key IS
 * the asset id); validity is the server-side `expiresAt > now` comparison.
 * `holderDisplayName`/`holderDeviceName` resolve at read time and stay
 * nullable — a removed account or a header-less client never breaks the
 * shape. The device ID is audit-only and never rides the wire. */
export const PcEditLeaseDtoSchema = z
  .object({
    holderUserId: z.string(),
    holderDisplayName: z.string().nullable(),
    holderDeviceName: z.string().max(160).nullable(),
    acquiredAt: z.string(),
    expiresAt: z.string(),
  })
  .strict();
export type PcEditLeaseDto = z.output<typeof PcEditLeaseDtoSchema>;

/** POL-403 acquire / renew answer. */
export const PcEditLeaseResponseSchema = z
  .object({
    lease: PcEditLeaseDtoSchema,
  })
  .strict();
export type PcEditLeaseResponse = z.output<typeof PcEditLeaseResponseSchema>;

/** POL-403 release answer. Idempotent: releasing nothing (or an already
 * expired marker) is a success with `released: false`, so a network retry
 * gets the same shape. */
export const PcEditLeaseReleaseResponseSchema = z
  .object({
    released: z.boolean(),
  })
  .strict();
export type PcEditLeaseReleaseResponse = z.output<typeof PcEditLeaseReleaseResponseSchema>;

export const PcAssetDtoSchema = z
  .object({
    id: z.string(),
    name: nonBlank(PC_NAME_MAX_CHARS),
    /** POO-261 r1: optional so R2 can stop emitting it. R1 still ALWAYS
     * sends it (v0.43.x strict-parses); v0.44 tolerates its absence. */
    tags: z.array(PcTagSchema).max(PC_TAG_MAX_COUNT).optional(),
    uploaderUserId: z.string(),
    uploaderDisplayName: z.string().nullable(),
    source: z
      .object({
        // POO-486: "connector" = filed from a connected connector bundle
        // (e.g. Feishu) — the note names the bundle (「来自飞书」).
        kind: z.enum(["file", "url", "session", "connector"]),
        note: z.string().max(PC_SOURCE_NOTE_MAX_CHARS).nullable(),
      })
      .strict(),
    status: z.enum(PC_ASSET_STATUSES),
    currentVersion: z.number().int().min(1),
    /** Optimistic-concurrency token for every metadata mutation (D4.1). */
    revision: z.number().int().min(1),
    /** POO-261 r1: optional (same schedule as `tags` above). */
    pinned: z.boolean().optional(),
    pinnedAt: z.string().nullable().optional(),
    createdAt: z.string(),
    updatedAt: z.string(),
    trashedAt: z.string().nullable(),
    trashExpiresAt: z.string().nullable(),
    deletedById: z.string().nullable(),
    current: PcVersionDtoSchema,
    /** POL-403: present ONLY when the request asked (`includeEditLease=true`)
     * — the frozen old shape must stay byte-compatible (a v0.43.x-era strict
     * parser rejects both a new key and an undefined-valued key, so servers
     * omit the key entirely unless the parameter rode the request). Null =
     * no valid marker (none, expired, or a non-active asset). */
    editLease: PcEditLeaseDtoSchema.nullable().optional(),
  })
  .strict();
export type PcAssetDto = z.output<typeof PcAssetDtoSchema>;

export const PcAssetListRequestQuerySchema = z
  .object({
    view: z.enum(["active", "trash"]).default("active"),
    /** Filter by tag id (normalized). Repeatable keys arrive joined. */
    tag: z.string().max(PC_TAG_MAX_CHARS).optional(),
    /** `confirmed` selects assets whose CURRENT version is confirmed. */
    pinned: z.enum(["true", "false"]).optional(),
    /** POO-261 r1: `"true"` keeps only files whose CURRENT version is a fact
     * source; `"false"` filters nothing (same as absent). */
    factSource: z.enum(["true", "false"]).optional(),
    /** Current-version content state filter, applied server-side before
     * pagination (see PC_LIST_PROCESSING_FILTERS). */
    processing: z.enum(PC_LIST_PROCESSING_FILTERS).optional(),
    /** POL-403: `"true"` attaches each asset's edit lease (`editLease`, null
     * when none is valid). Only the exact string `"true"` triggers — every
     * other value and absence keep the frozen old shape key-for-key. */
    includeEditLease: z.enum(["true", "false"]).optional(),
    q: z.string().max(PC_QUERY_MAX_CHARS).optional(),
    limit: z.coerce.number().int().min(1).max(PC_LIST_LIMIT_MAX).default(PC_LIST_LIMIT_DEFAULT),
    cursor: z.string().max(256).optional(),
  })
  .strict();
export type PcAssetListRequestQuery = z.output<typeof PcAssetListRequestQuerySchema>;

export const PcAssetListResponseSchema = z
  .object({
    assets: z.array(PcAssetDtoSchema),
    nextCursor: z.string().optional(),
    canManage: z.boolean(),
  })
  .strict();
export type PcAssetListResponse = z.output<typeof PcAssetListResponseSchema>;

/* ------------------------------------------------------------------ */
/* POO-261 r1: asset version history                                   */
/* ------------------------------------------------------------------ */

/** One row of the version history (newest first on the wire). Names resolve
 * at read time and stay nullable — removed accounts never break history. */
export const PcAssetVersionHistoryItemSchema = z
  .object({
    version: z.number().int().min(1),
    sizeBytes: z.number().int().positive(),
    mime: z.string().min(1).max(128),
    createdAt: z.string(),
    createdById: z.string(),
    createdByName: z.string().nullable(),
    processing: z.enum(PC_PROCESSING_STATES),
    confirmedAt: z.string().nullable(),
    confirmedByName: z.string().nullable(),
  })
  .strict();
export type PcAssetVersionHistoryItem = z.output<typeof PcAssetVersionHistoryItemSchema>;

export const PcAssetVersionsResponseSchema = z
  .object({
    currentVersion: z.number().int().min(1),
    versions: z.array(PcAssetVersionHistoryItemSchema),
  })
  .strict();
export type PcAssetVersionsResponse = z.output<typeof PcAssetVersionsResponseSchema>;

/* ------------------------------------------------------------------ */
/* Metadata mutations                                                  */
/* ------------------------------------------------------------------ */

export const PcUpdateAssetInputSchema = z
  .object({
    expectedRevision: z.number().int().min(1),
    name: nonBlank(PC_NAME_MAX_CHARS).optional(),
    /** Replaces the whole tag set (member-organizable tags only). */
    tags: z.array(z.string().min(1).max(PC_TAG_MAX_CHARS)).max(PC_TAG_MAX_COUNT).optional(),
  })
  .strict();
export type PcUpdateAssetInput = z.output<typeof PcUpdateAssetInputSchema>;

export const PcSetConfirmedInputSchema = z
  .object({
    expectedVersion: z.number().int().min(1),
    confirmed: z.boolean(),
  })
  .strict();
export type PcSetConfirmedInput = z.output<typeof PcSetConfirmedInputSchema>;

export const PcSetPinnedInputSchema = z
  .object({
    pinned: z.boolean(),
  })
  .strict();
export type PcSetPinnedInput = z.output<typeof PcSetPinnedInputSchema>;

export const PcRestoreInputSchema = z
  .object({
    expectedRevision: z.number().int().min(1),
  })
  .strict();
export type PcRestoreInput = z.output<typeof PcRestoreInputSchema>;

export const PcMutationResponseSchema = z
  .object({
    asset: PcAssetDtoSchema,
  })
  .strict();
export type PcMutationResponse = z.output<typeof PcMutationResponseSchema>;

/* ------------------------------------------------------------------ */
/* Uploads (grant → direct PUT → complete)                             */
/* ------------------------------------------------------------------ */

export const PcCreateAssetInputSchema = z
  .object({
    name: nonBlank(PC_NAME_MAX_CHARS),
    tags: z.array(z.string().min(1).max(PC_TAG_MAX_CHARS)).max(PC_TAG_MAX_COUNT).default([]),
    source: z
      .object({
        // POO-486: "connector" = filed from a connected connector bundle.
        kind: z.enum(["file", "url", "session", "connector"]),
        note: z.string().max(PC_SOURCE_NOTE_MAX_CHARS).optional(),
      })
      .strict()
      .optional(),
    sizeBytes: z.number().int().positive(),
    mime: z.string().min(1).max(128).default("application/octet-stream"),
    /** Declared by the uploader, verified against the stored object. */
    checksumSha256: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();
export type PcCreateAssetInput = z.output<typeof PcCreateAssetInputSchema>;

export const PcCreateUploadInputSchema = z
  .object({
    /** CAS guard: the caller saw this metadata revision. */
    expectedRevision: z.number().int().min(1),
    sizeBytes: z.number().int().positive(),
    mime: z.string().min(1).max(128).default("application/octet-stream"),
    checksumSha256: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();
export type PcCreateUploadInput = z.output<typeof PcCreateUploadInputSchema>;

export const PcUploadGrantResponseSchema = z
  .object({
    assetId: z.string(),
    uploadId: z.string(),
    /** Candidate version this upload will publish on completion. */
    version: z.number().int().min(1),
    uploadUrl: z.string().min(1),
    method: z.literal("PUT"),
    /** Exactly the headers the uploader MUST send; the grant is bound to them. */
    requiredHeaders: z.record(z.string(), z.string()),
    expiresAt: z.string(),
    asset: PcAssetDtoSchema,
  })
  .strict();
export type PcUploadGrantResponse = z.output<typeof PcUploadGrantResponseSchema>;

export const PcCompleteUploadResponseSchema = z
  .object({
    /** False = verification still running; the version is NOT yet active and
     * the client must poll asset detail (never assume success, D3.1.4). */
    published: z.boolean(),
    asset: PcAssetDtoSchema,
  })
  .strict();
export type PcCompleteUploadResponse = z.output<typeof PcCompleteUploadResponseSchema>;

/* ------------------------------------------------------------------ */
/* Content access                                                      */
/* ------------------------------------------------------------------ */

export const PcDownloadResponseSchema = z
  .object({
    url: z.string().min(1),
    expiresAt: z.string(),
    name: z.string(),
    mime: z.string(),
    sizeBytes: z.number().int().positive(),
    disposition: z.literal("attachment"),
  })
  .strict();
export type PcDownloadResponse = z.output<typeof PcDownloadResponseSchema>;

export const PcReadResponseSchema = z
  .object({
    kind: z.literal("text"),
    version: z.number().int().min(1),
    content: z.string(),
    truncated: z.boolean(),
  })
  .strict();
export type PcReadResponse = z.output<typeof PcReadResponseSchema>;

/* ------------------------------------------------------------------ */
/* POO-261 r1: paged read                                              */
/* ------------------------------------------------------------------ */

export const PcReadRequestQuerySchema = z
  .object({
    version: z.coerce.number().int().min(1).optional(),
    /** POO-261 r1: present = paged response (PcReadPageResponseSchema);
     * absent = the frozen legacy response above. Character offset into the
     * readable text, ≥ 0. */
    offset: z.coerce.number().int().min(0).optional(),
  })
  .strict();
export type PcReadRequestQuery = z.output<typeof PcReadRequestQuerySchema>;

/** POO-261 r1 paged read: `nextOffset` is null when the text is exhausted;
 * the client continues with `?offset=<nextOffset>`. `layer` says whether the
 * current version is a fact source or material (see PC_FACT_LAYERS). */
export const PcReadPageResponseSchema = z
  .object({
    kind: z.literal("text"),
    version: z.number().int().min(1),
    name: z.string(),
    layer: z.enum(PC_FACT_LAYERS),
    content: z.string(),
    nextOffset: z.number().int().min(0).nullable(),
  })
  .strict();
export type PcReadPageResponse = z.output<typeof PcReadPageResponseSchema>;

export const PcPreviewResponseSchema = z
  .object({
    url: z.string().min(1),
    expiresAt: z.string(),
    mime: z.literal("text/html"),
  })
  .strict();
export type PcPreviewResponse = z.output<typeof PcPreviewResponseSchema>;

/* ------------------------------------------------------------------ */
/* Search (semantic with authorized metadata fallback, D7)             */
/* ------------------------------------------------------------------ */

export const PcSearchRequestQuerySchema = z
  .object({
    q: nonBlank(PC_QUERY_MAX_CHARS),
    tag: z.string().max(PC_TAG_MAX_CHARS).optional(),
    /** POO-261 r1: scope the search. Absent = the legacy whole-surface
     * response below; present = the scoped response (see
     * PcScopedSearchResponseSchema) and the `tag` branch never applies. */
    scope: z.enum(PC_SEARCH_SCOPES).optional(),
    limit: z.coerce.number().int().min(1).max(PC_LIST_LIMIT_MAX).default(20),
  })
  .strict();
export type PcSearchRequestQuery = z.output<typeof PcSearchRequestQuerySchema>;

export const PcSearchResponseSchema = z
  .object({
    /** True = the index answered with metadata only; the client must say
     * "searching by name and tags only" and never fake full-text hits. */
    degraded: z.boolean(),
    hits: z
      .array(
        z
          .object({
            assetId: z.string(),
            version: z.number().int().min(1),
            name: z.string(),
            tags: z.array(PcTagSchema).max(PC_TAG_MAX_COUNT),
            snippet: z.string().max(2_000).nullable(),
            score: z.number().nullable(),
          })
          .strict(),
      )
      .max(PC_LIST_LIMIT_MAX),
  })
  .strict();
export type PcSearchResponse = z.output<typeof PcSearchResponseSchema>;

/* ------------------------------------------------------------------ */
/* POO-261 r1: scoped search                                           */
/* ------------------------------------------------------------------ */

/** File hit inside a scoped search: `layer` follows the CURRENT version's
 * confirmation (fact source vs material); `snippet` is bounded to 500 chars. */
export const PcScopedSearchAssetHitSchema = z
  .object({
    kind: z.literal("asset"),
    layer: z.enum(PC_FACT_LAYERS),
    assetId: z.string(),
    version: z.number().int().min(1),
    name: z.string(),
    snippet: z.string().max(500).nullable(),
    score: z.number().nullable(),
  })
  .strict();
export type PcScopedSearchAssetHit = z.output<typeof PcScopedSearchAssetHitSchema>;

/** Fact-entry hit inside a scoped search: always a fact, and `body` comes
 * from the database (full text, bounded by the entry ceiling). */
export const PcScopedSearchEntryHitSchema = z
  .object({
    kind: z.literal("entry"),
    layer: z.literal("fact"),
    entryId: z.string(),
    version: z.number().int().min(1),
    title: z.string(),
    body: z.string().max(PC_ENTRY_BODY_MAX_CHARS),
    score: z.number().nullable(),
  })
  .strict();
export type PcScopedSearchEntryHit = z.output<typeof PcScopedSearchEntryHitSchema>;

/** Response when the request carried `scope`. Without it the legacy
 * PcSearchResponseSchema applies (frozen — tag-bearing asset hits only). */
export const PcScopedSearchResponseSchema = z
  .object({
    degraded: z.boolean(),
    scope: z.enum(PC_SEARCH_SCOPES),
    hits: z
      .array(z.discriminatedUnion("kind", [PcScopedSearchAssetHitSchema, PcScopedSearchEntryHitSchema]))
      .max(PC_LIST_LIMIT_MAX),
  })
  .strict();
export type PcScopedSearchResponse = z.output<typeof PcScopedSearchResponseSchema>;

/* ------------------------------------------------------------------ */
/* POO-261 r1: fact entries                                            */
/* ------------------------------------------------------------------ */

/** Provenance of a fact entry — `null` (manually written), a session
 * (distilled from a conversation, `title` = conversation title or null), or a
 * project file version. For `asset` sources the server validates that the
 * asset belongs to the project and the version exists. */
export const PcEntrySourceSchema = z.union([
  z.null(),
  z
    .object({
      kind: z.literal("session"),
      title: z.string().nullable(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("asset"),
      assetId: z.string(),
      version: z.number().int().min(1),
    })
    .strict(),
  // POO-486: a connector-bundle placeholder (e.g.「来自飞书」) — `url` is the
  // back-to-source link (「在飞书中查看」), `note` names the bundle.
  z
    .object({
      kind: z.literal("connector"),
      url: z.string().min(1),
      note: z.string().max(PC_SOURCE_NOTE_MAX_CHARS).optional(),
    })
    .strict(),
]);
export type PcEntrySource = z.output<typeof PcEntrySourceSchema>;

/** List/detail projection of one entry. `version` is the entry's content
 * version (history pointer); `revision` is the CAS token. `sourceNotice` is
 * derived at READ time — never a stored state (POO-261 D7): an `asset` source
 * whose file was replaced answers "updated", a vanished/archived source
 * answers "deleted"; a warning already seen on a later edit disappears. */
export const PcEntrySummaryDtoSchema = z
  .object({
    id: z.string(),
    title: z.string(),
    bodyPreview: z.string().max(PC_ENTRY_BODY_PREVIEW_MAX_CHARS),
    source: PcEntrySourceSchema,
    sourceNotice: z.enum(PC_ENTRY_SOURCE_NOTICES).nullable(),
    status: z.enum(PC_ENTRY_STATUSES),
    revision: z.number().int().min(1),
    version: z.number().int().min(1),
    createdById: z.string(),
    createdByName: z.string().nullable(),
    createdAt: z.string(),
    lastEditedById: z.string().nullable(),
    lastEditedByName: z.string().nullable(),
    lastEditedAt: z.string(),
    archivedAt: z.string().nullable(),
    archivedById: z.string().nullable(),
    archivedByName: z.string().nullable(),
    trashedAt: z.string().nullable(),
    trashExpiresAt: z.string().nullable(),
    deletedById: z.string().nullable(),
    deletedByName: z.string().nullable(),
  })
  .strict();
export type PcEntrySummaryDto = z.output<typeof PcEntrySummaryDtoSchema>;

/** Full entry (detail and every mutation response). */
export const PcEntryDtoSchema = PcEntrySummaryDtoSchema.extend({
  body: z.string().max(PC_ENTRY_BODY_MAX_CHARS),
}).strict();
export type PcEntryDto = z.output<typeof PcEntryDtoSchema>;

/** Create / get / edit / trash / restore-version / archive / unarchive /
 * trash-restore all answer the full entry under the same envelope. */
export const PcEntryMutationResponseSchema = z
  .object({
    entry: PcEntryDtoSchema,
  })
  .strict();
export type PcEntryMutationResponse = z.output<typeof PcEntryMutationResponseSchema>;

export const PcCreateEntryInputSchema = z
  .object({
    title: nonBlank(PC_ENTRY_TITLE_MAX_CHARS),
    body: z.string().min(1).max(PC_ENTRY_BODY_MAX_CHARS),
    source: PcEntrySourceSchema,
  })
  .strict();
export type PcCreateEntryInput = z.output<typeof PcCreateEntryInputSchema>;

/** Whole-replacement edit: every field is required (a PATCH that omits a
 * field clears nothing — it is a validation error). */
export const PcUpdateEntryInputSchema = z
  .object({
    expectedRevision: z.number().int().min(1),
    title: nonBlank(PC_ENTRY_TITLE_MAX_CHARS),
    body: z.string().min(1).max(PC_ENTRY_BODY_MAX_CHARS),
    source: PcEntrySourceSchema,
  })
  .strict();
export type PcUpdateEntryInput = z.output<typeof PcUpdateEntryInputSchema>;

export const PcDeleteEntryInputSchema = z
  .object({
    expectedRevision: z.number().int().min(1),
  })
  .strict();
export type PcDeleteEntryInput = z.output<typeof PcDeleteEntryInputSchema>;

/** Restore one history version into a NEW `restore` history row. */
export const PcRestoreEntryVersionInputSchema = z
  .object({
    expectedRevision: z.number().int().min(1),
    version: z.number().int().min(1),
  })
  .strict();
export type PcRestoreEntryVersionInput = z.output<typeof PcRestoreEntryVersionInputSchema>;

/** CAS-only commands: archive, unarchive, restore-from-trash. */
export const PcEntryRevisionInputSchema = z
  .object({
    expectedRevision: z.number().int().min(1),
  })
  .strict();
export type PcEntryRevisionInput = z.output<typeof PcEntryRevisionInputSchema>;

/** One row of an entry's history (newest first on the wire). Restores keep
 * their provenance via `restoredFromVersion`. */
export const PcEntryVersionHistoryItemSchema = z
  .object({
    version: z.number().int().min(1),
    kind: z.enum(PC_ENTRY_HISTORY_KINDS),
    title: z.string(),
    bodyPreview: z.string().max(PC_ENTRY_BODY_PREVIEW_MAX_CHARS),
    source: PcEntrySourceSchema,
    restoredFromVersion: z.number().int().min(1).nullable(),
    createdById: z.string(),
    createdByName: z.string().nullable(),
    createdAt: z.string(),
  })
  .strict();
export type PcEntryVersionHistoryItem = z.output<typeof PcEntryVersionHistoryItemSchema>;

export const PcEntryVersionsResponseSchema = z
  .object({
    currentVersion: z.number().int().min(1),
    versions: z.array(PcEntryVersionHistoryItemSchema),
  })
  .strict();
export type PcEntryVersionsResponse = z.output<typeof PcEntryVersionsResponseSchema>;

/** Single history version: the list row plus the full body. */
export const PcEntryVersionDetailSchema = PcEntryVersionHistoryItemSchema.extend({
  body: z.string().max(PC_ENTRY_BODY_MAX_CHARS),
}).strict();
export type PcEntryVersionDetail = z.output<typeof PcEntryVersionDetailSchema>;

export const PcEntryVersionResponseSchema = z
  .object({
    version: PcEntryVersionDetailSchema,
  })
  .strict();
export type PcEntryVersionResponse = z.output<typeof PcEntryVersionResponseSchema>;

/** Related-entries precheck before saving a new entry. One of title/body may
 * be empty; both empty is refused server-side. */
export const PcRelatedEntriesRequestSchema = z
  .object({
    title: z.string().max(PC_ENTRY_TITLE_MAX_CHARS),
    body: z.string().max(PC_ENTRY_BODY_MAX_CHARS),
    excludeEntryId: z.string().optional(),
  })
  .strict();
export type PcRelatedEntriesRequest = z.output<typeof PcRelatedEntriesRequestSchema>;

export const PcRelatedEntriesResponseSchema = z
  .object({
    related: z
      .array(
        z
          .object({
            entryId: z.string(),
            title: z.string(),
            snippet: z.string().max(PC_ENTRY_SNIPPET_MAX_CHARS),
            score: z.number().nullable(),
          })
          .strict(),
      )
      .max(PC_RELATED_ENTRIES_MAX),
  })
  .strict();
export type PcRelatedEntriesResponse = z.output<typeof PcRelatedEntriesResponseSchema>;

/* ------------------------------------------------------------------ */
/* POO-261 r1: unified facts page                                      */
/* ------------------------------------------------------------------ */

export const PcFactsRequestQuerySchema = z
  .object({
    view: z.enum(PC_FACT_VIEWS).default("active"),
    kind: z.enum(PC_FACT_KINDS).default("all"),
    q: z.string().max(PC_QUERY_MAX_CHARS).optional(),
    limit: z.coerce.number().int().min(1).max(PC_LIST_LIMIT_MAX).default(PC_LIST_LIMIT_DEFAULT),
    cursor: z.string().max(256).optional(),
  })
  .strict();
export type PcFactsRequestQuery = z.output<typeof PcFactsRequestQuerySchema>;

/** Entry item of the facts page — carries the plain summary DTO. */
export const PcFactsEntryItemSchema = z
  .object({
    kind: z.literal("entry"),
    entry: PcEntrySummaryDtoSchema,
  })
  .strict();
export type PcFactsEntryItem = z.output<typeof PcFactsEntryItemSchema>;

/** File item of the facts page: the frozen PcAssetDto is NOT widened — the
 * marker info rides as sibling fields on the item wrapper. `markedAt` is the
 * current version's confirmation time (a file is listed only while its
 * current version is a fact source, so it is always present). */
export const PcFactsAssetItemSchema = z
  .object({
    kind: z.literal("asset"),
    asset: PcAssetDtoSchema,
    markedByName: z.string().nullable(),
    markedAt: z.string(),
  })
  .strict();
export type PcFactsAssetItem = z.output<typeof PcFactsAssetItemSchema>;

export const PcFactsResponseSchema = z
  .object({
    items: z.array(z.discriminatedUnion("kind", [PcFactsEntryItemSchema, PcFactsAssetItemSchema])),
    nextCursor: z.string().optional(),
  })
  .strict();
export type PcFactsResponse = z.output<typeof PcFactsResponseSchema>;

/* ------------------------------------------------------------------ */
/* Summary & jobs                                                      */
/* ------------------------------------------------------------------ */

export const PcSummaryResponseSchema = z
  .object({
    generatedAt: z.string(),
    assetCount: z.number().int().min(0),
    confirmedCount: z.number().int().min(0),
    overview: z.string().max(PC_SUMMARY_MAX_CHARS),
    recent: z
      .array(
        z
          .object({
            assetId: z.string(),
            name: z.string(),
            version: z.number().int().min(1),
            updatedAt: z.string(),
            tags: z.array(PcTagSchema).max(PC_TAG_MAX_COUNT),
          })
          .strict(),
      )
      .max(PC_RECENT_LIMIT),
  })
  .strict();
export type PcSummaryResponse = z.output<typeof PcSummaryResponseSchema>;

/* ------------------------------------------------------------------ */
/* POO-261 r1: cached project digest                                   */
/* ------------------------------------------------------------------ */

/** `ready=false` while the index library is not ready: `overview` is empty
 * and `fileNames` carries the most recent file names so the client can say
 * "content is still being organized". When ready, `fileNames` is empty.
 * `factCount` counts active fact ENTRIES only; fact-source files are
 * `factFileCount`. The overview never contains entry titles or bodies. */
export const PcDigestResponseSchema = z
  .object({
    ready: z.boolean(),
    fileCount: z.number().int().min(0),
    factFileCount: z.number().int().min(0),
    factCount: z.number().int().min(0),
    overview: z.string().max(PC_SUMMARY_MAX_CHARS),
    fileNames: z.array(z.string().min(1)).max(PC_DIGEST_FILE_NAMES_MAX),
    generatedAt: z.string(),
  })
  .strict();
export type PcDigestResponse = z.output<typeof PcDigestResponseSchema>;

export const PcRebuildResponseSchema = z
  .object({
    jobId: z.string(),
  })
  .strict();
export type PcRebuildResponse = z.output<typeof PcRebuildResponseSchema>;

/* ------------------------------------------------------------------ */
/* Error envelope                                                      */
/* ------------------------------------------------------------------ */

export const PcErrorEnvelopeSchema = z
  .object({
    /** Stable pc_* code (see PC_ERROR_CODES). */
    error: z.enum(PC_ERROR_CODES),
    message: z.string().max(512),
    requestId: z.string().optional(),
    details: z
      .object({
        /** Present on pc_revision_conflict: the current authoritative revision. */
        currentRevision: z.number().int().min(1).optional(),
        /** Present on pc_content_not_indexed / processing-bound failures. */
        processing: z.enum(PC_PROCESSING_STATES).optional(),
        /** POL-403: present ONLY on pc_edit_lease_held — the current valid
         * holder that blocked the acquire/renew/release. */
        editLease: PcEditLeaseDtoSchema.optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type PcErrorEnvelope = z.output<typeof PcErrorEnvelopeSchema>;
