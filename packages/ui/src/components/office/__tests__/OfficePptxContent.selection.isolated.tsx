/**
 * POO-450 U8 — OfficePptxContent.selection.isolated: the point-and-say hit
 * layer over the COMMITTED real fixture `deck-budget-12.pptx` (12 slides,
 * 「预算」 guaranteed on slides 3 and 7) through the REAL @aiden0z/
 * pptx-renderer — no library stubs.
 *
 * - WITHOUT a FileEditorHost the viewer renders zero `data-file-editor-*`
 *   nodes (UEE-33 — the adapter is opt-in);
 * - WITH a host whose capability allows selection: the hit overlays exist
 *   inside the slide hosts at the model bounds; clicking one captures
 *   `FileSelection{kind:'pptx', slideIndex, shapeId, text}` into the context
 *   (the 「预算」 slide's entry, page locate = 3);
 * - the anchor hint carries the overlay element (the card anchors to it);
 * - `selectionAllowed: false` mounts no overlays even under a host.
 *
 * Run per-file:
 * `bun test ./packages/ui/src/components/office/__tests__/OfficePptxContent.selection.isolated.tsx`
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

if (typeof window === 'undefined') GlobalRegistrator.register()
HTMLElement.prototype.scrollIntoView ??= () => {}

// --- happy-dom namespace gap (same patch as the search isolated suite) ------
const XMLNS_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
function lookupNamespaceByWalk(prefix: string, start: Element | null): string | null {
  let node: Element | null = start
  while (node) {
    const declared = prefix ? node.getAttribute?.(`xmlns:${prefix}`) : node.getAttribute?.('xmlns')
    if (typeof declared === 'string' && declared.length > 0) return declared
    node = node.parentElement
  }
  return null
}
const AttrProto = (document.createAttribute('data-probe') as unknown as { constructor: { prototype: Record<string, unknown> } }).constructor.prototype
if (typeof AttrProto.lookupNamespaceURI !== 'function') {
  AttrProto.lookupNamespaceURI = function (this: Attr & { ownerElement?: Element | null }, prefix: string) {
    return lookupNamespaceByWalk(prefix, this.ownerElement ?? null)
  }
}
const elementProto = window.Element.prototype as unknown as Record<string, unknown>
if (typeof elementProto.lookupNamespaceURI !== 'function') {
  elementProto.lookupNamespaceURI = function (this: Element, prefix: string) {
    return lookupNamespaceByWalk(prefix, this)
  }
}

// --- geometry stubs (the sizing ladder needs a real pane width) -------------
const resizeCallbacks: Array<ResizeObserverCallback> = []
;(globalThis as any).ResizeObserver = class {
  constructor(cb: ResizeObserverCallback) {
    resizeCallbacks.push(cb)
  }
  observe() {}
  unobserve() {}
  disconnect() {}
}
;(globalThis as any).requestAnimationFrame = (cb: FrameRequestCallback) => {
  cb(0)
  return 0
}
;(globalThis as any).cancelAnimationFrame = () => {}

// --- the REAL fixture bytes, parsed through the REAL library -----------------
const FIXTURE_PATH = fileURLToPath(
  new URL('../../../../../../apps/electron/e2e/poo449-pane-view/fixtures/deck-budget-12.pptx', import.meta.url),
)
const DECK_BYTES = new Uint8Array(readFileSync(FIXTURE_PATH))

const { parseZipLazyMedia, buildPresentation, RECOMMENDED_ZIP_LIMITS, materializeSlideNodes } = await import('@aiden0z/pptx-renderer/browser')
type FileEditorViewerController = import('../../file-editor').FileEditorViewerController
type FileSelection = import('../../file-editor').FileSelection
const deckFiles = await parseZipLazyMedia(
  DECK_BYTES.buffer.slice(DECK_BYTES.byteOffset, DECK_BYTES.byteOffset + DECK_BYTES.byteLength) as ArrayBuffer,
  RECOMMENDED_ZIP_LIMITS,
)
const deck = buildPresentation(deckFiles, { lazySlides: true })
// Materialize the 「预算」 slide so its node names resolve (the component
// materializes on render; the model bounds come from buildTextIndex either way).
materializeSlideNodes(deck, deck.slides[2]!)

const React = await import('react')
const { createElement } = React
const { render, cleanup, act, waitFor } = await import('@testing-library/react')
const { default: OfficePptxContent } = await import('../OfficePptxContent')
const { PPTX_HIT_CLASS, buildPptxElementIndex } = await import('../pptx-selection-adapter')
const { FileEditorViewerContextProvider } = await import('../../file-editor')

const entries = buildPptxElementIndex(deck)
const budgetEntries = entries.filter((entry) => entry.slideIndex === 2 && entry.text.includes('预算'))

/** A controllable viewer-controller stand-in (the REN controller's slice). */
interface ProbeController extends FileEditorViewerController {
  updates: Array<{ selection: FileSelection | null }>
  latestHint(): unknown
}

function makeController(options: { selectionAllowed?: boolean } = {}): ProbeController {
  const updates: Array<{ selection: FileSelection | null }> = []
  let current: FileSelection | null = null
  let hint: unknown = null
  return {
    realPath: '/tmp/deck-budget-12.pptx',
    fileName: 'deck-budget-12.pptx',
    selectionAllowed: options.selectionAllowed ?? true,
    get currentSelection() { return current },
    get selectionVersion() { return updates.length },
    setSelection(selection: FileSelection, hintArg?: unknown) {
      current = selection
      hint = hintArg ?? null
      updates.push({ selection })
    },
    clearSelection() {
      current = null
      updates.push({ selection: null })
    },
    updates,
    latestHint: () => hint,
  } as ProbeController
}

