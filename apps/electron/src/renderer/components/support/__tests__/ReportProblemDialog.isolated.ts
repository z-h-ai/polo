/**
 * POO-226 K3 · ReportProblemDialog (isolated happy-dom render against the
 * real Radix dialog). Proven contracts (OBS-FB-02/03/04):
 *
 * - what the preview shows is what gets sent: the summary lists the client
 *   identity and the account link before any submit (never the service
 *   address — only the main process uses it), and the submitted object is the
 *   preview's draft plus the user's three choices (type, description, ticks)
 *   — nothing else;
 * - an unticked attachment never leaves the renderer; an untouched
 *   description travels as the agreed placeholder;
 * - anonymous submission is a first-class path: no token → still sent, still
 *   gets a number, and the success face says it was anonymous;
 * - a refusal keeps the draft: the description stays in the textarea, the
 *   error names the reason, and the primary button turns into a retry;
 * - no service configured → the warning says so without naming an address
 *   and nothing can be sent; a close after a failure keeps the description
 *   for the next open, a close after a sent report starts the next one clean;
 * - busy: both footer buttons are disabled and ESC is swallowed.
 * - fix1 (independent review): the rate-limit copy names the quota
 *   (`rateLimitWindow`): the daily ones say "tomorrow", the per-minute one
 *   counts seconds below a minute and whole minutes from one minute up;
 *   copying the report number reports a failed write instead of "Copied".
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement } from 'react'
import type { ReactElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type {
  SupportDiagnosticsInfo,
  SupportReportOutcome,
  SupportReportPayload,
  SupportReportPreview,
  SupportReportPreviewInput,
} from '@polo-ai/shared/support'

type Failure = Extract<SupportReportOutcome, { ok: false }>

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
    success: (message: string) => toasts.push(message),
    error: (message: string) => toasts.push(message),
    info: (message: string) => toasts.push(message),
  },
}))

GlobalRegistrator.register()
setupI18n()

const { cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const { ReportProblemDialog } = await import('../ReportProblemDialog')
const { isDiagnosticsAvailable, isReportProblemAvailable } = await import('../availability')

const ADMIN_URL = 'https://admin.test'
const RECEIPT_ANON: SupportReportOutcome = { ok: true, reportNumber: 'FB-ABCD-EFGH', receivedAt: '2026-11-30T01:00:00.000Z', anonymous: true }
const DIAGNOSTICS: SupportDiagnosticsInfo = {
  // `build` is the build channel the production app reports (`packaged` / `dev`), not a commit id.
  app: { version: '0.33.2', build: 'dev', os: 'darwin', osRelease: '25.6.0', arch: 'arm64', packaged: false },
  adminUrl: ADMIN_URL,
  diagLog: { enabled: true, path: '/tmp/polo-e2e/logs/diag.log' },
  credentialStore: { status: 'ready' },
  connectivity: { status: 'reachable', latencyMs: 12 },
}
const PREVIEW: SupportReportPreview = {
  draft: {
    category: 'bug',
    attachments: [
      { name: 'diag-tail.ndjson', contentType: 'application/x-ndjson', content: '{"event":"app_start"}\n' },
      { name: 'recent-failures.json', contentType: 'application/json', content: '[{"errorCode":"SERVER_ERROR"}]' },
    ],
    clientVersion: '0.33.2',
    clientPlatform: 'darwin/arm64 25.6.0',
    lastFailedRequestId: 'req_5f2c9a3e',
  },
  items: [
    { index: 0, name: 'diag-tail.ndjson', contentType: 'application/x-ndjson', bytes: 27, entries: 1 },
    { index: 1, name: 'recent-failures.json', contentType: 'application/json', bytes: 28, entries: 1 },
  ],
  authenticated: false,
  adminUrl: ADMIN_URL,
}

interface Harness {
  previewCalls: SupportReportPreviewInput[]
  submitCalls: SupportReportPayload[]
}

interface HarnessOptions {
  /** A preview per call; `Error` rejects. Default: PREVIEW forever. */
  previewScript?: Array<SupportReportPreview | Error | undefined>
  /** An outcome per submit; `Error` rejects (transport); a promise is awaited. Default: RECEIPT_ANON forever. */
  submitScript?: Array<SupportReportOutcome | Error | Promise<SupportReportOutcome> | undefined>
}

