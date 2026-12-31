/**
 * WeChatAdapter ↔ real worker ↔ fake ClawBot HTTP server.
 *
 * Spawns the ACTUAL worker (packages/messaging-wechat-worker/src/worker.ts,
 * run by the test runtime binary) against a local fake iLink gateway and
 * drives the whole channel over the NDJSON pipe:
 *   1. QR pairing flow — fetch → status long-poll (scaned → confirmed)
 *   2. confirmed → adapter `connected` with the pairing grant
 *   3. getupdates inbound message → adapter onMessage callback, and the
 *      reply context token is remembered
 *   4. sendText → fake server sees the reply WITH context_token
 *   5. sendTyping → fake server sees the typing endpoint
 *   6. sendText with no reply context → honest failure
 *   7. destroy() → worker exits, pending sends drain
 * No real network — every request lands on the local fake server.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { IncomingMessage } from '../types'
import { WeChatAdapter, type WeChatEvent } from '../adapters/wechat/index'

const WORKER_ENTRY = join(import.meta.dir, '..', '..', '..', 'messaging-wechat-worker', 'src', 'worker.ts')

// ---------------------------------------------------------------------------
// Fake iLink gateway
// ---------------------------------------------------------------------------

interface FakeServer {
  port: number
  url: string
  stop(): Promise<void>
  /** Mutable script for the pairing status endpoint (consumed in order). */
  statusScript: Array<Record<string, unknown>>
  /** Requests the worker made, in order. */
  requests: Array<{ url: string; body: unknown; auth?: string }>
  /** Message page served for the next getupdates call. */
  updatesQueue: Array<Array<Record<string, unknown>>>
}

function startFakeGateway(): FakeServer {
  const server: FakeServer = {
    port: 0,
    url: '',
    statusScript: [],
    requests: [],
    updatesQueue: [],
    stop: async () => {},
  }

  const respond = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    })

  const httpServer = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url).pathname
      let body: unknown = undefined
      try {
        body = await request.json()
      } catch {
        body = undefined
      }
      server.requests.push({ url, body, auth: request.headers.get('Authorization') ?? undefined })

      if (url === '/ilink/bot/get_bot_qrcode') {
        // Real iLink contract (clawbot.ts): `qrcode_img_content` is the URL
        // CONTENT to encode into a QR, `qrcode` is the long-poll token.
        return respond({ ret: 0, qrcode_img_content: `${server.url}/qr-image`, qrcode: 'qr-token-1' })
      }
      if (url === '/ilink/bot/get_qrcode_status') {
        const next = server.statusScript.shift()
        if (!next) {
          // Long-poll hold — the worker keeps polling while we drive the test.
          await Bun.sleep(100)
          return respond({ status: 'wait' })
        }
        return respond(next)
      }
      if (url === '/ilink/bot/getupdates') {
        // Small hold so the long-poll loop doesn't spin hot during tests.
        await Bun.sleep(30)
        const msgs = server.updatesQueue.shift() ?? []
        return respond({ ret: 0, get_updates_buf: `buf-${server.updatesQueue.length}`, msgs })
      }
      if (url === '/ilink/bot/sendmessage') {
        return respond({ ret: 0, msg: { message_id: 'srv-msg-1' } })
      }
      if (url === '/ilink/bot/sendtyping') {
        return respond({ ret: 0 })
      }
      return respond({ errmsg: 'not found' }, 404)
    },
  })

  server.port = httpServer.port ?? 0
  server.url = `http://127.0.0.1:${server.port}`
  server.stop = async () => {
    httpServer.stop(true)
  }
  return server
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

function waitForEvent(adapter: WeChatAdapter, type: WeChatEvent['type'], timeoutMs = 5_000): Promise<WeChatEvent> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      off()
      reject(new Error(`timed out waiting for ${type} event`))
    }, timeoutMs)
    const off = adapter.onEvent((ev) => {
      if (ev.type !== type) return
      clearTimeout(timer)
      off()
      resolve(ev)
    })
  })
}

