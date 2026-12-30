/**
 * POO-449 U9 — the code overlay's fullscreen zoom: the merged ZoomControl
 * appears only in NON-embedded modes, −/+ step the CSS zoom on the wrapper
 * around the ContentFrame, presets jump to a scale, and a reopen (isOpen
 * false→true while the component stays mounted) resets to 100%.
 *
 * POO-585 (U8): inside a tabbed host (embedded + ViewerChrome registry) the
 * overlay publishes zero row caps — no zoom budget is reserved for the
 * read-only embedded code viewer.
 *
 * Run per-file: `bun test ./packages/ui/src/components/overlay/__tests__/CodePreviewOverlay.zoom.isolated.tsx`
 */

import { afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') GlobalRegistrator.register()

const { render, screen, fireEvent, cleanup } = await import('@testing-library/react')
const { createElement } = await import('react')
const { setupI18n, i18n } = await import('@polo-ai/shared/i18n')
const { I18nextProvider } = await import('react-i18next')
const { CodePreviewOverlay } = await import('../CodePreviewOverlay')
const { createViewerChromeRegistry, ViewerChromeProvider, ViewerChromeOutlet } = await import('../viewer-chrome')

beforeAll(() => {
  setupI18n().changeLanguage('en')
})

afterEach(cleanup)

function mount(props: Record<string, unknown> = {}) {
  return render(
    createElement(I18nextProvider, { i18n }, createElement(CodePreviewOverlay, {
      content: 'const a = 1\nconst b = 2\n',
      filePath: '/tmp/project/sample.ts',
      ...props,
    })),
  )
}

function zoomWrapperValue(): string {
  const wrapper = screen.getByTestId('overlay-zoom-wrapper')
  return (wrapper as HTMLElement).style.zoom
}

describe('CodePreviewOverlay zoom (POO-449 U9)', () => {
  it('shows the zoom control in fullscreen mode; −/+ change the wrapper zoom', () => {
    mount({ isOpen: true })

    expect(screen.getByTestId('viewer-zoom')).toBeTruthy()
    expect(zoomWrapperValue()).toBe('1')

    fireEvent.click(screen.getByTestId('viewer-zoom-in'))
    expect(zoomWrapperValue()).toBe('1.2')
    fireEvent.click(screen.getByTestId('viewer-zoom-in'))
    expect(zoomWrapperValue()).toBe('1.44')
    fireEvent.click(screen.getByTestId('viewer-zoom-out'))
    expect(zoomWrapperValue()).toBe('1.2')
  })

  it('hides the zoom control in embedded mode (copy stays)', () => {
    mount({ isOpen: true, embedded: true })

    expect(screen.queryByTestId('viewer-zoom')).toBeNull()
    expect(screen.getByTestId('code-preview-copy')).toBeTruthy()
    // The wrapper still renders (unzoomed).
    expect(zoomWrapperValue()).toBe('1')
  })

  it('jumps to a preset percent', () => {
    mount({ isOpen: true })
    fireEvent.click(screen.getByTestId('viewer-zoom-menu-toggle'))
    fireEvent.click(screen.getByTestId('viewer-zoom-preset-150'))
    expect(zoomWrapperValue()).toBe('1.5')
  })

  it('clamps − at the 25% floor', () => {
    mount({ isOpen: true })
    for (let index = 0; index < 12; index += 1) {
      fireEvent.click(screen.getByTestId('viewer-zoom-out'))
    }
    expect(zoomWrapperValue()).toBe('0.25')
    expect((screen.getByTestId('viewer-zoom-out') as HTMLButtonElement).disabled).toBe(true)
  })

  it('resets to 100% when the overlay reopens while the host keeps it mounted', () => {
    const view = mount({ isOpen: true })
    fireEvent.click(screen.getByTestId('viewer-zoom-in'))
    expect(zoomWrapperValue()).toBe('1.2')

    // Host closes (PreviewOverlay renders nothing) and reopens.
    view.rerender(
      createElement(I18nextProvider, { i18n }, createElement(CodePreviewOverlay, {
        isOpen: false,
        onClose: () => {},
        content: 'const a = 1\nconst b = 2\n',
        filePath: '/tmp/project/sample.ts',
      })),
    )
    view.rerender(
      createElement(I18nextProvider, { i18n }, createElement(CodePreviewOverlay, {
        isOpen: true,
        onClose: () => {},
        content: 'const a = 1\nconst b = 2\n',
        filePath: '/tmp/project/sample.ts',
      })),
    )

    expect(zoomWrapperValue()).toBe('1')
    expect(screen.getByTestId('viewer-zoom-menu-toggle').textContent).toContain('100%')
  })

  it('i18n: the control carries localized labels', () => {
    mount({ isOpen: true })
    expect(screen.getByTestId('viewer-zoom-in').getAttribute('aria-label')).toBe(i18n.t('viewer.zoomIn'))
    expect(screen.getByTestId('viewer-zoom-out').getAttribute('aria-label')).toBe(i18n.t('viewer.zoomOut'))
    expect(screen.getByTestId('viewer-zoom-menu-toggle').getAttribute('aria-label')).toBe(i18n.t('viewer.zoomOptions'))
  })

  it('POO-585: in a tabbed host the embedded viewer publishes zero caps (no zoom budget)', () => {
    const registry = createViewerChromeRegistry()
    render(
      createElement(I18nextProvider, { i18n },
        createElement(ViewerChromeProvider, { registry },
          createElement(ViewerChromeOutlet, { registry }),
          createElement(CodePreviewOverlay, {
            isOpen: true,
            embedded: true,
            onClose: () => {},
            content: 'const a = 1\n',
            filePath: '/tmp/project/sample.ts',
          }),
        ),
      ),
    )
    expect(screen.queryByTestId('viewer-zoom')).toBeNull()
    expect(registry.getCaps()).toEqual({
      marker: false,
      toggleCount: 0,
      toggleLabeled: false,
      pageNav: false,
      zoom: false,
      editChips: false,
      editToggle: false,
    })
  })
})