function makeApi(options: HarnessOptions = {}): Harness {
  const harness: Harness = { previewCalls: [], submitCalls: [] }
  let previewIndex = 0
  let submitIndex = 0
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      supportPreviewReport: async (input: SupportReportPreviewInput) => {
        harness.previewCalls.push(input)
        const step = (options.previewScript ?? [undefined])[previewIndex++]
        if (step instanceof Error) throw step
        return step ?? PREVIEW
      },
      supportSubmitReport: async (payload: SupportReportPayload) => {
        harness.submitCalls.push(payload)
        const step = (options.submitScript ?? [undefined])[submitIndex++]
        if (step instanceof Error) throw step
        return step ?? RECEIPT_ANON
      },
      isChannelAvailable: () => true,
    },
  })
  return harness
}

function renderDialog() {
  const onOpenChange = mock(() => {})
  const Dialog = ReportProblemDialog as unknown as (props: Record<string, unknown>) => ReactElement
  const buildTree = (open: boolean) => createElement(
    I18nextProvider,
    { i18n },
    createElement(Dialog, { open, onOpenChange }),
  )
  const view = render(buildTree(true))
  return {
    onOpenChange,
    setOpen: (open: boolean) => view.rerender(buildTree(open)),
  }
}

async function openReady() {
  await screen.findByTestId('report-problem-form')
}

function typeMessage(text: string) {
  fireEvent.change(screen.getByTestId('report-problem-message'), { target: { value: text } })
}

function clickSubmit() {
  fireEvent.click(screen.getByTestId('report-problem-submit'))
}

/**
 * The service address never reaches the dialog: not as the summary's former
 * "Sent to" item, not as text anywhere in the dialog. `preview.adminUrl` is
 * still compared to `null` for "not configured".
 */
