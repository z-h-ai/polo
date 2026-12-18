/**
 * POO-226 K3 · DiagnosticsSettingsPage (isolated happy-dom render).
 * Proven contracts (OBS-FB-05):
 *
 * - the page shows this device's facts as the main process reports them:
 *   version, build, system, connectivity, credential file state and the
 *   diagnostic log location — no interpretation beyond the label;
 * - "check again" is an honest re-probe (one more diagnosticsInfo call);
 *   "show in folder" calls the reveal channel with nothing else;
 * - no service configured → connectivity says so and the probe button is
 *   disabled; an unreadable credential file shows its reason;
 * - a load failure shows the retry row; an unsupported client shows the
 *   notice and no report entry;
 * - the report entry opens the one-click dialog (same entry as About).
 * - fix1 (independent review): the second app row is labelled as the build
 *   channel — the value is the channel the production app reports
 *   (`packaged` / `dev`), never a commit id or build number.
 * - POO-226 follow-up: the service address is not shown at all — no "Service
 *   URL" row, no copy button, nothing written to the clipboard. `adminUrl`
 *   is still compared to `null` for "not configured".
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement } from 'react'
import type { ReactElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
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
  // The page's error-reporting toggle path (round 2 A4) pulls in the facade,
  // which loads these helpers — stubbed like the facade's own harness does.
  loadChunkWithFreshUrl: (load: () => Promise<unknown>) => load,
  pickChunkExport: (ns: object, name: string) => (ns as Record<string, unknown>)[name],
}))

// Round 2 A4: the page must keep the facade's pre-SDK queue in step with the
// toggle — observed here through this spy instead of the real facade (whose
// queue would trigger the real lazy SDK load in a component test).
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

const { act, cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const { default: DiagnosticsSettingsPage } = await import('../DiagnosticsSettingsPage')

const READY: SupportDiagnosticsInfo = {
  // `build` is the build channel the production app reports (`packaged` / `dev`), not a commit id.
  app: { version: '0.33.2', build: 'dev', os: 'darwin', osRelease: '25.6.0', arch: 'arm64', packaged: false },
  adminUrl: 'https://admin.test',
  diagLog: { enabled: true, path: '/Users/me/Library/Logs/polo/diag.log' },
  credentialStore: { status: 'ready' },
  connectivity: { status: 'reachable', latencyMs: 12 },
}

interface Harness {
  infoCalls: number
  folderCalls: number
  previewCalls: number
}

function makeApi(infos: Array<SupportDiagnosticsInfo | Error>, options: { reportAvailable?: boolean } = {}): Harness {
  const harness: Harness = { infoCalls: 0, folderCalls: 0, previewCalls: 0 }
  let index = 0
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      supportDiagnosticsInfo: async () => {
        harness.infoCalls += 1
        const step = infos[Math.min(index++, infos.length - 1)]
        if (step instanceof Error) throw step
        return step
      },
      supportOpenDiagLogFolder: async () => {
        harness.folderCalls += 1
      },
      supportPreviewReport: async () => {
        harness.previewCalls += 1
        throw new Error('not part of this page test')
      },
      supportSubmitReport: async () => {
        throw new Error('not part of this page test')
      },
      isChannelAvailable: () => options.reportAvailable ?? true,
    },
  })
  return harness
}

function renderPage() {
  const Page = DiagnosticsSettingsPage as unknown as () => ReactElement
  return render(createElement(I18nextProvider, { i18n }, createElement(Page)))
}

/**
 * The service address never reaches the page: not as the former "Service URL"
 * row (or its "not configured" placeholder), not as text, not in a tooltip.
 * Only the main process uses the address.
 */
