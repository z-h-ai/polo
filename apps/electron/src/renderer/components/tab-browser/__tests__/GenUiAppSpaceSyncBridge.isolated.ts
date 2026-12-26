/**
 * POO-539 (Q10-B) — the space-sync bridge: the durable pending-save queue the
 * unified save feeds, drained automatically once the space answers again
 * (HOME5-M-06: 离线保存 → 队列 → 联网合并，首页始终一条), plus the ONE-SHOT
 * legacy migration that walks存量「仅本机」rows into the space (HOME5-M-09).
 *
 * The REAL bridge component mounts with stubbed contexts + electronAPI; the
 * drain is triggered through the window 'online' event (the bridge's own
 * trigger — no timer waits). Run per-file:
 * `bun test ./apps/electron/src/renderer/components/tab-browser/__tests__/GenUiAppSpaceSyncBridge.isolated.ts`
 */

import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') GlobalRegistrator.register()

const toastSuccess = mock((_message: string, _opts?: unknown) => {})
const toastError = mock((_message: string, _opts?: unknown) => {})
mock.module('sonner', () => ({
  toast: { success: toastSuccess, error: toastError, warning: () => {}, info: () => {} },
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
    activeProductSpace: { kind: 'enterprise' },
  }),
}))
mock.module('@/context/AppShellContext', () => ({
  useOptionalAppShellContext: () => ({ activeWorkspaceId: 'ws-1' }),
}))

// The launcher the bridge reads: a mutable list the tests seed per case.
const installedApps: Array<Record<string, unknown>> = []
const installAppCalls: Array<Record<string, unknown>> = []
mock.module('@/context/TabShellContext', () => ({
  useTabShell: () => ({
    installedApps,
    installApp: async (app: Record<string, unknown>) => {
      installAppCalls.push(app)
      // Mirror the real installApp: replace by id.
      const id = app.id as string
      const index = installedApps.findIndex(candidate => candidate.id === id)
      if (index >= 0) installedApps[index] = app
      else installedApps.push(app)
    },
    openApp: () => {},
    removeApp: async () => {},
    isReady: true,
  }),
}))

afterEach(async () => {
  toastSuccess.mockClear()
  toastError.mockClear()
  installedApps.length = 0
  installAppCalls.length = 0
  window.localStorage.clear()
  const { __resetGenUiAppSpaceSyncForTests } = await import('@/lib/gen-ui-app-space-sync')
  __resetGenUiAppSpaceSyncForTests()
})

const { render, cleanup, act } = await import('@testing-library/react')
const React = await import('react')
const { GenUiAppSpaceSyncBridge } = await import('../GenUiAppSpaceSyncBridge')
const {
  enqueuePendingGenUiSave,
  loadGenUiLegacyMigrationDone,
  loadPendingGenUiSaves,
} = await import('@/lib/gen-ui-app-space-sync')

const CONTEXT = 'v1:acc-1|space-1'

interface MainLegs {
  myAppsList?: (...args: unknown[]) => Promise<unknown>
  packageGenUiAppArtifact?: (...args: unknown[]) => Promise<unknown>
  myAppsCreate?: (...args: unknown[]) => Promise<unknown>
}

/** Mount the real bridge with the Main legs stubbed; returns the recorded
 * create payloads and the online-event drain trigger. */
function mountBridge(mainLegs: MainLegs) {
  const createPayloads: Array<Record<string, unknown>> = []
  const original = Object.getOwnPropertyDescriptor(window, 'electronAPI')
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      myAppsList: mainLegs.myAppsList ?? (async () => ({ productSpaceId: 'space-1', apps: [] })),
      packageGenUiAppArtifact: mainLegs.packageGenUiAppArtifact
        ?? (async () => ({ ok: true, bundleTempPath: '/tmp/poo539/bundle.zip' })),
      myAppsCreate: mainLegs.myAppsCreate
        ?? (async (request: Record<string, unknown>) => {
          createPayloads.push(request)
          return { status: 201 }
        }),
    },
  })
  render(React.createElement(GenUiAppSpaceSyncBridge))
  return {
    createPayloads,
    async drainOnline() {
      await act(async () => {
        window.dispatchEvent(new Event('online'))
        // The drain awaits its RPC chain; let the promise queue settle.
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
      })
    },
    restore() {
      cleanup()
      if (original) Object.defineProperty(window, 'electronAPI', original)
      else delete (window as { electronAPI?: unknown }).electronAPI
    },
  }
}

