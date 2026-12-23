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

import type { SessionToolContext } from '../context.ts';
import type { ToolResult } from '../types.ts';
import { errorResponse, successResponse } from '../response.ts';
// POO-361: tolerant arg parsing shared by every registry tool (see arg-parse.ts).
import { parseSessionToolArgs, sessionToolDeclaredKeys, type SessionToolArgsSchema } from '../arg-parse.ts';
// Import from the leaf protocol module — never from tool-defs.ts — so this
// handler stays outside the tool-defs ↔ handlers module cycle.
import {
  ProjectContextSearchArgsSchema,
  // The refined derived schema carries the exactly-one-of(assetId, entryId)
  // rule — the registry's plain ZodObject must stay refine-free (see
  // project-context-types.ts).
  ProjectContextReadArgsSchema,
  ProjectContextReadArgsRefinedSchema,
  ProjectContextSuggestArgsSchema,
  ProposeProjectSkillArgsSchema,
  ProposeProjectPromptArgsSchema,
  InspectProjectSkillArgsSchema,
  InstallProjectSkillArgsSchema,
  UploadProjectFilesArgsSchema,
  ProjectContextGrepArgsSchema,
  ProjectContextReadLinesArgsSchema,
  PC_DISTILL_RESULT_MARKER,
  buildProjectRefsLine,
  type ProjectContextGrepHit,
  type ProjectContextLineFileRef,
  type ProjectContextRefItem,
  type ProjectContextSearchHit,
  type ProjectContextSuggestion,
} from '../project-context-types.ts';
// POO-331 S3: the awaiting_user marker line builder (chat-transfer-types.ts is
// a leaf — no cycle).
import { buildChatTransferToolResult } from '../chat-transfer-types.ts';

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

/**
 * POO-361: shared parse + failure path for every handler in this file.
 * Strips undeclared UI-metadata keys (both spellings) before the strict
 * schema, reports the rejection to the host's observability callback, and
 * returns the readable [ERROR] the model can correct from — never a bare
 * `invalid arguments` (FB-RQZB-Y2D7: an opaque rejection made the model
 * retry identical arguments in a tight loop).
 */
function parseToolArgs<T>(ctx: SessionToolContext, toolName: string, schema: SessionToolArgsSchema<T>, args: unknown, opts?: { declaredKeys?: readonly string[] }): { ok: true; data: T } | { ok: false; response: ToolResult } {
  const parsed = parseSessionToolArgs<T>(schema, args, opts);
  if (parsed.ok) return parsed;
  try {
    ctx.onArgsRejected?.({
      toolName,
      kind: parsed.kind,
      unknownKeys: parsed.unknownKeys,
      issues: parsed.issues,
      strippedMetadataKeys: parsed.strippedMetadataKeys,
    });
  } catch {
    // Observability must never break the tool result.
  }
  return { ok: false, response: errorResponse(`Invalid ${toolName} arguments: ${parsed.message}`) };
}

