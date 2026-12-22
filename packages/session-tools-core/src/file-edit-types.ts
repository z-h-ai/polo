/**
 * POO-450 (U6, interface B): the `edit_file_at` / `open_file_in_sidebar`
 * contract — argument schemas and the host-side facade the handlers run
 * against.
 *
 * This package stays dependency-free (@polo-ai/shared is NOT a dependency —
 * see project-context-types.ts for the same rule), so the anchor/op/record
 * shapes from `@polo-ai/shared/protocol/file-edit` are DUPLICATED here
 * verbatim. The authoritative zod module stays in shared; a server-core test
 * pins the two shapes assignable so they cannot drift apart silently.
 *
 * Division of labor (mirrors the project-context facade discipline):
 * - the HANDLER (handlers/file-edit.ts) validates arguments, resolves the
 *   facade once per call, and formats the model-facing summary;
 * - the FACADE (server-core) owns every judgment: the per-turn named-file
 *   grant, the write-scope grant gate, the applyEdits dispatch through the
 *   U2 write pipeline, the deferred (courtesy) queue, the change-set store
 *   and the two transient session events. Null/absent facade = the turn is
 *   not a file-edit turn — fail closed.
 */

import { z } from 'zod';

/* ------------------------------------------------------------------ */
/* Argument schemas (interface B)                                      */
/* ------------------------------------------------------------------ */

/** File edit anchors — verbatim mirror of SH FileEditAnchorSchema. */
export const FileEditAnchorDataSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('pptx'),
    slideIndex: z.number().int().min(0),
    shapeId: z.string().min(1).max(128),
    shapeName: z.string().max(256).optional(),
    paragraphIndex: z.number().int().min(0).optional(),
    rowIndex: z.number().int().min(0).optional(),
    cellIndex: z.number().int().min(0).optional(),
  }).strict(),
  z.object({
    kind: z.literal('docx'),
    contextBefore: z.string().max(256).optional(),
    contextAfter: z.string().max(256).optional(),
  }).strict(),
  z.object({
    kind: z.literal('xlsx'),
    sheetName: z.string().min(1).max(128),
    range: z.string().min(1).max(32),
  }).strict(),
  z.object({
    kind: z.literal('text'),
    line: z.number().int().min(1),
    col: z.number().int().min(1),
  }).strict(),
  z.object({ kind: z.literal('pdf'), pageNumber: z.number().int().min(1) }).strict(),
  z.object({ kind: z.literal('whole-file') }).strict(),
]);

/** Verbatim mirror of SH FileEditSetSchema. */
export const FileEditSetDataSchema = z.object({
  text: z.string().max(2 * 1024 * 1024).optional(),
  bold: z.boolean().optional(),
  fontSize: z.number().min(1).max(4000).optional(),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  value: z.union([z.string().max(32767), z.number(), z.boolean()]).optional(),
}).strict();

/** Verbatim mirror of SH FileEditOpSchema. */
export const FileEditOpDataSchema = z.object({
  anchor: FileEditAnchorDataSchema,
  find: z.string().min(1).max(2000).optional(),
  set: FileEditSetDataSchema,
  point: z.string().max(2000).optional(),
  max: z.number().int().min(1).max(200).optional(),
}).strict();

export type FileEditOpData = z.output<typeof FileEditOpDataSchema>;

/** Verbatim mirror of SH FileEditChangeRecordSchema. */
export const FileEditChangeRecordDataSchema = z.object({
  id: z.string().min(1).max(128),
  anchor: FileEditAnchorDataSchema,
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
  truncated: z.boolean().optional(),
}).strict();

export type FileEditChangeRecordData = z.output<typeof FileEditChangeRecordDataSchema>;

/** Verbatim mirror of SH FileEditNotDoneSchema. */
export const FileEditNotDoneDataSchema = z.object({
  point: z.string().max(2000).optional(),
  reason: z.enum(['anchor_not_found', 'anchor_ambiguous', 'unsupported', 'formula_cell', 'too_many_matches']),
  detail: z.string().max(500).optional(),
}).strict();

export type FileEditNotDoneData = z.output<typeof FileEditNotDoneDataSchema>;

/** `edit_file_at` input (interface B). */
export const EDIT_FILE_AT_TOOL_NAME = 'edit_file_at' as const;
export const OPEN_FILE_IN_SIDEBAR_TOOL_NAME = 'open_file_in_sidebar' as const;

/** The two file-editor session tools (shared filter/gate membership). */
export const FILE_EDIT_AT_TOOL_NAME_SET: ReadonlySet<string> = new Set<string>([
  EDIT_FILE_AT_TOOL_NAME,
  OPEN_FILE_IN_SIDEBAR_TOOL_NAME,
]);

export const EditFileAtArgsSchema = z.object({
  /** The file to edit — MUST be this turn's named file (realpath-equal). */
  file: z.string().min(1).max(4096),
  /** 1..50 ops; every op is anchor-validated BEFORE anything is written. */
  edits: z.array(FileEditOpDataSchema).min(1).max(50),
  /** selection = the user pointed at a place; rule = whole-file pattern. */
  scope: z.enum(['selection', 'rule']),
  /** Shown verbatim on the user's result card. */
  note: z.string().max(2000).optional(),
  /** The result card asks the user to answer in the conversation. */
  needsReply: z.boolean().optional(),
  /** Write a NEW file `<stem>（助手的版本）.<ext>` instead of touching the original. */
  forkOnWrite: z.boolean().optional(),
}).strict();

export type EditFileAtArgs = z.output<typeof EditFileAtArgsSchema>;

/** `open_file_in_sidebar` input (interface B). */
export const OpenFileInSidebarArgsSchema = z.object({
  path: z.string().min(1).max(4096),
  title: z.string().max(256).optional(),
}).strict();

export type OpenFileInSidebarArgs = z.output<typeof OpenFileInSidebarArgsSchema>;

/* ------------------------------------------------------------------ */
/* Facade contract (implemented server-side, interface B statuses)     */
/* ------------------------------------------------------------------ */

/** The named-file grant a turn carries (registered by the session layer). */
export interface FileEditNamedTarget {
  realPath: string;
  project?: { productSpaceId: string; projectId: string; assetId: string };
}

export interface FileEditApplyInput {
  file: string;
  edits: FileEditOpData[];
  scope: 'selection' | 'rule';
  note?: string;
  needsReply?: boolean;
  forkOnWrite?: boolean;
  /** Correlation id minted per call (see handlers/file-edit.ts). */
  toolUseId: string;
}

export interface FileEditSidebarInput {
  path: string;
  title?: string;
  toolUseId?: string;
}

/**
 * Interface B statuses. `blocked` covers not-the-named-file / missing
 * location grant / policy; `deferred` is the courtesy-queue receipt; the
 * applied family carries the finalized change records straight from the
 * write pipeline dispatcher.
 */
export type FileEditAtOutcome =
  | {
    status: 'applied' | 'partial' | 'nothing-to-do';
    rev?: string;
    changes: FileEditChangeRecordData[];
    notDone: FileEditNotDoneData[];
    forkedPath?: string;
  }
  | { status: 'deferred'; heldBy?: string; retryAt: number }
  | { status: 'blocked'; reason: 'not_the_named_file' | 'grant-required' | 'policy_forbidden'; detail?: string }
  | { status: 'failed'; reason: string; detail?: string };

export interface FileEditAtFacade {
  applyEdits(input: FileEditApplyInput): Promise<FileEditAtOutcome>;
  openInSidebar(input: FileEditSidebarInput): Promise<{ ok: true } | { ok: false; error: string }>;
}
