/**
 * POO-304 (U4 修复批 P2-12) — the OfficeRenderBoundary exercised for REAL:
 * a renderer that THROWS during render (the boundary's actual contract — the
 * react-xlsx grid mounting against a broken host) is caught, reported to the
 * host via `onRenderFailed` (the fallback chain continues to the text
 * version), and the dead subtree unmounts. The static-controller stub in
 * OfficePreview.isolated.tsx cannot reach this path — this file makes the
 * grid stub throw on purpose.
 *
 * Run per-file:
 * `bun test ./packages/ui/src/components/office/__tests__/OfficePreview.boundary.isolated.ts`
 */

import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') GlobalRegistrator.register()
HTMLElement.prototype.scrollIntoView ??= () => {}

mock.module('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  Trans: ({ children }: { children?: React.ReactNode }) => children ?? null,
}))

const React = await import('react')
const { createElement } = React

// The xlsx grid THROWS during render — a render-phase error, the only path
// that reaches the boundary (async parse failures go through onFailed props).
mock.module('@extend-ai/react-xlsx', () => ({
  setWasmSource: () => {},
  useXlsxViewerController: () => ({ error: null, isLoading: false, sheets: [], tabs: [] }),
  XlsxViewer: () => {
    throw new Error('grid render exploded')
  },
}))
mock.module('@extend-ai/react-xlsx/duke_sheets_wasm_bg.wasm?url', () => ({
  default: 'data:application/wasm;base64,AAAA',
}))

// The engine asset requests are served from memory (about:blank allows no
// relative fetches) so the view mounts and reaches the throwing grid.
const BoundaryOriginalFetch = globalThis.fetch
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = String(input)
  if (url.includes('assets/xlsx-worker.js')) {
    return { ok: true, text: async () => 'worker bundle' } as Response
  }
  if (url.startsWith('data:')) {
    return { ok: true, arrayBuffer: async () => new ArrayBuffer(8) } as Response
  }
  return BoundaryOriginalFetch(input)
}) as typeof fetch
const BoundaryGlobalScope = globalThis as typeof globalThis & {
  URL: typeof URL & { createObjectURL?: (blob: Blob) => string }
}
BoundaryGlobalScope.URL.createObjectURL ??= () => `blob:office-boundary-test-${Math.random()}`

const { render, cleanup, waitFor } = await import('@testing-library/react')
const { OfficePreview } = await import('../OfficePreview')

afterEach(cleanup)

describe('OfficeRenderBoundary (render-phase throw)', () => {
  it('catches a throwing renderer, reports onRenderFailed, and unmounts the subtree', async () => {
    const failures: unknown[] = []
    const { container } = render(
      createElement(OfficePreview, {
        kind: 'xlsx',
        bytes: new Uint8Array([1, 2, 3]),
        fileName: '排期表.xlsx',
        isDark: false,
        onOpenLink: () => {},
        onClose: () => {},
        onRenderFailed: (error: unknown) => failures.push(error),
      }),
    )
    await waitFor(() => expect(failures).toHaveLength(1))
    expect((failures[0] as Error).message).toBe('grid render exploded')
    // The boundary stays silent (renders null) — the HOST owns the UI; the
    // dead grid and its pending placeholder are gone.
    expect(container.querySelector('[data-testid="office-xlsx-content"]')).toBeNull()
    expect(container.querySelector('[data-testid="office-xlsx-engine-pending"]')).toBeNull()
    expect(container.querySelector('[data-testid="xlsx-grid-stub"]')).toBeNull()
    // The chrome (header with zoom cluster) survives — the host swaps the
    // CONTENT, the boundary only withdraws the broken subtree.
    expect(container.querySelector('[data-testid="office-preview"]')).toBeTruthy()
  })

  it('a retry (new resetKey) mounts a fresh renderer after a caught failure', async () => {
    const failures: unknown[] = []
    const rendered = render(
      createElement(OfficePreview, {
        kind: 'xlsx',
        bytes: new Uint8Array([1, 2, 3]),
        fileName: '排期表.xlsx',
        isDark: false,
        onOpenLink: () => {},
        onClose: () => {},
        onRenderFailed: (error: unknown) => failures.push(error),
      }),
    )
    await waitFor(() => expect(failures).toHaveLength(1))
    // A NEW document (new resetKey) re-arms the boundary — the grid throws
    // again (same stub) and the failure is reported a second time, proving
    // the boundary recovered instead of staying dead.
    rendered.rerender(
      createElement(OfficePreview, {
        kind: 'xlsx',
        bytes: new Uint8Array([4, 5, 6]),
        fileName: '另一份.xlsx',
        isDark: false,
        onOpenLink: () => {},
        onClose: () => {},
        onRenderFailed: (error: unknown) => failures.push(error),
      }),
    )
    await waitFor(() => expect(failures).toHaveLength(2))
  })
})