describe('GenUiAppSpaceSyncBridge — the pending-save drain (HOME5-M-06)', () => {
  it('offline leaves the queue untouched; back online the save lands, the queue empties and the home is notified', async () => {
    enqueuePendingGenUiSave(CONTEXT, {
      sourceKey: 'genui:sess-1:app-1',
      sessionId: 'sess-1',
      appId: 'app-1',
      title: 'Demo',
      enqueuedAt: 1000,
    })
    // The space is unreachable: the probe fails and NOTHING changes.
    let reachable = false
    const harness = mountBridge({
      myAppsList: async () => {
        if (!reachable) throw new Error('network unreachable')
        return { productSpaceId: 'space-1', apps: [] }
      },
    })
    try {
      await harness.drainOnline()
      expect(loadPendingGenUiSaves(CONTEXT)).toHaveLength(1)
      expect(harness.createPayloads).toEqual([])

      // The network returns: the queued save lands (package → create with
      // the sourceKey) and the queue empties.
      reachable = true
      await harness.drainOnline()
      expect(harness.createPayloads).toEqual([expect.objectContaining({
        accountId: 'acc-1',
        workspaceId: 'ws-1',
        productSpaceId: 'space-1',
        sourceKey: 'genui:sess-1:app-1',
        name: 'Demo',
      })])
      expect(loadPendingGenUiSaves(CONTEXT)).toEqual([])
    } finally {
      harness.restore()
    }
  })

  it('a failed create stops the drain and records the attempt (the queue never burns)', async () => {
    enqueuePendingGenUiSave(CONTEXT, {
      sourceKey: 'genui:sess-1:app-1',
      sessionId: 'sess-1',
      appId: 'app-1',
      title: 'Demo',
      enqueuedAt: 1000,
    })
    enqueuePendingGenUiSave(CONTEXT, {
      sourceKey: 'genui:sess-2:app-2',
      sessionId: 'sess-2',
      appId: 'app-2',
      title: 'Second',
      enqueuedAt: 2000,
    })
    const harness = mountBridge({
      myAppsCreate: async (request: unknown) => {
        if ((request as { sourceKey?: string }).sourceKey === 'genui:sess-1:app-1') throw new Error('space restricted')
        return { status: 201 }
      },
    })
    try {
      await harness.drainOnline()
      // The FIRST (oldest) entry failed: the drain stopped before app-2.
      expect(harness.createPayloads).toEqual([])
      const saves = loadPendingGenUiSaves(CONTEXT)
      expect(saves).toHaveLength(2)
      expect(saves.find(save => save.sourceKey === 'genui:sess-1:app-1')).toMatchObject({ attempts: 1 })
    } finally {
      harness.restore()
    }
  })

  it('a landed save backfills the local twin\'s sourceKey so the home merge folds the rows', async () => {
    installedApps.push({
      id: 'gen-ui-app-app-1',
      name: 'Demo',
      url: 'file:///s/sess-1/data/genui-apps/app-1/index.html',
      type: 'webapp',
      createdAt: 1,
      order: 1,
      // A legacy-enqueued row: no sourceKey yet.
    })
    enqueuePendingGenUiSave(CONTEXT, {
      sourceKey: 'genui:sess-1:app-1',
      sessionId: 'sess-1',
      appId: 'app-1',
      title: 'Demo',
      enqueuedAt: 1000,
    })
    const harness = mountBridge({})
    try {
      await harness.drainOnline()
      expect(loadPendingGenUiSaves(CONTEXT)).toEqual([])
      const localApp = installedApps.find(app => app.id === 'gen-ui-app-app-1')
      expect(localApp).toMatchObject({ sourceKey: 'genui:sess-1:app-1' })
      expect(installAppCalls).toEqual([expect.objectContaining({
        id: 'gen-ui-app-app-1',
        sourceKey: 'genui:sess-1:app-1',
      })])
    } finally {
      harness.restore()
    }
  })
})

describe('GenUiAppSpaceSyncBridge — the one-shot legacy migration (HOME5-M-09)', () => {
  it('a row whose space twin exists is REKEYED locally; a lone row is enqueued; the marker prevents re-runs', async () => {
    installedApps.push(
      {
        id: 'gen-ui-app-app-1',
        name: '有空间行的存量应用',
        url: 'file:///s/sess-1/data/genui-apps/app-1/index.html',
        type: 'webapp',
        createdAt: 1,
        order: 1,
      },
      {
        id: 'gen-ui-app-app-2',
        name: '仅本机的存量应用',
        url: 'file:///s/sess-2/data/genui-apps/app-2/index.html',
        type: 'webapp',
        createdAt: 2,
        order: 2,
      },
    )
    const harness = mountBridge({
      myAppsList: async () => ({
        productSpaceId: 'space-1',
        apps: [{ appId: 'row-1', sourceKey: 'genui:sess-1:app-1' }],
      }),
    })
    try {
      await harness.drainOnline()
      // app-1: folded into its existing space row (local write only). app-2:
      // its queued create landed, and the drain backfilled the local twin's
      // sourceKey so the home merge folds the rows.
      expect(installAppCalls).toEqual([
        expect.objectContaining({ id: 'gen-ui-app-app-1', sourceKey: 'genui:sess-1:app-1' }),
        expect.objectContaining({ id: 'gen-ui-app-app-2', sourceKey: 'genui:sess-2:app-2' }),
      ])
      // app-2: the same pass carries it into the space through the queue.
      expect(harness.createPayloads).toEqual([expect.objectContaining({
        sourceKey: 'genui:sess-2:app-2',
        name: '仅本机的存量应用',
      })])
      expect(loadPendingGenUiSaves(CONTEXT)).toEqual([])
      expect(loadGenUiLegacyMigrationDone(CONTEXT)).toBe(true)

      // The marker holds: a second drain re-plans nothing.
      installAppCalls.length = 0
      harness.createPayloads.length = 0
      await harness.drainOnline()
      expect(installAppCalls).toEqual([])
      expect(harness.createPayloads).toEqual([])
    } finally {
      harness.restore()
    }
  })

  it('a row whose bundle no longer parses is SKIPPED (stays device-local, no marker block)', async () => {
    installedApps.push({
      id: 'gen-ui-app-app-9',
      name: '解析不出的存量应用',
      url: 'https://example.com/app',
      type: 'webapp',
      createdAt: 1,
      order: 1,
    })
    const harness = mountBridge({})
    try {
      await harness.drainOnline()
      expect(installAppCalls).toEqual([])
      expect(harness.createPayloads).toEqual([])
      // The pass still completed: the marker is set (the unparseable row is
      // not retried forever).
      expect(loadGenUiLegacyMigrationDone(CONTEXT)).toBe(true)
    } finally {
      harness.restore()
    }
  })
})
