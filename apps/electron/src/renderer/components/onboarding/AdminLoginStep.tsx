import { useClientWorkbenchStyle, clientWorkbenchFocusClassName } from '@/components/ui/client-workbench'
import { useEffect, useReducer, useState } from "react"
import type { FormEvent, ReactNode } from "react"
import { AlertTriangle, Check, Eye, EyeOff } from "lucide-react"
import { AnimatePresence, motion } from "motion/react"
import { useTranslation } from "react-i18next"
import { Spinner } from "@polo-ai/ui"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { cn } from "@/lib/utils"
import { useConfirmDialog } from "@/components/ui/confirm-dialog"
import { PhoneAuthStep } from "./PhoneAuthStep"
import { BrowserLoginStep } from "./BrowserLoginStep"
import { AdminLoginMethodSwitch } from "./AdminLoginMethodSwitch"
import { LoginAgreementClause } from "./LoginAgreementClause"
import { LoginTrustRow } from "./LoginTrustRow"
import { useLoginAgreementConfirm } from "./login-agreement-confirm"
import {
  createPhoneAuthResendDeadline,
  INITIAL_PHONE_AUTH_FORM_STATE,
  reducePhoneAuthForm,
  resolvePreferredAdminLoginMode,
  type AdminLoginMode,
} from "./phone-auth-utils"
import type { AdminSendPhoneAuthCodeResult } from "../../../shared/types"
import type { CredentialStoreRecovery, CredentialStoreResetOutcome } from "./OnboardingWizard"

