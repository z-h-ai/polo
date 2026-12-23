/**
 * Connector session tools (POO-486 U2 + U1 + U3) — leaf module.
 *
 * Ten model-facing tools over the user's CONNECTED connector bundles:
 * `connector_feishu_search` / `connector_feishu_fetch` read Feishu docs,
 * `connector_put_to_library` files a fetched document (or a placeholder for a
 * sheet/attachment) into the CURRENT project's library via the existing
 * upload→version→index pipeline, the U1 folder trio
 * (`connector_folder_read` / `connector_folder_search` /
 * `connector_folder_put_to_library`) reads, searches and archives files from
 * the user's CONNECTED local folders, and the U3 pairs
 * (`connector_dingtalk_search` / `connector_dingtalk_fetch`,
 * `connector_wecom_search` / `connector_wecom_fetch`) read the connected
 * DingTalk / WeCom surfaces (the WeCom one boundary-aware).
 *
 * This module is a LEAF like project-context-types.ts: handlers and tool-defs
 * both import from here, and it must never import tool-defs.ts (module cycle).
 * The Facade is per-call re-authorized behind SessionToolContext
 * .getConnectorTools — null facade = fail closed, exactly the POO-196
 * discipline. The 授权 state itself (which instance is connected) lives
 * main-process side; this module only carries the contract.
 */

import { z } from 'zod';

// ============================================================
// Tool names
// ============================================================

export const CONNECTOR_FEISHU_SEARCH_TOOL_NAME = 'connector_feishu_search';
export const CONNECTOR_FEISHU_FETCH_TOOL_NAME = 'connector_feishu_fetch';
export const CONNECTOR_PUT_TO_LIBRARY_TOOL_NAME = 'connector_put_to_library';
export const CONNECTOR_FOLDER_READ_TOOL_NAME = 'connector_folder_read';
export const CONNECTOR_FOLDER_SEARCH_TOOL_NAME = 'connector_folder_search';
export const CONNECTOR_FOLDER_PUT_TO_LIBRARY_TOOL_NAME = 'connector_folder_put_to_library';
export const CONNECTOR_DINGTALK_SEARCH_TOOL_NAME = 'connector_dingtalk_search';
export const CONNECTOR_DINGTALK_FETCH_TOOL_NAME = 'connector_dingtalk_fetch';
export const CONNECTOR_WECOM_SEARCH_TOOL_NAME = 'connector_wecom_search';
export const CONNECTOR_WECOM_FETCH_TOOL_NAME = 'connector_wecom_fetch';

/**
 * The ten connector tool names, mirrored by the Pi dispatcher gate
 * (pi-agent.ts) so the copies cannot drift. POO-486 P1-4 (review round):
 * VISIBILITY is per FAMILY — allowFeishuConnectorTools /
 * allowFolderConnectorTools / allowDingtalkConnectorTools /
 * allowWecomConnectorTools arm their own subset (see the *_TOOL_NAME_SET
 * constants below); each call still re-judges ITS OWN connector's connection
 * behind the facade.
 */
export const CONNECTOR_TOOL_NAMES = [
  CONNECTOR_FEISHU_SEARCH_TOOL_NAME,
  CONNECTOR_FEISHU_FETCH_TOOL_NAME,
  CONNECTOR_PUT_TO_LIBRARY_TOOL_NAME,
  CONNECTOR_FOLDER_READ_TOOL_NAME,
  CONNECTOR_FOLDER_SEARCH_TOOL_NAME,
  CONNECTOR_FOLDER_PUT_TO_LIBRARY_TOOL_NAME,
  CONNECTOR_DINGTALK_SEARCH_TOOL_NAME,
  CONNECTOR_DINGTALK_FETCH_TOOL_NAME,
  CONNECTOR_WECOM_SEARCH_TOOL_NAME,
  CONNECTOR_WECOM_FETCH_TOOL_NAME,
] as const;

export const CONNECTOR_TOOL_NAME_SET: ReadonlySet<string> = new Set<string>(CONNECTOR_TOOL_NAMES);

/** The Feishu half of the group (the per-name fail-closed dispatcher message). */
export const CONNECTOR_FEISHU_TOOL_NAME_SET: ReadonlySet<string> = new Set<string>([
  CONNECTOR_FEISHU_SEARCH_TOOL_NAME,
  CONNECTOR_FEISHU_FETCH_TOOL_NAME,
  CONNECTOR_PUT_TO_LIBRARY_TOOL_NAME,
]);

