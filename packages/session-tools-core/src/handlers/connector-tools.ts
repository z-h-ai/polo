/**
 * connector_feishu_search / connector_feishu_fetch / connector_put_to_library
 * Handlers (POO-486 U2)
 *
 * The handlers NEVER authorize anything themselves: they resolve the facade
 * once per call via ctx.getConnectorTools() and forward to it. Null/absent
 * facade = the current session's space has no connected Feishu instance (or
 * the host has no connector bridge) — fail closed with a human message that
 * points at the connection page (never fabricated content).
 *
 * All authorization (per-space instance state, driver access, the project
 * library write pipeline) lives behind the facade, server-side.
 */

import type { SessionToolContext } from '../context.ts';
import type { ToolResult } from '../types.ts';
import { errorResponse, successResponse } from '../response.ts';
import { parseSessionToolArgs, type SessionToolArgsSchema } from '../arg-parse.ts';
// Import from the leaf module — never from tool-defs.ts — so this handler
// stays outside the tool-defs ↔ handlers module cycle.
import {
  ConnectorFeishuFetchArgsSchema,
  ConnectorFeishuSearchArgsSchema,
  ConnectorPutToLibraryArgsSchema,
  type ConnectorFeishuSearchHit,
} from '../connector-tools-types.ts';

/** The fail-closed message when the facade never resolves (not connected). */
const CONNECTOR_TOOLS_UNAVAILABLE = '当前会话的空间还没有连接飞书。你可以在连接器页面点击飞书卡片完成连接，连接后再试一次。';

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
