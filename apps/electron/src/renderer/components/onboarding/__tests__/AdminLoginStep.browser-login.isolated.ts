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
const userEvent = (await import('@testing-library/user-event')).default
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
 * Mirrors the OnboardingWizard contract for the browser view: the parent owns
 * the waiting flag and the minted authorize URL, the card owns the consent
 * checkbox and the selected method view.
 */
function renderBrowserHarness(options: {
  phoneAuthEnabled?: boolean
  browserLoginEnabled?: boolean
  browserLoginUrl?: string
  isLoading?: boolean
  onStartBrowserLogin?: () => void
} = {}) {
  const controls = {} as BrowserHarnessControls

  function Harness() {
    const [isLoading, setIsLoading] = useState(options.isLoading ?? false)
    controls.setBusy = setIsLoading

    return createElement(AdminLoginStep, {
      isLoading,
      phoneAuthEnabled: options.phoneAuthEnabled ?? false,
      browserLoginEnabled: options.browserLoginEnabled ?? true,
      browserLoginUrl: options.browserLoginUrl,
      onClearError: () => {},
      onSendPhoneCode: async () => ({ success: false as const, errorCode: 'phone_auth_disabled' }),
      onVerifyPhoneCode: async () => false,
      onSubmit: () => {},
      onStartBrowserLogin: options.onStartBrowserLogin ?? (() => {}),
      onCancel: () => {},
    })
  }

  renderWithI18n(createElement(Harness))
  return controls
}

