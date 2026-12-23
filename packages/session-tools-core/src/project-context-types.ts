/**
 * Project Context Protocol (POO-196)
 *
 * One dependency-free module for everything the project_context_* tools need:
 * the per-call re-authorized facade interface and the canonical Zod argument
 * schemas. Lives apart from tool-defs.ts (mirroring question-types.ts /
 * goal-types.ts) so handlers can import schemas without an import cycle.
 *
 * Authorization NEVER lives here: the facade implementation (server-core)
 * re-runs the full trusted-scope gate on every search/read — this module only
 * fixes the shape of the contract shared by hosts and handlers.
 */

import { z } from 'zod';
import type { AppDecisionRequest, ChatTransferResultPayload } from './chat-transfer-types.ts';

// ============================================================
// Facade Interface
// ============================================================

/**
 * POO-261 C6: one hit inside a scoped search. `kind` discriminates the two
 * hit families the admin answers with: project files (assets — `text` is the
 * bounded snippet) and fact entries (`text` is the full body from the
 * database). `layer` says whether the hit is a fact (fact source / fact
 * entry) or material; `score` is null in degraded (name-only) matches.
 */
export interface ProjectContextSearchHit {
  kind: 'asset' | 'entry';
  id: string;
  version: number;
  name: string;
  layer: 'fact' | 'material';
  /** Asset hits: the bounded snippet (null when the index has no text);
   * entry hits: the full body. */
  text: string | null;
  score: number | null;
}

/**
 * POO-261 C6: the read tool's outcome. `text` = the parsed text page (server
 * side pagination through `nextOffset`); `entry` = one fact entry read in
 * full; `original` = the original file fetched into the on-device project
 * folder (`textUnavailable` marks the automatic fallback taken because the
 * parsed text could not be served at all).
 */
export type ProjectContextReadResult =
  | {
      ok: true;
      kind: 'text';
      version: number;
      name: string;
      layer: 'fact' | 'material';
      content: string;
      /** null = the text is exhausted; otherwise continue reading with
       * `offset=<nextOffset>` (a character offset). */
      nextOffset: number | null;
    }
  | {
      ok: true;
      kind: 'entry';
      version: number;
      title: string;
      body: string;
      // POO-486: the connector placeholder source joins the union (mirrors
      // the contract's PcEntrySourceSchema extension).
      source: { kind: 'session'; title: string | null } | { kind: 'asset'; assetId: string; version: number } | { kind: 'connector'; url: string; note?: string } | null;
      /** POO-261 review fix (F7): the entry's lifecycle state, so the tool
       * output can tell an archived entry from an active one and refuse a
       * trashed one. Absent (older facade builds) reads as active. */
      status?: 'active' | 'archived' | 'trashed';
    }
  | {
      ok: true;
      kind: 'original';
      version: number;
      name: string;
      layer: 'fact' | 'material';
      path: string;
      /** True when the local copy was already current and was reused without
       * a download. */
      reused: boolean;
      /** True when this fetch was the automatic fallback for a file whose
       * parsed text could not be read. */
      textUnavailable?: boolean;
    }
  | { ok: false; error: string };

/**
 * POO-196: per-call re-authorized access to the enterprise project's shared
 * file area. The IMPLEMENTATION lives server-side (server-core): every
 * search/read re-runs the full trusted-scope gate — no cached authorization
 * decides anything. The tool handlers only ever see this interface.
 *
 * POO-215 U1: `suggest` is the distillation-suggestion gate. It performs NO
 * admin call and NO write — the entries themselves travel to the renderer
 * through the tool_result for the user to confirm one by one (adjudication
 * Q5: model suggests, user disposes; never an automatic deposit). The facade
 * method only answers "is THIS session authorized to surface suggestions for
 * its committed project", so a non-project turn can never raise the card.
 */
