import { describe, expect, it } from 'bun:test'
import { clampProtocolPermissionMode, handleDeepLink, parseDeepLink } from '../deep-link'
import { RPC_CHANNELS } from '../../shared/types'
import type { EventSink } from '@polo-ai/server-core/transport'
import type { WindowManager } from '../window-manager'

function createMockWindow(webContentsId: number) {
  return {
    isMinimized: () => false,
    restore: () => {},
    focus: () => {},
    isDestroyed: () => false,
    webContents: {
      id: webContentsId,
      isLoading: () => false,
      isDestroyed: () => false,
      once: () => {},
    },
  }
}

interface SentMessage {
  channel: string
  target: unknown
  args: unknown[]
}

function createRoutingWindowManager(extra?: Partial<Record<string, (...args: never[]) => unknown>>) {
  const targetWindow = createMockWindow(22)
  return {
    windowManager: {
      focusOrCreateWindow: () => targetWindow,
      getFocusedWindow: () => targetWindow,
      getLastActiveWindow: () => targetWindow,
      getWorkspaceForWindow: (webContentsId: number) => webContentsId === 22 ? 'ws-target' : 'ws-other',
      ...extra,
    } as unknown as WindowManager,
  }
}

async function captureNavigate(
  url: string,
  options?: { origin?: 'external' | 'internal' },
  extra?: Parameters<typeof createRoutingWindowManager>[0],
): Promise<SentMessage> {
  const { windowManager } = createRoutingWindowManager(extra)
  const sent: SentMessage[] = []
  const sink: EventSink = (channel, target, ...args) => {
    sent.push({ channel, target, args })
  }
  await handleDeepLink(url, windowManager, sink, (wcId) => wcId === 22 ? 'client-target' : undefined, undefined, undefined, options)
  expect(sent).toHaveLength(1)
  return sent[0]!
}

function navigateActionParams(message: SentMessage): Record<string, string> {
  const [navigation] = message.args as [Record<string, unknown>]
  return (navigation?.actionParams ?? {}) as Record<string, string>
}

/** POO-433 (review fix 2): the origin tag on the deeplink:navigate payload. */
function navigateOrigin(message: SentMessage): unknown {
  const [navigation] = message.args as [Record<string, unknown>]
  return navigation?.origin
}

async function captureNewWindowLink(
  url: string,
  options?: { origin?: 'external' | 'internal' },
): Promise<{ initialDeepLink?: string; initialDeepLinkOrigin?: 'external' | 'internal' }> {
  const captured: { initialDeepLink?: string; initialDeepLinkOrigin?: 'external' | 'internal' } = {}
  const { windowManager } = createRoutingWindowManager({
    createWindow: ((createOptions: { initialDeepLink?: string; initialDeepLinkOrigin?: 'external' | 'internal' }) => {
      captured.initialDeepLink = createOptions.initialDeepLink
      captured.initialDeepLinkOrigin = createOptions.initialDeepLinkOrigin
      return createMockWindow(66)
    }) as never,
  })
  await handleDeepLink(url, windowManager, () => {}, (wcId) => wcId === 22 ? 'client-target' : undefined, undefined, undefined, options)
  return captured
}

