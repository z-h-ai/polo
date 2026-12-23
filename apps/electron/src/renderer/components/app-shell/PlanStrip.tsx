/**
 * POO-481 U6 Plan strip — the read-only task-list (plan) bar above the chat
 * input, in the GoalStrip slot. One collapsed line: accent target icon, the
 * current step's copy, the step count, and ONE status badge; the paused /
 * active-fallback states add the single 继续 action (planResume RPC, fired
 * without awaiting — the plan_projection event stream owns the state).
 *
 * Rendering follows the locked U6 condition table (first match wins):
 *   1. no list / terminal status (completed, superseded) / remaining = 0 /
 *      status stopped                     → render nothing
 *   2. a live (non-terminal) goal record → render nothing (GoalStrip owns the slot)
 *   3. status paused                     → step + chat.plan.stepCount +
 *                                          chat.plan.pausedRemaining(remaining) + goal.resume
 *                                          — even while isProcessing (U6 review,
 *                                          plan-owner ruling: a paused list is
 *                                          never being worked on)
 *   4. isProcessing                      → chat.plan.doing(step) + goal.statusRunning
 *   5. an awaiting item                  → chat.plan.awaitingStep(first awaiting
 *                                          item) + goal.statusAwaitingUser
 *   6. idle + active (fallback)          → same as paused
 *
 * Narrow windows: the label truncates (`min-w-0 truncate`), the count and
 * badge never shrink (`shrink-0`), and the row never wraps
 * (`whitespace-nowrap`). Pure projection of the server-owned projection —
 * no state synthesis, no i18n at module level.
 */
import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { cn } from '@/lib/utils'
import { Target } from 'lucide-react'
import type { GoalRecord, PlanItem, PlanRecord } from '@polo-ai/shared/protocol'
import { isGoalTerminal, isPlanTerminal } from '@polo-ai/shared/protocol'
import { GOAL_BADGE_META } from './goal-status'

export interface PlanStripProps {
  /** The session's authoritative plan record — `null` renders nothing. */
  plan: PlanRecord | null
  /** The session's goal record; a live (non-terminal) goal yields the slot. */
  goal?: GoalRecord | null
  /** The session's processing flag (composer zone's inputProps.isProcessing). */
  isProcessing?: boolean
  /** Fires the planResume session command — fire-and-forget, never awaited for state. */
  onResume?: () => void
}

/**
 * The strip's current step: first in_progress, else first awaiting, else
 * first pending (plan §9). `remaining` counts the non-completed items.
 */
export function planCurrentStep(items: readonly PlanItem[]): {
  current: PlanItem | undefined
  currentIndex: number
  remaining: number
  hasAwaiting: boolean
} {
  const current =
    items.find(item => item.status === 'in_progress')
    ?? items.find(item => item.status === 'awaiting_confirmation')
    ?? items.find(item => item.status === 'pending')
  return {
    current,
    currentIndex: current ? items.indexOf(current) + 1 : 0,
    remaining: items.filter(item => item.status !== 'completed').length,
    hasAwaiting: items.some(item => item.status === 'awaiting_confirmation'),
  }
}

/** One resolved strip row: everything the JSX needs, already localized. */
interface PlanStripView {
  label: string
  showCount: boolean
  currentIndex: number
  total: number
  badge: {
    label: string
    className: string
    hintKey?: string
  }
  withResume: boolean
}

