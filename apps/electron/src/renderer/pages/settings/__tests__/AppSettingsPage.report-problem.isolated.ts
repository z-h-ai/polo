/**
 * POO-226 K3 · OBS-FB-01 — the report entry on the settings About card (fix1
 * of the independent review: the entry had no unit test).
 *
 * - where this build exposes the support channels the About card carries the
 *   entry with the report copy (English and the shipped zh-Hans), and it
 *   opens the one-click dialog;
 * - where they are not available (an older local server behind a thin
 *   client) or absent, no entry is rendered — the card hides it instead of
 *   promising a report this client cannot make.
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { i18n, setupI18n } from '@polo-ai/shared/i18n/setupI18n'
import type { SupportReportOutcome, SupportReportPreview } from '@polo-ai/shared/support'
import { createElement } from 'react'
import type { ButtonHTMLAttributes, ReactElement, ReactNode } from 'react'
import { I18nextProvider } from 'react-i18next'

GlobalRegistrator.register()
setupI18n()
await i18n.changeLanguage('en')

mock.module('@polo-ai/ui', () => ({
  Spinner: () => null,
}))
// POO-226: the page mounts the report dialog, whose workbench style adapter
// reads the optional theme (Vite-only theme glob otherwise).
mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => undefined }))
mock.module('@/components/ui/client-workbench', () => ({
  clientWorkbenchFocusClassName: '',
  clientWorkbenchDialogClassName: '',
  clientWorkbenchOverlayClassName: '',
  clientWorkbenchMenuClassName: '',
  clientWorkbenchPrimaryClassName: '',
  clientWorkbenchButtonClassName: '',
  clientWorkbenchDestructiveClassName: '',
  useClientWorkbenchStyle: () => ({}),
  useClientMaterialScope: () => ({}),
}))
mock.module('sonner', () => ({
  toast: { success: mock(() => {}), error: mock(() => {}), info: mock(() => {}) },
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
mock.module('@/components/ui/button', () => ({
  Button: ({
    children,
    ...props
  }: ButtonHTMLAttributes<HTMLButtonElement>) =>
    createElement('button', { type: 'button', ...props }, children),
}))
mock.module('@/lib/navigate', () => ({
  TAB_REACTIVATED_EVENT: 'polo-ai-tab-reactivated',
  routes: { view: { settings: () => '/settings/app' } },
}))
mock.module('@/hooks/useUpdateChecker', () => ({
  useUpdateChecker: () => ({
    checkForUpdates: async () => {},
    downloadProgress: 0,
    isDownloading: false,
    updateInfo: null,
  }),
}))
mock.module('@/components/settings', () => ({
  SettingsCard: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children),
  SettingsCardFooter: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children),
  SettingsInput: () => null,
  SettingsRow: ({
    children,
    description,
    label,
  }: {
    children?: ReactNode
    description?: ReactNode
    label?: ReactNode
  }) => createElement(
    'div',
    null,
    createElement('div', null, label),
    createElement('div', null, description),
    children,
  ),
  SettingsSection: ({
    children,
    description,
    title,
  }: {
    children?: ReactNode
    description?: ReactNode
    title?: ReactNode
  }) => createElement(
    'section',
    null,
    createElement('h2', null, title),
    createElement('p', null, description),
    children,
  ),
  SettingsToggle: () => null,
}))

const { cleanup, fireEvent, render, screen } = await import('@testing-library/react')
const { default: AppSettingsPage } = await import('../AppSettingsPage')

const PREVIEW: SupportReportPreview = {
  draft: { category: 'bug', attachments: [], clientVersion: '0.33.2', clientPlatform: 'darwin/arm64 25.6.0' },
  items: [],
  authenticated: true,
  adminUrl: 'https://admin.test',
}
const RECEIPT: SupportReportOutcome = { ok: true, reportNumber: 'FB-ABCD-EFGH', receivedAt: '2026-11-30T01:00:00.000Z', anonymous: false }

/** The support channels as this build exposes them; `absent` leaves them off the bridge entirely. */
type Support = 'available' | 'unavailable' | 'absent'

function setElectronApi(support: Support): void {
  const api: Record<string, unknown> = {
    getBrowserToolEnabled: async () => true,
    getKeepAwakeWhileRunning: async () => false,
    getNetworkProxySettings: async () => ({
      enabled: false,
    }),
    getNotificationsEnabled: async () => true,
    getRuntimeEnvironment: () => 'electron',
    getTerminalIntegrationStatus: async () => ({
      success: false,
      errorCode: 'status_failed',
      errorParams: { operation: 'status' },
    }),
    installTerminalIntegration: async () => {
      throw new Error('unexpected install')
    },
    setBrowserToolEnabled: async () => {},
    setKeepAwakeWhileRunning: async () => {},
    setNetworkProxySettings: async () => {},
    setNotificationsEnabled: async () => {},
    uninstallTerminalIntegration: async () => {
      throw new Error('unexpected uninstall')
    },
  }
  if (support !== 'absent') {
    api.supportPreviewReport = async () => PREVIEW
    api.supportSubmitReport = async () => RECEIPT
    api.isChannelAvailable = () => support === 'available'
  }
  ;(window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = api
}

function renderPage(): ReturnType<typeof render> {
  return render(
    createElement(
      I18nextProvider,
      { i18n },
      createElement(AppSettingsPage) as ReactElement,
    ),
  )
}

const entry = () => screen.queryByTestId('settings-about-report-problem')

beforeEach(async () => {
  await i18n.changeLanguage('en')
  setElectronApi('available')
})

afterEach(() => {
  cleanup()
  i18n.changeLanguage('en')
})

describe('App settings About card report entry (POO-226 · OBS-FB-01)', () => {
  it('is visible on the About card with the report copy and opens the one-click dialog', async () => {
    renderPage()
    await screen.findByTestId('settings-about-report-problem')
    expect(entry()!.textContent).toBe('Report a problem')
    // On the About card, as the "Need help?" row, with the review hint.
    const section = entry()!.closest('section')!
    expect(section.querySelector('h2')?.textContent).toBe('About')
    expect(section.textContent).toContain('Need help?')
    expect(section.textContent).toContain('Review what gets sent before you submit; works without signing in.')

    fireEvent.click(entry()!)
    await screen.findByTestId('report-problem-form')
    expect(screen.getByTestId('report-problem-title').textContent).toBe('Report a problem')
  })

  it('carries the shipped zh-Hans copy', async () => {
    await i18n.changeLanguage('zh-Hans')
    renderPage()
    await screen.findByTestId('settings-about-report-problem')
    expect(entry()!.textContent).toBe('报告问题')
    expect(entry()!.closest('section')!.querySelector('h2')?.textContent).toBe('关于')
  })

  for (const support of ['unavailable', 'absent'] as const) {
    it(`renders no entry when the support channels are ${support}`, async () => {
      setElectronApi(support)
      renderPage()
      await screen.findByText('About')
      expect(entry()).toBeNull()
      expect(screen.queryByTestId('report-problem-dialog')).toBeNull()
      // The rest of the card is untouched.
      expect(screen.getByText('Version')).toBeTruthy()
    })
  }
})
