import { z } from 'zod'

/**
 * POO-450 (U2): the right-sidebar file editor's write surface.
 *
 * Two LOCAL_ONLY channels (`file:writeText`, `file:edit`) put every write —
 * self-save, AI edit, undo, restore, merge — through ONE trusted-side
 * pipeline: the same per-file lock, the same rev (content sha256) check, the
 * same local history and the same grant gate. Results are STRUCTURED
 * unions, never throws with details: the Electron context bridge strips
 * custom error properties, so expected outcomes must ride the return value.
 *
 * Wire evolution note (contracts.ts header): these are NEW channels, so the
 * frozen old shapes are untouched. Everything here is `.strict()`; future
 * fields are added as optional keys only ever on these new channels.
 */

/* ------------------------------------------------------------------ */
/* Shared pieces                                                       */
/* ------------------------------------------------------------------ */

/** Who asked for the write (`toolUseId` ties assistant writes to a tool call). */
export const FileEditOriginSchema = z.object({
  kind: z.enum(['user', 'assistant']),
  toolUseId: z.string().min(1).max(128).optional(),
}).strict()
export type FileEditOrigin = z.output<typeof FileEditOriginSchema>

/** Why the pipeline is writing (drives upload triggering and history labels). */
export const FILE_EDIT_REASONS = ['self-save', 'ai-edit', 'undo', 'restore', 'merge', 'revert'] as const
export const FileEditReasonSchema = z.enum(FILE_EDIT_REASONS)
export type FileEditReason = z.output<typeof FileEditReasonSchema>

/* ------------------------------------------------------------------ */
/* file:writeText — the renderer's single write entry                  */
/* ------------------------------------------------------------------ */

export const FileWriteTextInputSchema = z.object({
  /** Local absolute path (the pipeline re-validates; renderer paths are hints). */
  path: z.string().min(1).max(4096),
  /** LF-normalized, BOM-free content (the pipeline stores the caller's EOL/BOM and restores it). */
  content: z.string().max(10 * 1024 * 1024),
  /** sha256 of the file's current bytes; omit to skip the concurrency check (trusted internal callers only). */
  baseRev: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  /** Stored on read, restored on write. Defaults lf / false. */
  eol: z.enum(['lf', 'crlf']).optional(),
  bom: z.boolean().optional(),
  reason: FileEditReasonSchema,
  origin: FileEditOriginSchema.optional(),
  /** POO-450 review P1-11: the session the write answers for — the handler
   * ctx carries no sessionId, so the renderer passes it for the session
   * grant lookup. Optional; absent keeps the workspace-keyed fallback. */
  sessionId: z.string().min(1).max(128).optional(),
}).strict()
export type FileWriteTextInput = z.output<typeof FileWriteTextInputSchema>

export const FileWriteTextResultSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('written'),
    /** sha256 of the bytes now on disk. */
    rev: z.string().regex(/^[0-9a-f]{64}$/),
    sizeBytes: z.number().int().min(0),
    /** History entry id for the new content; null when history skipped it. */
    historyId: z.string().min(1).nullable(),
  }).strict(),
  z.object({
    status: z.literal('conflict'),
    /** sha256 of what is actually on disk — refresh your view and retry. */
    currentRev: z.string().regex(/^[0-9a-f]{64}$/),
  }).strict(),
  z.object({ status: z.literal('grant-required') }).strict(),
  z.object({
    status: z.literal('refused'),
    reason: z.enum(['out-of-scope', 'sensitive', 'too-large', 'not-regular-file', 'missing', 'not-utf8']),
  }).strict(),
  z.object({
    status: z.literal('io-error'),
    operation: z.enum(['write', 'rename', 'fsync', 'history']),
    errno: z.string().nullable(),
  }).strict(),
])
export type FileWriteTextResult = z.output<typeof FileWriteTextResultSchema>

/* ------------------------------------------------------------------ */
/* file:edit — the op surface (describe / read / apply / history / …)  */
/* ------------------------------------------------------------------ */