/** POO-486 P1-4: the U1 folder half of the group (per-name fail-closed). */
export const CONNECTOR_FOLDER_TOOL_NAME_SET: ReadonlySet<string> = new Set<string>([
  CONNECTOR_FOLDER_READ_TOOL_NAME,
  CONNECTOR_FOLDER_SEARCH_TOOL_NAME,
  CONNECTOR_FOLDER_PUT_TO_LIBRARY_TOOL_NAME,
]);

/** The U3 DingTalk half of the group (same per-name dispatcher message). */
export const CONNECTOR_DINGTALK_TOOL_NAME_SET: ReadonlySet<string> = new Set<string>([
  CONNECTOR_DINGTALK_SEARCH_TOOL_NAME,
  CONNECTOR_DINGTALK_FETCH_TOOL_NAME,
]);

/** The U3 WeCom half of the group (same per-name dispatcher message). */
export const CONNECTOR_WECOM_TOOL_NAME_SET: ReadonlySet<string> = new Set<string>([
  CONNECTOR_WECOM_SEARCH_TOOL_NAME,
  CONNECTOR_WECOM_FETCH_TOOL_NAME,
]);

// ============================================================
// Argument schemas (POO-361 tolerant-parse compatible: strict objects)
// ============================================================

export const ConnectorFeishuSearchArgsSchema = z
  .object({
    query: z.string().min(1).max(256),
  })
  .strict();
export type ConnectorFeishuSearchArgs = z.output<typeof ConnectorFeishuSearchArgsSchema>;

export const ConnectorFeishuFetchArgsSchema = z
  .object({
    /** A Feishu doc URL or a raw doc token. */
    url_or_token: z.string().min(1).max(2048),
  })
  .strict();
export type ConnectorFeishuFetchArgs = z.output<typeof ConnectorFeishuFetchArgsSchema>;

/** What the user is filing: a document (full copy), or a placeholder item. */
export const CONNECTOR_LIBRARY_KINDS = ['document', 'sheet', 'file'] as const;
export type ConnectorLibraryKind = (typeof CONNECTOR_LIBRARY_KINDS)[number];

export const ConnectorPutToLibraryArgsSchema = z
  .object({
    /** Library entry/asset display name (defaults proposed by the model). */
    name: z.string().min(1).max(200),
    /** 'document' files a full read-only markdown copy; others file a placeholder. */
    kind: z.enum(CONNECTOR_LIBRARY_KINDS),
    /** The Feishu doc URL (or token) the content comes from. */
    source_ref: z.string().min(1).max(2048),
  })
  .strict();
export type ConnectorPutToLibraryArgs = z.output<typeof ConnectorPutToLibraryArgsSchema>;

// ============================================================
// POO-486 U3: DingTalk + WeCom read tool schemas (same shapes as the
// Feishu pair — a query, and a document URL/token)
// ============================================================

export const ConnectorDingtalkSearchArgsSchema = z
  .object({
    query: z.string().min(1).max(256),
  })
  .strict();
export type ConnectorDingtalkSearchArgs = z.output<typeof ConnectorDingtalkSearchArgsSchema>;

export const ConnectorDingtalkFetchArgsSchema = z
  .object({
    /** A DingTalk doc URL or a raw doc/sheet token. */
    url_or_token: z.string().min(1).max(2048),
  })
  .strict();
export type ConnectorDingtalkFetchArgs = z.output<typeof ConnectorDingtalkFetchArgsSchema>;

export const ConnectorWecomSearchArgsSchema = z
  .object({
    query: z.string().min(1).max(256),
  })
  .strict();
export type ConnectorWecomSearchArgs = z.output<typeof ConnectorWecomSearchArgsSchema>;

export const ConnectorWecomFetchArgsSchema = z
  .object({
    /** A WeCom doc/sheet URL or a raw sheet id. */
    url_or_token: z.string().min(1).max(2048),
  })
  .strict();
export type ConnectorWecomFetchArgs = z.output<typeof ConnectorWecomFetchArgsSchema>;

// ============================================================
// POO-486 U1: local-folder tool schemas
// ============================================================

/**
 * A folder path: ABSOLUTE (must land inside one of the space's connected
 * folders) or relative to the first connected folder's root. Omitted = the
 * first connected folder's root. Enforced main-side; the schema only shapes.
 */
const ConnectorFolderPathSchema = z.string().min(1).max(4096);

