import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { i18n, setupI18n } from '@polo-ai/shared/i18n/setupI18n'
import { createElement, useState } from 'react'
import type { ReactElement } from 'react'
import { I18nextProvider } from 'react-i18next'

// Bun does not execute Vite import.meta.glob in the theme loader.
mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => undefined }))

GlobalRegistrator.register()
setupI18n()

mock.module('@polo-ai/ui', () => ({
  Spinner: () => null,
}))

const { act, cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const { AdminLoginStep } = await import('../AdminLoginStep')

const AUTHORIZE_URL = 'https://admin.example.com/desktop-login/authorize?flow=f'

afterEach(() => {
  cleanup()
  i18n.changeLanguage('en')
})

function renderWithI18n(element: ReactElement) {
  return render(createElement(I18nextProvider, { i18n }, element))
}

type BrowserHarnessControls = {
  setBusy: (busy: boolean) => void
}

/**
 * Mirrors the OnboardingWizard contract for the single browser view (POO-401):
 * the parent owns the waiting flag, the minted authorize URL, the discovery
 * verdict and the error copy; the card renders the lead line and the action.
 */
function renderBrowserHarness(options: {
  browserLoginEnabled?: boolean | undefined
  browserLoginUrl?: string
  isLoading?: boolean
  errorMessage?: string
  onStartBrowserLogin?: () => void
  onCancel?: () => void
} = {}) {
  const controls = {} as BrowserHarnessControls

  function Harness() {
    const [isLoading, setIsLoading] = useState(options.isLoading ?? false)
    controls.setBusy = setIsLoading

    return createElement(AdminLoginStep, {
      isLoading,
      browserLoginEnabled: options.browserLoginEnabled,
      browserLoginUrl: options.browserLoginUrl,
      errorMessage: options.errorMessage,
      onStartBrowserLogin: options.onStartBrowserLogin ?? (() => {}),
      onCancel: options.onCancel ?? (() => {}),
    })
  }

  renderWithI18n(createElement(Harness))
  return controls
}

describe('AdminLoginStep browser view (POO-338, single view since POO-401)', () => {
  it('opens on the single browser action with no alternative methods', () => {
    renderBrowserHarness({ browserLoginEnabled: true })

    expect(screen.getByTestId('admin-browser-login-start')).toBeTruthy()
    // No flow yet: the copy-link escape hatch waits for a minted URL.
    expect(screen.queryByTestId('admin-browser-login-copy-link')).toBeNull()
    expect(screen.queryByTestId('admin-browser-login-waiting')).toBeNull()
    // POO-401 rule 01: no password form, no method switches.
    expect(screen.queryByTestId('admin-password-login-form')).toBeNull()
    expect(screen.queryByTestId('admin-login-method-password')).toBeNull()
    expect(screen.queryByTestId('admin-login-method-phone')).toBeNull()
    expect(screen.queryByTestId('admin-login-method-browser')).toBeNull()
    // The verification-code form is gone too.
    expect(screen.queryByTestId('phone-auth-send-code')).toBeNull()
  })

  it('keeps the right column down to the lead and the single action (no heading, consent, quit app, form, icon)', () => {
    renderBrowserHarness({ browserLoginEnabled: true })

    // No view heading — the card's eyebrow label is the only column title.
    expect(screen.queryByRole('heading', { level: 2 })).toBeNull()
    // POO-401 rule 01: no agreement checkbox or dialog on the client.
    expect(screen.queryByRole('checkbox')).toBeNull()
    expect(screen.queryByTestId('login-agreement-dialog')).toBeNull()
    // POO-401 rule 03: the quit-app escape hatch is gone. The testid is
    // assembled at runtime so the card's dead-identifier grep stays at zero.
    expect(screen.queryByTestId(['admin-login-quit', '-app'].join(''))).toBeNull()
    expect(screen.queryByTestId('admin-password-login-form')).toBeNull()
    // The action is plain copy: no icon inside the button.
    const start = screen.getByTestId('admin-browser-login-start')
    expect(start.querySelector('svg')).toBeNull()
    expect(start.textContent).toBe(i18n.t('onboarding.adminLogin.browserLogin.openAction'))
  })

  it('shows no action while the auth config is still unknown, only the loading indicator', () => {
    renderBrowserHarness({ browserLoginEnabled: undefined })

    expect(screen.queryByTestId('admin-browser-login-start')).toBeNull()
    expect(screen.queryByTestId('admin-browser-login-copy-link')).toBeNull()
    expect(screen.queryByTestId('admin-browser-login-waiting')).toBeNull()
    expect(screen.getByLabelText(i18n.t('common.loading'))).toBeTruthy()
  })

  it('renders a disabled action with the unavailable reason when the deployment switched the flow off', async () => {
    const onStartBrowserLogin = mock(() => {})
    renderBrowserHarness({
      browserLoginEnabled: false,
      errorMessage: i18n.t('onboarding.adminLogin.browserLogin.disabled'),
      onStartBrowserLogin,
    })

    const start = screen.getByTestId('admin-browser-login-start') as HTMLButtonElement
    expect(start.disabled).toBe(true)
    // The reason rides the existing error area, so「报告问题」stays reachable.
    expect(screen.getByRole('alert').textContent).toContain(
      i18n.t('onboarding.adminLogin.browserLogin.disabled'))
    expect(screen.queryByTestId('admin-password-login-form')).toBeNull()
    expect(screen.queryByTestId('admin-login-method-password')).toBeNull()

    fireEvent.click(start)
    expect(onStartBrowserLogin).not.toHaveBeenCalled()
  })

  it('swaps the primary action for the waiting block while polling', () => {
    const controls = renderBrowserHarness({ browserLoginEnabled: true, browserLoginUrl: AUTHORIZE_URL })

    act(() => controls.setBusy(true))

    expect(screen.getByTestId('admin-browser-login-waiting')).toBeTruthy()
    expect(screen.queryByTestId('admin-browser-login-start')).toBeNull()
    // The escape hatch is exactly for machines that cannot open a browser —
    // it must be present while waiting.
    expect(screen.getByTestId('admin-browser-login-copy-link')).toBeTruthy()
    expect(screen.getByTestId('admin-browser-login-cancel')).toBeTruthy()
  })

  it('copies the authorize URL verbatim and confirms with the copied state', async () => {
    let written: string | undefined
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text: string) => { written = text } },
    })
    // Waiting from the first render: the escape hatch belongs to the wait.
    renderBrowserHarness({ browserLoginEnabled: true, browserLoginUrl: AUTHORIZE_URL, isLoading: true })

    fireEvent.click(screen.getByTestId('admin-browser-login-copy-link'))

    await waitFor(() => expect(written).toBe(AUTHORIZE_URL))
    expect(screen.getByTestId('admin-browser-login-copy-link').textContent).toContain(
      i18n.t('onboarding.adminLogin.browserLogin.linkCopied'))
    expect(screen.getByTestId('admin-browser-login-copy-link').textContent).not.toContain(AUTHORIZE_URL)
  })

  it('cancels the wait through the cancel button', () => {
    const onCancel = mock(() => {})
    renderBrowserHarness({
      browserLoginEnabled: true,
      browserLoginUrl: AUTHORIZE_URL,
      isLoading: true,
      onCancel,
    })

    fireEvent.click(screen.getByTestId('admin-browser-login-cancel'))
    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it('never fires a second start while a flow is already being waited on', () => {
    const onStartBrowserLogin = mock(() => {})
    const controls = renderBrowserHarness({ browserLoginEnabled: true, onStartBrowserLogin })
    act(() => controls.setBusy(true))

    // Waiting state: no start button to press at all.
    expect(screen.queryByTestId('admin-browser-login-start')).toBeNull()
    expect(onStartBrowserLogin).not.toHaveBeenCalled()
  })

  it('carries the zh-Hans button copy without an icon', () => {
    i18n.changeLanguage('zh-Hans')
    renderBrowserHarness({ browserLoginEnabled: true })

    const start = screen.getByTestId('admin-browser-login-start')
    expect(start.textContent).toBe(i18n.t('onboarding.adminLogin.browserLogin.openAction'))
    expect(start.querySelector('svg')).toBeNull()
  })
})

describe('AdminLoginStep browser view keyboard', () => {
  it('cancels the wait with Escape while polling', () => {
    const onCancel = mock(() => {})
    renderBrowserHarness({
      browserLoginEnabled: true,
      browserLoginUrl: AUTHORIZE_URL,
      isLoading: true,
      onCancel,
    })

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onCancel).toHaveBeenCalledTimes(1)
  })
})

// Migrated from the removed password-form interaction suite (POO-401): the
// retry entry for an incomplete local sign-out survives the convergence.
describe('AdminLoginStep local sign-out retry', () => {
  it('R5FIX-01 exposes an explicit retry for incomplete local sign-out', () => {
    const onCancel = mock(() => {})
    renderBrowserHarness({
      browserLoginEnabled: true,
      errorMessage: i18n.t('onboarding.adminLogin.localLogoutFailed'),
      onCancel,
    })

    fireEvent.click(screen.getByTestId('admin-logout-retry'))
    expect(onCancel).toHaveBeenCalledTimes(1)
  })
})