describe('handleDeepLink routing', () => {
  it('parses valid callbackId and strips it from action params', () => {
    const target = parseDeepLink('poloai://action/new-session?input=hello&callbackId=abc12345')

    expect(target?.action).toBe('new-session')
    expect(target?.callbackId).toBe('abc12345')
    expect(target?.actionParams).toEqual({ input: 'hello' })
  })

  it('accepts the configured custom deep-link scheme', () => {
    const previousScheme = process.env.POLO_AI_DEEPLINK_SCHEME
    process.env.POLO_AI_DEEPLINK_SCHEME = 'poloai-test'

    try {
      const target = parseDeepLink('poloai-test://action/new-session?input=hello&callbackId=abc12345')

      expect(target?.action).toBe('new-session')
      expect(target?.callbackId).toBe('abc12345')
      expect(target?.actionParams).toEqual({ input: 'hello' })
    } finally {
      if (previousScheme == null) {
        delete process.env.POLO_AI_DEEPLINK_SCHEME
      } else {
        process.env.POLO_AI_DEEPLINK_SCHEME = previousScheme
      }
    }
  })

  it('ignores invalid callbackId values', () => {
    const target = parseDeepLink('poloai://action/new-session?input=hello&callbackId=bad!')

    expect(target?.action).toBe('new-session')
    expect(target?.callbackId).toBeUndefined()
    expect(target?.actionParams).toEqual({ input: 'hello' })
  })

  it('parses send-message action session id', () => {
    const target = parseDeepLink('poloai://action/send-message/session-123?input=next&callbackId=cb-123456')

    expect(target?.action).toBe('send-message')
    expect(target?.callbackId).toBe('cb-123456')
    expect(target?.actionParams).toEqual({ id: 'session-123', input: 'next' })
  })

  it('parses organization join tokens without treating them as workspace ids', () => {
    const target = parseDeepLink('poloai://join/invitation-token-1234567890%2Bsafe')

    expect(target).toEqual({
      workspaceId: undefined,
      joinToken: 'invitation-token-1234567890+safe',
      windowMode: undefined,
    })
  })

  it('prefers resolved target client over preferred caller client', async () => {
    const targetWindow = createMockWindow(22)

    const windowManager = {
      focusOrCreateWindow: () => targetWindow,
      getFocusedWindow: () => targetWindow,
      getLastActiveWindow: () => targetWindow,
      getWorkspaceForWindow: (webContentsId: number) => webContentsId === 22 ? 'ws-target' : 'ws-other',
    } as unknown as WindowManager

    const sent: Array<{ channel: string; target: unknown; args: unknown[] }> = []
    const sink: EventSink = (channel, target, ...args) => {
      sent.push({ channel, target, args })
    }

    await handleDeepLink(
      'poloai://workspace/ws-target/allSessions',
      windowManager,
      sink,
      (wcId) => wcId === 22 ? 'client-target' : undefined,
      'client-caller',
    )

    expect(sent.length).toBe(1)
    expect(sent[0]?.channel).toBe(RPC_CHANNELS.deeplink.NAVIGATE)
    expect(sent[0]?.target).toEqual({ to: 'client', clientId: 'client-target' })
  })

  it('uses preferred client only when no resolver is provided', async () => {
    const targetWindow = createMockWindow(31)

    const windowManager = {
      focusOrCreateWindow: () => targetWindow,
      getFocusedWindow: () => targetWindow,
      getLastActiveWindow: () => targetWindow,
      getWorkspaceForWindow: () => 'ws-target',
    } as unknown as WindowManager

    const sent: Array<{ channel: string; target: unknown; args: unknown[] }> = []
    const sink: EventSink = (channel, target, ...args) => {
      sent.push({ channel, target, args })
    }

    await handleDeepLink(
      'poloai://workspace/ws-target/allSessions',
      windowManager,
      sink,
      undefined,
      'client-caller',
    )

    expect(sent.length).toBe(1)
    expect(sent[0]?.target).toEqual({ to: 'client', clientId: 'client-caller' })
  })

  it('falls back to workspace routing when resolver exists but target client is unresolved', async () => {
    const targetWindow = createMockWindow(44)

    const windowManager = {
      focusOrCreateWindow: () => targetWindow,
      getFocusedWindow: () => targetWindow,
      getLastActiveWindow: () => targetWindow,
      getWorkspaceForWindow: () => 'ws-target',
    } as unknown as WindowManager

    const sent: Array<{ channel: string; target: unknown; args: unknown[] }> = []
    const sink: EventSink = (channel, target, ...args) => {
      sent.push({ channel, target, args })
    }

    await handleDeepLink(
      'poloai://workspace/ws-target/allSessions',
      windowManager,
      sink,
      () => undefined,
      'client-caller',
    )

    expect(sent.length).toBe(1)
    expect(sent[0]?.target).toEqual({ to: 'workspace', workspaceId: 'ws-target' })
  })
})