/** Compact byte size for the inspect listing (B/KB/MB granularity). */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export async function handleProjectContextSearch(ctx: SessionToolContext, args: unknown): Promise<ToolResult> {
  const facade = ctx.getProjectContext?.();
  if (!facade) {
    return errorResponse(PROJECT_CONTEXT_TOOLS_UNAVAILABLE);
  }

  const parsed = parseToolArgs(ctx, 'project_context_search', ProjectContextSearchArgsSchema, args);
  if (!parsed.ok) {
    return parsed.response;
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
  // POO-384 U6b: the 未纳入内容检索 notice rides right after the degraded
  // line (best-effort — the field is simply absent when the count could not
  // be taken, and 501 is the facade's 「500+」 sentinel).
  if (typeof result.unindexedCount === 'number' && result.unindexedCount > 0) {
    const countLabel = result.unindexedCount > 500 ? '500+' : String(result.unindexedCount);
    lines.push(`有 ${countLabel} 个文件未纳入内容检索（格式暂不支持或仍在处理），只能按文件名匹配`);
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

  const parsed = parseToolArgs(ctx, 'project_context_read', ProjectContextReadArgsRefinedSchema, args,
    { declaredKeys: sessionToolDeclaredKeys(ProjectContextReadArgsSchema) });
  if (!parsed.ok) {
    return parsed.response;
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
        : result.source.kind === 'connector'
          // POO-486: connector placeholder — the note names the bundle.
          ? (result.source.note?.trim() || '来自连接器')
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

  const parsed = parseToolArgs(ctx, 'project_context_suggest', ProjectContextSuggestArgsSchema, args);
  if (!parsed.ok) {
    return parsed.response;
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

/**
 * POO-253 / POO-331 S6: propose a project skill draft from a LOCAL package.
 * The tool takes ONLY the display fields plus the package's location — the
 * structural validation moved to the service side (the exact page-import
 * gates, run by the facade's stageSkillDraft). The handler performs no
 * content handling at all: no bytes are decoded, read, or echoed; the result
 * never names paths beyond confirming the draft was staged.
 */
export async function handleProposeProjectSkill(ctx: SessionToolContext, args: unknown): Promise<ToolResult> {
  const facade = ctx.getProjectContext?.();
  if (!facade || typeof facade.stageSkillDraft !== 'function') {
    return errorResponse('当前会话不在项目技能范围内，无法发起项目技能草稿');
  }

  const parsed = parseToolArgs(ctx, 'propose_project_skill', ProposeProjectSkillArgsSchema, args);
  if (!parsed.ok) {
    return parsed.response;
  }

  let emitResult: Awaited<ReturnType<NonNullable<typeof facade.stageSkillDraft>>>;
  try {
    emitResult = await facade.stageSkillDraft({
      name: parsed.data.name,
      description: parsed.data.description,
      ...(parsed.data.icon ? { icon: parsed.data.icon } : {}),
      sourcePath: parsed.data.sourcePath,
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
    saved: false,
    message: `已把技能包的位置交给应用完成校验，并向用户发出了技能草稿「${parsed.data.name}」。草稿尚未保存，等待用户确认后才会写入项目技能库。`,
  }));
}

/**
 * POO-331 S2 — inspect_project_skill: READ-ONLY look at a local skill package
 * (.zip or folder). The facade (server-core) loads and validates the package
 * with the exact page-import gates; the handler never sees file CONTENTS —
 * only name/description/file paths/sizes. Safe-mode allowed.
 */
export async function handleInspectProjectSkill(ctx: SessionToolContext, args: unknown): Promise<ToolResult> {
  const facade = ctx.getProjectContext?.();
  if (!facade || typeof facade.inspectProjectSkillPackage !== 'function') {
    return errorResponse('当前会话不在项目技能范围内，无法检查本地技能包');
  }

  const parsed = parseToolArgs(ctx, 'inspect_project_skill', InspectProjectSkillArgsSchema, args);
  if (!parsed.ok) {
    return parsed.response;
  }

  let result: Awaited<ReturnType<NonNullable<typeof facade.inspectProjectSkillPackage>>>;
  try {
    result = await facade.inspectProjectSkillPackage({ sourcePath: parsed.data.sourcePath });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return errorResponse(`inspect_project_skill failed: ${message}`);
  }

  if (!result.ok) {
    // Business failure (validation/limits/missing): carried as a NORMAL
    // result with an honest first line — never "Error:"-led (D8), never a
    // retry suggestion.
    const payload = JSON.stringify({ status: 'failed', error: result.error });
    return successResponse(`这个技能包没有通过检查：${result.message ?? result.error}。未安装、未修改任何内容；请如实告诉用户原因，不要自动重试。\n${payload}`);
  }

  const totalKiB = Math.max(1, Math.round(result.totalBytes / 1024));
  const lines = [
    `已检查本地技能包「${result.name}」：共 ${result.files.length} 个文件，约 ${totalKiB} KB。这是只读检查，没有安装任何内容。`,
  ];
  const previewLimit = 50;
  for (const file of result.files.slice(0, previewLimit)) {
    lines.push(`- ${file.path}（${formatBytes(file.sizeBytes)}）`);
  }
  if (result.files.length > previewLimit) {
    lines.push(`（另有 ${result.files.length - previewLimit} 个文件未列出）`);
  }
  const payload = JSON.stringify({
    status: 'inspected',
    name: result.name,
    fileCount: result.files.length,
    totalBytes: result.totalBytes,
    files: result.files,
  });
  lines.push(payload);
  return successResponse(lines.join('\n'));
}

/**
 * POO-331 S2/S3 — install_project_skill: install a local skill package into
 * the session's project. A direct install returns ONE sentence the model
 * relays (no marker line — the model saw the result in-turn). A same-slug
 * conflict hands the DATA-ONLY AppDecisionRequest to the host callback
 * (`onAppDecisionRequested`): the SessionManager registers around the opaque
 * transferId, lands the durable handoff in a single commit, and this tool
 * returns an `awaiting_user` CHAT_TRANSFER_RESULT_V1 snapshot — the turn is
 * interrupted and the app asks the user in the input box. Safe-mode blocked.
 */
export async function handleInstallProjectSkill(ctx: SessionToolContext, args: unknown): Promise<ToolResult> {
  const facade = ctx.getProjectContext?.();
  if (!facade || typeof facade.installProjectSkill !== 'function') {
    return errorResponse('当前会话不在项目技能范围内，无法安装技能');
  }

  const parsed = parseToolArgs(ctx, 'install_project_skill', InstallProjectSkillArgsSchema, args);
  if (!parsed.ok) {
    return parsed.response;
  }

  let result: Awaited<ReturnType<NonNullable<typeof facade.installProjectSkill>>>;
  try {
    result = await facade.installProjectSkill({ sourcePath: parsed.data.sourcePath });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return errorResponse(`install_project_skill failed: ${message}`);
  }

  if (!result.ok) {
    // Business failure (validation/limits/missing/read-only session/popover):
    // honest first line, normal result — never "Error:"-led, never auto-retried.
    const payload = JSON.stringify({ status: 'failed', error: result.error });
    return successResponse(`技能没有装上：${result.message ?? result.error}。请把原因如实告诉用户；不要自动重试。\n${payload}`);
  }

  if (result.status === 'conflict') {
    const decision = result.decision;
    const generationAtRequest = ctx.getTurnGeneration ? ctx.getTurnGeneration() : 0;
    if (!decision || typeof ctx.callbacks.onAppDecisionRequested !== 'function') {
      // No asking channel in this host: degrade to an honest stop — nothing
      // was installed, nothing will be, and the model must not retry.
      return successResponse(
        `项目里已有同名技能「${result.existingSkillName}」（当前版本 ${result.existingSkillVersion}）。无法在本会话中发起选择，未安装、未修改任何内容；请把情况如实告诉用户，不要重复调用本工具。`
        + `\n${JSON.stringify({ status: 'failed', error: 'decision_channel_unavailable' })}`,
      );
    }
    try {
      // The durable handoff (token + pending question + single commit) must
      // complete before this tool reports the awaiting snapshot — a rejection
      // (mutex held, persist failure) surfaces as a tool error with NO
      // question shown and NO awaiting marker left behind.
      await ctx.callbacks.onAppDecisionRequested(decision, generationAtRequest);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return errorResponse(
        `install_project_skill failed: ${message}. Nothing was installed and the user was NOT asked. `
        + 'Do not retry the tool now; wait for the user.',
      );
    }
    // Awaiting snapshot: head line for the model + CHAT_TRANSFER_RESULT_V1
    // marker line for the app (the user's choice lands here later via the
    // same tool message being rewritten).
    const payload = {
      v: 1 as const,
      transferId: decision.transferId,
      kind: 'install' as const,
      status: 'awaiting_user' as const,
      conflict: {
        existingName: result.existingSkillName,
        existingVersion: result.existingSkillVersion,
        canDirectEdit: result.canDirectEdit,
        suggestedSlug: result.suggestedSlug,
      },
    };
    const firstLine = `项目里已有同名技能「${result.existingSkillName}」（当前版本 ${result.existingSkillVersion}）。应用已在输入区向用户发起选择——本轮到此结束，不要重复调用本工具，也不要替用户决定或向用户复述这个确认。`;
    return successResponse(buildChatTransferToolResult(firstLine, payload));
  }

  // Success: ONE sentence the model can relay — skill name + file count, no
  // internal words (no paths, no channels). No marker line: the model saw the
  // result in-turn.
  const payload = JSON.stringify({ status: 'installed', skillName: result.skillName, fileCount: result.fileCount });
  return successResponse(`已安装技能「${result.skillName}」（共 ${result.fileCount} 个文件），项目成员现在可以直接使用。\n${payload}`);
}

/**
 * POO-332 T3/T4 — upload_project_files: upload local files/folders into the
 * session's project file library. The facade (server-core) resolves every
 * path, judges user attachments, checks same names and — for the direct
 * case — runs the whole serial upload in-turn. Three honest outcomes:
 *
 * - terminal snapshot (`uploaded`): first line + CHAT_TRANSFER_RESULT_V1
 *   marker line (done/partial/failed/cancelled) — the model saw the result
 *   in-turn;
 * - structured pending decision (`awaiting_user`, POO-332 T4): the DATA-ONLY
 *   AppDecisionRequest (upload_confirm / file_conflict) hands to the host
 *   callback `onAppDecisionRequested` exactly like install_project_skill —
 *   the SessionManager lands the durable question and interrupts the turn;
 *   this handler then returns the awaiting marker snapshot. A rejection
 *   (mutex held, persist failure) surfaces as a tool error with NO question
 *   shown and NO awaiting marker left behind. P5 mixed batches: the 免确认
 *   items already uploaded in-turn before the handoff (the awaiting marker
 *   keeps their done rows);
 * - business failure: honest first line, normal result — never "Error:"-led,
 *   never a retry suggestion (D8).
 */
export async function handleUploadProjectFiles(ctx: SessionToolContext, args: unknown): Promise<ToolResult> {
  const facade = ctx.getProjectContext?.();
  if (!facade || typeof facade.uploadProjectFiles !== 'function') {
    return errorResponse('当前会话不在项目文件库范围内，无法上传文件');
  }

  const parsed = parseToolArgs(ctx, 'upload_project_files', UploadProjectFilesArgsSchema, args);
  if (!parsed.ok) {
    return parsed.response;
  }

  let result: Awaited<ReturnType<NonNullable<typeof facade.uploadProjectFiles>>>;
  try {
    result = await facade.uploadProjectFiles({ paths: parsed.data.paths });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return errorResponse(`upload_project_files failed: ${message}`);
  }

  if (!result.ok) {
    // Business failure (scope/popover/session mutex/limits): honest first
    // line, normal result — never "Error:"-led (D8), never auto-retried.
    const payload = JSON.stringify({ status: 'failed', error: result.error });
    return successResponse(`这次没有上传任何文件：${result.message ?? result.error}。请把原因如实告诉用户；不要自动重试。\n${payload}`);
  }

  if (result.status === 'awaiting_user') {
    const decision = result.decision;
    const generationAtRequest = ctx.getTurnGeneration ? ctx.getTurnGeneration() : 0;
    if (!decision || typeof ctx.callbacks.onAppDecisionRequested !== 'function') {
      // No asking channel in this host: degrade to an honest stop — nothing
      // of the decided items uploaded, and the model must not retry.
      return successResponse(
        '无法在本会话中发起上传确认，这次需要确认的文件没有上传；请把情况如实告诉用户，不要重复调用本工具。'
        + `\n${JSON.stringify({ status: 'failed', error: 'decision_channel_unavailable' })}`,
      );
    }
    try {
      // The durable handoff (token + pending question + single commit) must
      // complete before this tool reports the awaiting snapshot — a rejection
      // (mutex held, persist failure) surfaces as a tool error with NO
      // question shown and NO awaiting marker left behind.
      await ctx.callbacks.onAppDecisionRequested(decision, generationAtRequest);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return errorResponse(
        `upload_project_files failed: ${message}. The files needing confirmation were NOT uploaded. `
        + 'Do not retry the tool now; wait for the user.',
      );
    }
    return successResponse(buildChatTransferToolResult(result.firstLine, result.payload));
  }

  // Both state-snapshot outcomes carry the marker line (the app owns the
  // state; direct terminal uploads re-render the row from it).
  return successResponse(buildChatTransferToolResult(result.firstLine, result.payload));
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

  const parsed = parseToolArgs(ctx, 'propose_project_prompt', ProposeProjectPromptArgsSchema, args);
  if (!parsed.ok) {
    return parsed.response;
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

// ---------------------------------------------------------------------------
// POO-376 — project_context_grep / project_context_read_lines
//
// Line-level lookups into the plain-text view the facade prepares behind the
// tools (binary files converted first; conversion and its cache are NEVER
// visible here). Both are read-only search/read tools: they ride the same
// allowProjectContext visibility gate as the other lookups and are untouched
// by the POO-358 write-tool flag.
// ---------------------------------------------------------------------------

/** Hard output cap for one grep call, refs line included (F6, same as search). */
const PC_GREP_OUTPUT_MAX_CHARS = 40_000;
/**
 * Review P1-4: the grep hit window — total width ~320 characters CENTERED on
 * the match (a short line renders whole; the window slides to the file edge
 * when the match sits near one). Context (non-matched) lines clamp from the
 * head at the same width.
 */
const PC_GREP_MATCH_WINDOW_CHARS = 320;
/** The degraded one-line fallback shows the matched line's first N chars. */
const PC_GREP_FALLBACK_CHARS = 200;
/**
 * Reserved head-room for the trailing notice lines (未展示 / 共-N-命中 /
 * 覆盖 / 跳过 / 过大). Recalculated for the 320 window (review P1-4/P1-1).
 */
const PC_GREP_NOTICE_RESERVE_CHARS = 260;
/** Reserved head-room for the read_lines continuation hint and the
 * body-truncation notice (review P2-2). */
const PC_READ_LINES_HINT_RESERVE_CHARS = 200;
/** Review P1-4: one read_lines raw line renders up to 2000 characters; a
 * longer line is cut and marked AT ITS END with its true length. */
const PC_READ_LINES_RENDERED_LINE_MAX_CHARS = 2_000;

/** The MATCHED grep line: window centered on the match (review P1-4). */
function renderMatchedLine(line: number, text: string, matchIndex: number): string {
  if (text.length <= PC_GREP_MATCH_WINDOW_CHARS) {
    return `行${line}｜${text}`;
  }
  const half = PC_GREP_MATCH_WINDOW_CHARS / 2;
  let start = Math.max(0, matchIndex - half);
  let end = start + PC_GREP_MATCH_WINDOW_CHARS;
  if (end > text.length) {
    end = text.length;
    start = Math.max(0, end - PC_GREP_MATCH_WINDOW_CHARS);
  }
  const body = `${start > 0 ? '……' : ''}${text.slice(start, end)}${end < text.length ? '……' : ''}`;
  return `行${line}｜${body}`;
}

/** A context (non-matched) grep line: head-clamped at the window width. */
function renderContextLine(line: number, text: string): string {
  const clamped = text.length > PC_GREP_MATCH_WINDOW_CHARS
    ? `${text.slice(0, PC_GREP_MATCH_WINDOW_CHARS)}……`
    : text;
  return `行${line}｜${clamped}`;
}

/** One read_lines raw line: up to 2000 chars, longer lines cut with an
 * end-of-line mark carrying the true length (review P1-4). */
function renderReadLine(line: number, text: string): string {
  if (text.length <= PC_READ_LINES_RENDERED_LINE_MAX_CHARS) {
    return `行${line}｜${text}`;
  }
  return `行${line}｜${text.slice(0, PC_READ_LINES_RENDERED_LINE_MAX_CHARS)}……（本行共 ${text.length} 字符，已截断）`;
}

/** ［layer｜文件 vN］[name](polo-file link) — the same head shape as search. */
function lineFileHead(ref: ProjectContextLineFileRef): string {
  const layerLabel = ref.layer === 'fact' ? '事实' : '资料';
  const link = projectRefMarkdownLink({ kind: 'asset', id: ref.assetId, version: ref.version, name: ref.name });
  return `［${layerLabel}｜文件 v${ref.version}］${link}`;
}

/**
 * The refs item for a line-tool hit — the renderer's PC_REFS_V1 parser now
 * admits BOTH line tools (review P1-2), so the provenance is TRUTHFUL: a
 * grep surfaced the file by searching, read_lines by reading.
 */
function lineFileRefItem(ref: ProjectContextLineFileRef, via: 'search' | 'read'): ProjectContextRefItem {
  return { kind: 'asset', id: ref.assetId, version: ref.version, name: ref.name, layer: ref.layer, via };
}

/**
 * POO-376: grep the project's file texts for a literal substring and answer
 * 1-based line numbers the model can re-read with project_context_read_lines.
 * PFL-01: every hit carries 行号 + 片段 + 来源文件 + 文件版本; PFL-03: nothing
 * about the conversion or its cache ever appears in the output.
 */
export async function handleProjectContextGrep(ctx: SessionToolContext, args: unknown): Promise<ToolResult> {
  const facade = ctx.getProjectContext?.();
  if (!facade || typeof facade.grepLines !== 'function') {
    return errorResponse('当前会话不支持项目文件行级检索');
  }

  const parsed = parseToolArgs(ctx, 'project_context_grep', ProjectContextGrepArgsSchema, args);
  if (!parsed.ok) {
    return parsed.response;
  }

  let result: Awaited<ReturnType<NonNullable<typeof facade.grepLines>>>;
  try {
    result = await facade.grepLines({
      query: parsed.data.query,
      assetId: parsed.data.assetId,
      contextLines: parsed.data.contextLines,
      limit: parsed.data.limit,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return errorResponse(`project_context_grep failed: ${message}`);
  }

  if (!result.ok) {
    // Stable pc_* code relayed verbatim — the honest outcome, never invented
    // content around it.
    return errorResponse(`project_context_grep failed: ${result.error}`);
  }

  const lines: string[] = [];
  // Review 附加: oversized files are their OWN honest skip class (pending the
  // user's download confirmation); the rest of filesSkipped is unreadable text.
  const unreadableCount = result.filesSkipped - result.filesTooLarge;
  const tooLargeNotice = result.filesTooLarge > 0
    ? `（${result.filesTooLarge} 个文件过大，待用户在文件页确认下载后才能检索）`
    : null;
  const unreadableNotice = unreadableCount > 0
    ? `（${unreadableCount} 个文件的文字内容暂时无法读取，已跳过）`
    : null;
  // Review P1-1: the coverage line — how many of the project's files this
  // call actually examined, and whether any went unexamined. A floored count
  // (review P2 r2) renders「N+」and says the inventory is incomplete.
  const examined = result.filesSearched + result.filesSkipped;
  const locateAdvice = '可先用 project_context_search 定位，再传 assetId 精确检索';
  const coverageNotice = result.filesTotalCapped
    ? `（已检索 ${result.filesSearched} / 共 ${result.filesTotal}+ 个文件；文件清点未完成，${locateAdvice}）`
    : result.hasMore
      ? `（已检索 ${result.filesSearched} / 共 ${result.filesTotal} 个文件，另有 ${result.filesTotal - examined} 个文件本次未检索；${locateAdvice}）`
      : `（已检索 ${result.filesSearched} / 共 ${result.filesTotal} 个文件）`;
  if (result.hits.length === 0) {
    lines.push(`没有找到「${parsed.data.query}」（已检索 ${result.filesSearched} / 共 ${result.filesTotal}${result.filesTotalCapped ? '+' : ''} 个文件）`);
    if (tooLargeNotice) lines.push(tooLargeNotice);
    if (unreadableNotice) lines.push(unreadableNotice);
    if (result.filesTotalCapped) {
      lines.push(`（文件清点未完成，结果可能不全；${locateAdvice}）`);
    } else if (result.hasMore) {
      lines.push(`（另有 ${result.filesTotal - examined} 个文件本次未检索；${locateAdvice}）`);
    }
    return successResponse(lines.join('\n'));
  }

  const refs = result.hits.map(hit => lineFileRefItem(hit.file, 'search'));
  const refsLine = buildProjectRefsLine(refs);
  // The refs line and the notice head-room ride INSIDE the budget (F6).
  let budget = PC_GREP_OUTPUT_MAX_CHARS
    - (refsLine ? refsLine.length + 1 : 0)
    - PC_GREP_NOTICE_RESERVE_CHARS;
  let hiddenCount = 0;
  let shownCount = 0;
  const needle = parsed.data.query.toLowerCase();
  for (const hit of result.hits) {
    const head = lineFileHead(hit.file);
    const rawLines = hit.snippet.split('\n');
    // Facade contract: the block spans max(1, line-contextLines)..(line+contextLines)
    // clamped only at the file's edges — the handler re-derives the numbering.
    const firstLine = Math.max(1, hit.line - (parsed.data.contextLines ?? 1));
    const matchedIndex = Math.min(rawLines.length - 1, Math.max(0, hit.line - firstLine));
    // Review P1-4: the matched line renders as a window CENTERED on the
    // match; context lines clamp from the head at the same width.
    const block = rawLines.map((text, index) => index === matchedIndex
      ? renderMatchedLine(
        firstLine + index,
        text,
        Math.max(0, text.toLowerCase().indexOf(needle)),
      )
      : renderContextLine(firstLine + index, text));
    const fullBlock = `${head} 行 ${firstLine}-${firstLine + rawLines.length - 1}：\n${block.join('\n')}`;
    const matchedText = rawLines[matchedIndex] ?? '';
    const oneLinerText = matchedText.length > PC_GREP_FALLBACK_CHARS
      ? `${matchedText.slice(0, PC_GREP_FALLBACK_CHARS)}……`
      : matchedText;
    const oneLiner = `${head} 行 ${hit.line}：${oneLinerText}`;
    if (fullBlock.length <= budget) {
      lines.push(fullBlock);
      budget -= fullBlock.length + 1;
      shownCount += 1;
    } else if (oneLiner.length <= budget) {
      // Budget exhausted: degrade to a one-line hit, keep the 行号 usable.
      lines.push(oneLiner);
      budget -= oneLiner.length + 1;
      shownCount += 1;
    } else {
      hiddenCount += 1;
    }
  }
  if (hiddenCount > 0) {
    lines.push(`（另有 ${hiddenCount} 处命中未展示，可用更具体的 query）`);
  }
  // Review P3-1 (顺手修准): the count is what ACTUALLY rendered, not the
  // facade's returned number (which includes budget-hidden hits).
  if (result.totalMatches > shownCount) {
    lines.push(`（共 ${result.totalMatches} 处命中，已展示前 ${shownCount} 处）`);
  }
  if (tooLargeNotice) lines.push(tooLargeNotice);
  if (unreadableNotice) lines.push(unreadableNotice);
  // Review P1-1: non-zero hits carry the coverage line too.
  lines.push(coverageNotice);
  const output = lines.join('\n');
  return successResponse(refsLine ? `${output}\n${refsLine}` : output);
}

/**
 * POO-376: read ONE project file's exact 1-based line range. PFL-02: the
 * answered range is exact (clamped into the file) and the continuation hint
 * names the next start line; PFL-06: the line cap AND a hard character budget
 * clip long reads with an explicit marker.
 */
export async function handleProjectContextReadLines(ctx: SessionToolContext, args: unknown): Promise<ToolResult> {
  const facade = ctx.getProjectContext?.();
  if (!facade || typeof facade.readLines !== 'function') {
    return errorResponse('当前会话不支持项目文件行级读取');
  }

  const parsed = parseToolArgs(ctx, 'project_context_read_lines', ProjectContextReadLinesArgsSchema, args);
  if (!parsed.ok) {
    return parsed.response;
  }

  let result: Awaited<ReturnType<NonNullable<typeof facade.readLines>>>;
  try {
    result = await facade.readLines({
      assetId: parsed.data.assetId,
      start: parsed.data.start,
      limit: parsed.data.limit,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return errorResponse(`project_context_read_lines failed: ${message}`);
  }

  if (!result.ok) {
    // Review 附加: an oversized file is NOT auto-downloaded for a line read —
    // the explicit guidance tells the model what to do instead of a bare code.
    if (result.error === 'pc_file_too_large') {
      return errorResponse('project_context_read_lines failed: 文件过大（超过 50 MB），行级读取不会自动下载；请先让用户在文件页下载该文件，或先用 project_context_search 定位内容');
    }
    return errorResponse(`project_context_read_lines failed: ${result.error}`);
  }

  const head = lineFileHead(result.file);
  // Review P2-2: a body-level truncation floats up — the view covers only the
  // first N lines of an over-long file, and the answer says so.
  const bodyTruncatedNotice = result.bodyTruncated
    ? `（文件过长，行视图只覆盖前 ${result.totalLines} 行）`
    : null;
  let output: string;
  if (result.lines.length === 0) {
    // start beyond EOF — a normal, honest answer (not an error): the model
    // learns the file's true length and can re-anchor.
    output = `${head} 行 ${parsed.data.start} 超出范围（共 ${result.totalLines} 行）${bodyTruncatedNotice ? `\n${bodyTruncatedNotice}` : ''}`;
  } else {
    // PFL-06: hard character budget on top of the line cap — 2000 long lines
    // would otherwise flood the context. The head line, the continuation hint,
    // the body-truncation notice and the refs line are reserved UP FRONT so
    // the whole output (F6 style) can never cross the cap. Clipped lines keep
    // their numbers so the continuation hint stays exact.
    const refsLine = buildProjectRefsLine([lineFileRefItem(result.file, 'read')]);
    // Upper bound of the head line: the UNCLIPPED end line has the most digits.
    const headUpperBound = `${head} 行 ${result.startLine}-${result.startLine + result.lines.length - 1}（共 ${result.totalLines} 行，已按输出上限截断）`.length;
    const budget = PC_GREP_OUTPUT_MAX_CHARS
      - headUpperBound - 1
      - PC_READ_LINES_HINT_RESERVE_CHARS
      - (bodyTruncatedNotice ? bodyTruncatedNotice.length + 1 : 0)
      - (refsLine ? refsLine.length + 1 : 0);
    const rendered: string[] = [];
    let used = budget;
    let clipped = false;
    for (let index = 0; index < result.lines.length; index += 1) {
      const line = renderReadLine(result.startLine + index, result.lines[index] as string);
      if (line.length + 1 > used) {
        clipped = true;
        break;
      }
      rendered.push(line);
      used -= line.length + 1;
    }
    const endLine = result.startLine + rendered.length - 1;
    const rangeClipped = result.truncated || clipped;
    const headLine = clipped
      ? `${head} 行 ${result.startLine}-${endLine}（共 ${result.totalLines} 行，已按输出上限截断）`
      : `${head} 行 ${result.startLine}-${endLine}（共 ${result.totalLines} 行）`;
    const continueHint = rangeClipped ? `\n（行未读完：传 start=${endLine + 1} 继续读取）` : '';
    output = `${headLine}\n${rendered.join('\n')}${continueHint}${bodyTruncatedNotice ? `\n${bodyTruncatedNotice}` : ''}`;
    return successResponse(refsLine ? `${output}\n${refsLine}` : output);
  }
  const refsLine = buildProjectRefsLine([lineFileRefItem(result.file, 'read')]);
  return successResponse(refsLine ? `${output}\n${refsLine}` : output);
}
