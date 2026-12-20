/**
 * POO-433 (BUG-002): the OPEN_URL RPC handler is the app's OWN dispatch path —
 * EditPopover (`apps/electron/src/renderer/components/ui/EditPopover.tsx`)
 * sends first-party `poloai://action/new-session?...&mode=allow-all` URLs
 * through `window.electronAPI.openUrl(...)`. Those must keep full access:
 * the handler declares `origin: 'internal'` so the protocol-source clamp in
 * handleDeepLink does not downgrade them. (A browser page has no preload and
 * cannot reach this RPC; every other entry into handleDeepLink stays
 * `external` and is clamped — see __tests__/deep-link-routing.test.ts.)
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

async function openUrlInternal(url: string): Promise<SentMessage[]> {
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

  await handler({ clientId: 'client-1' }, url)
  return pushed
}

describe('OPEN_URL internal-origin deep links (POO-433)', () => {
  it('keeps mode=allow-all for an EditPopover-shaped new-session URL', async () => {
    const pushed = await openUrlInternal(editPopoverUrl())

    expect(pushed).toHaveLength(1)
    expect(pushed[0]?.channel).toBe(RPC_CHANNELS.deeplink.NAVIGATE)
    expect(pushed[0]?.target).toEqual({ to: 'client', clientId: 'client-1' })
    const [navigation] = pushed[0]!.args as [Record<string, unknown>]
    expect(navigation.action).toBe('new-session')
    expect(navigation.actionParams).toMatchObject({ mode: 'allow-all', send: 'true' })
  })

  it('still routes internal deep links that carry no mode at all', async () => {
    const pushed = await openUrlInternal('poloai://action/new-session?input=hello')

    expect(pushed).toHaveLength(1)
    const [navigation] = pushed[0]!.args as [Record<string, unknown>]
    expect(navigation.actionParams).toEqual({ input: 'hello' })
  })
})
