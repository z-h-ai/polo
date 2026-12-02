import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { i18n, setupI18n } from '@polo-ai/shared/i18n/setupI18n'
import { createElement } from 'react'
import { I18nextProvider } from 'react-i18next'

/**
 * POO-226 K3 · OBS-FB-01 — the "报告问题" entry beside a login error (fix1 of
 * the independent review: the entry had no unit test).
 *
 * - with a login error the entry is visible, carries the report copy (English
 *   and the shipped zh-Hans) and opens the report when clicked — in the
 *   password scene and in the verification-code scene alike;
 * - while a sign-in is in flight it is disabled, like every other control;
 * - without the handler (thin client) nothing is rendered, and without an
 *   error there is no entry: it lives inside the error block.
 */

// Bun does not execute Vite import.meta.glob in the theme loader.
mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => undefined }))

GlobalRegistrator.register()
setupI18n()

mock.module('@polo-ai/ui', () => ({
  Spinner: () => null,
}))

const { cleanup, fireEvent, render, screen } = await import('@testing-library/react')
const { AdminLoginStep } = await import('../AdminLoginStep')

const ERROR = 'Invalid username or password. Please try again.'

function renderStep(props: { errorMessage?: string; isLoading?: boolean; phoneAuthEnabled?: boolean; onReportProblem?: () => void }) {
  return render(createElement(I18nextProvider, { i18n }, createElement(AdminLoginStep, {
    errorMessage: props.errorMessage,
    isLoading: props.isLoading ?? false,
    phoneAuthEnabled: props.phoneAuthEnabled ?? false,
    onClearError: () => {},
    onSendPhoneCode: async () => ({ success: false as const, errorCode: 'phone_auth_disabled' }),
    onVerifyPhoneCode: async () => false,
    onSubmit: () => {},
    onReportProblem: props.onReportProblem,
  })))
}

const entry = () => screen.queryByTestId('admin-login-report-problem') as HTMLButtonElement | null

afterEach(() => {
  cleanup()
  i18n.changeLanguage('en')
})

describe('AdminLoginStep report-problem entry (POO-226 · OBS-FB-01)', () => {
  it('is visible beside a login error with the report copy and opens the report', async () => {
    const onReportProblem = mock(() => {})
    renderStep({ errorMessage: ERROR, onReportProblem })
    await screen.findByTestId('admin-login-report-problem')
    expect(entry()!.textContent).toBe('Report a problem')
    expect(entry()!.disabled).toBe(false)
    // It sits inside the error block, next to the reason.
    expect(entry()!.closest('[role="alert"]')?.textContent).toContain(ERROR)
    expect(screen.getByTestId('admin-password-login-form')).toBeTruthy()

    fireEvent.click(entry()!)
    expect(onReportProblem).toHaveBeenCalledTimes(1)
  })

  it('carries the shipped zh-Hans copy', async () => {
    await i18n.changeLanguage('zh-Hans')
    renderStep({ errorMessage: ERROR, onReportProblem: () => {} })
    await screen.findByTestId('admin-login-report-problem')
    expect(entry()!.textContent).toBe('报告问题')
  })

  it('is there in the verification-code scene as well', async () => {
    renderStep({ errorMessage: ERROR, phoneAuthEnabled: true, onReportProblem: () => {} })
    await screen.findByTestId('admin-login-report-problem')
    expect(entry()!.textContent).toBe('Report a problem')
    // The error block (and with it the entry) is shared by both scenes.
    expect(screen.getByLabelText('Phone number')).toBeTruthy()
  })

  it('is disabled while a sign-in is in flight, and a click does nothing', async () => {
    const onReportProblem = mock(() => {})
    renderStep({ errorMessage: ERROR, isLoading: true, onReportProblem })
    await screen.findByTestId('admin-login-report-problem')
    expect(entry()!.disabled).toBe(true)
    fireEvent.click(entry()!)
    expect(onReportProblem).not.toHaveBeenCalled()
  })

  it('renders no entry without the handler (thin client), and none without an error', async () => {
    renderStep({ errorMessage: ERROR })
    await screen.findByRole('alert')
    // The error itself is still explained; only the entry is withheld.
    expect(screen.getByRole('alert').textContent).toContain(ERROR)
    expect(entry()).toBeNull()

    cleanup()
    renderStep({ onReportProblem: () => {} })
    await screen.findByTestId('admin-password-login-form')
    expect(entry()).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
