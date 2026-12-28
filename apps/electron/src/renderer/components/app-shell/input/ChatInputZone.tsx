import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { cn } from '@/lib/utils'
import { CHAT_LAYOUT } from '@/config/layout'
import { flattenLabels, type LabelConfig } from '@polo-ai/shared/labels'
import { DEFAULT_PERMISSION_MODE, type PermissionMode } from '@polo-ai/shared/agent/modes'
import { isGoalTerminal } from '@polo-ai/shared/protocol'
import type { SessionStatus } from '@/config/session-status-config'
import type { BackgroundTask } from '../ActiveTasksBar'
import { ActiveOptionBadges, SessionInfoButton, StateBadge, resolveSessionStateBadge } from '../ActiveOptionBadges'
import { PlanModeChip } from './PlanModeChip'
import { PlanModeRequestPill } from './PlanModeRequestPill'
import { GoalStrip } from '../GoalStrip'
import { PlanStrip } from '../PlanStrip'
import { InputContainer } from './InputContainer'
import { InputErrorBoundary } from './InputErrorBoundary'
import { AlertTriangle } from 'lucide-react'
import { useAtomValue, useSetAtom } from 'jotai'
import { goalModeActiveAtomFamily, goalProjectionAtomFamily, planProjectionAtomFamily } from '../../../atoms/sessions'
import { useOptionalAppShellContext } from '../../../context/AppShellContext'

export interface ChatInputStatusBanner {
  variant: 'info' | 'destructive'
  message: string
  /** Journey #8: optional technical detail, rendered collapsed. */
  detail?: string
  /** POO-144: optional explicit action (e.g. retry sync) — user-triggered only */
  actionLabel?: string
  onAction?: () => void
  /** U2: optional second, lower-emphasis action (e.g. "I've recharged — recheck").
   * POO-177: this is now the manual billing refresh — while its read is in
   * flight it renders disabled with aria-busy and the short checking label. */
  secondaryActionLabel?: string
  onSecondaryAction?: () => void
  /** POO-177 QUOTA-02: the refresh read is in flight — disabled + aria-busy. */
  secondaryActionDisabled?: boolean
  secondaryActionBusy?: boolean
  /** Journey #8 (review F4): optional dismiss (e.g. discard preserved draft). */
  dismissLabel?: string
  onDismiss?: () => void
}

interface ChatInputZoneProps {
  compactMode?: boolean
  showOptionBadges?: boolean
  permissionMode?: PermissionMode
  onPermissionModeChange?: (mode: PermissionMode) => void
  /** POO-565/POO-567: the session plan overlay — the chip's gray 计划 face. */
  planMode?: boolean
  onPlanModeChange?: (value: boolean) => void
  /**
   * POO-567 (Q7-C): the model's pending plan-mode confirmation record —
   * renders the non-modal capsule above the input; absent = no capsule.
   */
  pendingPlanModeRequest?: { requestId: string; reason: string; createdAt: number }
  onResolvePlanModeRequest?: (action: 'enter' | 'execute') => void
  tasks?: BackgroundTask[]
  sessionId: string
  sessionFolderPath?: string
  onKillTask?: (taskId: string) => void
  onInsertMessage?: (text: string) => void
  sessionLabels?: string[]
  labels?: LabelConfig[]
  onLabelsChange?: (labels: string[]) => void
  sessionStatuses?: SessionStatus[]
  currentSessionStatus?: string
  onSessionStatusChange?: (stateId: string) => void
  statusBanner?: ChatInputStatusBanner | null
  className?: string
  inputProps: React.ComponentProps<typeof InputContainer>
}

