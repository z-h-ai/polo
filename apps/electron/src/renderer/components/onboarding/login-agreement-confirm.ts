import { useCallback } from "react"
import { useTranslation } from "react-i18next"
import type { useConfirmDialog } from "@/components/ui/confirm-dialog"

type RequestConfirm = ReturnType<typeof useConfirmDialog>["requestConfirm"]

/**
 * The login card's single agreement ask (POO-220). The auth submit buttons
 * stay clickable once the key fields are filled — an unchecked agreement is
 * no longer a disabled button but a modal ask on top of the pressed action:
 * confirming checks the box on the user's behalf and carries on with that
 * very action, cancelling just closes the ask and keeps the form as-is.
 *
 * Rides the host's own `useConfirmDialog()` instance, so a card that already
 * asks other confirmations (POO-225's credential-store reset) keeps one
 * dialog element per card instead of one per ask.
 */
export function useLoginAgreementConfirm(requestConfirm: RequestConfirm) {
  const { t } = useTranslation()

  /**
   * Runs `action` once consent is in place. Already-consented runs it
   * directly; otherwise the shared dialog asks — confirming marks the
   * agreement checked via `onAgreed` before running `action`, cancelling
   * runs nothing.
   */
  const ensureConsentThen = useCallback(
    async (
      consented: boolean,
      onAgreed: () => void,
      action: () => void | Promise<void>,
    ): Promise<void> => {
      if (consented) {
        await action()
        return
      }
      const agreed = await requestConfirm({
        testId: "login-agreement-dialog",
        title: t("onboarding.adminLogin.agreementDialogTitle"),
        description: t("onboarding.adminLogin.agreementDialogDescription"),
        confirmLabel: t("onboarding.adminLogin.agreeAndContinue"),
        destructive: false,
      })
      if (!agreed) return
      onAgreed()
      await action()
    },
    [requestConfirm, t],
  )

  return ensureConsentThen
}
