/**
 * POO-304 (U4 修复批 P2-12) — the LAZY-LOAD failure path: a renderer chunk
 * whose import rejects (a broken/deployed-stale chunk under file://) is
 * treated by React like a render error — the boundary catches it, reports
 * `onRenderFailed` (the fallback chain continues to the text version) and
 * withdraws the subtree. The mock factories THROW here, so `import()` of
 * every lazy chunk fails — this must live in its OWN file: a rejected chunk
 * import poisons the module registry for the process.
 *
 * Run per-file:
 * `bun test ./packages/ui/src/components/office/__tests__/OfficePreview.lazy-failure.isolated.ts`
 */

import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') GlobalRegistrator.register()

mock.module('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  Trans: ({ children }: { children?: React.ReactNode }) => children ?? null,
}))

// Every office library's factory throws — evaluating the lazy chunk fails.
mock.module('docx-preview', () => {
  throw new Error('docx chunk broken (lazy-load failure)')
})
mock.module('@extend-ai/react-xlsx', () => {
  throw new Error('xlsx chunk broken (lazy-load failure)')
})
mock.module('@aiden0z/pptx-renderer/browser', () => {
  throw new Error('pptx chunk broken (lazy-load failure)')
})

const React = await import('react')
const { createElement } = React
const { render, cleanup } = await import('@testing-library/react')
const { OfficePreview } = await import('../OfficePreview')

afterEach(cleanup)

describe('OfficePreview lazy-load failure', () => {
  for (const kind of ['docx', 'xlsx', 'pptx'] as const) {
    it(`a rejected ${kind} chunk import reaches onRenderFailed — the host continues the chain`, async () => {
      const failures: unknown[] = []
      const { container } = render(
        createElement(OfficePreview, {
          kind,
          bytes: new Uint8Array([1, 2, 3]),
          fileName: `文档.${kind}`,
          isDark: false,
          onOpenLink: () => {},
          onClose: () => {},
          onRenderFailed: (error: unknown) => failures.push(error),
        }),
      )
      // Flush microtasks + timers — the lazy promise must settle.
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(failures.length).toBeGreaterThan(0)
      expect(String((failures[0] as Error).message)).toContain('lazy-load failure')
      // No renderer content ever mounted.
      expect(container.querySelector('[data-testid^="office-"][data-testid$="-content"]')).toBeNull()
    })
  }
})
