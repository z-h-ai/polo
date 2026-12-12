import { useTranslation } from "react-i18next"

/** POO-338: the browser view joined the card's method vocabulary. */
export type AdminLoginMethod = "phone" | "password" | "browser"

interface AdminLoginMethodSwitchProps {
  /** The login mode this button switches TO. */
  target: AdminLoginMethod
  disabled?: boolean
  onSwitch: () => void
}

const LABEL_KEY_FOR_TARGET: Record<AdminLoginMethod, string> = {
  phone: "onboarding.adminLogin.phoneAuth",
  password: "onboarding.adminLogin.passwordLogin",
  browser: "onboarding.adminLogin.browserLogin.title",
}

/**
 * Prototype `.button.quiet` mode switch: the bordered quiet button below the
 * primary action that flips between the card's login views — password,
 * verification code and (POO-338) the browser confirmation.
 */
export function AdminLoginMethodSwitch({
  target,
  disabled = false,
  onSwitch,
}: AdminLoginMethodSwitchProps) {
  const { t } = useTranslation()

  return (
    <button
      type="button"
      data-testid={`admin-login-method-${target}`}
      onClick={onSwitch}
      disabled={disabled}
      className="inline-flex min-h-[28px] w-full items-center justify-center whitespace-nowrap rounded-[8px] border border-border px-[12px] text-[14px] font-medium text-foreground transition-colors hover:bg-foreground-5 disabled:pointer-events-none disabled:opacity-50 client-material-control"
    >
      {t(LABEL_KEY_FOR_TARGET[target])}
    </button>
  )
}
