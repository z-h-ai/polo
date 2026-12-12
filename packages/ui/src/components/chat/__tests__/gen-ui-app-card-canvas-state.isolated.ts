/**
 * POO-341 — the inline card's right-pane placeholder reconcile (the card's
 * `craft:genui-canvas-state` listener), on TWO REAL GenUiAppCards:
 *
 * - a session hosts SEVERAL apps at once, so the broadcast names ONE app —
 *   a payload naming a SIBLING app must leave this card's placeholder alone
 *   (the pre-fix listener recomputed `setCanvasOpen` on EVERY broadcast, so
 *   with two cards only the last-announced one stayed collapsed);
 * - a payload WITHOUT `open` (pre-POO-341 senders only ever announced a
 *   hosted app) opens the placeholder — absent = open;
 * - the session-level payload (`appId: null`, pane closed) reconciles every
 *   card back to the inline webview — the original logic, unchanged.
 *
 * Same harness as genui-guest-registration.isolated.ts: happy-dom +
 * testing-library over the real module (the card pulls no ui barrel).
 * Run per-file: `bun test --isolate ./packages/ui/src/components/chat/__tests__/gen-ui-app-card-canvas-state.isolated.ts`
 */

import { afterEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
if (typeof window === 'undefined') GlobalRegistrator.register()

// The card's structural Electron-bridge probe (pin/canvas/publish bridges):
// a plain object flips `hasElectronBridge` without serving any bridge — this
// suite drives the canvas-state broadcast directly.
;(window as { electronAPI?: unknown }).electronAPI = {}

const React = await import('react')
const { render, cleanup, act } = await import('@testing-library/react')
const { GenUiAppCard, dispatchGenUiAppCanvasState } = await import('../GenUiAppCard')

const SESSION = 'sess-canvas-state'

afterEach(() => {
  cleanup()
})

/** Two real cards of ONE session in one transcript (the multi-app shape). */
function mountTwoCards(): ReturnType<typeof render> {
  return render(React.createElement(
    React.Fragment,
    null,
    React.createElement(GenUiAppCard, {
      appId: 'app-a', title: 'App A', html: '<p>a</p>',
      indexPath: '/bundles/app-a/index.html', sessionId: SESSION,
    }),
    React.createElement(GenUiAppCard, {
      appId: 'app-b', title: 'App B', html: '<p>b</p>',
      indexPath: '/bundles/app-b/index.html', sessionId: SESSION,
    }),
  ))
}

const placeholderOf = (appId: string): Element | null =>
  document.querySelector(`[data-genui-canvas-placeholder="${appId}"]`)

describe('GenUiAppCard canvas-state reconcile (POO-341, two real cards)', () => {
  it('a sibling app\'s broadcast leaves the other card\'s placeholder alone', async () => {
    const view = mountTwoCards()
    expect(placeholderOf('app-a')).toBeNull()
    expect(placeholderOf('app-b')).toBeNull()

    // A opens on the right: A collapses to the placeholder strip, B keeps
    // its inline webview.
    await act(async () => { dispatchGenUiAppCanvasState({ sessionId: SESSION, appId: 'app-a', open: true }) })
    expect(placeholderOf('app-a')).toBeTruthy()
    expect(placeholderOf('app-b')).toBeNull()

    // B opens too: BOTH stay placeholders (the bug recomputed state per
    // broadcast, so the older card flipped back inline here).
    await act(async () => { dispatchGenUiAppCanvasState({ sessionId: SESSION, appId: 'app-b', open: true }) })
    expect(placeholderOf('app-a')).toBeTruthy()
    expect(placeholderOf('app-b')).toBeTruthy()

    // B closes: only B flips back to the inline webview — A's tab is still
    // on the right.
    await act(async () => { dispatchGenUiAppCanvasState({ sessionId: SESSION, appId: 'app-b', open: false }) })
    expect(placeholderOf('app-a')).toBeTruthy()
    expect(placeholderOf('app-b')).toBeNull()

    view.unmount()
  })

  it('a payload without `open` (old sender) opens the placeholder — absent = open', async () => {
    const view = mountTwoCards()
    await act(async () => { dispatchGenUiAppCanvasState({ sessionId: SESSION, appId: 'app-b' }) })
    expect(placeholderOf('app-b')).toBeTruthy()
    // The untargeted sibling is untouched.
    expect(placeholderOf('app-a')).toBeNull()
    view.unmount()
  })

  it('the session-level payload (appId null) reconciles BOTH cards to inline', async () => {
    const view = mountTwoCards()
    await act(async () => { dispatchGenUiAppCanvasState({ sessionId: SESSION, appId: 'app-a', open: true }) })
    await act(async () => { dispatchGenUiAppCanvasState({ sessionId: SESSION, appId: 'app-b', open: true }) })
    expect(placeholderOf('app-a')).toBeTruthy()
    expect(placeholderOf('app-b')).toBeTruthy()

    // Pane closed (the pre-POO-341 session-wide broadcast): the original
    // logic reconciles every card back to the inline webview.
    await act(async () => { dispatchGenUiAppCanvasState({ sessionId: SESSION, appId: null }) })
    expect(placeholderOf('app-a')).toBeNull()
    expect(placeholderOf('app-b')).toBeNull()
    view.unmount()
  })
})
