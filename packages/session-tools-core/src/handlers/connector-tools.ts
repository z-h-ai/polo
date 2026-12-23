/**
 * connector_feishu_search / connector_feishu_fetch / connector_put_to_library
 * Handlers (POO-486 U2) + the U1 folder trio
 * (connector_folder_read / connector_folder_search /
 * connector_folder_put_to_library) + the U3 DingTalk/WeCom read pairs
 * (connector_dingtalk_search / connector_dingtalk_fetch /
 * connector_wecom_search / connector_wecom_fetch).
 *
 * The handlers NEVER authorize anything themselves: they resolve the facade
 * once per call via ctx.getConnectorTools() and forward to it. Null/absent
 * facade = the current session's space has no connected Feishu instance (or
 * folder / DingTalk / WeCom, for the other pairs) — fail closed with a human
 * message that points at the connection page (never fabricated content).
 *
 * All authorization (per-space instance state, driver access, the folder
 * containment boundary, the project library write pipeline) lives behind the
 * facade, server-side.
 */

import type { SessionToolContext } from '../context.ts';
import type { ToolResult } from '../types.ts';
import { errorResponse, successResponse } from '../response.ts';
import { parseSessionToolArgs, type SessionToolArgsSchema } from '../arg-parse.ts';
// Import from the leaf module — never from tool-defs.ts — so this handler
// stays outside the tool-defs ↔ handlers module cycle.
import {
  ConnectorDingtalkFetchArgsSchema,
  ConnectorDingtalkSearchArgsSchema,
  ConnectorFeishuFetchArgsSchema,
  ConnectorFeishuSearchArgsSchema,
  ConnectorFolderPutToLibraryArgsSchema,
  ConnectorFolderReadArgsSchema,
  ConnectorFolderSearchArgsSchema,
  ConnectorPutToLibraryArgsSchema,
  ConnectorWecomFetchArgsSchema,
  ConnectorWecomSearchArgsSchema,
  type ConnectorFeishuSearchHit,
} from '../connector-tools-types.ts';

/** The fail-closed message when the facade never resolves (not connected). */
const CONNECTOR_TOOLS_UNAVAILABLE = '当前会话的空间还没有连接飞书。你可以在连接器页面点击飞书卡片完成连接，连接后再试一次。';

/** The U3 fail-closed message for the DingTalk pair (no DingTalk connected). */
const DINGTALK_TOOLS_UNAVAILABLE = '当前会话的空间还没有连接钉钉。你可以在连接器页面点击钉钉卡片完成连接，连接后再试一次。';

/** The U3 fail-closed message for the WeCom pair (no WeCom connected). */
const WECOM_TOOLS_UNAVAILABLE = '当前会话的空间还没有连接企业微信。你可以在连接器页面点击企业微信卡片完成连接，连接后再试一次。';

/** The U1 fail-closed message for the folder trio (no folder connected). */
const FOLDER_TOOLS_UNAVAILABLE = '当前会话的空间还没有连接文件夹。你可以在连接器页面连接「下载 / 桌面 / 文稿 / 其他文件夹」后再试一次。';

const PUT_TO_LIBRARY_UNAVAILABLE = '现在无法放进资料库：当前会话不在项目里。请在一个项目会话中再说一次，内容会落到这个项目的资料库。';

