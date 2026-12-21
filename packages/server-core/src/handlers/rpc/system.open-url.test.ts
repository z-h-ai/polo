import { describe, expect, it } from 'bun:test'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import { CLIENT_OPEN_EXTERNAL } from '@polo-ai/server-core/transport'
import type { RpcServer, HandlerFn, RequestContext } from '@polo-ai/server-core/transport'
import type { HandlerDeps } from '../handler-deps'
import { registerSystemCoreHandlers } from './system'

function createTestHarness(overrides?: { workspaceId?: string | null }) {
  const handlers = new Map<string, HandlerFn>()
  const invokeClientCalls: Array<{ clientId: string; channel: string; args: any[] }> = []
  const pushCalls: Array<{ channel: string; target: any; args: any[] }> = []
  const logInfos: unknown[][] = []

  const server: RpcServer = {
    handle(channel, handler) {
      handlers.set(channel, handler as HandlerFn)
    },
    push(channel, target, ...args) {
      pushCalls.push({ channel, target, args })
    },
    async invokeClient(clientId, channel, ...args) {
      invokeClientCalls.push({ clientId, channel, args })
      return undefined
    },
    hasClientCapability() { return false },
    findClientsWithCapability() { return [] },
  }

  const deps: HandlerDeps = {
    sessionManager: {} as HandlerDeps['sessionManager'],
    oauthFlowStore: {} as HandlerDeps['oauthFlowStore'],
    platform: {
      appRootPath: '/',
      resourcesPath: '/',
      isPackaged: false,
      appVersion: '0.0.0-test',
      isDebugMode: true,
      logger: {
        info: (...args: unknown[]) => { logInfos.push(args) },
        warn: () => {},
        error: () => {},
        debug: () => {},
      },
      imageProcessor: {
        getMetadata: async () => null,
        process: async () => Buffer.from(''),
      },
    },
  }

  registerSystemCoreHandlers(server, deps)

  const openUrl = handlers.get(RPC_CHANNELS.shell.OPEN_URL)
  if (!openUrl) {
    throw new Error('OPEN_URL handler not registered')
  }

  const ctx: RequestContext = {
    clientId: 'client-1',
    workspaceId: overrides?.workspaceId ?? 'ws-1',
    webContentsId: 101,
    signal: new AbortController().signal,
  }

  return { openUrl, ctx, invokeClientCalls, pushCalls, logInfos }
}

function pushedNavigation(pushCall: { channel: string; args: any[] }): Record<string, unknown> {
  expect(pushCall.channel).toBe(RPC_CHANNELS.deeplink.NAVIGATE)
  return pushCall.args[0] as Record<string, unknown>
}

