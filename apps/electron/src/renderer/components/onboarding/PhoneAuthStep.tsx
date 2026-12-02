import { useEffect, useMemo, useReducer, useRef, useState } from "react"
import type { FormEvent, ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { Spinner } from "@polo-ai/ui"
import { Input } from "@/components/ui/input"
import { useConfirmDialog } from "@/components/ui/confirm-dialog"
import { AdminLoginMethodSwitch } from "./AdminLoginMethodSwitch"
import { LoginAgreementClause } from "./LoginAgreementClause"
import { LoginTrustRow } from "./LoginTrustRow"
import { useLoginAgreementConfirm } from "./login-agreement-confirm"
import type { AdminSendPhoneAuthCodeResult } from "../../../shared/types"
import {
  canSendPhoneAuthCode,
  canVerifyPhoneAuthCode,
  createExclusiveRunner,
  getRemainingPhoneAuthResendSeconds,
  INITIAL_PHONE_AUTH_FORM_STATE,
  maskMainlandPhone,
  reducePhoneAuthForm,
} from "./phone-auth-utils"
import type { PhoneAuthFormAction, PhoneAuthFormState } from "./phone-auth-utils"

interface PhoneAuthStepProps {
  isLoading: boolean
  onClearError: () => void
  resendDeadlines: ReadonlyMap<string, number>
  onSendCode: (phone: string) => Promise<AdminSendPhoneAuthCodeResult>
  onCodeSent: (phone: string, resendAfter: number) => void
  onVerify: (phone: string, code: string) => Promise<boolean>
  onUsePassword: () => void
  /** Shared inline error surface, rendered below the panel heading. */
  errorNode?: ReactNode
  /**
   * Controlled form state — AdminLoginStep owns it so switching to the
   * password view and back no longer drops the phone/scene mid-login
   * (P70-PHONE "keep the login target"). Falls back to local state for
   * standalone mounts.
   */
  formState?: PhoneAuthFormState
  onFormAction?: (action: PhoneAuthFormAction) => void
  /** Cancels an in-flight send/verify, mirroring the password scene's cancel. */
  onCancel?: () => void
}

export function PhoneAuthStep({
  isLoading,
  onClearError,
  resendDeadlines,
  onSendCode,
  onCodeSent,
  onVerify,
  onUsePassword,
  errorNode = null,
  formState,
  onFormAction,
  onCancel,
}: PhoneAuthStepProps) {
  const { t } = useTranslation()
  const [localForm, dispatchLocal] = useReducer(reducePhoneAuthForm, INITIAL_PHONE_AUTH_FORM_STATE)
  const form = formState ?? localForm
  const dispatch = onFormAction ?? dispatchLocal
  const [isSending, setIsSending] = useState(false)
  const [isVerifying, setIsVerifying] = useState(false)
  const [countdownTick, setCountdownTick] = useState(0)
  const sendRunner = useRef(createExclusiveRunner())
  const verifyRunner = useRef(createExclusiveRunner())
  // Same contract as the password view (POO-220): the buttons stay clickable
  // once the fields are ready — an unchecked agreement opens the modal ask,
  // which checks the box and carries the pressed action through.
  const { requestConfirm, confirmElement } = useConfirmDialog()
  const ensureConsentThen = useLoginAgreementConfirm(requestConfirm)
  const resendDeadline = resendDeadlines.get(form.phone)
  const resendSeconds = getRemainingPhoneAuthResendSeconds(resendDeadline)

  useEffect(() => {
    if (resendSeconds <= 0 || resendDeadline === undefined) return
    const timer = window.setTimeout(() => {
      setCountdownTick(value => value + 1)
    }, Math.min(1_000, Math.max(1, resendDeadline - Date.now())))
    return () => window.clearTimeout(timer)
  }, [countdownTick, resendDeadline, resendSeconds])

  const canSend = canSendPhoneAuthCode(form) && resendSeconds === 0
  const canVerify = canVerifyPhoneAuthCode(form)
  const isBusy = isLoading || isSending || isVerifying
  const maskedPhone = useMemo(() => maskMainlandPhone(form.phone), [form.phone])

  const sendCode = async () => {
    if (isBusy || !canSend) return
    const result = await sendRunner.current.run(async () => {
      setIsSending(true)
      try {
        return await onSendCode(form.phone)
      } finally {
        setIsSending(false)
      }
    })
    if (result?.success) {
      onCodeSent(form.phone, result.resendAfter)
      dispatch({ type: 'codeSent' })
    }
  }

  const handleSend = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!canSend) return
    await ensureConsentThen(
      form.consented,
      () => dispatch({ type: 'consentChanged', value: true }),
      sendCode,
    )
  }

  const handleVerify = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (isBusy || !canVerify) return
    void ensureConsentThen(
      form.consented,
      () => dispatch({ type: 'consentChanged', value: true }),
      () => {
        void verifyRunner.current.run(async () => {
          setIsVerifying(true)
          try {
            return await onVerify(form.phone, form.code)
          } finally {
            setIsVerifying(false)
          }
        })
      },
    )
  }

  const handleEditPhone = () => {
    dispatch({ type: 'phoneEditRequested' })
    onClearError()
  }

  // Prototype `.button.primary.auth-primary`: accent fill, on-accent 12px
  // label, hover darkens to accent 86% + black.
  const primaryButtonClassName
    = "inline-flex min-h-[40px] w-full items-center justify-center gap-[6px] whitespace-nowrap rounded-[8px] border border-accent bg-accent px-[12px] text-[14px] font-medium text-white transition-colors hover:bg-[color-mix(in_srgb,var(--accent)_86%,black)] disabled:pointer-events-none disabled:opacity-50 client-material-control"

  if (form.mode === "entry") {
    return (
      <>
        {/* Prototype `.login-panel` heading for the code-request scene. */}
        <h2 className="m-0 text-[22px] font-bold text-foreground">
          {t("onboarding.adminLogin.phoneAuth")}
        </h2>
        <p className="mt-[8px] text-[14px] leading-[1.55] text-foreground-50">
          {t("onboarding.adminLogin.phoneAuthSubtitle")}
        </p>
        {errorNode}
        <form data-testid="phone-auth-entry" onSubmit={handleSend} className="mt-[20px] grid gap-[15px]">
          <div className="grid gap-[7px] text-[14px] font-semibold text-foreground-60">
            <label htmlFor="phone-auth-phone">{t("onboarding.adminLogin.phone")}</label>
            <span className="flex h-[44px] overflow-hidden rounded-[10px] border border-border bg-foreground-3 focus-within:border-[color-mix(in_srgb,var(--accent)_45%,var(--border))] focus-within:shadow-[0_0_0_3px_var(--accent-soft)]">
              <span className="flex w-[54px] shrink-0 items-center justify-center border-r border-border text-[14px] font-medium text-foreground-50">+86</span>
              <Input
                id="phone-auth-phone"
                aria-label={t("onboarding.adminLogin.phone")}
                inputMode="numeric"
                autoComplete="tel-national"
                placeholder={t("onboarding.adminLogin.phonePlaceholder")}
                value={form.phone}
                onChange={(event) => {
                  dispatch({ type: 'phoneChanged', value: event.target.value })
                  onClearError()
                }}
                disabled={isBusy}
                className="h-full min-w-0 flex-1 px-[12px] text-[14px] md:text-[14px] rounded-none border-0 bg-transparent shadow-none focus-visible:ring-0 focus-visible:ring-offset-0"
              />
            </span>
          </div>

          <button
            data-testid="phone-auth-send-code"
            type="submit"
            disabled={isBusy || !canSend}
            className={primaryButtonClassName}
          >
            {isSending ? (
              <>
                <Spinner className="mr-1.5" />
                {t("onboarding.adminLogin.sendingCode")}
              </>
            ) : resendSeconds > 0 ? (
              t("onboarding.adminLogin.resendIn", { count: resendSeconds })
            ) : (
              t("onboarding.adminLogin.sendCode")
            )}
          </button>

          {/* Same operational escape hatch as the password scene: a hung
          send/verify must not hard-lock the phone branch (busy L1). */}
          {isBusy && onCancel ? (
            <button
              type="button"
              data-testid="phone-auth-cancel"
              onClick={onCancel}
              className="inline-flex min-h-[40px] items-center justify-center rounded-[8px] border border-border px-[12px] text-[14px] font-medium hover:bg-foreground-5"
            >
              {t('common.cancel')}
            </button>
          ) : null}

          <AdminLoginMethodSwitch
            target="password"
            disabled={isBusy}
            onSwitch={onUsePassword}
          />
        </form>

        <LoginTrustRow
          checked={form.consented}
          onCheckedChange={value => dispatch({ type: 'consentChanged', value })}
          disabled={isBusy}
        >
          <LoginAgreementClause />
        </LoginTrustRow>

        {/* The unchecked-agreement ask (POO-220), shared with the password
        view: confirm checks the box and sends the code, cancel stays. */}
        {confirmElement}
      </>
    )
  }

  return (
    <>
      {/* Prototype `.login-panel` heading for the code-entry scene. */}
      <h2 className="m-0 text-[22px] font-bold text-foreground">
        {t("onboarding.adminLogin.code")}
      </h2>
      <p className="mt-[8px] text-[14px] leading-[1.55] text-foreground-50">
        {t("onboarding.adminLogin.codeSubtitle", { phone: maskedPhone })}
      </p>
      {errorNode}
      <form data-testid="phone-auth-verify" onSubmit={handleVerify} className="mt-[20px] grid gap-[15px]">
        <div className="flex items-center justify-between rounded-[10px] bg-foreground-3 px-3 py-2.5 text-sm">
          <strong className="font-medium text-foreground">{maskedPhone}</strong>
          <button
            type="button"
            onClick={handleEditPhone}
            disabled={isBusy}
            className="text-accent hover:underline disabled:opacity-50 client-material-action"
          >
            {t("onboarding.adminLogin.editPhone")}
          </button>
        </div>

        <label className="grid gap-[7px] text-[14px] font-semibold text-foreground-60">
          {t("onboarding.adminLogin.code")}
          <Input
            id="phone-auth-code"
            inputMode="numeric"
            autoComplete="one-time-code"
            placeholder={t("onboarding.adminLogin.codePlaceholder")}
            value={form.code}
            onChange={(event) => {
              dispatch({ type: 'codeChanged', value: event.target.value })
              onClearError()
            }}
            disabled={isBusy}
            autoFocus
            className="h-[44px] min-w-0 rounded-[10px] border-border bg-foreground-3 px-[12px] text-[14px] md:text-[14px] shadow-none focus-visible:border-[color-mix(in_srgb,var(--accent)_45%,var(--border))] focus-visible:shadow-[0_0_0_3px_var(--accent-soft)] focus-visible:ring-0 tracking-[0.25em]"
          />
        </label>

        <button
          data-testid="phone-auth-continue"
          type="submit"
          disabled={isBusy || !canVerify}
          className={primaryButtonClassName}
        >
          {isVerifying ? (
            <>
              <Spinner className="mr-1.5" />
              {t("onboarding.adminLogin.verifying")}
            </>
          ) : (
            t("onboarding.adminLogin.continue")
          )}
        </button>

        <AdminLoginMethodSwitch
          target="password"
          disabled={isBusy}
          onSwitch={onUsePassword}
        />

        {/* Same operational escape hatch as the password scene: a hung
        verify must not hard-lock the code scene (busy L1). */}
        {isBusy && onCancel ? (
          <button
            type="button"
            data-testid="phone-auth-cancel"
            onClick={onCancel}
            className="inline-flex min-h-[40px] items-center justify-center rounded-[8px] border border-border px-[12px] text-[14px] font-medium hover:bg-foreground-5"
          >
            {t('common.cancel')}
          </button>
        ) : null}

        {/* Prototype `.button.quiet`: bordered quiet row under the primary.
        Resending is a code send, so it rides the same consent ask as the
        entry scene (P70-PHONE-03's gate, now the modal) on top of the server
        resend deadline. */}
        <button
          type="button"
          disabled={isBusy || !canSend}
          onClick={() => {
            void ensureConsentThen(
              form.consented,
              () => dispatch({ type: 'consentChanged', value: true }),
              sendCode,
            )
          }}
          className="inline-flex min-h-[28px] w-full items-center justify-center whitespace-nowrap rounded-[8px] border border-border bg-transparent px-[12px] text-[14px] font-medium text-foreground transition-colors hover:bg-foreground-5 disabled:pointer-events-none disabled:opacity-50 client-material-control"
        >
          {resendSeconds > 0
            ? t("onboarding.adminLogin.resendIn", { count: resendSeconds })
            : t("onboarding.adminLogin.resend")}
        </button>
      </form>

      <p className="mt-[8px] text-[14px] leading-[1.4] text-foreground-50">
        {t("onboarding.adminLogin.codeExpires")}
      </p>

      <LoginTrustRow
        checked={form.consented}
        onCheckedChange={value => dispatch({ type: 'consentChanged', value })}
        disabled={isBusy}
      >
        <LoginAgreementClause />
      </LoginTrustRow>

      {/* The unchecked-agreement ask (POO-220), shared with the entry scene:
      confirm checks the box and submits the code, cancel stays. */}
      {confirmElement}
    </>
  )
}
