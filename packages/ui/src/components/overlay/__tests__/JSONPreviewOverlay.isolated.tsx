/**
 * POO-585 复查 fix — JSONPreviewOverlay in a tabbed host (the file had no
 * isolated tests before; these pin the P0 ping-pong shape and the menu-action
 * contract).
 *
 * P0 shape (reviewer-verified with real-component probes, 204 renders/1.5s +
 * React #185): the FilePreviewPane JSON branch parsed the file text INLINE
 * every render, so `data` arrived with a fresh identity per render; the
 * [data]-keyed copy-all action memo republished in a loop whose deferred
 * id-only clear wiped the re-publish, and the emit → parent re-render →
 * fresh parse → re-publish chain ping-ponged to the nested-update limit on
 * ANY read-only json tab. The action is now mount-stable (the latest parsed
 * document rides a ref), so a subscribed inline-parse parent renders exactly
 * twice on mount (initial + the publish emit) and never again.
 *
 * Regression failure mode note: with the pre-fix hook the loop below is a
 * pure microtask livelock under act — the test HANGS (no macrotask, hence no
 * bun timeout, ever fires) instead of failing. If this file hangs, the
 * ping-pong came back.
 *
 * Run per-file: `bun test ./packages/ui/src/components/overlay/__tests__/JSONPreviewOverlay.isolated.tsx`
 */

import { afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') GlobalRegistrator.register()

const { render, screen, cleanup, act, waitFor } = await import('@testing-library/react')
const { createElement, useState } = await import('react')
const { setupI18n, i18n } = await import('@polo-ai/shared/i18n')
const { I18nextProvider } = await import('react-i18next')
const { JSONPreviewOverlay } = await import('../JSONPreviewOverlay')
const { createViewerChromeRegistry, ViewerChromeProvider, useViewerChromeLayout } = await import('../viewer-chrome')

beforeAll(async () => {
  setupI18n().changeLanguage('en')
})

afterEach(cleanup)

function stubClipboard(writeText: (text: string) => Promise<void>) {
  const calls: string[] = []
  Object.defineProperty(globalThis.navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async (text: string) => { calls.push(text); await writeText(text) } },
  })
  return calls
}

/** Yield past the deferred-clear microtask (and any settle re-render). */
async function flushDeferredClear(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

afterEach(() => {
  Reflect.deleteProperty(globalThis.navigator, 'clipboard')
})

describe('JSONPreviewOverlay in a tabbed host (POO-585 复查 P0)', () => {
  it('an inline-parse parent settles at exactly 2 renders; the menu stays copy-all (P0 ping-pong shape)', async () => {
    stubClipboard(async () => {})
    const registry = createViewerChromeRegistry()
    const renders: number[] = []
    // The FilePreviewPane shape: a registry SUBSCRIBING parent (a publish
    // emit re-renders it) that parses the file text inline — fresh `data`
    // identity on every render.
    function InlineParseParent({ json }: { json: string }) {
      useViewerChromeLayout()
      renders.push(renders.length + 1)
      const data: unknown = JSON.parse(json)
      return createElement(JSONPreviewOverlay, { isOpen: true, embedded: true, onClose: () => {}, data })
    }
    let bumpParent: (n: number) => void = () => {}
    function Harness({ json }: { json: string }) {
      const [, setN] = useState(0)
      bumpParent = (n: number) => setN(() => n)
      return createElement(ViewerChromeProvider, { registry }, createElement(InlineParseParent, { json }))
    }
    const view = render(createElement(I18nextProvider, { i18n }, createElement(Harness, { json: '{"a":1}' })))
    await flushDeferredClear()

    // The reviewer-verified fixed target: exactly 2 renders — the mount, then
    // the one publish emit; the emit re-render's fresh parse must NOT churn
    // the (mount-stable) action and must not re-publish.
    expect(renders.length).toBe(2)
    expect(registry.getMenuActions().map((action) => action.id)).toEqual(['copy-all'])

    // Drive parent re-renders: each parses a FRESH object. No loop, no #185.
    act(() => { bumpParent(1) })
    await flushDeferredClear()
    act(() => { bumpParent(2) })
    await flushDeferredClear()
    expect(renders.length).toBe(4) // exactly one render per bump — no emit cascade
    expect(registry.getMenuActions().map((action) => action.id)).toEqual(['copy-all'])

    view.unmount()
    await flushDeferredClear()
    expect(registry.getMenuActions()).toEqual([])
  })

  it('the published copy-all run copies the LATEST data (not the mount snapshot)', async () => {
    const calls = stubClipboard(async () => {})
    const registry = createViewerChromeRegistry()
    function InlineParseParent({ json }: { json: string }) {
      const data: unknown = JSON.parse(json)
      return createElement(JSONPreviewOverlay, { isOpen: true, embedded: true, onClose: () => {}, data })
    }
    const view = render(
      createElement(I18nextProvider, { i18n },
        createElement(ViewerChromeProvider, { registry }, createElement(InlineParseParent, { json: '{"v":1}' })),
      ),
    )
    await flushDeferredClear()

    act(() => {
      view.rerender(
        createElement(I18nextProvider, { i18n },
          createElement(ViewerChromeProvider, { registry }, createElement(InlineParseParent, { json: '{"v":42}' })),
        ),
      )
    })
    await flushDeferredClear()

    // Same id (menu surface unchanged), fresh run closure reading the ref.
    const actions = registry.getMenuActions()
    expect(actions).toHaveLength(1)
    expect(actions[0]!.id).toBe('copy-all')
    await waitFor(() => {
      actions[0]!.run()
      expect(calls).toEqual([JSON.stringify({ v: 42 }, null, 2)])
    })
    view.unmount()
    await flushDeferredClear()
    expect(registry.getMenuActions()).toEqual([])
  })

  it('a modal overlay inside a host provider (embedded=false) never touches the registry (P2-3 unchanged)', async () => {
    stubClipboard(async () => {})
    const registry = createViewerChromeRegistry()
    const view = render(
      createElement(I18nextProvider, { i18n },
        createElement(ViewerChromeProvider, { registry },
          createElement(JSONPreviewOverlay, { isOpen: true, onClose: () => {}, data: { a: 1 } }),
        ),
      ),
    )
    await flushDeferredClear()
    expect(registry.getMenuActions()).toEqual([])
    view.unmount()
    await flushDeferredClear()
    expect(registry.getMenuActions()).toEqual([])
  })

  it('outside a host the JSON document renders in place (非页签宿主零改动)', () => {
    stubClipboard(async () => {})
    render(
      createElement(I18nextProvider, { i18n },
        createElement(JSONPreviewOverlay, { isOpen: true, onClose: () => {}, data: { alpha: 1 }, title: 'sample.json' }),
      ),
    )
    expect(screen.getByText('sample.json')).not.toBeNull()
  })
})
