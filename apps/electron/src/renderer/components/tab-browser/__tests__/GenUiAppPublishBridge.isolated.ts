/**
 * POO-341 — the app tab's ⋯ menu 「保存到空间」 result toast.
 *
 * The menu dispatches `craft:publish-genui-app` WITHOUT a result listener
 * (the inline cards register theirs before dispatching), so its outcome used
 * to vanish. The bridge claims only UNCLAIMED requestIds and toasts their
 * result — success (existing `genui.app.savedToMyApps` /
 * `genui.app.savedAsNewVersion` copy) AND failure (the same error-code
 * mapping the card uses); claimed (card-initiated) requests keep the card's
 * own inline result state and never toast.
 *
 * Real event constants + the real listener registry from GenUiAppCard. The
 * first suite exercises the watchdog as a pure module export; the second
 * mounts the REAL bridge component (ProductSpace/AppShell contexts stubbed —
 * the toast decision reads only the claim registry) and drives the full
 * chain: ⋯-menu dispatch → Main packaging stub → save → toast. Run
 * per-file:
 * `bun test ./apps/electron/src/renderer/components/tab-browser/__tests__/GenUiAppPublishBridge.isolated.ts`
 */

import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') GlobalRegistrator.register()

const {
  GENUI_APP_PUBLISH_EVENT,
  GENUI_APP_PUBLISH_RESULT_EVENT,
  dispatchGenUiAppPublishResult,
  hasGenUiAppPublishResultListener,
  onGenUiAppPublishResult,
} = await import('@polo-ai/ui/chat/GenUiAppCard')
const { watchUnclaimedPublishResult } = await import('../GenUiAppPublishBridge')

type GenUiAppPublishResult = import('@polo-ai/ui/chat/GenUiAppCard').GenUiAppPublishResult

// ── Mounted-bridge harness (toasts + i18n + contexts; the save chain runs
// against a stubbed electronAPI) ──────────────────────────────────────────────

const toastSuccess = mock((_message: string, _opts?: unknown) => {})
const toastError = mock((_message: string, _opts?: unknown) => {})
mock.module('sonner', () => ({
  toast: { success: toastSuccess, error: toastError, warning: () => {}, info: () => {} },
}))
mock.module('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  Trans: ({ children }: { children?: unknown }) => children ?? null,
}))
// The bridge reads the optional contexts at click time and needs a committed
// scope triple for the save leg — the stubs provide it; the Main legs
// themselves are stubbed in `electronAPI` per test.
mock.module('@/context/ProductSpaceContext', () => ({
  useOptionalProductSpaceContext: () => ({ accountId: 'acc-1', activeProductSpaceId: 'space-1' }),
}))
mock.module('@/context/AppShellContext', () => ({
  useOptionalAppShellContext: () => ({ activeWorkspaceId: 'ws-1' }),
}))

afterEach(() => {
  toastSuccess.mockClear()
  toastError.mockClear()
})

const { render, cleanup, act } = await import('@testing-library/react')
const React = await import('react')
const { GenUiAppPublishBridge } = await import('../GenUiAppPublishBridge')

describe('watchUnclaimedPublishResult (⋯ menu 保存到空间 result toast, POO-341)', () => {
  it('an UNCLAIMED requestId (the ⋯ menu dispatch) reports its FAILURE once', () => {
    expect(hasGenUiAppPublishResultListener('menu-save-1')).toBe(false)
    const results: GenUiAppPublishResult[] = []
    watchUnclaimedPublishResult({ requestId: 'menu-save-1' }, (result) => { results.push(result) })

    // The watchdog claimed it — the registry now says so.
    expect(hasGenUiAppPublishResultListener('menu-save-1')).toBe(true)
    dispatchGenUiAppPublishResult({ requestId: 'menu-save-1', ok: false, error: 'boom', errorCode: 'save-failed' })
    expect(results).toEqual([{ requestId: 'menu-save-1', ok: false, error: 'boom', errorCode: 'save-failed' }])

    // One-shot: a second (bogus) answer must not double-report.
    dispatchGenUiAppPublishResult({ requestId: 'menu-save-1', ok: true })
    expect(results).toHaveLength(1)
    expect(hasGenUiAppPublishResultListener('menu-save-1')).toBe(false)
  })

  it('an UNCLAIMED requestId reports SUCCESS too — with the new-version verdict', () => {
    const results: GenUiAppPublishResult[] = []
    watchUnclaimedPublishResult({ requestId: 'menu-save-2' }, (result) => { results.push(result) })
    dispatchGenUiAppPublishResult({ requestId: 'menu-save-2', ok: true, savedAsNewVersion: true })
    expect(results).toEqual([{ requestId: 'menu-save-2', ok: true, savedAsNewVersion: true }])
    expect(hasGenUiAppPublishResultListener('menu-save-2')).toBe(false)
  })

  it('a CLAIMED requestId (a card registered its listener first) is left to the card', () => {
    const cardSeen: GenUiAppPublishResult[] = []
    const unsubscribe = onGenUiAppPublishResult('card-save-1', (result) => { cardSeen.push(result) })
    expect(hasGenUiAppPublishResultListener('card-save-1')).toBe(true)

    const results: GenUiAppPublishResult[] = []
    watchUnclaimedPublishResult({ requestId: 'card-save-1' }, (result) => { results.push(result) })
    dispatchGenUiAppPublishResult({ requestId: 'card-save-1', ok: false, errorCode: 'no-active-space' })

    // The card got the answer; the watchdog never fired.
    expect(cardSeen).toHaveLength(1)
    expect(results).toHaveLength(0)
    unsubscribe()
    expect(hasGenUiAppPublishResultListener('card-save-1')).toBe(false)
  })

  it('the publish result event carries requestId filtering (registry contract parity with pin)', () => {
    // Re-asserts the pre-existing contract the registry bookkeeping rides on:
    // an unrelated requestId never reaches the handler, unsubscribes work.
    const seen: GenUiAppPublishResult[] = []
    const unsubscribe = onGenUiAppPublishResult('filter-save-1', (result) => { seen.push(result) })
    dispatchGenUiAppPublishResult({ requestId: 'other', ok: false })
    dispatchGenUiAppPublishResult({ requestId: 'filter-save-1', ok: true })
    dispatchGenUiAppPublishResult({ requestId: 'filter-save-1', ok: false })
    unsubscribe()
    dispatchGenUiAppPublishResult({ requestId: 'filter-save-1', ok: false })
    expect(seen).toEqual([
      { requestId: 'filter-save-1', ok: true },
      { requestId: 'filter-save-1', ok: false },
    ])
  })
})