/** File edit anchors (POO-450 mechanism 2). One per renderer family. */
export const FileEditAnchorSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('pptx'),
    slideIndex: z.number().int().min(0),
    /** OOXML `cNvPr/@id` (the same id python-pptx reports as shape_id). */
    shapeId: z.string().min(1).max(128),
    shapeName: z.string().max(256).optional(),
    paragraphIndex: z.number().int().min(0).optional(),
    rowIndex: z.number().int().min(0).optional(),
    cellIndex: z.number().int().min(0).optional(),
  }).strict(),
  z.object({
    kind: z.literal('docx'),
    /** Paragraphs split across pages are unreliable — locate by text. */
    contextBefore: z.string().max(256).optional(),
    contextAfter: z.string().max(256).optional(),
  }).strict(),
  z.object({
    kind: z.literal('xlsx'),
    sheetName: z.string().min(1).max(128),
    /** A1 or A1:C5. */
    range: z.string().min(1).max(32),
  }).strict(),
  z.object({
    kind: z.literal('text'),
    line: z.number().int().min(1),
    col: z.number().int().min(1),
  }).strict(),
  /** PDF is reference-only this card — the anchor names where to look. */
  z.object({ kind: z.literal('pdf'), pageNumber: z.number().int().min(1) }).strict(),
  /** Say-the-pattern edits: the engine finds the places. */
  z.object({ kind: z.literal('whole-file') }).strict(),
])
export type FileEditAnchor = z.output<typeof FileEditAnchorSchema>

export const FileEditSetSchema = z.object({
  /** Replacement text (replace-text ops). */
  text: z.string().max(2 * 1024 * 1024).optional(),
  bold: z.boolean().optional(),
  /** Absolute point size for pptx/docx runs; ignored elsewhere. */
  fontSize: z.number().min(1).max(4000).optional(),
  /** #RRGGBB. */
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  /** Literal cell value (xlsx only, formula cells refused by the engine). */
  value: z.union([z.string().max(32767), z.number(), z.boolean()]).optional(),
}).strict()
export type FileEditSet = z.output<typeof FileEditSetSchema>

export const FileEditOpSchema = z.object({
  anchor: FileEditAnchorSchema,
  /** Text to find at the anchor. whole-file requires it; others validate against it when present. */
  find: z.string().min(1).max(2000).optional(),
  set: FileEditSetSchema,
  /** The instruction point this op answers (groups the result card). */
  point: z.string().max(2000).optional(),
  /** whole-file cap; the engine refuses beyond it. */
  max: z.number().int().min(1).max(200).optional(),
}).strict()
export type FileEditOp = z.output<typeof FileEditOpSchema>

/** One applied change, enough to compute and apply the inverse (mechanism 5). */
export const FileEditChangeRecordSchema = z.object({
  id: z.string().min(1).max(128),
  anchor: FileEditAnchorSchema,
  before: z.string().max(500),
  after: z.string().max(500),
  op: z.enum(['replace-text', 'set-style', 'set-value']),
  styleBefore: z.object({ bold: z.boolean().optional(), fontSize: z.number().optional(), color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional() }).strict().optional(),
  styleAfter: z.object({ bold: z.boolean().optional(), fontSize: z.number().optional(), color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional() }).strict().optional(),
  locate: z.object({
    slideIndex: z.number().int().min(0).optional(),
    shapeName: z.string().max(256).optional(),
    sheetName: z.string().max(128).optional(),
    cell: z.string().max(32).optional(),
    paragraph: z.number().int().min(1).optional(),
    paragraphLead: z.string().max(64).optional(),
    line: z.number().int().min(1).optional(),
  }).strict(),
  /**
   * POO-450 review P2 (撤销保真): the engine's ORIGINAL cell value with its
   * JSON type preserved — `before` is the display string, so an inverse
   * built from it alone would turn a number/boolean cell into text. The
   * undo op carries this value verbatim; absent on pre-fix records (and on
   * replace-text/set-style records).
   */
  valueBefore: z.union([z.string().max(32767), z.number(), z.boolean()]).optional(),
  /** A truncated record cannot be inverted — the UI disables its restore. */
  truncated: z.boolean().optional(),
}).strict()
export type FileEditChangeRecord = z.output<typeof FileEditChangeRecordSchema>

export const FileEditNotDoneSchema = z.object({
  point: z.string().max(2000).optional(),
  reason: z.enum(['anchor_not_found', 'anchor_ambiguous', 'unsupported', 'formula_cell', 'too_many_matches']),
  detail: z.string().max(500).optional(),
}).strict()
export type FileEditNotDone = z.output<typeof FileEditNotDoneSchema>

