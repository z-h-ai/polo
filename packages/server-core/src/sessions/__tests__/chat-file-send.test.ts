/**
 * POO-552 (U6/D2) — the send_chat_file SESSION-side judgment
 * (sessions/chat-file-send.ts):
 *
 *   - registry absent → chat_file_unavailable (fail closed);
 *   - rate limit: 11th call within 60s → chat_file_rate_limited;
 *   - path outside allowed dirs / sensitive → chat_file_path_refused,
 *     registry NEVER called (附录 C: 零读文件);
 *   - missing file → chat_file_not_found;
 *   - symlink swapped in after validation → chat_file_path_refused
 *     (O_NOFOLLOW — the symlink name never opens);
 *   - success → the registry receives realPath + size + name + caption.
 */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { executeChatFileSendFromSession, resetChatFileRateWindows, verifiedOpen } from '../chat-file-send'
import type { ChatFileSendResult } from '@polo-ai/session-tools-core'

let workDir: string

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'chat-file-send-'))
  resetChatFileRateWindows()
})

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true })
  resetChatFileRateWindows()
})

function makeRegistry(result: ChatFileSendResult) {
  const calls: Array<Record<string, unknown>> = []
  return {
    calls,
    registry: {
      sendChatFileToSession: mock(async (_ws: string, _sid: string, input: Record<string, unknown>): Promise<ChatFileSendResult> => {
        calls.push(input)
        return result
      }),
    },
  }
}

function depsFor(registry: unknown) {
  return { sessionId: 'sess-cf', workspaceId: 'ws-cf', registry: registry as never }
}

describe('executeChatFileSendFromSession (POO-552 U6)', () => {
  it('registry absent → chat_file_unavailable, nothing else runs', async () => {
    const result = await executeChatFileSendFromSession({ path: '/tmp/x.png' }, { sessionId: 's', workspaceId: 'w', registry: null })
    expect(result).toMatchObject({ ok: false, code: 'chat_file_unavailable' })
  })

  it('passes the verified realPath + size + name + caption to the registry', async () => {
    const file = join(workDir, 'hello.txt')
    writeFileSync(file, 'hello world') // 11 bytes
    const { registry, calls } = makeRegistry({ ok: true, platform: 'lark', name: 'hello.txt', messageId: 'm-1' })
    const result = await executeChatFileSendFromSession(
      { path: file, caption: '你要的文件' },
      depsFor(registry),
    )
    expect(result).toMatchObject({ ok: true, messageId: 'm-1' })
    expect(calls).toHaveLength(1)
    // realpathSync on macOS resolves /var → /private/var; the forwarded
    // path must be the RESOLVED spelling and must contain the file name.
    expect(String(calls[0]!.realPath).endsWith('hello.txt')).toBe(true)
    expect(calls[0]!.size).toBe(11)
    expect(calls[0]!.name).toBe('hello.txt')
    expect(calls[0]!.caption).toBe('你要的文件')
  })

  it('path outside allowed dirs → chat_file_path_refused, registry never called', async () => {
    // A sensitive system path (validateFilePath's sensitive list contains
    // ~/.ssh etc.); homedir itself is an allowed dir, so this isolates the
    // sensitive refusal, not the containment one.
    const sensitive = join(homedir(), '.ssh', 'id_rsa')
    const { registry, calls } = makeRegistry({ ok: true, platform: 'lark', name: 'x', messageId: 'm' })
    const result = await executeChatFileSendFromSession({ path: sensitive }, depsFor(registry))
    expect(result).toMatchObject({ ok: false, code: 'chat_file_path_refused' })
    expect(calls).toHaveLength(0)
  })

  it('missing file → chat_file_not_found', async () => {
    const missing = join(workDir, 'nope.txt')
    const { registry } = makeRegistry({ ok: true, platform: 'lark', name: 'x', messageId: 'm' })
    const result = await executeChatFileSendFromSession({ path: missing }, depsFor(registry))
    expect(result).toMatchObject({ ok: false, code: 'chat_file_not_found' })
  })

  it('a symlink PRESENT at validation is judged by its TARGET (upload_files parity)', async () => {
    // validateFilePath realpaths symlinks and judges the TARGET — a legal
    // target passes, exactly like upload_project_files. Same verdict words.
    const target = join(workDir, 'target.txt')
    writeFileSync(target, 'real bytes')
    const link = join(workDir, 'alias.txt')
    symlinkSync(target, link)
    const { registry, calls } = makeRegistry({ ok: true, platform: 'lark', name: 'x', messageId: 'm' })
    const result = await executeChatFileSendFromSession({ path: link }, depsFor(registry))
    expect(result.ok).toBe(true)
    expect(calls).toHaveLength(1)
    // The registry receives the RESOLVED target, never the symlink name.
    expect(String(calls[0]!.realPath).endsWith('target.txt')).toBe(true)
    unlinkSync(link)
  })

  it('verifiedOpen refuses a symlink NAME (swap after validation → ELOOP)', async () => {
    // The direct 附录 C mechanism test: O_NOFOLLOW refuses to follow a
    // symlinked NAME even when its target is a legal readable file — the
    // exact refusal a name swapped in between validateFilePath and open
    // produces.
    const target = join(workDir, 'swap-target.txt')
    writeFileSync(target, 'real bytes')
    const link = join(workDir, 'swapped.txt')
    symlinkSync(target, link)
    const outcome = await verifiedOpen(link)
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) {
      expect(outcome.result).toMatchObject({ ok: false, code: 'chat_file_path_refused' })
    }
    // And a regular file opens with its size.
    const regular = await verifiedOpen(target)
    expect(regular).toMatchObject({ ok: true, size: 'real bytes'.length })
    unlinkSync(link)
  })

  it('11th call within the window → chat_file_rate_limited', async () => {
    const file = join(workDir, 'hello.txt')
    writeFileSync(file, 'hello world')
    const { registry } = makeRegistry({ ok: true, platform: 'lark', name: 'x', messageId: 'm' })
    for (let i = 0; i < 10; i += 1) {
      const result = await executeChatFileSendFromSession({ path: file }, depsFor(registry))
      expect(result.ok).toBe(true)
    }
    const result = await executeChatFileSendFromSession({ path: file }, depsFor(registry))
    expect(result).toMatchObject({ ok: false, code: 'chat_file_rate_limited' })
  })
})
