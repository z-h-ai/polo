/**
 * POO-449 U4 — the viewer-state store + its React binding.
 *
 * The facts: state survives a viewer's unmount/remount under the same
 * `ViewerStateKeyProvider` (the 「回首页再回来」 contract); without a
 * provider reads are empty and writes are dropped; the module-level Map
 * caps at 200 entries with FIFO eviction; the test hooks reset it.
 *
 * Run per-file: `bun test ./packages/ui/src/lib/__tests__/viewer-state.isolated.ts`
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') GlobalRegistrator.register()

const { render, screen, fireEvent, cleanup } = await import('@testing-library/react')
const { createElement } = await import('react')
const ReactState = await import('react')
const {
  ViewerStateKeyProvider,
  useViewerViewState,
  useUpdateViewerViewState,
} = await import('../../context/viewer-state')
const {
  readViewerViewState,
  writeViewerViewState,
  resetViewerStateForTests,
  viewerViewStateSizeForTests,
} = await import('../../lib/viewer-state')

beforeEach(() => resetViewerStateForTests())
afterEach(cleanup)

/**
 * Probe: renders the current store snapshot; the button merges a patch and
 * re-renders. The HOOK-consuming child renders INSIDE the provider (a hook
 * above it would read no context — exactly the no-provider contract).
 */
function Probe({ stateKey, patch }: { stateKey?: string; patch?: Record<string, unknown> }) {
  const inner = createElement(ProbeInner, { patch })
  if (!stateKey) return inner
  return createElement(ViewerStateKeyProvider, { stateKey }, inner)
}

function ProbeInner({ patch }: { patch?: Record<string, unknown> }) {
  const state = useViewerViewState()
  const update = useUpdateViewerViewState()
  // The store has no subscriptions — a write only becomes visible on the
  // next render, so the probe bumps a nonce to force that render.
  const [nonce, setNonce] = ReactState.useState(0)
  const body = createElement('span', { 'data-testid': 'probe-state' }, JSON.stringify(state))
  const button = createElement(
    'button',
    { 'data-testid': 'probe-write', onClick: () => { update(patch ?? {}); setNonce((n) => n + 1) } },
    'write',
  )
  return createElement('div', { 'data-nonce': nonce }, body, button)
}

describe('viewer-state (POO-449 U4)', () => {
  it('keeps state across an unmount/remount under the same provider key', () => {
    const mount = () => render(createElement(Probe, { stateKey: 'tab-1', patch: { pageNumber: 4, tocOpen: true } }))

    const first = mount()
    fireEvent.click(screen.getByTestId('probe-write'))
    expect(JSON.parse(screen.getByTestId('probe-state').textContent ?? '{}')).toEqual({
      pageNumber: 4,
      tocOpen: true,
    })
    first.unmount()

    // Remount — the store is module-level, so the new instance restores.
    mount()
    expect(JSON.parse(screen.getByTestId('probe-state').textContent ?? '{}')).toEqual({
      pageNumber: 4,
      tocOpen: true,
    })
  })

  it('merges patches instead of replacing them', () => {
    const first = render(createElement(Probe, { stateKey: 'tab-2', patch: { pageNumber: 2 } }))
    fireEvent.click(screen.getByTestId('probe-write'))
    first.unmount()

    render(createElement(Probe, { stateKey: 'tab-2', patch: { zoomMode: 'manual', zoomScale: 1.5 } }))
    fireEvent.click(screen.getByTestId('probe-write'))
    expect(JSON.parse(screen.getByTestId('probe-state').textContent ?? '{}')).toEqual({
      pageNumber: 2,
      zoomMode: 'manual',
      zoomScale: 1.5,
    })
  })

  it('keeps different keys isolated', () => {
    writeViewerViewState('a', { pageNumber: 1 })
    writeViewerViewState('b', { pageNumber: 9 })
    expect(readViewerViewState('a').pageNumber).toBe(1)
    expect(readViewerViewState('b').pageNumber).toBe(9)
  })

  it('without a provider reads empty and drops writes', () => {
    render(createElement(Probe, { patch: { pageNumber: 7 } }))
    fireEvent.click(screen.getByTestId('probe-write'))
    expect(JSON.parse(screen.getByTestId('probe-state').textContent ?? '{}')).toEqual({})
    expect(viewerViewStateSizeForTests()).toBe(0)
  })

  it('caps at 200 entries with FIFO eviction', () => {
    for (let index = 0; index < 200; index += 1) {
      writeViewerViewState(`key-${index}`, { pageNumber: index })
    }
    expect(viewerViewStateSizeForTests()).toBe(200)
    // One more: the OLDEST key evicts, the newest survives.
    writeViewerViewState('key-200', { pageNumber: 200 })
    expect(viewerViewStateSizeForTests()).toBe(200)
    expect(readViewerViewState('key-0')).toEqual({})
    expect(readViewerViewState('key-1').pageNumber).toBe(1)
    expect(readViewerViewState('key-200').pageNumber).toBe(200)
  })

  it('rewriting an existing key keeps it in the store (plain FIFO, no re-insert)', () => {
    for (let index = 0; index < 200; index += 1) {
      writeViewerViewState(`key-${index}`, { pageNumber: index })
    }
    writeViewerViewState('key-0', { pageNumber: 100 })
    writeViewerViewState('key-overflow', { pageNumber: 201 })
    expect(viewerViewStateSizeForTests()).toBe(200)
    expect(readViewerViewState('key-0')).toEqual({}) // FIFO: key-0 was oldest, eviction ignores the rewrite
    expect(readViewerViewState('key-1').pageNumber).toBe(1)
    expect(readViewerViewState('key-overflow').pageNumber).toBe(201)
  })

  it('resetViewerStateForTests clears the store', () => {
    writeViewerViewState('x', { pageNumber: 3 })
    expect(viewerViewStateSizeForTests()).toBe(1)
    resetViewerStateForTests()
    expect(viewerViewStateSizeForTests()).toBe(0)
    expect(readViewerViewState('x')).toEqual({})
  })
})
