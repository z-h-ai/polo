/**
 * POO-265 U5 r1 (review Minor6) — the ⋯ menu 「固定到标签页」 failure toast.
 *
 * The canvas tab's menu dispatches `craft:pin-genui-app` WITHOUT a result
 * listener (the inline cards register theirs before dispatching), so its
 * failures used to vanish. The bridge claims only UNCLAIMED requestIds and
 * toasts their failures (existing `genui.app.pinFailed` copy); claimed
 * (card-initiated) requests keep the card's inline error and never toast.
 *
 * Real event constants + the real listener registry from GenUiAppCard. The
 * first suite exercises the watchdog as a pure module export; the second
 * (POO-539) mounts the REAL bridge to pin the unified save's local leg: the
 * launcher entry carries the sourceKey + icon pick, and an ENTERPRISE space
 * also gets the my-apps row in the same step (a failure queues it; a
 * personal space never saves to a space list). Run per-file:
 * `bun test ./apps/electron/src/renderer/components/tab-browser/__tests__/GenUiAppPinBridge.isolated.ts`
 */

import { afterEach, describe, expect, it, mock } from 'bun:test'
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

// ── POO-539: the mounted bridge — the pin's unified-save leg ────────────────

const installedApps: Array<Record<string, unknown>> = []
const installAppCalls: Array<Record<string, unknown>> = []
let spaceKind = 'enterprise' as 'personal' | 'enterprise' | null
mock.module('sonner', () => ({
  toast: { success: () => {}, error: () => {}, warning: () => {}, info: () => {} },
}))
mock.module('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  Trans: ({ children }: { children?: unknown }) => children ?? null,
}))
mock.module('@/context/ProductSpaceContext', () => ({
  useOptionalProductSpaceContext: () => ({
    accountId: 'acc-1',
    activeProductSpaceId: 'space-1',
    productSpaceContextKey: 'acc-1|space-1',
    activeProductSpace: { kind: spaceKind },
  }),
}))
mock.module('@/context/AppShellContext', () => ({
  useOptionalAppShellContext: () => ({ activeWorkspaceId: 'ws-1' }),
}))
mock.module('@/context/TabShellContext', () => ({
  useTabShell: () => ({
    installedApps,
    installApp: async (app: Record<string, unknown>) => { installAppCalls.push(app) },
    openApp: () => {},
    removeApp: async () => {},
    isReady: true,
  }),
}))

afterEach(async () => {
  installedApps.length = 0
  installAppCalls.length = 0
  spaceKind = 'enterprise'
  window.localStorage.clear()
  const { __resetGenUiAppSpaceSyncForTests } = await import('@/lib/gen-ui-app-space-sync')
  __resetGenUiAppSpaceSyncForTests()
})

const { render, cleanup, act } = await import('@testing-library/react')
const React = await import('react')
const { GenUiAppPinBridge } = await import('../GenUiAppPinBridge')
const { GENUI_APP_PIN_EVENT } = await import('@polo-ai/ui/chat/GenUiAppCard')
const {
  loadPendingGenUiSaves,
} = await import('@/lib/gen-ui-app-space-sync')

const CONTEXT = 'v1:acc-1|space-1'
const INDEX_PATH = '/home/u/sessions/sess-1/data/genui-apps/app-1/index.html'

