import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { i18n, setupI18n } from '@polo-ai/shared/i18n/setupI18n'
import { createElement, useState } from 'react'
import type { ReactElement, ReactNode } from 'react'
import { I18nextProvider } from 'react-i18next'

// Bun does not execute Vite import.meta.glob in the theme loader.
mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => undefined }))


GlobalRegistrator.register()
setupI18n()

mock.module('@polo-ai/ui', () => ({
  Spinner: () => null,
}))
mock.module('@/components/app-shell/PanelHeader', () => ({
  PanelHeader: ({ title }: { title?: string }) => createElement('header', null, title),
}))
mock.module('@/components/ui/HeaderMenu', () => ({
  HeaderMenu: () => null,
}))
mock.module('@/components/ui/scroll-area', () => ({
  ScrollArea: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children),
}))
mock.module('@/components/ui/styled-dropdown', () => ({
  DropdownMenu: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children),
  DropdownMenuTrigger: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children),
  StyledDropdownMenuContent: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children),
  StyledDropdownMenuItem: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children),
}))
mock.module('@/components/ui/menu-context', () => ({
  DropdownMenuProvider: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children),
}))
mock.module('@/components/ui/separator', () => ({
  Separator: () => createElement('hr'),
}))
mock.module('@/components/settings', () => ({
  SettingsCard: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children),
  SettingsSection: ({
    children,
    title,
  }: {
    children?: ReactNode
    title?: string
  }) => createElement(
    'section',
    null,
    createElement('h2', null, title),
    children,
  ),
}))

type TestAppShellContext = {
  currentAdminUser?: {
    username: string
    displayName: string | null
  } | null
}

let appShellContext: TestAppShellContext | null = {
  currentAdminUser: {
    username: 'phone_user',
    displayName: null,
  },
}

mock.module('@/context/AppShellContext', () => ({
  useOptionalAppShellContext: () => appShellContext,
}))

const { cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const userEvent = (await import('@testing-library/user-event')).default
const { AdminLoginStep } = await import('../AdminLoginStep')
const { PhoneAuthStep } = await import('../PhoneAuthStep')
const { default: AccountSecuritySettingsPage } = await import(
  '../../../pages/settings/AccountSecuritySettingsPage'
)
const { default: SettingsNavigator } = await import(
  '../../../pages/settings/SettingsNavigator'
)
const { getVisibleSettingsItems } = await import('../../../../shared/menu-schema')

afterEach(() => {
  cleanup()
  appShellContext = {
    currentAdminUser: {
      username: 'phone_user',
      displayName: null,
    },
  }
})

function renderWithI18n(element: ReactElement) {
  return render(createElement(I18nextProvider, { i18n }, element))
}

describe('PhoneAuthStep rendered interactions', () => {
  it('keeps sending ready on a valid phone alone, asks via the agreement dialog on press, preserves input on failure, and blocks duplicates', async () => {
    let resolveSend!: (result: {
      success: false
      errorCode: 'NETWORK_ERROR'
    }) => void
    const onSendCode = mock(() => new Promise<{
      success: false
      errorCode: 'NETWORK_ERROR'
    }>(resolve => {
      resolveSend = resolve
    }))
    const user = userEvent.setup({ document: window.document })

    renderWithI18n(createElement(PhoneAuthStep, {
      isLoading: false,
      onClearError: mock(() => {}),
      resendDeadlines: new Map(),
      onSendCode,
      onCodeSent: mock(() => {}),
      onVerify: mock(async () => true),
      onUsePassword: mock(() => {}),
    }))

    const phoneInput = screen.getByLabelText('Phone number')
    const sendButton = screen.getByRole('button', { name: 'Get verification code' })
    fireEvent.change(phoneInput, { target: { value: '+86 138 0013 8000' } })
    expect((phoneInput as HTMLInputElement).value).toBe('13800138000')
    // POO-220: a valid phone lights the button up without the agreement —
    // the ask moved from a disabled button into the dialog the press opens.
    expect((sendButton as HTMLButtonElement).disabled).toBe(false)
    expect(screen.queryByTestId('phone-auth-consent-required')).toBeNull()

    await user.click(sendButton)
    expect(await screen.findByTestId('login-agreement-dialog')).toBeTruthy()
    expect(onSendCode).not.toHaveBeenCalled()

    // Confirm checks the box on the user's behalf and sends the code.
    await user.click(screen.getByTestId('confirm-dialog-action'))
    await waitFor(() => expect(onSendCode).toHaveBeenCalledTimes(1))
    expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(true)

    // A second press while the send is in flight stays at one call.
    await user.click(sendButton)
    expect(onSendCode).toHaveBeenCalledTimes(1)

    resolveSend({ success: false, errorCode: 'NETWORK_ERROR' })
    await waitFor(() =>
      expect((sendButton as HTMLButtonElement).disabled).toBe(false))
    expect((phoneInput as HTMLInputElement).value).toBe('13800138000')
  })

  it('keeps the server countdown through a rejected verification, allows explicit retry, and resets on edit', async () => {
    const onSendCode = mock(async () => ({
      success: true as const,
      accepted: true,
      expiresIn: 300,
      resendAfter: 47,
    }))
    const onVerify = mock(async () => false)
    const user = userEvent.setup({ document: window.document })

    function PhoneAuthHarness() {
      const [resendDeadlines, setResendDeadlines] = useState<
        ReadonlyMap<string, number>
      >(() => new Map())

      return createElement(PhoneAuthStep, {
        isLoading: false,
        onClearError: mock(() => {}),
        resendDeadlines,
        onSendCode,
        onCodeSent: (phone: string, resendAfter: number) => {
          setResendDeadlines(current => {
            const next = new Map(current)
            next.set(phone, Date.now() + resendAfter * 1_000)
            return next
          })
        },
        onVerify,
        onUsePassword: mock(() => {}),
      })
    }

    renderWithI18n(createElement(PhoneAuthHarness))

    fireEvent.change(screen.getByLabelText('Phone number'), {
      target: { value: '13800138000' },
    })
    await user.click(screen.getByRole('checkbox'))
    await user.click(screen.getByRole('button', { name: 'Get verification code' }))

    await waitFor(() => {
      const resend = screen.getByRole('button', { name: 'Resend in 47s' })
      expect((resend as HTMLButtonElement).disabled).toBe(true)
    })
    const codeInput = screen.getByLabelText('Verification code')
    expect(codeInput.getAttribute('autocomplete')).toBe('one-time-code')
    fireEvent.change(codeInput, { target: { value: '12 3a45-67' } })
    expect((codeInput as HTMLInputElement).value).toBe('123456')
    await user.click(screen.getByRole('button', { name: 'Continue' }))
    expect(onVerify).toHaveBeenCalledWith('13800138000', '123456')
    expect(onVerify).toHaveBeenCalledTimes(1)
    expect(onSendCode).toHaveBeenCalledTimes(1)
    expect((screen.getByRole('button', { name: /Resend in \d+s/ }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByLabelText('Verification code') as HTMLInputElement).value).toBe('123456')
    onVerify.mockImplementation(async () => true)
    await user.click(screen.getByRole('button', { name: 'Continue' }))
    expect(onVerify).toHaveBeenCalledTimes(2)
    expect(onSendCode).toHaveBeenCalledTimes(1)

    await user.click(screen.getByRole('button', { name: 'Edit' }))
    expect(
      (screen.getByLabelText('Phone number') as HTMLInputElement).value,
    ).toBe('13800138000')
    expect(screen.queryByLabelText('Verification code')).toBeNull()
  })

  it('routes unchecked submit and resend through the agreement ask inside the code scene', async () => {
    const onSendCode = mock(async () => ({
      success: true as const,
      accepted: true,
      expiresIn: 300,
      // Zero deadline so nothing but the consent ask can hold the resend back.
      resendAfter: 0,
    }))
    const onVerify = mock(async () => true)
    const user = userEvent.setup({ document: window.document })

    function PhoneAuthHarness() {
      const [resendDeadlines, setResendDeadlines] = useState<
        ReadonlyMap<string, number>
      >(() => new Map())

      return createElement(PhoneAuthStep, {
        isLoading: false,
        onClearError: mock(() => {}),
        resendDeadlines,
        onSendCode,
        onCodeSent: (phone: string, resendAfter: number) => {
          setResendDeadlines(current => {
            const next = new Map(current)
            next.set(phone, Date.now() + resendAfter * 1_000)
            return next
          })
        },
        onVerify,
        onUsePassword: mock(() => {}),
      })
    }

    renderWithI18n(createElement(PhoneAuthHarness))

    // Unchecked press opens the ask; confirm checks the box and sends.
    fireEvent.change(screen.getByLabelText('Phone number'), {
      target: { value: '13800138000' },
    })
    await user.click(screen.getByRole('button', { name: 'Get verification code' }))
    expect(await screen.findByTestId('login-agreement-dialog')).toBeTruthy()
    await user.click(screen.getByTestId('confirm-dialog-action'))
    await waitFor(() => expect(onSendCode).toHaveBeenCalledTimes(1))

    const codeInput = await screen.findByLabelText('Verification code')
    fireEvent.change(codeInput, { target: { value: '123456' } })

    const continueButton = screen.getByRole('button', { name: 'Continue' })
    const resendButton = screen.getByRole('button', { name: 'Resend code' })
    expect((continueButton as HTMLButtonElement).disabled).toBe(false)
    expect((resendButton as HTMLButtonElement).disabled).toBe(false)

    // Withdrawing the agreement no longer locks the buttons (POO-220) — the
    // press itself asks, and cancelling that ask writes nothing.
    await user.click(screen.getByRole('checkbox'))
    expect((continueButton as HTMLButtonElement).disabled).toBe(false)
    expect((resendButton as HTMLButtonElement).disabled).toBe(false)

    await user.click(continueButton)
    expect(await screen.findByTestId('login-agreement-dialog')).toBeTruthy()
    await user.click(screen.getByTestId('confirm-dialog-cancel'))
    expect(onVerify).not.toHaveBeenCalled()
    expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(false)

    // Confirming checks the box and submits the code.
    await user.click(continueButton)
    expect(await screen.findByTestId('login-agreement-dialog')).toBeTruthy()
    await user.click(screen.getByTestId('confirm-dialog-action'))
    await waitFor(() =>
      expect(onVerify).toHaveBeenCalledWith('13800138000', '123456'))
    expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(true)
    expect(onSendCode).toHaveBeenCalledTimes(1)

    // Resend with consent in place goes straight through.
    await user.click(resendButton)
    await waitFor(() => expect(onSendCode).toHaveBeenCalledTimes(2))
  })

  it('signs a first-time number straight in without any registration or password form', async () => {
    let resolveVerify!: (accepted: boolean) => void
    const onVerify = mock(() => new Promise<boolean>(resolve => {
      resolveVerify = resolve
    }))
    const onSendCode = mock(async () => ({
      success: true as const,
      accepted: true,
      expiresIn: 300,
      resendAfter: 47,
    }))
    const user = userEvent.setup({ document: window.document })

    function PhoneAuthHarness() {
      const [resendDeadlines, setResendDeadlines] = useState<
        ReadonlyMap<string, number>
      >(() => new Map())

      return createElement(PhoneAuthStep, {
        isLoading: false,
        onClearError: mock(() => {}),
        resendDeadlines,
        onSendCode,
        onCodeSent: (phone: string, resendAfter: number) => {
          setResendDeadlines(current => {
            const next = new Map(current)
            next.set(phone, Date.now() + resendAfter * 1_000)
            return next
          })
        },
        onVerify,
        onUsePassword: mock(() => {}),
      })
    }

    renderWithI18n(createElement(PhoneAuthHarness))

    // P70-PHONE-01: one unified entry — the only form ever rendered is
    // phone → code, with no separate sign-up form and no first-time
    // password setup.
    expect(document.querySelector('input[type="password"]')).toBeNull()
    fireEvent.change(screen.getByLabelText('Phone number'), {
      target: { value: '13800138000' },
    })
    await user.click(screen.getByRole('checkbox'))
    await user.click(screen.getByRole('button', { name: 'Get verification code' }))
    const codeInput = await screen.findByLabelText('Verification code')
    expect(document.querySelector('input[type="password"]')).toBeNull()
    expect(
      screen.getByText(/Your personal space is created on first sign-in/),
    ).toBeTruthy()

    fireEvent.change(codeInput, { target: { value: '123456' } })
    const continueButton = screen.getByRole('button', { name: 'Continue' })
    await user.click(continueButton)
    // P70-PHONE-03: duplicate submits collapse into one verification call.
    fireEvent.click(continueButton)
    expect(onVerify).toHaveBeenCalledTimes(1)
    expect(onVerify).toHaveBeenCalledWith('13800138000', '123456')

    // Server-side auto-registration rides the same callback; the scene
    // never grows a password field or an extra registration step.
    resolveVerify(true)
    await waitFor(() => expect((continueButton as HTMLButtonElement).disabled).toBe(false))
    expect(document.querySelector('input[type="password"]')).toBeNull()
    expect(screen.queryByLabelText('Phone number or username')).toBeNull()
  })
})

describe('AdminLoginStep rendered modes', () => {
  it('defaults to phone auth when enabled and switches through the shared tabs', async () => {
    const user = userEvent.setup({ document: window.document })
    renderWithI18n(createElement(AdminLoginStep, {
      phoneAuthEnabled: true,
      onClearError: mock(() => {}),
      onSendPhoneCode: mock(async () => ({
        success: false as const,
        errorCode: 'NETWORK_ERROR',
      })),
      onVerifyPhoneCode: mock(async () => false),
      onSubmit: mock(() => {}),
    }))

    expect(screen.getByLabelText('Phone number')).toBeTruthy()
    // Prototype quiet switch: a single bordered button per mode flip — the
    // current mode shows its own heading, so only the OTHER method renders.
    expect(screen.getByTestId('admin-login-method-password')).toBeTruthy()
    expect(screen.queryByTestId('admin-login-method-phone')).toBeNull()

    await user.click(screen.getByTestId('admin-login-method-password'))
    expect(screen.getByLabelText('Phone number or username')).toBeTruthy()
    expect(screen.getByTestId('admin-login-method-phone')).toBeTruthy()
    expect(screen.queryByTestId('admin-login-method-password')).toBeNull()
  })

  it('keeps per-phone resend deadlines across edit and login tab remounts', async () => {
    const onSendPhoneCode = mock(async () => ({
      success: true as const,
      accepted: true,
      expiresIn: 300,
      resendAfter: 60,
    }))
    const user = userEvent.setup({ document: window.document })
    renderWithI18n(createElement(AdminLoginStep, {
      phoneAuthEnabled: true,
      onClearError: mock(() => {}),
      onSendPhoneCode,
      onVerifyPhoneCode: mock(async () => false),
      onSubmit: mock(() => {}),
    }))

    fireEvent.change(screen.getByLabelText('Phone number'), {
      target: { value: '13800138000' },
    })
    await user.click(screen.getByRole('checkbox'))
    await user.click(screen.getByRole('button', { name: 'Get verification code' }))
    await screen.findByLabelText('Verification code')

    await user.click(screen.getByRole('button', { name: 'Edit' }))
    const samePhoneSend = screen.getByTestId('phone-auth-send-code')
    expect((samePhoneSend as HTMLButtonElement).disabled).toBe(true)
    expect(samePhoneSend.textContent).toContain('Resend in')

    fireEvent.change(screen.getByLabelText('Phone number'), {
      target: { value: '13900139000' },
    })
    expect((samePhoneSend as HTMLButtonElement).disabled).toBe(false)

    fireEvent.change(screen.getByLabelText('Phone number'), {
      target: { value: '13800138000' },
    })
    expect((samePhoneSend as HTMLButtonElement).disabled).toBe(true)

    await user.click(screen.getByTestId('admin-login-method-password'))
    await user.click(screen.getByTestId('admin-login-method-phone'))
    fireEvent.change(screen.getByLabelText('Phone number'), {
      target: { value: '13800138000' },
    })
    await user.click(screen.getByRole('checkbox'))

    const remountedSend = screen.getByTestId('phone-auth-send-code')
    expect((remountedSend as HTMLButtonElement).disabled).toBe(true)
    expect(remountedSend.textContent).toContain('Resend in')
    expect(onSendPhoneCode).toHaveBeenCalledTimes(1)
  })

  it('falls back to password-only mode and submits a legacy username as identifier', async () => {
    const onSubmit = mock(() => {})
    const user = userEvent.setup({ document: window.document })
    renderWithI18n(createElement(AdminLoginStep, {
      phoneAuthEnabled: false,
      onClearError: mock(() => {}),
      onSendPhoneCode: mock(async () => ({
        success: false as const,
        errorCode: 'phone_auth_disabled',
      })),
      onVerifyPhoneCode: mock(async () => false),
      onSubmit,
    }))

    expect(screen.queryByTestId('admin-login-method-phone')).toBeNull()
    await user.type(screen.getByLabelText('Phone number or username'), ' legacy-user ')
    await user.type(screen.getByLabelText('Password'), 'password-123')
    // POO-220: filled fields light the submit up; the unchecked agreement is
    // settled by the ask that the press itself opens.
    expect((screen.getByRole('button', { name: 'Continue' }) as HTMLButtonElement).disabled).toBe(false)
    expect(screen.queryByTestId('admin-login-consent-required')).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Continue' }))
    await screen.findByTestId('login-agreement-dialog')
    await user.click(screen.getByTestId('confirm-dialog-action'))
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith('legacy-user', 'password-123'))
  })
})

describe('AccountSecuritySettingsPage rendered interactions', () => {
  it('hides the entry and form when Admin is unconfigured or logged out', () => {
    for (const unavailableContext of [null, { currentAdminUser: null }]) {
      appShellContext = unavailableContext
      expect(
        getVisibleSettingsItems(Boolean(appShellContext?.currentAdminUser?.username))
          .some(item => item.id === 'account-security'),
      ).toBe(false)

      const navigator = renderWithI18n(createElement(SettingsNavigator, {
        selectedSubpage: null,
        onSelectSubpage: mock(() => {}),
      }))
      expect(screen.queryByTestId('settings-item-account-security')).toBeNull()
      navigator.unmount()

      const page = renderWithI18n(createElement(AccountSecuritySettingsPage))
      expect(screen.getByTestId('account-security-unavailable')).toBeTruthy()
      expect(screen.queryByLabelText('New password')).toBeNull()
      page.unmount()
    }

    appShellContext = {
      currentAdminUser: {
        username: 'phone_user',
        displayName: null,
      },
    }
    expect(
      getVisibleSettingsItems(true)
        .some(item => item.id === 'account-security'),
    ).toBe(true)
    renderWithI18n(createElement(SettingsNavigator, {
      selectedSubpage: null,
      onSelectSubpage: mock(() => {}),
    }))
    expect(screen.getByTestId('settings-item-account-security')).toBeTruthy()
  })

  it('validates locally, blocks duplicate requests, and clears secrets after success', async () => {
    let resolveRequest!: (result: { success: true }) => void
    const adminSetPassword = mock(() => new Promise<{ success: true }>(resolve => {
      resolveRequest = resolve
    }))
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { adminSetPassword },
    })
    const user = userEvent.setup({ document: window.document })

    renderWithI18n(createElement(AccountSecuritySettingsPage))
    const passwordInput = screen.getByLabelText('New password')
    const confirmationInput = screen.getByLabelText('Confirm password')
    const submit = screen.getByRole('button', { name: 'Set password' })

    await user.type(passwordInput, 'password-123')
    await user.type(confirmationInput, 'password-456')
    await user.click(submit)
    expect(adminSetPassword).not.toHaveBeenCalled()
    expect(screen.getByRole('alert').textContent).toBe('The passwords do not match.')

    await user.clear(confirmationInput)
    await user.type(confirmationInput, 'password-123')
    await user.click(submit)
    await user.click(submit)
    expect(adminSetPassword).toHaveBeenCalledTimes(1)
    expect((submit as HTMLButtonElement).disabled).toBe(true)

    resolveRequest({ success: true })
    await waitFor(() => {
      expect(screen.getByRole('status').textContent).toBe('Password updated.')
    })
    expect((passwordInput as HTMLInputElement).value).toBe('')
    expect((confirmationInput as HTMLInputElement).value).toBe('')
  })
})