/** One assistant turn's changes (the quiet badge and ⌘Z rebuild from these). */
export const FileEditChangeSetSchema = z.object({
  id: z.string().min(1).max(128),
  toolUseId: z.string().min(1).max(128),
  createdAt: z.number().int().min(0),
  path: z.string().min(1).max(4096),
  records: z.array(FileEditChangeRecordSchema).max(200),
  undoneIds: z.array(z.string().min(1).max(128)).max(200),
  note: z.string().max(2000).optional(),
  needsReply: z.boolean().optional(),
  points: z.array(z.object({ point: z.string().max(2000), done: z.number().int().min(0), notDone: z.number().int().min(0) }).strict()).max(50).optional(),
}).strict()
export type FileEditChangeSet = z.output<typeof FileEditChangeSetSchema>

export const FileHistoryEntrySchema = z.object({
  id: z.string().min(1).max(128),
  savedAt: z.number().int().min(0),
  reason: FileEditReasonSchema,
  sizeBytes: z.number().int().min(0),
  origin: FileEditOriginSchema.optional(),
  toolUseId: z.string().min(1).max(128).optional(),
  /**
   * POO-450 review P3: marks the file's FIRST snapshot (the initial state),
   * whatever write created it. The renderer's per-reason label table is
   * exhaustive over `reason`, so the marker rides as its own key — the
   * 「初始」label adoption is the next round's renderer item.
   */
  initial: z.boolean().optional(),
}).strict()
export type FileHistoryEntry = z.output<typeof FileHistoryEntrySchema>

/* ------------------------- file:edit requests ------------------------- */

export const FileEditRequestSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('describe'), path: z.string().min(1).max(4096) }).strict(),
  z.object({ op: z.literal('readText'), path: z.string().min(1).max(4096) }).strict(),
  z.object({
    op: z.literal('applyEdits'),
    path: z.string().min(1).max(4096),
    edits: z.array(FileEditOpSchema).min(1).max(50),
    baseRev: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    /** undo/revert = the renderer's rebuild batches; ai-edit = the U6 session
     * tool (history label + the immediate project-publish trigger); merge =
     * U13's office merge replay (the recorded ops re-applied on the fetched
     * latest version). */
    reason: z.enum(['undo', 'revert', 'ai-edit', 'merge']),
    origin: FileEditOriginSchema.optional(),
  }).strict(),
  z.discriminatedUnion('action', [
    z.object({ op: z.literal('history'), action: z.literal('list'), path: z.string().min(1).max(4096) }).strict(),
    z.object({ op: z.literal('history'), action: z.literal('read'), path: z.string().min(1).max(4096), id: z.string().min(1).max(128) }).strict(),
    z.object({
      op: z.literal('history'), action: z.literal('restore'),
      path: z.string().min(1).max(4096), id: z.string().min(1).max(128),
      baseRev: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    }).strict(),
  ]),
  z.discriminatedUnion('action', [
    z.object({
      op: z.literal('writeGrant'), action: z.literal('check'),
      path: z.string().min(1).max(4096),
      /** POO-450 review P1-11: check against THIS session's recorded grants
       * (the handler ctx carries none). */
      sessionId: z.string().min(1).max(128).optional(),
    }).strict(),
    z.object({
      op: z.literal('writeGrant'), action: z.literal('grant'),
      path: z.string().min(1).max(4096),
      level: z.enum(['once', 'session', 'project']),
      sessionId: z.string().min(1).max(128).optional(),
      workspaceId: z.string().min(1).max(128).optional(),
    }).strict(),
  ]),
  /** Quiet badge / ⌘Z rebuild — change-set store (populated from U6). */
  z.discriminatedUnion('action', [
    z.object({ op: z.literal('changeSets'), action: z.literal('list'), path: z.string().min(1).max(4096) }).strict(),
    /**
     * POO-450 (U13 并入项 A): persist an undo across restarts. The renderer's
     * ⌘Z / checklist undo only lived in the in-memory registry before — the
     * trusted-side change-set store (which the list op reads) must hear about
     * it or a restarted client re-offers undone records. `changeSetId` is the
     * set's correlation id (its `toolUseId`, the same key U6 recorded it
     * under); unknown ids are ignored by the store.
     */
    z.object({
      op: z.literal('changeSets'), action: z.literal('markUndone'),
      path: z.string().min(1).max(4096),
      changeSetId: z.string().min(1).max(128),
      recordIds: z.array(z.string().min(1).max(128)).min(1).max(200),
    }).strict(),
  ]),
  z.object({
    op: z.literal('syncPending'),
    /**
     * POO-450 (U13): a TARGETED publish for one project file (the sync
     * controller's debounced self-save / leave flush / merge re-publish).
     * Absent = the journal-wide retry (startup 补传 / quit 冲洗).
     */
    path: z.string().min(1).max(4096).optional(),
    productSpaceId: z.string().min(1).max(128).optional(),
    projectId: z.string().min(1).max(128).optional(),
    assetId: z.string().min(1).max(128).optional(),
    /** The pc revision the caller last saw — the CAS token (409 → three-option). */
    expectedRevision: z.number().int().min(1).optional(),
    /**
     * Review R3 #2: the sha256 of the bytes the change was applied ON TOP OF
     * (the sync store's last-known server checksum / the registry baseline).
     * Without a CAS revision the trusted publish validates the server's
     * CURRENT checksum against it — mismatch → conflict (three-option),
     * absent → the publish fails closed (never blind).
     */
    baselineChecksumSha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  }).strict(),
])
export type FileEditRequest = z.output<typeof FileEditRequestSchema>

