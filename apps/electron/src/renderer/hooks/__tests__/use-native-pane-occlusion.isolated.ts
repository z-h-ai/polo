/**
 * POO-198 — the sidebar occlusion coordinator's decision logic.
 *
 * The pane's native views must yield whenever DOM paints over them and come
 * back when it clears. The hit test itself is stubbed (elementFromPoint +
 * getBoundingClientRect) so the assertions are about the *rule* — a painting
 * element above the surface occludes, a transparent pointer guard and the
 * pane's own DOM do not — not about HappyDOM's layout fidelity.
 *
 * U4b r1 M4 (determinism): happy-dom 20.11.1 keeps a MutationObserver's
 * dispatch closure in a WeakRef (MutationObserverListener.js:29), so a
 * listener registered in an earlier synchronous job can be silently dropped
 * after any GC — the old「揭开」steps waited on cross-await MutationObserver
 * delivery and flaked with machine load (8/13 green idle, ~3/8 under load;
 * forcing GC between steps made it 0/13). Every step now triggers the scan
 * through a channel the hook listens to SYNCHRONOUSLY (the window resize
 * listener) in the same `act` as the DOM change; the portal-mutation path
 * keeps dedicated coverage with `observe()` and the mutation in the SAME
 * synchronous segment, which happy-dom guarantees. Assertion CONTENT is
 * unchanged — same call sequences, same values.
 * Run per-file: `bun test ./apps/electron/src/renderer/hooks/__tests__/use-native-pane-occlusion.isolated.ts`
 */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') {
  GlobalRegistrator.register({
    settings: {
      navigator: {
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      },
    },
  })
}

if (typeof (globalThis as any).ResizeObserver === 'undefined') {
  ;(globalThis as any).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
}

// Scan synchronously: every schedule() is a decision we can assert right after
// the DOM change that caused it. Returning 0 (never a live frame id) mirrors
// the real contract that the id is only meaningful while the frame is pending.
;(globalThis as any).requestAnimationFrame = (cb: FrameRequestCallback) => {
  cb(0)
  return 0
}
;(globalThis as any).cancelAnimationFrame = () => {}

// --- electronAPI capture ------------------------------------------------------

const occlusionCalls: Array<[string, boolean]> = []

Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: {
    browserPane: {
      setEmbedOcclusion: async (...args: [boolean]) => {
        occlusionCalls.push(['browserPane', ...args])
      },
    },
    canvasPane: {
      setEmbedOcclusion: async (...args: [boolean]) => {
        occlusionCalls.push(['canvasPane', ...args])
      },
    },
  },
})

const { render, cleanup, act } = await import('@testing-library/react')
const { createElement, useRef } = await import('react')
const { useNativePaneOcclusion } = await import('../use-native-pane-occlusion')

/** Surface rect every probe lands in, and the element the hit test reports. */
const SURFACE_RECT = { left: 900, top: 60, width: 420, height: 700, right: 1320, bottom: 760, x: 900, y: 60, toJSON: () => ({}) }
let hitElement: Element | null = null

function buildPane() {
  const appRoot = document.createElement('div')
  appRoot.id = 'root'
  const paneRoot = document.createElement('div')
  appRoot.appendChild(paneRoot)
  const surface = document.createElement('div')
  surface.setAttribute('data-native-surface', 'true')
  paneRoot.appendChild(surface)
  surface.getBoundingClientRect = () => ({ ...SURFACE_RECT } as DOMRect)
  document.body.appendChild(appRoot)
  return { appRoot, paneRoot, surface }
}

function mountPane(paneRoot: HTMLElement, visible = true, activeSurfaceId: string | null = null) {
  function Host({ vis, id }: { vis: boolean; id: string | null }) {
    const ref = useRef<HTMLElement | null>(paneRoot)
    useNativePaneOcclusion(ref, vis, id)
    return null
  }
  const view = render(createElement(Host, { vis: visible, id: activeSurfaceId }))
  return (nextVisible: boolean, nextActiveSurfaceId: string | null) => {
    view.rerender(createElement(Host, { vis: nextVisible, id: nextActiveSurfaceId }))
  }
}

