/**
 * POO-304 (U4 修复批 P0-1 / P1-4) — the REAL react-xlsx controller under the
 * xlsx renderer. The LIBRARY IS NOT STUBBED here (`useXlsxViewerController`
 * and `setWasmSource` are the real ones — the load effect under test is the
 * library's own); only the browser primitives happy-dom lacks are doubled:
 * the Worker constructor, fetch (the engine asset requests) and
 * URL.createObjectURL. The `XlsxViewer` React component is a stub — happy-dom
 * has no canvas grid — with the real controller attached.
 *
 * Environment note: the `new URL("./xlsx-worker.js", import.meta.url)` →
 * `globalThis.__officeXlsxWorkerUrl` rewrite is done by the Vite plugin at
 * BUILD time, so under bun the Worker receives the raw URL. What IS
 * observable here — and what the U4 review measured — is the ORDERING and
 * the COUNT:
 * - P1-4: the FIRST Worker is constructed only AFTER the engine settled
 *   (`globalThis.__officeXlsxWorkerUrl` already carries the engine's Blob
 *   URL). The old prepare-in-a-sibling-effect ordering constructed
 *   `Worker(undefined)` on mount, before the engine, and the first open of
 *   an Excel file fell back to the text version;
 * - P0-1: a re-render with the SAME bytes keeps ONE Worker construction —
 *   the load effect keys on `file`, so a fresh buffer per render rebuilt the
 *   Worker endlessly (699 Workers in 4 s, never ready);
 * - P0-1b: NEW bytes (a fresh read) are the only thing that reloads — the
 *   previous Worker is disposed and exactly one more is constructed.
 *
 * Run per-file:
 * `bun test ./packages/ui/src/components/office/__tests__/OfficeXlsxContent.controller.isolated.tsx`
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

// --- the counting Worker double (happy-dom has none) ------------------------
const WORKER_BLOB_URL = 'blob:polo-xlsx-worker-mock'
interface WorkerConstruction {
  url: string
  /** The engine global AT CONSTRUCTION TIME — undefined ⇒ the engine had
   * not settled yet (the P1-4 race shape). */
  engineGlobal: string | undefined
}
const constructions: WorkerConstruction[] = []
let terminated = 0
class WorkerDouble {
  onmessage: ((event: unknown) => void) | null = null
  onerror: ((event: unknown) => void) | null = null
  constructor(url: string | URL) {
    constructions.push({
      url: String(url),
      engineGlobal: (globalThis as { __officeXlsxWorkerUrl?: string }).__officeXlsxWorkerUrl,
    })
  }
  postMessage() {}
  terminate() {
    terminated += 1
    return Promise.resolve()
  }
  addEventListener() {}
  removeEventListener() {}
  dispatchEvent() {
    return false
  }
}
const globalScope = globalThis as typeof globalThis & {
  Worker?: unknown
  URL: typeof URL & { createObjectURL?: (blob: Blob) => string }
  fetch: typeof fetch
}
globalScope.Worker = WorkerDouble as unknown as typeof Worker
// Deterministic Blob URL so the engine global is assertable.
globalScope.URL.createObjectURL = () => WORKER_BLOB_URL

// --- fetch double: the worker asset text + the wasm bytes -------------------
const fetchCalls: string[] = []
globalScope.fetch = (async (input: RequestInfo | URL) => {
  const url = String(input)
  fetchCalls.push(url)
  if (url.includes('assets/xlsx-worker.js')) {
    return { ok: true, text: async () => 'self-contained worker bundle' } as Response
  }
  // The wasm ?url import resolves to a data: URL in this file.
  return { ok: true, arrayBuffer: async () => new ArrayBuffer(8) } as Response
}) as typeof fetch

// The REAL library — captured BEFORE the component stub takes over the
// module registry, so `useXlsxViewerController` below is the genuine one.
const realXlsx = await import('@extend-ai/react-xlsx')
mock.module('@extend-ai/react-xlsx', () => ({
  ...realXlsx,
  // No canvas in happy-dom — the grid component is a stub, the controller
  // hook and setWasmSource stay REAL.
  XlsxViewer: ({ loadingState }: { loadingState?: React.ReactNode }) =>
    React.createElement('div', { 'data-testid': 'xlsx-grid-stub' }, loadingState ?? null),
}))
mock.module('@extend-ai/react-xlsx/duke_sheets_wasm_bg.wasm?url', () => ({
  default: 'data:application/wasm;base64,AAAA',
}))

const { render, cleanup, waitFor } = await import('@testing-library/react')
const { createElement } = React
const { default: OfficeXlsxContent } = await import('../OfficeXlsxContent')

afterEach(() => {
  cleanup()
  constructions.length = 0
  terminated = 0
  fetchCalls.length = 0
})

const BYTES = new Uint8Array([1, 2, 3])
const baseProps = (bytes: Uint8Array) => ({
  bytes,
  fileName: '排期表.xlsx',
  isDark: false,
  onOpenLink: () => {},
  onReady: () => {},
  onFailed: () => {},
})

describe('OfficeXlsxContent — the real react-xlsx controller', () => {
  it('constructs exactly ONE Worker across re-renders with the same bytes, and the engine settled BEFORE it', async () => {
    const { rerender } = render(createElement(OfficeXlsxContent, baseProps(BYTES)))

    // The engine prepared (worker asset fetched, global set), THEN the view
    // mounted and the library's load effect ran — one Worker.
    await waitFor(() => expect(constructions.length).toBe(1))
    expect(fetchCalls.some((url) => url.includes('assets/xlsx-worker.js'))).toBe(true)
    // P1-4: the engine global carried the Blob URL at construction time —
    // the old mount-order constructed Worker(undefined) first.
    expect(constructions[0].engineGlobal).toBe(WORKER_BLOB_URL)

    // Re-render with the SAME bytes — the memoized buffer keeps its identity
    // and the library's load effect (keyed on `file`) does NOT re-run.
    for (let i = 0; i < 4; i++) {
      rerender(createElement(OfficeXlsxContent, baseProps(BYTES)))
    }
    // Flush any (wrong) effect cascades before judging.
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(constructions).toHaveLength(1)
    expect(terminated).toBe(0)
  })

  it('reloads only when the bytes actually change — one disposal, one new Worker', async () => {
    const { rerender } = render(createElement(OfficeXlsxContent, baseProps(BYTES)))
    await waitFor(() => expect(constructions.length).toBe(1))

    // A fresh read: same content, NEW Uint8Array identity — the memo key
    // (`bytes`) changes, the effect re-runs, the old Worker is disposed.
    const reRead = new Uint8Array([1, 2, 3])
    rerender(createElement(OfficeXlsxContent, baseProps(reRead)))
    await waitFor(() => expect(constructions.length).toBe(2))
    expect(constructions[1].engineGlobal).toBe(WORKER_BLOB_URL)
    expect(terminated).toBeGreaterThanOrEqual(1)

    // And re-renders of the new bytes stay stable again.
    rerender(createElement(OfficeXlsxContent, baseProps(reRead)))
    rerender(createElement(OfficeXlsxContent, baseProps(reRead)))
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(constructions).toHaveLength(2)
  })
})
