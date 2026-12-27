/**
 * POO-552 (U6/D2) — the `send_chat_file` handler.
 *
 * Thin on purpose: every trust judgment lives in the session layer's
 * callback (path boundary → realpath + O_NOFOLLOW + fstat → rate limit →
 * managed-callback guard) and then in the messaging registry (target
 * selection, refusals, platform size pre-check, send + SDK error map). The
 * handler validates the SCHEMA shape, fails closed without the callback,
 * and renders the structured result into the model-facing Chinese text —
 * 成败都要求如实转述，不换文件，不重试 (Plan D2).
 */

import type { SessionToolContext } from '../context.ts';
import type { ToolResult } from '../types.ts';
import { successResponse, errorResponse } from '../response.ts';
import {
  CHAT_FILE_SEND_FAILURE_COPY,
  type ChatFileSendResult,
  type SendChatFileArgs,
} from '../chat-file-types.ts';

export async function handleSendChatFile(
  ctx: SessionToolContext,
  args: SendChatFileArgs,
): Promise<ToolResult> {
  if (!ctx.sendChatFile) {
    return errorResponse(
      '此会话没有可用的聊天通道发送能力，无法发送文件。请改用应用内的文件交付方式。',
    );
  }

  let result: ChatFileSendResult;
  try {
    // The callback carries NO channel parameter by contract — the tool can
    // never aim the file anywhere but the session's own binding.
    result = await ctx.sendChatFile({ path: args.path, ...(args.caption !== undefined ? { caption: args.caption } : {}) });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return errorResponse(`文件发送没有成功：${message}`);
  }

  if (result.ok) {
    const lines = [
      `已把「${result.name}」发到 ${result.platform} 聊天（消息 id ${result.messageId}）。`,
      '如实转述即可：不要声称发送了其他文件，失败时不要自行换文件重发。',
    ];
    return successResponse(lines.join('\n'));
  }

  const copy = CHAT_FILE_SEND_FAILURE_COPY[result.code]
    ?? '文件没有发送成功。';
  const detail = result.detail ? `（${result.detail}）` : '';
  return errorResponse(`${copy}${detail}\n如实转述即可：不要声称发送了其他文件，失败时不要自行换文件重发。`);
}
