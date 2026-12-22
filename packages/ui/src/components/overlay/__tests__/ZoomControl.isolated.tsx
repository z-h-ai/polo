/**
 * POO-449 U4 — the merged ZoomControl: the middle label's three states
 * (适合宽度 / 适合整页 / N%), the menu's items (fit-width, optional
 * fit-page, separator, presets with the active one checked), the −/+ bounds
 * (disabled at min/max), compact mode, and outside-mousedown closing.
 *
 * Run per-file: `bun test ./packages/ui/src/components/overlay/__tests__/ZoomControl.isolated.tsx`
 */

import { afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') GlobalRegistrator.register()

const zoomCalls: string[] = []
const {
  render, screen, fireEvent, cleanup,
} = await import('@testing-library/react')
const { createElement } = await import('react')
const { setupI18n, i18n } = await import('@polo-ai/shared/i18n')
const { I18nextProvider } = await import('react-i18next')
const { ZoomControl } = await import('../ZoomControl')

beforeAll(() => {
  setupI18n().changeLanguage('en')
})

afterEach(cleanup)

function mountControl(props: Partial<Record<string, unknown>> = {}) {
  const base = {
    scale: 1,
    fit: null,
    onZoomIn: () => zoomCalls.push('in'),
    onZoomOut: () => zoomCalls.push('out'),
    onFitWidth: () => zoomCalls.push('fit-width'),
    onPreset: (percent: number) => zoomCalls.push(`preset-${percent}`),
    minScale: 0.25,
    maxScale: 4,
  }
  return render(
    createElement(I18nextProvider, { i18n }, createElement(ZoomControl, { ...base, ...props } as never)),
  )
}

describe('ZoomControl (POO-449 U4)', () => {
  it('renders −/+/menu toggle with the percent label when no fit is active', () => {
    mountControl({ scale: 1.25 })
    expect(screen.getByTestId('viewer-zoom')).toBeTruthy()
    expect(screen.getByTestId('viewer-zoom-in')).toBeTruthy()
    expect(screen.getByTestId('viewer-zoom-out')).toBeTruthy()
    expect(screen.getByTestId('viewer-zoom-menu-toggle').textContent).toContain('125%')
    expect(screen.queryByTestId('viewer-zoom-menu')).toBeNull()
  })

  it('names the fit mode in the middle label (width and page)', () => {
    const widthView = mountControl({ fit: 'width' })
    expect(screen.getByTestId('viewer-zoom-menu-toggle').textContent).toContain('Fit width')
    widthView.unmount()

    mountControl({ fit: 'page', onFitPage: () => zoomCalls.push('fit-page') })
    expect(screen.getByTestId('viewer-zoom-menu-toggle').textContent).toContain('Fit page')
  })

  it('−/+ fire the callbacks and disable at the scale bounds', () => {
    mountControl({ scale: 0.25, minScale: 0.25, maxScale: 4 })
    expect((screen.getByTestId('viewer-zoom-out') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('viewer-zoom-in') as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(screen.getByTestId('viewer-zoom-in'))
    expect(zoomCalls).toEqual(['in'])
  })

  it('opens the menu with fit-width, optional fit-page and presets', () => {
    zoomCalls.length = 0
    mountControl({ scale: 1, onFitPage: () => zoomCalls.push('fit-page') })
    fireEvent.click(screen.getByTestId('viewer-zoom-menu-toggle'))

    expect(screen.getByTestId('viewer-zoom-menu')).toBeTruthy()
    fireEvent.click(screen.getByTestId('viewer-zoom-fit-width'))
    expect(zoomCalls).toEqual(['fit-width'])
    // A chosen item closes the menu.
    expect(screen.queryByTestId('viewer-zoom-menu')).toBeNull()

    fireEvent.click(screen.getByTestId('viewer-zoom-menu-toggle'))
    fireEvent.click(screen.getByTestId('viewer-zoom-fit-page'))
    expect(zoomCalls).toEqual(['fit-width', 'fit-page'])

    fireEvent.click(screen.getByTestId('viewer-zoom-menu-toggle'))
    fireEvent.click(screen.getByTestId('viewer-zoom-preset-100'))
    expect(zoomCalls).toEqual(['fit-width', 'fit-page', 'preset-100'])
    expect(screen.queryByTestId('viewer-zoom-menu')).toBeNull()
  })

  it('omits the fit-page entry when onFitPage is not provided', () => {
    mountControl()
    fireEvent.click(screen.getByTestId('viewer-zoom-menu-toggle'))
    expect(screen.getByTestId('viewer-zoom-fit-width')).toBeTruthy()
    expect(screen.queryByTestId('viewer-zoom-fit-page')).toBeNull()
    // Presets default to 50..200 with 100%.
    expect(screen.getByTestId('viewer-zoom-preset-50')).toBeTruthy()
    expect(screen.getByTestId('viewer-zoom-preset-100')).toBeTruthy()
    expect(screen.getByTestId('viewer-zoom-preset-200')).toBeTruthy()
    expect(screen.queryByTestId('viewer-zoom-preset-300')).toBeNull()
  })

  it('marks the active entry: fit mode active, or the current percent preset', () => {
    const first = mountControl({ fit: 'width' })
    fireEvent.click(screen.getByTestId('viewer-zoom-menu-toggle'))
    expect(screen.getByTestId('viewer-zoom-fit-width').getAttribute('class') ?? '').toContain('font-medium')
    expect(screen.getByTestId('viewer-zoom-preset-100').getAttribute('class') ?? '').not.toContain('font-medium')
    first.unmount()

    mountControl({ scale: 0.75 })
    fireEvent.click(screen.getByTestId('viewer-zoom-menu-toggle'))
    expect(screen.getByTestId('viewer-zoom-preset-75').getAttribute('class') ?? '').toContain('font-medium')
  })

  it('compact mode shows the bare percent even when a fit mode is active', () => {
    mountControl({ fit: 'width', compact: true })
    expect(screen.getByTestId('viewer-zoom-menu-toggle').textContent).toContain('%')
    expect(screen.getByTestId('viewer-zoom-menu-toggle').textContent).not.toContain('Fit width')
  })

  it('closes on outside mousedown and on Escape', () => {
    mountControl()
    fireEvent.click(screen.getByTestId('viewer-zoom-menu-toggle'))
    expect(screen.getByTestId('viewer-zoom-menu')).toBeTruthy()

    fireEvent(document.body, new Event('mousedown', { bubbles: true }))
    expect(screen.queryByTestId('viewer-zoom-menu')).toBeNull()

    // The Escape listener rides document (a window dispatch never passes it).
    fireEvent.click(screen.getByTestId('viewer-zoom-menu-toggle'))
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByTestId('viewer-zoom-menu')).toBeNull()
  })

  it('honors a custom testId prefix', () => {
    mountControl({ testId: 'office-zoom' })
    expect(screen.getByTestId('office-zoom')).toBeTruthy()
    expect(screen.getByTestId('office-zoom-in')).toBeTruthy()
    expect(screen.queryByTestId('viewer-zoom')).toBeNull()
  })
})