export interface ProjectContextFacade {
  /** POO-261 C6: `scope` is REQUIRED — "files" searches the project's file
   * area, "facts" searches fact entries plus fact-source files.
   * POO-384 U6 (U9-adjacent): `unindexedCount` — the best-effort number of
   * active files whose CURRENT version is not `indexed` (still processing or
   * stored-only), capped at 501 meaning "500+". OPTIONAL: a count that could
   * not be taken (any failure) is simply absent — it never degrades the
   * search itself. */
  search(input: { query: string; scope: 'files' | 'facts'; limit?: number }): Promise<{ degraded: boolean; hits: ProjectContextSearchHit[]; unindexedCount?: number }>;
  read(input: {
    assetId?: string;
    entryId?: string;
    version?: number;
    /** Character offset into the parsed text — continue a previous page. */
    offset?: number;
    /** Fetch the ORIGINAL file into the on-device project folder and return
     * its absolute path instead of parsed text. */
    original?: boolean;
  }): Promise<ProjectContextReadResult>;
  suggest(): Promise<{ ok: true } | { ok: false; error: string }>;
  /**
   * POO-253 / POO-331 S6: stage a project skill draft from a LOCAL package at
   * `sourcePath` — validates the path, loads and validates the package with
   * the exact page-import gates, registers the draft in the main process
   * (24h), and emits the draft event to the renderer. The event and the
   * return value carry NO file content (file list = paths + sizes; one
   * bounded SKILL.md preview). NO database write and NO disk write.
   */
  stageSkillDraft?(draft: ProposeProjectSkillDraftInput): Promise<ProposeProjectSkillResult>;
  /**
   * POO-331 S2: read-only inspection of a local skill package (.zip or skill
   * folder) — loads and validates it with the exact page-import gates and
   * reports name/description/file list/total size. Performs NO write of any
   * kind and never returns file contents.
   */
  inspectProjectSkillPackage?(input: { sourcePath: string }): Promise<ProjectSkillInspectResult>;
  /**
   * POO-331 S2: install a local skill package into the session's project —
   * fresh installs mirror the page import; a same-slug skill is a STRUCTURED
   * pending decision (status 'conflict'), never an error and never an install.
   */
  installProjectSkill?(input: { sourcePath: string }): Promise<ProjectSkillInstallResult>;
  /**
   * POO-332 T3: upload local files/folders into the session's project file
   * library. Takes LOCATIONS only — bytes never ride the arguments. Direct
   * execution happens for all-user-attachment batches with no same-name
   * conflicts; anything needing the user's decision returns the STRUCTURED
   * pending result (status 'awaiting_user' + decision data), never an error.
   */
  uploadProjectFiles?(input: { paths: string[] }): Promise<UploadProjectFilesResult>;
  /**
   * POO-305: emit a structured project prompt draft event to the renderer for
   * user confirmation (CMD-06). Performs NO database write; the contract's
   * field rules re-validate here (server-core owns the generated contract).
   */
  proposePrompt?(draft: ProposeProjectPromptDraftInput): Promise<ProposeProjectPromptResult>;
  /**
   * POO-376: line-level grep across the session's own project files (ONE file
   * when `assetId` is given, the file area otherwise). OPTIONAL like the other
   * facade extensions — an older facade build without it fails closed in the
   * handler with an explicit unavailable message, never a crash.
   */
  grepLines?(input: { query: string; assetId?: string; contextLines?: number; limit?: number }): Promise<ProjectContextGrepResult>;
  /**
   * POO-376: read an exact 1-based line range of ONE project file (its
   * CURRENT version). OPTIONAL for the same reason as `grepLines`.
   */
  readLines?(input: { assetId: string; start?: number; limit?: number }): Promise<ProjectContextReadLinesResult>;
}

// ============================================================
// Canonical Zod Schemas
// ============================================================

export const ProjectContextSearchArgsSchema = z.object({
  query: z.string().min(1).max(2048).describe('What to look for in the project shared area. Matched against file names, entry titles and (when the search index is available) content.'),
  scope: z.enum(['files', 'facts']).describe('REQUIRED. "files" = every active project file (its current version). "facts" = fact entries plus the files currently marked as fact sources.'),
  limit: z.number().int().min(1).max(20).default(10).describe('Max hits to return (default 10, cap 20)'),
}).strict();