interface AdminLoginStepProps {
  errorMessage?: string
  isLoading?: boolean
  phoneAuthEnabled?: boolean
  /** POO-338: whether the deployment offers the browser-login flow at all. */
  browserLoginEnabled?: boolean
  /** POO-338: the live flow's authorize URL, for the copy-link escape hatch. */
  browserLoginUrl?: string
  onClearError: () => void
  onSendPhoneCode: (phone: string) => Promise<AdminSendPhoneAuthCodeResult>
  onVerifyPhoneCode: (phone: string, code: string) => Promise<boolean>
  onSubmit: (identifier: string, password: string) => void
  /** POO-338: mint the flow, open the browser, start polling. */
  onStartBrowserLogin?: () => void
  onCancel?: () => void
  /**
   * Escape hatch for users who landed here by accident: invokes the existing
   * app-quit channel (menu.QUIT). Presentation only — no auth state changes.
   */
  onQuitApp?: () => void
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
  phoneAuthEnabled,
  browserLoginEnabled,
  browserLoginUrl,
  onClearError,
  onSendPhoneCode,
  onVerifyPhoneCode,
  onSubmit,
  onStartBrowserLogin,
  onCancel,
  onQuitApp,
  credentialStoreRecovery,
  credentialStoreNotice,
  onResetCredentialStore,
  onReportProblem,
}: AdminLoginStepProps) {
  const { t } = useTranslation()
  const { requestConfirm, confirmElement } = useConfirmDialog()
  const workbenchStyle = useClientWorkbenchStyle()
  const [identifier, setIdentifier] = useState("")
  const [password, setPassword] = useState("")
  const [showPassword, setShowPassword] = useState(false)
  // Explicit consent: the agreement starts UNCHECKED but no longer disables
  // the submit button — a filled form presses straight into the modal ask
  // (POO-220), which checks the box on the user's behalf on confirm.
  const [consented, setConsented] = useState(false)
  // Shares the card's one confirm dialog with the credential-store reset ask.
  const ensureConsentThen = useLoginAgreementConfirm(requestConfirm)
  const [loginMode, setLoginMode] = useState<AdminLoginMode>(
    resolvePreferredAdminLoginMode(phoneAuthEnabled, browserLoginEnabled),
  )
  const [phoneAuthResendDeadlines, setPhoneAuthResendDeadlines] = useState<
    ReadonlyMap<string, number>
  >(() => new Map())
  // The phone form lives here (not inside PhoneAuthStep) so switching to the
  // password view and back no longer resets the phone/scene/consent while the
  // server-side resend deadline keeps ticking — the same persistence the
  // password fields already have (P70-PHONE "keep the login target").
  const [phoneForm, dispatchPhoneFormAction] = useReducer(
    reducePhoneAuthForm,
    INITIAL_PHONE_AUTH_FORM_STATE,
  )

  useEffect(() => {
    if (phoneAuthEnabled !== undefined || browserLoginEnabled !== undefined) {
      setLoginMode(resolvePreferredAdminLoginMode(phoneAuthEnabled, browserLoginEnabled))
    }
  }, [phoneAuthEnabled, browserLoginEnabled])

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

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (isLoading || !identifier.trim() || !password) return
    // Filled fields are enough to press on: an unchecked agreement opens the
    // modal ask instead of the button having been disabled for it (POO-220).
    void ensureConsentThen(consented, () => setConsented(true), () =>
      onSubmit(identifier.trim(), password)
    )
  }

  const switchMode = (target: AdminLoginMode) => {
    setLoginMode(target)
    onClearError()
  }

  // POO-338: the browser view's start presses through the SAME agreement ask
  // as the other two views — an unchecked clause opens the modal, which ticks
  // the box and carries the start through (POO-220 discipline).
  const handleStartBrowserLogin = () => {
    void ensureConsentThen(consented, () => setConsented(true), () =>
      onStartBrowserLogin?.()
    )
  }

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

  // Both login modes show the same status area above their form fields.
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
        {/* Quiet escape hatch (first-run card has no other exit): the existing
        app-quit channel. Hidden while a login round-trip is in flight. */}
        {onQuitApp && !isLoading ? (
          <button
            type="button"
            data-testid="admin-login-quit-app"
            onClick={onQuitApp}
            className="absolute right-[18px] top-[16px] z-10 rounded-[8px] px-[10px] py-[5px] text-[13px] font-medium text-foreground-50 transition-colors hover:bg-foreground-5 hover:text-foreground client-material-action"
          >
            {t("onboarding.adminLogin.quitApp")}
          </button>
        ) : null}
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

        {/* === RIGHT: login panel (existing auth logic, prototype `.login-panel`) === */}
        <div className="flex flex-col justify-center p-[46px] [@media(max-width:760px)]:px-[22px] [@media(max-width:760px)]:py-[28px]">
          <p className="m-0 mb-[7px] text-[14px] font-medium tracking-[0.75px] text-foreground-50 uppercase">
            {t("onboarding.adminLogin.eyebrow")}
          </p>

          {phoneAuthEnabled === undefined ? (
            <div className="flex items-center justify-center py-10 text-muted-foreground" aria-label={t("common.loading")}>
              <Spinner />
            </div>
          ) : loginMode === "browser" && browserLoginEnabled ? (
            <BrowserLoginStep
              isWaiting={isLoading}
              authorizeUrl={browserLoginUrl}
              errorNode={statusArea}
              onStart={handleStartBrowserLogin}
              onCancel={onCancel}
              phoneAuthEnabled={phoneAuthEnabled === true}
              onUsePhone={() => switchMode("phone")}
              onUsePassword={() => switchMode("password")}
              consented={consented}
              onConsentedChange={setConsented}
            />
          ) : loginMode === "phone" && phoneAuthEnabled ? (
            <PhoneAuthStep
              isLoading={isLoading}
              errorNode={statusArea}
              onClearError={onClearError}
              resendDeadlines={phoneAuthResendDeadlines}
              onSendCode={onSendPhoneCode}
              onCodeSent={(phone, resendAfter) => {
                setPhoneAuthResendDeadlines(current => {
                  const next = new Map(current)
                  next.set(phone, createPhoneAuthResendDeadline(resendAfter))
                  return next
                })
              }}
              onVerify={onVerifyPhoneCode}
              onUsePassword={() => switchMode("password")}
              formState={phoneForm}
              onFormAction={dispatchPhoneFormAction}
              onCancel={onCancel}
            />
          ) : (
            <>
              {/* Prototype password scene: mode title + short lead, fields,
              the 继续 primary, the quiet mode switch, then the trust row. */}
              <h2 className="m-0 text-[22px] font-bold text-foreground">
                {t("onboarding.adminLogin.passwordLogin")}
              </h2>
              <p className="mt-[8px] text-[14px] leading-[1.55] text-foreground-50">
                {t("onboarding.adminLogin.subtitle")}
              </p>
              {statusArea}
              <form
                data-testid="admin-password-login-form"
                onSubmit={handleSubmit}
                className="mt-[20px] grid gap-[15px]"
              >
                <label className="grid gap-[7px] text-[14px] font-semibold text-foreground-60">
                  {t("onboarding.adminLogin.identifier")}
                  <Input
                    id="admin-identifier"
                    autoComplete="username"
                    placeholder={t("onboarding.adminLogin.identifierPlaceholder")}
                    value={identifier}
                    onChange={(event) => {
                      setIdentifier(event.target.value)
                      onClearError()
                    }}
                    disabled={isLoading}
                    className="h-[44px] rounded-[10px] border-border bg-foreground-3 px-[12px] text-[14px] md:text-[14px] shadow-none focus-visible:border-[color-mix(in_srgb,var(--accent)_45%,var(--border))] focus-visible:shadow-[0_0_0_3px_var(--accent-soft)] focus-visible:ring-0"
                  />
                </label>

                <div className="grid gap-[7px] text-[14px] font-semibold text-foreground-60">
                  <Label htmlFor="admin-password" className="text-[14px] font-semibold text-foreground-60">
                    {t("onboarding.adminLogin.password")}
                  </Label>
                  <div className="relative">
                    <Input
                      id="admin-password"
                      type={showPassword ? "text" : "password"}
                      autoComplete="current-password"
                      placeholder={t("onboarding.adminLogin.passwordPlaceholder")}
                      value={password}
                      onChange={(event) => {
                        setPassword(event.target.value)
                        onClearError()
                      }}
                      disabled={isLoading}
                      className="h-[44px] rounded-[10px] border-border bg-foreground-3 px-[12px] text-[14px] md:text-[14px] shadow-none focus-visible:border-[color-mix(in_srgb,var(--accent)_45%,var(--border))] focus-visible:shadow-[0_0_0_3px_var(--accent-soft)] focus-visible:ring-0 pr-11"
                    />
                    <button
                      type="button"
                      aria-label={showPassword ? t("onboarding.adminLogin.passwordHide") : t("onboarding.adminLogin.passwordShow")}
                      onClick={() => setShowPassword(value => !value)}
                      disabled={isLoading}
                      className={cn(
                        "absolute right-1.5 top-1/2 flex size-8 -translate-y-1/2 items-center justify-center rounded-[8px] text-muted-foreground transition-colors",
                        "hover:bg-foreground/5 hover:text-foreground disabled:pointer-events-none disabled:opacity-50 client-material-action"
                      )}
                    >
                      {showPassword ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                    </button>
                  </div>
                </div>

                {/* Prototype `.button.primary.auth-primary`: accent fill,
                on-accent 12px label, hover darkens to accent 86% + black. */}
                <button
                  type="submit"
                  disabled={isLoading || !identifier.trim() || !password}
                  className="inline-flex min-h-[40px] w-full items-center justify-center gap-[6px] whitespace-nowrap rounded-[8px] border border-accent bg-accent px-[12px] text-[14px] font-medium text-white transition-colors hover:bg-[color-mix(in_srgb,var(--accent)_86%,black)] disabled:pointer-events-none disabled:opacity-50 client-material-control"
                >
                  {isLoading ? (
                    <>
                      <Spinner className="mr-1.5" />
                      {t("onboarding.adminLogin.signingIn")}
                    </>
                  ) : (
                    t("onboarding.adminLogin.continue")
                  )}
                </button>

                {isLoading && onCancel ? (
                  <button
                    type="button"
                    onClick={onCancel}
                    className="inline-flex min-h-[40px] items-center justify-center rounded-[8px] border border-border px-[12px] text-[14px] font-medium hover:bg-foreground-5"
                  >
                    {t('common.cancel')}
                  </button>
                ) : null}

                <div className="grid gap-[8px]">
                  {phoneAuthEnabled ? (
                    <AdminLoginMethodSwitch
                      target="phone"
                      disabled={isLoading}
                      onSwitch={() => switchMode("phone")}
                    />
                  ) : null}
                  {browserLoginEnabled && onStartBrowserLogin ? (
                    <AdminLoginMethodSwitch
                      target="browser"
                      disabled={isLoading}
                      onSwitch={() => switchMode("browser")}
                    />
                  ) : null}
                </div>
              </form>

              {/* THE agreement clause of the login card — the SAME linked
              form the phone-auth views render (POO-70 visual review R1 F6:
              the plain 同意协议与隐私政策 wording was the second form of a
              dual-rendered consent row). */}
              <LoginTrustRow
                checked={consented}
                onCheckedChange={setConsented}
                disabled={isLoading}
              >
                <LoginAgreementClause />
              </LoginTrustRow>
            </>
          )}
        </div>
      </section>
      {/* The card's single confirm dialog (POO-225 reset ask, POO-220
      agreement ask opened from the 继续 button). */}
      {confirmElement}
    </div>
  )
}