/** Fire the sizing ladder so the frames get a real width (same recipe as the
 * POO-321 review suite): every registered observer callback runs. */
function fireSizing() {
  for (const cb of [...resizeCallbacks]) {
    cb([], {
      contentRect: { width: 640, height: 680, top: 0, left: 0 } as DOMRectReadOnly,
      target: document.body,
    } as ResizeObserverEntry)
  }
}

beforeEach(() => {
  resizeCallbacks.length = 0
})

afterEach(() => {
  cleanup()
})

function renderDeck(controller: FileEditorViewerController | null) {
  const rendered = render(
    createElement(
      FileEditorViewerContextProvider,
      { value: controller as never },
      createElement(OfficePptxContent, {
        bytes: DECK_BYTES,
        fileName: 'deck-budget-12.pptx',
        isDark: false,
        onOpenLink: () => {},
        onReady: () => {},
        onFailed: (error: unknown) => {
          throw error
        },
      }),
    ),
  )
  fireSizing()
  return rendered
}

describe('PPT selection adapter over the real deck fixture (POO-450 U8)', () => {
  it('idle (no host): the viewer renders ZERO selection markers (UEE-33)', async () => {
    const { container } = renderDeck(null)
    await waitFor(() => expect(container.querySelector('[data-testid="office-pptx-content"]')).toBeTruthy())
    fireSizing()
    await waitFor(() => expect(container.querySelector('.polo-pptx-frame')).toBeTruthy())
    expect(container.querySelectorAll('[data-file-editor]').length).toBe(0)
    expect(container.querySelectorAll(`.${PPTX_HIT_CLASS}`).length).toBe(0)
  })

  it('the 「预算」 slide has model entries the hit layer covers', () => {
    expect(budgetEntries.length).toBeGreaterThan(0)
    expect(deck.slides.length).toBe(12)
  })

  it('clicking a hit overlay captures the element anchor into the context', async () => {
    const controller = makeController()
    const { container } = renderDeck(controller)
    await waitFor(() => expect(container.querySelector('[data-testid="office-pptx-content"]')).toBeTruthy())
    fireSizing()
    await waitFor(() => expect(container.querySelectorAll(`.${PPTX_HIT_CLASS}`).length).toBeGreaterThan(0))

    const target = budgetEntries[0]!
    const overlay = container.querySelector(
      `.${PPTX_HIT_CLASS}[data-hit-slide="2"][data-hit-shape="${target.nodeId}"]`,
    ) as HTMLElement | null
    expect(overlay).toBeTruthy()
    await act(async () => {
      overlay!.dispatchEvent(new window.PointerEvent('pointerdown', { bubbles: true }))
    })

    expect(controller.updates.length).toBe(1)
    const selection = controller.updates[0]!.selection
    expect(selection).toBeTruthy()
    expect(selection!.format).toBe('pptx')
    expect(selection!.anchor.kind).toBe('pptx')
    if (selection!.anchor.kind === 'pptx') {
      expect(selection!.anchor.slideIndex).toBe(2)
      expect(selection!.anchor.shapeId).toBe(target.nodeId)
    }
    expect(selection!.text).toContain('预算')
    expect(selection!.locate.page).toBe(3)
    // The hint anchors the mini input to the overlay element.
    expect((controller.latestHint() as { element?: HTMLElement | null }).element).toBe(overlay)
  })

  it('selectionAllowed=false under a host mounts no overlays and records nothing', async () => {
    const controller = makeController({ selectionAllowed: false })
    const { container } = renderDeck(controller)
    await waitFor(() => expect(container.querySelector('[data-testid="office-pptx-content"]')).toBeTruthy())
    fireSizing()
    await waitFor(() => expect(container.querySelector('.polo-pptx-frame')).toBeTruthy())
    expect(container.querySelectorAll(`.${PPTX_HIT_CLASS}`).length).toBe(0)
    expect(controller.updates.length).toBe(0)
  })

  it('the hit overlays sit INSIDE the slide hosts (intrinsic coordinates, no body portal)', async () => {
    const controller = makeController()
    const { container } = renderDeck(controller)
    await waitFor(() => expect(container.querySelectorAll(`.${PPTX_HIT_CLASS}`).length).toBeGreaterThan(0))
    const host = container.querySelector('.polo-pptx-frame > div') as HTMLElement | null
    expect(host).toBeTruthy()
    const overlay = host!.querySelector(`.${PPTX_HIT_CLASS}`) as HTMLElement | null
    expect(overlay).toBeTruthy()
    // Positioned by the injected hit stylesheet (position:absolute comes from
    // the class) with INLINE model bounds in intrinsic slide units.
    expect(document.getElementById('polo-pptx-selection-hit-style')).toBeTruthy()
    expect(document.body.querySelector(`:scope > .${PPTX_HIT_CLASS}`)).toBeNull()
    expect(overlay!.style.left).not.toBe('')
    expect(overlay!.style.top).not.toBe('')
    expect(overlay!.dataset.hitSlide).toBeTruthy()
  })
})
