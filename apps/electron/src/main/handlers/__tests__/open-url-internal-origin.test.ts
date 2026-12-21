/**
 * POO-433 (BUG-002): the OPEN_URL RPC handler forwards a renderer-supplied
 * `{ origin: 'internal' }` second argument to handleDeepLink — ONLY for URLs
 * the app itself assembled (EditPopover's mode=allow-all new-session, the
 * sidebar new-window new-session). Every other call shape — no second
 * argument (markdown links in chat content, externally given URLs passed
 * through) or an unknown origin value — keeps the DEFAULT 'external' origin,
 * where handleDeepLink clamps mode=allow-all/execute to ask. (A browser page
 * has no preload and cannot reach this RPC, so it can never claim internal —
 * see __tests__/deep-link-routing.test.ts for the external-origin clamp.)
 */
import { describe, expect, it, mock } from 'bun:test'
import type { RpcServer } from '@polo-ai/server-core/transport'
import type { HandlerDeps } from '../handler-deps'
import type { WindowManager } from '../../window-manager'

mock.module('../../logger', () => {
  const stubLog = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} }
  return { mainLog: stubLog }
})

const { RPC_CHANNELS } = await import('../../../shared/types')

type HandlerFn = (ctx: { clientId: string }, ...args: any[]) => Promise<any> | any

interface SentMessage {
  channel: string
  target: unknown
  args: unknown[]
}

/** The EditPopover legacy-mode URL shape (mode=allow-all, no callbackId). */
function editPopoverUrl(): string {
  const encodedInput = encodeURIComponent('请帮我修改偏好设置')
  const encodedBadges = encodeURIComponent(JSON.stringify(['edit_request']))
  return `poloai://action/new-session?input=${encodedInput}&send=true&mode=allow-all&badges=${encodedBadges}&workdir=none`
}

/** A chat-content link shape: same action, mode=allow-all, assembled by a page. */
function markdownContentUrl(): string {
  return 'poloai://action/new-session?input=x&send=true&mode=allow-all'
}

/** The SidebarMenu「新窗口新对话」shape (no mode, window=focused). */
function sidebarMenuUrl(): string {
  return 'poloai://action/new-session?window=focused'
}

async function openUrlViaHandler(url: string, options?: { origin?: 'internal' }): Promise<{ pushed: SentMessage[]; createdInitialDeepLink: string | undefined; createdInitialDeepLinkOrigin: 'external' | 'internal' | undefined }> {
  const handlers = new Map<string, HandlerFn>()
  const pushed: SentMessage[] = []

  const server: RpcServer = {
    handle(channel, handler) {
      handlers.set(channel, handler as HandlerFn)
    },
    push(channel, target, ...args) {
      pushed.push({ channel, target, args })
    },
    async invokeClient() {
      return undefined
    },
    hasClientCapability() {
      return false
    },
    findClientsWithCapability() {
      return []
    },
  }

  let createdInitialDeepLink: string | undefined
  let createdInitialDeepLinkOrigin: 'external' | 'internal' | undefined
  const window = {
    isMinimized: () => false,
    restore: () => {},
    focus: () => {},
    isDestroyed: () => false,
    webContents: {
      id: 22,
      isLoading: () => false,
      isDestroyed: () => false,
      once: () => {},
    },
  }
  const windowManager = {
    focusOrCreateWindow: () => window,
    getFocusedWindow: () => window,
    getLastActiveWindow: () => window,
    getWorkspaceForWindow: () => 'ws-1',
    getClientIdForWindow: (webContentsId: number) => webContentsId === 22 ? 'client-1' : undefined,
    // window=focused links (SidebarMenu「新窗口新对话」) create a new window
    // carrying the deep link AND its origin verbatim.
    createWindow: (createOptions: { initialDeepLink?: string; initialDeepLinkOrigin?: 'external' | 'internal' }) => {
      createdInitialDeepLink = createOptions.initialDeepLink
      createdInitialDeepLinkOrigin = createOptions.initialDeepLinkOrigin
      return { ...window, webContents: { ...window.webContents, id: 66 } }
    },
  } as unknown as WindowManager

  const deps: HandlerDeps = {
    sessionManager: {} as HandlerDeps['sessionManager'],
    windowManager,
    oauthFlowStore: {} as HandlerDeps['oauthFlowStore'],
    platform: {
      appRootPath: '/',
      resourcesPath: '/',
      isPackaged: false,
      appVersion: '0.0.0-test',
      isDebugMode: true,
      logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
      imageProcessor: {
        getMetadata: async () => null,
        process: async () => Buffer.from(''),
      },
    },
  }

  const { registerSystemCoreHandlers } = await import('../system')
  registerSystemCoreHandlers(server, deps)

  const handler = handlers.get(RPC_CHANNELS.shell.OPEN_URL)
  if (!handler) throw new Error('OPEN_URL handler not registered')

  await handler({ clientId: 'client-1' }, url, options)
  return { pushed, createdInitialDeepLink, createdInitialDeepLinkOrigin }
}

describe('OPEN_URL internal-origin deep links (POO-433)', () => {
  it('keeps mode=allow-all only when the renderer explicitly declares origin internal (EditPopover shape)', async () => {
    const { pushed } = await openUrlViaHandler(editPopoverUrl(), { origin: 'internal' })

    expect(pushed).toHaveLength(1)
    expect(pushed[0]?.channel).toBe(RPC_CHANNELS.deeplink.NAVIGATE)
    expect(pushed[0]?.target).toEqual({ to: 'client', clientId: 'client-1' })
    const [navigation] = pushed[0]!.args as [Record<string, unknown>]
    expect(navigation.action).toBe('new-session')
    expect(navigation.actionParams).toMatchObject({ mode: 'allow-all', send: 'true' })
    expect(navigation.origin).toBe('internal')
  })

  it('routes an internal deep link that carries no mode at all (SidebarMenu shape)', async () => {
    const { createdInitialDeepLink, createdInitialDeepLinkOrigin } = await openUrlViaHandler(sidebarMenuUrl(), { origin: 'internal' })

    // window=focused opens a NEW window whose initial deep link is the URL
    // verbatim (window param stripped as before)…
    expect(createdInitialDeepLink).toBe('poloai://action/new-session')
    // …and the INTERNAL origin rides along (review L-C): dropping it would
    // make window-manager tag the payload 'external' and the new window's
    // un-committed new-session would clamp an allow-all default down to ask.
    expect(createdInitialDeepLinkOrigin).toBe('internal')
  })

  it('treats a missing second argument as external: markdown-content mode=allow-all is clamped to ask', async () => {
    const { pushed } = await openUrlViaHandler(markdownContentUrl())

    expect(pushed).toHaveLength(1)
    const [navigation] = pushed[0]!.args as [Record<string, unknown>]
    expect(navigation.actionParams).toMatchObject({ mode: 'ask' })
    expect(navigation.origin).toBe('external')
  })

  it('treats an unknown origin value as external (fail safe)', async () => {
    const { pushed } = await openUrlViaHandler(
      markdownContentUrl(),
      { origin: 'totally-unknown' } as unknown as { origin?: 'internal' },
    )

    expect(pushed).toHaveLength(1)
    const [navigation] = pushed[0]!.args as [Record<string, unknown>]
    expect(navigation.actionParams).toMatchObject({ mode: 'ask' })
    expect(navigation.origin).toBe('external')
  })
})
