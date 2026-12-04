/**
 * POO-267: renders the optional navigationHint inline below the address bar.
 *
 * With a hint: a role="alert" live region exposes the text. Without one:
 * nothing is rendered, so every existing BrowserControls consumer keeps its
 * exact current markup.
 */

import { describe, it, expect, beforeAll, afterEach } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') GlobalRegistrator.register()

import { createElement } from 'react'
import { setupI18n, i18n } from '@polo-ai/shared/i18n'

const { render, cleanup, screen } = await import('@testing-library/react')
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
    mountControls({ navigationHint: "Browser tabs can't open file: addresses." })

    const alert = screen.getByRole('alert')
    expect(alert).toBeTruthy()
    expect(alert.textContent).toContain("Browser tabs can't open file: addresses.")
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
})
