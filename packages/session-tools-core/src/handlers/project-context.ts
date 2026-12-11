/**
 * project_context_search / project_context_read Handlers (POO-196)
 *
 * Read-only lookups into the enterprise project's shared file area. The
 * handlers NEVER authorize anything themselves: they resolve the facade once
 * per call via ctx.getProjectContext() and forward to it. Null/absent facade
 * = the turn is not inside an authorized project session — fail closed with
 * an explicit message (never fabricated content, never a cached answer).
 *
 * All authorization (committed enterprise ProductSpace fence, membership,
 * workspace binding, per-call scope CAS) lives server-side behind the facade.
 */

import matter from 'gray-matter';
import type { SessionToolContext } from '../context.ts';
import type { ToolResult } from '../types.ts';
import { errorResponse, successResponse } from '../response.ts';
// Import from the leaf protocol module — never from tool-defs.ts — so this
// handler stays outside the tool-defs ↔ handlers module cycle.
import {
  ProjectContextSearchArgsSchema,
  // The refined derived schema carries the exactly-one-of(assetId, entryId)
  // rule — the registry's plain ZodObject must stay refine-free (see
  // project-context-types.ts).
  ProjectContextReadArgsRefinedSchema,
  ProjectContextSuggestArgsSchema,
  ProposeProjectSkillArgsSchema,
  ProposeProjectPromptArgsSchema,
  PROPOSE_PROJECT_SKILL_MAX_FILE_BYTES,
  PROPOSE_PROJECT_SKILL_MAX_TOTAL_BYTES,
  PC_DISTILL_RESULT_MARKER,
  buildProjectRefsLine,
  type ProjectContextRefItem,
  type ProjectContextSearchHit,
  type ProjectContextSuggestion,
  type ProposeProjectSkillDraftFile,
} from '../project-context-types.ts';

const PROJECT_CONTEXT_TOOLS_UNAVAILABLE = '当前会话不在项目文件库范围内';

/**
 * POO-261 C6: the search tool's whole output stays under this many
 * characters. A fact-entry body that would not fit degrades to title + first
 * 200 chars + an explicit "read it with project_context_read" pointer
 * instead of a silent clip.
 *
 * POO-261 review fix (F6): the budget is a HARD cap that includes the
 * trailing PC_REFS_V1 reference line (which the producer itself keeps under
 * the parser's 4000-char tail window). Once the budget cannot carry a full
 * line, the remaining hits degrade to TITLE-ONLY lines (no body, no
 * snippet); a hit that does not even fit as a title is dropped and counted,
 * and the count is reported in a trailing notice suggesting a more specific
 * query.
 */
const PC_SEARCH_OUTPUT_MAX_CHARS = 40_000;
const PC_SEARCH_ENTRY_FALLBACK_CHARS = 200;
/** Reserved head-room for the「另有 N 条结果未展示」notice line. */
const PC_SEARCH_HIDDEN_NOTICE_RESERVE_CHARS = 120;

/** Collapse any whitespace run (entries and snippets render one line). */
function collapseText(text: string | null): string {
  if (!text) return '';
  return text.replace(/\s+/g, ' ').trim();
}

// ---------------------------------------------------------------------------
// POO-304 (D7): every search hit name and every read result carries a ready
// -to-use `polo-file://` link so the assistant can copy it into its answer
// unchanged. The encoding mirrors `buildPoloFileLink` in
// packages/shared/src/utils/markdown-link-target.ts — THIS package must not
// depend on @polo-ai/shared (see tool-defs.ts), so the contract is duplicated
// here verbatim and pinned by handlers/project-context-links.test.ts.
// ---------------------------------------------------------------------------

/**
 * `encodeURIComponent` leaves `! ( ) * '` unencoded; the conversation
 * contract adds those five because asset ids only guarantee non-blank.
 */
