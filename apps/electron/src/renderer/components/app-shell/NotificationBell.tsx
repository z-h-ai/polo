/**
 * POO-467 — the redesigned bell: badge + panel (B2/B3).
 *
 * The badge answers one question — 「AI 那边有事吗？需要我吗？」 — with the
 * count of 未看新动态＋等你处理 (running tasks do NOT count) and turns RED
 * while a session waits on the user (spec rule 1/N4). The panel lists four
 * groups: 等你处理 → 新动态 (没跑成在前) → 正在进行 → 看过的.
 *
 * The「看到就算看过」rule (K3/K4-A): a fresh row that stays at least half on
 * screen for ~1 s counts as seen — the number drops at once, the row DIMS IN
 * PLACE (it must not jump away while the user is looking at it), and on the
 * NEXT open it sits in the「看过的」group. Two candidate pitfalls are baked in:
 * - The per-open state (which rows were already seen when the panel opened)
 *   and the IntersectionObserver live in `NotificationPanelBody` — the layer
 *   Radix mounts/unmounts per open (the outer dropdown stays mounted for the
 *   TopBar's lifetime; a snapshot in the outer layer would only ever be
 *   computed on first mount).
 * - The dropdown open state is CONTROLLED: Radix's trigger ignores a
 *   programmatic click once a real pointer opened it, so a row click closes
 *   the panel through `setOpen(false)` — never by re-clicking the trigger.
 *
 * Every row keeps ONE slot at its top-right: the time at rest, the row's own
 * action on hover (去 / 停止) — no layout shift (V1-B/V2-A). No per-row ✓
 * (W2-A); the only read affordance is the header's 全部已读, shown only while
 * unseen fresh rows exist. Visual vocabulary is the production one
 * (WorkbenchMenuContent, lucide, the workbench token classes).
 */
import * as React from 'react'
import { useTranslation } from 'react-i18next'
import {
  ArrowRight,
  Bell,
  CheckCircle2,
  CircleAlert,
  KeyRound,
  Loader2,
  MessageCircleQuestionMark,
  ShieldAlert,
  Square,
} from 'lucide-react'
import { DropdownMenu, DropdownMenuTrigger } from '@/components/ui/styled-dropdown'
import { WorkbenchMenuContent } from '@/components/ui/workbench-controls'
import { cn } from '@/lib/utils'
import { formatHomeRelativeTime } from '@/lib/relative-time'
import { useNotificationCenter } from '@/hooks/useNotificationCenter'
import type { NotificationCenterItem } from '@polo-ai/shared/protocol'

/** 「看到就算看过」: on-screen (≥ half) for this long ⇒ seen. */
const SEEN_WATCHER_DELAY_MS = 1000
/** 停止 click shows 「已停止」 until the mirror catches up (min feedback). */
const STOP_FEEDBACK_MS = 1200

const KIND_ICONS = {
  permission: ShieldAlert,
  question: MessageCircleQuestionMark,
  credential: KeyRound,
  done: CheckCircle2,
  failed: CircleAlert,
  running: Loader2,
} as const

const NEEDS_KINDS: ReadonlySet<NotificationCenterItem['kind']> = new Set(['permission', 'question', 'credential'])
const FRESH_KINDS: ReadonlySet<NotificationCenterItem['kind']> = new Set(['done', 'failed'])

/** 新动态 display order: 没跑成排在做完了前面, newest first within a kind. */
function freshOrder(fresh: NotificationCenterItem[]): NotificationCenterItem[] {
  return [...fresh].sort((a, b) => {
    const rankA = a.kind === 'failed' ? 0 : 1
    const rankB = b.kind === 'failed' ? 0 : 1
    return rankA - rankB || b.at - a.at
  })
}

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

const ACTION_BASE = 'inline-grid place-items-center rounded-md outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring'
const ACTION_GHOST = cn(
  ACTION_BASE,
  'size-6 text-foreground/60 hover:bg-foreground/[0.08] hover:text-foreground active:bg-foreground/[0.14]',
)
/** The single top-right slot: the time at rest, the action on hover. */
const ACTION_SLOT = 'absolute top-[5px] right-[6px] transition-opacity duration-150'
const TIME_CLASS = 'text-[12px] leading-[18px] text-muted-foreground tabular-nums'

