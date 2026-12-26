/**
 * Report-problem dialog (POO-226 K3 · OBS-FB-02/03/04).
 *
 * What the user sees is what gets sent: the main process assembles the
 * package (`supportPreviewReport`) — already redacted — and this dialog only
 * lets the user pick a type, untick attachments and add an optional
 * description. The object handed to `supportSubmitReport` is the preview's
 * draft plus those choices; the main process validates it again before
 * anything leaves the machine.
 *
 * - Anonymous by default (OBS-FB-03): a stored, unexpired token links the
 *   report to the account; otherwise it still goes out and still gets a
 *   number, and the summary says which before the user sends.
 * - Failure keeps the draft (OBS-FB-04): the description and the ticks stay
 *   on screen with the reason and a retry. With no service configured the
 *   warning says so and the send button is disabled — draft still kept. The
 *   service address is never shown: `preview.adminUrl` is only compared to
 *   `null` to tell "not configured".
 * - Busy: both footer buttons are disabled and ESC / outside dismissal are
 *   swallowed while the request is in flight.
 *
 * The component stays mounted by its consumer; the draft lives in its state
 * so a close (not after a sent report) keeps the description for the next open.
 *
 * Presentation follows the confirmed dialog contract (design-system 对话框:
 * edge radius + panel shadow, `clientWorkbenchDialogClassName`).
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { Check, CircleAlert, Copy, Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { SettingsSegmentedControl } from '@/components/settings/SettingsSegmentedControl'
import {
  clientWorkbenchButtonClassName,
  clientWorkbenchDialogClassName,
  clientWorkbenchOverlayClassName,
  clientWorkbenchPrimaryClassName,
  useClientWorkbenchStyle,
} from '@/components/ui/client-workbench'
import { useRegisterModal } from '@/context/ModalContext'
import { Checkbox } from '@polo-ai/ui/ui/checkbox'
import {
  LOCAL_SUPPORT_REPORT_ERROR_CODES,
  SUPPORT_REPORT_CATEGORY_VALUES,
  SUPPORT_REPORT_DELEGATE_RECORDS_ATTACHMENT_NAME,
  SUPPORT_REPORT_DIAG_TAIL_ATTACHMENT_NAME,
  SUPPORT_REPORT_EMPTY_MESSAGE,
  SUPPORT_REPORT_MESSAGE_MAX_LENGTH,
  SUPPORT_REPORT_RECENT_FAILURES_ATTACHMENT_NAME,
  type SupportReportAttachmentSummary,
  type SupportReportCategory,
  type SupportReportOutcome,
  type SupportReportPayload,
  type SupportReportPreview,
} from '@polo-ai/shared/support'

type PreviewState = 'loading' | 'failed' | 'ready'
type Failure = Extract<SupportReportOutcome, { ok: false }>

const CATEGORY_OPTIONS = SUPPORT_REPORT_CATEGORY_VALUES.map(value => ({
  value,
  labelKey: `support.report.category.${value}` as const,
}))

function attachmentLabel(item: SupportReportAttachmentSummary, t: TFunction): string {
  switch (item.name) {
    case SUPPORT_REPORT_DIAG_TAIL_ATTACHMENT_NAME:
      return t('support.report.attachment.diagTail', { count: item.entries })
    case SUPPORT_REPORT_RECENT_FAILURES_ATTACHMENT_NAME:
      return t('support.report.attachment.recentFailures', { entries: item.entries })
    // POO-533 (M8): the delegate-records attachment has its own readable
    // label; no new checkbox — it rides the diag-tail toggle.
    case SUPPORT_REPORT_DELEGATE_RECORDS_ATTACHMENT_NAME:
      return t('support.report.attachment.delegateRecords', { entries: item.entries })
    default:
      return item.name
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`
}

/**
 * The daily quotas clear tomorrow, so the server's `retryAfter` (up to a day)
 * is not shown as seconds; only the per-minute quota is a wait worth counting,
 * in whole minutes once it is longer than a minute.
 */
function rateLimitTitle(failure: Failure, t: TFunction): string {
  switch (failure.rateLimitWindow) {
    case 'day':
      return t('support.report.error.rateLimitedDay')
    case 'global':
      return t('support.report.error.rateLimitedGlobal')
  }
  const seconds = failure.retryAfterSeconds
  if (typeof seconds !== 'number' || !(seconds > 0)) return t('support.report.error.rateLimited')
  return seconds < 60
    ? t('support.report.error.rateLimitedSeconds', { seconds: Math.ceil(seconds) })
    : t('support.report.error.rateLimitedMinutes', { minutes: Math.ceil(seconds / 60) })
}

