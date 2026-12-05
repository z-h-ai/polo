/**
 * POO-265 U5 r1 (review Minor6) — the ⋯ menu 「固定到标签页」 failure toast.
 *
 * The canvas tab's menu dispatches `craft:pin-genui-app` WITHOUT a result
 * listener (the inline cards register theirs before dispatching), so its
 * failures used to vanish. The bridge claims only UNCLAIMED requestIds and
 * toasts their failures (existing `genui.app.pinFailed` copy); claimed
 * (card-initiated) requests keep the card's inline error and never toast.
 *
 * Real event constants + the real listener registry from GenUiAppCard; the
 * bridge component itself is not mounted (TabShell context is out of scope
 * here — the watchdog is a pure module export). Run per-file:
 * `bun test ./apps/electron/src/renderer/components/tab-browser/__tests__/GenUiAppPinBridge.isolated.ts`
 */

import { describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') GlobalRegistrator.register()

const { GENUI_APP_PIN_RESULT_EVENT, dispatchGenUiAppPinResult, hasGenUiAppPinResultListener, onGenUiAppPinResult } =
  await import('@polo-ai/ui/chat/GenUiAppCard')
const { watchUnclaimedPinFailure } = await import('../GenUiAppPinBridge')

describe('watchUnclaimedPinFailure (⋯ menu pin failure toast, U5 r1 Minor6)', () => {
  it('an UNCLAIMED requestId (the ⋯ menu dispatch) toasts its FAILURE once', () => {
    expect(hasGenUiAppPinResultListener('menu-pin-1')).toBe(false)
    const failures: unknown[] = []
    watchUnclaimedPinFailure({ requestId: 'menu-pin-1' }, () => { failures.push('failed') })

    // The watchdog claimed it — the registry now says so.
    expect(hasGenUiAppPinResultListener('menu-pin-1')).toBe(true)
    dispatchGenUiAppPinResult({ requestId: 'menu-pin-1', ok: false, error: 'boom' })
    expect(failures).toHaveLength(1)

    // One-shot: a second (bogus) answer must not double-toast.
    dispatchGenUiAppPinResult({ requestId: 'menu-pin-1', ok: false })
    expect(failures).toHaveLength(1)
    expect(hasGenUiAppPinResultListener('menu-pin-1')).toBe(false)
  })

  it('an UNCLAIMED requestId that SUCCEEDS stays silent', () => {
    const failures: unknown[] = []
    watchUnclaimedPinFailure({ requestId: 'menu-pin-2' }, () => { failures.push('failed') })
    dispatchGenUiAppPinResult({ requestId: 'menu-pin-2', ok: true })
    expect(failures).toHaveLength(0)
    expect(hasGenUiAppPinResultListener('menu-pin-2')).toBe(false)
  })

  it('a CLAIMED requestId (a card registered its listener first) is left to the card', () => {
    const cardSeen: unknown[] = []
    const unsubscribe = onGenUiAppPinResult('card-pin-1', (result) => { cardSeen.push(result) })
    expect(hasGenUiAppPinResultListener('card-pin-1')).toBe(true)

    const failures: unknown[] = []
    watchUnclaimedPinFailure({ requestId: 'card-pin-1' }, () => { failures.push('failed') })
    dispatchGenUiAppPinResult({ requestId: 'card-pin-1', ok: false, error: 'boom' })

    // The card got the answer; the watchdog never fired.
    expect(cardSeen).toHaveLength(1)
    expect(failures).toHaveLength(0)
    unsubscribe()
    expect(hasGenUiAppPinResultListener('card-pin-1')).toBe(false)
  })
})