describe('GenUiAppPublishBridge mounted — the ⋯-menu save toasts its outcome (POO-341)', () => {
  /** Mount the REAL bridge with the Main legs stubbed in `electronAPI`. */
  function mountBridge(mainLegs: { packageGenUiAppArtifact?: (...args: unknown[]) => Promise<unknown>; myAppsCreate?: (...args: unknown[]) => Promise<unknown> }) {
    const original = Object.getOwnPropertyDescriptor(window, 'electronAPI')
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        packageGenUiAppArtifact: mainLegs.packageGenUiAppArtifact,
        myAppsCreate: mainLegs.myAppsCreate,
      },
    })
    const view = render(React.createElement(GenUiAppPublishBridge))
    return {
      dispatch(request: { requestId: string }) {
        act(() => { window.dispatchEvent(new CustomEvent(GENUI_APP_PUBLISH_EVENT, { detail: { sessionId: 'sess-1', appId: 'app-1', title: 'Demo', ...request } })) })
      },
      restore() {
        cleanup()
        if (original) Object.defineProperty(window, 'electronAPI', original)
        else delete (window as { electronAPI?: unknown }).electronAPI
      },
    }
  }

  it('an UNCLAIMED save (⋯ menu) runs the chain and toasts SUCCESS', async () => {
    const harness = mountBridge({
      packageGenUiAppArtifact: async () => ({ ok: true, bundleTempPath: '/tmp/poo341/bundle.zip' }),
      myAppsCreate: async () => ({ status: 201 }),
    })
    try {
      expect(hasGenUiAppPublishResultListener('bridge-save-ok')).toBe(false)
      harness.dispatch({ requestId: 'bridge-save-ok' })
      // The bridge claimed the unclaimed dispatch before packaging.
      expect(hasGenUiAppPublishResultListener('bridge-save-ok')).toBe(true)
      await act(async () => {})
      expect(toastSuccess).toHaveBeenCalledWith('genui.app.savedToMyApps')
      expect(toastError).not.toHaveBeenCalled()
      expect(hasGenUiAppPublishResultListener('bridge-save-ok')).toBe(false)
    } finally {
      harness.restore()
    }
  })

  it('an UNCLAIMED save reports a PACKAGING failure as the localized error toast', async () => {
    const harness = mountBridge({
      packageGenUiAppArtifact: async () => ({ ok: false, error: 'bundle illegible' }),
    })
    try {
      harness.dispatch({ requestId: 'bridge-save-package-fail' })
      await act(async () => {})
      expect(toastError).toHaveBeenCalledWith('genui.app.saveErrorPackage')
      expect(toastSuccess).not.toHaveBeenCalled()
    } finally {
      harness.restore()
    }
  })

  it('a CLAIMED save (a card registered its listener first) never toasts — the card owns the result', async () => {
    const cardSeen: GenUiAppPublishResult[] = []
    const unsubscribe = onGenUiAppPublishResult('bridge-save-claimed', (result) => { cardSeen.push(result) })
    const harness = mountBridge({
      packageGenUiAppArtifact: async () => ({ ok: true, bundleTempPath: '/tmp/poo341/bundle.zip' }),
      myAppsCreate: async () => ({ status: 200 }),
    })
    try {
      harness.dispatch({ requestId: 'bridge-save-claimed' })
      await act(async () => {})
      // The card's own listener got the answer (savedAsNewVersion verdict
      // included); the bridge stayed silent.
      expect(cardSeen).toEqual([{ requestId: 'bridge-save-claimed', ok: true, savedAsNewVersion: true }])
      expect(toastSuccess).not.toHaveBeenCalled()
      expect(toastError).not.toHaveBeenCalled()
    } finally {
      unsubscribe()
      harness.restore()
    }
  })
})
