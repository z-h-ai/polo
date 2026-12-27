/**
 * ClawBot client unit tests — injectable-fetch doubles pin the wire
 * contract: endpoints, auth headers, QR tolerance, status normalization,
 * ret classification, and the sendmessage body (context_token REQUIRED).
 * No real network.
 */
import { describe, expect, it } from 'bun:test'
import {
  ClawBotClient,
  ClawBotError,
  isAbortError,
  type FetchLike,
} from '../clawbot'

/** A fetch double that records calls and answers from a route table. */
function makeFetch(
  routes: (url: string, init?: RequestInit) => { status?: number; body: unknown } | { abort: true },
): { fetchImpl: FetchLike; calls: Array<{ url: string; init?: RequestInit }> } {
  const calls: Array<{ url: string; init?: RequestInit }> = []
  const fetchImpl: FetchLike = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString()
    calls.push({ url, init })
    const route = routes(url, init)
    if ('abort' in route) {
      throw Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' })
    }
    const status = route.status ?? 200
    return new Response(typeof route.body === 'string' ? route.body : JSON.stringify(route.body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    })
  }
  return { fetchImpl, calls }
}

const JSON_HEADERS = { 'content-type': 'application/json' }

describe('ClawBotClient — pairing', () => {
  it('fetchQr GETs the LIVE ilink endpoint with the version header and returns the QR CONTENT', async () => {
    const { fetchImpl, calls } = makeFetch((url) => {
      if (url.endsWith('/ilink/bot/get_bot_qrcode?bot_type=3')) {
        return { body: { qrcode: 'tok123', qrcode_img_content: 'https://liteapp.weixin.qq.com/q/abc?tok' , ret: 0 } }
      }
      return { body: {} }
    })
    const client = new ClawBotClient({ baseUrl: 'https://gw.example', fetchImpl })
    const qr = await client.fetchQr()
    expect(qr).toEqual({ qrcodeUrl: 'https://liteapp.weixin.qq.com/q/abc?tok', qrcode: 'tok123' })
    expect(calls[0]?.url).toBe('https://gw.example/ilink/bot/get_bot_qrcode?bot_type=3')
    expect(calls[0]?.init?.method).toBe('GET')
    // Pairing endpoints carry NO Authorization header; the status-version
    // header rides along per the live gateway contract.
    const headers = new Headers(calls[0]?.init?.headers)
    expect(headers.get('Authorization')).toBeNull()
    expect(headers.get('iLink-App-ClientVersion')).toBe('1')
  })

  it('fetchQr prefers qrcode_img_content over the legacy qrcode_url spelling', async () => {
    const { fetchImpl } = makeFetch(() => ({ body: { qrcode_url: 'https://legacy.example/qr', qrcode_img_content: 'https://live.example/qr', qrcode: 't' } }))
    const client = new ClawBotClient({ baseUrl: 'https://gw.example', fetchImpl })
    const qr = await client.fetchQr()
    expect(qr.qrcodeUrl).toBe('https://live.example/qr')
  })

  it('fetchQr throws a protocol error when the response is shapeless', async () => {
    const { fetchImpl } = makeFetch(() => ({ body: {} }))
    const client = new ClawBotClient({ baseUrl: 'https://gw.example', fetchImpl })
    expect(client.fetchQr()).rejects.toBeInstanceOf(ClawBotError)
  })

  it('pollQrStatus GETs the live long-poll endpoint with the version header and normalizes status casing', async () => {
    const { fetchImpl, calls } = makeFetch((url) => {
      if (url.includes('/ilink/bot/get_qrcode_status?qrcode=')) {
        return { body: { status: 'CONFIRMED', bot_token: 'tk', ilink_user_id: 'u@im.wechat' } }
      }
      return { body: {} }
    })
    const client = new ClawBotClient({ baseUrl: 'https://gw.example', fetchImpl })
    const res = await client.pollQrStatus('tok')
    expect(res.status).toBe('confirmed')
    expect((res.raw as { bot_token?: string }).bot_token).toBe('tk')
    expect(calls[0]?.url).toBe('https://gw.example/ilink/bot/get_qrcode_status?qrcode=tok')
    expect(calls[0]?.init?.method).toBe('GET')
    const headers = new Headers(calls[0]?.init?.headers)
    expect(headers.get('iLink-App-ClientVersion')).toBe('1')
  })

  it('pollQrStatus maps network failures to wait (long-poll loop keeps going)', async () => {
    const { fetchImpl } = makeFetch(() => ({ status: 504, body: 'gateway timeout' }))
    const client = new ClawBotClient({ baseUrl: 'https://gw.example', fetchImpl })
    const res = await client.pollQrStatus('tok')
    expect(res.status).toBe('wait')
  })

  it('parseConfirmedCredentials extracts the grant and rejects shapeless payloads', () => {
    const client = new ClawBotClient()
    const creds = client.parseConfirmedCredentials({
      bot_token: 'tk',
      ilink_bot_id: 'b@im.bot',
      ilink_user_id: 'u@im.wechat',
      baseurl: 'https://other.example',
    })
    expect(creds).toEqual({
      botToken: 'tk',
      ilinkBotId: 'b@im.bot',
      ilinkUserId: 'u@im.wechat',
      baseUrl: 'https://other.example',
    })
    expect(() => client.parseConfirmedCredentials({})).toThrow(/bot_token/)
  })
})

