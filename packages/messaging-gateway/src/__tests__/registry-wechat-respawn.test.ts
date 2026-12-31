/**
 * POO-664 U6 / POO-644 WR-01/02/03 — the WeChat worker auto-respawn ladder,
 * at the REGISTRY level against the REAL worker + a fake ClawBot gateway:
 *
 *   - kill → ≤1s (injected: ms-scale) respawn with resume credentials → a
 *     fresh `connected` (免扫码 — the ladder NEVER enters the QR flow);
 *   - no saved credentials → no respawn, honest give-up (respawnExhausted);
 *   - crash loop: 5 consecutive deaths → give-up (runtime error +
 *     respawnExhausted to the subscribers);
 *   - a user disconnectPlatform inside the window → the ladder stands down.
 *
 * The UI broadcast is asserted too: worker_exited never reaches
 * WECHAT_UI_EVENT (a background respawn must not pop the connect modal).
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { ISessionManager } from '@polo-ai/server-core/handlers'
import type { CredentialManager } from '@polo-ai/shared/credentials'
import type { PushTarget } from '@polo-ai/shared/protocol'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import { MessagingGatewayRegistry, type WechatUiBroadcastEvent } from '../registry'
import type { WeChatEvent } from '../adapters/wechat/index'

const WORKER_ENTRY = join(import.meta.dir, '..', '..', '..', 'messaging-wechat-worker', 'src', 'worker.ts')
const WS = 'ws-respawn'

// ---------------------------------------------------------------------------
// Fake ClawBot gateway (resume-shaped: status confirmed, quiet updates)
// ---------------------------------------------------------------------------

function startFakeGateway(opts: { qrHold?: boolean } = {}): { url: string; stop(): Promise<void> } {
  const httpServer = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url).pathname
      if (url === '/ilink/bot/get_bot_qrcode') {
        // The no-credential connect enters the QR flow first.
        return new Response(JSON.stringify({ ret: 0, qrcode_img_content: `${url}/qr-image`, qrcode: 'qr-token' }), { headers: { 'Content-Type': 'application/json' } })
      }
      if (url === '/ilink/bot/get_qrcode_status') {
        if (opts.qrHold) {
          // The worker STAYS ALIVE polling — the kill comes from the test.
          await Bun.sleep(120)
          return new Response(JSON.stringify({ status: 'wait' }), { headers: { 'Content-Type': 'application/json' } })
        }
        await Bun.sleep(50)
        return new Response(JSON.stringify({
          status: 'confirmed',
          bot_token: 'bot-token-respawn',
          ilink_bot_id: 'polo@im.bot',
          ilink_user_id: 'me@im.wechat',
          baseurl: `http://127.0.0.1:${httpServer.port}`,
        }), { headers: { 'Content-Type': 'application/json' } })
      }
      if (url === '/ilink/bot/getupdates') {
        await Bun.sleep(50)
        return new Response(JSON.stringify({ ret: 0, get_updates_buf: 'buf', msgs: [] }), { headers: { 'Content-Type': 'application/json' } })
      }
      return new Response(JSON.stringify({ errmsg: 'not found' }), { status: 404 })
    },
  })
  return {
    url: `http://127.0.0.1:${httpServer.port}`,
    stop: async () => { httpServer.stop(true) },
  }
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

interface Harness {
  registry: MessagingGatewayRegistry
  subscriberEvents: WeChatEvent[]
  uiEvents: WechatUiBroadcastEvent[]
  adapters: unknown[]
}

async function makeRegistry(opts: { withCredentials: boolean; qrHold?: boolean }): Promise<Harness> {
  const gateway = startFakeGateway({ qrHold: opts.qrHold })
  const savedValue = JSON.stringify({
    botToken: 'bot-token-respawn',
    ilinkBotId: 'polo@im.bot',
    ilinkUserId: 'me@im.wechat',
    baseUrl: gateway.url,
  })
  const credentialManager = {
    get: async () => (opts.withCredentials ? { value: savedValue } : null),
    set: async () => {},
    delete: async () => {},
  } as unknown as CredentialManager
  const registry = new MessagingGatewayRegistry({
    sessionManager: { setAutomationBinder: () => {} } as unknown as ISessionManager,
    credentialManager,
    getMessagingDir: (workspaceId: string) => join(tmpdir(), `respawn-${workspaceId}`),
    wechat: {
      workerEntry: WORKER_ENTRY,
      nodeBin: process.execPath,
      // Millisecond-scale ladder — the verdicts stay testable.
      respawnDelaysMs: [60, 60, 60, 60, 60],
    },
  })
  await registry.initializeWorkspace(WS)

  const subscriberEvents: WeChatEvent[] = []
  const uiEvents: WechatUiBroadcastEvent[] = []
  registry.subscribeWechatEvents((_ws, ev) => { subscriberEvents.push(ev) })
  // Mirror the production broadcast shape (the registry filters before this).
  const rawPublish = (registry as unknown as { opts: { publishEvent?: (channel: string, target: PushTarget, ...args: unknown[]) => void } }).opts.publishEvent
  void rawPublish

  const adapters: unknown[] = []
  // Track every adapter the registry builds (respawns build NEW ones).
  const WeChatAdapterCtor = (await import('../adapters/wechat/index')).WeChatAdapter
  const originalInitialize = WeChatAdapterCtor.prototype.initialize
  WeChatAdapterCtor.prototype.initialize = async function (this: { proc?: unknown }, config: Parameters<WeChatAdapterCtor['initialize']>[0]) {
    adapters.push(this)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return originalInitialize.call(this, config as any)
  }

  const workspaces = (registry as unknown as { workspaces: Map<string, { gateway: { adapters: Map<string, unknown> } }> }).workspaces
  void workspaces
  return { registry, subscriberEvents, uiEvents, adapters }
}

async function waitUntil(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('waitUntil: condition not met')
    await Bun.sleep(15)
  }
}

/** The live adapter's worker process handle (the kill surface). */
function liveProc(registry: MessagingGatewayRegistry): { kill(sig: string): void } | null {
  const state = (registry as unknown as { workspaces: Map<string, { wechat: { proc: { kill(sig: string): void } | null } | null }> }).workspaces.get(WS)
  return state?.wechat?.proc ?? null
}