export const ProjectContextReadArgsSchema = z.object({
  assetId: z.string().min(1).max(128).optional().describe('Asset id of the project shared file (from an @ mention or a project_context_search hit). Provide assetId OR entryId, not both.'),
  entryId: z.string().min(1).max(128).optional().describe('Id of a fact entry (from a project_context_search hit scoped to "facts"). Provide assetId OR entryId, not both.'),
  version: z.number().int().min(1).optional().describe('Specific file version to read. Omit for the latest.'),
  offset: z.number().int().min(0).optional().describe('Character offset to continue a previous read — pass the offset=<nextOffset> value the previous read reported.'),
  original: z.boolean().optional().describe('True = fetch the ORIGINAL file to this device instead of reading parsed text; the result names where it was saved. Use when the parsed text is not what you need.'),
}).strict();

/**
 * The read args WITH the exactly-one-of rule applied. The registry tool def
 * must keep the plain ZodObject (`.shape` access in the Claude SDK toolset
 * builder — see the GenUiComponentsArraySchema note in tool-defs.ts), so the
 * cross-field refine lives on this derived schema and the HANDLER parses
 * through it; the model that breaks the rule gets an invalid-arguments
 * error before the facade is ever invoked.
 */
export const ProjectContextReadArgsRefinedSchema = ProjectContextReadArgsSchema.refine(
  value => Boolean(value.assetId) !== Boolean(value.entryId),
  { message: 'Provide exactly one of assetId or entryId' },
);

/**
 * POO-215 U1/U2, POO-261 C5: one distillation suggestion — a SELF-CONTAINED
 * fact entry the model distilled from this turn's output, NOT a quote of the
 * chat history. Every confirmed entry becomes ONE project fact entry
 * (`POST /entries`), so the bounds mirror that contract exactly: at most 5
 * entries per call (the checklist card stays scannable), title ≤ 200 chars,
 * body ≤ 10000 chars. Tags are gone (POO-261): facts have no tag vocabulary.
 */
export const ProjectContextSuggestArgsSchema = z.object({
  entries: z.array(z.object({
    title: z.string().min(1).max(200).describe('One-sentence fact-entry title'),
    body: z.string().min(1).max(10_000).describe('Complete, readable-on-its-own body: conclusions, steps, or the final artifact content — never a raw chat transcript'),
  }).strict()).min(1).max(5).describe('The distilled fact entries to offer (1-5 per call; each user-confirmed entry becomes one project fact entry)'),
}).strict();

export type ProjectContextSuggestArgs = z.output<typeof ProjectContextSuggestArgsSchema>;

/**
 * The tool_result payload the distillation card parses. `suggestions` mirrors
 * the accepted entries verbatim plus a stable id the renderer keys its
 * per-entry state on; the model never writes this envelope itself.
 */
export const PC_DISTILL_RESULT_MARKER = 'PC_DISTILL_SUGGESTIONS_V1';

/**
 * POO-261 C6 / D12 「参考了」: the machine-readable reference line the
 * search/read tools append to every successful tool_result. The renderer
 * (packages/ui, POO-261 C7) parses this marker out of the tool message text —
 * `structuredContent` never reaches it, so the line IS the transport.
 */
export const PC_REFS_V1_MARKER = 'PC_REFS_V1';

/**
 * POO-261 review fix (F6): the renderer parser only trusts the marker inside
 * the LAST 4000 characters of the tool_result (its tail window), so a longer
 * line would be cut mid-JSON and void the whole line. The producer keeps the
 * line strictly under that window.
 */
const PC_REFS_LINE_MAX_CHARS = 3_999;

/** One reference item inside a PC_REFS_V1 line. */
export interface ProjectContextRefItem {
  kind: 'asset' | 'entry';
  id: string;
  version: number;
  /** File name (assets) or entry title (entries). */
  name: string;
  layer: 'fact' | 'material';
  /** Which tool call surfaced the item in THIS result. */
  via: 'search' | 'read';
}

/**
 * Serializes one tool call's reference items into the trailing PC_REFS_V1
 * line. Dedup within the call happens by kind+id, capped at 100 items —
 * cross-call dedup is the renderer's job (D12). An empty item list yields no
 * line at all. When the line would not fit the parser's 4000-char tail
 * window, ITEMS are dropped from the tail until it fits — a shorter honest
 * line beats a cut-broken one.
 */
