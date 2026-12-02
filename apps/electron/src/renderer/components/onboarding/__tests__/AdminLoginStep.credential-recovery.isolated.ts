import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { i18n, setupI18n } from '@polo-ai/shared/i18n/setupI18n'
import { createElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import type { CredentialStoreResetOutcome } from '../OnboardingWizard'

// Bun does not execute Vite import.meta.glob in the theme loader.
mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => undefined }))

GlobalRegistrator.register()
setupI18n()

mock.module('@polo-ai/ui', () => ({
  Spinner: () => null,
}))

const { act, cleanup, render, screen } = await import('@testing-library/react')
const userEvent = (await import('@testing-library/user-event')).default
const { AdminLoginStep } = await import('../AdminLoginStep')

const CODE = 'LOCAL_CREDENTIAL_STORE_UNREADABLE'

afterEach(() => {
  cleanup()
  i18n.changeLanguage('en')
})

function renderStep(props: {
  credentialStoreRecovery?: { reason: 'login_failed' | 'startup_check'; code?: string }
  credentialStoreNotice?: 'reset_done'
  onResetCredentialStore?: () => Promise<CredentialStoreResetOutcome>
  isLoading?: boolean
}) {
  const element = createElement(AdminLoginStep, {
    errorMessage: undefined,
    isLoading: props.isLoading ?? false,
    phoneAuthEnabled: false,
    onClearError: () => {},
    onSendPhoneCode: async () => ({ success: false as const, errorCode: 'phone_auth_disabled' }),
    onVerifyPhoneCode: async () => false,
    onSubmit: () => {},
    credentialStoreRecovery: props.credentialStoreRecovery,
    credentialStoreNotice: props.credentialStoreNotice,
    onResetCredentialStore: props.onResetCredentialStore,
  })
  return render(createElement(I18nextProvider, { i18n }, element))
}

const recoveryEntry = () => screen.queryByTestId('credential-store-recovery')