describe('ClawBotClient — bot API', () => {
  const creds = { botToken: 'secret-token' }

  it('getUpdates sends the cursor and the bot auth headers', async () => {
    const { fetchImpl, calls } = makeFetch((url) => {
      if (url.endsWith('/ilink/bot/getupdates')) {
        return {
          body: {
            ret: 0,
            get_updates_buf: 'buf-2',
            msgs: [
              {
                message_id: 'm1',
                from_user_id: 'u@im.wechat',
                context_token: 'ctx-1',
                create_time: 1_700_000_000,
                item_list: [{ type: 1, text_item: { text: 'hello' } }],
              },
            ],
          },
        }
      }
      return { body: {} }
    })
    const client = new ClawBotClient({ baseUrl: 'https://gw.example', fetchImpl })
    const res = await client.getUpdates(creds, 'buf-1')
    expect(res.msgs).toHaveLength(1)
    expect(res.cursor).toBe('buf-2')
    expect(res.msgs[0]).toMatchObject({
      messageId: 'm1',
      senderId: 'u@im.wechat',
      text: 'hello',
      contextToken: 'ctx-1',
      timestamp: 1_700_000_000_000,
    })
    const headers = new Headers(calls[0]?.init?.headers)
    expect(headers.get('Authorization')).toBe('Bearer secret-token')
    expect(headers.get('AuthorizationType')).toBe('ilink_bot_token')
    const body = JSON.parse(String(calls[0]?.init?.body)) as { get_updates_buf: string }
    expect(body.get_updates_buf).toBe('buf-1')
  })


  it('getUpdates parses the quoted ref_msg id leniently (POO-513 U4)', async () => {
    const { fetchImpl } = makeFetch((url) => {
      if (url.endsWith('/ilink/bot/getupdates')) {
        return {
          body: {
            ret: 0,
            get_updates_buf: 'buf-q',
            msgs: [
              // Quoted: item_list[].ref_msg.message_item.msg_id present.
              {
                message_id: 'q1',
                from_user_id: 'u@im.wechat',
                context_token: 'ctx-q',
                create_time: 1_700_000_100,
                item_list: [
                  {
                    type: 1,
                    text_item: { text: '这条再展开下' },
                    ref_msg: { message_item: { msg_id: 'srv-quoted-9' } },
                  },
                ],
              },
              // Unquoted: no ref_msg at all — refMessageId stays absent.
              {
                message_id: 'p1',
                from_user_id: 'u@im.wechat',
                context_token: 'ctx-p',
                create_time: 1_700_000_200,
                item_list: [{ type: 1, text_item: { text: '不带引用' } }],
              },
              // Malformed ref_msg shapes degrade to absent, never fabricated.
              {
                message_id: 'm1',
                from_user_id: 'u@im.wechat',
                context_token: 'ctx-m',
                create_time: 1_700_000_300,
                item_list: [
                  { type: 1, text_item: { text: 'x' }, ref_msg: { message_item: {} } },
                  { type: 1, text_item: { text: 'y' }, ref_msg: 'not-an-object' },
                ],
              },
            ],
          },
        }
      }
      return { body: {} }
    })
    const client = new ClawBotClient({ baseUrl: 'https://gw.example', fetchImpl })
    const res = await client.getUpdates(creds, '')
    expect(res.msgs).toHaveLength(3)
    expect(res.msgs[0]).toMatchObject({ messageId: 'q1', refMessageId: 'srv-quoted-9' })
    expect(res.msgs[1]).toMatchObject({ messageId: 'p1' })
    expect('refMessageId' in res.msgs[1]!).toBe(false)
    expect(res.msgs[2]).toMatchObject({ messageId: 'm1' })
    expect('refMessageId' in res.msgs[2]!).toBe(false)
  })

  it('getUpdates parses voice transcripts and media placeholders', async () => {
    const { fetchImpl } = makeFetch(() => ({
      body: {
        ret: 0,
        get_updates_buf: '',
        msgs: [
          { message_id: 'v1', from_user_id: 'u@im.wechat', item_list: [{ type: 5, voice_item: { text: '语音转写' } }] },
          { message_id: 'p1', from_user_id: 'u@im.wechat', item_list: [{ type: 2 }] },
        ],
      },
    }))
    const client = new ClawBotClient({ baseUrl: 'https://gw.example', fetchImpl })
    const res = await client.getUpdates(creds, '')
    expect(res.msgs[0]?.text).toBe('语音转写')
    expect(res.msgs[1]?.text).toBe('[图片]')
  })

  it('getUpdates classifies auth-shaped ret as auth and other rets as network', async () => {
    const { fetchImpl } = makeFetch(() => ({ body: { ret: 401, errmsg: 'invalid token' } }))
    const client = new ClawBotClient({ baseUrl: 'https://gw.example', fetchImpl })
    try {
      await client.getUpdates(creds, '')
      throw new Error('should have thrown')
    } catch (err) {
      expect(err).toBeInstanceOf(ClawBotError)
      expect((err as ClawBotError).kind).toBe('auth')
    }

    const { fetchImpl: netFetch } = makeFetch(() => ({ body: { ret: 500, errmsg: 'server busy' } }))
    const netClient = new ClawBotClient({ baseUrl: 'https://gw.example', fetchImpl: netFetch })
    try {
      await netClient.getUpdates(creds, '')
      throw new Error('should have thrown')
    } catch (err) {
      expect((err as ClawBotError).kind).toBe('network')
    }
  })

  it('HTTP 401 maps to an auth error', async () => {
    const { fetchImpl } = makeFetch(() => ({ status: 401, body: { errmsg: 'unauthorized' } }))
    const client = new ClawBotClient({ baseUrl: 'https://gw.example', fetchImpl })
    try {
      await client.getUpdates(creds, '')
      throw new Error('should have thrown')
    } catch (err) {
      expect((err as ClawBotError).kind).toBe('auth')
      expect((err as ClawBotError).status).toBe(401)
    }
  })

  it('sendMessage puts the reply in msg envelope with context_token', async () => {
    const { fetchImpl, calls } = makeFetch(() => ({ body: { ret: 0, msg: { message_id: 'srv-9' } } }))
    const client = new ClawBotClient({ baseUrl: 'https://gw.example', fetchImpl })
    const res = await client.sendMessage(creds, {
      toUserId: 'u@im.wechat',
      text: '回复',
      contextToken: 'ctx-1',
      clientId: 'polo-abc',
    })
    expect(res.messageId).toBe('srv-9')
    expect(calls[0]?.url).toBe('https://gw.example/ilink/bot/sendmessage')
    const body = JSON.parse(String(calls[0]?.init?.body)) as {
      msg: { to_user_id: string; context_token: string; client_id: string; message_type: number; message_state: number; item_list: Array<{ type: number; text_item: { text: string } }> }
    }
    expect(body.msg.to_user_id).toBe('u@im.wechat')
    expect(body.msg.context_token).toBe('ctx-1')
    expect(body.msg.client_id).toBe('polo-abc')
    expect(body.msg.message_type).toBe(2)
    expect(body.msg.message_state).toBe(2)
    expect(body.msg.item_list[0]?.text_item?.text).toBe('回复')
  })

  it('sendmessage ret!==0 throws with the server errmsg', async () => {
    const { fetchImpl } = makeFetch(() => ({ body: { ret: 12, errmsg: 'context expired' } }))
    const client = new ClawBotClient({ baseUrl: 'https://gw.example', fetchImpl })
    try {
      await client.sendMessage(creds, { toUserId: 'u', text: 'x', contextToken: 'c', clientId: 'i' })
      throw new Error('should have thrown')
    } catch (err) {
      expect((err as ClawBotError).message).toContain('context expired')
    }
  })

  it('sendTyping posts the typing endpoint with the reply context', async () => {
    const { fetchImpl, calls } = makeFetch(() => ({ body: { ret: 0 } }))
    const client = new ClawBotClient({ baseUrl: 'https://gw.example', fetchImpl })
    await client.sendTyping(creds, { toUserId: 'u@im.wechat', contextToken: 'ctx-1' })
    expect(calls[0]?.url).toBe('https://gw.example/ilink/bot/sendtyping')
    const body = JSON.parse(String(calls[0]?.init?.body)) as { to_user_id: string; context_token: string }
    expect(body.to_user_id).toBe('u@im.wechat')
    expect(body.context_token).toBe('ctx-1')
  })
})

describe('ClawBotClient — misc', () => {
  it('isAbortError recognizes in-process aborts only', () => {
    const abort = Object.assign(new Error('aborted'), { name: 'AbortError' })
    expect(isAbortError(abort)).toBe(true)
    expect(isAbortError(new Error('x'))).toBe(false)
    expect(isAbortError(undefined)).toBe(false)
  })

  it('transport failures wrap into network errors', async () => {
    const fetchImpl: FetchLike = async () => {
      throw new Error('ECONNREFUSED')
    }
    const client = new ClawBotClient({ baseUrl: 'https://gw.example', fetchImpl })
    try {
      await client.fetchQr()
      throw new Error('should have thrown')
    } catch (err) {
      expect((err as ClawBotError).kind).toBe('network')
      expect((err as ClawBotError).message).toContain('ECONNREFUSED')
    }
  })
})