// ===========================================================================
// POO-433 (BUG-002): EXTERNAL origin (the DEFAULT — unlabeled callers are
// external and fail safe). Protocol sources must never open full access:
// `mode=allow-all` and its canonical name `execute` on `new-session` /
// `set-mode` are rewritten to `mode=ask`, with or without a callbackId.
// ===========================================================================
describe('handleDeepLink external origin permission clamp (POO-433)', () => {
  it('clamps mode=allow-all to ask without callbackId (default origin)', async () => {
    const message = await captureNavigate('poloai://action/new-session?input=hi&send=true&mode=allow-all')
    expect(message.channel).toBe(RPC_CHANNELS.deeplink.NAVIGATE)
    expect(navigateActionParams(message)).toEqual({ input: 'hi', send: 'true', mode: 'ask' })
  })

  it('tags the deeplink:navigate payload origin external for the default origin (review fix 2)', async () => {
    const message = await captureNavigate('poloai://action/new-session?input=hi')
    expect(navigateOrigin(message)).toBe('external')
  })

  it('clamps mode=allow-all to ask with a callbackId too', async () => {
    const message = await captureNavigate('poloai://action/new-session?input=hi&send=true&mode=allow-all&callbackId=cb-12345678')
    expect(navigateActionParams(message)).toEqual({ input: 'hi', send: 'true', mode: 'ask' })
    const [navigation] = message.args as [Record<string, unknown>]
    expect(navigation.callbackId).toBe('cb-12345678')
  })

  it('clamps the canonical full-access name execute to ask', async () => {
    const message = await captureNavigate('poloai://action/new-session?input=hi&mode=execute')
    expect(navigateActionParams(message)).toEqual({ input: 'hi', mode: 'ask' })
  })

  it('clamps case variants (ALLOW-ALL, Execute) to ask', async () => {
    const upper = await captureNavigate('poloai://action/new-session?input=hi&mode=ALLOW-ALL')
    expect(navigateActionParams(upper)).toEqual({ input: 'hi', mode: 'ask' })

    const mixed = await captureNavigate('poloai://action/new-session?input=hi&mode=Execute')
    expect(navigateActionParams(mixed)).toEqual({ input: 'hi', mode: 'ask' })
  })

  it('clamps a full-access duplicate so the effective value is ask (mode=safe&mode=allow-all)', async () => {
    const message = await captureNavigate('poloai://action/new-session?mode=safe&mode=allow-all')
    expect(navigateActionParams(message)).toEqual({ mode: 'ask' })
  })

  it('leaves safe, explore, ask and unknown mode values untouched', async () => {
    for (const mode of ['safe', 'explore', 'ask', 'yolo']) {
      const message = await captureNavigate(`poloai://action/new-session?input=hi&mode=${mode}`)
      expect(navigateActionParams(message)).toEqual({ input: 'hi', mode })
    }
  })

  it('clamps workspace-prefixed new-session URLs', async () => {
    const message = await captureNavigate('poloai://workspace/ws1/action/new-session?input=hi&mode=allow-all')
    expect(message.target).toEqual({ to: 'client', clientId: 'client-target' })
    expect(navigateActionParams(message)).toEqual({ input: 'hi', mode: 'ask' })
  })

  it('clamps set-mode URLs', async () => {
    const message = await captureNavigate('poloai://action/set-mode/s1?mode=allow-all')
    expect(navigateActionParams(message)).toEqual({ id: 's1', mode: 'ask' })
  })

  it('preserves the encoding of untouched params while clamping', async () => {
    const message = await captureNavigate('poloai://action/new-session?input=hello%20world&badges=%5B1%5D&mode=execute')
    expect(navigateActionParams(message)).toEqual({ input: 'hello world', badges: '[1]', mode: 'ask' })
  })

  it('clamps window=focused links so the new window starts from a mode=ask deep link', async () => {
    const captured = await captureNewWindowLink(
      'poloai://action/new-session?input=hi&mode=allow-all&window=focused',
    )
    expect(captured.initialDeepLink).toBe('poloai://action/new-session?input=hi&mode=ask')
    // review fix 2: the new window's payload carries the origin too.
    expect(captured.initialDeepLinkOrigin).toBe('external')
  })

  it('clamps percent-encoded mode variants: mode=allow%2Dall and %6Dode=EXECUTE (POO-433 review regression)', async () => {
    // URLSearchParams percent-decodes BOTH keys and values, so an encoded
    // dash or an encoded `m` in the key name must not smuggle full access.
    const encodedValue = await captureNavigate('poloai://action/new-session?input=hi&mode=allow%2Dall')
    expect(navigateActionParams(encodedValue)).toEqual({ input: 'hi', mode: 'ask' })

    const encodedKey = await captureNavigate('poloai://action/new-session?input=hi&%6Dode=EXECUTE')
    expect(navigateActionParams(encodedKey)).toEqual({ input: 'hi', mode: 'ask' })
  })

  it('clamps execute on set-mode with window=focused so the new window starts at ask (POO-433 review regression)', async () => {
    const captured = await captureNewWindowLink('poloai://action/set-mode/s1?mode=execute&window=focused')
    expect(captured.initialDeepLink).toBe('poloai://action/set-mode/s1?mode=ask')
    expect(captured.initialDeepLinkOrigin).toBe('external')
  })

  it('does not touch non-action URLs or other actions', () => {
    expect(clampProtocolPermissionMode('poloai://allSessions')).toBe('poloai://allSessions')
    expect(clampProtocolPermissionMode('poloai://action/delete-session/s1?mode=allow-all')).toBe(
      'poloai://action/delete-session/s1?mode=allow-all',
    )
    expect(clampProtocolPermissionMode('poloai://circle-return?v=1&circleId=11111111-1111-4111-8111-111111111111')).toBe(
      'poloai://circle-return?v=1&circleId=11111111-1111-4111-8111-111111111111',
    )
  })
})