function expectNoServiceAddress() {
  expect(screen.queryByText('Sent to')).toBeNull()
  const text = document.body.textContent ?? ''
  expect(text).not.toContain('admin.test')
  expect(text).not.toMatch(/https?:\/\//)
}

beforeEach(async () => {
  await i18n.changeLanguage('en')
  toasts.length = 0
})

afterEach(cleanup)

describe('ReportProblemDialog (OBS-FB-02: what is shown is what is sent)', () => {
  it('previews the redacted package with its summary and sends nothing until the user does', async () => {
    const harness = makeApi()
    renderDialog()
    await openReady()
    expect(harness.previewCalls).toEqual([{ category: 'bug', includeDiagTail: true, includeRecentFailures: true }])
    expect(harness.submitCalls).toHaveLength(0)

    // Attachments: the two offered files, with their size, both ticked.
    expect(screen.getByTestId('report-problem-attachment-diag-tail.ndjson')).toBeTruthy()
    expect(screen.getByTestId('report-problem-attachment-recent-failures.json')).toBeTruthy()
    expect((screen.getByTestId('report-problem-attachment-diag-tail.ndjson') as HTMLInputElement).checked).toBe(true)
    expect(screen.getByText('Diagnostic log (last 1 line)')).toBeTruthy()
    expect(screen.getByText('Recent failed requests (1)')).toBeTruthy()

    // Summary: client identity, the last failed request id and the anonymous
    // state — all visible before sending. The service address is not.
    const summary = screen.getByTestId('report-problem-summary').textContent ?? ''
    expect(summary).toContain('0.33.2 · darwin/arm64 25.6.0')
    expect(summary).toContain('req_5f2c9a3e')
    expect(summary).not.toContain(ADMIN_URL)
    expectNoServiceAddress()
    expect(screen.getByTestId('report-problem-account').textContent).toBe('Anonymous — not signed in, or the session expired.')
    // The attachment CONTENT never reaches the DOM (only names and sizes).
    expect(document.body.textContent).not.toContain('app_start')
  })

  it('submits the preview draft plus the three choices; an unticked attachment stays home', async () => {
    const harness = makeApi()
    renderDialog()
    await openReady()
    fireEvent.click(screen.getByTestId('report-problem-attachment-recent-failures.json'))
    fireEvent.click(screen.getByRole('radio', { name: 'Feature request' }))
    typeMessage('  Login fails every time.  ')
    clickSubmit()

    await waitFor(() => expect(harness.submitCalls).toHaveLength(1))
    expect(harness.submitCalls[0]).toEqual({
      category: 'feature',
      message: 'Login fails every time.',
      attachments: [{ name: 'diag-tail.ndjson', contentType: 'application/x-ndjson', content: '{"event":"app_start"}\n' }],
      clientVersion: '0.33.2',
      clientPlatform: 'darwin/arm64 25.6.0',
      lastFailedRequestId: 'req_5f2c9a3e',
    })
    // Success (OBS-FB-03): the number and the anonymous note; the dialog
    // stays for the user to read it.
    await screen.findByTestId('report-problem-success')
    expect(screen.getByTestId('report-problem-number').textContent).toBe('FB-ABCD-EFGH')
    expect(screen.getByTestId('report-problem-success-anonymous')).toBeTruthy()
  })

  it('an untouched description travels as the agreed placeholder', async () => {
    const harness = makeApi()
    renderDialog()
    await openReady()
    clickSubmit()
    await waitFor(() => expect(harness.submitCalls).toHaveLength(1))
    expect(harness.submitCalls[0]?.message).toBe('(no description)')
    expect(harness.submitCalls[0]?.attachments).toHaveLength(2)
  })

  it('fix1: the log-tail label is a plural — one line, two lines', async () => {
    const twoLines: SupportReportPreview = {
      ...PREVIEW,
      items: PREVIEW.items.map(item => (item.name === 'diag-tail.ndjson' ? { ...item, entries: 2 } : item)),
    }
    makeApi({ previewScript: [twoLines] })
    renderDialog()
    await openReady()
    expect(screen.getByText('Diagnostic log (last 2 lines)')).toBeTruthy()
    // The single-line wording is the first test's "last 1 line".
    expect(screen.queryByText(/last 1 lines/)).toBeNull()
  })
})

describe('ReportProblemDialog (OBS-FB-04: a failure keeps the draft)', () => {
  it('names the reason, keeps the description and retries on the same button', async () => {
    const harness = makeApi({
      submitScript: [
        { ok: false, reason: 'rate_limited', errorCode: 'rate_limited', anonymous: true, status: 429, retryAfterSeconds: 90, rateLimitWindow: 'minute', requestId: 'req_limit' },
        undefined,
      ],
    })
    renderDialog()
    await openReady()
    typeMessage('Login fails every time.')
    clickSubmit()

    const error = await screen.findByTestId('report-problem-error')
    // 90 seconds of the per-minute quota reads as whole minutes, not "90 s".
    expect(error.textContent).toContain('Too many reports. Retry in 2 min.')
    expect(error.textContent).toContain('The report was not sent. Your description is kept')
    expect(error.textContent).toContain('Request ID: req_limit')
    // The draft is still on screen and the primary button became a retry.
    expect((screen.getByTestId('report-problem-message') as HTMLTextAreaElement).value).toBe('Login fails every time.')
    expect(screen.getByTestId('report-problem-submit').textContent).toBe('Retry')

    clickSubmit()
    await waitFor(() => expect(harness.submitCalls).toHaveLength(2))
    expect(harness.submitCalls[1]?.message).toBe('Login fails every time.')
    await screen.findByTestId('report-problem-success')
  })

  it('a rejected transport is reported as unreachable, never a crash, draft kept', async () => {
    const harness = makeApi({ submitScript: [new Error('rpc down')] })
    renderDialog()
    await openReady()
    typeMessage('kept')
    clickSubmit()
    const error = await screen.findByTestId('report-problem-error')
    expect(error.textContent).toContain('The report could not be delivered to the service right now (support_report_local_failure).')
    expect((screen.getByTestId('report-problem-message') as HTMLTextAreaElement).value).toBe('kept')
    expect(harness.submitCalls).toHaveLength(1)
  })

  // One dialog per case (a case per language as well): the rate-limit copy
  // branches on the quota the server named, in English and in the shipped
  // Chinese. `retryAfter` of the daily quotas is a count of seconds up to a
  // day, which is why it is not shown as one.
  const rateLimited = (extra: Partial<Failure>): Failure => ({ ok: false, reason: 'rate_limited', errorCode: 'rate_limited', anonymous: true, status: 429, ...extra })
  const rateLimitCases: Array<{ name: string; language: string; outcome: Failure; title: string; kept: string }> = [
    { name: 'the per-IP daily quota says tomorrow', language: 'en', outcome: rateLimited({ retryAfterSeconds: 86395, rateLimitWindow: 'day' }), title: "You have reached today's limit for reports. Try again tomorrow.", kept: 'The report was not sent. Your description is kept' },
    { name: 'the per-IP daily quota says tomorrow', language: 'zh-Hans', outcome: rateLimited({ retryAfterSeconds: 86395, rateLimitWindow: 'day' }), title: '今日提交次数已达上限，请明天再试。', kept: '报告未发出，你的描述已保留' },
    { name: 'the platform-wide daily quota says tomorrow', language: 'en', outcome: rateLimited({ retryAfterSeconds: 86395, rateLimitWindow: 'global' }), title: "The platform has reached today's limit for feedback. Try again tomorrow.", kept: 'The report was not sent. Your description is kept' },
    { name: 'the platform-wide daily quota says tomorrow', language: 'zh-Hans', outcome: rateLimited({ retryAfterSeconds: 86395, rateLimitWindow: 'global' }), title: '平台今日收到的反馈已达上限，请明天再试。', kept: '报告未发出，你的描述已保留' },
    // The per-minute quota: seconds under a minute, whole minutes from one up.
    { name: 'the per-minute quota counts seconds under a minute', language: 'en', outcome: rateLimited({ retryAfterSeconds: 45, rateLimitWindow: 'minute' }), title: 'Too many reports. Retry in 45 s.', kept: 'The report was not sent. Your description is kept' },
    { name: 'the per-minute quota counts seconds under a minute', language: 'zh-Hans', outcome: rateLimited({ retryAfterSeconds: 45, rateLimitWindow: 'minute' }), title: '发送过于频繁，请在 45 秒后重试。', kept: '报告未发出，你的描述已保留' },
    { name: 'the per-minute quota reads a full minute as one minute', language: 'en', outcome: rateLimited({ retryAfterSeconds: 60, rateLimitWindow: 'minute' }), title: 'Too many reports. Retry in 1 min.', kept: 'The report was not sent. Your description is kept' },
    { name: 'the per-minute quota rounds a partial minute up', language: 'en', outcome: rateLimited({ retryAfterSeconds: 61, rateLimitWindow: 'minute' }), title: 'Too many reports. Retry in 2 min.', kept: 'The report was not sent. Your description is kept' },
    { name: 'the per-minute quota rounds a partial minute up', language: 'zh-Hans', outcome: rateLimited({ retryAfterSeconds: 90, rateLimitWindow: 'minute' }), title: '发送过于频繁，请在 2 分钟后重试。', kept: '报告未发出，你的描述已保留' },
    // No usable wait (a proxy's own 429, no server details): no number is invented.
    { name: 'a 429 without a wait names no number', language: 'en', outcome: rateLimited({ errorCode: 'VALIDATION_ERROR' }), title: 'Too many reports. Please try again later.', kept: 'The report was not sent. Your description is kept' },
    { name: 'a 429 without a wait names no number', language: 'zh-Hans', outcome: rateLimited({ errorCode: 'VALIDATION_ERROR' }), title: '发送过于频繁，请稍后重试。', kept: '报告未发出，你的描述已保留' },
    { name: 'a 429 with a zero wait names no number', language: 'en', outcome: rateLimited({ retryAfterSeconds: 0, rateLimitWindow: 'minute' }), title: 'Too many reports. Please try again later.', kept: 'The report was not sent. Your description is kept' },
  ]
  for (const { name, language, outcome, title, kept } of rateLimitCases) {
    it(`fix1: words a rate limit by the quota that was hit — ${name} (${language})`, async () => {
      await i18n.changeLanguage(language)
      makeApi({ submitScript: [outcome] })
      renderDialog()
      await openReady()
      typeMessage('kept')
      clickSubmit()

      const error = await screen.findByTestId('report-problem-error')
      expect(error.querySelector('p')?.textContent).toBe(title)
      expect(error.textContent).toContain(kept)
      // Never a count of seconds in the hundreds or more.
      expect(error.textContent).not.toMatch(/\d{3,}\s?(s\b|秒)/)
      expect((screen.getByTestId('report-problem-message') as HTMLTextAreaElement).value).toBe('kept')
    })
  }

  /** `navigator.clipboard` under test: a bridge that writes, one that refuses, or none. */
  function installClipboard(writeText?: () => Promise<void>): void {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: writeText ? { writeText } : undefined })
  }

  async function sentDialog(): Promise<void> {
    makeApi()
    renderDialog()
    await openReady()
    clickSubmit()
    await screen.findByTestId('report-problem-success')
  }

  it('fix1: copying the report number says "Copied" once the write completed', async () => {
    const written: string[] = []
    installClipboard(async () => { written.push('FB-ABCD-EFGH') })
    await sentDialog()
    fireEvent.click(screen.getByTestId('report-problem-copy'))
    await waitFor(() => expect(toasts).toEqual(['Copied!']))
    expect(written).toEqual(['FB-ABCD-EFGH'])
  })

  for (const bridge of ['refused', 'missing'] as const) {
    it(`fix1: copying the report number with a ${bridge} clipboard reports the failure and never "Copied"`, async () => {
      const unhandled: unknown[] = []
      const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
      process.on('unhandledRejection', onUnhandled)
      try {
        installClipboard(bridge === 'refused' ? async () => { throw new DOMException('denied', 'NotAllowedError') } : undefined)
        await sentDialog()
        fireEvent.click(screen.getByTestId('report-problem-copy'))
        await waitFor(() => expect(toasts).toEqual(['Failed to copy']))
        // A refusal is handled inside the click handler: nothing is left to
        // surface later as an unhandled rejection.
        await new Promise(resolve => setTimeout(resolve, 0))
        expect(unhandled).toEqual([])
      } finally {
        process.off('unhandledRejection', onUnhandled)
        installClipboard(undefined)
      }
    })
  }

  it('a close after a failure keeps the description; a close after a sent report starts clean', async () => {
    const harness = makeApi({
      submitScript: [
        { ok: false, reason: 'unreachable', errorCode: 'support_report_local_failure', anonymous: true },
        undefined,
      ],
    })
    const { onOpenChange, setOpen } = renderDialog()
    await openReady()
    typeMessage('still here')
    clickSubmit()
    await screen.findByTestId('report-problem-error')

    fireEvent.click(screen.getByTestId('report-problem-cancel'))
    expect(onOpenChange).toHaveBeenCalledWith(false)
    setOpen(false)
    setOpen(true)
    await openReady()
    expect((screen.getByTestId('report-problem-message') as HTMLTextAreaElement).value).toBe('still here')
    expect(screen.queryByTestId('report-problem-error')).toBeNull()

    clickSubmit()
    await screen.findByTestId('report-problem-success')
    fireEvent.click(screen.getByTestId('report-problem-done'))
    setOpen(false)
    setOpen(true)
    await openReady()
    expect((screen.getByTestId('report-problem-message') as HTMLTextAreaElement).value).toBe('')
    expect(screen.queryByTestId('report-problem-success')).toBeNull()
  })

  it('busy: both footer buttons are disabled and ESC is swallowed while sending', async () => {
    let release!: (outcome: SupportReportOutcome) => void
    const pending = new Promise<SupportReportOutcome>(resolve => { release = resolve })
    const harness = makeApi({ submitScript: [pending] })
    renderDialog()
    await openReady()
    clickSubmit()
    await waitFor(() => expect(harness.submitCalls).toHaveLength(1))
    expect((screen.getByTestId('report-problem-cancel') as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId('report-problem-submit') as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByTestId('report-problem-submit').textContent).toContain('Sending')

    fireEvent.keyDown(document.querySelector('[data-testid="report-problem-dialog"]')!, { key: 'Escape' })
    expect(screen.getByTestId('report-problem-form')).toBeTruthy()

    release(RECEIPT_ANON)
    await screen.findByTestId('report-problem-success')
  })
})