describe('AdminLoginStep browser view (POO-338)', () => {
  it('opens on the browser view with the primary action and the password escape hatch', () => {
    renderBrowserHarness({ phoneAuthEnabled: false })

    expect(screen.getByTestId('admin-browser-login-start')).toBeTruthy()
    // No flow yet: the copy-link escape hatch waits for a minted URL.
    expect(screen.queryByTestId('admin-browser-login-copy-link')).toBeNull()
    expect(screen.queryByTestId('admin-browser-login-waiting')).toBeNull()
    // The password view stays one quiet switch away; no phone switch without
    // phone auth.
    expect(screen.getByTestId('admin-login-method-password')).toBeTruthy()
    expect(screen.queryByTestId('admin-login-method-phone')).toBeNull()
    // The password form itself is not on screen.
    expect(screen.queryByTestId('admin-password-login-form')).toBeNull()
  })

  it('starts through the agreement ask when unchecked; confirm ticks the box and starts', async () => {
    const onStartBrowserLogin = mock(() => {})
    const user = userEvent.setup({ document: window.document })
    renderBrowserHarness({ onStartBrowserLogin })

    await user.click(screen.getByTestId('admin-browser-login-start'))

    expect(await screen.findByTestId('login-agreement-dialog')).toBeTruthy()
    expect(onStartBrowserLogin).not.toHaveBeenCalled()

    await user.click(screen.getByTestId('confirm-dialog-action'))
    await waitFor(() => expect(onStartBrowserLogin).toHaveBeenCalledTimes(1))
    expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(true)
    expect(screen.queryByTestId('login-agreement-dialog')).toBeNull()
  })

  it('starts straight away once the agreement is checked, without the ask', async () => {
    const onStartBrowserLogin = mock(() => {})
    const user = userEvent.setup({ document: window.document })
    renderBrowserHarness({ onStartBrowserLogin })

    await user.click(screen.getByRole('checkbox'))
    await user.click(screen.getByTestId('admin-browser-login-start'))

    expect(screen.queryByTestId('login-agreement-dialog')).toBeNull()
    expect(onStartBrowserLogin).toHaveBeenCalledTimes(1)
  })

  it('swaps the primary action for the waiting block while polling and keeps the clause readable', async () => {
    const controls = renderBrowserHarness({ browserLoginUrl: AUTHORIZE_URL })

    act(() => controls.setBusy(true))

    expect(screen.getByTestId('admin-browser-login-waiting')).toBeTruthy()
    expect(screen.queryByTestId('admin-browser-login-start')).toBeNull()
    // The escape hatch is exactly for machines that cannot open a browser —
    // it must be present while waiting.
    expect(screen.getByTestId('admin-browser-login-copy-link')).toBeTruthy()
    expect(screen.getByTestId('admin-browser-login-cancel')).toBeTruthy()
    // Switching away stays possible mid-wait; the trust row is disabled.
    expect((screen.getByRole('checkbox') as HTMLInputElement).disabled).toBe(true)
  })

  it('copies the authorize URL verbatim and confirms with the copied state', async () => {
    let written: string | undefined
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text: string) => { written = text } },
    })
    // Waiting from the first render: the escape hatch belongs to the wait.
    renderBrowserHarness({ browserLoginUrl: AUTHORIZE_URL, isLoading: true })

    fireEvent.click(screen.getByTestId('admin-browser-login-copy-link'))

    await waitFor(() => expect(written).toBe(AUTHORIZE_URL))
    expect(screen.getByTestId('admin-browser-login-copy-link').textContent).toContain(
      i18n.t('onboarding.adminLogin.browserLogin.linkCopied'))
    expect(screen.getByTestId('admin-browser-login-copy-link').textContent).not.toContain(AUTHORIZE_URL)
  })

  it('cancels the wait through the cancel button', async () => {
    const onCancel = mock(() => {})
    function Harness() {
      const [isLoading] = useState(true)
      return createElement(AdminLoginStep, {
        isLoading,
        phoneAuthEnabled: false,
        browserLoginEnabled: true,
        browserLoginUrl: AUTHORIZE_URL,
        onClearError: () => {},
        onSendPhoneCode: async () => ({ success: false as const, errorCode: 'phone_auth_disabled' }),
        onVerifyPhoneCode: async () => false,
        onSubmit: () => {},
        onStartBrowserLogin: () => {},
        onCancel,
      })
    }
    renderWithI18n(createElement(Harness))

    const user = userEvent.setup({ document: window.document })
    await user.click(screen.getByTestId('admin-browser-login-cancel'))
    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it('round-trips to the password view and back through the quiet switches', async () => {
    const onStartBrowserLogin = mock(() => {})
    const user = userEvent.setup({ document: window.document })
    renderBrowserHarness({ phoneAuthEnabled: true, onStartBrowserLogin })

    await user.click(screen.getByTestId('admin-login-method-password'))
    expect(screen.getByTestId('admin-password-login-form')).toBeTruthy()
    // The password view offers the browser switch back.
    expect(screen.getByTestId('admin-login-method-browser')).toBeTruthy()
    expect(screen.queryByTestId('admin-browser-login-start')).toBeNull()

    await user.click(screen.getByTestId('admin-login-method-browser'))
    expect(screen.getByTestId('admin-browser-login-start')).toBeTruthy()

    // And the phone switch is on both views where phone auth is enabled.
    await user.click(screen.getByTestId('admin-login-method-phone'))
    expect(screen.getByTestId('admin-login-method-password')).toBeTruthy()
  })

  it('never fires a second start while a flow is already being waited on', async () => {
    const onStartBrowserLogin = mock(() => {})
    const controls = renderBrowserHarness({ onStartBrowserLogin })
    act(() => controls.setBusy(true))

    // Waiting state: no start button to press at all.
    expect(screen.queryByTestId('admin-browser-login-start')).toBeNull()
    expect(onStartBrowserLogin).not.toHaveBeenCalled()
  })
})

describe('AdminLoginStep browser flag off keeps the legacy card', () => {
  it('renders the password view when the deployment does not offer browser login', () => {
    renderBrowserHarness({ browserLoginEnabled: false })

    expect(screen.getByTestId('admin-password-login-form')).toBeTruthy()
    expect(screen.queryByTestId('admin-browser-login-start')).toBeNull()
    expect(screen.queryByTestId('admin-login-method-browser')).toBeNull()
  })
})

describe('AdminLoginStep browser view keyboard', () => {
  it('cancels the wait with Escape while polling', async () => {
    const onCancel = mock(() => {})
    function Harness() {
      const [isLoading] = useState(true)
      return createElement(AdminLoginStep, {
        isLoading,
        phoneAuthEnabled: false,
        browserLoginEnabled: true,
        browserLoginUrl: AUTHORIZE_URL,
        onClearError: () => {},
        onSendPhoneCode: async () => ({ success: false as const, errorCode: 'phone_auth_disabled' }),
        onVerifyPhoneCode: async () => false,
        onSubmit: () => {},
        onStartBrowserLogin: () => {},
        onCancel,
      })
    }
    renderWithI18n(createElement(Harness))

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onCancel).toHaveBeenCalledTimes(1)
  })
})
