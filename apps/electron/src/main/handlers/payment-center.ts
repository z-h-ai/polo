import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import type { RpcServer } from '@polo-ai/server-core/transport'
import type { HandlerDeps } from './handler-deps'

export const HANDLED_CHANNELS = [
  RPC_CHANNELS.paymentCenter.RESOLVE_ENTRY,
  RPC_CHANNELS.paymentCenter.SET_THEME,
] as const

export interface PaymentCenterHandlerDeps {
  windowManager?: HandlerDeps['windowManager']
}

/**
 * The renderer's preload maps `paymentCenterSetTheme(theme)` to a plain
 * invoke arg; the documented wire payload is the `{ theme }` envelope. Both
 * shapes are accepted so a direct string or an envelope resolve identically.
 */
function parseThemeInput(input: unknown): 'dark' | 'light' | null {
  if (input === 'dark' || input === 'light') return input
  if (input !== null && typeof input === 'object' && 'theme' in input) {
    const theme = (input as { theme?: unknown }).theme
    if (theme === 'dark' || theme === 'light') return theme
  }
  return null
}

/**
 * Payment center (POO-259): entry resolution reads the trusted scope's
 * payment partition `organization_session` cookie; the theme switch writes
 * the `polo_theme` cookie. Both act on local Electron sessions only, so the
 * channels are LOCAL_ONLY (routing.ts) and this module defers importing
 * `../payment-center` until a handler runs.
 */
export function registerPaymentCenterHandlers(
  server: RpcServer,
  deps: PaymentCenterHandlerDeps = {},
): void {
  server.handle(RPC_CHANNELS.paymentCenter.RESOLVE_ENTRY, async (ctx) => {
    const { resolvePaymentCenterEntry } = await import('../payment-center')
    return resolvePaymentCenterEntry(ctx.webContentsId, deps.windowManager)
  })

  server.handle(RPC_CHANNELS.paymentCenter.SET_THEME, async (ctx, rawInput: unknown) => {
    const theme = parseThemeInput(rawInput)
    if (!theme) {
      throw new Error('PAYMENT_CENTER_THEME_INVALID')
    }
    const { setPaymentCenterTheme } = await import('../payment-center')
    await setPaymentCenterTheme(theme, ctx.webContentsId, deps.windowManager)
  })
}
