import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { setupI18n } from '@polo-ai/shared/i18n'
import * as React from 'react'

/**
 * POO-367 review round (P2-7f) — the provider-side write gate:
 * `useProjectShareCapability`. The entries only render when this reads
 * `canShare === true` off the active project scope; a missing scope, a
 * capabilities failure or canShare=false all read false (fail closed), and
 * a scope change re-reads. The bridge seam next door is asserted to be
 * null unless a project-scoped host publishes (the personal-session posture).
 * Run per-file: `bun test ./apps/electron/src/renderer/components/project-context/__tests__/useProjectShareCapability.isolated.ts`
 */

if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
setupI18n()

mock.module('sonner', () => ({
  toast: Object.assign((message: string) => message, { success: () => {}, error: () => {} }),
  Toaster: () => null,
}))
mock.module('@/lib/client-workbench-style', () => ({
  useClientWorkbenchStyle: () => ({}),
  useClientMaterialScope: () => ({}),
}))

const { act, cleanup, render } = await import('@testing-library/react')
const { createElement } = await import('react')
const { I18nextProvider } = await import('react-i18next')
const { i18n } = await import('@polo-ai/shared/i18n')
const { useProjectShareCapability } = await import('../useProjectShareCapability')
const { getSaveToProjectBridge, setSaveToProjectBridge } = await import('../useProjectFileUpload')
// POO-358 × POO-367 merge integration: the gate reads the SHARED capability
// store now — each scenario needs an empty store so a previous answer never
// short-circuits the wire read under test.
const { resetProjectCapabilitiesCacheForTests } = await import('../useProjectAssets')

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))
async function until(predicate: () => boolean, maxTicks = 200): Promise<void> {
  for (let tick = 0; tick < maxTicks; tick++) {
    if (predicate()) return
    await flush()
  }
  throw new Error('condition not reached')
}

type CapabilitiesAnswer = { canShare: boolean } | Error

let capabilitiesAnswer: CapabilitiesAnswer = { canShare: true }
const capabilityCalls: Array<Record<string, unknown>> = []

Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: {
    pcListCapabilities: async (rpc: Record<string, unknown>) => {
      capabilityCalls.push(rpc)
      if (capabilitiesAnswer instanceof Error) throw capabilitiesAnswer
      return { featureEnabled: true, limits: { maxUploadBytes: 1000 }, ...capabilitiesAnswer }
    },
  },
})

const SCOPE = { workspaceId: 'ws-cap', productSpaceId: 'ps-1', projectId: 'pj-cap' }

afterEach(() => {
  cleanup()
  capabilitiesAnswer = { canShare: true }
  capabilityCalls.length = 0
  setSaveToProjectBridge(null)
  resetProjectCapabilitiesCacheForTests()
})

describe('useProjectShareCapability (POO-367 review P2-7f)', () => {
  it('reads false until capabilities speak, true only when canShare', async () => {
    const state: { value: boolean } = { value: false }
    function Harness() {
      state.value = useProjectShareCapability(SCOPE)
      return null
    }
    render(createElement(I18nextProvider, { i18n }, createElement(Harness)))
    expect(state.value).toBe(false) // fail closed while loading
    await until(() => state.value === true)
    expect(capabilityCalls[0]).toMatchObject({ workspaceId: 'ws-cap', productSpaceId: 'ps-1', projectId: 'pj-cap' })
  })

  it('canShare=false and a capabilities FAILURE both read false', async () => {
    const state: { value: boolean } = { value: false }
    function Harness() {
      state.value = useProjectShareCapability(SCOPE)
      return null
    }
    capabilitiesAnswer = { canShare: false }
    render(createElement(I18nextProvider, { i18n }, createElement(Harness)))
    await until(() => capabilityCalls.length === 1)
    await until(() => state.value === false)

    cleanup()
    // The shared store cached the canShare=false SUCCESS above; clearing it
    // is what lets the failure scenario issue its own wire read.
    resetProjectCapabilitiesCacheForTests()
    capabilityCalls.length = 0
    capabilitiesAnswer = new Error('network down')
    const state2: { value: boolean } = { value: false }
    function Harness2() {
      state2.value = useProjectShareCapability(SCOPE)
      return null
    }
    render(createElement(I18nextProvider, { i18n }, createElement(Harness2)))
    await until(() => capabilityCalls.length === 1)
    await until(() => state2.value === false)
    expect(state2.value).toBe(false)
  })

  it('a missing scope never calls capabilities and stays false (个人会话)', async () => {
    const state: { value: boolean } = { value: false }
    function Harness() {
      state.value = useProjectShareCapability(null)
      return null
    }
    render(createElement(I18nextProvider, { i18n }, createElement(Harness)))
    await act(async () => { await flush() })
    await until(() => state.value === false)
    expect(capabilityCalls).toHaveLength(0)
    // And with no project-scoped host there is no published bridge either.
    expect(getSaveToProjectBridge()).toBeNull()
  })

  it('a scope change re-reads with the new ids', async () => {
    const harness: { scope: typeof SCOPE | null; value: boolean } = { scope: SCOPE, value: false }
    function Harness() {
      harness.value = useProjectShareCapability(harness.scope)
      return null
    }
    const view = render(createElement(I18nextProvider, { i18n }, createElement(Harness)))
    await until(() => harness.value === true)
    harness.scope = { workspaceId: 'ws-cap', productSpaceId: 'ps-2', projectId: 'pj-cap-2' }
    view.rerender(createElement(I18nextProvider, { i18n }, createElement(Harness)))
    await until(() => capabilityCalls.some((call) => call.projectId === 'pj-cap-2'))
    await until(() => harness.value === true)
    expect(capabilityCalls[capabilityCalls.length - 1]).toMatchObject({ projectId: 'pj-cap-2' })
  })
})
