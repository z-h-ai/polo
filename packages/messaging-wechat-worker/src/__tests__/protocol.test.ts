/**
 * Worker protocol unit tests — NDJSON encode/parse round-trips and the
 * defensive parsing behaviour the subprocess boundary relies on.
 */
import { describe, expect, it } from 'bun:test'
import {
  encodeMessage,
  parseFrames,
  type WechatCredentials,
  type WechatWorkerCommand,
  type WechatWorkerEvent,
} from '../protocol'

describe('wechat worker protocol', () => {
  it('round-trips every command shape through one frame each', () => {
    const commands: WechatWorkerCommand[] = [
      { type: 'start', baseUrl: 'https://example.test', authStateDir: '/tmp/x' },
      {
        type: 'start',
        credentials: { botToken: 'tok', ilinkBotId: 'b@im.bot', ilinkUserId: 'u@im.wechat', baseUrl: 'https://example.test' },
      },
      { type: 'send_text', id: '42', channelId: 'u@im.wechat', text: '你好' },
      { type: 'send_typing', channelId: 'u@im.wechat' },
      { type: 'shutdown' },
    ]
    for (const cmd of commands) {
      const parsed = parseFrames<WechatWorkerCommand>(encodeMessage(cmd)).messages[0]
      expect(parsed).toEqual(cmd)
    }
  })

  it('round-trips every event shape', () => {
    const credentials: WechatCredentials = { botToken: 'tok' }
    const events: WechatWorkerEvent[] = [
      { type: 'ready', buildId: 'b', gitSha: 's' },
      { type: 'qr', qrcodeUrl: 'https://qr.example/img', qrcode: 'tok' },
      { type: 'qr_status', status: 'scaned' },
      { type: 'connected', credentials },
      { type: 'disconnected', retriable: true, reason: 'network' },
      {
        type: 'incoming',
        channelId: 'u@im.wechat',
        messageId: 'm1',
        senderId: 'u@im.wechat',
        text: 'hi',
        timestamp: 1_700_000_000_000,
      },
      { type: 'send_result', id: '42', ok: true, messageId: 'srv1' },
      { type: 'error', message: 'non-fatal' },
      { type: 'unavailable', reason: 'qr_exhausted', message: 'expired' },
    ]
    for (const ev of events) {
      const parsed = parseFrames<WechatWorkerEvent>(encodeMessage(ev)).messages[0]
      expect(parsed).toEqual(ev)
    }
  })

  it('splits a chunked stream and keeps the residual tail', () => {
    const a = encodeMessage({ type: 'qr_status', status: 'wait' })
    const b = encodeMessage({ type: 'qr_status', status: 'expired' })
    const stream = a + b.slice(0, 5)
    const first = parseFrames<WechatWorkerEvent>(stream)
    expect(first.messages).toHaveLength(1)
    expect(first.rest).toBe(b.slice(0, 5))
    const second = parseFrames<WechatWorkerEvent>(first.rest + b.slice(5))
    expect(second.messages).toHaveLength(1)
    expect(second.messages[0]?.type).toBe('qr_status')
    expect(second.rest).toBe('')
  })

  it('skips blank and malformed lines without killing the stream', () => {
    const stream = '\n\nnot-json\n' + encodeMessage({ type: 'shutdown' })
    const { messages, rest } = parseFrames<WechatWorkerCommand>(stream)
    expect(messages).toHaveLength(1)
    expect(messages[0]?.type).toBe('shutdown')
    expect(rest).toBe('')
  })

  it('parseFrames tolerates empty input', () => {
    expect(parseFrames('')).toEqual({ messages: [], rest: '' })
  })
})
