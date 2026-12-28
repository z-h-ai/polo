/**
 * POO-486 U3 — WecomConnectorDriver unit tests (fake socket + HTTP doubles).
 *
 * 红线: the REAL wss://openws.work.weixin.qq.com channel and the REAL doc
 * MCP endpoint NEVER run here — every test drives a scripted FAKE socket
 * factory and a fetch double, so the subscribe handshake, the auth verdict,
 * the reconnect loop, the heartbeat and the MCP JSON-RPC surface are
 * exercised against deterministic doubles only. The real channel is
 * validated in the acceptance phase with live credentials.
 */

import { describe, expect, test } from 'bun:test'
import {
  WECOM_MSGID_DEDUPE_MAX,
  WECOM_RECONNECT_ATTEMPTS,
  WecomConnectorDriver,
  WecomMsgidDeduper,
  buildWecomAuthFrame,
  buildWecomPingFrame,
  buildWecomReqId,
  buildWecomRespondFrame,
  classifyWecomChannelClose,
  classifyWecomSubscribeRejection,
  isWecomAuthAccepted,
  isWecomAuthRejected,
  mcpToolsCall,
  mcpToolsList,
  parseWecomCredentialValue,
  parseWecomFrame,
  parseWecomInbound,
  setMcpHttpFetchForTests,
  type WecomSocket,
  wecomAckNoop,
  type WecomInboundMessage,
} from '../connectors/wecom-driver'

const CREDENTIALS = { botId: 'bot-1', secret: 'sec-1' }

/**
 * A scripted fake socket. The driver registers its callbacks right after the
 * factory returns (synchronously), so the TEST drives the lifecycle in
 * order: open() → the driver sends the auth frame → reply()/drop()/fail().
 */
class FakeSocket implements WecomSocket {
  readonly sent: string[] = []
  closed = false
  private openCb: (() => void) | null = null
  protected messageCb: ((data: string) => void) | null = null
  private errorCb: ((error: Error) => void) | null = null
  private closeCb: ((code: number, reason: string) => void) | null = null

  send(data: string): void {
    this.sent.push(data)
  }

  close(): void {
    this.closed = true
    this.closeCb?.(1000, 'closed')
  }

  onOpen(cb: () => void): void {
    this.openCb = cb
  }

  onMessage(cb: (data: string) => void): void {
    this.messageCb = cb
  }

  onError(cb: (error: Error) => void): void {
    this.errorCb = cb
  }

  onClose(cb: (code: number, reason: string) => void): void {
    this.closeCb = cb
  }

  /** Test drives: fire open (the driver then sends the auth frame). */
  open(): void {
    this.openCb?.()
  }

  /** Test drives: the server answers the auth frame with errcode 0. */
  acceptAuth(): void {
    const authFrame = JSON.parse(this.sent[0] ?? '{}') as { headers?: { req_id?: string } }
    this.messageCb?.(JSON.stringify({ headers: { req_id: authFrame.headers?.req_id }, errcode: 0, errmsg: 'ok' }))
  }

  /** Test drives: the server answers the auth frame with an error. */
  rejectAuth(errcode: number, errmsg: string): void {
    const authFrame = JSON.parse(this.sent[0] ?? '{}') as { headers?: { req_id?: string } }
    this.messageCb?.(JSON.stringify({ headers: { req_id: authFrame.headers?.req_id }, errcode, errmsg }))
  }

  /** Test drives: transport error. */
  fail(error: Error): void {
    this.errorCb?.(error)
  }

  /** Test drives: transport close WITHOUT calling the driver's close(). */
  drop(): void {
    this.closeCb?.(1006, 'abnormal')
  }
}

function authOk(reqIdPrefix: string): string {
  return JSON.stringify({ headers: { req_id: `${reqIdPrefix}_x` }, errcode: 0, errmsg: 'ok' })
}

// ---------------------------------------------------------------------------
// Frame protocol (the official aibot_subscribe shape)
// ---------------------------------------------------------------------------