/** Clone of the project-context parse helper (same POO-361 discipline). */
function parseToolArgs<T>(ctx: SessionToolContext, toolName: string, schema: SessionToolArgsSchema<T>, args: unknown): { ok: true; data: T } | { ok: false; response: ToolResult } {
  const parsed = parseSessionToolArgs<T>(schema, args);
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

/** One hit = one line: title — snippet (url on its own line when present). */
function formatSearchHits(hits: ConnectorFeishuSearchHit[]): string[] {
  return hits.map((hit, index) => {
    const parts = [`${index + 1}. ${hit.title}`];
    if (hit.snippet) parts.push(`   ${hit.snippet}`);
    if (hit.url) parts.push(`   ${hit.url}`);
    return parts.join('\n');
  });
}

export async function handleConnectorFeishuSearch(ctx: SessionToolContext, args: unknown): Promise<ToolResult> {
  const facade = ctx.getConnectorTools?.();
  if (!facade) {
    return errorResponse(CONNECTOR_TOOLS_UNAVAILABLE);
  }

  const parsed = parseToolArgs(ctx, 'connector_feishu_search', ConnectorFeishuSearchArgsSchema, args);
  if (!parsed.ok) return parsed.response;

  let result;
  try {
    result = await facade.feishuSearch(parsed.data.query);
  } catch (error) {
    // The facade contract is "no throw" — an unexpected rejection is still
    // fail-closed: report it without leaking or inventing Feishu content.
    const message = error instanceof Error ? error.message : String(error);
    return errorResponse(`connector_feishu_search failed: ${message}`);
  }

  if (!result.ok) {
    return errorResponse(result.error || '飞书搜索暂时不可用，请稍后再试。');
  }
  if (result.hits.length === 0) {
    return successResponse(JSON.stringify({ ok: true, query: parsed.data.query, hits: [] }, null, 2));
  }
  const lines = [
    `在飞书中找到 ${result.hits.length} 条结果：`,
    ...formatSearchHits(result.hits),
    '',
    '需要读全文时，用 connector_feishu_fetch 传入对应链接。',
  ];
  return successResponse(lines.join('\n'));
}

export async function handleConnectorFeishuFetch(ctx: SessionToolContext, args: unknown): Promise<ToolResult> {
  const facade = ctx.getConnectorTools?.();
  if (!facade) {
    return errorResponse(CONNECTOR_TOOLS_UNAVAILABLE);
  }

  const parsed = parseToolArgs(ctx, 'connector_feishu_fetch', ConnectorFeishuFetchArgsSchema, args);
  if (!parsed.ok) return parsed.response;

  let result;
  try {
    result = await facade.feishuFetch(parsed.data.url_or_token);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return errorResponse(`connector_feishu_fetch failed: ${message}`);
  }

  if (!result.ok || typeof result.markdown !== 'string') {
    return errorResponse(result.error || '飞书文档读取暂时不可用，请稍后再试。');
  }

  const header = [
    result.title ? `# ${result.title}` : null,
    result.url ? `来源：${result.url}` : null,
  ].filter(Boolean).join('\n');

  return successResponse(header ? `${header}\n\n${result.markdown}` : result.markdown);
}

export async function handleConnectorPutToLibrary(ctx: SessionToolContext, args: unknown): Promise<ToolResult> {
  const facade = ctx.getConnectorTools?.();
  if (!facade) {
    return errorResponse(CONNECTOR_TOOLS_UNAVAILABLE);
  }

  const parsed = parseToolArgs(ctx, 'connector_put_to_library', ConnectorPutToLibraryArgsSchema, args);
  if (!parsed.ok) return parsed.response;

  let result;
  try {
    result = await facade.putToLibrary({
      name: parsed.data.name,
      kind: parsed.data.kind,
      sourceRef: parsed.data.source_ref,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return errorResponse(`connector_put_to_library failed: ${message}`);
  }

  if (!result.ok) {
    return errorResponse(result.message || PUT_TO_LIBRARY_UNAVAILABLE);
  }
  return successResponse(result.message);
}

// ============================================================
// POO-486 U3: the DingTalk + WeCom read pairs — same forwarding shape
// ============================================================

export async function handleConnectorDingtalkSearch(ctx: SessionToolContext, args: unknown): Promise<ToolResult> {
  const facade = ctx.getConnectorTools?.();
  if (!facade) {
    return errorResponse(DINGTALK_TOOLS_UNAVAILABLE);
  }

  const parsed = parseToolArgs(ctx, 'connector_dingtalk_search', ConnectorDingtalkSearchArgsSchema, args);
  if (!parsed.ok) return parsed.response;

  let result;
  try {
    result = await facade.dingtalkSearch(parsed.data.query);
  } catch (error) {
    // The facade contract is "no throw" — an unexpected rejection is still
    // fail-closed: report it without leaking or inventing DingTalk content.
    const message = error instanceof Error ? error.message : String(error);
    return errorResponse(`connector_dingtalk_search failed: ${message}`);
  }

  if (!result.ok) {
    return errorResponse(result.error || '钉钉搜索暂时不可用，请稍后再试。');
  }
  if (result.hits.length === 0) {
    return successResponse(JSON.stringify({ ok: true, query: parsed.data.query, hits: [] }, null, 2));
  }
  const lines = [
    `在钉钉中找到 ${result.hits.length} 条结果：`,
    ...formatSearchHits(result.hits),
    '',
    '需要读全文时，用 connector_dingtalk_fetch 传入对应链接。',
  ];
  return successResponse(lines.join('\n'));
}

export async function handleConnectorDingtalkFetch(ctx: SessionToolContext, args: unknown): Promise<ToolResult> {
  const facade = ctx.getConnectorTools?.();
  if (!facade) {
    return errorResponse(DINGTALK_TOOLS_UNAVAILABLE);
  }

  const parsed = parseToolArgs(ctx, 'connector_dingtalk_fetch', ConnectorDingtalkFetchArgsSchema, args);
  if (!parsed.ok) return parsed.response;

  let result;
  try {
    result = await facade.dingtalkFetch(parsed.data.url_or_token);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return errorResponse(`connector_dingtalk_fetch failed: ${message}`);
  }

  if (!result.ok || typeof result.markdown !== 'string') {
    return errorResponse(result.error || '钉钉文档读取暂时不可用，请稍后再试。');
  }

  const header = [
    result.title ? `# ${result.title}` : null,
    result.url ? `来源：${result.url}` : null,
  ].filter(Boolean).join('\n');

  return successResponse(header ? `${header}\n\n${result.markdown}` : result.markdown);
}

export async function handleConnectorWecomSearch(ctx: SessionToolContext, args: unknown): Promise<ToolResult> {
  const facade = ctx.getConnectorTools?.();
  if (!facade) {
    return errorResponse(WECOM_TOOLS_UNAVAILABLE);
  }

  const parsed = parseToolArgs(ctx, 'connector_wecom_search', ConnectorWecomSearchArgsSchema, args);
  if (!parsed.ok) return parsed.response;

  let result;
  try {
    result = await facade.wecomSearch(parsed.data.query);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return errorResponse(`connector_wecom_search failed: ${message}`);
  }

  if (!result.ok) {
    // The boundary sentence rides the error verbatim (说人话, never codes).
    return errorResponse(result.error || '企业微信搜索暂时不可用，请稍后再试。');
  }
  if (result.hits.length === 0) {
    return successResponse(JSON.stringify({ ok: true, query: parsed.data.query, hits: [] }, null, 2));
  }
  const lines = [
    `在企业微信中找到 ${result.hits.length} 条结果：`,
    ...formatSearchHits(result.hits),
    '',
    '需要读全文时，用 connector_wecom_fetch 传入对应链接。',
  ];
  return successResponse(lines.join('\n'));
}

export async function handleConnectorWecomFetch(ctx: SessionToolContext, args: unknown): Promise<ToolResult> {
  const facade = ctx.getConnectorTools?.();
  if (!facade) {
    return errorResponse(WECOM_TOOLS_UNAVAILABLE);
  }

  const parsed = parseToolArgs(ctx, 'connector_wecom_fetch', ConnectorWecomFetchArgsSchema, args);
  if (!parsed.ok) return parsed.response;

  let result;
  try {
    result = await facade.wecomFetch(parsed.data.url_or_token);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return errorResponse(`connector_wecom_fetch failed: ${message}`);
  }

  if (!result.ok || typeof result.markdown !== 'string') {
    // The boundary sentence rides the error verbatim (说人话, never codes).
    return errorResponse(result.error || '企业微信文档读取暂时不可用，请稍后再试。');
  }

  const header = [
    result.title ? `# ${result.title}` : null,
    result.url ? `来源：${result.url}` : null,
  ].filter(Boolean).join('\n');

  return successResponse(header ? `${header}\n\n${result.markdown}` : result.markdown);
}

// ============================================================
// POO-486 U1: the local-folder trio
// ============================================================

export async function handleConnectorFolderRead(ctx: SessionToolContext, args: unknown): Promise<ToolResult> {
  const facade = ctx.getConnectorTools?.();
  if (!facade) {
    return errorResponse(FOLDER_TOOLS_UNAVAILABLE);
  }

  const parsed = parseToolArgs(ctx, 'connector_folder_read', ConnectorFolderReadArgsSchema, args);
  if (!parsed.ok) return parsed.response;

  let result;
  try {
    result = await facade.folderRead(parsed.data.path);
  } catch (error) {
    // The facade contract is "no throw" — an unexpected rejection is still
    // fail-closed: report it without leaking or inventing folder content.
    const message = error instanceof Error ? error.message : String(error);
    return errorResponse(`connector_folder_read failed: ${message}`);
  }

  if (!result.ok) {
    return errorResponse(result.error || '暂时无法读取文件夹内容，请稍后再试。');
  }
  return successResponse(result.text ?? '');
}

export async function handleConnectorFolderSearch(ctx: SessionToolContext, args: unknown): Promise<ToolResult> {
  const facade = ctx.getConnectorTools?.();
  if (!facade) {
    return errorResponse(FOLDER_TOOLS_UNAVAILABLE);
  }

  const parsed = parseToolArgs(ctx, 'connector_folder_search', ConnectorFolderSearchArgsSchema, args);
  if (!parsed.ok) return parsed.response;

  let result;
  try {
    result = await facade.folderSearch(parsed.data.path, parsed.data.query);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return errorResponse(`connector_folder_search failed: ${message}`);
  }

  if (!result.ok) {
    return errorResponse(result.error || '暂时无法搜索文件夹内容，请稍后再试。');
  }
  return successResponse(result.text ?? '');
}

export async function handleConnectorFolderPutToLibrary(ctx: SessionToolContext, args: unknown): Promise<ToolResult> {
  const facade = ctx.getConnectorTools?.();
  if (!facade) {
    return errorResponse(FOLDER_TOOLS_UNAVAILABLE);
  }

  const parsed = parseToolArgs(ctx, 'connector_folder_put_to_library', ConnectorFolderPutToLibraryArgsSchema, args);
  if (!parsed.ok) return parsed.response;

  let result;
  try {
    result = await facade.folderPutToLibrary({
      path: parsed.data.path,
      ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return errorResponse(`connector_folder_put_to_library failed: ${message}`);
  }

  if (!result.ok) {
    return errorResponse(result.message || PUT_TO_LIBRARY_UNAVAILABLE);
  }
  return successResponse(result.message);
}