export const ConnectorFolderReadArgsSchema = z
  .object({
    /** A file or directory inside a connected folder; omitted = the root. */
    path: ConnectorFolderPathSchema.optional(),
  })
  .strict();
export type ConnectorFolderReadArgs = z.output<typeof ConnectorFolderReadArgsSchema>;

export const ConnectorFolderSearchArgsSchema = z
  .object({
    /** The directory to walk (inside a connected folder); omitted = the root. */
    path: ConnectorFolderPathSchema.optional(),
    /** Case-insensitive substring matched against file names AND text content. */
    query: z.string().min(1).max(256),
  })
  .strict();
export type ConnectorFolderSearchArgs = z.output<typeof ConnectorFolderSearchArgsSchema>;

export const ConnectorFolderPutToLibraryArgsSchema = z
  .object({
    /** The file inside a connected folder to archive. */
    path: ConnectorFolderPathSchema,
    /** Library display name; defaults to the file's own name. */
    name: z.string().min(1).max(200).optional(),
  })
  .strict();
export type ConnectorFolderPutToLibraryArgs = z.output<typeof ConnectorFolderPutToLibraryArgsSchema>;

// ============================================================
// Results
// ============================================================

export interface ConnectorFeishuSearchHit {
  title: string;
  url?: string;
  snippet?: string;
}

export interface ConnectorFeishuSearchResult {
  ok: boolean;
  hits: ConnectorFeishuSearchHit[];
  /** Human-readable reason when ok is false (never error codes/fields). */
  error?: string;
}

export interface ConnectorFeishuFetchResult {
  ok: boolean;
  title?: string;
  url?: string;
  markdown?: string;
  error?: string;
}

export interface ConnectorPutToLibraryResult {
  ok: boolean;
  /** Human-readable outcome sentence for the model to relay. */
  message: string;
  assetId?: string;
  entryId?: string;
}

// ============================================================
// POO-486 U1: local-folder results
// ============================================================

/**
 * The folder read/search answers carry the composed model-facing text (the
 * roots header plus the listing/content/hits) — the fs judgment stays
 * main-process side, the facade only forwards.
 */
export interface ConnectorFolderReadResult {
  ok: boolean;
  text?: string;
  /** Human-readable reason when ok is false (never error codes/fields). */
  error?: string;
}

export interface ConnectorFolderSearchResult {
  ok: boolean;
  text?: string;
  error?: string;
}

// ============================================================
// Facade
// ============================================================

/**
 * POO-486 U2 + U1 + U3: the per-call re-authorized connector facade.
 * Null/absent = the turn is not eligible (no connector connected for the
 * session's space, non-desktop turn, stale registration) — the handlers
 * fail closed. Read at TOOL-CALL TIME so a disconnect mid-session stops
 * resolving immediately; each method re-judges ITS OWN connector's
 * connection behind the facade.
 */
export interface ConnectorToolsFacade {
  feishuSearch(query: string): Promise<ConnectorFeishuSearchResult>;
  feishuFetch(urlOrToken: string): Promise<ConnectorFeishuFetchResult>;
  putToLibrary(input: { name: string; kind: ConnectorLibraryKind; sourceRef: string }): Promise<ConnectorPutToLibraryResult>;
  /** Read ONE file or list ONE directory inside a connected folder (U1). */
  folderRead(path: string | undefined): Promise<ConnectorFolderReadResult>;
  /** Search file names and text content under ONE folder path (U1). */
  folderSearch(path: string | undefined, query: string): Promise<ConnectorFolderSearchResult>;
  /** Archive ONE folder file into the CURRENT project's library (U1). */
  folderPutToLibrary(input: { path: string; name?: string }): Promise<ConnectorPutToLibraryResult>;
  /** Search the connected DingTalk docs (U3; result types shared with Feishu). */
  dingtalkSearch(query: string): Promise<ConnectorFeishuSearchResult>;
  /** Read ONE DingTalk document as markdown (U3). */
  dingtalkFetch(urlOrToken: string): Promise<ConnectorFeishuFetchResult>;
  /** Search the connected WeCom robot's document surface (U3, boundary-aware). */
  wecomSearch(query: string): Promise<ConnectorFeishuSearchResult>;
  /** Read ONE WeCom bot-authorized document (U3, boundary-aware). */
  wecomFetch(urlOrToken: string): Promise<ConnectorFeishuFetchResult>;
}