describe('frame protocol', () => {
  test('auth frame carries cmd + req_id prefix + bot_id/secret', () => {
    const frame = JSON.parse(buildWecomAuthFrame('aibot_subscribe_1', CREDENTIALS)) as Record<string, unknown>
    expect(frame['cmd']).toBe('aibot_subscribe')
    const headers = frame['headers'] as Record<string, unknown>
    expect(String(headers['req_id'])).toContain('aibot_subscribe')
    const body = frame['body'] as Record<string, unknown>
    expect(body['bot_id']).toBe('bot-1')
    expect(body['secret']).toBe('sec-1')
  })

  test('ping frame carries the ping cmd', () => {
    const frame = JSON.parse(buildWecomPingFrame(buildWecomReqId('ping'))) as Record<string, unknown>
    expect(frame['cmd']).toBe('ping')
  })

  test('parseWecomFrame lifts cmd/reqId/errcode and tolerates control chars', () => {
    const frame = parseWecomFrame('{"cmd":"aibot_msg_callback","headers":{"req_id":"r1"},"body":{"x":1}}\u0002')
    expect(frame?.cmd).toBe('aibot_msg_callback')
    expect(frame?.reqId).toBe('r1')
    expect(frame?.errcode).toBeUndefined()
  })

  test('garbage degrades to null (never an auth verdict)', () => {
    expect(parseWecomFrame('not json')).toBeNull()
    expect(isWecomAuthAccepted(null)).toBe(false)
    expect(isWecomAuthRejected(null)).toBe(false)
  })

  test('auth verdict discriminates on the req_id prefix and errcode', () => {
    const accepted = parseWecomFrame(authOk('aibot_subscribe'))
    expect(isWecomAuthAccepted(accepted)).toBe(true)
    const rejected = parseWecomFrame('{"headers":{"req_id":"aibot_subscribe_x"},"errcode":40001,"errmsg":"bad secret"}')
    expect(isWecomAuthRejected(rejected)).toBe(true)
    // A message push (has cmd) is NEVER an auth verdict.
    const push = parseWecomFrame('{"cmd":"aibot_msg_callback","headers":{"req_id":"aibot_subscribe_x"},"errcode":0}')
    expect(isWecomAuthAccepted(push)).toBe(false)
    // A response without the subscribe prefix is not the auth answer.
    const ping = parseWecomFrame('{"headers":{"req_id":"ping_1_2"},"errcode":0}')
    expect(isWecomAuthAccepted(ping)).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Credential payload parsing
// ---------------------------------------------------------------------------

describe('parseWecomCredentialValue', () => {
  test('parses botId/secret (+ optional doc MCP URL)', () => {
    const parsed = parseWecomCredentialValue('{"botId":"b","secret":"s","docMcpUrl":"https://mcp"}')
    expect(parsed).toEqual({ botId: 'b', secret: 's', docMcpUrl: 'https://mcp' })
    expect(parseWecomCredentialValue('{"botId":"b","secret":"s"}')).toEqual({ botId: 'b', secret: 's' })
  })

  test('garbage / missing fields answer null (fail closed)', () => {
    expect(parseWecomCredentialValue('not json')).toBeNull()
    expect(parseWecomCredentialValue('{"botId":"","secret":"s"}')).toBeNull()
    expect(parseWecomCredentialValue('{"botId":"b"}')).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// One-shot credential handshake (the modal's Test gate)
// ---------------------------------------------------------------------------

describe('verifyCredentials (fake socket doubles)', () => {
  test('accepted handshake answers ok and closes the socket', async () => {
    const socket = new FakeSocket()
    const driver = new WecomConnectorDriver({ socketFactory: () => socket, wsUrl: 'wss://openws.fake', authTimeoutMs: 2_000 })
    const promise = driver.verifyCredentials(CREDENTIALS)
    // The driver registered its callbacks synchronously; drive the handshake.
    socket.open()
    expect(socket.sent.filter(data => data.includes('aibot_subscribe'))).toHaveLength(1)
    socket.acceptAuth()
    const result = await promise
    expect(result.ok).toBe(true)
    expect(socket.closed).toBe(true)
  })

  test('rejected handshake (errcode != 0) answers auth_failed with the message', async () => {
    const socket = new FakeSocket()
    const driver = new WecomConnectorDriver({ socketFactory: () => socket, wsUrl: 'wss://openws.fake', authTimeoutMs: 2_000 })
    const promise = driver.verifyCredentials(CREDENTIALS)
    socket.open()
    socket.rejectAuth(40001, 'bad secret')
    const result = await promise
    expect(result).toMatchObject({ ok: false, reason: 'auth_failed', message: 'bad secret' })
  })

  test('no answer within the window answers timeout', async () => {
    const socket = new FakeSocket()
    const driver = new WecomConnectorDriver({ socketFactory: () => socket, wsUrl: 'wss://openws.fake', authTimeoutMs: 80 })
    const promise = driver.verifyCredentials(CREDENTIALS)
    socket.open()
    const result = await promise
    expect(result).toMatchObject({ ok: false, reason: 'timeout' })
    expect(socket.closed).toBe(true)
  })

  test('a transport error before the verdict answers network_error', async () => {
    const socket = new FakeSocket()
    const driver = new WecomConnectorDriver({ socketFactory: () => socket, wsUrl: 'wss://openws.fake', authTimeoutMs: 2_000 })
    const promise = driver.verifyCredentials(CREDENTIALS)
    socket.open()
    socket.fail(new Error('ECONNREFUSED'))
    const result = await promise
    expect(result).toMatchObject({ ok: false, reason: 'network_error' })
  })

  test('a close before the verdict answers network_error (channel never came up)', async () => {
    const socket = new FakeSocket()
    const driver = new WecomConnectorDriver({ socketFactory: () => socket, wsUrl: 'wss://openws.fake', authTimeoutMs: 2_000 })
    const promise = driver.verifyCredentials(CREDENTIALS)
    socket.drop()
    const result = await promise
    expect(result).toMatchObject({ ok: false, reason: 'network_error' })
  })
})

// ---------------------------------------------------------------------------
// Persistent session (发起白名单 / reconnect / heartbeat)
// ---------------------------------------------------------------------------

describe('WecomConnectorDriver session (fake socket doubles)', () => {
  test('startConnect flips authenticated; the whitelist blocks a second session; cancel closes', async () => {
    const socket = new FakeSocket()
    const driver = new WecomConnectorDriver({ socketFactory: () => socket, wsUrl: 'wss://openws.fake', authTimeoutMs: 2_000 })
    let authenticated = 0
    const session = driver.startConnect('acc-1', 'space-1', CREDENTIALS, { onAuthenticated: () => { authenticated += 1 } })
    socket.open()
    socket.acceptAuth()
    const outcome = await session.done
    expect(`${outcome.outcome}:${'reason' in outcome ? outcome.reason : ''}`).toBe('connected:')
    expect(authenticated).toBe(1)
    expect(driver.hasActiveSession('acc-1', 'space-1')).toBe(true)
    // 发起白名单: one live session per instance.
    expect(() => driver.startConnect('acc-1', 'space-1', CREDENTIALS)).toThrow('CONNECT_SESSION_EXISTS')
    session.cancel()
    expect(socket.closed).toBe(true)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(driver.hasActiveSession('acc-1', 'space-1')).toBe(false)
  })

  test('auth failure settles failed auth_failed and releases the whitelist', async () => {
    const socket = new FakeSocket()
    const driver = new WecomConnectorDriver({ socketFactory: () => socket, wsUrl: 'wss://openws.fake', authTimeoutMs: 2_000 })
    const session = driver.startConnect('acc-2', 'space-2', CREDENTIALS)
    socket.open()
    socket.rejectAuth(40001, 'bad secret')
    const outcome = await session.done
    expect(outcome).toMatchObject({ outcome: 'failed', reason: 'auth_failed' })
    expect(driver.hasActiveSession('acc-2', 'space-2')).toBe(false)
  })

  test('a live drop reconnects (bounded); transient reconnect failures exhaust the budget → onDisconnected', async () => {
    const sockets: FakeSocket[] = []
    const driver = new WecomConnectorDriver({
      socketFactory: () => {
        const socket = new FakeSocket()
        sockets.push(socket)
        return socket
      },
      wsUrl: 'wss://openws.fake',
      authTimeoutMs: 80,
      heartbeatIntervalMs: 60_000,
      reconnectDelayMs: 20,
    })
    let disconnected = 0
    const session = driver.startConnect('acc-3', 'space-3', CREDENTIALS, {
      onDisconnected: () => {
        disconnected += 1
      },
    })
    // First connection: open + accept.
    sockets[0]!.open()
    sockets[0]!.acceptAuth()
    const outcome = await session.done
    expect(outcome.outcome).toBe('connected')

    // One live drop re-authenticates fine (the counter resets on success —
    // the SDK discipline: only a successful auth clears the counters).
    sockets[0]!.drop()
    await new Promise(resolve => setTimeout(resolve, 50))
    sockets[1]!.open()
    sockets[1]!.acceptAuth()
    await new Promise(resolve => setTimeout(resolve, 30))

    // The robot allows ONE connection platform-wide. Now every reconnect
    // attempt times out transiently (open but never answered) — after
    // WECOM_RECONNECT_ATTEMPTS the budget is spent and onDisconnected fires.
    for (let i = 0; i < WECOM_RECONNECT_ATTEMPTS; i++) {
      sockets[sockets.length - 1]!.drop()
      await new Promise(resolve => setTimeout(resolve, 60))
      sockets[sockets.length - 1]!.open()
    }
    await new Promise(resolve => setTimeout(resolve, 150))
    expect(disconnected).toBe(1)
    expect(driver.hasActiveSession('acc-3', 'space-3')).toBe(false)
    expect(sockets.length).toBeGreaterThanOrEqual(2 + WECOM_RECONNECT_ATTEMPTS)
  })
})

// ---------------------------------------------------------------------------
// QR pairing — the official「扫码接入智能机器人」open channel
// ---------------------------------------------------------------------------

describe('WecomConnectorDriver QR pairing (fetch double)', () => {
  function makeFetch(
    queryResults: Array<Record<string, unknown>>,
  ): { fetchImpl: (input: string, init?: RequestInit) => Promise<Response>; calls: Array<{ url: string; init?: RequestInit }> } {
    const calls: Array<{ url: string; init?: RequestInit }> = []
    let poll = 0
    const fetchImpl = async (input: string, init?: RequestInit) => {
      calls.push({ url: input, init })
      if (input.includes('/ai/qc/generate')) {
        return new Response(JSON.stringify({ data: { scode: 'SC-1', auth_url: 'https://work.weixin.qq.com/ai/qc/c?x' } }), { status: 200 })
      }
      if (input.includes('/ai/qc/query_result')) {
        const body = queryResults[Math.min(poll, queryResults.length - 1)]
        poll += 1
        return new Response(JSON.stringify(body), { status: 200 })
      }
      return new Response('no route', { status: 404 })
    }
    return { fetchImpl, calls }
  }

  test('mints the scode, opens the wizard page, and hands back BotID+Secret on success', async () => {
    const { fetchImpl, calls } = makeFetch([
      { data: { status: 'waiting' } },
      { data: { status: 'success', bot_info: { botid: 'bot-9', secret: 'sec-9' } } },
    ])
    const driver = new WecomConnectorDriver({ fetchImpl, now: () => Date.now() })
    const urls: string[] = []
    const session = driver.startQrPairing('acc-qr', 'space-qr', {
      onVerificationUrl: (url) => urls.push(url),
    })
    const outcome = await session.done
    expect(outcome.outcome).toBe('connected')
    if (outcome.outcome === 'connected') {
      expect(outcome.credentials).toEqual({ botId: 'bot-9', secret: 'sec-9' })
    }
    // The wizard page URL rode the hook (source + scode, verbatim Today shape).
    expect(urls).toEqual(['https://work.weixin.qq.com/ai/qc/gen?source=wecom_cli_external&scode=SC-1'])
    // Generate is anonymous + carries the wecom_cli_external source constant.
    expect(calls[0]?.url).toContain('https://work.weixin.qq.com/ai/qc/generate?source=wecom_cli_external')
  })

  test('maps a lapsed pairing window to an honest timeout failure', async () => {
    const driver = new WecomConnectorDriver({
      fetchImpl: async (input) => {
        if (input.includes('/ai/qc/generate')) {
          return new Response(JSON.stringify({ data: { scode: 'SC-T', auth_url: 'https://work.weixin.qq.com/ai/qc/c?x' } }), { status: 200 })
        }
        return new Response(JSON.stringify({ data: { status: 'waiting' } }), { status: 200 })
      },
      // Accelerated clock (1 real second = 1000 virtual seconds): the
      // 5-minute pairing window lapses in ~0.3 real seconds → honest
      // timeout without any real waiting.
      now: (() => {
        const t0 = Date.now()
        return () => t0 + (Date.now() - t0) * 1000
      })(),
    })
    const session = driver.startQrPairing('acc-qr-t', 'space-qr-t')
    const outcome = await session.done
    expect(outcome.outcome).toBe('failed')
    if (outcome.outcome === 'failed') expect(outcome.reason).toBe('timeout')
  })

  test('cancel settles the session immediately', async () => {
    const { fetchImpl } = makeFetch([{ data: { status: 'waiting' } }])
    const driver = new WecomConnectorDriver({ fetchImpl, now: () => Date.now() })
    const session = driver.startQrPairing('acc-qr-c', 'space-qr-c')
    session.cancel()
    const outcome = await session.done
    expect(outcome.outcome).toBe('cancelled')
  })

  // POO-577 U4-B/C-3 — the QR pairing's OWN signals for the close guard and
  // the「重新打开授权页」click: the wizard URL is exposed as soon as the page
  // opened, and the authorized signal stays false until the poll hands back
  // the credentials (it lands in the same instant as the settle, so from the
  // outside a live pairing reads "not yet" and a settled one is gone).
  test('关窗判定信号：向导页 URL 可读、等待期间未授权；凭据到手即结算', async () => {
    let releaseSuccess: (() => void) | null = null
    const successGate = new Promise<void>((resolve) => { releaseSuccess = resolve })
    let queryCalls = 0
    const fetchImpl = async (input: string) => {
      if (input.includes('/ai/qc/generate')) {
        return new Response(JSON.stringify({ data: { scode: 'SC-SIG', auth_url: 'https://work.weixin.qq.com/ai/qc/c?x' } }), { status: 200 })
      }
      queryCalls += 1
      if (queryCalls === 1) {
        await successGate
        return new Response(JSON.stringify({ data: { status: 'success', bot_info: { botid: 'bot-sig', secret: 'sec-sig' } } }), { status: 200 })
      }
      return new Response(JSON.stringify({ data: { status: 'waiting' } }), { status: 200 })
    }
    const driver = new WecomConnectorDriver({ fetchImpl, now: () => Date.now() })
    const session = driver.startQrPairing('acc-qr-sig', 'space-qr-sig')
    // Wait for the wizard URL to surface (step 2 runs after the scode mint).
    let urlSeen = false
    for (let i = 0; i < 100 && !urlSeen; i++) {
      urlSeen = driver.lastQrVerificationUrl('acc-qr-sig', 'space-qr-sig') !== null
      if (!urlSeen) await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(driver.lastQrVerificationUrl('acc-qr-sig', 'space-qr-sig')).toContain('scode=SC-SIG')
    // Still waiting on the phone-side grant: no credentials yet.
    expect(driver.isQrPairingAuthorized('acc-qr-sig', 'space-qr-sig')).toBe(false)
    releaseSuccess!()
    const outcome = await session.done
    expect(outcome.outcome).toBe('connected')
    if (outcome.outcome === 'connected') expect(outcome.credentials).toEqual({ botId: 'bot-sig', secret: 'sec-sig' })
  })
})

// ---------------------------------------------------------------------------
// The official doc-MCP client (streamableHTTP JSON-RPC)
// ---------------------------------------------------------------------------

describe('doc MCP client (fetch double)', () => {
  const ENDPOINT = 'https://mcp.fake/wecom'

  test('mcpToolsList walks initialize → initialized → tools/list (JSON form)', async () => {
    const calls: Array<{ method?: string; id?: number | string }> = []
    setMcpHttpFetchForTests(async (_url, init) => {
      const body = JSON.parse(init.body) as { method?: string; id?: number }
      calls.push({ method: body.method, id: body.id })
      if (body.method === 'initialize') {
        return { ok: true, status: 200, contentType: 'application/json', text: JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: {} } }) }
      }
      if (body.method === 'notifications/initialized') {
        return { ok: true, status: 202, contentType: 'application/json', text: '' }
      }
      if (body.method === 'tools/list') {
        return {
          ok: true,
          status: 200,
          contentType: 'application/json',
          text: JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'create_doc', description: '新建文档' }, { name: 'smartsheet_get_sheet' }, 'garbage'] } }),
        }
      }
      return { ok: false, status: 500, contentType: 'application/json', text: '{}' }
    })
    try {
      const result = await mcpToolsList(ENDPOINT, Date.now)
      expect(result.tools.map(tool => tool.name)).toEqual(['create_doc', 'smartsheet_get_sheet'])
      expect(result.tools[0]?.description).toBe('新建文档')
      // initialize first, the initialized notification (no id), then the list.
      expect(calls[0]?.method).toBe('initialize')
      expect(calls[1]?.method).toBe('notifications/initialized')
      expect(calls[1]?.id).toBeUndefined()
      expect(calls[2]?.method).toBe('tools/list')
    } finally {
      setMcpHttpFetchForTests(null)
    }
  })

  test('mcpToolsList reads the SSE form too', async () => {
    setMcpHttpFetchForTests(async (_url, init) => {
      const body = JSON.parse(init.body) as { method?: string; id?: number }
      if (body.method === 'initialize') {
        return { ok: true, status: 200, contentType: 'text/event-stream', text: 'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{}}\n\n' }
      }
      if (body.method === 'notifications/initialized') {
        return { ok: true, status: 202, contentType: 'text/event-stream', text: '' }
      }
      return {
        ok: true,
        status: 200,
        contentType: 'text/event-stream',
        text: 'event: message\ndata: {"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"create_doc"}]}}\n\n',
      }
    })
    try {
      const result = await mcpToolsList(ENDPOINT, Date.now)
      expect(result.tools.map(tool => tool.name)).toEqual(['create_doc'])
    } finally {
      setMcpHttpFetchForTests(null)
    }
  })

  test('mcpToolsCall returns the tool result and surfaces tool errors', async () => {
    setMcpHttpFetchForTests(async (_url, init) => {
      const body = JSON.parse(init.body) as { method?: string; id?: number }
      expect(body.method).toBe('tools/call')
      return {
        ok: true,
        status: 200,
        contentType: 'application/json',
        text: JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { content: [{ type: 'text', text: 'sheet content' }], isError: false },
        }),
      }
    })
    try {
      const result = await mcpToolsCall(ENDPOINT, 'smartsheet_get_sheet', { sheet_id: 's1' }, Date.now)
      expect(result.isError).toBe(false)
      expect(result.content).toEqual([{ type: 'text', text: 'sheet content' }])
    } finally {
      setMcpHttpFetchForTests(null)
    }
  })

  test('an unreachable endpoint fails closed (WECOM_DOC_MCP_UNREACHABLE)', async () => {
    setMcpHttpFetchForTests(async () => ({ ok: false, status: 502, contentType: 'application/json', text: '{}' }))
    try {
      await expect(mcpToolsList(ENDPOINT, Date.now)).rejects.toThrow('WECOM_DOC_MCP_UNREACHABLE')
    } finally {
      setMcpHttpFetchForTests(null)
    }
  })

  test('the driver refuses doc calls without a configured MCP URL', async () => {
    const driver = new WecomConnectorDriver({ socketFactory: () => new FakeSocket(), wsUrl: 'wss://openws.fake' })
    await expect(driver.listDocTools({ botId: 'b', secret: 's' })).rejects.toThrow('WECOM_DOC_MCP_NOT_CONFIGURED')
    await expect(driver.callDocTool({ botId: 'b', secret: 's' }, 'smartsheet_get_sheet', {})).rejects.toThrow('WECOM_DOC_MCP_NOT_CONFIGURED')
  })
})