describe('WeChatAdapter × worker (fake gateway)', () => {
  let gateway: FakeServer
  let authDir: string

  beforeEach(() => {
    gateway = startFakeGateway()
    authDir = mkdtempSync(join(tmpdir(), 'wechat-adapter-'))
  })

  afterEach(async () => {
    await gateway.stop()
    rmSync(authDir, { recursive: true, force: true })
  })

  it('drives QR pairing → confirmed → inbound → context-bound reply → typing → shutdown', async () => {
    const adapter = new WeChatAdapter()
    const incoming: IncomingMessage[] = []
    adapter.onMessage(async (msg) => {
      incoming.push(msg)
    })

    // Script: first status poll says scanned, the second confirms.
    gateway.statusScript.push({ status: 'scaned' })
    gateway.statusScript.push({
      status: 'confirmed',
      bot_token: 'bot-token-1',
      ilink_bot_id: 'polo@im.bot',
      ilink_user_id: 'me@im.wechat',
      baseurl: gateway.url,
    })
    // One inbound message with a reply context, then quiet pages.
    gateway.updatesQueue.push([
      {
        message_id: 'in-1',
        from_user_id: 'user-1@im.wechat',
        context_token: 'ctx-1',
        create_time: 1_700_000_000,
        item_list: [{ type: 1, text_item: { text: '你好 Polo' } }],
      },
    ])

    await adapter.initialize({
      workerEntry: WORKER_ENTRY,
      nodeBin: process.execPath,
      baseUrl: gateway.url,
      authStateDir: authDir,
      sendTimeoutMs: 3_000,
    })

    const qrPromise = waitForEvent(adapter, 'qr')
    const scanedPromise = waitForEvent(adapter, 'qr_status')
    const connectedPromise = waitForEvent(adapter, 'connected')
    const qr = (await qrPromise) as Extract<WeChatEvent, { type: 'qr' }>
    const scaned = (await scanedPromise) as Extract<WeChatEvent, { type: 'qr_status' }>
    const connected = (await connectedPromise) as Extract<WeChatEvent, { type: 'connected' }>

    expect(qr.qrcodeUrl).toBe(`${gateway.url}/qr-image`)
    expect(qr.qrcode).toBe('qr-token-1')
    expect(scaned.status).toBe('scaned')
    expect(adapter.isConnected()).toBe(true)
    expect(connected.credentials).toMatchObject({
      botToken: 'bot-token-1',
      ilinkBotId: 'polo@im.bot',
      ilinkUserId: 'me@im.wechat',
    })

    // Inbound flows to the registered callback.
    while (incoming.length === 0) {
      await Bun.sleep(20)
    }
    expect(incoming[0]).toMatchObject({
      platform: 'wechat',
      channelId: 'user-1@im.wechat',
      messageId: 'in-1',
      senderId: 'user-1@im.wechat',
      text: '你好 Polo',
    })

    // Reply rides the remembered context_token.
    const sent = await adapter.sendText('user-1@im.wechat', '你好！')
    expect(sent).toMatchObject({ platform: 'wechat', channelId: 'user-1@im.wechat', messageId: 'srv-msg-1' })
    const sendReq = gateway.requests.find((r) => r.url.endsWith('/ilink/bot/sendmessage'))
    expect(sendReq).toBeDefined()
    expect(sendReq?.auth).toBe('Bearer bot-token-1')
    const sendBody = sendReq?.body as {
      msg: { to_user_id: string; context_token: string; item_list: Array<{ text_item: { text: string } }> }
    }
    expect(sendBody.msg.to_user_id).toBe('user-1@im.wechat')
    expect(sendBody.msg.context_token).toBe('ctx-1')
    expect(sendBody.msg.item_list[0]?.text_item?.text).toBe('你好！')

    // Typing hits its endpoint with the same context.
    await adapter.sendTyping('user-1@im.wechat')
    await Bun.sleep(50)
    const typingReq = gateway.requests.find((r) => r.url.endsWith('/ilink/bot/sendtyping'))
    expect(typingReq).toBeDefined()
    expect((typingReq?.body as { context_token: string }).context_token).toBe('ctx-1')

    // Destroy: the worker exits, the adapter drains and disconnects.
    await adapter.destroy()
    expect(adapter.isConnected()).toBe(false)

    // Clean shutdown lands as an ordinary request log entry; assert the
    // pairing requests used the documented endpoints.
    const fetchQrReq = gateway.requests.find((r) => r.url.endsWith('/ilink/bot/get_bot_qrcode') && !r.url.includes('status'))
    expect(fetchQrReq).toBeDefined()
  }, 20_000)


  it('maps the quoted ref_msg id to IncomingMessage.replyToMessageId (POO-513 U4)', () => {
    // Unit-level mapping check: feed the adapter the worker wire events
    // directly (onWorkerEvent) instead of spawning the worker — the full
    // pairing fixture in this file predates the iLink endpoint migration
    // (75a4ce240) and is a recorded pre-existing red; the MAPPING under
    // test here is pure translation, no transport involved.
    const adapter = new WeChatAdapter()
    const incoming: IncomingMessage[] = []
    adapter.onMessage(async (msg) => { incoming.push(msg) })

    const emitWorkerEvent = (adapter: WeChatAdapter, ev: unknown): void => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (adapter as any).onWorkerEvent(ev)
    }

    emitWorkerEvent(adapter, {
      type: 'incoming',
      channelId: 'user-1@im.wechat',
      messageId: 'in-q',
      senderId: 'user-1@im.wechat',
      senderName: 'User',
      text: '这条再展开下',
      timestamp: 1_700_000_100,
      refMessageId: 'srv-quoted-9',
    })
    emitWorkerEvent(adapter, {
      type: 'incoming',
      channelId: 'user-1@im.wechat',
      messageId: 'in-plain',
      senderId: 'user-1@im.wechat',
      text: '不带引用',
      timestamp: 1_700_000_200,
    })

    expect(incoming).toHaveLength(2)
    expect(incoming[0]).toMatchObject({
      platform: 'wechat',
      channelId: 'user-1@im.wechat',
      messageId: 'in-q',
      replyToMessageId: 'srv-quoted-9',
    })
    // No quote → no replyToMessageId (key absent, not null/empty).
    expect(incoming[1]).toMatchObject({ messageId: 'in-plain' })
    expect('replyToMessageId' in incoming[1]!).toBe(false)
  })

  it('fails a reply honestly when no reply context exists yet', async () => {
    const adapter = new WeChatAdapter()
    gateway.statusScript.push({
      status: 'confirmed',
      bot_token: 'bot-token-2',
      ilink_bot_id: 'polo@im.bot',
      ilink_user_id: 'me@im.wechat',
      baseurl: gateway.url,
    })

    await adapter.initialize({
      workerEntry: WORKER_ENTRY,
      nodeBin: process.execPath,
      baseUrl: gateway.url,
      authStateDir: authDir,
      sendTimeoutMs: 3_000,
    })
    await waitForEvent(adapter, 'connected')

    // No inbound message ever arrived — the worker has no context_token.
    let caught: unknown = null
    try {
      await adapter.sendText('stranger@im.wechat', 'early message')
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(Error)
    expect((caught as Error).message).toContain('NO_REPLY_CONTEXT')
    // The worker must NOT have called sendmessage for the failed send.
    expect(gateway.requests.some((r) => r.url.endsWith('/ilink/bot/sendmessage'))).toBe(false)

    await adapter.destroy()
  }, 20_000)

  it('reports adapter capabilities and unsupported operations honestly', () => {
    const adapter = new WeChatAdapter()
    expect(adapter.platform).toBe('wechat')
    expect(adapter.capabilities.messageEditing).toBe(false)
    expect(adapter.capabilities.inlineButtons).toBe(false)
    expect(adapter.isConnected()).toBe(false)
    expect(adapter.editMessage('c', 'm', 'x')).rejects.toThrow(/edit not supported/i)
    expect(adapter.sendFile('c', Buffer.from('x'), 'f.txt')).rejects.toThrow(/file send not supported/i)
  })

  // ---------------------------------------------------------------------------
  // POO-664 U4/U6
  // ---------------------------------------------------------------------------

  it('POO-664 U6: a SIGKILLed worker fires worker_exited (BEFORE the error event)', async () => {
    const adapter = new WeChatAdapter()
    gateway.statusScript.push({
      status: 'confirmed',
      bot_token: 'bot-token-kill',
      ilink_bot_id: 'polo@im.bot',
      ilink_user_id: 'me@im.wechat',
      baseurl: gateway.url,
    })
    await adapter.initialize({
      workerEntry: WORKER_ENTRY,
      nodeBin: process.execPath,
      baseUrl: gateway.url,
      authStateDir: authDir,
      sendTimeoutMs: 3_000,
    })
    await waitForEvent(adapter, 'connected')

    const events: WeChatEvent[] = []
    adapter.onEvent((ev) => { events.push(ev) })
    // Kill the worker the way a crash would.
    const proc = (adapter as unknown as { proc: { kill(sig: string): void } | null }).proc
    expect(proc).not.toBeNull()
    proc!.kill('SIGKILL')
    const exited = await waitForEvent(adapter, 'worker_exited')
    expect(exited).toMatchObject({ type: 'worker_exited' })
    // The exit sequence: worker_exited first, then the follow-up error.
    const kinds = events.map(e => e.type)
    expect(kinds.indexOf('worker_exited')).toBeGreaterThanOrEqual(0)
    if (kinds.includes('error')) {
      expect(kinds.indexOf('worker_exited')).toBeLessThan(kinds.indexOf('error'))
    }
    expect(adapter.isConnected()).toBe(false)
    // Cleanup: the proc is already null — destroy is a no-op.
    await adapter.destroy()
  }, 20_000)

  it('POO-664 U6: an orderly destroy() never fires worker_exited (易错 ⑤)', async () => {
    const adapter = new WeChatAdapter()
    gateway.statusScript.push({
      status: 'confirmed',
      bot_token: 'bot-token-destroy',
      ilink_bot_id: 'polo@im.bot',
      ilink_user_id: 'me@im.wechat',
      baseurl: gateway.url,
    })
    await adapter.initialize({
      workerEntry: WORKER_ENTRY,
      nodeBin: process.execPath,
      baseUrl: gateway.url,
      authStateDir: authDir,
      sendTimeoutMs: 3_000,
    })
    await waitForEvent(adapter, 'connected')
    const events: WeChatEvent[] = []
    adapter.onEvent((ev) => { events.push(ev) })
    await adapter.destroy()
    await Bun.sleep(120)
    expect(events.some(e => e.type === 'worker_exited')).toBe(false)
  }, 20_000)

  it('POO-664 U4: start typing loops immediately + refresh; finish clears; worker errors stop the loops', async () => {
    const adapter = new WeChatAdapter()
    gateway.statusScript.push({
      status: 'confirmed',
      bot_token: 'bot-token-typing',
      ilink_bot_id: 'polo@im.bot',
      ilink_user_id: 'me@im.wechat',
      baseurl: gateway.url,
    })
    await adapter.initialize({
      workerEntry: WORKER_ENTRY,
      nodeBin: process.execPath,
      baseUrl: gateway.url,
      authStateDir: authDir,
      sendTimeoutMs: 3_000,
      typingIntervalMs: 120,
    })
    await waitForEvent(adapter, 'connected')

    const typingCount = (): number =>
      gateway.requests.filter(r => r.url.endsWith('/ilink/bot/sendtyping')).length
    // The worker needs a reply CONTEXT before sendtyping does anything —
    // feed one inbound message and let the long-poll pick it up.
    gateway.updatesQueue.push([
      {
        message_id: 'in-typing',
        from_user_id: 'user-1@im.wechat',
        context_token: 'ctx-typing',
        create_time: 1_700_000_000,
        item_list: [{ type: 1, text_item: { text: '开始吧' } }],
      },
    ])
    await Bun.sleep(150)
    await adapter.processingFeedback.start([{ channelId: 'user-1@im.wechat', messageId: 'om-1' }])
    // The immediate send, plus at least one refresh inside the shrunken cadence.
    await Bun.sleep(320)
    expect(typingCount()).toBeGreaterThanOrEqual(2)
    // finish clears the loop — the count stabilizes.
    await adapter.processingFeedback.finish([{ channelId: 'user-1@im.wechat', messageId: 'om-1' }], { kind: 'succeeded' })
    const settled = typingCount()
    await Bun.sleep(300)
    expect(typingCount()).toBe(settled)
    await adapter.destroy()
  }, 20_000)
})
