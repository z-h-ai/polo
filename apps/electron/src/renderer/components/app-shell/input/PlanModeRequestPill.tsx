import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Sparkles } from 'lucide-react'
import { cn } from '@/lib/utils'

// ============================================================================
// POO-567 (Q7-C 输入框上浮胶囊) — the model's plan-mode confirmation.
//
// A non-modal pill floating ABOVE the composer (rendered in ChatInputZone's
// slot above InputContainer): info icon + one-line copy + two small buttons
// — the DARK primary 「先出计划再执行」 and the outlined 「直接执行」
// (拍板文案定案). Data sources: the plan_mode_request realtime event and the
// Session.pendingPlanModeRequest DTO record (restart recovery — the capsule
// revives and stays clickable). Clicks ride the resolvePlanModeRequest
// session command; a new user message collapses the capsule server-side
// (Q22 ③: the message IS the feedback).
//
// Visual language: the workbench pg-pill — white surface, 1px border,
// full rounding, floating shadow; the icon takes the info (amber) tone and
// the primary button is the foreground-dark pill. No new colors.
// ============================================================================

export interface PlanModeRequestPillProps {
  request: { requestId: string; reason: string; createdAt: number }
  /** resolvePlanModeRequest session command — 'enter' | 'execute'. */
  onResolve: (action: 'enter' | 'execute') => void
}

/**
 * POO-567 (Q8-A) → review P1-3: whether a message is the SERVER's trail of a
 * declined plan-mode request — the realtime info record (SessionManager's
 * 直接执行 branch) OR the restart-path continuation user message; both carry
 * the machine-readable `plan_mode_declined` statusType. The transcript
 * renders it as the lightweight remnant divider, not a bubble. Match by the
 * statusType (works for live info events AND reload) — content is localized
 * copy and ids are generated, never a match key.
 */
export function isPlanModeExecuteRemnantMessage(message: {
  role: string
  statusType?: string
}): boolean {
  return message.statusType === 'plan_mode_declined'
}

export function PlanModeRequestPill({ request, onResolve }: PlanModeRequestPillProps) {
  const { t } = useTranslation()

  return (
    <div
      data-testid="plan-mode-request-pill"
      className="pointer-events-auto mb-1.5 flex justify-start animate-[chat-status-slide-up_250ms_ease-out] motion-reduce:animate-none"
    >
      <div
        className={cn(
          'inline-flex max-w-full flex-wrap items-center gap-2 rounded-full border border-border bg-surface',
          // craft-styles rule: only approved shadow tiers — the float uses the
          // composer-card tier (workbench pg-pill 的 4px/14px 归到 middle 档).
          'py-1 pl-3 pr-1.5 shadow-middle',
        )}
      >
        <Sparkles className="h-3.5 w-3.5 shrink-0 text-info" aria-hidden="true" />
        <span
          data-testid="plan-mode-request-pill-copy"
          className="min-w-0 whitespace-nowrap text-[12px] font-medium text-foreground/90"
        >
          {t('plan.request.pillTitle')}
        </span>
        <button
          type="button"
          data-testid="plan-mode-request-pill-enter"
          onClick={() => onResolve('enter')}
          className={cn(
            'inline-flex h-[22px] shrink-0 items-center rounded-full bg-foreground px-2.5',
            'text-[11.5px] font-medium text-background',
            'transition-colors hover:bg-foreground/85 focus-visible:outline focus-visible:outline-1 focus-visible:outline-accent',
          )}
        >
          {t('plan.request.pillEnter')}
        </button>
        <button
          type="button"
          data-testid="plan-mode-request-pill-execute"
          onClick={() => onResolve('execute')}
          className={cn(
            'inline-flex h-[22px] shrink-0 items-center rounded-full px-2.5',
            'text-[11.5px] font-medium text-muted-foreground',
            'border border-border transition-colors hover:text-foreground',
            'focus-visible:outline focus-visible:outline-1 focus-visible:outline-accent',
          )}
        >
          {t('plan.request.pillExecute')}
        </button>
      </div>
    </div>
  )
}