describe('GenUiAppPinBridge mounted — the unified save leg (POO-539 Q10-B)', () => {
  function mountBridge(mainLegs: { pinCanvasTab?: (...args: unknown[]) => Promise<unknown>; packageGenUiAppArtifact?: (...args: unknown[]) => Promise<unknown>; myAppsCreate?: (...args: unknown[]) => Promise<unknown> }) {
    const createPayloads: Array<Record<string, unknown>> = []
    const original = Object.getOwnPropertyDescriptor(window, 'electronAPI')
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        browserArea: { pinCanvasTab: mainLegs.pinCanvasTab ?? (async () => ({ ok: true })) },
        packageGenUiAppArtifact: mainLegs.packageGenUiAppArtifact
          ?? (async () => ({ ok: true, bundleTempPath: '/tmp/poo539/bundle.zip' })),
        myAppsCreate: mainLegs.myAppsCreate ?? (async (request: Record<string, unknown>) => {
          createPayloads.push(request)
          return { status: 201 }
        }),
      },
    })
    render(React.createElement(GenUiAppPinBridge))
    return {
      createPayloads,
      pin(request: { requestId: string; icon?: { glyph: string; palette: number } }) {
        act(() => {
          window.dispatchEvent(new CustomEvent(GENUI_APP_PIN_EVENT, {
            detail: { requestId: request.requestId, sessionId: 'sess-1', appId: 'app-1', title: 'Demo', indexPath: INDEX_PATH, ...request },
          }))
        })
      },
      restore() {
        cleanup()
        if (original) Object.defineProperty(window, 'electronAPI', original)
        else delete (window as { electronAPI?: unknown }).electronAPI
      },
    }
  }

  it('the pinned entry carries the sourceKey + icon, and an enterprise space also gets the my-apps row', async () => {
    const harness = mountBridge({})
    try {
      const results: unknown[] = []
      const unsubscribe = onGenUiAppPinResult('pin-unified-ok', (result) => { results.push(result) })
      harness.pin({ requestId: 'pin-unified-ok', icon: { glyph: 'Gamepad2', palette: 0 } })
      await act(async () => {})
      unsubscribe()
      expect(results).toEqual([{ requestId: 'pin-unified-ok', ok: true }])
      expect(installAppCalls).toEqual([expect.objectContaining({
        id: 'gen-ui-app-app-1',
        name: 'Demo',
        url: expect.stringMatching(/^file:\/\/\/.*\/app-1\/index\.html$/),
        icon: { glyph: 'Gamepad2', palette: 0 },
        sourceKey: 'genui:sess-1:app-1',
        type: 'webapp',
      })])
      expect(harness.createPayloads).toEqual([expect.objectContaining({
        accountId: 'acc-1',
        productSpaceId: 'space-1',
        sourceKey: 'genui:sess-1:app-1',
        icon: { glyph: 'Gamepad2', palette: 0 },
      })])
      expect(loadPendingGenUiSaves(CONTEXT)).toEqual([])
    } finally {
      harness.restore()
    }
  })

  it('a failing space leg keeps the pin ok:true and rides the pending queue', async () => {
    const harness = mountBridge({
      myAppsCreate: async () => { throw new Error('offline') },
    })
    try {
      const results: unknown[] = []
      const unsubscribe = onGenUiAppPinResult('pin-unified-offline', (result) => { results.push(result) })
      harness.pin({ requestId: 'pin-unified-offline' })
      await act(async () => {})
      unsubscribe()
      // The LOCAL save succeeded — the pin is ok; the space leg queued.
      expect(results).toEqual([{ requestId: 'pin-unified-offline', ok: true }])
      expect(installAppCalls).toHaveLength(1)
      expect(loadPendingGenUiSaves(CONTEXT)).toEqual([expect.objectContaining({
        sourceKey: 'genui:sess-1:app-1',
      })])
    } finally {
      harness.restore()
    }
  })

  it('a PERSONAL space never saves into a space list (spec D6)', async () => {
    spaceKind = 'personal'
    const harness = mountBridge({})
    try {
      let createCalls = 0
      const originalCreate = Object.getOwnPropertyDescriptor(window.electronAPI, 'myAppsCreate')
      Object.defineProperty(window.electronAPI, 'myAppsCreate', {
        configurable: true,
        value: async () => { createCalls += 1; return { status: 201 } },
      })
      try {
        const results: unknown[] = []
        const unsubscribe = onGenUiAppPinResult('pin-personal', (result) => { results.push(result) })
        harness.pin({ requestId: 'pin-personal' })
        await act(async () => {})
        unsubscribe()
        expect(results).toEqual([{ requestId: 'pin-personal', ok: true }])
        expect(createCalls).toBe(0)
        expect(installAppCalls).toHaveLength(1)
        expect(loadPendingGenUiSaves(CONTEXT)).toEqual([])
      } finally {
        if (originalCreate) Object.defineProperty(window.electronAPI, 'myAppsCreate', originalCreate)
      }
    } finally {
      harness.restore()
    }
  })
})
