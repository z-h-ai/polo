/**
 * POO-552 (U6/D2) — the `send_chat_file` contract: argument schema, the
 * closed result vocabulary, and the host-side callback shape.
 *
 * Dependency-free (this package must NEVER import @polo-ai/shared — same
 * discipline as question-types.ts / file-edit-types.ts).
 *
 * Division of labor (mirrors the file-edit facade discipline):
 * - the HANDLER (handlers/chat-file.ts) validates arguments, resolves the
 *   context callback once per call, and formats the model-facing Chinese
 *   summary (成败都要求如实转述 — 不换文件、不重试);
 * - the SESSION LAYER (SessionManager via the callback registry) owns every
 *   trust judgment: the path boundary (validateFilePath allowed-dirs +
 *   sensitive list), realpath + O_NOFOLLOW open + fstat (易错清单 6: the
 *   bytes are read through the VERIFIED realpath, never the model's raw
 *   path), the per-session rate limit (60s ≤ 10), and the managed-callback
 *   guard (属主变更失效). It then hands the verified realPath + size to the
 *   messaging registry's `sendChatFileToSession`, which owns the CHANNEL
 *   judgments: target selection (单绑定直发 / 多绑定发最近入站 / 无从判断
 *   返回列表), the refusals (open 绑定 / 群聊 / 未连接 / 无媒体能力), the
 *   platform outbound size pre-check, and the adapter send + SDK error map.
 */

import { z } from 'zod';

/* ------------------------------------------------------------------ */
/* Tool name                                                           */
/* ------------------------------------------------------------------ */

export const SEND_CHAT_FILE_TOOL_NAME = 'send_chat_file';

/** The set form the visibility filters (Claude + Pi) share. */
export const SEND_CHAT_FILE_TOOL_NAME_SET: ReadonlySet<string> = new Set([SEND_CHAT_FILE_TOOL_NAME]);

/* ------------------------------------------------------------------ */
/* Argument schema (附录 C schema row)                                 */
/* ------------------------------------------------------------------ */

/**
 * Strict schema: unknown fields reject; `path` must be absolute and ≤4096
 * chars; `caption` ≤1000 chars. No channel parameter — the tool ALWAYS
 * sends to the current session's own binding.
 */
export const SendChatFileArgsSchema = z
  .object({
    /** Absolute path (≤4096) of the file to send. Boundary judged by the host. */
    path: z
      .string()
      .min(1)
      .max(4096)
      .refine((value) => value.startsWith('/') || value.startsWith('~'), {
        message: 'path must be an absolute path',
      }),
    /** Optional second message (≤1000) sent under the file. */
    caption: z.string().max(1000).optional(),
  })
  .strict();

export type SendChatFileArgs = z.infer<typeof SendChatFileArgsSchema>;

/* ------------------------------------------------------------------ */
/* Result vocabulary                                                   */
/* ------------------------------------------------------------------ */

/**
 * The closed code set (附录 C). `chat_file_*` codes cross the whole chain —
 * session layer and registry both answer in THIS vocabulary; raw error
 * innards ride `detail` (display-only) and never replace the code.
 */
export type ChatFileSendErrorCode =
  | 'chat_file_path_refused'
  | 'chat_file_not_found'
  | 'chat_file_rate_limited'
  | 'chat_file_ambiguous_channel'
  | 'chat_file_refused_open_channel'
  | 'chat_file_refused_group'
  | 'chat_file_adapter_offline'
  | 'chat_file_unavailable'
  | 'chat_file_too_large'
  | 'chat_file_unsupported_type'
  | 'chat_file_platform_rejected'
  | 'chat_file_send_failed';

/** What the session layer passes to the registry AFTER its path judgment. */
export interface ChatFileSendRequest {
  /** The VERIFIED realpath (post allowed-dirs/sensitive/O_NOFOLLOW). */
  realPath: string;
  /** fstat size of the verified file — the registry pre-checks it against
   *  the platform's outbound cap WITHOUT reading bytes. */
  size: number;
  /** Display name for the platform message. */
  name: string;
  caption?: string;
}

/** The registry's answer (Plan §6). */
export type ChatFileSendResult =
  | { ok: true; platform: string; name: string; messageId: string }
  | { ok: false; code: ChatFileSendErrorCode; detail?: string };

/** The per-call callback the handler resolves on the SessionToolContext. */
export type SendChatFileFn = (input: { path: string; caption?: string }) => Promise<ChatFileSendResult>;

/* ------------------------------------------------------------------ */
/* Model-facing rendering                                              */
/* ------------------------------------------------------------------ */

/** The user-facing one-line explanation per failure code (中文). */
export const CHAT_FILE_SEND_FAILURE_COPY: Record<ChatFileSendErrorCode, string> = {
  chat_file_path_refused: '这个路径不允许发送：文件必须在允许的目录内，且不能是敏感文件。',
  chat_file_not_found: '这个文件不存在，没有发送任何内容。',
  chat_file_rate_limited: '发送太频繁了：本会话每分钟最多发 10 个文件，请稍后再试。',
  chat_file_ambiguous_channel: '这个会话绑定了多个聊天，我判断不出该发到哪一个。请告诉我用哪个聊天，或在其中任意一个里说一声。',
  chat_file_refused_open_channel: '这个聊天是公开频道，文件只在私聊里发送，没有发送。',
  chat_file_refused_group: '群聊不支持发文件，没有发送。',
  chat_file_adapter_offline: '聊天通道当前未连接，文件没有发送。连接恢复后请再试一次。',
  chat_file_unavailable: '这个会话绑定的聊天不支持发文件，没有发送。',
  chat_file_too_large: '文件超过该聊天平台的大小上限，没有发送。',
  chat_file_unsupported_type: '该聊天平台不支持这种文件格式，没有发送。',
  chat_file_platform_rejected: '聊天平台拒收了这个文件，没有发送成功。',
  chat_file_send_failed: '文件发送没有成功，请稍后再试。',
};
