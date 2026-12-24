/**
 * POO-468 — the in-app 轻提示 (N6-A) toast.
 *
 * Shown while a Polo window HAS focus for 等你处理／没跑成 events the user is
 * not watching (N5-B: 做完了 only updates the badge — the main process never
 * even pushes a nudge for it). Copy is composed in the main process
 * (Q9B: line 1 = what happened, the toast's second line = 「项目 · 对话」);
 * 「去看看」 deep links to the conversation — straight to the event's message
 * when the payload carries one (same focusMessage contract as the bell row).
 *
 * Candidate pitfall (README): sonner 2.x `toast.custom` takes a FUNCTION
 * `(t) => ReactNode` — passing JSX throws `e is not a function`. Duration
 * follows the existing toast convention (5000 ms).
 *
 * PERF (POO-467/468 首屏闭包预算闸): this module is LAZY — reached only
 * through the dynamic `import()` in hooks/useNotificationNudge.ts when the
 * first nudge arrives. The subscription hook moved there precisely so this
 * file's sonner/lucide imports stay off the first-screen static closure.
 */
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { CircleAlert, ShieldAlert } from 'lucide-react'
import type { NotificationNudgePayload } from '../../../shared/types'
import { sessionMetaMapAtom } from '@/atoms/sessions'
import { getSessionTitle } from '@/utils/session'
import { useAtomValue } from 'jotai'
import { cn } from '@/lib/utils'

/** Matches the repo's existing toast duration convention. */
const NUDGE_DURATION_MS = 5000

/** One toast id per conversation+event — a repeat of the SAME event replaces
 *  its predecessor instead of stacking (一个对话只占一条). POO-499: automation
 *  facts dedupe per TASK (their sessionId is empty). */
function nudgeToastId(payload: NotificationNudgePayload): string {
  if (payload.automationId) return `notification-nudge-task-${payload.automationId}-${payload.kind}`
  return `notification-nudge-${payload.sessionId}-${payload.messageId ?? payload.kind}`
}

export function NotificationNudgeToast({
  payload,
  onOpen,
  onClose,
}: {
  payload: NotificationNudgePayload
  onOpen: () => void
  onClose: () => void
}) {
  const { t } = useTranslation()
  const sessionMetaMap = useAtomValue(sessionMetaMapAtom)

  const sessionName = getSessionTitle(
    sessionMetaMap.get(payload.sessionId) ?? { name: payload.sessionName, preview: undefined },
  )
  // N1: line 2 is 「项目 · 对话」 — title is the project name when the
  // registry had one (the main process already fell back to the session name
  // when it did not). Without a distinguishable conversation name, show one
  // label only. POO-499: an automation fact has no conversation — line 2 is
  // the task title itself (「自动任务：{{name}}」).
  const line2 = payload.automationId
    ? payload.title
    : payload.title && sessionName && payload.title !== sessionName
      ? `${payload.title} · ${sessionName}`
      : (payload.title || sessionName)

  return (
    <div
      data-testid="notification-nudge"
      data-session-id={payload.sessionId}
      data-kind={payload.kind}
      className="flex w-[360px] items-start gap-2.5 rounded-lg border border-border bg-surface px-3 py-2.5 shadow-tinted"
    >
      {payload.kind === 'failed'
        ? <CircleAlert className="mt-[1px] size-4 shrink-0 text-destructive" strokeWidth={1.7} />
        : <ShieldAlert className="mt-[1px] size-4 shrink-0 text-destructive" strokeWidth={1.7} />}
      <div className="min-w-0 flex-1">
        <div className="truncate text-[13px] leading-[18px] text-foreground">{payload.body}</div>
        {line2
          ? <div className="mt-0.5 truncate text-[12px] leading-[16px] text-muted-foreground">{line2}</div>
          : null}
      </div>
      <button
        type="button"
        data-testid="notification-nudge-open"
        onClick={onOpen}
        className={cn(
          'shrink-0 rounded-md bg-foreground px-2.5 py-1 text-[12px] leading-[18px] font-medium text-background',
          'outline-none transition-colors duration-150 hover:bg-foreground/90 active:bg-foreground/80',
          'focus-visible:ring-2 focus-visible:ring-ring',
        )}
      >
        {t('notifications.nudge.go')}
      </button>
      <button
        type="button"
        aria-label={t('notifications.nudge.dismiss')}
        onClick={onClose}
        className="shrink-0 rounded-md p-1 text-muted-foreground outline-none transition-colors duration-150 hover:bg-foreground/5 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      >
        <svg viewBox="0 0 16 16" className="size-3.5" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
          <path d="M4 4l8 8M12 4l-8 8" strokeLinecap="round" />
        </svg>
      </button>
    </div>
  )
}

/**
 * Surface ONE nudge payload as a sonner custom toast — the whole sonner
 * interaction extracted so the lazy import in hooks/useNotificationNudge.ts
 * can deliver a payload with a single call. Contract unchanged from the
 * pre-split hook: the custom renderer MUST be a function (sonner 2.x — see
 * the header comment), the id dedupes per conversation+event (a repeat of the
 * SAME event replaces, not stacks), 去看看 dismisses and deep links with
 * (sessionId, messageId), duration 5000 ms.
 */
export function showNotificationNudgeToast(
  payload: NotificationNudgePayload,
  onOpenSession: (sessionId: string, messageId?: string) => void,
): void {
  toast.custom(
    // MUST be a function (sonner 2.x) — see the header comment.
    (t) => (
      <NotificationNudgeToast
        payload={payload}
        onOpen={() => {
          toast.dismiss(t)
          // POO-499: an automation fact opens THAT task's detail page through
          // the PA-UI pathway (AppShell listens for this window event). A
          // conversation event keeps the session deep link (unchanged path).
          if (payload.automationId) {
            window.dispatchEvent(new CustomEvent('poloai:open-project-automation', {
              detail: { automationId: payload.automationId },
            }))
            return
          }
          onOpenSession(payload.sessionId, payload.messageId)
        }}
        onClose={() => toast.dismiss(t)}
      />
    ),
    { id: nudgeToastId(payload), duration: NUDGE_DURATION_MS },
  )
}