// ---------------------------------------------------------------------------
// POO-516 V10 — inbound callbacks, respond frame, classification, dedupe
// ---------------------------------------------------------------------------

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const FIXTURE_DIR = join(import.meta.dir, 'fixtures', 'wecom')
function fixture(name: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(FIXTURE_DIR, name), 'utf-8')) as Record<string, unknown>
}
function fixtureFrame(name: string) {
  return parseWecomFrame(JSON.stringify(fixture(name)))
}

/** Extend FakeSocket: drive post-auth frames + answer/respond helpers. */
class V10FakeSocket extends FakeSocket {
  respondAnswer(reqId: string, errcode = 0, errmsg = 'ok'): void {
    this.messageCb?.(JSON.stringify({ headers: { req_id: reqId }, errcode, errmsg }))
  }

  /** Test drives: push ONE post-auth server frame into the consumer loop. */
  pushFrame(data: string): void {
    this.messageCb?.(data)
  }
}

describe('parseWecomInbound (POO-516 V10 fixtures)', () => {
  test('text callback maps the full frame: content verbatim, encrypted userid verbatim, response blob kept', () => {
    const msg = parseWecomInbound(fixtureFrame('aibot-msg-text.json'))
    expect(msg).not.toBeNull()
    expect(msg!.msgid).toBe('msg-text-0001')
    expect(msg!.kind).toBe('text')
    expect(msg!.chattype).toBe('single')
    expect(msg!.userId).toBe('ENCRYPTED::aW1hZ2luZQ==')
    expect(msg!.text).toBe('帮我看一下部署清单')
    // 原样回填: the response blob travels untouched.
    expect(msg!.response).toEqual({ rsp_data: 'keep-me', seq: 7 })
    expect(msg!.raw['msg_type']).toBe('text')
  })

  test('image/voice become [图片]/[语音] placeholders', () => {
    const image = parseWecomInbound(fixtureFrame('aibot-msg-image.json'))
    expect(image).toMatchObject({ msgid: 'msg-image-0002', kind: 'image', text: '[图片]', userId: 'ENCRYPTED::aW1hZ2luZQ==' })
    const voice = parseWecomInbound(fixtureFrame('aibot-msg-voice.json'))
    expect(voice).toMatchObject({ msgid: 'msg-voice-0003', kind: 'voice', text: '[语音]' })
  })

  test('group frames and unknown message types drop (群聊丢/未知类型丢)', () => {
    expect(parseWecomInbound(fixtureFrame('aibot-msg-group.json'))).toBeNull()
    expect(parseWecomInbound(fixtureFrame('aibot-msg-unknown-type.json'))).toBeNull()
  })

  test('non-callback cmds, missing fields and non-objects drop', () => {
    expect(parseWecomInbound(parseWecomFrame('{"headers":{"req_id":"aibot_subscribe_x"},"errcode":0}'))).toBeNull()
    expect(parseWecomInbound(parseWecomFrame('not json'))).toBeNull()
    expect(parseWecomInbound(null)).toBeNull()
    expect(parseWecomInbound(parseWecomFrame(JSON.stringify({
      cmd: 'aibot_msg_callback',
      body: { msgid: 'x', msg_type: 'text', chattype: 'single', from: { userid: 'u' }, text: { content: '   ' } },
    })))).toBeNull()
    expect(parseWecomInbound(parseWecomFrame(JSON.stringify({
      cmd: 'aibot_msg_callback',
      body: { msgid: 'x', msg_type: 'text', chattype: 'single', from: {}, text: { content: 'hi' } },
    })))).toBeNull()
  })
})