// ===========================================================================
// POO-433: INTERNAL origin — opt-in from the renderer: the app's own
// assembled URLs are dispatched via openUrl(url, { origin: 'internal' }) and
// the OPEN_URL RPC handler forwards that flag (see
// handlers/__tests__/open-url-internal-origin.test.ts). Internal keeps
// mode=allow-all verbatim.
// ===========================================================================
describe('handleDeepLink internal origin keeps full access (POO-433)', () => {
  it('keeps mode=allow-all when origin is internal', async () => {
    const message = await captureNavigate(
      'poloai://action/new-session?input=hi&send=true&mode=allow-all',
      { origin: 'internal' },
    )
    expect(navigateActionParams(message)).toEqual({ input: 'hi', send: 'true', mode: 'allow-all' })
  })

  it('tags the deeplink:navigate payload origin internal (review fix 2)', async () => {
    const message = await captureNavigate(
      'poloai://action/new-session?input=hi',
      { origin: 'internal' },
    )
    expect(navigateOrigin(message)).toBe('internal')
  })

  it('keeps the canonical execute name when origin is internal', async () => {
    const message = await captureNavigate(
      'poloai://action/new-session?input=hi&mode=execute',
      { origin: 'internal' },
    )
    expect(navigateActionParams(message)).toEqual({ input: 'hi', mode: 'execute' })
  })

  it('keeps mode=allow-all for internal workspace-prefixed new-session URLs', async () => {
    const message = await captureNavigate(
      'poloai://workspace/ws1/action/new-session?input=hi&mode=allow-all',
      { origin: 'internal' },
    )
    expect(navigateActionParams(message)).toEqual({ input: 'hi', mode: 'allow-all' })
  })

  it('keeps mode=allow-all for internal window=focused links (window param stripped as before)', async () => {
    const captured = await captureNewWindowLink(
      'poloai://action/new-session?input=hi&mode=allow-all&window=focused',
      { origin: 'internal' },
    )
    expect(captured.initialDeepLink).toBe('poloai://action/new-session?input=hi&mode=allow-all')
    expect(captured.initialDeepLinkOrigin).toBe('internal')
  })

  it('clamps again on the default origin — internal is opt-in per call, not sticky', async () => {
    const message = await captureNavigate('poloai://action/new-session?input=hi&mode=allow-all')
    expect(navigateActionParams(message)).toEqual({ input: 'hi', mode: 'ask' })
  })
})