/** POO-467 (B3 review): a row's identity is (sessionId, messageId) — the
 *  ledger keeps OLD seen events of a conversation whose NEW event is back as
 *  fresh/needs; matching by sessionId alone mistook the new event for seen. */
function rowKey(item: NotificationCenterItem): string {
  return `${item.sessionId}\n${item.messageId ?? ''}`
}

function kindTone(kind: NotificationCenterItem['kind']): string {
  if (kind === 'failed') return 'text-destructive'
  if (kind === 'done') return 'text-success'
  if (kind === 'running') return 'text-muted-foreground'
  return 'text-destructive' // permission / question / credential (等你处理, red icon — N2)
}

interface NotificationRowProps {
  item: NotificationCenterItem
  group: 'needs' | 'fresh' | 'running' | 'seen'
  seen?: boolean
  /** Fresh rows report their element so the panel can watch「看到就算看过」. */
  watch?: (element: HTMLDivElement | null) => void
  stopping?: boolean
  /** POO-467 (M4 review): resolves the conversation's project display name
   *  (N1 line 1 = 「项目 · 对话」); misses fall back to the name alone. */
  resolveProjectName?: (projectId?: string) => string | null | undefined
  onOpen: (item: NotificationCenterItem) => void
  onStop?: (item: NotificationCenterItem) => void
}

function NotificationRow({ item, group, seen = false, watch, stopping = false, resolveProjectName, onOpen, onStop }: NotificationRowProps) {
  const { t } = useTranslation()
  const isNeeds = NEEDS_KINDS.has(item.kind)
  const isRunning = item.kind === 'running'
  const Icon = KIND_ICONS[item.kind]
  const dim = seen
  // W2-A: needs/fresh rows offer 去; running rows offer 停止 — no ✓ anywhere.
  const wantsAction = isNeeds || FRESH_KINDS.has(item.kind) || (isRunning && !stopping && !!onStop)
  const time = (
    <span className={cn(TIME_CLASS, dim && 'opacity-60')}>
      {item.at > 0 ? formatHomeRelativeTime(item.at, Date.now(), t) : ''}
    </span>
  )
  // N1: line 1 is 「项目 · 对话」 — the project name rides the session's own
  // attribution; without one (or one we cannot resolve) the name shows alone.
  const projectName = item.projectId ? resolveProjectName?.(item.projectId) : undefined
  const rowTitle = projectName
    ? `${projectName} · ${item.title || item.sessionId}`
    : (item.title || item.sessionId)

  return (
    <div
      ref={watch}
      role="button"
      tabIndex={0}
      data-testid="topbar-notification-row"
      data-session-id={item.sessionId}
      data-kind={item.kind}
      data-group={group}
      data-seen={seen ? '1' : undefined}
      onClick={() => onOpen(item)}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onOpen(item)
        }
      }}
      className={cn(
        'group relative grid grid-cols-[auto_1fr_auto] items-start gap-x-2.5 gap-y-0.5 rounded-md px-3 py-2 outline-none select-none transition-colors duration-150',
        !stopping && 'cursor-pointer hover:bg-foreground/[0.05] focus-visible:bg-foreground/[0.05] active:bg-foreground/[0.09]',
        stopping && 'cursor-default',
      )}
    >
      {isNeeds ? <span className="absolute inset-y-0 left-0 w-[2px] rounded-xs bg-destructive" /> : null}
      <Icon
        className={cn(
          'col-start-1 row-span-2 row-start-1 mt-[2px] size-4 shrink-0',
          kindTone(item.kind),
          isRunning && !stopping && 'animate-spin',
          stopping && 'size-3 fill-current text-muted-foreground',
          dim && 'opacity-55',
        )}
        strokeWidth={stopping ? 0 : 1.7}
      />
      {/* line 1: 项目 · 对话 (N1) */}
      <span className={cn('col-start-2 row-start-1 min-w-0 truncate text-[12px] leading-[18px] text-muted-foreground', dim && 'opacity-60')}>
        {rowTitle}
      </span>
      {/* the single top-right slot: the time at rest, the row's action on hover */}
      {wantsAction ? (
        <>
          <span className="col-start-3 row-start-1 justify-self-end transition-opacity duration-150 group-hover:opacity-0 group-focus-within:opacity-0">
            {time}
          </span>
          <span className={cn(ACTION_SLOT, 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100')}>
            {isRunning ? (
              <button
                type="button"
                data-testid="topbar-notification-stop"
                aria-label={t('topbar.notifications.stop')}
                title={t('topbar.notifications.stop')}
                onClick={(event) => {
                  event.stopPropagation()
                  onStop?.(item)
                }}
                className={ACTION_GHOST}
              >
                <Square className="size-[9px] fill-current" strokeWidth={0} />
              </button>
            ) : (
              <button
                type="button"
                data-testid="topbar-notification-go"
                aria-label={isNeeds ? t('topbar.notifications.goNeeds') : t('topbar.notifications.goFresh')}
                title={isNeeds ? t('topbar.notifications.goNeeds') : t('topbar.notifications.goFresh')}
                onClick={(event) => {
                  event.stopPropagation()
                  onOpen(item)
                }}
                className={ACTION_GHOST}
              >
                <ArrowRight className="size-3.5" strokeWidth={2} />
              </button>
            )}
          </span>
        </>
      ) : (
        <span className={cn('col-start-3 row-start-1 justify-self-end', dim && 'opacity-60')}>{time}</span>
      )}
      {/* line 2: WHAT happened (N1-B wide panel). POO-467 (n2 review): a done
          event with no text result renders NO second line instead of an
          empty slot. */}
      {stopping || item.summary ? (
        <span className={cn(
          'col-start-2 row-start-2 col-span-2 min-w-0 truncate text-[14px] leading-[20px]',
          dim ? 'text-muted-foreground' : 'text-foreground',
        )}>
          {stopping ? <span className="text-muted-foreground">{t('topbar.notifications.stoppingLabel')}</span> : item.summary}
        </span>
      ) : null}
    </div>
  )
}

