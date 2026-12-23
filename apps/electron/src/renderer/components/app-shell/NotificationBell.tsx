/**
 * POO-467 — the redesigned bell: badge + panel (B2/B3).
 *
 * The badge answers one question — 「AI 那边有事吗？需要我吗？」 — with the
 * count of 未看新动态＋等你处理 (running tasks do NOT count) and turns RED
 * while a session waits on the user (spec rule 1/N4). The panel lists four
 * groups: 等你处理 → 新动态 (没跑成在前) → 正在进行 → 看过的.
 *
 * POO-467/468 first-screen budget fix: only the bell BUTTON and its count
 * badge (the part the first screen actually renders) stay on the static
 * import path; the panel body and its open-scoped hooks/observer moved to
 * NotificationPanel.tsx and load through a dynamic `import()` on the FIRST
 * open (POO-414 R6 closure budget). The chunk is local, so the panel pops in
 * well under a frame on the first open and synchronously afterwards. The
 * open semantics stay CONTROLLED (candidate pitfall #2): a row click closes
 * the panel through `setOpen(false)` — Radix's trigger ignores a
 * programmatic click once a real pointer opened it — and the panel body
 * still mounts inside the layer Radix mounts/unmounts per open, so the
 * 「看到就算看过」 observer keeps its open-scoped lifetime.
 */
import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Bell } from 'lucide-react'
import { DropdownMenu, DropdownMenuTrigger } from '@/components/ui/styled-dropdown'
import { WorkbenchMenuContent } from '@/components/ui/workbench-controls'
import { cn } from '@/lib/utils'
import { useNotificationCenter } from '@/hooks/useNotificationCenter'
import type { NotificationCenterItem } from '@polo-ai/shared/protocol'
import type { NotificationPanelBodyProps } from './NotificationPanel'

/** The lazy panel body (NotificationPanel.tsx) — loaded on the first open. */
type NotificationPanelBodyComponent = React.ComponentType<NotificationPanelBodyProps>

const badgeText = (count: number) => (count > 99 ? '99+' : String(count))

/** The trigger badge: neutral count pill; red (with the count) while 等你处理. */
function NotificationBadge({ count, needs }: { count: number; needs: boolean }) {
  if (count === 0) return null
  return (
    <span
      data-testid="topbar-notifications-badge"
      className={cn(
        'absolute right-[-2px] top-[-2px] flex h-[14px] min-w-[14px] items-center justify-center rounded-full px-[3px] text-[10px] leading-none font-semibold',
        needs ? 'bg-destructive text-white' : 'bg-foreground text-background',
      )}
    >
      {badgeText(count)}
    </span>
  )
}

interface NotificationBellProps {
  /** Row click / 去: switch to that conversation (and focus the event). */
  onOpenSession: (item: NotificationCenterItem) => void
  /** 停止 on a running row (the existing cancel command). */
  onStopSession: (item: NotificationCenterItem) => void
  /** POO-467 (M4 review): the conversation's project display name (N1
   *  「项目 · 对话」); unresolved projects show the name alone. */
  resolveProjectName?: (projectId?: string) => string | null | undefined
}

export function NotificationBell({ onOpenSession, onStopSession, resolveProjectName }: NotificationBellProps) {
  const { t } = useTranslation()
  const { data, badgeCount, hasNeeds, markSeen } = useNotificationCenter()
  // CONTROLLED open (candidate pitfall #2): row clicks collapse the panel
  // through setOpen(false) — Radix ignores programmatic trigger clicks.
  const [open, setOpen] = React.useState(false)
  // The lazy panel body: null until the first open's dynamic import lands,
  // then kept for the bar's lifetime (repeat opens render it synchronously).
  const [PanelBody, setPanelBody] = React.useState<NotificationPanelBodyComponent | null>(null)
  const panelLoadStartedRef = React.useRef(false)
  const loadPanelBody = React.useCallback(() => {
    if (panelLoadStartedRef.current) return
    panelLoadStartedRef.current = true
    void import('./NotificationPanel')
      .then((module) => { setPanelBody(() => module.NotificationPanelBody) })
      .catch((error: unknown) => {
        // Retry on the next open; a failed load must surface, not vanish.
        panelLoadStartedRef.current = false
        console.error('Loading the notification panel failed:', error)
      })
  }, [])
  const handleOpenChange = React.useCallback((nextOpen: boolean) => {
    if (nextOpen) loadPanelBody()
    setOpen(nextOpen)
  }, [loadPanelBody])

  return (
    <DropdownMenu open={open} onOpenChange={handleOpenChange}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          data-testid="topbar-notifications"
          aria-label={t('topbar.notifications.label')}
          className="titlebar-no-drag relative grid size-[32px] place-items-center rounded-lg text-foreground/50 outline-none hover:bg-foreground/5 client-material-fg-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring client-material-fg-muted"
        >
          <Bell className="size-4" strokeWidth={1.7} />
          <NotificationBadge count={badgeCount} needs={hasNeeds} />
        </button>
      </DropdownMenuTrigger>
      {/* The panel renders only once its lazy chunk is in — before that the
          open state simply shows nothing for the (<200 ms local) load. */}
      {PanelBody !== null ? (
        <WorkbenchMenuContent
          data-testid="topbar-notifications-panel"
          align="end"
          minWidth="min-w-0"
          className="w-[min(400px,calc(100vw-24px))] gap-0 whitespace-normal p-0"
        >
          <PanelBody
            needs={data.needs}
            fresh={data.fresh}
            seen={data.seen}
            markSeen={markSeen}
            onOpenSession={onOpenSession}
            onStopSession={onStopSession}
            onDismiss={() => setOpen(false)}
            resolveProjectName={resolveProjectName}
          />
        </WorkbenchMenuContent>
      ) : null}
    </DropdownMenu>
  )
}
