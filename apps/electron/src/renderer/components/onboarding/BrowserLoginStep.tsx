import { useEffect, useRef, useState } from "react"
import type { ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { Check, Globe, Link2 } from "lucide-react"
import { Spinner } from "@polo-ai/ui"
import { AdminLoginMethodSwitch } from "./AdminLoginMethodSwitch"
import { LoginAgreementClause } from "./LoginAgreementClause"
import { LoginTrustRow } from "./LoginTrustRow"

/**
 * POO-338: the browser-login view of the login card — the PREFERRED method
 * when the deployment offers it. The user usually already has a live web
 * session (they were invited there), so one click opens the consent page and
 * the app finishes on its own. The link-copy button is the escape hatch for
 * machines where the OS cannot open a browser. The verification-code and
 * password views stay one quiet switch away; the page's overall design (left
 * brand story, right login panel) is unchanged.
 */

interface BrowserLoginStepProps {
  /** True while a flow is minted and the poll loop is running. */
  isWaiting: boolean
  /** The authorize URL of the live flow; absent before INIT succeeds. */
  authorizeUrl?: string
  /** Shared inline error surface, rendered below the panel heading. */
  errorNode?: ReactNode
  /** Mints the flow, opens the browser and starts polling. */
  onStart: () => void
  /** Stops the poll loop and returns the card to its idle state. */
  onCancel?: () => void
  /** Which alternative login views this deployment offers. */
  phoneAuthEnabled: boolean
  onUsePhone: () => void
  onUsePassword: () => void
  /** The agreement checkbox — the same clause the other two views render. */
  consented: boolean
  onConsentedChange: (checked: boolean) => void
}

/** How long the 「已复制」 confirmation stays visible. */
const COPIED_FEEDBACK_MS = 2_000

export function BrowserLoginStep({
  isWaiting,
  authorizeUrl,
  errorNode = null,
  onStart,
  onCancel,
  phoneAuthEnabled,
  onUsePhone,
  onUsePassword,
  consented,
  onConsentedChange,
}: BrowserLoginStepProps) {
  const { t } = useTranslation()
  const [copied, setCopied] = useState(false)
  const copiedTimerRef = useRef<number | undefined>(undefined)

  useEffect(() => () => window.clearTimeout(copiedTimerRef.current), [])

  const copyLink = async () => {
    if (!authorizeUrl) return
    try {
      await navigator.clipboard.writeText(authorizeUrl)
      setCopied(true)
      window.clearTimeout(copiedTimerRef.current)
      copiedTimerRef.current = window.setTimeout(() => setCopied(false), COPIED_FEEDBACK_MS)
    } catch {
      // Clipboard can be unavailable (permission denied); the link also
      // re-opens via the primary button, so a failed copy stays quiet.
    }
  }

  return (
    <>
      <h2 className="m-0 text-[22px] font-bold text-foreground">
        {t("onboarding.adminLogin.browserLogin.title")}
      </h2>
      <p className="mt-[8px] text-[14px] leading-[1.55] text-foreground-50">
        {t("onboarding.adminLogin.browserLogin.subtitle")}
      </p>
      {errorNode}

      {isWaiting ? (
        <div
          data-testid="admin-browser-login-waiting"
          className="mt-[20px] grid gap-[15px] rounded-[12px] border border-border bg-foreground-3 px-[16px] py-[18px]"
          role="status"
        >
          <div className="flex items-center gap-[10px] text-[14px] font-medium text-foreground">
            <Spinner className="shrink-0" />
            {t("onboarding.adminLogin.browserLogin.waiting")}
          </div>
          <p className="m-0 text-[13px] leading-[1.55] text-foreground-60">
            {t("onboarding.adminLogin.browserLogin.waitingHint")}
          </p>
        </div>
      ) : (
        <button
          type="button"
          data-testid="admin-browser-login-start"
          onClick={onStart}
          className="mt-[20px] inline-flex min-h-[48px] w-full items-center justify-center gap-[8px] whitespace-nowrap rounded-[10px] border border-accent bg-accent px-[14px] text-[15px] font-medium text-white transition-colors hover:bg-[color-mix(in_srgb,var(--accent)_86%,black)] disabled:pointer-events-none disabled:opacity-50 client-material-control"
        >
          <Globe className="size-[18px]" />
          {t("onboarding.adminLogin.browserLogin.openAction")}
        </button>
      )}

      {/* The no-browser escape hatch: present once a flow exists, in BOTH
      states — a machine that could not open the browser needs it exactly
      while waiting. */}
      {authorizeUrl ? (
        <button
          type="button"
          data-testid="admin-browser-login-copy-link"
          onClick={() => { void copyLink() }}
          disabled={!isWaiting}
          className="inline-flex min-h-[36px] w-full items-center justify-center gap-[6px] whitespace-nowrap rounded-[8px] border border-border px-[12px] text-[13px] font-medium text-foreground transition-colors hover:bg-foreground-5 disabled:pointer-events-none disabled:opacity-50 client-material-control"
        >
          {copied ? (
            <>
              <Check className="size-4 text-success" strokeWidth={2.4} />
              {t("onboarding.adminLogin.browserLogin.linkCopied")}
            </>
          ) : (
            <>
              <Link2 className="size-4" />
              {t("onboarding.adminLogin.browserLogin.copyLink")}
            </>
          )}
        </button>
      ) : null}

      {isWaiting && onCancel ? (
        <button
          type="button"
          data-testid="admin-browser-login-cancel"
          onClick={onCancel}
          className="inline-flex min-h-[40px] items-center justify-center rounded-[8px] border border-border px-[12px] text-[14px] font-medium hover:bg-foreground-5"
        >
          {t('common.cancel')}
        </button>
      ) : null}

      {/* The trust row of the browser view: the SAME linked form the other
      two views render, gating the start button through the shared
      unchecked-agreement ask (POO-220) in AdminLoginStep. */}
      <LoginTrustRow
        checked={consented}
        onCheckedChange={onConsentedChange}
        disabled={isWaiting}
      >
        <LoginAgreementClause />
      </LoginTrustRow>

      {/* The other two methods, one quiet button each — verification code
      first where available, matching the previous card's order. */}
      <div className="grid gap-[8px]">
        {phoneAuthEnabled ? (
          <AdminLoginMethodSwitch
            target="phone"
            disabled={isWaiting}
            onSwitch={onUsePhone}
          />
        ) : null}
        <AdminLoginMethodSwitch
          target="password"
          disabled={isWaiting}
          onSwitch={onUsePassword}
        />
      </div>
    </>
  )
}
