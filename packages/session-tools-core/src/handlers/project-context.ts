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
  ProjectContextReadArgsSchema,
  ProjectContextSuggestArgsSchema,
  ProposeProjectSkillArgsSchema,
  PROPOSE_PROJECT_SKILL_MAX_FILE_BYTES,
  PROPOSE_PROJECT_SKILL_MAX_TOTAL_BYTES,
  PC_DISTILL_RESULT_MARKER,
  type ProjectContextSearchHit,
  type ProjectContextSuggestion,
  type ProposeProjectSkillDraftFile,
} from '../project-context-types.ts';

const PROJECT_CONTEXT_TOOLS_UNAVAILABLE = '当前会话不在项目文件库范围内';

/** One hit per line: 名称 (v版本) 标签 ｜ snippet ｜ assetId=… version=… */
function formatHit(hit: ProjectContextSearchHit): string {
  const tags = hit.tags.length > 0 ? hit.tags.map(tag => tag.label).join('/') : '-';
  const snippet = hit.snippet ? hit.snippet.replace(/\s+/g, ' ').trim() : '-';
  const score = hit.score !== null ? ` score=${hit.score.toFixed(3)}` : '';
  return `${hit.name} (v${hit.version}) [${tags}]${score} ｜ ${snippet} ｜ assetId=${hit.assetId} version=${hit.version}`;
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
      tag: parsed.data.tag,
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
    lines.push('索引暂不可达，以下按名称与标签匹配');
  }
  if (result.hits.length === 0) {
    lines.push(result.degraded
      ? '没有匹配的项目文件'
      : `没有匹配的项目文件（query: ${parsed.data.query}）`);
  } else {
    for (const hit of result.hits) {
      lines.push(formatHit(hit));
    }
  }
  return successResponse(lines.join('\n'));
}

export async function handleProjectContextRead(ctx: SessionToolContext, args: unknown): Promise<ToolResult> {
  const facade = ctx.getProjectContext?.();
  if (!facade) {
    return errorResponse(PROJECT_CONTEXT_TOOLS_UNAVAILABLE);
  }

  const parsed = parseArgs(ProjectContextReadArgsSchema, args);
  if (!parsed.ok) {
    return errorResponse(`Invalid project_context_read arguments: ${parsed.error}`);
  }

  let result: Awaited<ReturnType<typeof facade.read>>;
  try {
    result = await facade.read({
      assetId: parsed.data.assetId,
      version: parsed.data.version,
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

  const header = `${parsed.data.assetId} v${result.version}${result.truncated ? ' (内容已截断)' : ''}`;
  return successResponse(`${header}\n${result.content}`);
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
    suggestedTags: entry.suggestedTags,
  }));
  const envelope = {
    marker: PC_DISTILL_RESULT_MARKER,
    accepted: suggestions.length,
    message: `已向用户展示 ${suggestions.length} 条沉淀建议，等待用户勾选确认；用户确认后才会写入项目文件库，请勿为相同内容重复建议。`,
    suggestions,
  };
  // The envelope is the tool result verbatim: the renderer parses it by
  // marker, and the model reads the same receipt it shows the user.
  return successResponse(JSON.stringify(envelope));
}

const DRAFT_WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const DRAFT_NESTED_ARCHIVE_EXTS = ['.zip', '.tar', '.tgz', '.tar.gz', '.gz'];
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
 * Validates that a draft SKILL.md contains safe YAML-only frontmatter (`---`),
 * non-empty `name` and `description` strings, and a non-empty markdown body.
 * Rejects non-YAML frontmatter engines (`---js`, `---javascript`, `---json`, `---coffee`).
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
    return {
      ok: false,
      error: 'SKILL.md must start with YAML frontmatter delimited by "---" containing "name" and "description", followed by non-empty markdown instructions. Fix SKILL.md and retry.',
    };
  }
  const closingPattern = /^(?:---|\.\.\.)[ \t]*(?:#.*)?\r?$/gm;
  closingPattern.lastIndex = opening[0].length;
  const closing = closingPattern.exec(source);
  if (!closing) {
    return {
      ok: false,
      error: 'SKILL.md frontmatter must end with a closing "---" delimiter. Fix SKILL.md and retry.',
    };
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

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return {
      ok: false,
      error: 'SKILL.md frontmatter must be a YAML mapping with "name" and "description" fields. Fix SKILL.md and retry.',
    };
  }

  const record = data as Record<string, unknown>;
  if (typeof record.name !== 'string' || record.name.trim().length === 0) {
    return {
      ok: false,
      error: 'SKILL.md frontmatter is missing a non-empty string "name" field. Add "name" to frontmatter and retry.',
    };
  }
  if (typeof record.description !== 'string' || record.description.trim().length === 0) {
    return {
      ok: false,
      error: 'SKILL.md frontmatter is missing a non-empty string "description" field. Add "description" to frontmatter and retry.',
    };
  }

  const body = source.slice(closing.index + closing[0].length).replace(/^\r?\n/, '');
  if (body.trim().length === 0) {
    return {
      ok: false,
      error: 'SKILL.md must include non-empty markdown instructions after the closing "---" frontmatter delimiter. Add instructions and retry.',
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
    seenExact.add(normalizedPath);
    seenPortable.add(portable);
    filePaths.add(normalizedPath);

    const lower = normalizedPath.toLowerCase();
    if (DRAFT_NESTED_ARCHIVE_EXTS.some(ext => lower.endsWith(ext))) {
      return errorResponse(`Invalid propose_project_skill file: nested archive '${normalizedPath}' is not allowed`);
    }

    const decoded = decodeStrictBase64(file.content_base64);
    if (!decoded) {
      return errorResponse(`Invalid propose_project_skill file: '${normalizedPath}' has invalid base64 content`);
    }
    if (decoded.byteLength > PROPOSE_PROJECT_SKILL_MAX_FILE_BYTES) {
      return errorResponse(`Invalid propose_project_skill file: '${normalizedPath}' exceeds ${PROPOSE_PROJECT_SKILL_MAX_FILE_BYTES} bytes`);
    }
    totalBytes += decoded.byteLength;
    if (totalBytes > PROPOSE_PROJECT_SKILL_MAX_TOTAL_BYTES) {
      return errorResponse(`Invalid propose_project_skill package: total size exceeds ${PROPOSE_PROJECT_SKILL_MAX_TOTAL_BYTES} bytes`);
    }
    if (hasExecutableMagic(decoded)) {
      return errorResponse(`Invalid propose_project_skill file: executable binary '${normalizedPath}' is not allowed`);
    }
    if (normalizedPath === 'SKILL.md') {
      skillMdBytes = decoded;
    }

    validatedFiles.push({
      path: normalizedPath,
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