function failureTitle(failure: Failure, t: TFunction): string {
  switch (failure.reason) {
    case 'not_configured':
      return t('support.report.error.notConfigured')
    case 'invalid':
      return t('support.report.error.invalid')
    case 'rate_limited':
      return rateLimitTitle(failure, t)
    case 'too_large':
      return t('support.report.error.tooLarge')
    case 'unreachable':
      return t('support.report.error.unreachable', { code: failure.errorCode })
    case 'rejected':
      return t('support.report.error.rejected', { code: failure.status ?? failure.errorCode })
  }
}

const CATEGORY_LABEL_CLASS = 'mb-[5px] block text-[12px] font-medium text-foreground'
const HINT_CLASS = 'mt-[4px] block text-[11px] leading-[1.45] text-foreground-50'

export function ReportProblemDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useTranslation()
  const workbenchStyle = useClientWorkbenchStyle()

  const [previewState, setPreviewState] = useState<PreviewState>('loading')
  const [preview, setPreview] = useState<SupportReportPreview | null>(null)
  const [category, setCategory] = useState<SupportReportCategory>('bug')
  const [message, setMessage] = useState('')
  /** Attachment indices the user unticked. */
  const [excluded, setExcluded] = useState<ReadonlySet<number>>(() => new Set())
  const [submitting, setSubmitting] = useState(false)
  const [failure, setFailure] = useState<Failure | null>(null)
  const [receipt, setReceipt] = useState<{ reportNumber: string; anonymous: boolean } | null>(null)
  // Guards against a preview or a submit answered after the dialog moved on.
  const seqRef = useRef(0)

  const loadPreview = useCallback(async (seq: number) => {
    setPreviewState('loading')
    try {
      const next = await window.electronAPI.supportPreviewReport({
        category: 'bug',
        includeDiagTail: true,
        includeRecentFailures: true,
      })
      if (seq !== seqRef.current) return
      setPreview(next)
      setPreviewState('ready')
    } catch {
      if (seq !== seqRef.current) return
      setPreviewState('failed')
    }
  }, [])

  // Every open builds the package afresh from this device's log; the
  // description (kept from a failed or simply closed attempt) survives.
  useEffect(() => {
    if (!open) return
    const seq = ++seqRef.current
    setFailure(null)
    setExcluded(new Set())
    setSubmitting(false)
    void loadPreview(seq)
  }, [open, loadPreview])

  const close = useCallback(() => {
    if (submitting) return
    // A sent report is finished business: the next open starts clean.
    if (receipt) {
      setMessage('')
      setCategory('bug')
      setReceipt(null)
    }
    onOpenChange(false)
  }, [submitting, receipt, onOpenChange])
  useRegisterModal(open, close)

  const toggleAttachment = useCallback((index: number, included: boolean) => {
    setExcluded(prev => {
      const next = new Set(prev)
      if (included) next.delete(index)
      else next.add(index)
      return next
    })
  }, [])

  const submit = useCallback(async () => {
    if (previewState !== 'ready' || !preview || submitting || preview.adminUrl === null) return
    setSubmitting(true)
    setFailure(null)
    const payload: SupportReportPayload = {
      ...preview.draft,
      category,
      message: message.trim() || SUPPORT_REPORT_EMPTY_MESSAGE,
      attachments: preview.draft.attachments.filter((_, index) => !excluded.has(index)),
    }
    const seq = seqRef.current
    let outcome: SupportReportOutcome
    try {
      outcome = await window.electronAPI.supportSubmitReport(payload)
    } catch {
      // The handler resolves by contract; a transport that rejects must
      // still leave the draft on screen.
      outcome = {
        ok: false,
        reason: 'unreachable',
        errorCode: LOCAL_SUPPORT_REPORT_ERROR_CODES.localFailure,
        anonymous: !preview.authenticated,
      }
    }
    if (seq !== seqRef.current) return
    setSubmitting(false)
    if (outcome.ok) setReceipt({ reportNumber: outcome.reportNumber, anonymous: outcome.anonymous })
    else setFailure(outcome)
  }, [previewState, preview, submitting, category, message, excluded])

  // Only a completed write is "copied": without a clipboard bridge, or on a
  // refused write, the toast says so instead of promising a copy.
  const copyNumber = useCallback(async () => {
    if (!receipt) return
    if (!navigator.clipboard) {
      toast.error(t('toast.copyFailed'))
      return
    }
    try {
      await navigator.clipboard.writeText(receipt.reportNumber)
      toast.success(t('common.copied'))
    } catch {
      toast.error(t('toast.copyFailed'))
    }
  }, [receipt, t])

  const phase = submitting ? 'submitting' : receipt ? 'success' : previewState
  const notConfigured = previewState === 'ready' && preview?.adminUrl === null

  return (
    <Dialog open={open} onOpenChange={next => { if (!next) close() }}>
      <DialogContent
        data-testid="report-problem-dialog"
        data-phase={phase}
        style={workbenchStyle}
        overlayStyle={workbenchStyle}
        overlayClassName={clientWorkbenchOverlayClassName}
        className={clientWorkbenchDialogClassName}
        showCloseButton={false}
        onEscapeKeyDown={event => { event.preventDefault(); close() }}
        onInteractOutside={event => { event.preventDefault(); close() }}
      >
        <DialogHeader>
          <DialogTitle data-testid="report-problem-title">
            {receipt ? t('support.report.success.title') : t('support.report.title')}
          </DialogTitle>
          <DialogDescription>
            {receipt
              ? t('support.report.success.number')
              : previewState === 'failed'
                ? t('support.report.prepareFailed')
                : t('support.report.subtitle')}
          </DialogDescription>
        </DialogHeader>

        {receipt ? (
          <div
            className="flex flex-col items-center gap-[8px] px-[20px] pb-[14px] pt-[4px] text-center"
            data-testid="report-problem-success"
          >
            <span className="grid size-[44px] place-items-center rounded-xl bg-[var(--success-soft)] text-success" aria-hidden="true">
              <Check className="size-[22px]" strokeWidth={2.4} />
            </span>
            <code
              data-testid="report-problem-number"
              className="mt-[4px] rounded-lg bg-muted px-[12px] py-[6px] font-mono text-[16px] font-semibold text-foreground"
            >
              {receipt.reportNumber}
            </code>
            <p className="m-0 text-[12px] leading-[1.5] text-muted-foreground">{t('support.report.success.hint')}</p>
            {receipt.anonymous ? (
              <p className="m-0 text-[12px] leading-[1.5] text-muted-foreground" data-testid="report-problem-success-anonymous">
                {t('support.report.success.anonymousNote')}
              </p>
            ) : null}
          </div>
        ) : previewState === 'loading' ? (
          <div
            className="flex items-center gap-[8px] px-[20px] pb-[14px] pt-[4px] text-[13px] text-muted-foreground"
            role="status"
            data-testid="report-problem-loading"
          >
            <Loader2 className="size-[14px] shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />
            {t('support.report.preparing')}
          </div>
        ) : previewState === 'failed' || !preview ? (
          <div
            className="flex items-start gap-[8px] px-[20px] pb-[14px] pt-[4px] text-[13px] leading-[1.5] text-muted-foreground"
            data-testid="report-problem-preview-failed"
          >
            <CircleAlert className="mt-[2px] size-[14px] shrink-0 text-destructive" aria-hidden="true" />
            {t('support.report.prepareFailed')}
          </div>
        ) : (
          <fieldset
            disabled={submitting}
            className="m-0 border-0 p-0"
            data-testid="report-problem-form"
          >
            <div className="flex flex-col gap-[12px] px-[20px] pb-[6px]">
              {failure ? (
                <div
                  role="alert"
                  data-testid="report-problem-error"
                  className="rounded-xl bg-[var(--destructive-soft)] px-[12px] py-[10px] text-[12px] leading-[1.55] text-destructive"
                >
                  <p className="m-0 font-medium">{failureTitle(failure, t)}</p>
                  <p className="m-[4px_0_0]">{t('support.report.error.kept')}</p>
                  {failure.requestId ? (
                    <p className="m-[4px_0_0] font-mono break-all">
                      {t('support.report.error.requestId', { requestId: failure.requestId })}
                    </p>
                  ) : null}
                </div>
              ) : null}

              {notConfigured ? (
                <div
                  role="alert"
                  data-testid="report-problem-not-configured"
                  className="flex items-start gap-[8px] rounded-xl bg-[var(--info-soft)] px-[12px] py-[10px] text-[12px] leading-[1.55] text-info-text"
                >
                  <CircleAlert className="mt-[2px] size-[14px] shrink-0" aria-hidden="true" />
                  <span>{t('support.report.notConfigured')}</span>
                </div>
              ) : null}

              <div>
                <span className={CATEGORY_LABEL_CLASS} id="report-problem-category-label">
                  {t('support.report.category')}
                </span>
                <div role="group" aria-labelledby="report-problem-category-label">
                  <SettingsSegmentedControl
                    size="sm"
                    value={category}
                    onValueChange={setCategory}
                    className="rounded-lg bg-muted/60 p-[2px]"
                    options={CATEGORY_OPTIONS.map(option => ({ value: option.value, label: t(option.labelKey) }))}
                  />
                </div>
              </div>

              <label className="block">
                <span className={CATEGORY_LABEL_CLASS}>{t('support.report.message')}</span>
                <Textarea
                  data-testid="report-problem-message"
                  value={message}
                  rows={3}
                  maxLength={SUPPORT_REPORT_MESSAGE_MAX_LENGTH}
                  placeholder={t('support.report.messagePlaceholder')}
                  onChange={event => setMessage(event.target.value)}
                />
                <span className={HINT_CLASS}>{t('support.report.emptyDescriptionNote')}</span>
              </label>

              <div>
                <span className={CATEGORY_LABEL_CLASS}>{t('support.report.attachments')}</span>
                {preview.items.length === 0 ? (
                  <p className="m-0 text-[12px] leading-[1.5] text-muted-foreground" data-testid="report-problem-no-attachments">
                    {t('support.report.noAttachments')}
                  </p>
                ) : (
                  <ul className="m-0 list-none rounded-xl bg-muted/60 p-0" data-testid="report-problem-attachments">
                    {preview.items.map(item => (
                      <li key={item.index} className="border-border border-b last:border-b-0">
                        <label className="flex cursor-pointer items-center gap-[8px] px-[12px] py-[8px] text-[13px] leading-[1.5] text-foreground">
                          <Checkbox
                            data-testid={`report-problem-attachment-${item.name}`}
                            checked={!excluded.has(item.index)}
                            onChange={event => toggleAttachment(item.index, event.target.checked)}
                          />
                          <span className="flex-1">{attachmentLabel(item, t)}</span>
                          <span className="shrink-0 text-[12px] text-muted-foreground">{formatBytes(item.bytes)}</span>
                        </label>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              <div
                className="rounded-xl bg-muted/60 px-[12px] py-[10px] text-[12px] leading-[1.55] text-foreground-80"
                data-testid="report-problem-summary"
              >
                <p className="m-0 font-medium text-foreground">{t('support.report.sentWith')}</p>
                <dl className="m-[4px_0_0] grid grid-cols-[auto_1fr] gap-x-[10px] gap-y-[3px]">
                  <dt className="text-muted-foreground">{t('support.report.client')}</dt>
                  <dd className="m-0 font-mono break-all">
                    {preview.draft.clientVersion} · {preview.draft.clientPlatform}
                  </dd>
                  {preview.draft.lastFailedRequestId ? (
                    <>
                      <dt className="text-muted-foreground">{t('support.report.lastFailedRequestId')}</dt>
                      <dd className="m-0 font-mono break-all" data-testid="report-problem-last-failed-request">
                        {preview.draft.lastFailedRequestId}
                      </dd>
                    </>
                  ) : null}
                  <dt className="text-muted-foreground">{t('support.report.account')}</dt>
                  <dd className="m-0" data-testid="report-problem-account">
                    {preview.authenticated ? t('support.report.authenticated') : t('support.report.anonymous')}
                  </dd>
                </dl>
                <p className="m-[6px_0_0] text-foreground-50">{t('support.report.privacy')}</p>
              </div>
            </div>
          </fieldset>
        )}

        <DialogFooter>
          {receipt ? (
            <>
              <Button
                type="button"
                variant="ghost"
                className={clientWorkbenchButtonClassName}
                data-testid="report-problem-copy"
                onClick={() => { void copyNumber() }}
              >
                <Copy className="size-[14px]" aria-hidden="true" />
                {t('common.copy')}
              </Button>
              <Button
                type="button"
                className={clientWorkbenchPrimaryClassName}
                data-testid="report-problem-done"
                onClick={close}
              >
                {t('common.done')}
              </Button>
            </>
          ) : (
            <>
              <Button
                type="button"
                variant="ghost"
                className={clientWorkbenchButtonClassName}
                data-testid="report-problem-cancel"
                disabled={submitting}
                onClick={close}
              >
                {t('common.cancel')}
              </Button>
              {previewState === 'failed' ? (
                <Button
                  type="button"
                  className={clientWorkbenchPrimaryClassName}
                  data-testid="report-problem-retry-preview"
                  onClick={() => { void loadPreview(++seqRef.current) }}
                >
                  {t('common.retry')}
                </Button>
              ) : previewState === 'ready' ? (
                <Button
                  type="button"
                  className={clientWorkbenchPrimaryClassName}
                  data-testid="report-problem-submit"
                  disabled={submitting || notConfigured}
                  onClick={() => { void submit() }}
                >
                  {submitting ? (
                    <span className="inline-flex items-center gap-[6px]">
                      <Loader2 className="size-[13px] shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                      {t('support.report.sending')}
                    </span>
                  ) : failure ? (
                    t('common.retry')
                  ) : (
                    t('support.report.submit')
                  )}
                </Button>
              ) : null}
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
