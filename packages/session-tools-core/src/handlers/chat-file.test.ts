/**
 * POO-552 (U6/D2) — the send_chat_file handler + visibility filter
 * (附录 C schema / 可见性 / 安全模式 rows, model face).
 *
 * Covers:
 *   - schema: unknown fields reject; non-absolute path rejects; >4096 path
 *     rejects; >1000 caption rejects; a valid call parses;
 *   - handler: no callback → fails closed with plain words; success → the
 *     Chinese send text carries name + messageId; failure → the code's
 *     copy line carries through;
 *   - visibility: getSessionToolDefs hides send_chat_file by default and
 *     with allowChatFileSend: true exposes exactly it (safeMode 'block').
 */

import { describe, expect, it, mock } from 'bun:test'
import { SendChatFileArgsSchema } from '../chat-file-types.ts'
import { handleSendChatFile } from './chat-file.ts'
import { getSessionToolDefs } from '../tool-defs.ts'
import type { SessionToolContext } from '../context.ts'
import type { ChatFileSendResult } from '../chat-file-types.ts'

function baseCtx(sendChatFile?: (input: { path: string; caption?: string }) => Promise<ChatFileSendResult>): SessionToolContext {
  return {
    sessionId: 'sess-x',
    workspacePath: '/tmp/ws',
    callbacks: { onPlanSubmitted: () => {}, onAuthRequest: () => {} },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    fs: {} as any,
    loadSourceConfig: () => null,
    get sourcesPath() { return '/tmp/ws/sources' },
    get skillsPath() { return '/tmp/ws/skills' },
    plansFolderPath: '/tmp/ws/plans',
    ...(sendChatFile ? { sendChatFile } : {}),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any
}

describe('SendChatFileArgsSchema (附录 C schema row)', () => {
  it('accepts a valid absolute path with an optional caption', () => {
    expect(SendChatFileArgsSchema.safeParse({ path: '/tmp/report.pdf', caption: '给你' }).success).toBe(true)
    expect(SendChatFileArgsSchema.safeParse({ path: '/tmp/report.pdf' }).success).toBe(true)
  })

  it('rejects unknown fields, relative/oversized paths, oversized captions', () => {
    expect(SendChatFileArgsSchema.safeParse({ path: '/tmp/a', channelId: 'c' }).success).toBe(false)
    expect(SendChatFileArgsSchema.safeParse({ path: 'relative/path.txt' }).success).toBe(false)
    expect(SendChatFileArgsSchema.safeParse({ path: `/${'a'.repeat(4096)}` }).success).toBe(false)
    expect(SendChatFileArgsSchema.safeParse({ path: '/tmp/a', caption: 'x'.repeat(1001) }).success).toBe(false)
  })
})

describe('handleSendChatFile (model face)', () => {
  it('fails closed without the callback', async () => {
    const result = await handleSendChatFile(baseCtx(undefined), { path: '/tmp/a.txt' })
    expect(result.isError).toBe(true)
  })

  it('renders success with the file name and messageId', async () => {
    const sendChatFile = mock(async () => ({ ok: true as const, platform: 'lark', name: 'report.pdf', messageId: 'om_1' }))
    const result = await handleSendChatFile(baseCtx(sendChatFile), { path: '/tmp/report.pdf' })
    expect(result.isError).toBeFalsy()
    const text = Array.isArray(result.content) && result.content[0] && 'text' in result.content[0]
      ? String((result.content[0] as { text: string }).text)
      : ''
    expect(text).toContain('report.pdf')
    expect(text).toContain('om_1')
    expect(sendChatFile).toHaveBeenCalledTimes(1)
  })

  it('renders the failure copy for the closed code', async () => {
    const result = await handleSendChatFile(
      baseCtx(async () => ({ ok: false as const, code: 'chat_file_refused_group' })),
      { path: '/tmp/a.txt' },
    )
    const text = Array.isArray(result.content) && result.content[0] && 'text' in result.content[0]
      ? String((result.content[0] as { text: string }).text)
      : ''
    expect(result.isError).toBe(true)
    expect(text).toContain('群聊')
  })
})

describe('send_chat_file visibility (附录 C 可见性 row)', () => {
  it('hidden by default (fail closed), shown only when armed', () => {
    const names = (defs: ReturnType<typeof getSessionToolDefs>) => defs.map((d) => d.name)
    expect(names(getSessionToolDefs({}))).not.toContain('send_chat_file')
    expect(names(getSessionToolDefs({ allowChatFileSend: false }))).not.toContain('send_chat_file')
    expect(names(getSessionToolDefs({ allowChatFileSend: true }))).toContain('send_chat_file')
  })

  it('registers with safeMode block (附录 C 安全模式 row)', () => {
    const def = getSessionToolDefs({ allowChatFileSend: true }).find((d) => d.name === 'send_chat_file')
    expect(def).toBeDefined()
    expect(def!.executionMode).toBe('registry')
    expect(def!.safeMode).toBe('block')
    expect(def!.handler).not.toBeNull()
  })
})
