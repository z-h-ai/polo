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
  WECOM_RECONNECT_ATTEMPTS,
  WecomConnectorDriver,
  buildWecomAuthFrame,
  buildWecomPingFrame,
  buildWecomReqId,
  isWecomAuthAccepted,
  isWecomAuthRejected,
  mcpToolsCall,
  mcpToolsList,
  parseWecomCredentialValue,
  parseWecomFrame,
  setMcpHttpFetchForTests,
  type WecomSocket,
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
  private messageCb: ((data: string) => void) | null = null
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
