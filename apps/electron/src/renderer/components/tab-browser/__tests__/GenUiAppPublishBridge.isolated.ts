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
const toastInfo = mock((_message: string, _opts?: unknown) => {})
mock.module('sonner', () => ({
  toast: { success: toastSuccess, error: toastError, warning: () => {}, info: toastInfo },
}))
mock.module('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  Trans: ({ children }: { children?: unknown }) => children ?? null,
}))
// The bridge reads the optional contexts at click time and needs a committed
// scope triple for the save leg — the stubs provide it; the Main legs
// themselves are stubbed in `electronAPI` per test. POO-539: the unified save
// also reads the TabShell launcher (the device-local entry leg), so the
// context is mocked with a recording installApp the tests can assert on.
const installedApps: Array<Record<string, unknown>> = []
const installAppCalls: Array<Record<string, unknown>> = []
let spaceContextValue: Record<string, unknown> = {
  accountId: 'acc-1',
  activeProductSpaceId: 'space-1',
  productSpaceContextKey: 'acc-1|space-1',
}
mock.module('@/context/ProductSpaceContext', () => ({
  useOptionalProductSpaceContext: () => spaceContextValue,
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
  toastSuccess.mockClear()
  toastError.mockClear()
  toastInfo.mockClear()
  installedApps.length = 0
  installAppCalls.length = 0
  spaceContextValue = {
    accountId: 'acc-1',
    activeProductSpaceId: 'space-1',
    productSpaceContextKey: 'acc-1|space-1',
  }
  window.localStorage.clear()
  // The queue keeps a module-level cache — drop it so tests read fresh.
  const { __resetGenUiAppSpaceSyncForTests } = await import('@/lib/gen-ui-app-space-sync')
  __resetGenUiAppSpaceSyncForTests()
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

/** Mount the REAL bridge with the Main legs stubbed in `electronAPI`. */
function mountBridge(mainLegs: { packageGenUiAppArtifact?: (...args: unknown[]) => Promise<unknown>; myAppsCreate?: (...args: unknown[]) => Promise<unknown>; pinCanvasTab?: (...args: unknown[]) => Promise<unknown> }) {
  const original = Object.getOwnPropertyDescriptor(window, 'electronAPI')
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      packageGenUiAppArtifact: mainLegs.packageGenUiAppArtifact,
      myAppsCreate: mainLegs.myAppsCreate,
      browserArea: mainLegs.pinCanvasTab ? { pinCanvasTab: mainLegs.pinCanvasTab } : undefined,
    },
  })
  const view = render(React.createElement(GenUiAppPublishBridge))
  return {
    dispatch(request: { requestId: string; indexPath?: string; version?: number; icon?: { glyph: string; palette: number } }) {
      act(() => { window.dispatchEvent(new CustomEvent(GENUI_APP_PUBLISH_EVENT, { detail: { sessionId: 'sess-1', appId: 'app-1', title: 'Demo', ...request } })) })
    },
    restore() {
      cleanup()
      if (original) Object.defineProperty(window, 'electronAPI', original)
      else delete (window as { electronAPI?: unknown }).electronAPI
    },
  }
}