export const FileDescribeResultSchema = z.object({
  realPath: z.string().min(1),
  kind: z.enum(['text', 'binary', 'missing']),
  sizeBytes: z.number().int().min(0),
  mtimeMs: z.number(),
  textEditable: z.boolean(),
  notEditableReason: z.enum(['too-large', 'not-utf8', 'missing', 'binary']).optional(),
  /** own = inside the session/workspace/project territory; external needs a grant; blocked is refused. */
  writeScope: z.enum(['own', 'external', 'blocked']),
  /** sha256 of the current bytes; null when missing. */
  rev: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
}).strict()
export type FileDescribeResult = z.output<typeof FileDescribeResultSchema>

export const FileReadTextResultSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('ok'),
    realPath: z.string().min(1),
    /** LF-normalized, BOM stripped. */
    content: z.string().max(10 * 1024 * 1024),
    rev: z.string().regex(/^[0-9a-f]{64}$/),
    sizeBytes: z.number().int().min(0),
    mtimeMs: z.number(),
    eol: z.enum(['lf', 'crlf']),
    bom: z.boolean(),
  }).strict(),
  z.object({
    status: z.literal('failed'),
    reason: z.enum(['missing', 'too-large', 'not-utf8', 'not-regular-file', 'out-of-scope', 'sensitive']),
  }).strict(),
])
export type FileReadTextResult = z.output<typeof FileReadTextResultSchema>

export const FileEditApplyResultSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.enum(['applied', 'partial', 'nothing-to-do']),
    rev: z.string().regex(/^[0-9a-f]{64}$/),
    changes: z.array(FileEditChangeRecordSchema).max(200),
    notDone: z.array(FileEditNotDoneSchema).max(200),
  }).strict(),
  z.object({
    status: z.literal('failed'),
    reason: z.enum(['engine-unavailable', 'engine-timeout', 'engine-error', 'too-large', 'unsupported-format']),
  }).strict(),
  FileWriteTextResultSchema.options.find((o) => o.shape.status.value === 'refused')!,
  FileWriteTextResultSchema.options.find((o) => o.shape.status.value === 'conflict')!,
  FileWriteTextResultSchema.options.find((o) => o.shape.status.value === 'grant-required')!,
  FileWriteTextResultSchema.options.find((o) => o.shape.status.value === 'io-error')!,
])
export type FileEditApplyResult = z.output<typeof FileEditApplyResultSchema>

export const FileHistoryListResultSchema = z.object({
  entries: z.array(FileHistoryEntrySchema).max(200),
  currentId: z.string().min(1).max(128).nullable(),
}).strict()
export type FileHistoryListResult = z.output<typeof FileHistoryListResultSchema>

export const FileHistoryReadResultSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('ok'),
    entry: FileHistoryEntrySchema,
    /** LF-normalized text when the blob decodes as UTF-8 and fits the cap. */
    content: z.string().max(10 * 1024 * 1024).optional(),
    sizeBytes: z.number().int().min(0),
  }).strict(),
  z.object({ status: z.literal('failed'), reason: z.enum(['missing-entry', 'too-large', 'not-utf8']) }).strict(),
])
export type FileHistoryReadResult = z.output<typeof FileHistoryReadResultSchema>