export function buildProjectRefsLine(items: ProjectContextRefItem[]): string | null {
  const seen = new Set<string>();
  const unique: ProjectContextRefItem[] = [];
  for (const item of items) {
    const key = `${item.kind}:${item.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(item);
    if (unique.length >= 100) break;
  }
  if (unique.length === 0) return null;
  let line = `${PC_REFS_V1_MARKER} ${JSON.stringify({ items: unique })}`;
  while (line.length >= PC_REFS_LINE_MAX_CHARS && unique.length > 1) {
    unique.pop();
    line = `${PC_REFS_V1_MARKER} ${JSON.stringify({ items: unique })}`;
  }
  if (line.length >= PC_REFS_LINE_MAX_CHARS) return null;
  return line;
}

export interface ProjectContextSuggestion {
  id: string;
  title: string;
  body: string;
}

// ============================================================
// Project Skill Draft Tool (POO-253 / POO-331 S6) — propose_project_skill
// ============================================================

export const PROPOSE_PROJECT_SKILL_TOOL_NAME = 'propose_project_skill' as const;

/**
 * POO-331 S6: the tool takes a LOCATION, not bytes. The package files are
 * loaded and validated app-side with the exact page-import gates and staged
 * in the main process; the schema has no `files`/`content_base64` at all, so
 * file content can never cross the model boundary through this tool.
 */
export const ProposeProjectSkillArgsSchema = z.object({
  name: z.string().trim().min(1).max(256).describe('Display name for the proposed project skill'),
  description: z.string().trim().min(1).max(8_192).describe('What the skill does and when it should be used'),
  icon: z.string().trim().min(1).max(64).optional().describe('Optional emoji icon for the skill'),
  sourcePath: z.string().trim().min(1).max(4096).describe('Absolute path to the local skill package: a .zip archive or a folder containing SKILL.md. Pass the LOCATION only — never read, unzip or encode the files yourself.'),
}).strict();

export type ProposeProjectSkillArgs = z.output<typeof ProposeProjectSkillArgsSchema>;

export interface ProposeProjectSkillDraftInput {
  name: string;
  description: string;
  icon?: string;
  sourcePath: string;
}

export type ProposeProjectSkillResult =
  | { ok: true; draftId: string }
  | { ok: false; error: string };

// ============================================================
// POO-331 S2 — inspect_project_skill / install_project_skill
// ============================================================

export const INSPECT_PROJECT_SKILL_TOOL_NAME = 'inspect_project_skill' as const;
export const INSTALL_PROJECT_SKILL_TOOL_NAME = 'install_project_skill' as const;

/** Both tools take exactly one argument: WHERE the package lives. No content
 * ever rides the arguments — no base64, no inline file contents. */
const ProjectSkillSourcePathSchema = z.string().trim().min(1).max(4096).describe(
  'Absolute path to the local skill package: a .zip archive or a folder containing SKILL.md. Pass the LOCATION only — never read, unzip or encode the files yourself.',
);

export const InspectProjectSkillArgsSchema = z.object({
  sourcePath: ProjectSkillSourcePathSchema,
}).strict();

export const InstallProjectSkillArgsSchema = z.object({
  sourcePath: ProjectSkillSourcePathSchema,
}).strict();

export type InspectProjectSkillArgs = z.output<typeof InspectProjectSkillArgsSchema>;
export type InstallProjectSkillArgs = z.output<typeof InstallProjectSkillArgsSchema>;

// ============================================================
// POO-332 T3 — upload_project_files
// ============================================================

export const UPLOAD_PROJECT_FILES_TOOL_NAME = 'upload_project_files' as const;

/**
 * POO-332 T3: the tool takes ONLY locations — 1 to 50 absolute paths (files
 * or folders). Strict: no boolean confirmation flags, no content fields, so
 * file content can never cross the model boundary through this tool.
 */
export const UploadProjectFilesArgsSchema = z.object({
  paths: z.array(
    z.string().trim().min(2).max(4096).startsWith('/').describe(
      'Absolute local path to ONE file or folder. Pass the LOCATION only — never read or encode the files yourself.',
    ),
  ).min(1).max(50).describe(
    '1 to 50 absolute local paths (files or folders) to upload into the project file library.',
  ),
}).strict();

export type UploadProjectFilesArgs = z.output<typeof UploadProjectFilesArgsSchema>;

/**
 * Result of the upload tool (facade → tool handler).
 *
 * - `status: 'uploaded'` — the direct-execution chain ran in-turn; `payload`
 *   carries the terminal CHAT_TRANSFER_RESULT_V1 snapshot (done/partial/
 *   failed/cancelled).
 * - `status: 'awaiting_user'` — the batch needs the user (non-attachment
 *   confirmation, or same-name conflicts). `decision` carries kind/manifest/
 *   conflicts/allowed options DATA-ONLY; the token is already registered
 *   main-process side. Nothing was uploaded.
 * - `status: 'failed'` — the call could not even start (scope, popover,
 *   per-session transfer mutex, resolution). Nothing was uploaded.
 */
export type UploadProjectFilesResult =
  | { ok: true; status: 'uploaded'; jobId: string; payload: ChatTransferResultPayload; firstLine: string }
  | { ok: true; status: 'awaiting_user'; transferId: string; decision: AppDecisionRequest; payload: ChatTransferResultPayload; firstLine: string }
  | { ok: false; error: string; message?: string };

/** One package file reported by the inspect tool — path + size, NEVER content. */
export interface ProjectSkillPackageFileInfo {
  path: string;
  sizeBytes: number;
}

/** Result of the read-only package inspection (facade → tool handler). */
export type ProjectSkillInspectResult =
  | {
    ok: true;
    name: string;
    description: string;
    icon?: string;
    files: ProjectSkillPackageFileInfo[];
    totalBytes: number;
  }
  | { ok: false; error: string; message?: string };

/**
 * Result of the install tool (facade → tool handler). A same-slug skill is a
 * PENDING DECISION (`status: 'conflict'`) — the facade registers a decision
 * token around an opaque `transferId` and returns the DATA-ONLY
 * {@link AppDecisionRequest}; the handler hands it to
 * `ctx.callbacks.onAppDecisionRequested` and the app asks the user in the
 * input box. Not an error, and must not be retried.
 */
export type ProjectSkillInstallResult =
  | { ok: true; status: 'installed'; skillName: string; fileCount: number }
  | {
    ok: true;
    status: 'conflict';
    /** Name derived from the package (what the new skill would be called). */
    skillName: string;
    fileCount: number;
    existingSkillName: string;
    existingSkillVersion: number;
    /** Whether the viewer may publish a new version directly (creator or project owner/manager). */
    canDirectEdit: boolean;
    /** A conflict-free slug suggestion for the rename resolution. */
    suggestedSlug: string;
    /**
     * POO-331 S3: the app-decision payload (kind + data). The token is
     * already registered main-process side; identity never rides here.
     */
    decision: AppDecisionRequest;
  }
  | { ok: false; error: string; message?: string };

// ============================================================
// Project Prompt Draft Tool (POO-305) — propose_project_prompt
// ============================================================

export const PROPOSE_PROJECT_PROMPT_TOOL_NAME = 'propose_project_prompt' as const;

// Limits mirrored from the generated project-prompts contract
// (PROJECT_PROMPT_NAME_MAX_CHARS / _DESCRIPTION_MAX_CHARS / _BODY_MAX_BYTES).
// This package stays dependency-free (@polo-ai/shared is NOT a dependency —
// see question-types.ts / goal-types.ts), so the FULL contract rules (name
// pattern, reserved build-in names, NUL guard, UTF-8 byte ceiling) re-run in
// the server-core facade against the contract schemas themselves.
export const PROPOSE_PROJECT_PROMPT_MAX_NAME_CHARS = 64;
export const PROPOSE_PROJECT_PROMPT_MAX_DESCRIPTION_CHARS = 500;
export const PROPOSE_PROJECT_PROMPT_MAX_BODY_CHARS = 100 * 1024;

export const ProposeProjectPromptArgsSchema = z.object({
  name: z.string().trim().min(1).max(PROPOSE_PROJECT_PROMPT_MAX_NAME_CHARS)
    .describe('The prompt display name — it IS the /name invocation token. Chinese characters, letters, digits, "-" and "_" only; no whitespace, no "/"'),
  // POO-324: optional — the system derives the description from the body's
  // first non-blank line when omitted. The key STAYS for models that still
  // send one (trimmed, capped by the contract's description bound); `null`
  // (what models commonly send when told not to fill a field) is folded to
  // `undefined` — it is equivalent to omission, not a schema error.
  description: z.string().trim().max(PROPOSE_PROJECT_PROMPT_MAX_DESCRIPTION_CHARS).nullish().transform(value => value ?? undefined)
    .describe('Optional. What the prompt does — omit it; the system derives a summary from the body\'s first line automatically'),
  body: z.string().min(1).max(PROPOSE_PROJECT_PROMPT_MAX_BODY_CHARS)
    .describe('Instruction body. Use $ARGUMENTS to mark where the arguments the user typed after /name are inserted'),
}).strict();

export type ProposeProjectPromptArgs = z.output<typeof ProposeProjectPromptArgsSchema>;

export interface ProposeProjectPromptDraftInput {
  name: string;
  /** POO-324: optional — absent means the server-core facade derives it from
   * `body` (the same first-non-blank-line rule as every other write path). */
  description?: string;
  body: string;
}

export type ProposeProjectPromptResult =
  | { ok: true; draftId: string }
  | { ok: false; error: string };

// ============================================================
// POO-376 — project_context_grep / project_context_read_lines
// ============================================================

/**
 * POO-376: line-level lookups into ONE consistent plain-text view of the
 * project's files. Binary formats (docx/pdf/xlsx/…) are converted to plain
 * text entirely behind the tools; the line numbers both tools answer with
 * refer to THAT converted text, so a grep hit's line can always be re-read
 * with `project_context_read_lines`. Neither the conversion nor its cache
 * (keyed by file record path + version, invalidated on any version change)
 * is ever visible in a schema description or a tool result.
 */

export const PROJECT_CONTEXT_GREP_TOOL_NAME = 'project_context_grep' as const;
export const PROJECT_CONTEXT_READ_LINES_TOOL_NAME = 'project_context_read_lines' as const;

/** The file a grep hit came from or read_lines read — always the CURRENT
 * version (these tools never address an older one; `project_context_read`
 * with `version` covers that). */
export interface ProjectContextLineFileRef {
  assetId: string;
  version: number;
  name: string;
  layer: 'fact' | 'material';
}

/** One grep hit: a 1-based line number, the raw context block and the file. */
export interface ProjectContextGrepHit {
  /** 1-based line number of the MATCHED line (the block may start earlier
   * when context lines are included). */
  line: number;
  /** The matched line plus the requested context lines, raw text joined by
   * `\n` — no line-number prefixes (the handler renders those). */
  snippet: string;
  file: ProjectContextLineFileRef;
}

export type ProjectContextGrepResult =
  | {
      ok: true;
      hits: ProjectContextGrepHit[];
      /** Matching lines found in full, BEFORE the output cap cut any. */
      totalMatches: number;
      /** Hits actually carried in `hits` (≤ the call's limit). */
      returned: number;
      /** Files whose text was searched. */
      filesSearched: number;
      /** Files whose text could not be made readable — skipped and counted,
       * never fabricated. Oversized (download-confirmation-pending) files are
       * counted here too, with the subset in {@link filesTooLarge}. */
      filesSkipped: number;
      /** Review P1-1 — the project's TOTAL file-list size, so the answer can
       * state its own coverage honestly (a no-assetId grep examines at most
       * the first 20 files of the list). A single-file grep answers 1. */
      filesTotal: number;
      /** Review P2 (r2) — true when `filesTotal` is only a LOWER BOUND: the
       * whole-list count hit its page cap or was pulled up short by a
       * mid-count admin failure (rendered「N+」; `hasMore` is then always
       * true). */
      filesTotalCapped: boolean;
      /** Review P1-1 — true when list files were NOT examined this call
       * (beyond the first-20 bound, or the hit cap stopped early). */
      hasMore: boolean;
      /** Subset of `filesSkipped`: files too large to download without the
       * user's explicit confirmation (never auto-confirmed by these tools). */
      filesTooLarge: number;
    }
  | { ok: false; error: string };

export type ProjectContextReadLinesResult =
  | {
      ok: true;
      file: ProjectContextLineFileRef;
      /** 1-based first line actually returned (clamped into the file). */
      startLine: number;
      /** Raw lines WITHOUT line-number prefixes (the handler renders those). */
      lines: string[];
      totalLines: number;
      /** True when the requested range was clipped — the limit cap or EOF
       * cut it short (start beyond EOF answers an empty `lines`). */
      truncated: boolean;
      /** Review P2-2 — true when the SOURCE BODY itself was cut at the
       * character cap, so `totalLines` counts the readable view only and
       * lines beyond it do not exist to this tool. */
      bodyTruncated: boolean;
    }
  | { ok: false; error: string };

export const PROJECT_CONTEXT_GREP_MAX_QUERY_CHARS = 512;
export const PROJECT_CONTEXT_GREP_MAX_CONTEXT_LINES = 5;
export const PROJECT_CONTEXT_GREP_MAX_HITS = 100;
export const PROJECT_CONTEXT_READ_LINES_MAX_LINES = 2000;

export const ProjectContextGrepArgsSchema = z.object({
  query: z.string().trim().min(1).max(PROJECT_CONTEXT_GREP_MAX_QUERY_CHARS).describe('The text to find — a literal substring, NOT a regex; matching is case-insensitive.'),
  assetId: z.string().min(1).max(128).optional().describe('Restrict the search to ONE file (an assetId from a project_context_search hit or an @ mention). Omit it to check the project\'s files in list order — at most the FIRST 20 files per call; locate the file with project_context_search first and pass assetId for a precise search.'),
  contextLines: z.number().int().min(0).max(PROJECT_CONTEXT_GREP_MAX_CONTEXT_LINES).default(1).describe('Raw lines shown before and after each hit (default 1, max 5).'),
  limit: z.number().int().min(1).max(PROJECT_CONTEXT_GREP_MAX_HITS).default(20).describe('Max hits to return (default 20, cap 100).'),
}).strict();

export const ProjectContextReadLinesArgsSchema = z.object({
  assetId: z.string().min(1).max(128).describe('Asset id of the project file (from a project_context_search hit, a project_context_grep hit or an @ mention). Reads the file\'s CURRENT version.'),
  start: z.number().int().min(1).default(1).describe('First line to return (1-based).'),
  limit: z.number().int().min(1).max(PROJECT_CONTEXT_READ_LINES_MAX_LINES).default(200).describe('Max lines to return (default 200, cap 2000).'),
}).strict();

// ============================================================
// POO-331 S2 — the ONE project-session tool name list
// ============================================================

/**
 * The tool names gated by SessionToolFilterOptions.allowProjectContext.
 * This constant is THE single source: tool-defs.ts filters with it and the
 * Pi adapter (shared/agent/pi-agent.ts) re-checks with it — previously two
 * hardcoded copies that had to be edited in lockstep. session-tools-core
 * stays dependency-free; shared imports FROM here (never the reverse).
 */
export const PROJECT_CONTEXT_TOOL_NAMES = [
  'project_context_search',
  'project_context_read',
  'project_context_suggest',
  PROPOSE_PROJECT_SKILL_TOOL_NAME,
  PROPOSE_PROJECT_PROMPT_TOOL_NAME,
  INSPECT_PROJECT_SKILL_TOOL_NAME,
  INSTALL_PROJECT_SKILL_TOOL_NAME,
  UPLOAD_PROJECT_FILES_TOOL_NAME,
  // POO-376: the line-level read/search pair — read-only, so it rides the
  // same visibility gate and stays untouched by the write-tool (POO-358) flag.
  PROJECT_CONTEXT_GREP_TOOL_NAME,
  PROJECT_CONTEXT_READ_LINES_TOOL_NAME,
] as const;

/** Set form for membership checks (tool filtering and per-call re-checks). */
export const PROJECT_CONTEXT_TOOL_NAME_SET: ReadonlySet<string> = new Set<string>(PROJECT_CONTEXT_TOOL_NAMES);