describe('AdminLoginStep credential store recovery entry (POO-225)', () => {
  it('is absent on the ordinary login page and on a thin client (no reset handler)', () => {
    renderStep({})
    expect(recoveryEntry()).toBeNull()

    cleanup()
    renderStep({ credentialStoreRecovery: { reason: 'startup_check', code: CODE } })
    // Without onResetCredentialStore (remote server behind the client) the
    // entry must not promise a reset this device cannot run.
    expect(recoveryEntry()).toBeNull()
  })

  it('explains the unreadable file with its code and offers the one recovery action (OBS-REC-01)', () => {
    renderStep({
      credentialStoreRecovery: { reason: 'login_failed', code: CODE },
      onResetCredentialStore: async () => ({ ok: true }),
    })
    const entry = recoveryEntry()
    expect(entry).toBeTruthy()
    expect(entry!.getAttribute('role')).toBe('alert')
    expect(entry!.textContent).toContain(i18n.t('onboarding.adminLogin.credentialStoreUnreadable', { code: CODE }))
    expect(entry!.textContent).toContain(i18n.t('onboarding.adminLogin.credentialStoreResetHint'))
    const action = screen.getByTestId('credential-store-reset')
    expect(action.textContent).toBe(i18n.t('onboarding.adminLogin.credentialStoreResetAction'))
    // The login form stays available behind the entry.
    expect(screen.getByTestId('admin-password-login-form')).toBeTruthy()
  })

  it('uses the startup-check copy when the health check found the problem before any sign-in (OBS-REC-02)', () => {
    renderStep({
      credentialStoreRecovery: { reason: 'startup_check' },
      onResetCredentialStore: async () => ({ ok: true }),
    })
    expect(recoveryEntry()!.textContent).toContain(i18n.t('onboarding.adminLogin.credentialStoreUnreadableDetected', { code: CODE }))
  })

  it('the action opens the confirm dialog that names the custom model key loss; cancel changes nothing (OBS-REC-03)', async () => {
    const onResetCredentialStore = mock(async () => ({ ok: true as const }))
    renderStep({ credentialStoreRecovery: { reason: 'startup_check' }, onResetCredentialStore })
    const user = userEvent.setup({ document: window.document })

    await user.click(screen.getByTestId('credential-store-reset'))

    const dialog = await screen.findByTestId('credential-store-reset-confirm')
    expect(dialog.textContent).toContain(i18n.t('onboarding.adminLogin.credentialStoreResetConfirmTitle'))
    expect(dialog.textContent).toContain(i18n.t('onboarding.adminLogin.credentialStoreResetConfirmDescription'))
    expect(dialog.textContent).toContain(i18n.t('onboarding.adminLogin.credentialStoreResetConfirmKeysWarning'))
    expect(screen.getByTestId('confirm-dialog-action').textContent).toBe(i18n.t('onboarding.adminLogin.credentialStoreResetConfirmAction'))
    expect(onResetCredentialStore).not.toHaveBeenCalled()

    await user.click(screen.getByTestId('confirm-dialog-cancel'))

    expect(screen.queryByTestId('credential-store-reset-confirm')).toBeNull()
    expect(onResetCredentialStore).not.toHaveBeenCalled()
    // The entry is still there: cancelling is not a decision to give up.
    expect(recoveryEntry()).toBeTruthy()
  })

  it('only the dialog confirm runs the reset, once', async () => {
    const onResetCredentialStore = mock(async () => ({ ok: true as const }))
    renderStep({ credentialStoreRecovery: { reason: 'login_failed', code: CODE }, onResetCredentialStore })
    const user = userEvent.setup({ document: window.document })

    await user.click(screen.getByTestId('credential-store-reset'))
    await screen.findByTestId('credential-store-reset-confirm')
    await user.click(screen.getByTestId('confirm-dialog-action'))

    expect(onResetCredentialStore).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('credential-store-reset-confirm')).toBeNull()
  })

  it('a failed reset keeps the dialog open with the reported facts for retry or cancel', async () => {
    const onResetCredentialStore = mock(async () => ({
      ok: false as const,
      message: i18n.t('onboarding.adminLogin.credentialStoreResetFailed', { code: 'LOCAL_CREDENTIAL_WRITE_FAILED' }),
    }))
    renderStep({ credentialStoreRecovery: { reason: 'login_failed', code: CODE }, onResetCredentialStore })
    const user = userEvent.setup({ document: window.document })

    await user.click(screen.getByTestId('credential-store-reset'))
    await screen.findByTestId('credential-store-reset-confirm')
    await user.click(screen.getByTestId('confirm-dialog-action'))

    expect(onResetCredentialStore).toHaveBeenCalledTimes(1)
    const error = await screen.findByTestId('confirm-dialog-error')
    expect(error.textContent).toContain(i18n.t('onboarding.adminLogin.credentialStoreResetFailed', { code: 'LOCAL_CREDENTIAL_WRITE_FAILED' }))

    // Retry runs the reset again; cancel finally closes without a third call.
    await user.click(screen.getByTestId('confirm-dialog-action'))
    expect(onResetCredentialStore).toHaveBeenCalledTimes(2)
    await user.click(screen.getByTestId('confirm-dialog-cancel'))
    expect(screen.queryByTestId('credential-store-reset-confirm')).toBeNull()
    expect(onResetCredentialStore).toHaveBeenCalledTimes(2)
  })

  it('disables the entry while a sign-in is in flight and shows the done notice after a reset', () => {
    renderStep({
      credentialStoreRecovery: { reason: 'startup_check' },
      onResetCredentialStore: async () => ({ ok: true }),
      isLoading: true,
    })
    expect((screen.getByTestId('credential-store-reset') as HTMLButtonElement).disabled).toBe(true)

    cleanup()
    renderStep({ credentialStoreNotice: 'reset_done', onResetCredentialStore: async () => ({ ok: true }) })
    const notice = screen.getByTestId('credential-store-reset-done')
    expect(notice.getAttribute('role')).toBe('status')
    expect(notice.textContent).toContain(i18n.t('onboarding.adminLogin.credentialStoreResetDone'))
    expect(recoveryEntry()).toBeNull()
  })
})