export const FileWriteGrantCheckResultSchema = z.object({
  /** external位置 always needs a grant for renderer-originated writes; own never does. */
  required: z.boolean(),
  granted: z.boolean(),
  writeScope: z.enum(['own', 'external', 'blocked']),
}).strict()
export type FileWriteGrantCheckResult = z.output<typeof FileWriteGrantCheckResultSchema>

export const FileWriteGrantResultSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('granted') }).strict(),
  z.object({ status: z.literal('failed'), reason: z.enum(['out-of-scope', 'blocked']) }).strict(),
])
export type FileWriteGrantResult = z.output<typeof FileWriteGrantResultSchema>

export const FileChangeSetsResultSchema = z.object({
  sets: z.array(FileEditChangeSetSchema).max(100),
}).strict()
export type FileChangeSetsResult = z.output<typeof FileChangeSetsResultSchema>

/** U13 并入项 A: the markUndone answer — the updated set, or null when the
 * caller named ids/set the store does not know. */
export const FileChangeSetsMarkUndoneResultSchema = z.object({
  updated: FileEditChangeSetSchema.nullable(),
}).strict()
export type FileChangeSetsMarkUndoneResult = z.output<typeof FileChangeSetsMarkUndoneResultSchema>

/** One journal entry that still stands between the caller and the cloud —
 * the CAS conflicts the sync controller owns (realPath maps it back to the
 * file the renderer is showing). */
export const FileSyncPendingConflictSchema = z.object({
  assetId: z.string().min(1),
  realPath: z.string().min(1).optional(),
  currentRevision: z.number().int().min(1).optional(),
}).strict()
export type FileSyncPendingConflict = z.output<typeof FileSyncPendingConflictSchema>

/** The targeted publish's structured outcome (U13). */
export const FileSyncPublishOutcomeSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('published'),
    assetId: z.string().min(1),
    version: z.number().int().min(0),
    name: z.string(),
    /** The asset's new CAS token — the next publish's expectedRevision. */
    revision: z.number().int().min(1).optional(),
  }).strict(),
  z.object({
    status: z.literal('conflict'),
    currentRevision: z.number().int().min(1).optional(),
  }).strict(),
  z.object({ status: z.literal('missing') }).strict(),
])
export type FileSyncPublishOutcome = z.output<typeof FileSyncPublishOutcomeSchema>

export const FileSyncPendingResultSchema = z.object({
  attempted: z.number().int().min(0),
  remaining: z.number().int().min(0),
  /** U13: the targeted publish's own outcome (present when `path` rode the request). */
  result: FileSyncPublishOutcomeSchema.optional(),
  /** Journal entries that still conflict after the retry (startup 补传). */
  conflicts: z.array(FileSyncPendingConflictSchema).max(50).optional(),
}).strict()
export type FileSyncPendingResult = z.output<typeof FileSyncPendingResultSchema>

export const FileEditResponseSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('describe'), result: FileDescribeResultSchema }).strict(),
  z.object({ op: z.literal('readText'), result: FileReadTextResultSchema }).strict(),
  z.object({ op: z.literal('applyEdits'), result: FileEditApplyResultSchema }).strict(),
  z.object({ op: z.literal('history'), result: z.union([FileHistoryListResultSchema, FileHistoryReadResultSchema, FileWriteTextResultSchema]) }).strict(),
  z.object({ op: z.literal('writeGrant'), result: z.union([FileWriteGrantCheckResultSchema, FileWriteGrantResultSchema]) }).strict(),
  z.object({ op: z.literal('changeSets'), result: z.union([FileChangeSetsResultSchema, FileChangeSetsMarkUndoneResultSchema]) }).strict(),
  z.object({ op: z.literal('syncPending'), result: FileSyncPendingResultSchema }).strict(),
])
export type FileEditResponse = z.output<typeof FileEditResponseSchema>

/** Per-request response tag: the handler answers with the request's own op. */
export function fileEditResponseFor<T extends FileEditRequest['op']>(
  request: FileEditRequest & { op: T },
  result: Extract<FileEditResponse, { op: T }>['result'],
): Extract<FileEditResponse, { op: T }> {
  return { op: request.op, result } as Extract<FileEditResponse, { op: T }>
}