/**
 * U4b r1 M4: uncover through the hook's SYNCHRONOUS trigger — removing the
 * overlay and firing the window resize the hook listens to land in the same
 * `act`, so the scan never depends on happy-dom's MutationObserver delivery
 * across an await boundary (the WeakRef/GC flake, see the file header).
 */
async function uncover(overlay: HTMLElement) {
  await act(async () => {
    overlay.remove()
    window.dispatchEvent(new Event('resize'))
  })
}

beforeEach(() => {
  document.body.innerHTML = ''
  occlusionCalls.length = 0
  hitElement = null
  document.elementFromPoint = () => hitElement
})

afterEach(() => {
  cleanup()
  document.body.innerHTML = ''
})

describe('useNativePaneOcclusion (POO-198)', () => {
  it('an overlay painting over the surface sends both panes to Main, and its removal brings them back', async () => {
    const { paneRoot } = buildPane()
    const overlay = document.createElement('div')
    overlay.style.backgroundColor = 'rgb(250, 250, 251)'
    document.body.appendChild(overlay)
    hitElement = overlay

    // POO-265 U4b: the browser-side report is scoped to the ACTIVE area tab —
    // the pane always passes it; this test exercises the single-tab case.
    mountPane(paneRoot, true, 'tab-a')
    await act(async () => {})

    expect(occlusionCalls).toEqual([
      ['browserPane', true],
      ['canvasPane', true],
    ])

    // The overlay unmounts (portal removal) → the hit test falls back to the
    // pane's own DOM → the views come back.
    hitElement = paneRoot
    await uncover(overlay)

    expect(occlusionCalls).toEqual([
      ['browserPane', true],
      ['canvasPane', true],
      ['browserPane', false],
      ['canvasPane', false],
    ])
  })

  it('a transparent pointer guard over the surface (the sash drag mask) does not occlude', async () => {
    const { paneRoot } = buildPane()
    const mask = document.createElement('div')
    mask.style.backgroundColor = 'rgba(0, 0, 0, 0)'
    document.body.appendChild(mask)
    hitElement = mask

    mountPane(paneRoot)
    await act(async () => {})

    expect(occlusionCalls).toEqual([])
  })

  it('the pane covering its own surface and a hidden pane both stay inert', async () => {
    const { paneRoot } = buildPane()
    hitElement = paneRoot
    mountPane(paneRoot)
    await act(async () => {})
    expect(occlusionCalls).toEqual([])

    cleanup()
    occlusionCalls.length = 0
    const overlay = document.createElement('div')
    overlay.style.backgroundColor = 'rgb(250, 250, 251)'
    document.body.appendChild(overlay)
    hitElement = overlay
    const hidden = buildPane()
    mountPane(hidden.paneRoot, false)
    await act(async () => {})
    expect(occlusionCalls).toEqual([])
  })

  it('a surface with no measured box (pane hidden behind a zero width) is never reported covered', async () => {
    const { paneRoot, surface } = buildPane()
    surface.getBoundingClientRect = () =>
      ({ ...SURFACE_RECT, width: 0, height: 0 } as DOMRect)
    const overlay = document.createElement('div')
    overlay.style.backgroundColor = 'rgb(250, 250, 251)'
    document.body.appendChild(overlay)
    hitElement = overlay

    mountPane(paneRoot)
    await act(async () => {})

    expect(occlusionCalls).toEqual([])
  })
})

