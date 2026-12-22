/**
 * POO-449 U9 — the multi-diff overlay's fullscreen zoom: the merged
 * ZoomControl appears only in NON-embedded modes, −/+ change the CSS zoom
 * on the wrapper around the stacked diff cards, and a reopen resets to
 * 100%. The lazy diff renderers are stood in (the zoom chrome is what's
 * under test).
 *
 * Run per-file: `bun test ./packages/ui/src/components/overlay/__tests__/MultiDiffPreviewOverlay.zoom.isolated.tsx`
 */

import { afterEach, beforeAll, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') GlobalRegistrator.register()

const { createElement } = await import('react')

const StandIn = (testId: string) => (props: Record<string, unknown>) => {
  void props
  return createElement('div', { 'data-testid': testId })
}

// The stand-ins are registered with TEST-FILE-relative paths (bun resolves
// mock.module specifiers from the caller) — the overlay imports the same
// resolved files via its own '../code-viewer/…' specifiers.
mock.module('../../code-viewer/LazyShikiDiffViewer', () => ({
  __esModule: true,
  LazyShikiDiffViewer: StandIn('fake-diff-viewer'),
}))
mock.module('../../code-viewer/LazyUnifiedDiffViewer', () => ({
  __esModule: true,
  LazyUnifiedDiffViewer: StandIn('fake-unified-viewer'),
}))
mock.module('../../code-viewer/diff-stats', () => ({
  __esModule: true,
  getDiffStats: () => ({ additions: 2, deletions: 1 }),
  getUnifiedDiffStats: () => ({ additions: 2, deletions: 1 }),
}))
mock.module('../../code-viewer/DiffViewerControls', () => ({
  __esModule: true,
  DiffViewerControls: StandIn('diff-viewer-controls'),
}))
mock.module('../../code-viewer/language-map', () => ({
  __esModule: true,
  LANGUAGE_MAP: { ts: 'typescript' },
}))

const { render, screen, fireEvent, cleanup } = await import('@testing-library/react')
const { setupI18n, i18n } = await import('@polo-ai/shared/i18n')
const { I18nextProvider } = await import('react-i18next')
const { MultiDiffPreviewOverlay } = await import('../MultiDiffPreviewOverlay')
type FileChange = import('../MultiDiffPreviewOverlay').FileChange

const CHANGES: FileChange[] = [
  {
    id: 'change-1',
    filePath: '/tmp/project/sample.ts',
    toolType: 'Edit',
    original: 'const a = 1\n',
    modified: 'const a = 2\n',
  },
]

beforeAll(() => {
  setupI18n().changeLanguage('en')
})

afterEach(cleanup)

function mount(props: Record<string, unknown> = {}) {
  return render(
    createElement(I18nextProvider, { i18n }, createElement(MultiDiffPreviewOverlay, {
      isOpen: true,
      onClose: () => {},
      changes: CHANGES,
      ...props,
    })),
  )
}

function zoomWrapperValue(): string {
  return (screen.getByTestId('overlay-zoom-wrapper') as HTMLElement).style.zoom
}

describe('MultiDiffPreviewOverlay zoom (POO-449 U9)', () => {
  it('shows the zoom control in fullscreen mode; −/+ change the wrapper zoom', () => {
    mount()

    expect(screen.getByTestId('viewer-zoom')).toBeTruthy()
    expect(screen.getByTestId('diff-viewer-controls')).toBeTruthy()
    expect(zoomWrapperValue()).toBe('1')

    fireEvent.click(screen.getByTestId('viewer-zoom-in'))
    expect(zoomWrapperValue()).toBe('1.2')
    fireEvent.click(screen.getByTestId('viewer-zoom-out'))
    expect(zoomWrapperValue()).toBe('1')
  })

  it('hides the zoom control in embedded mode', () => {
    mount({ embedded: true })

    expect(screen.queryByTestId('viewer-zoom')).toBeNull()
    expect(screen.getByTestId('diff-viewer-controls')).toBeTruthy()
    expect(zoomWrapperValue()).toBe('1')
  })

  it('jumps to a preset percent and back to 100%', () => {
    mount()
    fireEvent.click(screen.getByTestId('viewer-zoom-menu-toggle'))
    fireEvent.click(screen.getByTestId('viewer-zoom-preset-200'))
    expect(zoomWrapperValue()).toBe('2')
    fireEvent.click(screen.getByTestId('viewer-zoom-menu-toggle'))
    fireEvent.click(screen.getByTestId('viewer-zoom-preset-100'))
    expect(zoomWrapperValue()).toBe('1')
  })

  it('resets to 100% when the overlay reopens while the host keeps it mounted', () => {
    const view = mount()
    fireEvent.click(screen.getByTestId('viewer-zoom-in'))
    expect(zoomWrapperValue()).toBe('1.2')

    view.rerender(
      createElement(I18nextProvider, { i18n }, createElement(MultiDiffPreviewOverlay, {
        isOpen: false,
        onClose: () => {},
        changes: CHANGES,
      })),
    )
    view.rerender(
      createElement(I18nextProvider, { i18n }, createElement(MultiDiffPreviewOverlay, {
        isOpen: true,
        onClose: () => {},
        changes: CHANGES,
      })),
    )

    expect(zoomWrapperValue()).toBe('1')
    expect(screen.getByTestId('viewer-zoom-menu-toggle').textContent).toContain('100%')
  })

  it('i18n: the control carries localized labels', () => {
    mount()
    expect(screen.getByTestId('viewer-zoom-in').getAttribute('aria-label')).toBe(i18n.t('viewer.zoomIn'))
    expect(screen.getByTestId('viewer-zoom-menu-toggle').getAttribute('aria-label')).toBe(i18n.t('viewer.zoomOptions'))
  })
})
