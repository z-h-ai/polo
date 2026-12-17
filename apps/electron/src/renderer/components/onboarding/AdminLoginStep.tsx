import { useClientWorkbenchStyle, clientWorkbenchFocusClassName } from '@/components/ui/client-workbench'
import { useEffect } from "react"
import type { ReactNode } from "react"
import { AlertTriangle, Check } from "lucide-react"
import { AnimatePresence, motion } from "motion/react"
import { useTranslation } from "react-i18next"
import { Spinner } from "@polo-ai/ui"
import { useConfirmDialog } from "@/components/ui/confirm-dialog"
import { BrowserLoginStep } from "./BrowserLoginStep"
import type { CredentialStoreRecovery, CredentialStoreResetOutcome } from "./OnboardingWizard"

interface AdminLoginStepProps {
  errorMessage?: string
  isLoading?: boolean
  /**
   * POO-338: whether the deployment offers the browser-login flow at all.
   * `undefined` while the auth config is still being read — the right panel
   * shows a bare loading indicator and no action.
   */
  browserLoginEnabled?: boolean
  /** POO-338: the live flow's authorize URL, for the copy-link escape hatch. */
  browserLoginUrl?: string
  /** POO-338: mint the flow, open the browser, start polling. */
  onStartBrowserLogin?: () => void
  /** Cancels the wait (button or Escape); also retries a failed local sign-out. */
  onCancel?: () => void
  /**
   * POO-225: set while this computer's credential file exists but cannot be
   * read or decrypted. Shows the reason plus the backup-and-reset entry, which
   * only appears together with `onResetCredentialStore` (absent on a thin
   * client, where the file is not this device's to reset).
   */
  credentialStoreRecovery?: CredentialStoreRecovery
  /** POO-225: shown after a successful backup-and-reset. */
  credentialStoreNotice?: 'reset_done'
  onResetCredentialStore?: () => Promise<CredentialStoreResetOutcome>
  /**
   * POO-226: opens the one-click report next to any login error, so a user
   * who cannot get past this step can still send the diagnostics. Absent
   * where the support channels are not available (thin client).
   */
  onReportProblem?: () => void
}

const STORY_POINTS = [
  { key: "onboarding.adminLogin.storyPoint1" },
  { key: "onboarding.adminLogin.storyPoint2" },
  { key: "onboarding.adminLogin.storyPoint3" },
] as const