function encodePoloFileId(value: string): string {
  const EXTRA: Record<string, string> = { '!': '%21', '(': '%28', ')': '%29', '*': '%2A', "'": '%27' };
  return encodeURIComponent(value).replace(/[()!*']/g, (ch) => EXTRA[ch] ?? ch);
}

/** The `polo-file://project|entry/<id>?v=<version>` address for one item. */
function poloFileLinkAddress(kind: 'asset' | 'entry', id: string, version: number): string {
  const segment = kind === 'entry' ? 'entry' : 'project';
  return `polo-file://${segment}/${encodePoloFileId(id)}?v=${version}`;
}

/** Escape `[` / `]` in link TEXT so the markdown link stays parseable (D7). */
function escapeMarkdownLinkText(name: string): string {
  return name.replace(/[\[\]]/g, '\\$&');
}

/** The ready-to-use markdown link for one search hit / read result. */
function projectRefMarkdownLink(item: { kind: 'asset' | 'entry'; id: string; version: number; name: string }): string {
  return `[${escapeMarkdownLinkText(item.name)}](${poloFileLinkAddress(item.kind, item.id, item.version)})`;
}

/** The `链接：…` line inserted after the read output's head line (D7). */
function projectRefLinkLine(item: { kind: 'asset' | 'entry'; id: string; version: number; name: string }): string {
  return `链接：${projectRefMarkdownLink(item)}`;
}

/** One hit per line: ［事实｜条目］[标题](polo-file link) ｜ 正文 / ［事实｜文件 vN］[名称](polo-file link) ｜ 片段. */
function formatSearchLine(hit: ProjectContextSearchHit, text: string): string {
  const link = projectRefMarkdownLink(hit);
  if (hit.kind === 'entry') {
    return `［事实｜条目］${link} ｜ ${text || '-'}`;
  }
  const layerLabel = hit.layer === 'fact' ? '事实' : '资料';
  return `［${layerLabel}｜文件 v${hit.version}］${link} ｜ ${text || '-'}`;
}

/** Title-only line for a hit the budget can no longer carry in full:
 * ［事实｜条目］[标题](link) / ［事实｜文件 vN］[名称](link) — no body, no snippet. */
function formatSearchTitleLine(hit: ProjectContextSearchHit): string {
  const link = projectRefMarkdownLink(hit);
  if (hit.kind === 'entry') {
    return `［事实｜条目］${link}`;
  }
  const layerLabel = hit.layer === 'fact' ? '事实' : '资料';
  return `［${layerLabel}｜文件 v${hit.version}］${link}`;
}

function parseArgs<T>(schema: { safeParse(input: unknown): { success: boolean; data?: T } }, args: unknown): { ok: true; data: T } | { ok: false; error: string } {
  const parsed = schema.safeParse(args ?? {});
  if (!parsed.success || parsed.data === undefined) {
    return { ok: false, error: 'invalid arguments' };
  }
  return { ok: true, data: parsed.data };
}

export async function handleProjectContextSearch(ctx: SessionToolContext, args: unknown): Promise<ToolResult> {
  const facade = ctx.getProjectContext?.();
  if (!facade) {
    return errorResponse(PROJECT_CONTEXT_TOOLS_UNAVAILABLE);
  }

  const parsed = parseArgs(ProjectContextSearchArgsSchema, args);
  if (!parsed.ok) {
    return errorResponse(`Invalid project_context_search arguments: ${parsed.error}`);
  }

  let result: Awaited<ReturnType<typeof facade.search>>;
  try {
    result = await facade.search({
      query: parsed.data.query,
      scope: parsed.data.scope,
      limit: parsed.data.limit,
    });
  } catch (error) {
    // The facade contract is "no throw" — an unexpected rejection is still
    // fail-closed: report it without leaking or inventing project content.
    const message = error instanceof Error ? error.message : String(error);
    return errorResponse(`project_context_search failed: ${message}`);
  }

  const lines: string[] = [];
  if (result.degraded) {
    lines.push('索引暂不可达，以下按名称匹配，结果可能不全');
  }
  const refs: ProjectContextRefItem[] = result.hits.map(hit => ({
    kind: hit.kind,
    id: hit.id,
    version: hit.version,
    name: hit.name,
    layer: hit.layer,
    via: 'search' as const,
  }));
  const refsLine = buildProjectRefsLine(refs);
  if (result.hits.length === 0) {
    lines.push(`没有匹配${parsed.data.scope === 'facts' ? '的事实' : '的项目文件'}（query: ${parsed.data.query}）`);
  } else {
    // The reference line rides INSIDE the budget (F6): reserve its room (plus
    // one separator and the hidden-count notice head-room) up front so the
    // whole output can never cross the hard cap.
    let budget = PC_SEARCH_OUTPUT_MAX_CHARS
      - (refsLine ? refsLine.length + 1 : 0)
      - PC_SEARCH_HIDDEN_NOTICE_RESERVE_CHARS;
    let hiddenCount = 0;
    for (const hit of result.hits) {
      const text = collapseText(hit.text);
      const fullLine = formatSearchLine(hit, text);
      let line: string | null = null;
      if (fullLine.length <= budget) {
        line = fullLine;
      } else if (hit.kind === 'entry') {
        // 正文放不下：只列标题＋前 200 字并提示用 read 读全文 (D8) — while
        // the budget still carries it.
        const truncated = `${text.slice(0, PC_SEARCH_ENTRY_FALLBACK_CHARS)}……`;
        const hint = `（正文过长未列全；用 project_context_read 传 entryId="${hit.id}" 读全文）`;
        const fallbackLine = formatSearchLine(hit, `${truncated}${hint}`);
        if (fallbackLine.length <= budget) {
          line = fallbackLine;
        }
      }
      if (line === null) {
        // Budget exhausted (F6): degrade to a title-only line; when even the
        // title does not fit, drop the hit and count it.
        const titleLine = formatSearchTitleLine(hit);
        if (titleLine.length <= budget) {
          line = titleLine;
        } else {
          hiddenCount += 1;
          continue;
        }
      }
      lines.push(line);
      budget -= line.length + 1;
    }
    if (hiddenCount > 0) {
      lines.push(`（另有 ${hiddenCount} 条结果未展示，可用更具体的查询）`);
    }
  }
  const output = lines.join('\n');
  return successResponse(refsLine ? `${output}\n${refsLine}` : output);
}

export async function handleProjectContextRead(ctx: SessionToolContext, args: unknown): Promise<ToolResult> {
  const facade = ctx.getProjectContext?.();
  if (!facade) {
    return errorResponse(PROJECT_CONTEXT_TOOLS_UNAVAILABLE);
  }

  const parsed = parseArgs(ProjectContextReadArgsRefinedSchema, args);
  if (!parsed.ok) {
    return errorResponse(`Invalid project_context_read arguments: ${parsed.error}`);
  }

  let result: Awaited<ReturnType<typeof facade.read>>;
  try {
    result = await facade.read({
      assetId: parsed.data.assetId,
      entryId: parsed.data.entryId,
      version: parsed.data.version,
      offset: parsed.data.offset,
      original: parsed.data.original,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return errorResponse(`project_context_read failed: ${message}`);
  }

  if (!result.ok) {
    // Relay the stable pc_* code verbatim — the error is the honest outcome,
    // never invent content around it.
    return errorResponse(`project_context_read failed: ${result.error}`);
  }

  let output: string;
  let ref: ProjectContextRefItem;
  if (result.kind === 'entry') {
    // POO-261 review fix (F7): lifecycle state rides with the entry — an
    // archived entry is still readable but clearly marked; a trashed one is
    // refused outright.
    if (result.status === 'trashed') {
      return errorResponse('project_context_read failed: 该条目在回收站中');
    }
    // 标题 / 版本 / 来源 / 正文 (D10).
    const sourceText = result.source === null
      ? '无（手动写入）'
      : result.source.kind === 'session'
        ? (result.source.title ? `来自对话《${result.source.title}》` : '来自对话')
        : `来自文件 ${result.source.assetId}（v${result.source.version}）`;
    const archivedMark = result.status === 'archived' ? '（已归档，仅供查阅）' : '';
    // POO-304 (D7): a ready-to-use link line rides right after the head line.
    const refLink = projectRefLinkLine({ kind: 'entry', id: parsed.data.entryId as string, version: result.version, name: result.title });
    output = `［事实条目］${result.title}（v${result.version}）${archivedMark}\n${refLink}\n来源：${sourceText}\n\n${result.body}`;
    ref = { kind: 'entry', id: parsed.data.entryId as string, version: result.version, name: result.title, layer: 'fact', via: 'read' };
  } else if (result.kind === 'text') {
    const header = `${result.name}（v${result.version}）`;
    const continueHint = result.nextOffset !== null
      ? `\n\n（文字未读完。下次调用时带上 offset=${result.nextOffset} 继续读取）`
      : '';
    // POO-304 (D7): the link line rides right after the head line.
    const refLink = projectRefLinkLine({ kind: 'asset', id: parsed.data.assetId as string, version: result.version, name: result.name });
    output = `${header}\n${refLink}\n${result.content}${continueHint}`;
    ref = { kind: 'asset', id: parsed.data.assetId as string, version: result.version, name: result.name, layer: result.layer, via: 'read' };
  } else {
    const reusedNote = result.reused ? '\n本机副本已是该版本，直接复用。' : '';
    // POO-304 (FP-24): the action is「下载到本机」— the tool output uses the
    // same 下载 wording (was「取到本机」).
    const lead = result.textUnavailable
      ? '该文件的文字内容暂时无法读取，已改为下载原文件到项目文件夹：'
      : '已下载到项目文件夹：';
    // POO-304 (D7): the link line rides right after the head (lead) line.
    const refLink = projectRefLinkLine({ kind: 'asset', id: parsed.data.assetId as string, version: result.version, name: result.name });
    output = `${lead}\n${refLink}\n${result.path}\n文件：${result.name}（v${result.version}）${reusedNote}`;
    ref = { kind: 'asset', id: parsed.data.assetId as string, version: result.version, name: result.name, layer: result.layer, via: 'read' };
  }
  const refsLine = buildProjectRefsLine([ref]);
  return successResponse(refsLine ? `${output}\n${refsLine}` : output);
}

/**
 * POO-215 U1: the distillation-suggestion hand-off. The call NEVER writes to
 * the project library (adjudication Q5: model suggests, user disposes) — it
 * only verifies the session is still inside the authorized project fence and
 * then hands the distilled entries to the renderer through a marker-tagged
 * JSON envelope, which the distillation checklist card parses. The model's
 * readable receipt rides inside that envelope.
 */
export async function handleProjectContextSuggest(ctx: SessionToolContext, args: unknown): Promise<ToolResult> {
  const facade = ctx.getProjectContext?.();
  if (!facade) {
    return errorResponse(PROJECT_CONTEXT_TOOLS_UNAVAILABLE);
  }

  const parsed = parseArgs(ProjectContextSuggestArgsSchema, args);
  if (!parsed.ok) {
    return errorResponse(`Invalid project_context_suggest arguments: ${parsed.error}`);
  }

  try {
    const gate = await facade.suggest();
    if (!gate.ok) {
      return errorResponse('当前会话不在项目文件库范围内，无法发起沉淀建议');
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return errorResponse(`project_context_suggest failed: ${message}`);
  }

  const suggestions: ProjectContextSuggestion[] = parsed.data.entries.map((entry, index) => ({
    id: `s${index + 1}`,
    title: entry.title,
    body: entry.body,
  }));
  const envelope = {
    marker: PC_DISTILL_RESULT_MARKER,
    accepted: suggestions.length,
    message: `已向用户展示 ${suggestions.length} 条沉淀建议，等待用户勾选确认；用户确认后每条会成为一条项目事实，请勿为相同内容重复建议。`,
    suggestions,
  };
  // The envelope is the tool result verbatim: the renderer parses it by
  // marker, and the model reads the same receipt it shows the user.
  return successResponse(JSON.stringify(envelope));
}

const DRAFT_WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const DRAFT_NESTED_ARCHIVE_EXTS = ['.zip', '.tar', '.tgz', '.tar.gz', '.7z', '.rar'];
const DRAFT_EXECUTABLE_MAGICS: readonly Uint8Array[] = [
  new Uint8Array([0x7f, 0x45, 0x4c, 0x46]), // ELF
  new Uint8Array([0x4d, 0x5a]), // PE / DOS
  new Uint8Array([0xfe, 0xed, 0xfa, 0xce]),
  new Uint8Array([0xce, 0xfa, 0xed, 0xfe]),
  new Uint8Array([0xfe, 0xed, 0xfa, 0xcf]),
  new Uint8Array([0xcf, 0xfa, 0xed, 0xfe]),
  new Uint8Array([0xca, 0xfe, 0xba, 0xbe]),
  new Uint8Array([0xbe, 0xba, 0xfe, 0xca]),
];

function validateDraftRelativePath(rawPath: string): { ok: true; path: string } | { ok: false; error: string } {
  if (!rawPath || rawPath.includes('\0') || rawPath.includes('\\')) {
    return { ok: false, error: `Invalid file path: '${rawPath}'` };
  }
  if (rawPath.startsWith('/') || rawPath.endsWith('/') || /^[a-zA-Z]:/.test(rawPath)) {
    return { ok: false, error: `File path must be a relative path inside the skill: '${rawPath}'` };
  }
  const parts = rawPath.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..') {
      return { ok: false, error: `Unsafe path segment in '${rawPath}'` };
    }
    if (part.endsWith(' ') || part.endsWith('.')) {
      return { ok: false, error: `Ambiguous path segment in '${rawPath}'` };
    }
    if (/[<>:"|?*\u0001-\u001F]/u.test(part) || DRAFT_WINDOWS_RESERVED_NAME.test(part)) {
      return { ok: false, error: `Unsupported characters or reserved name in '${rawPath}'` };
    }
  }
  return { ok: true, path: parts.map(part => part.normalize('NFC')).join('/') };
}

function decodeStrictBase64(raw: string): Uint8Array | null {
  const cleaned = raw.replace(/\s+/g, '');
  if (cleaned.length === 0 || cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)) {
    return null;
  }
  return Uint8Array.from(Buffer.from(cleaned, 'base64'));
}

function hasExecutableMagic(bytes: Uint8Array): boolean {
  return DRAFT_EXECUTABLE_MAGICS.some(magic =>
    bytes.length >= magic.length && magic.every((byte, idx) => bytes[idx] === byte),
  );
}

const DISABLED_FRONTMATTER_ENGINE = () => {
  throw new Error('Non-YAML frontmatter engine is disabled');
};

/**
 * Validates optional YAML frontmatter in a draft SKILL.md (POO-268 relaxed).
 * Plain Markdown without frontmatter is allowed; when frontmatter is present,
 * non-YAML engines (`---js`, `---javascript`, `---json`, `---coffee`) and
 * malformed YAML are rejected.
 */
function validateDraftSkillMdFrontmatter(text: string): { ok: true } | { ok: false; error: string } {
  const source = text.replace(/^\uFEFF/, '');
  const opening = /^---[ \t]*(?:#.*)?(?:\r?\n|$)/.exec(source);
  if (!opening) {
    if (/^---[^\r\n]*/.test(source)) {
      return {
        ok: false,
        error: 'SKILL.md must use plain YAML frontmatter delimiter "---"; non-YAML engines (such as ---js) are not allowed. Fix SKILL.md and retry.',
      };
    }
    return { ok: true };
  }
  const closingPattern = /^(?:---|\.\.\.)[ \t]*(?:#.*)?\r?$/gm;
  closingPattern.lastIndex = opening[0].length;
  const closing = closingPattern.exec(source);
  if (!closing) {
    // Treat a standalone `---` horizontal rule without a closing fence as plain Markdown.
    return { ok: true };
  }

  const yamlBlock = source.slice(opening[0].length, closing.index);
  let data: unknown;
  try {
    const parsed = matter(`---\n${yamlBlock}\n---\n`, {
      language: 'yaml',
      engines: {
        js: DISABLED_FRONTMATTER_ENGINE,
        javascript: DISABLED_FRONTMATTER_ENGINE,
        json: DISABLED_FRONTMATTER_ENGINE,
        coffee: DISABLED_FRONTMATTER_ENGINE,
      },
    });
    data = parsed.data;
  } catch {
    return {
      ok: false,
      error: 'SKILL.md frontmatter contains invalid YAML. Fix the YAML syntax between "---" delimiters and retry.',
    };
  }

  if (data !== undefined && (typeof data !== 'object' || data === null || Array.isArray(data))) {
    return {
      ok: false,
      error: 'SKILL.md frontmatter must be a YAML mapping when present. Fix SKILL.md and retry.',
    };
  }

  return { ok: true };
}

/**
 * POO-253: propose a project skill draft to the user.
 * Performs strict structural validation ONLY and emits a structured draft event
 * via the host facade — NEVER writes to disk or DB.
 */
export async function handleProposeProjectSkill(ctx: SessionToolContext, args: unknown): Promise<ToolResult> {
  const facade = ctx.getProjectContext?.();
  if (!facade || typeof facade.proposeSkill !== 'function') {
    return errorResponse('当前会话不在项目技能范围内，无法发起项目技能草稿');
  }

  const parsed = parseArgs(ProposeProjectSkillArgsSchema, args);
  if (!parsed.ok) {
    return errorResponse(`Invalid propose_project_skill arguments: ${parsed.error}`);
  }

  const seenExact = new Set<string>();
  const seenPortable = new Set<string>();
  const filePaths = new Set<string>();
  const validatedFiles: ProposeProjectSkillDraftFile[] = [];
  let totalBytes = 0;
  let skillMdBytes: Uint8Array | null = null;

  for (const file of parsed.data.files) {
    const pathCheck = validateDraftRelativePath(file.path);
    if (!pathCheck.ok) {
      return errorResponse(`Invalid propose_project_skill file: ${pathCheck.error}`);
    }
    const normalizedPath = pathCheck.path;
    const portable = normalizedPath.toLocaleLowerCase('en-US');
    if (seenExact.has(normalizedPath) || seenPortable.has(portable)) {
      return errorResponse(`Invalid propose_project_skill file: duplicate or conflicting path '${normalizedPath}'`);
    }
    const canonicalPath = portable === 'skill.md' ? 'SKILL.md' : normalizedPath;
    seenExact.add(canonicalPath);
    seenPortable.add(portable);
    filePaths.add(canonicalPath);

    const lower = canonicalPath.toLowerCase();
    if (DRAFT_NESTED_ARCHIVE_EXTS.some(ext => lower.endsWith(ext))) {
      return errorResponse(`Invalid propose_project_skill file: nested archive '${canonicalPath}' is not allowed`);
    }

    const decoded = decodeStrictBase64(file.content_base64);
    if (!decoded) {
      return errorResponse(`Invalid propose_project_skill file: '${canonicalPath}' has invalid base64 content`);
    }
    if (decoded.byteLength > PROPOSE_PROJECT_SKILL_MAX_FILE_BYTES) {
      return errorResponse(`Invalid propose_project_skill file: '${canonicalPath}' exceeds ${PROPOSE_PROJECT_SKILL_MAX_FILE_BYTES} bytes`);
    }
    totalBytes += decoded.byteLength;
    if (totalBytes > PROPOSE_PROJECT_SKILL_MAX_TOTAL_BYTES) {
      return errorResponse(`Invalid propose_project_skill package: total size exceeds ${PROPOSE_PROJECT_SKILL_MAX_TOTAL_BYTES} bytes`);
    }
    if (hasExecutableMagic(decoded)) {
      return errorResponse(`Invalid propose_project_skill file: executable binary '${canonicalPath}' is not allowed`);
    }
    if (canonicalPath === 'SKILL.md') {
      skillMdBytes = decoded;
    }

    validatedFiles.push({
      path: canonicalPath,
      content_base64: Buffer.from(decoded).toString('base64'),
      sizeBytes: decoded.byteLength,
    });
  }

  for (const filePath of filePaths) {
    const parts = filePath.split('/');
    for (let i = 1; i < parts.length; i += 1) {
      const parent = parts.slice(0, i).join('/');
      if (filePaths.has(parent)) {
        return errorResponse(`Invalid propose_project_skill file: '${parent}' cannot be both a file and a directory`);
      }
    }
  }

  if (!skillMdBytes || skillMdBytes.byteLength === 0) {
    return errorResponse('Invalid propose_project_skill package: SKILL.md is required at the package root');
  }
  let skillMdText: string;
  try {
    skillMdText = new TextDecoder('utf-8', { fatal: true }).decode(skillMdBytes);
    if (skillMdText.trim().length === 0) {
      return errorResponse('Invalid propose_project_skill package: SKILL.md cannot be blank');
    }
  } catch {
    return errorResponse('Invalid propose_project_skill package: SKILL.md must be valid UTF-8 text');
  }
  const frontmatterCheck = validateDraftSkillMdFrontmatter(skillMdText);
  if (!frontmatterCheck.ok) {
    return errorResponse(`Invalid propose_project_skill package: ${frontmatterCheck.error}`);
  }

  let emitResult: Awaited<ReturnType<NonNullable<typeof facade.proposeSkill>>>;
  try {
    emitResult = await facade.proposeSkill({
      name: parsed.data.name,
      description: parsed.data.description,
      ...(parsed.data.icon ? { icon: parsed.data.icon } : {}),
      files: validatedFiles,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return errorResponse(`propose_project_skill failed: ${message}`);
  }

  if (!emitResult.ok) {
    return errorResponse(`propose_project_skill failed: ${emitResult.error}`);
  }

  return successResponse(JSON.stringify({
    draftId: emitResult.draftId,
    name: parsed.data.name,
    fileCount: validatedFiles.length,
    saved: false,
    message: `已向用户发出项目技能草稿「${parsed.data.name}」（包含 ${validatedFiles.length} 个文件）。草稿尚未保存，等待用户确认后才会写入项目技能库。`,
  }));
}

/**
 * POO-305 (CMD-06): propose a project prompt draft to the user. Performs
 * structural validation ONLY and emits a structured draft event via the host
 * facade — NEVER writes to the database. The full contract rules (name
 * pattern, reserved names, NUL guard, UTF-8 byte ceiling) re-validate in the
 * server-core facade against the generated contract schemas.
 */
export async function handleProposeProjectPrompt(ctx: SessionToolContext, args: unknown): Promise<ToolResult> {
  const facade = ctx.getProjectContext?.();
  if (!facade || typeof facade.proposePrompt !== 'function') {
    return errorResponse('当前会话不在项目常用提示词范围内，无法发起常用提示词草稿');
  }

  const parsed = parseArgs(ProposeProjectPromptArgsSchema, args);
  if (!parsed.ok) {
    return errorResponse(`Invalid propose_project_prompt arguments: ${parsed.error}`);
  }

  let emitResult: Awaited<ReturnType<NonNullable<typeof facade.proposePrompt>>>;
  try {
    emitResult = await facade.proposePrompt({
      name: parsed.data.name,
      // POO-324: optional — absent (undefined) means the server-core facade
      // derives the description from the body's first non-blank line.
      description: parsed.data.description,
      body: parsed.data.body,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return errorResponse(`propose_project_prompt failed: ${message}`);
  }

  if (!emitResult.ok) {
    return errorResponse(`propose_project_prompt failed: ${emitResult.error}`);
  }

  return successResponse(JSON.stringify({
    draftId: emitResult.draftId,
    name: parsed.data.name,
    saved: false,
    message: `已向用户发出常用提示词草稿「${parsed.data.name}」。草稿尚未保存，等待用户确认后才会写入项目的常用提示词库。`,
  }));
}
