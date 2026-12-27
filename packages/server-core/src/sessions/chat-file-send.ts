/**
 * POO-552 (U6/D2) — the send_chat_file SESSION-side judgment, extracted
 * from SessionManager so the path/rate discipline is unit-testable without
 * a live SessionManager.
 *
 * Order of judgments (Plan D2 / 附录 C):
 *   1. rate limit — 60s ≤ 10 per session, ALL calls count (the abuse
 *      surface is call frequency, not outcome);
 *   2. path boundary — validateFilePath over the attachment-flow allowed
 *      dirs (与 upload_project_files 同边界), which also realpaths;
 *   3. verified open — O_NOFOLLOW on the realpath so a symlink swapped in
 *      after validation never opens, fstat for a regular file, and the
 *      dev/ino pair cross-checked against a fresh lstat (TOCTOU window);
 *      the bytes are read BY THE REGISTRY through this verified path, so a
 *      refusal above means zero file reads (易错清单 6);
 *   4. forward {realPath, size, name, caption} to the registry's
 *      sendChatFileToSession (target selection, refusals, size pre-check,
 *      send, SDK error map — all channel-side, all tested there).
 *
 * NEVER throws — every outcome is the closed ChatFileSendResult vocabulary.
 */

import type { IMessagingGatewayRegistry } from '../handlers/messaging-registry-interface'
import type { ChatFileSendResult, SendChatFileFn } from '@polo-ai/session-tools-core'
import { validateFilePath } from '../handlers/utils'
import { attachmentFlowAllowedDirs } from '../handlers/rpc/files'

/** The anti-abuse budget (Plan D2: 每会话 60s ≤ 10 次). */
const RATE_WINDOW_MS = 60_000
const RATE_MAX_CALLS = 10

/**
 * Per-session sliding rate window (success and failure both count).
 * Module-level: one budget per session per process, exactly like the
 * gateway-side state it complements.
 */
const rateWindows = new Map<string, number[]>()

/** Test seam — clear one session's window (or all). */
export function resetChatFileRateWindows(sessionId?: string): void {
  if (sessionId === undefined) rateWindows.clear()
  else rateWindows.delete(sessionId)
}

/** The callback shape SessionManager registers (guard-wrapped). */
export function makeChatFileSendFn(deps: {
  sessionId: string
  workspaceId: string
  registry: Pick<IMessagingGatewayRegistry, 'sendChatFileToSession'> | null | undefined
}): SendChatFileFn {
  return (input) => executeChatFileSendFromSession(input, deps)
}

/**
 * The verified open behind judgment 3 (exported for direct tests — 附录 C
 * 「校验后换符号链接拒」). Opens the validated realpath with O_NOFOLLOW
 * (a symlink swapped in after validation fails with ELOOP — the symlink
 * name is never followed), fstats the OPENED file (regular only), and
 * cross-checks its dev/ino against a fresh lstat of the name (the name
 * was renamed/replaced mid-window → refused). The size returned is the
 * OPENED file's — the one the registry is about to read.
 */
export async function verifiedOpen(realPath: string): Promise<
  | { ok: true; size: number }
  | { ok: false; result: ChatFileSendResult }
> {
  try {
    const fsPromises = await import('node:fs/promises')
    const fsConstants = await import('node:fs')
    const noFollowFlag = fsConstants.constants.O_NOFOLLOW ?? 0
    const handle = await fsPromises.open(realPath, fsConstants.constants.O_RDONLY | noFollowFlag)
    try {
      const opened = await handle.stat()
      if (!opened.isFile()) {
        return { ok: false, result: { ok: false, code: 'chat_file_path_refused', detail: 'not a regular file' } }
      }
      const fresh = await fsPromises.lstat(realPath)
      if (fresh.dev !== opened.dev || fresh.ino !== opened.ino) {
        // The verified name was swapped between validation and open.
        return { ok: false, result: { ok: false, code: 'chat_file_path_refused', detail: 'path changed during validation' } }
      }
      return { ok: true, size: opened.size }
    } finally {
      await handle.close()
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const missing = /ENOENT|no such file/i.test(message)
    return {
      ok: false,
      result: {
        ok: false,
        code: missing ? 'chat_file_not_found' : 'chat_file_path_refused',
        ...(missing ? {} : { detail: message }),
      },
    }
  }
}

/**
 * Run the session-side send_chat_file judgment. `registry` is the caller's
 * already-resolved messaging registry (absent = the tool fails closed
 * BEFORE the rate window — a session without messaging never burns its
 * budget on refusals).
 */
export async function executeChatFileSendFromSession(
  input: { path: string; caption?: string },
  deps: {
    sessionId: string
    workspaceId: string
    registry: Pick<IMessagingGatewayRegistry, 'sendChatFileToSession'> | null | undefined
  },
): Promise<ChatFileSendResult> {
  if (!deps.registry) {
    return { ok: false, code: 'chat_file_unavailable', detail: 'messaging not wired' }
  }

  // 1. Rate limit.
  const now = Date.now()
  const recent = (rateWindows.get(deps.sessionId) ?? [])
    .filter((t) => now - t < RATE_WINDOW_MS)
  if (recent.length >= RATE_MAX_CALLS) {
    return { ok: false, code: 'chat_file_rate_limited' }
  }
  recent.push(now)
  rateWindows.set(deps.sessionId, recent)

  // 2. Path boundary (absolute, allowed dirs, sensitive list, realpath).
  let realPath: string
  try {
    realPath = await validateFilePath(input.path, attachmentFlowAllowedDirs(deps.workspaceId))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const missing = /ENOENT|no such file/i.test(message)
    return {
      ok: false,
      code: missing ? 'chat_file_not_found' : 'chat_file_path_refused',
      ...(missing ? {} : { detail: message }),
    }
  }

  // 3. Verified open — O_NOFOLLOW + fstat + dev/ino cross-check.
  const opened = await verifiedOpen(realPath)
  if (!opened.ok) return opened.result
  const size = opened.size
  if (size <= 0) {
    return { ok: false, code: 'chat_file_not_found', detail: 'empty file' }
  }

  // 4. Forward the verified request to the registry.
  const displayName = realPath.split('/').pop() ?? realPath
  return await deps.registry.sendChatFileToSession(deps.workspaceId, deps.sessionId, {
    realPath,
    size,
    name: displayName,
    ...(input.caption !== undefined ? { caption: input.caption } : {}),
  })
}
