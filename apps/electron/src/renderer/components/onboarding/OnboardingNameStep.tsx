/**
 * OnboardingNameStep (POO-487) — the 「怎么称呼你？」 light step.
 *
 * Appears ONLY in fresh first-run onboarding for an account that has no name
 * yet (the gate lives in useOnboarding's finishAdminAuthentication). One
 * input, a primary 「开始使用」 and a secondary 「暂时跳过」 — both complete
 * onboarding; a filled name PATCHes the profile fire-and-forget and a failed
 * PATCH never blocks entering the app (静默略过; the name stays editable in
 * Settings).
 */

import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { PoloAiSymbol } from '@/components/icons/PoloAiSymbol'
import { StepFormLayout, ContinueButton } from './primitives'
import { Input } from '@/components/ui/input'

export const ONBOARDING_NAME_MAX_LENGTH = 64

export function OnboardingNameStep({
  onSubmit,
}: {
  /** Called with the trimmed name (or null on skip / blank input). */
  onSubmit: (name: string | null) => void
}) {
  const { t } = useTranslation()
  const [name, setName] = useState('')

  const trimmed = name.trim()
  const hasName = trimmed.length > 0

  return (
    <StepFormLayout
      iconElement={
        <div className="flex size-16 items-center justify-center">
          <PoloAiSymbol className="size-10 text-accent" />
        </div>
      }
      title={t('onboarding.profileName.title')}
      description={t('onboarding.profileName.description')}
    >
      <Input
        data-testid="onboarding-name-input"
        value={name}
        onChange={event => setName(event.target.value)}
        onKeyDown={event => {
          if (event.key === 'Enter') {
            event.preventDefault()
            onSubmit(hasName ? trimmed : null)
          }
        }}
        placeholder={t('onboarding.profileName.placeholder')}
        maxLength={ONBOARDING_NAME_MAX_LENGTH}
        autoFocus
        className="mt-2 h-10 w-full rounded-lg border border-border bg-background text-center text-[14px] text-foreground outline-none transition-colors placeholder:text-muted-foreground focus-visible:border-accent"
      />
      <div className="mt-5 flex w-full flex-col gap-[10px]">
        <ContinueButton
          data-testid="onboarding-name-submit"
          onClick={() => onSubmit(hasName ? trimmed : null)}
          className="!max-w-none !bg-accent !text-accent-foreground hover:!bg-[color-mix(in_srgb,var(--accent)_86%,black)]"
        >
          {t('onboarding.profileName.start')}
        </ContinueButton>
        <button
          type="button"
          data-testid="onboarding-name-skip"
          onClick={() => onSubmit(null)}
          className="mx-auto min-h-[36px] rounded-lg px-3 text-[13px] text-muted-foreground transition-colors hover:text-foreground focus-visible:outline focus-visible:outline-1 focus-visible:outline-accent"
        >
          {t('onboarding.profileName.skip')}
        </button>
      </div>
    </StepFormLayout>
  )
}