export function AdminLoginStep({
  errorMessage,
  isLoading = false,
  browserLoginEnabled,
  browserLoginUrl,
  onStartBrowserLogin,
  onCancel,
  credentialStoreRecovery,
  credentialStoreNotice,
  onResetCredentialStore,
  onReportProblem,
}: AdminLoginStepProps) {
  const { t } = useTranslation()
  const { requestConfirm, confirmElement } = useConfirmDialog()
  const workbenchStyle = useClientWorkbenchStyle()

  useEffect(() => {
    if (!isLoading || !onCancel) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      onCancel()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [isLoading, onCancel])

  // POO-225 (OBS-REC-01/02): the reason plus the one recovery action. The
  // action only opens the design-system confirm dialog; cancel/outside/Escape
  // resolve false and never reach the reset, so nothing changes (OBS-REC-03).
  const credentialStoreRecoveryCode = credentialStoreRecovery?.code ?? 'LOCAL_CREDENTIAL_STORE_UNREADABLE'
  const credentialStoreRecoveryBlock: ReactNode = credentialStoreRecovery && onResetCredentialStore ? (
    <motion.div
      key="admin-login-credential-store-recovery"
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: 8 }}
      transition={{ duration: 0.18, ease: "easeOut" }}
      className="mt-[15px] rounded-[10px] border border-destructive/20 bg-destructive/10 px-3 py-2.5 text-sm text-destructive"
      role="alert"
      data-testid="credential-store-recovery"
    >
      <div className="flex items-start gap-2">
        <AlertTriangle className="mt-0.5 size-4 shrink-0" />
        <div className="grid min-w-0 flex-1 gap-[8px]">
          <span>
            {credentialStoreRecovery.reason === 'login_failed'
              ? t('onboarding.adminLogin.credentialStoreUnreadable', { code: credentialStoreRecoveryCode })
              : t('onboarding.adminLogin.credentialStoreUnreadableDetected', { code: credentialStoreRecoveryCode })}
          </span>
          <span className="block text-[13px] leading-[1.5] text-destructive/80">
            {t('onboarding.adminLogin.credentialStoreResetHint')}
          </span>
          <button
            type="button"
            data-testid="credential-store-reset"
            disabled={isLoading}
            onClick={() => { void requestCredentialStoreReset() }}
            className="inline-flex min-h-[36px] items-center justify-center rounded-[8px] border border-destructive/30 bg-background px-[12px] text-[13px] font-medium text-destructive transition-colors hover:bg-destructive/10 disabled:pointer-events-none disabled:opacity-50 client-material-control"
          >
            {t('onboarding.adminLogin.credentialStoreResetAction')}
          </button>
        </div>
      </div>
    </motion.div>
  ) : null

  const requestCredentialStoreReset = async () => {
    if (!onResetCredentialStore) return
    await requestConfirm({
      testId: 'credential-store-reset-confirm',
      title: t('onboarding.adminLogin.credentialStoreResetConfirmTitle'),
      description: (
        <span className="block">
          {t('onboarding.adminLogin.credentialStoreResetConfirmDescription')}
          <span className="mt-1.5 block font-medium text-foreground">
            {t('onboarding.adminLogin.credentialStoreResetConfirmKeysWarning')}
          </span>
        </span>
      ),
      confirmLabel: t('onboarding.adminLogin.credentialStoreResetConfirmAction'),
      destructive: true,
      onConfirm: async () => {
        const outcome = await onResetCredentialStore()
        // A failed reset throws so the dialog stays open with the facts
        // (nothing changed, or where the original was kept) for retry or cancel.
        if (!outcome.ok) throw new Error(outcome.message)
      },
    })
  }

  const credentialStoreNoticeBlock: ReactNode = credentialStoreNotice === 'reset_done' ? (
    <motion.div
      key="admin-login-credential-store-reset-done"
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: 8 }}
      transition={{ duration: 0.18, ease: "easeOut" }}
      className="mt-[15px] flex items-start gap-2 rounded-[10px] border border-success/20 bg-success/10 px-3 py-2.5 text-sm text-success"
      role="status"
      data-testid="credential-store-reset-done"
    >
      <Check className="mt-0.5 size-4 shrink-0" strokeWidth={2.4} />
      <span>{t('onboarding.adminLogin.credentialStoreResetDone')}</span>
    </motion.div>
  ) : null

  const errorBlock: ReactNode = (
    <AnimatePresence initial={false}>
      {errorMessage ? (
        <motion.div
          key="admin-login-error"
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: 8 }}
          transition={{ duration: 0.18, ease: "easeOut" }}
          className="mt-[15px] flex items-start gap-2 rounded-[10px] border border-destructive/20 bg-destructive/10 px-3 py-2.5 text-sm text-destructive"
          role="alert"
        >
          <AlertTriangle className="mt-0.5 size-4 shrink-0" />
          <span className="flex-1">{errorMessage}</span>
          {errorMessage === t('onboarding.adminLogin.localLogoutFailed') && onCancel ? (
            <button
              type="button"
              data-testid="admin-logout-retry"
              disabled={isLoading}
              onClick={onCancel}
              className="shrink-0 underline underline-offset-2"
            >
              {t('common.retry')}
            </button>
          ) : null}
          {onReportProblem ? (
            <button
              type="button"
              data-testid="admin-login-report-problem"
              disabled={isLoading}
              onClick={onReportProblem}
              className="shrink-0 underline underline-offset-2"
            >
              {t('onboarding.adminLogin.reportProblem')}
            </button>
          ) : null}
        </motion.div>
      ) : null}
    </AnimatePresence>
  )

  // The shared status area: recovery, reset notice and errors render inside
  // the browser view's error node, above the primary action.
  const statusArea: ReactNode = (
    <>
      <AnimatePresence initial={false}>
        {credentialStoreRecoveryBlock}
        {credentialStoreNoticeBlock}
      </AnimatePresence>
      {errorBlock}
    </>
  )

  return (
    <div style={workbenchStyle} className={clientWorkbenchFocusClassName + " relative w-full max-w-[960px]"} aria-label={t("onboarding.adminLogin.ariaLabel")} data-testid="admin-login-step">
      {/* Ambient glow behind the split card (prototype `.auth-ambient`) */}
      <div
        aria-hidden="true"
        className="pointer-events-none fixed inset-0"
        style={{
          background:
            "radial-gradient(circle at 20% 16%, color-mix(in srgb, var(--accent) 12%, transparent), transparent 33%), radial-gradient(circle at 86% 84%, color-mix(in srgb, var(--success) 8%, transparent), transparent 36%)",
        }}
      />

      <section className="relative grid min-h-[570px] grid-cols-[1.08fr_0.92fr] overflow-hidden rounded-[24px] border border-border bg-surface shadow-modal-small client-material-card [@media(max-width:760px)]:grid-cols-1 [@media(max-width:760px)]:min-h-0 [@media(max-width:760px)]:rounded-[18px]">
        {/* === LEFT: brand story (prototype `.login-story`) === */}
        <div className="flex flex-col justify-between bg-foreground-3 p-[54px] client-material-brand [@media(max-width:760px)]:hidden">
          <div>
            <div className="flex items-center gap-[9px] pb-[16px] pl-[8px] pt-[4px]">
              <span className="grid size-[26px] flex-none place-items-center rounded-[8px] bg-foreground text-[14px] font-extrabold text-background">
                P
              </span>
              <span className="text-[14px] font-bold text-foreground">
                Polo AI
              </span>
            </div>
            <h1 className="mt-[24px] max-w-[460px] text-[36px] font-bold leading-[1.12] tracking-[-0.04em] text-foreground">
              {t("onboarding.adminLogin.storyHeadline")}
            </h1>
            <p className="mt-[14px] max-w-[430px] text-[14px] leading-[1.65] text-foreground-50">
              {t("onboarding.adminLogin.storySub")}
            </p>
          </div>
          <div className="flex flex-col gap-[12px]">
            {STORY_POINTS.map(({ key }) => (
              <div key={key} className="flex items-center gap-[10px] text-[14px] text-foreground">
                <span className="grid size-[21px] flex-none place-items-center rounded-full bg-success/10 text-success">
                  <Check className="size-3" strokeWidth={2.4} />
                </span>
                {t(key)}
              </div>
            ))}
          </div>
        </div>

        {/* === RIGHT: login panel (POO-401: one lead line, one action) === */}
        <div className="flex flex-col justify-center p-[46px] [@media(max-width:760px)]:px-[22px] [@media(max-width:760px)]:py-[28px]">
          <p className="m-0 mb-[7px] text-[14px] font-medium tracking-[0.75px] text-foreground-50 uppercase">
            {t("onboarding.adminLogin.eyebrow")}
          </p>

          {browserLoginEnabled === undefined ? (
            <div className="flex items-center justify-center py-10 text-muted-foreground" aria-label={t("common.loading")}>
              <Spinner />
            </div>
          ) : (
            <BrowserLoginStep
              isWaiting={isLoading}
              authorizeUrl={browserLoginUrl}
              disabled={browserLoginEnabled === false}
              errorNode={statusArea}
              onStart={() => onStartBrowserLogin?.()}
              onCancel={onCancel}
            />
          )}
        </div>
      </section>
      {/* The card's single confirm dialog (POO-225 reset ask). */}
      {confirmElement}
    </div>
  )
}