describe('GenUiAppPublishBridge mounted — the ⋯-menu save toasts its outcome (POO-341)', () => {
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

describe('GenUiAppPublishBridge mounted — the POO-539 unified save (本机入口 + 空间行 + 待补队列)', () => {
  it('a save with an indexPath runs the LOCAL leg first: audited install with sourceKey + icon + file URL', async () => {
    const harness = mountBridge({
      pinCanvasTab: async () => ({ ok: true }),
      packageGenUiAppArtifact: async () => ({ ok: true, bundleTempPath: '/tmp/poo539/bundle.zip' }),
      myAppsCreate: async () => ({ status: 201 }),
    })
    try {
      harness.dispatch({
        requestId: 'unified-ok',
        indexPath: '/home/u/sessions/sess-1/data/genui-apps/app-1/index.html',
        icon: { glyph: 'Calculator', palette: 2 },
      })
      await act(async () => {})
      expect(toastSuccess).toHaveBeenCalledWith('genui.app.savedToMyApps')
      // The device-local entry carries the merge key, the icon pick and the
      // pinned bundle URL.
      expect(installAppCalls).toEqual([{
        id: 'gen-ui-app-app-1',
        name: 'Demo',
        url: expect.stringMatching(/^file:\/\/\/.*\/app-1\/index\.html$/),
        icon: { glyph: 'Calculator', palette: 2 },
        sourceKey: 'genui:sess-1:app-1',
        type: 'webapp',
        createdAt: expect.any(Number),
        order: 1,
      }])
      expect(toastError).not.toHaveBeenCalled()
    } finally {
      harness.restore()
    }
  })

  it('an OFFLINE space leg keeps the local entry and QUEUES the save (queuedLocally)', async () => {
    const harness = mountBridge({
      pinCanvasTab: async () => ({ ok: true }),
      packageGenUiAppArtifact: async () => ({ ok: true, bundleTempPath: '/tmp/poo539/bundle.zip' }),
      myAppsCreate: async () => { throw new Error('network unreachable') },
    })
    try {
      const results: Array<Record<string, unknown>> = []
      const unsubscribe = onGenUiAppPublishResult('unified-offline', (result) => { results.push(result as Record<string, unknown>) })
      harness.dispatch({
        requestId: 'unified-offline',
        indexPath: '/home/u/sessions/sess-1/data/genui-apps/app-1/index.html',
      })
      await act(async () => {})
      unsubscribe()
      // The card hears a failure, but a DEFERRED one — the device-local
      // entry stands and the save rides the queue.
      expect(results).toEqual([{
        requestId: 'unified-offline',
        ok: false,
        error: 'network unreachable',
        errorCode: 'save-failed',
        queuedLocally: true,
      }])
      expect(installAppCalls).toHaveLength(1)
      // The queue holds the save under this context and drops it on a
      // sourceKey match (the drain's dedupe).
      const { loadPendingGenUiSaves } = await import('@/lib/gen-ui-app-space-sync')
      const saves = loadPendingGenUiSaves('v1:acc-1|space-1')
      expect(saves).toEqual([expect.objectContaining({
        sourceKey: 'genui:sess-1:app-1',
        sessionId: 'sess-1',
        appId: 'app-1',
      })])
      // The claimed request keeps the card's own inline state; the SAME
      // dispatch UNCLAIMED (the ⋯ menu) reports the queued state as a toast.
      harness.dispatch({ requestId: 'unified-offline-menu', indexPath: '/home/u/sessions/sess-1/data/genui-apps/app-1/index.html' })
      await act(async () => {})
      expect(toastInfo).toHaveBeenCalledWith('genui.app.saveQueuedOffline')
      // Dedupe by sourceKey: two failures, still one queue entry.
      expect(loadPendingGenUiSaves('v1:acc-1|space-1')).toHaveLength(1)
    } finally {
      harness.restore()
    }
  })

  it('a PERSONAL space saves device-locally only — no space leg, no queue', async () => {
    spaceContextValue = {
      accountId: 'acc-1',
      activeProductSpaceId: 'space-1',
      productSpaceContextKey: 'acc-1|space-1',
      activeProductSpace: { kind: 'personal' },
    }
    let createCalls = 0
    const harness = mountBridge({
      pinCanvasTab: async () => ({ ok: true }),
      packageGenUiAppArtifact: async () => ({ ok: true, bundleTempPath: '/tmp/poo539/bundle.zip' }),
      myAppsCreate: async () => { createCalls += 1; return { status: 201 } },
    })
    try {
      const results: Array<Record<string, unknown>> = []
      const unsubscribe = onGenUiAppPublishResult('unified-personal', (result) => { results.push(result as Record<string, unknown>) })
      harness.dispatch({
        requestId: 'unified-personal',
        indexPath: '/home/u/sessions/sess-1/data/genui-apps/app-1/index.html',
      })
      await act(async () => {})
      unsubscribe()
      expect(results).toEqual([{ requestId: 'unified-personal', ok: true, savedAsNewVersion: false }])
      expect(createCalls).toBe(0)
      expect(installAppCalls).toHaveLength(1)
      const { loadPendingGenUiSaves } = await import('@/lib/gen-ui-app-space-sync')
      expect(loadPendingGenUiSaves('v1:acc-1|space-1')).toEqual([])
    } finally {
      harness.restore()
    }
  })

  it('a failed AUDIT leaves no local entry; the space-only save still succeeds', async () => {
    const harness = mountBridge({
      pinCanvasTab: async () => ({ ok: false, error: 'bundle not found' }),
      packageGenUiAppArtifact: async () => ({ ok: true, bundleTempPath: '/tmp/poo539/bundle.zip' }),
      myAppsCreate: async () => ({ status: 201 }),
    })
    try {
      harness.dispatch({
        requestId: 'unified-audit-fail',
        indexPath: '/home/u/sessions/sess-1/data/genui-apps/app-1/index.html',
      })
      await act(async () => {})
      expect(installAppCalls).toHaveLength(0)
      expect(toastSuccess).toHaveBeenCalledWith('genui.app.savedToMyApps')
    } finally {
      harness.restore()
    }
  })
})
