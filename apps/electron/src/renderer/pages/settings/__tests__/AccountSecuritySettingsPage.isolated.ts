/**
 * POO-401: the account-security (reauth password) page interactions moved out
 * of the login-card interaction suite — the login card dropped its password
 * form, but the settings page and its CLS-09 guard are unchanged (content
 * migrated verbatim from the former PhoneAuthStep.interaction.isolated.ts).
 */
import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { i18n, setupI18n } from '@polo-ai/shared/i18n/setupI18n'
import { createElement } from 'react'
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

const { cleanup, render, screen, waitFor } = await import('@testing-library/react')
const userEvent = (await import('@testing-library/user-event')).default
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
