import { afterEach, describe, expect, it } from 'bun:test'
import { setDismissibleLayerBridge } from '../dismissible-layer-bridge'
import { hasOpenOverlay, hasOpenOverlayExcluding } from '../overlay-detection'

const originalDocument = globalThis.document

afterEach(() => {
  setDismissibleLayerBridge(null)
  ;(globalThis as unknown as { document: Document | undefined }).document = originalDocument
})

describe('hasOpenOverlay', () => {
  it('returns true when dismissible stack has open layers', () => {
    setDismissibleLayerBridge({
      registerLayer: () => () => {},
      hasOpenLayers: () => true,
      getTopLayer: () => ({ id: 'island-1', type: 'island', priority: 200 }),
      closeTop: () => true,
      handleEscape: () => true,
    })

    ;(globalThis as unknown as { document: { querySelector: (_selector: string) => null } }).document = {
      querySelector: () => null,
    }

    expect(hasOpenOverlay()).toBe(true)
  })

  it('returns true when an island dialog is open', () => {
    ;(globalThis as unknown as { document: { querySelector: (selector: string) => object | null } }).document = {
      querySelector: (selector: string) => {
        if (selector.includes('[data-ca-island-dialog="true"][data-state="open"]')) {
          return {}
        }

        return null
      },
    }

    expect(hasOpenOverlay()).toBe(true)
  })

  it('returns false when no overlays are open', () => {
    ;(globalThis as unknown as { document: { querySelector: (_selector: string) => null } }).document = {
      querySelector: () => null,
    }

    expect(hasOpenOverlay()).toBe(false)
  })
})

describe('hasOpenOverlayExcluding', () => {
  it('ignores the excluded dismissible layer when no other DOM overlay is open', () => {
    setDismissibleLayerBridge({
      registerLayer: () => () => {},
      hasOpenLayers: () => true,
      getTopLayer: () => ({ id: 'session-list-overlay', type: 'custom', priority: 0 }),
      closeTop: () => true,
      handleEscape: () => true,
    })
    ;(globalThis as unknown as { document: { querySelector: (_selector: string) => null } }).document = {
      querySelector: () => null,
    }

    expect(hasOpenOverlayExcluding('session-list-overlay')).toBe(false)
  })

  it('returns true when a portaled dropdown/menu or another dismissible layer is open', () => {
    setDismissibleLayerBridge({
      registerLayer: () => () => {},
      hasOpenLayers: () => true,
      getTopLayer: () => ({ id: 'session-list-overlay', type: 'custom', priority: 0 }),
      closeTop: () => true,
      handleEscape: () => true,
    })
    ;(globalThis as unknown as { document: { querySelector: (selector: string) => object | null } }).document = {
      querySelector: (selector: string) =>
        selector.includes('[data-slot="dropdown-menu-content"]') ? {} : null,
    }

    expect(hasOpenOverlayExcluding('session-list-overlay')).toBe(true)

    setDismissibleLayerBridge({
      registerLayer: () => () => {},
      hasOpenLayers: () => true,
      getTopLayer: () => ({ id: 'rename-dialog', type: 'radix-dialog', priority: 100 }),
      closeTop: () => true,
      handleEscape: () => true,
    })
    ;(globalThis as unknown as { document: { querySelector: (_selector: string) => null } }).document = {
      querySelector: () => null,
    }

    expect(hasOpenOverlayExcluding('session-list-overlay')).toBe(true)
  })
})