describe('ReportProblemDialog (unconfigured service and preview failures)', () => {
  it('no service configured: the warning says so without naming an address, nothing can be sent, the description is kept', async () => {
    const UNCONFIGURED: SupportReportPreview = {
      draft: {
        category: 'bug',
        attachments: [],
        clientVersion: '0.33.2',
        clientPlatform: 'darwin/arm64 25.6.0',
      },
      items: [],
      authenticated: false,
      adminUrl: null,
    }
    const harness = makeApi({ previewScript: [UNCONFIGURED, UNCONFIGURED] })
    const { onOpenChange, setOpen } = renderDialog()
    const warning = await screen.findByTestId('report-problem-not-configured')
    expect(warning.textContent).toBe('The service is not configured, so the report cannot be sent yet. Your description is kept.')
    expectNoServiceAddress()
    expect(screen.getByTestId('report-problem-submit')).toBeTruthy()
    expect((screen.getByTestId('report-problem-submit') as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByTestId('report-problem-no-attachments')).toBeTruthy()
    typeMessage('kept while unconfigured')
    fireEvent.click(screen.getByTestId('report-problem-cancel'))
    expect(onOpenChange).toHaveBeenCalledWith(false)
    setOpen(false)
    setOpen(true)
    await screen.findByTestId('report-problem-not-configured')
    expect((screen.getByTestId('report-problem-message') as HTMLTextAreaElement).value).toBe('kept while unconfigured')
    expect(harness.submitCalls).toHaveLength(0)
  })

  it('a failed preview offers a retry and recovers', async () => {
    const harness = makeApi({ previewScript: [new Error('rpc down'), undefined] })
    renderDialog()
    await screen.findByTestId('report-problem-preview-failed')
    expect(screen.queryByTestId('report-problem-submit')).toBeNull()
    fireEvent.click(screen.getByTestId('report-problem-retry-preview'))
    await openReady()
    expect(harness.previewCalls).toHaveLength(2)
    expect(harness.submitCalls).toHaveLength(0)
  })
})

describe('support availability gate', () => {
  it('requires both support channels and the local server to answer', async () => {
    const api = {
      supportPreviewReport: async () => PREVIEW,
      supportSubmitReport: async () => RECEIPT_ANON,
      supportDiagnosticsInfo: async () => DIAGNOSTICS,
      isChannelAvailable: (channel: string) => channel === 'support:previewReport',
    }
    expect(isReportProblemAvailable(api)).toBe(true)
    expect(isReportProblemAvailable({ ...api, isChannelAvailable: () => false })).toBe(false)
    expect(isReportProblemAvailable({ supportPreviewReport: api.supportPreviewReport })).toBe(false)
    // `undefined` means "the real window.electronAPI" (default parameter),
    // so the no-API case is expressed as an empty object.
    expect(isReportProblemAvailable({})).toBe(false)
    expect(isDiagnosticsAvailable(api)).toBe(true)
    expect(isDiagnosticsAvailable({})).toBe(false)
  })
})