// POO-421 B2 (rule 05): memoized with the DEFAULT shallow comparison so the
// composer zone is isolated from the per-delta re-renders of the conversation
// above it during pure text streaming. Callers pass a `useMemo`-stable
// `inputProps` (ChatDisplay) and stable callbacks; any genuinely changing
// prop still re-renders the zone. The unmemoised base stays exported for
// render-count tests.
export function ChatInputZoneBase({
  compactMode = false,
  showOptionBadges,
  // POO-363 规则 01: default to the shared default mode, not a hardcoded one.
  permissionMode = DEFAULT_PERMISSION_MODE,
  onPermissionModeChange,
  planMode = false,
  onPlanModeChange,
  pendingPlanModeRequest,
  onResolvePlanModeRequest,
  tasks = [],
  sessionId,
  sessionFolderPath,
  onKillTask,
  onInsertMessage,
  sessionLabels = [],
  labels = [],
  onLabelsChange,
  sessionStatuses = [],
  currentSessionStatus = 'todo',
  onSessionStatusChange,
  statusBanner,
  className,
  inputProps,
}: ChatInputZoneProps) {
  const { t } = useTranslation()
  const [autoOpenLabelId, setAutoOpenLabelId] = React.useState<string | null>(null)
  const shouldShowOptionBadges = showOptionBadges ?? !compactMode

  // POO-134: Goal strip rides above the option badges. The projection is
  // server-authoritative. Journey #5: the LAST record stays readable after
  // the goal completes/ends — the projection retains it (currentGoalId is
  // cleared, `goal` is kept), so the strip renders it read-only with its
  // verification receipt instead of vanishing; re-entering the session
  // restores the same projection.
  const goalProjection = useAtomValue(goalProjectionAtomFamily(sessionId))
  const goal = goalProjection?.goal ?? null
  const goalTerminal = !!goal && isGoalTerminal(goal.status)
  const goalModeArmed = useAtomValue(goalModeActiveAtomFamily(sessionId))
  const setGoalModeActive = useSetAtom(goalModeActiveAtomFamily(sessionId))
  const shell = useOptionalAppShellContext()
  const handleGoalCommand = React.useCallback((command: 'goalPause' | 'goalResume' | 'goalEnd') => {
    shell?.onGoalCommand?.(sessionId, command)
  }, [shell, sessionId])

  // POO-481 U6: the plan strip rides the SAME slot as the Goal strip. The
  // projection is server-authoritative (plan_projection events + the
  // sessions:planProjection hydration pull); the strip's own condition table
  // renders nothing for chat-only sessions (PLAN-UI-09 golden sample), when
  // a live goal owns the slot, or when the list is terminal/done/stopped.
  const planProjection = useAtomValue(planProjectionAtomFamily(sessionId))
  const planRecord = planProjection?.plan ?? null
  const handlePlanResume = React.useCallback(() => {
    // Fire-and-forget by contract — the planResume command settles only when
    // the resumed turn ends; the paused→running flip arrives as a
    // plan_projection event. The promise is NEVER awaited for state.
    shell?.onPlanResume?.(sessionId)
  }, [shell, sessionId])

  // FX3 (P2-3): a structured input (question card etc.) renders StructuredInput
  // instead of the toolbar — the toolbar slots would never show, and the badge
  // row must keep the permission mode / state / 「信息」 controls alive there.
  const isStructuredInput = Boolean(inputProps.structuredInput)
  // POO-221 D3 (desktop only): the permission-mode selector and session-state
  // badge move into the input toolbar's LEADING slot (after the attach button)
  // and 「信息」 into the TRAILING slot, so the badge row above the input only
  // carries tasks / labels. Compact keeps the badge row + drawer untouched.
  // Slot gating mirrors the badge row: none of this renders when the host
  // opted out (showOptionBadges=false), in compactMode, or when the container
  // renders a structured input that has no toolbar to host the slots.
  const showToolbarSlots = !compactMode && shouldShowOptionBadges && !isStructuredInput
  const toolbarState = resolveSessionStateBadge(currentSessionStatus, sessionStatuses)
  const toolbarLeadingSlot = showToolbarSlots ? (
    <>
      {/* POO-567 (Q1-A): the single three-state chip — 完全访问（紫）/
          计划（灰）/ 变更前确认（琥珀）— replaces the mode-only dropdown
          in the desktop composer toolbar. Shift+Tab keeps its own two-state
          overlay round trip (AppShell); clicking here opens the detail
          rows. */}
      <PlanModeChip
        variant="toolbar"
        permissionMode={permissionMode}
        planMode={planMode}
        onPermissionModeChange={onPermissionModeChange}
        onPlanModeChange={onPlanModeChange}
        goalModeActive={goalModeArmed || (!!goal && !goalTerminal)}
        goalRunning={!!goal && !goalTerminal}
        onGoalModeToggle={() => setGoalModeActive(v => !v)}
        onGoalEnd={() => handleGoalCommand('goalEnd')}
        sessionId={sessionId}
      />
      {toolbarState && (
        <StateBadge
          variant="toolbar"
          state={toolbarState}
          sessionStatuses={sessionStatuses}
          onSessionStatusChange={onSessionStatusChange}
          sessionId={sessionId}
        />
      )}
    </>
  ) : undefined
  const toolbarTrailingSlot = showToolbarSlots ? (
    <SessionInfoButton
      variant="toolbar"
      sessionId={sessionId}
      sessionFolderPath={sessionFolderPath}
    />
  ) : undefined

  const inputResetKey = `${sessionId}::${inputProps.structuredInput?.type === 'question'
    ? `question-${(inputProps.structuredInput.data as { requestId?: string }).requestId ?? 'unknown'}`
    : inputProps.structuredInput?.type ?? 'freeform'}`

  const handleClearDraft = React.useCallback(() => {
    inputProps.onInputChange?.('')
    inputProps.onAttachmentsChange?.([])
  }, [inputProps])

  const handleLabelAdd = React.useCallback((labelId: string) => {
    const current = sessionLabels || []
    if (current.includes(labelId)) return

    onLabelsChange?.([...current, labelId])

    const config = flattenLabels(labels || []).find(label => label.id === labelId)
    if (config?.valueType) {
      setAutoOpenLabelId(labelId)
    }
  }, [labels, onLabelsChange, sessionLabels])

  return (
    <div
      data-testid={compactMode ? 'chat-input-compact' : 'chat-input'}
      className={cn(
        CHAT_LAYOUT.maxWidth,
        'mx-auto w-full',
        compactMode ? 'mt-1 px-2 pb-3' : 'mt-0 px-3 @xs/panel:px-4 pb-3',
        className,
      )}
    >
      {goal && (
        <GoalStrip
          sessionId={sessionId}
          goal={goal}
          onPause={() => handleGoalCommand('goalPause')}
          onResume={() => handleGoalCommand('goalResume')}
          onOpenFile={shell?.onOpenFile}
          plan={planRecord}
        />
      )}
      <PlanStrip
        plan={planRecord}
        goal={goal}
        isProcessing={inputProps.isProcessing}
        onResume={handlePlanResume}
      />

      {shouldShowOptionBadges && (
        <ActiveOptionBadges
          // FX3 (P2-3): structured input replaces the toolbar slots, so the
          // badge row keeps its own mode/state/信息 controls (undefined =
          // default on). Compact keeps its drawer; plain desktop keeps the
          // toolbar slots (false).
          showModeAndState={compactMode || isStructuredInput ? undefined : false}
          permissionMode={permissionMode}
          onPermissionModeChange={onPermissionModeChange}
          planMode={planMode}
          onPlanModeChange={onPlanModeChange}
          goalModeActive={goalModeArmed || (!!goal && !goalTerminal)}
          goalRunning={!!goal && !goalTerminal}
          onGoalModeToggle={() => setGoalModeActive(v => !v)}
          onGoalEnd={() => handleGoalCommand('goalEnd')}
          tasks={tasks}
          sessionId={sessionId}
          sessionFolderPath={sessionFolderPath}
          onKillTask={onKillTask}
          onInsertMessage={onInsertMessage ?? inputProps.onInputChange}
          sessionLabels={sessionLabels}
          labels={labels}
          onLabelsChange={onLabelsChange}
          onRemoveLabel={(labelId) => {
            const next = (sessionLabels || []).filter(entry => entry !== labelId && !entry.startsWith(`${labelId}::`))
            onLabelsChange?.(next)
          }}
          autoOpenLabelId={autoOpenLabelId}
          onAutoOpenConsumed={() => setAutoOpenLabelId(null)}
          sessionStatuses={sessionStatuses}
          currentSessionStatus={currentSessionStatus}
          onSessionStatusChange={onSessionStatusChange}
        />
      )}

      {statusBanner && (
        <div
          className={cn(
            'mb-1.5 flex items-start gap-2 rounded-lg px-3 py-2 text-[14px] leading-5 animate-[chat-status-slide-up_250ms_ease-out]',
            statusBanner.variant === 'info'
              ? 'bg-info/10 text-info'
              : 'bg-destructive/10 text-destructive',
          )}
          role="status"
          data-testid="chat-status-banner"
          data-banner-variant={statusBanner.variant}
        >
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <div className="min-w-0 flex-1">
            {/* D3 复审小尾巴：info 变体正文文字 text-info-text；容器色留给图标，
            destructive 变体不动。 */}
            <span className={statusBanner.variant === 'info' ? 'text-info-text' : undefined}>{statusBanner.message}</span>
            {statusBanner.detail && (
              <details data-testid="chat-status-banner-detail" className="mt-1">
                <summary className="cursor-pointer select-none text-[14px] opacity-70 transition-opacity hover:opacity-100">
                  {t('chat.sendFailed.detailSummary')}
                </summary>
                <div className="mt-1 max-h-24 overflow-y-auto break-words font-mono text-[14px] leading-4 opacity-70">
                  {statusBanner.detail}
                </div>
              </details>
            )}
          </div>
          {statusBanner.actionLabel && statusBanner.onAction && (
            <button
              type="button"
              data-testid="chat-status-banner-action"
              className="ml-auto shrink-0 rounded-md text-[14px] font-medium underline underline-offset-2 transition-opacity hover:opacity-80"
              onClick={statusBanner.onAction}
            >
              {statusBanner.actionLabel}
            </button>
          )}
          {statusBanner.secondaryActionLabel && statusBanner.onSecondaryAction && (
            <button
              type="button"
              data-testid="chat-status-banner-secondary-action"
              className={cn(
                'shrink-0 rounded-md text-[14px] font-medium underline underline-offset-2 transition-opacity hover:opacity-80',
                'disabled:cursor-default disabled:opacity-60 disabled:hover:opacity-60',
                statusBanner.actionLabel && statusBanner.onAction ? '' : 'ml-auto',
              )}
              onClick={statusBanner.onSecondaryAction}
              disabled={statusBanner.secondaryActionDisabled}
              aria-busy={statusBanner.secondaryActionBusy || undefined}
            >
              {/* POO-177 QUOTA-02: in flight, the action label collapses to
                  the short checking copy — no second button, no explainer. */}
              {statusBanner.secondaryActionBusy ? t('common.checking') : statusBanner.secondaryActionLabel}
            </button>
          )}
          {statusBanner.dismissLabel && statusBanner.onDismiss && (
            <button
              type="button"
              data-testid="chat-status-banner-dismiss"
              className={cn(
                'shrink-0 rounded-md text-[14px] font-medium underline underline-offset-2 transition-opacity hover:opacity-80',
                statusBanner.actionLabel && statusBanner.onAction ? '' : 'ml-auto',
              )}
              onClick={statusBanner.onDismiss}
            >
              {statusBanner.dismissLabel}
            </button>
          )}
        </div>
      )}

      {/* POO-567 (Q7-C → review P2-2): the model's plan-mode confirmation
          capsule floats ABOVE the composer — non-modal, dismissible by either
          button or by sending a message (the server treats the message as
          feedback). Absolute over the composer (the composer-card float
          language: bottom-full + z-20), so it no longer shifts the layout;
          role="status" makes screen readers announce the pending ask. The
          relative anchor exists ONLY while a capsule is up — a plain session's
          DOM stays byte-identical (PLAN-UI-09 golden). */}
      {(() => {
        const composer = (
          <InputErrorBoundary
            sessionId={sessionId}
            resetKey={inputResetKey}
            onClearDraft={handleClearDraft}
          >
            <InputContainer
              {...inputProps}
              compactMode={compactMode}
              permissionMode={permissionMode}
              onPermissionModeChange={onPermissionModeChange}
              labels={labels}
              sessionLabels={sessionLabels}
              onLabelAdd={handleLabelAdd}
              sessionFolderPath={sessionFolderPath}
              sessionId={sessionId}
              currentSessionStatus={currentSessionStatus}
              toolbarLeadingSlot={toolbarLeadingSlot}
              toolbarTrailingSlot={toolbarTrailingSlot}
            />
          </InputErrorBoundary>
        )
        if (!pendingPlanModeRequest) return composer
        return (
          <div className="relative">
            <div
              role="status"
              data-testid="plan-mode-request-float"
              className="pointer-events-none absolute bottom-full left-0 right-0 z-20"
            >
              <PlanModeRequestPill
                request={pendingPlanModeRequest}
                onResolve={(action) => onResolvePlanModeRequest?.(action)}
              />
            </div>
            {composer}
          </div>
        )
      })()}
    </div>
  )
}

export const ChatInputZone = React.memo(ChatInputZoneBase)
ChatInputZone.displayName = 'ChatInputZone'
