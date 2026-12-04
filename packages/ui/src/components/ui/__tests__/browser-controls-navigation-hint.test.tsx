/**
 * POO-267: renders the optional navigationHint as an overlay on the address
 * bar input.
 *
 * The toolbar is a fixed-height BrowserView (TOOLBAR_HEIGHT = 48), so the
 * hint must never add a second row — it overlays the input and hides while
 * the input is focused. Without a hint: nothing extra is rendered, so every
 * existing BrowserControls consumer keeps its exact current markup.
 */

import { describe, it, expect, beforeAll, afterEach } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') GlobalRegistrator.register()

import { createElement } from 'react'
import { setupI18n, i18n } from '@polo-ai/shared/i18n'

const { render, cleanup, screen, fireEvent } = await import('@testing-library/react')
const { I18nextProvider } = await import('react-i18next')
const { BrowserControls } = await import('../BrowserControls')

function mountControls(props: { navigationHint?: string } = {}) {
  render(
    createElement(I18nextProvider, { i18n }, createElement(BrowserControls, {
      url: 'https://example.com',
      onNavigate: () => {},
      navigationHint: props.navigationHint,
    })),
  )
}

beforeAll(async () => {
  await setupI18n()
})

afterEach(() => {
  cleanup()
})

describe('BrowserControls navigationHint (POO-267)', () => {
  it('renders the hint in a role="alert" live region', () => {
    mountControls({ navigationHint: "Can't open file: addresses." })

    const alert = screen.getByRole('alert')
    expect(alert).toBeTruthy()
    expect(alert.textContent).toContain("Can't open file: addresses.")
  })

  it('places the overlay BEFORE the leading globe icon so the icon still paints on top', () => {
    mountControls({ navigationHint: 'blocked' })

    const alert = screen.getByRole('alert')
    const relative = alert.parentElement
    // The leading icon span (Globe/Spinner) lives in the same relative container.
    const iconSpan = relative?.querySelector('span.inset-y-0')
    expect(iconSpan).toBeTruthy()
    // DOCUMENT_POSITION_FOLLOWING: the icon node follows the overlay node in
    // DOM order, so the opaque overlay cannot hide the icon for its lifetime.
    expect(alert.compareDocumentPosition(iconSpan as Node) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('keeps the address bar rendered while a hint is shown', () => {
    mountControls({ navigationHint: 'blocked' })
    expect(screen.getByRole('textbox')).toBeTruthy()
  })

  it('renders nothing alert-like when navigationHint is undefined', () => {
    mountControls()

    expect(screen.queryByRole('alert')).toBeNull()
    // Existing surface unchanged: address bar still present.
    expect(screen.getByRole('textbox')).toBeTruthy()
  })

  it('keeps the root className identical with and without a hint (no second row — the toolbar BrowserView has a fixed 48px)', () => {
    const plain = render(createElement(I18nextProvider, { i18n }, createElement(BrowserControls, {
      url: 'https://example.com',
      onNavigate: () => {},
    })))
    const plainRoot = plain.container.firstElementChild as HTMLElement
    const plainClass = plainRoot.className

    cleanup()

    const hinted = render(createElement(I18nextProvider, { i18n }, createElement(BrowserControls, {
      url: 'https://example.com',
      onNavigate: () => {},
      navigationHint: "Can't open file: addresses.",
    })))
    const hintedRoot = hinted.container.firstElementChild as HTMLElement

    // happy-dom has no layout, but an identical className locks out the old
    // h-auto/flex-col second-row variant node-for-node.
    expect(hintedRoot.className).toBe(plainClass)
    expect(hintedRoot.className).not.toContain('h-auto')
    expect(hintedRoot.className).not.toContain('flex-col')
  })

  it('hides the hint overlay while the input is focused', () => {
    mountControls({ navigationHint: 'blocked' })
    expect(screen.getByRole('alert')).toBeTruthy()

    // The overlay is pointer-events-none, so a real click would land on the
    // input and focus it — simulate that focus here.
    fireEvent.focus(screen.getByRole('textbox'))

    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole('textbox')).toBeTruthy()
  })
})