describe('WecomMsgidDeduper (按 msgid 去重)', () => {
  test('first admission wins; the retransmission drops', () => {
    const deduper = new WecomMsgidDeduper()
    expect(deduper.admit('m-1')).toBe(true)
    expect(deduper.admit('m-1')).toBe(false)
    expect(deduper.admit('m-2')).toBe(true)
    expect(deduper.admit('')).toBe(false)
  })

  test('the window is bounded (FIFO): the oldest id becomes admissible again', () => {
    const deduper = new WecomMsgidDeduper()
    for (let i = 0; i < WECOM_MSGID_DEDUPE_MAX; i += 1) {
      expect(deduper.admit(`m-${i}`)).toBe(true)
    }
    expect(deduper.admit('m-0')).toBe(false) // still inside the window
    expect(deduper.admit('m-new')).toBe(true) // evicts m-0
    expect(deduper.admit('m-0')).toBe(true) // now admissible again
  })
})

describe('buildWecomRespondFrame (回复帧初值, U0 钉定)', () => {
  test('cmd aibot_respond_msg + headers.req_id + body{msg_type:text,text,response 原样}', () => {
    const frame = JSON.parse(buildWecomRespondFrame('aibot_respond_msg_1', '这是 Polo 的回复', { rsp_data: 'keep-me' })) as Record<string, unknown>
    expect(frame['cmd']).toBe('aibot_respond_msg')
    expect((frame['headers'] as Record<string, unknown>)['req_id']).toBe('aibot_respond_msg_1')
    const body = frame['body'] as Record<string, unknown>
    expect(body['msg_type']).toBe('text')
    expect(body['text']).toBe('这是 Polo 的回复')
    expect(body['response']).toEqual({ rsp_data: 'keep-me' })
  })
})