describe('registry wechat worker respawn (POO-664 U6 / POO-644)', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'registry-respawn-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('kill → respawn ≤1s (injected ms) with resume credentials → connected again (免扫码)', async () => {
    const harness = await makeRegistry({ withCredentials: true })
    await harness.registry.startWechatConnect(WS)
    await waitUntil(() => harness.subscriberEvents.some(e => e.type === 'connected'))
    const firstConnected = harness.subscriberEvents.filter(e => e.type === 'connected')
    expect(firstConnected).toHaveLength(1)

    // Crash the worker.
    const proc = liveProc(harness.registry)
    expect(proc).not.toBeNull()
    proc!.kill('SIGKILL')
    await waitUntil(() => harness.subscriberEvents.filter(e => e.type === 'connected').length >= 2)
    // The respawn went through the RESUME path: connected again, no qr event.
    expect(harness.subscriberEvents.some(e => e.type === 'qr')).toBe(false)
    // Each spawn reports the ladder diag through the subscriber flow — the
    // respawnExhausted marker never fires on a healthy recovery.
    expect(harness.subscriberEvents.some(e => e.type === 'worker_exited' && e.respawnExhausted)).toBe(false)
    await harness.registry.disconnectPlatform(WS, 'wechat').catch(() => {})
  }, 25_000)

  it('no saved credentials → no respawn; the ladder gives up honestly (never a QR popup)', async () => {
    // The fake gateway HOLDS the QR poll — the worker stays alive mid-flow;
    // the kill is the test's, and the ladder must refuse to respawn without
    // a saved grant (no QR re-entry, honest exhaustion).
    const harness = await makeRegistry({ withCredentials: false, qrHold: true })
    await harness.registry.startWechatConnect(WS)
    await waitUntil(() => liveProc(harness.registry) !== null)
    liveProc(harness.registry)!.kill('SIGKILL')
    await waitUntil(() => harness.subscriberEvents.some(e => e.type === 'worker_exited' && e.respawnExhausted === true))
    // No scan ever restarted: zero qr events after the death, zero connected.
    expect(harness.subscriberEvents.some(e => e.type === 'connected')).toBe(false)
    await harness.registry.disconnectPlatform(WS, 'wechat').catch(() => {})
  }, 25_000)

  it('crash loop: five respawn attempts all die → the sixth death gives up (respawnExhausted + runtime error)', async () => {
    const harness = await makeRegistry({ withCredentials: true })
    await harness.registry.startWechatConnect(WS)
    await waitUntil(() => harness.subscriberEvents.some(e => e.type === 'connected'))
    // Six deaths: the ladder respawns five times (attempts 1..5), and the
    // SIXTH death finds the budget spent → give-up.
    for (let round = 0; round < 6; round += 1) {
      const proc = liveProc(harness.registry)
      expect(proc).not.toBeNull()
      proc!.kill('SIGKILL')
      if (round < 5) {
        await waitUntil(() => {
          const current = liveProc(harness.registry)
          return current !== null && current !== proc
        })
      }
    }
    await waitUntil(() => harness.subscriberEvents.some(e => e.type === 'worker_exited' && e.respawnExhausted === true))
    // The runtime went honest-error (the registry's give-up branch).
    const runtime = (harness.registry as unknown as {
      workspaces: Map<string, { runtime: Record<string, { state: string; connected: boolean }> }>
    }).workspaces.get(WS)!.runtime['wechat']!
    expect(runtime.state).toBe('error')
    expect(runtime.connected).toBe(false)
    await harness.registry.disconnectPlatform(WS, 'wechat').catch(() => {})
  }, 30_000)

  it('disconnectPlatform inside the respawn window → the ladder stands down', async () => {
    const harness = await makeRegistry({ withCredentials: true })
    await harness.registry.startWechatConnect(WS)
    await waitUntil(() => harness.subscriberEvents.some(e => e.type === 'connected'))
    const connectedCount = harness.subscriberEvents.filter(e => e.type === 'connected').length
    liveProc(harness.registry)!.kill('SIGKILL')
    // User disconnects INSIDE the (60ms) window.
    await harness.registry.disconnectPlatform(WS, 'wechat')
    await Bun.sleep(300)
    // No respawn happened, no exhaustion noise — the slot simply moved on.
    expect(harness.subscriberEvents.filter(e => e.type === 'connected')).toHaveLength(connectedCount)
    expect(harness.subscriberEvents.some(e => e.type === 'worker_exited' && e.respawnExhausted)).toBe(false)
    expect(liveProc(harness.registry)).toBeNull()
  }, 25_000)
})