function GroupTitle({ label, count }: { label: string; count: number | null }) {
  return (
    <div className="flex items-center gap-1.5 px-3 pt-2.5 pb-1">
      <span className="text-[12px] leading-[18px] font-medium text-muted-foreground">{label}</span>
      {count ? (
        <span className="rounded-full bg-foreground/[0.06] px-1.5 text-[11px] leading-[16px] text-muted-foreground tabular-nums">
          {count}
        </span>
      ) : null}
    </div>
  )
}

const GroupRule = () => <div className="mx-1 my-1.5 h-px bg-foreground/10" />

interface SeenWatcher {
  observe: (element: Element) => void
  dispose: () => void
}

/** 「看到就算看过」: one IntersectionObserver per open panel; a fresh row at
 *  least half on screen for ~1 s is marked seen (badge drops at once; the row
 *  stays, dimming in place). Scrolling away before the deadline cancels.
 *  Capability-gated: hosts without IntersectionObserver (old webviews, test
 *  DOMs) just skip the eye rule — rows stay until clicked. */
function makeSeenWatcher(markSeen: (sessionIds: string[]) => void): SeenWatcher | null {
  if (typeof IntersectionObserver !== 'function') return null
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const sessionId = entry.target.getAttribute('data-session-id') ?? ''
        if (!sessionId) continue
        if (entry.isIntersecting && entry.intersectionRatio >= 0.5) {
          if (timers.has(sessionId)) continue
          timers.set(
            sessionId,
            setTimeout(() => {
              timers.delete(sessionId)
              markSeen([sessionId])
            }, SEEN_WATCHER_DELAY_MS),
          )
        } else {
          const timer = timers.get(sessionId)
          if (timer !== undefined) {
            clearTimeout(timer)
            timers.delete(sessionId)
          }
        }
      }
    },
    { threshold: [0, 0.5, 1] },
  )
  return {
    observe: (element) => observer.observe(element),
    dispose: () => {
      timers.forEach((timer) => clearTimeout(timer))
      observer.disconnect()
    },
  }
}