describe('close/subscription classification (POO-495, U0 可校准常量)', () => {
  test('close codes: kicked set → kicked, everything else transient', () => {
    expect(classifyWecomChannelClose(4000)).toBe('kicked')
    expect(classifyWecomChannelClose(4001)).toBe('kicked')
    expect(classifyWecomChannelClose(1000)).toBe('transient')
    expect(classifyWecomChannelClose(1006)).toBe('transient')
    expect(classifyWecomChannelClose(9999)).toBe('transient')
  })

  test('subscribe rejections: 48001 → permission_denied, the rest transient', () => {
    expect(classifyWecomSubscribeRejection(48001)).toBe('permission_denied')
    expect(classifyWecomSubscribeRejection(40001)).toBe('transient')
    expect(classifyWecomSubscribeRejection(42)).toBe('transient')
  })

  test('the ACK default is an honest no-op', () => {
    expect(() => wecomAckNoop()).not.toThrow()
  })
})

describe('sendWecomResponse + inbound wiring (fake socket doubles)', () => {
  function connectWith(hooks: Parameters<WecomConnectorDriver['startConnect']>[3]): { driver: WecomConnectorDriver; socket: V10FakeSocket; session: ReturnType<WecomConnectorDriver['startConnect']> } {
    const socket = new V10FakeSocket()
    const driver = new WecomConnectorDriver({ socketFactory: () => socket, wsUrl: 'wss://openws.fake', authTimeoutMs: 2_000, respondTimeoutMs: 500 })
    const session = driver.startConnect('acc-v10', 'space-v10', CREDENTIALS, hooks)
    socket.open()
    socket.acceptAuth()
    return { driver, socket, session }
  }

  test('sendWecomResponse sends the respond frame and resolves ok on the errcode-0 answer', async () => {
    const { socket, session } = connectWith({})
    const pending = session.sendWecomResponse('这是 Polo 的回复', { rsp_data: 'echo-me' })
    // The reply frame went out over the SAME socket with a fresh req_id.
    const respondSent = socket.sent.filter(data => data.includes('aibot_respond_msg'))
    expect(respondSent).toHaveLength(1)
    const reqId = (JSON.parse(respondSent[0]!) as { headers: { req_id: string } }).headers.req_id
    socket.respondAnswer(reqId, 0)
    expect(await pending).toEqual({ ok: true })
  })

  test('a non-zero errcode answer answers ok:false with the errmsg', async () => {
    const { socket, session } = connectWith({})
    const pending = session.sendWecomResponse('回复', { rsp_data: 'echo' })
    const reqId = (JSON.parse(socket.sent[socket.sent.length - 1]!) as { headers: { req_id: string } }).headers.req_id
    socket.respondAnswer(reqId, 50001, 'respond refused')
    const result = await pending
    expect(result.ok).toBe(false)
    expect(result.errmsg).toBe('respond refused')
  })

  test('no answer within the budget answers timeout', async () => {
    const { session } = connectWith({})
    const result = await session.sendWecomResponse('回复', { rsp_data: 'echo' })
    expect(result).toEqual({ ok: false, error: 'timeout' })
  })

  test('a channel drop resolves the waiting reply as closed (never a fabricated ok)', async () => {
    const { socket, session } = connectWith({})
    const pending = session.sendWecomResponse('回复', { rsp_data: 'echo' })
    socket.drop()
    const result = await pending
    expect(result).toEqual({ ok: false, error: 'closed' })
  })

  test('deduped inbound callbacks fire onInbound + the ACK hook; retransmissions drop', async () => {
    const inbound: WecomInboundMessage[] = []
    let acks = 0
    const { socket } = connectWith({
      onInbound: (message) => { inbound.push(message) },
      onAck: () => { acks += 1 },
    })
    socket.pushFrame(JSON.stringify(fixture('aibot-msg-text.json')))
    socket.pushFrame(JSON.stringify(fixture('aibot-msg-text.json'))) // retransmission
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(inbound).toHaveLength(1)
    expect(inbound[0]!.text).toBe('帮我看一下部署清单')
    expect(acks).toBe(1)
  })

  test('a broken onInbound hook does not kill the consumer loop', async () => {
    const inbound: WecomInboundMessage[] = []
    const { socket } = connectWith({
      onInbound: () => { throw new Error('orchestrator down') },
      onAck: (message) => { inbound.push(message) },
    })
    socket.pushFrame(JSON.stringify(fixture('aibot-msg-text.json')))
    socket.pushFrame(JSON.stringify(fixture('aibot-msg-image.json')))
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(inbound).toHaveLength(2) // the ACK still ran for both
  })

  test('with no ACK hook the default no-op runs silently', async () => {
    const inbound: WecomInboundMessage[] = []
    const { socket } = connectWith({ onInbound: (message) => { inbound.push(message) } })
    socket.pushFrame(JSON.stringify(fixture('aibot-msg-text.json')))
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(inbound).toHaveLength(1)
  })
})