export function PlanStrip({ plan, goal, isProcessing = false, onResume }: PlanStripProps) {
  const { t } = useTranslation()

  const view = React.useMemo<PlanStripView | null>(() => {
    if (!plan) return null
    // 1a. no live list (also covers `plan: null` projections)
    if (isPlanTerminal(plan.status)) return null
    const { current, currentIndex, remaining, hasAwaiting } = planCurrentStep(plan.items)
    // 1b. everything done, or the user's Stop keeps the list shelved
    if (remaining === 0) return null
    if (plan.status === 'stopped') return null
    // 2. a live goal owns this slot until its record ends
    if (goal && !isGoalTerminal(goal.status)) return null

    // 3/6. paused, and the active fallback (idle + still-active list reads as
    // paused — the resume affordance is the honest recovery path either way).
    // Paused wins over isProcessing: a paused list is NEVER being worked on,
    // whatever unrelated message the user sends meanwhile (U6 review,
    // plan-owner ruling). A resume turn is unaffected — planResume flips the
    // record to active BEFORE the send, so that turn still hits the doing row.
    const pausedView: PlanStripView = {
      label: current?.content ?? plan.objective,
      showCount: true,
      currentIndex,
      total: plan.items.length,
      badge: {
        label: t('chat.plan.pausedRemaining', { count: remaining }),
        className: GOAL_BADGE_META.paused.className,
      },
      withResume: true,
    }
    if (plan.status === 'paused') return pausedView
    if (isProcessing) {
      // 4. running — the worker is executing the current step
      const step = current?.activeForm ?? current?.content ?? ''
      return {
        label: t('chat.plan.doing', { step }),
        showCount: true,
        currentIndex,
        total: plan.items.length,
        badge: {
          label: t(GOAL_BADGE_META.running.labelKey),
          className: GOAL_BADGE_META.running.className,
        },
        withResume: false,
      }
    }
    if (hasAwaiting) {
      // 5. waiting on the user — the FIRST awaiting item carries the copy, so
      // an in_progress item upstream can't swallow the row into the paused
      // branch (P2: in_progress + awaiting coexisting is an awaiting edge
      // state, not a paused one).
      const awaitingItem = plan.items.find(item => item.status === 'awaiting_confirmation')
      return {
        label: t('chat.plan.awaitingStep', { step: awaitingItem?.content ?? '' }),
        showCount: false,
        currentIndex: awaitingItem ? plan.items.indexOf(awaitingItem) + 1 : 0,
        total: plan.items.length,
        badge: {
          label: t(GOAL_BADGE_META['awaiting-user'].labelKey),
          className: GOAL_BADGE_META['awaiting-user'].className,
          hintKey: GOAL_BADGE_META['awaiting-user'].hintKey,
        },
        withResume: false,
      }
    }
    // 6. idle + still-active fallback
    return pausedView
  }, [plan, goal, isProcessing, t])

  // view is derived from plan, so both guards agree; the explicit plan check
  // narrows the prop for the JSX below without a non-null assertion.
  if (!view || !plan) return null

  return (
    <div
      data-testid="plan-strip"
      data-plan-status={plan.status}
      className={cn(
        'mb-1.5 overflow-hidden rounded-lg border border-foreground/10 bg-[color-mix(in_srgb,var(--background)_97%,var(--foreground)_3%)]',
        'animate-[chat-status-slide-up_250ms_ease-out] motion-reduce:animate-none',
      )}
    >
      <div className="flex items-center gap-1 whitespace-nowrap px-1.5 py-1">
        <div className="flex min-w-0 flex-1 items-center gap-1.5 py-1 pl-1 pr-1.5 text-left text-[14px]">
          <Target className="h-3.5 w-3.5 shrink-0 text-accent" />
          <span
            data-testid="plan-strip-label"
            className="min-w-0 flex-1 truncate font-medium text-foreground/90"
          >
            {view.label}
          </span>
          {view.showCount && (
            <span
              data-testid="plan-strip-count"
              className="shrink-0 tabular-nums text-muted-foreground"
            >
              {t('chat.plan.stepCount', { current: view.currentIndex, total: view.total })}
            </span>
          )}
          <span
            data-testid="plan-strip-status"
            title={view.badge.hintKey ? t(view.badge.hintKey) : undefined}
            className={cn(
              'shrink-0 rounded-full px-1.5 py-0.5 text-[14px] font-medium leading-none',
              view.badge.className,
            )}
          >
            {view.badge.label}
          </span>
        </div>
        {view.withResume && (
          <button
            type="button"
            data-testid="plan-strip-resume"
            onClick={onResume}
            className={cn(
              'shrink-0 rounded-md px-2 py-1 text-xs font-medium outline-none transition-colors',
              'text-foreground/70 hover:bg-foreground/5 focus-visible:ring-1 focus-visible:ring-accent/50',
            )}
          >
            {t('goal.resume')}
          </button>
        )}
      </div>
    </div>
  )
}