// ===========================================================================
// POO-433 (BUG-002, hotfix): THIS handler is the LIVE OPEN_URL path — it used
// to route poloai:// action links straight to deeplink:navigate with NO
// permission clamp and DROPPED the renderer's origin argument, so chat-content
// links like `poloai://action/set-mode/<id>?mode=allow-all` could switch a
// session to full access. Now: everything not declared `origin: 'internal'`
// passes the shared clamp, and every NAVIGATE payload carries the origin.
// ===========================================================================
describe('registerSystemCoreHandlers OPEN_URL', () => {
  it('clamps mode=allow-all to ask for the DEFAULT origin and tags the payload external', async () => {
    const { openUrl, ctx, invokeClientCalls, pushCalls } = createTestHarness()

    await openUrl(ctx, 'poloai://action/new-session?input=sg&send=true&mode=allow-all')

    expect(invokeClientCalls).toHaveLength(0)
    expect(pushCalls).toHaveLength(1)
    expect(pushCalls[0]!.target).toEqual({ to: 'client', clientId: 'client-1' })
    expect(pushedNavigation(pushCalls[0]!)).toEqual({
      action: 'new-session',
      actionParams: { input: 'sg', send: 'true', mode: 'ask' },
      origin: 'external',
    })
  })

  it('clamps the set-mode action too — chat-content links cannot reach setPermissionMode with full access', async () => {
    const { openUrl, ctx, pushCalls } = createTestHarness()

    await openUrl(ctx, 'poloai://action/set-mode/session-9?mode=allow-all')

    expect(pushCalls).toHaveLength(1)
    expect(pushedNavigation(pushCalls[0]!)).toEqual({
      action: 'set-mode',
      actionParams: { id: 'session-9', mode: 'ask' },
      origin: 'external',
    })
  })

  it('logs ONE redacted clamp line — modes and action only, never URL params', async () => {
    const { openUrl, ctx, logInfos } = createTestHarness()

    await openUrl(ctx, 'poloai://action/set-mode/session-9?input=secret-prompt&mode=allow-all')

    const clampedLines = logInfos
      .flat()
      .filter(entry => typeof entry === 'string' && entry.includes('clamped protocol-source mode'))
    expect(clampedLines).toEqual([
      'clamped protocol-source mode allow-all→ask via OPEN_URL (action=set-mode)',
    ])
    // Privacy: the redacted line must not carry the URL or any query param.
    const serialized = JSON.stringify(clampedLines)
    expect(serialized).not.toContain('session-9')
    expect(serialized).not.toContain('secret-prompt')
    expect(serialized).not.toContain('poloai://')
  })

  it('clamps the canonical execute name and workspace-prefixed new-session links', async () => {
    const { openUrl, ctx, pushCalls } = createTestHarness()

    await openUrl(ctx, 'poloai://workspace/ws-1/action/new-session?input=hi&mode=execute')
    expect(pushedNavigation(pushCalls[0]!)).toEqual({
      action: 'new-session',
      actionParams: { input: 'hi', mode: 'ask' },
      origin: 'external',
    })

    pushCalls.length = 0
    await openUrl(ctx, 'poloai://workspace/ws-1/action/set-mode/session-9?mode=allow-all')
    expect(pushedNavigation(pushCalls[0]!)).toEqual({
      action: 'set-mode',
      actionParams: { id: 'session-9', mode: 'ask' },
      origin: 'external',
    })
  })

  it('keeps mode=allow-all ONLY when the renderer declares origin internal (app-assembled URLs)', async () => {
    const { openUrl, ctx, pushCalls } = createTestHarness()

    await openUrl(ctx, 'poloai://action/new-session?input=sg&send=true&mode=allow-all', { origin: 'internal' })

    expect(pushCalls).toHaveLength(1)
    expect(pushedNavigation(pushCalls[0]!)).toEqual({
      action: 'new-session',
      actionParams: { input: 'sg', send: 'true', mode: 'allow-all' },
      origin: 'internal',
    })
  })

  it('tags internal origin on the payload even when there is no mode to clamp', async () => {
    const { openUrl, ctx, pushCalls } = createTestHarness()

    await openUrl(ctx, 'poloai://action/new-session?input=hello', { origin: 'internal' })

    expect(pushCalls).toHaveLength(1)
    expect(pushedNavigation(pushCalls[0]!)).toEqual({
      action: 'new-session',
      actionParams: { input: 'hello' },
      origin: 'internal',
    })
  })

  it('treats an UNKNOWN origin value as external (fail safe)', async () => {
    const { openUrl, ctx, pushCalls } = createTestHarness()

    await openUrl(ctx, 'poloai://action/new-session?mode=allow-all', { origin: 'totally-unknown' } as never)

    expect(pushCalls).toHaveLength(1)
    expect(pushedNavigation(pushCalls[0]!)).toEqual({
      action: 'new-session',
      actionParams: { mode: 'ask' },
      origin: 'external',
    })
  })

  it('routes workspace deep links to workspace target when URL workspace differs', async () => {
    const { openUrl, ctx, invokeClientCalls, pushCalls } = createTestHarness({ workspaceId: 'ws-1' })

    await openUrl(ctx, 'poloai://workspace/ws-2/action/new-session?input=hello')

    expect(invokeClientCalls).toHaveLength(0)
    expect(pushCalls).toHaveLength(1)
    expect(pushCalls[0]!.target).toEqual({ to: 'workspace', workspaceId: 'ws-2' })
    expect(pushedNavigation(pushCalls[0]!)).toEqual({
      action: 'new-session',
      actionParams: { input: 'hello' },
      origin: 'external',
    })
  })

  it('falls back to client openExternal for poloai window-mode links, handing over the CLAMPED url', async () => {
    const { openUrl, ctx, invokeClientCalls, pushCalls } = createTestHarness()

    await openUrl(ctx, 'poloai://action/new-session?mode=allow-all&window=focused')

    expect(pushCalls).toHaveLength(0)
    expect(invokeClientCalls).toHaveLength(1)
    expect(invokeClientCalls[0]).toEqual({
      clientId: 'client-1',
      channel: CLIENT_OPEN_EXTERNAL,
      // Pre-clamped here; the OS round trip re-runs the handleDeepLink clamp
      // (idempotent) and opens the new window.
      args: ['poloai://action/new-session?mode=ask&window=focused'],
    })
  })

  it('hands the internal window-mode link over verbatim (no clamp)', async () => {
    const { openUrl, ctx, invokeClientCalls } = createTestHarness()

    await openUrl(ctx, 'poloai://action/new-session?mode=allow-all&window=focused', { origin: 'internal' })

    expect(invokeClientCalls).toHaveLength(1)
    expect(invokeClientCalls[0]!.args).toEqual(['poloai://action/new-session?mode=allow-all&window=focused'])
  })

  it('keeps forwarding normal http URLs via client openExternal', async () => {
    const { openUrl, ctx, invokeClientCalls } = createTestHarness()

    await openUrl(ctx, 'https://example.com')

    expect(invokeClientCalls).toHaveLength(1)
    expect(invokeClientCalls[0]).toEqual({
      clientId: 'client-1',
      channel: CLIENT_OPEN_EXTERNAL,
      args: ['https://example.com'],
    })
  })

  it('rejects unsupported protocols with a per-scheme reason', async () => {
    const { openUrl, ctx } = createTestHarness()

    // OPEN_URL uses a blocklist (url-safety.ts) and rejects known-dangerous
    // schemes by name. file: is one of them — and the most important on
    // Windows where it's an RCE vector. The thrown error includes the
    // scheme in parens and a human-readable reason so the renderer can
    // show a useful toast instead of a generic "Invalid URL".
    await expect(openUrl(ctx, 'file:///tmp/test.txt')).rejects.toThrow(
      /^Failed to open URL: URL blocked \(file:\)\. file: URLs are blocked /,
    )
  })

  it('rejects javascript: URLs with the JavaScript-specific reason', async () => {
    const { openUrl, ctx } = createTestHarness()

    await expect(openUrl(ctx, 'javascript:alert(1)')).rejects.toThrow(
      /^Failed to open URL: URL blocked \(javascript:\)\. JavaScript URLs /,
    )
  })

  it('rejects malformed URLs through the shared classifier instead of raw URL parsing', async () => {
    const { openUrl, ctx } = createTestHarness()

    await expect(openUrl(ctx, 'not a url')).rejects.toThrow(
      /^Failed to open URL: URL blocked\. URL is malformed and cannot be parsed\./,
    )
  })
})