function expectNoServiceAddress() {
  expect(screen.queryByTestId('diagnostics-admin-url')).toBeNull()
  expect(screen.queryByTestId('diagnostics-admin-url-unset')).toBeNull()
  expect(screen.queryByText('Service URL')).toBeNull()
  const text = document.body.textContent ?? ''
  expect(text).not.toContain('admin.test')
  expect(text).not.toMatch(/https?:\/\//)
  expect(document.body.querySelector('[title*="admin.test"]')).toBeNull()
}

beforeEach(async () => {
  await i18n.changeLanguage('en')
  toasts.length = 0
  toggleSyncs.length = 0
})

afterEach(cleanup)

describe('DiagnosticsSettingsPage (OBS-FB-05)', () => {
  it('shows the device facts, re-probes on request and reveals the log folder', async () => {
    const harness = makeApi([READY, { ...READY, connectivity: { status: 'reachable', latencyMs: 30 } }])
    renderPage()
    await screen.findByTestId('diagnostics-version')
    expect(screen.getByTestId('diagnostics-version').textContent).toBe('0.33.2')
    expect(screen.getByTestId('diagnostics-build').textContent).toBe('dev')
    expect(screen.getByTestId('diagnostics-system').textContent).toBe('darwin 25.6.0 · arm64')
    // The address the probe used stays in the main process; the hint names the service only.
    expectNoServiceAddress()
    expect(screen.getByText('One public request to the service, timed.')).toBeTruthy()
    expect(screen.getByTestId('diagnostics-connectivity').textContent).toContain('Reachable (12 ms)')
    expect(screen.getByTestId('diagnostics-connectivity').dataset.status).toBe('reachable')
    expect(screen.getByTestId('diagnostics-credential-store').textContent).toBe('OK')
    expect(screen.getByTestId('diagnostics-diag-log-path').textContent).toBe('/Users/me/Library/Logs/polo/diag.log')

    fireEvent.click(screen.getByText('Show in folder'))
    await waitFor(() => expect(harness.folderCalls).toBe(1))

    // "Check again" runs the whole probe once more and shows the new answer.
    expect(harness.infoCalls).toBe(1)
    fireEvent.click(screen.getByText('Check again'))
    await waitFor(() => expect(screen.getByTestId('diagnostics-connectivity').textContent).toContain('Reachable (30 ms)'))
    expect(harness.infoCalls).toBe(2)
  })

  it('the report entry opens the one-click dialog', async () => {
    makeApi([READY])
    renderPage()
    await screen.findByTestId('diagnostics-report-problem')
    fireEvent.click(screen.getByTestId('diagnostics-report-problem'))
    await screen.findByTestId('report-problem-dialog')
    expect(screen.getByTestId('report-problem-title').textContent).toBe('Report a problem')
  })

  it('no configured service is stated without naming an address; an unreadable credential file shows its reason', async () => {
    makeApi([{
      ...READY,
      adminUrl: null,
      diagLog: { enabled: false, path: null },
      credentialStore: { status: 'unreadable', reason: 'keychain_locked' },
      connectivity: { status: 'not_configured' },
    }])
    renderPage()
    await screen.findByTestId('diagnostics-connectivity')
    expect(screen.getByTestId('diagnostics-connectivity').textContent).toBe('Service not configured')
    expect(screen.getByTestId('diagnostics-connectivity').dataset.status).toBe('not_configured')
    // The hint belongs to a configured service only.
    expect(screen.queryByText('One public request to the service, timed.')).toBeNull()
    expectNoServiceAddress()
    expect(screen.getByTestId('diagnostics-credential-store').textContent).toBe('Cannot be read (keychain_locked)')
    expect(screen.getByTestId('diagnostics-diag-log-disabled').textContent).toBe('Disabled')
    expect(screen.queryByText('Show in folder')).toBeNull()
    expect((screen.getByText('Check again') as HTMLButtonElement).disabled).toBe(true)
  })

  it('an unreachable service shows the error code', async () => {
    makeApi([{ ...READY, connectivity: { status: 'unreachable', latencyMs: 8001, errorCode: 'TIMEOUT' } }])
    renderPage()
    await screen.findByTestId('diagnostics-connectivity')
    expect(screen.getByTestId('diagnostics-connectivity').textContent).toBe('Unreachable (TIMEOUT)')
    expect(screen.getByTestId('diagnostics-connectivity').dataset.status).toBe('unreachable')
  })

  it('a load failure shows the retry row and recovers', async () => {
    const harness = makeApi([new Error('rpc down'), READY])
    renderPage()
    await screen.findByText('Could not read the diagnostics.')
    expect(screen.queryByTestId('diagnostics-version')).toBeNull()
    fireEvent.click(screen.getByText('Retry'))
    await screen.findByTestId('diagnostics-version')
    expect(harness.infoCalls).toBe(2)
  })

  it('an unsupported client shows the notice and no report entry', async () => {
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { isChannelAvailable: () => false },
    })
    renderPage()
    await screen.findByTestId('diagnostics-unsupported')
    expect(screen.queryByTestId('diagnostics-version')).toBeNull()
    expect(screen.queryByTestId('diagnostics-report-problem')).toBeNull()
  })

  it('fix1: labels the build value as the build channel, in English and in the shipped Chinese', async () => {
    makeApi([READY])
    renderPage()
    await screen.findByTestId('diagnostics-build')
    // The row's label, not a "build number": the production app has none to show.
    const row = screen.getByTestId('diagnostics-build').closest('[data-layout="settings-row"]')!
    expect(row.textContent).toContain('Build channel')
    expect(row.textContent).toContain('dev')
    expect(screen.queryByText(/^Build$/)).toBeNull()

    // The language switch re-renders the page (and its mounted dialog).
    await act(async () => { await i18n.changeLanguage('zh-Hans') })
    expect(screen.getByTestId('diagnostics-build').closest('[data-layout="settings-row"]')!.textContent).toContain('构建渠道')
    expect(screen.queryByText('构建号')).toBeNull()
  })

  it('the service address is not shown and nothing is written to the clipboard', async () => {
    const written: string[] = []
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { written.push(text) } } })
    try {
      makeApi([READY])
      renderPage()
      await screen.findByTestId('diagnostics-version')
      expectNoServiceAddress()
      // The row's copy button went with it: no control named "Copy", no write, no toast.
      expect(screen.queryByRole('button', { name: 'Copy' })).toBeNull()
      expect(written).toEqual([])
      expect(toasts).toEqual([])
    } finally {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined })
    }
  })

  for (const bridge of ['refused', 'missing'] as const) {
    it(`a ${bridge} clipboard: nothing is copied or toasted and there is no unhandled rejection`, async () => {
      const unhandled: unknown[] = []
      const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
      process.on('unhandledRejection', onUnhandled)
      try {
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: bridge === 'refused' ? { writeText: async () => { throw new DOMException('denied', 'NotAllowedError') } } : undefined,
        })
        const harness = makeApi([READY])
        renderPage()
        await screen.findByTestId('diagnostics-version')
        // "Check again" — the one button left in the service section — re-probes without the clipboard.
        fireEvent.click(screen.getByText('Check again'))
        await waitFor(() => expect(harness.infoCalls).toBe(2))
        await waitFor(() => expect((screen.getByText('Check again') as HTMLButtonElement).disabled).toBe(false))
        expectNoServiceAddress()
        expect(screen.queryByRole('button', { name: 'Copy' })).toBeNull()
        await new Promise(resolve => setTimeout(resolve, 0))
        expect(toasts).toEqual([])
        expect(unhandled).toEqual([])
      } finally {
        process.off('unhandledRejection', onUnhandled)
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined })
      }
    })
  }

  // Round 2 A4: the toggle keeps the facade's pre-SDK queue in step — a
  // successful change syncs the new state into the facade (whose off-path
  // drops the queued reports), a failed write reverts without syncing.
  it('the reporting toggle syncs the facade on success and not on failure', async () => {
    const writes: boolean[] = []
    let failWrites = false
    makeApi([READY])
    const api = Object.getOwnPropertyDescriptor(window, 'electronAPI')?.value as Record<string, unknown>
    api.getErrorReportingEnabled = async () => writes.at(-1) ?? true
    api.setErrorReportingEnabled = async (enabled: boolean) => {
      if (failWrites) throw new Error('config store down')
      writes.push(enabled)
    }
    renderPage()
    const toggleArea = await screen.findByTestId('diagnostics-error-reporting')
    const switchElement = () =>
      (screen.getByTestId('diagnostics-error-reporting').querySelector('[role="switch"]') as HTMLElement)
    expect(toggleArea.querySelector('[role="switch"]')).toBeTruthy()
    expect(switchElement().getAttribute('aria-checked')).toBe('true') // default on

    // Off: the write lands and the facade learns the new state.
    fireEvent.click(switchElement())
    await waitFor(() => expect(writes).toEqual([false]))
    await waitFor(() => expect(toggleSyncs).toEqual([false]))
    expect(switchElement().getAttribute('aria-checked')).toBe('false')

    // A failed write reverts the switch and does NOT sync the facade.
    failWrites = true
    fireEvent.click(switchElement())
    await waitFor(() => expect(toasts.some((toast) => toast.startsWith('error:'))).toBe(true))
    expect(writes).toEqual([false]) // the failed write never landed
    expect(toggleSyncs).toEqual([false]) // no sync for the reverted change
    expect(switchElement().getAttribute('aria-checked')).toBe('false') // still the persisted state
  })
})