// POO-265 U4b — multi-tab hand-off: only the ACTIVE area tab is embedded, so
// the yield targets it and a tab switch must hand the current occlusion state
// to the newly active tab (the predecessor was parked by the embed swap — no
// message for it).
describe('useNativePaneOcclusion multi-tab hand-off (POO-265 U4b)', () => {
  it('switching the active tab while covered re-reports the current occlusion to the new view', async () => {
    const { paneRoot } = buildPane()
    const overlay = document.createElement('div')
    overlay.style.backgroundColor = 'rgb(250, 250, 251)'
    document.body.appendChild(overlay)
    hitElement = overlay

    const rerender = mountPane(paneRoot, true, 'tab-a')
    await act(async () => {})
    expect(occlusionCalls).toEqual([
      ['browserPane', true],
      ['canvasPane', true],
    ])

    // Same covered value, NEW active tab: the value-dedupe must not swallow
    // the report the newly embedded view is owed.
    occlusionCalls.length = 0
    await act(async () => {
      rerender(true, 'tab-b')
    })
    expect(occlusionCalls).toEqual([
      ['browserPane', true],
      ['canvasPane', true],
    ])

    // The cover clears → the active (new) view comes back.
    occlusionCalls.length = 0
    hitElement = paneRoot
    await uncover(overlay)
    expect(occlusionCalls).toEqual([
      ['browserPane', false],
      ['canvasPane', false],
    ])
  })

  it('no tab, no browser yield: an overlay reports the canvas pane only', async () => {
    const { paneRoot } = buildPane()
    const overlay = document.createElement('div')
    overlay.style.backgroundColor = 'rgb(250, 250, 251)'
    document.body.appendChild(overlay)
    hitElement = overlay

    const rerender = mountPane(paneRoot, true, null)
    await act(async () => {})
    expect(occlusionCalls).toEqual([['canvasPane', true]])

    // Uncover — the false report still reaches the browser side so Main's
    // occluded-window bookkeeping is always released.
    hitElement = paneRoot
    occlusionCalls.length = 0
    await uncover(overlay)
    expect(occlusionCalls).toEqual([
      ['browserPane', false],
      ['canvasPane', false],
    ])

    // A tab arriving later reports the browser side again (forced re-report
    // on the surface switch; the append's mutation scan may interleave, so
    // assert on the presence of the reports, not their exact order).
    occlusionCalls.length = 0
    hitElement = overlay
    document.body.appendChild(overlay)
    await act(async () => {
      rerender(true, 'tab-c')
    })
    expect(occlusionCalls.some(([kind, value]) => kind === 'browserPane' && value === true)).toBe(true)
    expect(occlusionCalls.some(([kind, value]) => kind === 'canvasPane' && value === true)).toBe(true)
  })

  it('switching the active tab while the pane is hidden stays inert', async () => {
    const { paneRoot } = buildPane()
    const overlay = document.createElement('div')
    overlay.style.backgroundColor = 'rgb(250, 250, 251)'
    document.body.appendChild(overlay)
    hitElement = overlay

    const rerender = mountPane(paneRoot, false, 'tab-a')
    await act(async () => {})
    expect(occlusionCalls).toEqual([])

    await act(async () => {
      rerender(false, 'tab-b')
    })
    expect(occlusionCalls).toEqual([])
  })
})

// U4b r1 M4 — the portal-mutation trigger keeps dedicated coverage, in its
// deterministic form: happy-dom 20.11.1 holds the observer's dispatch closure
// in a WeakRef, so delivery is only guaranteed when the mutation follows
// `observe()` within the same synchronous job. `mountPane`'s render flush
// runs the effect (and thus `observe()`) synchronously, so removing the
// overlay on the next statement — no await in between — is that same segment.
describe('portal mutation trigger (deterministic form, U4b r1 M4)', () => {
  for (let n = 0; n < 12; n++) {
    it(`overlay removal right after mount re-reports ${n + 1}`, async () => {
      const overlay = document.createElement('div')
      overlay.style.backgroundColor = 'rgb(250, 250, 251)'
      document.body.appendChild(overlay)
      hitElement = overlay
      let sink: unknown = null
      for (let i = 0; i < 40; i++) sink = new Array(20000).fill({ i })
      Bun.gc(true)                       // a GC before observe() is irrelevant
      const { paneRoot } = buildPane()
      mountPane(paneRoot, true, 'tab-a') // observe() runs inside render()'s synchronous act flush
      hitElement = paneRoot
      overlay.remove()                    // same synchronous segment → guaranteed delivery
      await act(async () => {})
      expect(occlusionCalls[0]).toEqual(['browserPane', true])
      expect(occlusionCalls).toContainEqual(['browserPane', false])
      void sink
    })
  }
})
