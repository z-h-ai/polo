/**
 * POO-391 U6 · AboutSettingsPage (isolated happy-dom render).
 * Proven contracts (USET-16 unit layer):
 *
 * - the four sections render top to bottom as 版本与更新 → 隐私 → 帮助 → 诊断信息;
 * - the「自动更新」toggle reads the persisted state and shows it (default on);
 * - when a check found an update but auto-update is off ('available'), the
 *  「发现新版本」row appears with「下载并安装」and the click goes through the
 *   update:download channel;
 * - 诊断信息 starts collapsed, the header reveals the fact sections (all
 *   diagnostics-* testids intact), and a { about, diagnostics } reveal lands
 *   expanded and is consumed (cleared);
 * - the page renders without an account and carries the report-problem entry;
 * - no service configured → terms/privacy rows are hidden.
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement } from 'react'
import type { ReactElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { getDefaultStore } from 'jotai'
import type { UpdateInfo } from '../../../../shared/types'
import type { SupportDiagnosticsInfo } from '@polo-ai/shared/support'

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

const toasts: string[] = []
mock.module('sonner', () => ({
  toast: {
    success: (message: string) => { toasts.push(`success:${message}`) },
    error: (message: string) => { toasts.push(`error:${message}`) },
    info: (message: string) => { toasts.push(`info:${message}`) },
  },
}))
mock.module('@polo-ai/ui', () => ({
  Spinner: () => null,
  loadChunkWithFreshUrl: (load: () => Promise<unknown>) => load,
  pickChunkExport: (ns: object, name: string) => (ns as Record<string, unknown>)[name],
}))

// The reporting toggle keeps the error-reporting facade in step — observed
// through this spy instead of the real facade (whose queue would trigger the
// real lazy SDK load in a component test).
const toggleSyncs: boolean[] = []
mock.module('@/lib/error-reporting', () => ({
  syncErrorReportingToggle: (enabled: boolean) => { toggleSyncs.push(enabled) },
}))
mock.module('@/components/app-shell/PanelHeader', () => ({
  PanelHeader: ({ title }: { title?: string }) => createElement('header', null, title),
}))
mock.module('@/components/ui/scroll-area', () => ({
  ScrollArea: ({ children }: { children?: React.ReactNode }) => createElement('div', null, children),
}))

GlobalRegistrator.register()
setupI18n()

const { cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const { default: AboutSettingsPage } = await import('../AboutSettingsPage')
const { settingsRevealAtom } = await import('@/atoms/settings-navigation')

const READY: SupportDiagnosticsInfo = {
  app: { version: '0.33.2', build: 'dev', os: 'darwin', osRelease: '25.6.0', arch: 'arm64', packaged: false },
  adminUrl: 'https://admin.test',
  diagLog: { enabled: true, path: '/Users/me/Library/Logs/polo/diag.log' },
  credentialStore: { status: 'ready' },
  connectivity: { status: 'reachable', latencyMs: 12 },
}

interface HarnessState {
  updateInfo: UpdateInfo
  autoUpdateEnabled: boolean
  adminUrl: string | null
  diagnosticsFail?: boolean
}

interface HarnessCalls {
  downloads: number
  setAutoUpdate: Array<boolean>
  openedUrls: string[]
}

function makeApi(overrides: Partial<HarnessState> = {}): { state: HarnessState; calls: HarnessCalls } {
  const state: HarnessState = {
    updateInfo: {
      available: false,
      currentVersion: '0.81.0',
      latestVersion: null,
      downloadState: 'idle',
      downloadProgress: 0,
    },
    autoUpdateEnabled: true,
    adminUrl: READY.adminUrl,
    ...overrides,
  }
  const calls: HarnessCalls = { downloads: 0, setAutoUpdate: [], openedUrls: [] }
  const listeners: Array<(info: UpdateInfo) => void> = []
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      getRuntimeEnvironment: () => 'electron',
      // update hook
      getUpdateInfo: async () => state.updateInfo,
      checkForUpdates: async () => state.updateInfo,
      installUpdate: async () => {},
      downloadUpdate: async () => {
        calls.downloads += 1
        return state.updateInfo
      },
      dismissUpdate: async () => {},
      getDismissedUpdateVersion: async () => null,
      onUpdateAvailable: (callback: (info: UpdateInfo) => void) => {
        listeners.push(callback)
        return () => {}
      },
      onUpdateDownloadProgress: () => () => {},
      // auto-update toggle
      getAutoUpdateEnabled: async () => state.autoUpdateEnabled,
      setAutoUpdateEnabled: async (enabled: boolean) => {
        state.autoUpdateEnabled = enabled
        calls.setAutoUpdate.push(enabled)
      },
      // error reporting toggle
      getErrorReportingEnabled: async () => true,
      setErrorReportingEnabled: async (enabled: boolean) => { toggleSyncs.push(enabled) },
      // diagnostics probe + reveal
      supportDiagnosticsInfo: async () => {
        if (state.diagnosticsFail) throw new Error('rpc down')
        return { ...READY, adminUrl: state.adminUrl }
      },
      supportOpenDiagLogFolder: async () => {},
      // report entry availability
      supportPreviewReport: async () => { throw new Error('not part of this test') },
      supportSubmitReport: async () => { throw new Error('not part of this test') },
      isChannelAvailable: () => true,
      // help links
      openUrl: (url: string) => { calls.openedUrls.push(url) },
    },
  })
  return { state, calls }
}

function renderPage() {
  const Page = AboutSettingsPage as unknown as () => ReactElement
  return render(createElement(I18nextProvider, { i18n }, createElement(Page)))
}

function switchOf(testid: string): HTMLElement {
  return screen.getByTestId(testid).querySelector('[role="switch"]') as HTMLElement
}

// The jotai default store is a file-wide singleton; pin the atom before each
// test so assertions start from a known state.
const store = getDefaultStore()

beforeEach(async () => {
  await i18n.changeLanguage('en')
  toasts.length = 0
  toggleSyncs.length = 0
  store.set(settingsRevealAtom, null)
})

afterEach(cleanup)

describe('AboutSettingsPage (POO-391 U6)', () => {
  it('renders the four sections in order: update → privacy → help → diagnostics', async () => {
    makeApi()
    renderPage()

    const update = await screen.findByTestId('about-section-update')
    const privacy = screen.getByTestId('about-section-privacy')
    const help = screen.getByTestId('about-section-help')
    const diagnostics = screen.getByTestId('about-section-diagnostics')

    const order = [update, privacy, help, diagnostics]
    for (let i = 0; i < order.length - 1; i++) {
      expect(order[i]!.compareDocumentPosition(order[i + 1]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    }
    expect(update.textContent).toContain('Version & updates')
    expect(privacy.textContent).toContain('Privacy')
    expect(help.textContent).toContain('Help')
    expect(diagnostics.textContent).toContain('Diagnostics')
  })

  it('shows the persisted auto-update state on the toggle (default on)', async () => {
    makeApi({ autoUpdateEnabled: true })
    renderPage()

    const autoSwitch = () => switchOf('about-auto-update-toggle')
    await waitFor(() => expect(autoSwitch().getAttribute('aria-checked')).toBe('true'))
    // The off-state consequence note sits under the switch.
    expect(screen.getByTestId('about-auto-update-toggle').textContent)
      .toContain("When off, you'll still be told about new versions, but you update manually.")

    fireEvent.click(autoSwitch())
    await waitFor(() => expect(autoSwitch().getAttribute('aria-checked')).toBe('false'))
    expect(toasts).toEqual([]) // the write landed — no failure toast
  })

  it("'available' (found, auto-update off) shows the new-version row and download goes through the channel", async () => {
    const { calls } = makeApi({
      updateInfo: {
        available: true,
        currentVersion: '0.81.0',
        latestVersion: '9.9.9',
        downloadState: 'available',
        downloadProgress: 0,
      },
    })
    renderPage()

    await screen.findByTestId('about-update-available')
    // Label carries the version; the row body carries the button.
    const row = screen.getByTestId('about-update-available').closest('[data-layout="settings-row"]')!
    expect(row.textContent).toContain('New version v9.9.9 available')
    expect(screen.getByTestId('about-download-install').textContent).toBe('Download and install')

    fireEvent.click(screen.getByTestId('about-download-install'))
    await waitFor(() => expect(calls.downloads).toBe(1))
  })

  it('diagnostics starts collapsed and expands to the fact sections on the header', async () => {
    makeApi()
    renderPage()

    await screen.findByTestId('about-section-update')
    expect(screen.queryByTestId('about-diagnostics-body')).toBeNull()
    expect(screen.queryByTestId('diagnostics-version')).toBeNull()

    fireEvent.click(screen.getByTestId('about-diagnostics-toggle'))

    const body = await screen.findByTestId('about-diagnostics-body')
    expect(body.textContent).toContain('Version')
    await screen.findByTestId('diagnostics-version')
    expect(screen.getByTestId('diagnostics-version').textContent).toBe('0.33.2')
    expect(screen.getByTestId('diagnostics-build').textContent).toBe('dev')
    expect(screen.getByTestId('diagnostics-connectivity').textContent).toContain('Reachable (12 ms)')
    expect(screen.getByTestId('diagnostics-credential-store').textContent).toBe('OK')
    expect(screen.getByTestId('diagnostics-diag-log-path').textContent).toBe('/Users/me/Library/Logs/polo/diag.log')
  })

  it('a { about, diagnostics } reveal lands expanded and is consumed (one-shot)', async () => {
    makeApi()
    store.set(settingsRevealAtom, { subpage: 'about', section: 'diagnostics' })
    renderPage()

    await screen.findByTestId('about-diagnostics-body')
    await screen.findByTestId('diagnostics-version')
    expect(store.get(settingsRevealAtom)).toBeNull() // cleared — next visit starts collapsed

    cleanup()
    store.set(settingsRevealAtom, null)
    makeApi()
    renderPage()
    await screen.findByTestId('about-section-update')
    expect(screen.queryByTestId('about-diagnostics-body')).toBeNull() // no sticky expansion
  })

  it('renders without an account and carries the report-problem entry', async () => {
    makeApi()
    renderPage()

    await screen.findByTestId('about-section-update')
    const report = screen.getByTestId('settings-about-report-problem')
    expect(report.textContent).toBe('Report a problem')
    fireEvent.click(report)
    await screen.findByTestId('report-problem-dialog')
    expect(screen.getByTestId('report-problem-title').textContent).toBe('Report a problem')
  })

  it('no configured service → the terms and privacy rows stay hidden; configured → they open under the service address', async () => {
    const { calls } = makeApi({ adminUrl: null })
    renderPage()
    await screen.findByTestId('about-section-update')

    expect(screen.queryByTestId('about-terms')).toBeNull()
    expect(screen.queryByTestId('about-privacy-policy')).toBeNull()
    // Help docs is independent of the service address.
    fireEvent.click(screen.getByTestId('about-help-docs'))
    expect(calls.openedUrls).toEqual(['https://app.polo.z-h-ai.com/docs'])

    cleanup()
    toasts.length = 0
    const withUrl = makeApi({ adminUrl: 'https://admin.test/' })
    renderPage()
    await screen.findByTestId('about-terms')
    expect(screen.getByTestId('about-privacy-policy')).toBeTruthy()
    fireEvent.click(screen.getByTestId('about-terms'))
    fireEvent.click(screen.getByTestId('about-privacy-policy'))
    await waitFor(() => expect(withUrl.calls.openedUrls).toEqual([
      'https://admin.test/terms',
      'https://admin.test/privacy',
    ]))
  })
})
