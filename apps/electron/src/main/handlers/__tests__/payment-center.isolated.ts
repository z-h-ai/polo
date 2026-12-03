import { beforeEach, describe, expect, it, mock } from 'bun:test'
import type { RpcServer } from '@polo-ai/server-core/transport'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import type { PaymentCenterEntryResolution } from '../../../shared/types'

type Handler = (
  context: { clientId: string; webContentsId: number | null; signal: AbortSignal },
  ...args: unknown[]
) => unknown

const resolveCalls: Array<{ webContentsId: number | null | undefined; workspaceResolver: unknown }> = []
const setThemeCalls: Array<{ theme: 'dark' | 'light'; webContentsId: number | null | undefined; workspaceResolver: unknown }> = []
let nextResolution: PaymentCenterEntryResolution = { mode: 'handoff' }

mock.module('../../payment-center', () => ({
  resolvePaymentCenterEntry: async (
    webContentsId: number | null | undefined,
    workspaceResolver?: unknown,
  ) => {
    resolveCalls.push({ webContentsId, workspaceResolver })
    return nextResolution
  },
  setPaymentCenterTheme: async (
    theme: 'dark' | 'light',
    webContentsId: number | null | undefined,
    workspaceResolver?: unknown,
  ) => {
    setThemeCalls.push({ theme, webContentsId, workspaceResolver })
  },
}))

const { HANDLED_CHANNELS, registerPaymentCenterHandlers } = await import('../payment-center')

describe('payment-center RPC handlers (POO-259 U3)', () => {
  const handlers = new Map<string, Handler>()
  const windowManager = {
    getWorkspaceForWindow: (id: number) => (id === 7 ? 'ws-7' : null),
  }
  const context = {
    clientId: 'renderer',
    webContentsId: 7 as number | null,
    signal: new AbortController().signal,
  }

  beforeEach(() => {
    handlers.clear()
    resolveCalls.length = 0
    setThemeCalls.length = 0
    nextResolution = { mode: 'handoff' }

    const server = {
      handle(channel: string, handler: Handler) {
        handlers.set(channel, handler)
      },
      push() {},
      async invokeClient() {
        return null
      },
    } as unknown as RpcServer

    registerPaymentCenterHandlers(server, { windowManager: windowManager as never })
  })

  it('declares and registers both payment center channels', () => {
    expect(HANDLED_CHANNELS).toEqual([
      RPC_CHANNELS.paymentCenter.RESOLVE_ENTRY,
      RPC_CHANNELS.paymentCenter.SET_THEME,
    ])
    expect([...handlers.keys()].sort()).toEqual([
      RPC_CHANNELS.paymentCenter.RESOLVE_ENTRY,
      RPC_CHANNELS.paymentCenter.SET_THEME,
    ].sort())
  })

  it('routes RESOLVE_ENTRY with calling webContentsId and windowManager', async () => {
    nextResolution = { mode: 'direct', url: 'https://polo-admin.example.com/pay/ps-1/credits/consumption' }
    const handler = handlers.get(RPC_CHANNELS.paymentCenter.RESOLVE_ENTRY)!
    const result = await handler(context)

    expect(result).toEqual(nextResolution)
    expect(resolveCalls).toEqual([{ webContentsId: 7, workspaceResolver: windowManager }])
  })

  it('routes SET_THEME for the positional string arg (the preload contract)', async () => {
    const handler = handlers.get(RPC_CHANNELS.paymentCenter.SET_THEME)!

    await handler(context, 'dark')
    await handler(context, 'light')

    expect(setThemeCalls).toEqual([
      { theme: 'dark', webContentsId: 7, workspaceResolver: windowManager },
      { theme: 'light', webContentsId: 7, workspaceResolver: windowManager },
    ])
  })

  it('rejects invalid theme inputs without calling setPaymentCenterTheme', async () => {
    const handler = handlers.get(RPC_CHANNELS.paymentCenter.SET_THEME)!

    await expect(handler(context, 'system')).rejects.toThrow('PAYMENT_CENTER_THEME_INVALID')
    // Review F6: strict validation — the `{ theme }` envelope was never
    // produced (the generated preload passes positional args) and is no
    // longer accepted in any form.
    await expect(handler(context, { theme: 'dark' })).rejects.toThrow('PAYMENT_CENTER_THEME_INVALID')
    await expect(handler(context, { theme: 'light' })).rejects.toThrow('PAYMENT_CENTER_THEME_INVALID')
    await expect(handler(context, { theme: 'neon' })).rejects.toThrow('PAYMENT_CENTER_THEME_INVALID')
    await expect(handler(context, null)).rejects.toThrow('PAYMENT_CENTER_THEME_INVALID')
    expect(setThemeCalls).toEqual([])
  })
})