interface NotificationPanelBodyProps {
  needs: NotificationCenterItem[]
  fresh: NotificationCenterItem[]
  running: NotificationCenterItem[]
  seen: NotificationCenterItem[]
  markSeen: (sessionIds: string[]) => void
  onOpenSession: (item: NotificationCenterItem) => void
  onStopSession: (item: NotificationCenterItem) => void
  onDismiss: () => void
  resolveProjectName?: (projectId?: string) => string | null | undefined
}

/** The per-open layer: Radix mounts this (inside the portalled menu content)
 *  fresh on EVERY open, so the seen-at-open snapshot and the seen watcher
 *  have open-scoped lifetimes — the candidate's pitfall #1, fixed by
 *  construction. Rows seen while open dim IN PLACE; they join 「看过的」 on
 *  the next open. POO-467 (B3 review): every「already seen」decision matches
 *  on (sessionId, messageId) — an old seen row of a repeated conversation
 *  must not dim its NEW event. */
function NotificationPanelBody({
  needs,
  fresh,
  running,
  seen,
  markSeen,
  onOpenSession,
  onStopSession,
  onDismiss,
  resolveProjectName,
}: NotificationPanelBodyProps) {
  const { t } = useTranslation()
  // 看过的 = what was already seen BEFORE this open, fixed at mount.
  const [seenAtOpen] = React.useState(() => new Set(seen.map(rowKey)))
  const seenIds = React.useMemo(() => new Set(seen.map(rowKey)), [seen])
  const [stoppingIds, setStoppingIds] = React.useState<Set<string>>(() => new Set())

  // The 新动态 group IN PLACE: unseen rows plus the ones seen during this
  // open (they arrive through the snapshot's seen list, dimmed). On the NEXT
  // open they are 「看过的」 — a row never jumps while the user looks at it.
  const freshHere = React.useMemo(() => {
    const inFresh = new Set(fresh.map(rowKey))
    const justSeen = seen.filter((item) => !seenAtOpen.has(rowKey(item)) && !inFresh.has(rowKey(item)))
    return freshOrder([...fresh, ...justSeen])
  }, [fresh, seen, seenAtOpen])
  const seenRows = React.useMemo(
    () => seen.filter((item) => seenAtOpen.has(rowKey(item))),
    [seen, seenAtOpen],
  )
  const unseenHere = freshHere.filter((item) => !seenIds.has(rowKey(item)))
  const nothing = needs.length === 0 && freshHere.length === 0 && seenRows.length === 0 && running.length === 0

  // 「看到就算看过」 watcher — open-scoped lifetime.
  const seenWatcherRef = React.useRef<SeenWatcher | null>(null)
  const markSeenRef = React.useRef(markSeen)
  markSeenRef.current = markSeen
  const watchRow = React.useCallback((element: HTMLDivElement | null) => {
    if (!element) return
    if (!seenWatcherRef.current) seenWatcherRef.current = makeSeenWatcher((ids) => markSeenRef.current(ids))
    seenWatcherRef.current?.observe(element)
  }, [])
  React.useEffect(() => () => {
    seenWatcherRef.current?.dispose()
    seenWatcherRef.current = null
  }, [])

  const stopSession = React.useCallback((item: NotificationCenterItem) => {
    setStoppingIds((prev) => new Set(prev).add(item.sessionId))
    onStopSession(item)
    window.setTimeout(() => {
      setStoppingIds((prev) => {
        const next = new Set(prev)
        next.delete(item.sessionId)
        return next
      })
    }, STOP_FEEDBACK_MS)
  }, [onStopSession])

  const openSession = React.useCallback((item: NotificationCenterItem) => {
    // A click means the conversation (and the event) was seen — done/failed
    // rows move to 看过; needs rows never「seen」, they only leave when the
    // user handles the card (server-side).
    if (FRESH_KINDS.has(item.kind)) markSeen([item.sessionId])
    onOpenSession(item)
    // V3-A: the panel collapses on any row click (controlled open — a
    // programmatic trigger click would be ignored by Radix).
    onDismiss()
  }, [markSeen, onOpenSession, onDismiss])

  return (
    <>
      <div className="flex h-10 shrink-0 items-center justify-between pr-1.5 pl-3">
        <span className="text-[14px] font-semibold text-foreground">{t('topbar.notifications.centerTitle')}</span>
        {unseenHere.length > 0 ? (
          <button
            type="button"
            data-testid="topbar-notifications-read-all"
            onClick={() => markSeen(unseenHere.map((item) => item.sessionId))}
            className="rounded-md px-2 py-1 text-[12px] leading-[18px] text-muted-foreground transition-colors duration-150 hover:bg-foreground/[0.06] hover:text-foreground active:bg-foreground/[0.12]"
          >
            {t('topbar.notifications.readAll')}
          </button>
        ) : null}
      </div>
      {nothing ? (
        <div className="px-6 pt-2 pb-7 text-center" data-testid="topbar-notifications-empty">
          <div className="text-[14px] text-foreground">{t('topbar.notifications.emptyTitle')}</div>
          <div className="mt-1 text-[12px] text-muted-foreground">{t('topbar.notifications.emptyBody')}</div>
        </div>
      ) : (
        <div className="pb-1">
          {needs.length > 0 ? (
            <section data-testid="topbar-notifications-group-needs">
              <GroupTitle label={t('topbar.notifications.groupNeeds')} count={needs.length} />
              {needs.map((item) => (
                <NotificationRow key={rowKey(item)} item={item} group="needs" resolveProjectName={resolveProjectName} onOpen={openSession} />
              ))}
            </section>
          ) : null}
          {needs.length > 0 && (freshHere.length > 0 || running.length > 0 || seenRows.length > 0) ? <GroupRule /> : null}
          {freshHere.length > 0 ? (
            <section data-testid="topbar-notifications-group-fresh">
              {/* the chip counts what is still UNSEEN; a row seen just now dims in place */}
              <GroupTitle label={t('topbar.notifications.groupFresh')} count={unseenHere.length || null} />
              {freshHere.map((item) => (
                <NotificationRow
                  key={rowKey(item)}
                  item={item}
                  group="fresh"
                  resolveProjectName={resolveProjectName}
                  seen={seenIds.has(rowKey(item))}
                  watch={seenIds.has(rowKey(item)) ? undefined : watchRow}
                  onOpen={openSession}
                />
              ))}
            </section>
          ) : null}
          {freshHere.length > 0 && running.length > 0 ? <GroupRule /> : null}
          {running.length > 0 ? (
            <section data-testid="topbar-notifications-group-running">
              <GroupTitle label={t('topbar.notifications.groupRunning')} count={running.length} />
              {running.map((item) => (
                <NotificationRow
                  key={item.sessionId}
                  item={item}
                  group="running"
                  resolveProjectName={resolveProjectName}
                  stopping={stoppingIds.has(item.sessionId)}
                  onOpen={openSession}
                  onStop={stopSession}
                />
              ))}
            </section>
          ) : null}
          {(freshHere.length > 0 || running.length > 0) && seenRows.length > 0 ? <GroupRule /> : null}
          {seenRows.length > 0 ? (
            <section data-testid="topbar-notifications-group-seen">
              <GroupTitle label={t('topbar.notifications.groupSeen')} count={null} />
              {seenRows.map((item) => (
                <NotificationRow key={rowKey(item)} item={item} group="seen" resolveProjectName={resolveProjectName} seen onOpen={openSession} />
              ))}
            </section>
          ) : null}
        </div>
      )}
    </>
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

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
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
      <WorkbenchMenuContent
        data-testid="topbar-notifications-panel"
        align="end"
        minWidth="min-w-0"
        className="w-[min(400px,calc(100vw-24px))] gap-0 whitespace-normal p-0"
      >
        <NotificationPanelBody
          needs={data.needs}
          fresh={data.fresh}
          running={data.running}
          seen={data.seen}
          markSeen={markSeen}
          onOpenSession={onOpenSession}
          onStopSession={onStopSession}
          onDismiss={() => setOpen(false)}
          resolveProjectName={resolveProjectName}
        />
      </WorkbenchMenuContent>
    </DropdownMenu>
  )
}
