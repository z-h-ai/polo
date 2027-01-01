/**
 * POO-537 — the in-home project directory pages (spec D2) and the shared
 * work card (spec D1).
 *
 * 「全部项目」 and 「已归档项目」 are PAGE SWITCHES inside the home region
 * (spec D2: 首页区域内的换页 — the G4 route kinds ride the ClientPageContext
 * stack, and ClientHomeRouter keeps HomePage mounted as the directory's
 * single owner). These views render only the page chrome + grids; every
 * byte of directory truth (wire read, cache promotion, phase faces) stays
 * in HomePage, which passes the sorted partitions and the state faces down.
 *
 * `ProjectWorkCard` is the ONE card the home grid and the 全部项目 grid
 * share (spec D2: 卡片网格与首页同一种卡) — extracted verbatim from the
 * former inline JSX with the POO-537 additions (title-row pin glyph, the
 * ⋯ menu's archive entry). `ArchivedProjectCard` is the greyed archive-row
 * card (spec D2: 置灰、第二行日期、悬停取消归档、无图钉无「…」).
 */

import {
  Archive,
  ChevronRight,
  LoaderCircle,
  MoreHorizontal,
  Pencil,
  Pin,
  Settings2,
  UserRoundPlus,
} from 'lucide-react'
import { useState } from 'react'
import type { KeyboardEvent, ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { DropdownMenu, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { StyledDropdownMenuItem } from '@/components/ui/styled-dropdown'
import { WorkbenchMenuContent } from '@/components/ui/workbench-controls'
import { ProjectMemberAvatarStack } from '@/components/tab-browser/ProjectMemberAvatarStack'
import type { ProjectPanelIntentFocus } from '@/atoms/project-panel-intents'
import {
  parseArchivedMonthDay,
  projectArchiveRoleCanManage,
} from '@/lib/project-archive'
import {
  projectDirectoryMatchesQuery,
  type ProjectDirectoryEntry,
} from '@/lib/project-directory'
import { formatHomeLastSessionLine } from './HomePage'
import type { ProjectLastSession } from '@/lib/project-last-session'

/** The session facts one card renders (the shared per-project index read). */
export interface ProjectCardFacts {
  lastSession: ProjectLastSession | null
  chatsCount: number
}

/** The handler bundle the directory surfaces share (HomePage implements). */
export interface ProjectDirectoryHandlers {
  onEnter: (entry: ProjectDirectoryEntry, options?: { targetSessionId?: string; panelIntent?: 'settings' | 'members'; panelIntentFocus?: ProjectPanelIntentFocus }) => void
  onTogglePin: (entry: ProjectDirectoryEntry) => void
  onPanelIntent: (entry: ProjectDirectoryEntry, intent: 'settings' | 'members', options?: { focus?: ProjectPanelIntentFocus }) => void
  onArchive: (entry: ProjectDirectoryEntry) => void
  factsFor: (projectId: string) => ProjectCardFacts
}

/**
 * The card's whole-surface activation gates, shared by every grid (the
 * POO-430 Fix-A target discrimination). `onCardActivation` returns true when
 * the event belongs to a nested control (the card handler must then return);
 * `onCardKeyDown` returns true when the keypress IS the card's activation
 * (Enter/Space on the card itself — it preventDefaults and the card enters).
 */
export interface ProjectCardActivationGates {
  onCardActivation: (event: { target: unknown }) => boolean
  onCardKeyDown: (event: KeyboardEvent) => boolean
}

// ─── The ⋯ menu (POO-430 U3 + POO-537 archive entry) ────────────────────────

/**
 * The hover/keyboard-revealed ⋯ menu of a work card. POO-537 (spec D1/D3):
 * below the four established items a separator and the 「归档项目」 entry —
 * Archive icon, REGULAR color (不标红), no confirmation dialog behind it.
 * The entry renders only when the connected backend serves the archive slice
 * (C-02) AND the row's role passes the 项目管理员 gate (owner/manager; a
 * personal project's owner manages their own archive).
 */
function ProjectCardMenu({ entry, spaceKind, pinned, archiveAvailable, onTogglePin, onPanelIntent, onArchive }: {
  entry: ProjectDirectoryEntry
  /** The ACTIVE space kind. The 成员 item — and the intent behind it —
   * requires the VERIFIED enterprise kind (the ChatPage consumer gates on
   * exactly that); a personal kind only omits the item. */
  spaceKind: 'enterprise' | 'personal' | null
  pinned: boolean
  archiveAvailable: boolean
  onTogglePin: (entry: ProjectDirectoryEntry) => void
  onPanelIntent: (entry: ProjectDirectoryEntry, intent: 'settings' | 'members', options?: { focus?: ProjectPanelIntentFocus }) => void
  onArchive: (entry: ProjectDirectoryEntry) => void
}) {
  const { t } = useTranslation()
  const membersAllowed = spaceKind === 'enterprise'
  const archiveAllowed = archiveAvailable && projectArchiveRoleCanManage(entry.role)
  return (
    <div className="absolute right-[10px] top-[10px] z-10">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            data-testid="home-project-menu"
            aria-label={t('home.card.menu.more')}
            aria-haspopup="menu"
            className="grid size-[28px] place-items-center rounded-lg text-muted-foreground outline-none opacity-0 transition-opacity duration-200 hover:bg-foreground-5 hover:text-foreground focus-visible:bg-foreground-5 focus-visible:text-foreground focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100"
          >
            <MoreHorizontal className="size-[16px]" aria-hidden="true" />
          </button>
        </DropdownMenuTrigger>
        <WorkbenchMenuContent align="end" sideOffset={6}>
          <StyledDropdownMenuItem
            data-testid="home-project-menu-pin"
            onSelect={() => onTogglePin(entry)}
          >
            <Pin className="size-[14px]" aria-hidden="true" />
            <span>{pinned ? t('home.card.menu.unpin') : t('home.card.menu.pin')}</span>
          </StyledDropdownMenuItem>
          <StyledDropdownMenuItem
            data-testid="home-project-menu-rename"
            onSelect={() => onPanelIntent(entry, 'settings', { focus: 'name' })}
          >
            <Pencil className="size-[14px]" aria-hidden="true" />
            <span>{t('home.card.menu.rename')}</span>
          </StyledDropdownMenuItem>
          <StyledDropdownMenuItem
            data-testid="home-project-menu-settings"
            onSelect={() => onPanelIntent(entry, 'settings')}
          >
            <Settings2 className="size-[14px]" aria-hidden="true" />
            <span>{t('home.card.menu.settings')}</span>
          </StyledDropdownMenuItem>
          {membersAllowed && (
            <StyledDropdownMenuItem
              data-testid="home-project-menu-members"
              onSelect={() => onPanelIntent(entry, 'members')}
            >
              <UserRoundPlus className="size-[14px]" aria-hidden="true" />
              <span>{t('home.card.menu.members')}</span>
            </StyledDropdownMenuItem>
          )}
          {archiveAllowed && (
            <>
              {/* POO-537 (spec D1/D3): the archive entry sits on its own
              side of a separator, regular-colored — archiving is reversible,
              not a destruction, so it never takes the destructive look and
              never opens a confirmation (spec: 不弹确认). */}
              <div className="my-[4px] h-px bg-border" role="separator" />
              <StyledDropdownMenuItem
                data-testid="home-project-menu-archive"
                onSelect={() => onArchive(entry)}
              >
                <Archive className="size-[14px]" aria-hidden="true" />
                <span>{t('home.card.menu.archive')}</span>
              </StyledDropdownMenuItem>
            </>
          )}
        </WorkbenchMenuContent>
      </DropdownMenu>
    </div>
  )
}

// ─── The shared work card ────────────────────────────────────────────────────

/**
 * POO-430's card face (POO-537 additions noted inline): the「已打开」dot,
 * name (+ POO-537 title-row pin glyph for a pinned project), purpose line,
 * the「上次」row, the chats/member counts and the hover 继续/开始 button.
 * The whole card activates through the shared gates.
 */
export function ProjectWorkCard({ entry, className, isCurrent, entering, pinned, spaceKind, archiveAvailable, continueNow, handlers, activation }: {
  entry: ProjectDirectoryEntry
  /** Full card className — visibility truncation stays the caller's call
   * (the home grid caps at 9, the 全部项目 grid shows every match). */
  className: string
  isCurrent: boolean
  entering: boolean
  pinned: boolean
  spaceKind: 'enterprise' | 'personal' | null
  archiveAvailable: boolean
  continueNow: number
  handlers: ProjectDirectoryHandlers
  activation: ProjectCardActivationGates
}) {
  const { t, i18n } = useTranslation()
  const facts = handlers.factsFor(entry.id)
  return (
    <article
      data-testid="home-project-card"
      data-product-space-id={entry.id}
      role="button"
      tabIndex={0}
      aria-label={entry.name}
      aria-busy={entering || undefined}
      onClick={event => {
        if (activation.onCardActivation(event)) return
        handlers.onEnter(entry)
      }}
      onKeyDown={event => {
        if (!activation.onCardKeyDown(event)) return
        handlers.onEnter(entry)
      }}
      className={className + ' group relative flex cursor-pointer flex-col gap-[8px] rounded-2xl border border-border bg-surface client-material-card p-[18px] outline-none transition-colors duration-200 hover:border-foreground-20 focus-visible:border-accent'}
    >
      <ProjectCardMenu
        entry={entry}
        spaceKind={spaceKind}
        pinned={pinned}
        archiveAvailable={archiveAvailable}
        onTogglePin={handlers.onTogglePin}
        onPanelIntent={handlers.onPanelIntent}
        onArchive={handlers.onArchive}
      />
      {isCurrent && (
        <span
          data-testid="home-project-current"
          aria-hidden="true"
          className="absolute right-[44px] top-[20px] size-[8px] rounded-full bg-accent ring-2 ring-surface"
        />
      )}
      <div className="flex items-start gap-[10px]">
        <div className="min-w-0 flex-1">
          {/* POO-537 (spec D1/R5-a): a pinned project wears the pin glyph at
          the name's left — the visible twin of the pin-first sort order. */}
          <div className="flex items-start gap-[6px]">
            {pinned && (
              <Pin
                data-testid="home-project-pin"
                aria-hidden="true"
                className="mt-[3px] size-[14px] shrink-0 text-foreground-70"
                fill="currentColor"
              />
            )}
            <h3 className="m-0 line-clamp-2 pr-[44px] text-[15px] font-bold leading-[1.35]">
              {entry.name}
            </h3>
          </div>
          <p
            data-testid="home-project-purpose"
            className="m-0 mt-[2px] min-h-[18px] truncate text-[12px] leading-[1.5] text-muted-foreground"
          >
            {entry.purpose ?? ''}
          </p>
        </div>
      </div>
      {entering && (
        <div
          data-testid="home-project-entering"
          className="flex items-center gap-[6px] text-[12px] font-medium text-accent"
        >
          <LoaderCircle className="size-[13px] shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />
          <span>{t('home.projects.entering')}</span>
        </div>
      )}
      {facts.lastSession && (
        <p
          data-testid="home-project-last"
          className="m-0 truncate text-[11px] leading-[1.5] text-muted-foreground"
        >
          {formatHomeLastSessionLine(facts.lastSession, continueNow, t, i18n.language)}
        </p>
      )}
      <div className="relative mt-auto flex items-center pt-[4px] text-[11px] text-muted-foreground">
        {/* POO-679 (2026-12-31 用户拍板，取代 POO-430 Q7-A 悬停换位 — 权威
        取代声明在 design-demos/polo-home-redesign/confirmation.md Q7 条目;
        review-fix r1: 按钮回 footer 级 absolute，静止零占位 — 全 locale
        都不换行不推挤; review-fix r4: 悬停让位改为「精确占位」span —
        每 locale 让位量＝该语言按钮实宽，静止零占位；r3 的固定 92px pr
        让位已废（它把代价低报约 5 倍）— 机制与实测口径见按钮前一段注释;
        review-fix r5: 占位只承担宽度（去 min-h），6px 间距移入悬停
        margin — 静止零空气; review-fix r6 (2027-01-01 用户拍板，缩短版
        被否): 按钮文案七语言回退基线 50fc1b3b6 原值（zh「继续对话 /
        开始对话」主语言全程舒适；kicker 不动、零新增键）— 让位机制
        不依赖文案长度，任何语言×任何断点按钮都不叠头像，悬停代价
        （chats 截断）随文案变长在长文案语言窄 3 列加深，具体 px 只以
        真机 E2E 实测矩形为准).
        The LEFT cluster keeps the chats count with the member faces
        RESIDENT beside it — the stack never hides on hover or keyboard
        focus (the avatar context must survive the hover that decides
        entry; the review-fix r4 placeholder narrows the row around it,
        it never hides it). The 文字门 fallback (old backends, no preview)
        follows the stack to the same left spot. chats span and the 文字门
        span carry truncate as an AT-REST safety net only: at rest the row
        is chats + stack with zero air (review-fix r5 moved the 6px gap
        into the hover margin — this also removed the es/de 4-digit-count
        at-rest truncation edge at 1081–1090px), which fits every locale
        at every grid breakpoint (r5 review: the tightest at-rest case,
        es/de with 4-digit chats @1081, keeps ~5px), so truncate never
        fires at rest — it just keeps an extremely wide sidebar layout
        from wrapping the count line or pushing the faces out of the row;
        under the r4 precise yield chats only gives way on hover/focus
        where the row's free space is actually exhausted, and never by
        more than the button itself needs (see the next note). The left
        cluster carries min-h-[22px]: with the button absolute and the
        placeholder width-only (no min-h — review-fix r5; the footer's
        rest height stays at the 26px baseline = 22px floor + 4px
        padding), this floor still guards the footer on personal-space /
        文字门 cards — same floor the pre-card right container carried
        (baseline 50fc1b3b6). */}
        <div className="flex min-h-[22px] min-w-0 items-center gap-[6px]">
          <span data-testid="home-project-chats" className="min-w-0 truncate">
            {t('home.card.chatsCount', { count: facts.chatsCount })}
          </span>
          {spaceKind !== 'personal' && entry.members?.length ? (
            <ProjectMemberAvatarStack
              testId="home-project-members"
              members={entry.members}
              memberCount={entry.memberCount}
              sizeClass="size-[22px]"
              badgeClassName="size-[22px]"
            />
          ) : spaceKind !== 'personal' && typeof entry.memberCount === 'number' && (
            <span className="min-w-0 truncate">
              {t('home.projects.memberCount', { count: entry.memberCount })}
            </span>
          )}
        </div>
        {/* The resume button floats at the footer's right edge as an
        absolute overlay anchored to the padding box's right edge: zero
        footprint at rest (no row height, no squeezing the left cluster in
        any locale), fading in only on card hover / keyboard focus
        (opacity-0 → group-hover:opacity-100). The pointer-events gate
        keeps the hidden button from intercepting clicks meant for the
        faces/count until hover or focus makes it interactive. review-fix
        r4 — the hover yield is a PRECISE placeholder span (the aria-hidden
        span just below, between the left cluster and this button); it
        replaces r3's fixed 92px pr, whose cost was under-reported ~5×
        (chats could collapse to「128…」and the stack slide up to 80px,
        already at the 1100×800 acceptance width for zh). review-fix r6
        (2027-01-01 用户拍板，缩短版被否): the button labels are back to
        the baseline 50fc1b3b6 originals in all 7 locales — zh
        「继续对话 / 开始对话」 reads comfortably at every breakpoint;
        kicker untouched, zero new keys. The span mirrors
        the button's exact label (same t() expression and lastSession
        ternary) and shape classes, so once grown its width equals THAT
        locale's real button width — the reserved strip (span + its 6px
        hover margin) is the button width plus that one gap, never more.
        The yield does not depend on label length: whatever the locale
        and whatever the breakpoint, the button lands inside the strip
        it reserved and never overlaps the faces.
        At rest the span carries no width AND no margin (max-w-0
        overflow-hidden, the ml-[6px] rides group-hover/focus-within only
        — review-fix r5 moved the 6px gap out of the flex row, so the row
        has zero air at rest; the constant gap had es/de 4-digit chat
        counts truncating ~1px at rest at 1081–1090px). Color is
        neutralized with text-transparent rather than opacity-0: opacity
        is an animatable property and would couple with the span's
        transition-all, while text-transparent statically mutes the glyphs
        and cannot join the width transition. On hover/focus the span
        grows to max-w-[180px] — covering the longest original-value
        button with margin — over the same 200ms the button fades in,
        so strip and button land together. Yield per locale = button real
        width, and chats' hover truncation IS that yield: the cost
        deepens in long-label languages inside the narrow 3-col band
        (chats truncates on hover). No px numbers are estimated here —
        concrete rectangles for any locale × breakpoint are read off
        real-device E2E measurement only. Steady state: zero
        overlap for every locale × every breakpoint. During the 200ms
        transition the placeholder grows and the button fades in in sync,
        so any residual transient overlap is bounded and settles at rest;
        motion-reduce:transition-none makes both instant (no animation,
        no transient) for reduced-motion users. For history: before ANY
        yield the hover-revealed button overlapped the +N badge and 1–3
        faces inside the narrow 3-col band; the px magnitudes cited in
        earlier review rounds were measured under the since-reverted
        shortened labels and no longer apply. Real-device spot checks:
        1280×800 × 7 locales and 1100×800 × zh/en/de — real-device E2E
        measured rectangles are the authority. */}
        <span
          aria-hidden="true"
          tabIndex={-1}
          className="shrink-0 pointer-events-none inline-flex items-center whitespace-nowrap rounded-md px-[6px] text-[11px] font-medium text-transparent max-w-0 overflow-hidden transition-all duration-200 group-hover:ml-[6px] group-focus-within:ml-[6px] group-hover:max-w-[180px] group-focus-within:max-w-[180px] motion-reduce:transition-none"
        >
          {facts.lastSession ? t('home.continue.resume') : t('home.continue.start')}
        </span>
        <button
          type="button"
          data-testid="home-project-resume"
          className="absolute right-0 top-1/2 -translate-y-1/2 pointer-events-none group-hover:pointer-events-auto group-focus-within:pointer-events-auto inline-flex min-h-[24px] items-center whitespace-nowrap rounded-md px-[6px] text-[11px] font-medium text-accent outline-none opacity-0 transition-opacity duration-200 hover:bg-foreground-5 focus-visible:bg-foreground-5 focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100"
          onClick={() => {
            handlers.onEnter(entry, facts.lastSession
              ? { targetSessionId: facts.lastSession.sessionId }
              : undefined)
          }}
        >
          {facts.lastSession ? t('home.continue.resume') : t('home.continue.start')}
        </button>
      </div>
    </article>
  )
}

// ─── The archived row card (spec D2) ─────────────────────────────────────────

/**
 * The 已归档 card: greyed (muted name, muted secondary lines, no pin, no ⋯),
 * second line fixed to 「已归档 · M 月 D 日」 (literal date parse — never
 * `new Date('YYYY-MM-DD')`), the whole card enters the project. POO-586
 * (恢复双入口): the manager/owner 「取消归档」 button is ALWAYS visible (the
 * hover-reveal hid the only on-page restore behind an undiscoverable hover);
 * a plain member's card shows the honest 「恢复需联系管理员」 line instead of
 * a dead control. Deep mode rides the same tokens — nothing here is
 * theme-conditional.
 */
export function ArchivedProjectCard({ entry, entering, canManage, handlers, activation, onUnarchive, unarchiveBusy }: {
  entry: ProjectDirectoryEntry
  entering: boolean
  canManage: boolean
  handlers: Pick<ProjectDirectoryHandlers, 'onEnter'>
  activation: ProjectCardActivationGates
  onUnarchive: (entry: ProjectDirectoryEntry) => void
  unarchiveBusy: boolean
}) {
  const { t } = useTranslation()
  const monthDay = parseArchivedMonthDay(entry.archivedAt)
  return (
    <article
      data-testid="archived-project-card"
      data-product-space-id={entry.id}
      role="button"
      tabIndex={0}
      aria-label={entry.name}
      aria-busy={entering || undefined}
      onClick={event => {
        if (activation.onCardActivation(event)) return
        handlers.onEnter(entry)
      }}
      onKeyDown={event => {
        if (!activation.onCardKeyDown(event)) return
        handlers.onEnter(entry)
      }}
      className="group relative flex cursor-pointer flex-col gap-[8px] rounded-2xl border border-border bg-surface client-material-card p-[18px] outline-none transition-colors duration-200 hover:border-foreground-20 focus-visible:border-accent"
    >
      <div className="flex items-start gap-[10px]">
        <div className="min-w-0 flex-1">
          {/* 置灰: the name drops to the secondary color (spec D2) — one line
          for the long-name truncation contract (spec D10). */}
          <h3 className="m-0 truncate text-[15px] font-bold leading-[1.35] text-muted-foreground">
            {entry.name}
          </h3>
          <p
            data-testid="archived-project-date"
            className="m-0 mt-[2px] min-h-[18px] truncate text-[12px] leading-[1.5] text-muted-foreground"
          >
            {monthDay
              ? t('home.projects.archivedWithDate', { month: monthDay.month, day: monthDay.day })
              : t('home.projects.archivedBadge')}
          </p>
        </div>
      </div>
      {entering && (
        <div
          data-testid="home-project-entering"
          className="flex items-center gap-[6px] text-[12px] font-medium text-accent"
        >
          <LoaderCircle className="size-[13px] shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />
          <span>{t('home.projects.entering')}</span>
        </div>
      )}
      <div className="mt-auto flex items-center justify-end gap-[6px] pt-[4px] text-[11px] text-muted-foreground">
        {canManage ? (
          <button
            type="button"
            data-testid="archived-project-unarchive"
            disabled={unarchiveBusy}
            className="inline-flex min-h-[24px] shrink-0 items-center whitespace-nowrap rounded-md px-[6px] text-[11px] font-medium text-accent outline-none hover:bg-foreground-5 focus-visible:bg-foreground-5 disabled:cursor-wait disabled:opacity-60"
            onClick={() => onUnarchive(entry)}
          >
            {t('home.projects.unarchive')}
          </button>
        ) : (
          <span
            data-testid="archived-project-restore-hint"
            className="truncate whitespace-nowrap"
          >
            {t('home.projects.archivedRestoreAdminHint')}
          </span>
        )}
      </div>
    </article>
  )
}

// ─── Page chrome ─────────────────────────────────────────────────────────────

/** Back-link button, shared chrome of both pages (the MyCirclesPage
 * subpage-heading shape: quiet borderless button, muted text). */
function PageBackLink({ label, onClick, testId }: {
  label: string
  onClick: () => void
  testId: string
}) {
  return (
    <button
      type="button"
      data-testid={testId}
      onClick={onClick}
      className="inline-flex min-h-[30px] w-fit shrink-0 items-center gap-[5px] self-start rounded-md border-0 bg-transparent px-[8px] text-[14px] font-medium text-foreground-60 hover:bg-foreground-5 hover:text-foreground"
    >
      {label}
    </button>
  )
}

/**
 * 「全部项目」: left-top 「‹ 首页」, the section title, the resident
 * name search (scoped to ALL unarchived projects), the hosted create entry
 * and — only while archived projects exist AND the backend serves the
 * slice — the 「已归档 (N) ›」 header link. The grid shows the SAME card as
 * the home grid over the full unarchived partition; an active query shows
 * every match (spec D1/D2).
 */
export function AllProjectsPageView({ title, entries, stateFace, staleBanner, emptyFace, archivedCount, archiveAvailable, canCreate, onCreate, onBack, onOpenArchived, handlers, isCurrentFor, enteringFor, pinnedIds, spaceKind, continueNow, activation }: {
  title: string
  /** The sorted ACTIVE partition (unfiltered — the view owns the query). */
  entries: readonly ProjectDirectoryEntry[]
  /** Non-null = render this INSTEAD of the grid (loading skeleton / phase
   * faces — the P4 truthfulness chain stays in HomePage). */
  stateFace: ReactNode | null
  staleBanner: ReactNode | null
  /** The verified-empty face (spec D2: 「还没有项目」+ create button). */
  emptyFace: ReactNode | null
  archivedCount: number
  archiveAvailable: boolean
  canCreate: boolean
  onCreate: () => void
  onBack: () => void
  onOpenArchived: () => void
  handlers: ProjectDirectoryHandlers
  isCurrentFor: (entry: ProjectDirectoryEntry) => boolean
  enteringFor: (entry: ProjectDirectoryEntry) => boolean
  pinnedIds: ReadonlySet<string>
  spaceKind: 'enterprise' | 'personal' | null
  continueNow: number
  activation: ProjectCardActivationGates
}) {
  const { t } = useTranslation()
  const [query, setQuery] = useState('')
  const normalizedQuery = query.trim().toLocaleLowerCase()
  const queryActive = normalizedQuery.length > 0
  // POO-586 review fix (S6): the shared directory matcher (one definition in
  // lib/project-directory — the home hub and the archived pill speak it too).
  const filtered = queryActive
    ? entries.filter(entry => projectDirectoryMatchesQuery(entry, normalizedQuery))
    : entries
  return (
    <main
      data-testid="all-projects-page"
      aria-label={t('home.projects.allProjectsTitle')}
      className="mx-auto w-full max-w-[1260px] px-[18px] pb-[50px] pt-[30px] text-[15px] text-foreground min-[761px]:px-[26px] min-[761px]:pb-[58px] min-[761px]:pt-[36px] min-[1081px]:px-[44px] min-[1081px]:pb-[72px] min-[1081px]:pt-[46px]"
    >
      <div className="mb-[18px] flex items-start gap-[18px]">
        <PageBackLink label={t('home.projects.allPageBackHome')} onClick={onBack} testId="all-projects-back" />
        <div className="min-w-0 flex-1">
          <h1
            data-testid="all-projects-title"
            className="m-0 text-[22px] font-bold leading-[1.25] tracking-[-0.03em]"
          >
            {title}
          </h1>
        </div>
      </div>

      {/* Header row: search → archived link → create (spec D2; the create
      entry stays the hosted dialog callback the home header uses). */}
      <div className="mb-[16px] flex flex-wrap items-center justify-end gap-[10px]">
        <input
          type="search"
          value={query}
          onChange={event => setQuery(event.target.value)}
          placeholder={t('home.projects.searchPlaceholder')}
          aria-label={t('home.projects.searchPlaceholder')}
          data-testid="all-projects-search"
          className="min-h-[34px] w-[220px] appearance-none rounded-lg border border-border bg-surface client-material-card px-[12px] py-[7px] text-[13px] text-foreground outline-none focus-visible:border-accent [&::-webkit-search-cancel-button]:appearance-none"
        />
        {archiveAvailable && archivedCount > 0 && (
          <button
            type="button"
            data-testid="home-project-archived-link"
            className="inline-flex min-h-[30px] items-center gap-[2px] whitespace-nowrap rounded-lg text-[13px] font-medium text-accent outline-none hover:text-accent focus-visible:text-accent"
            onClick={onOpenArchived}
          >
            {t('home.projects.archivedCountLink', { count: archivedCount })}
            <ChevronRight className="size-[14px]" aria-hidden="true" />
          </button>
        )}
        {canCreate && (
          <button
            type="button"
            data-testid="all-projects-create"
            className="inline-flex min-h-[38px] items-center justify-center gap-[4px] whitespace-nowrap rounded-lg text-[14px] font-medium text-accent outline-none hover:bg-foreground-5 focus-visible:text-accent px-[10px]"
            onClick={onCreate}
          >
            {t('home.projects.create')}
          </button>
        )}
      </div>

      {/* The stale banner rides ABOVE whatever face the body holds (the
      POO-245 contract — a stale ready directory keeps its face under it). */}
      {staleBanner}
      {stateFace !== null ? (
        stateFace
      ) : (
        <>
          {filtered.length === 0 && emptyFace !== null ? (
            queryActive
              ? (
                <p
                  className="m-0 rounded-2xl border border-dashed border-border px-[20px] py-[30px] text-center text-[13px] text-muted-foreground"
                  data-testid="all-projects-no-matches"
                >
                  {t('home.projects.noMatches')}
                </p>
              )
              : emptyFace
          ) : (
            <div className="grid grid-cols-1 gap-[16px] min-[761px]:grid-cols-2 min-[1081px]:grid-cols-3">
              {filtered.map(entry => (
                <ProjectWorkCard
                  key={entry.id}
                  entry={entry}
                  className=""
                  isCurrent={isCurrentFor(entry)}
                  entering={enteringFor(entry)}
                  pinned={pinnedIds.has(entry.id)}
                  spaceKind={spaceKind}
                  archiveAvailable={archiveAvailable}
                  continueNow={continueNow}
                  handlers={handlers}
                  activation={activation}
                />
              ))}
            </div>
          )}
        </>
      )}
    </main>
  )
}

// ─── The 已归档项目 page (spec D2) ───────────────────────────────────────────

/**
 * 「已归档项目」: left-top back link (「‹ 全部项目」 for the header-link
 * walk, 「‹ 首页」 for a straight-from-home entry — POO-586), the title, NO
 * search box of its own (spec r4 premise), the archived cards newest-archive
 * first, managers get the always-visible 「取消归档」. POO-586: the page may
 * open CARRYING the home search's word (HomePage-local state, never a route
 * parameter) — the 「筛选：××」 pill with its 「清除筛选」 outlet makes the
 * carried filter visible and escapable; a zero-hit filter renders the honest
 * no-matches face. Empty only through a direct deep link (the header link
 * is gated on N > 0) — the honest empty face covers that edge.
 */
export function ArchivedProjectsPageView({ entries, onBack, backLabel, filter, onClearFilter, handlers, enteringFor, onUnarchive, unarchiveBusyId, activation }: {
  entries: readonly ProjectDirectoryEntry[]
  onBack: () => void
  /** POO-586: the back link's label — defaults to 「‹ 全部项目」. */
  backLabel?: string
  /** POO-586: the carried-in filter word; '' = unfiltered. */
  filter?: string
  /** POO-586: clears the carried-in filter (both pill and zero-hit outlets). */
  onClearFilter?: () => void
  handlers: Pick<ProjectDirectoryHandlers, 'onEnter'>
  enteringFor: (entry: ProjectDirectoryEntry) => boolean
  onUnarchive: (entry: ProjectDirectoryEntry) => void
  unarchiveBusyId: string | null
  activation: ProjectCardActivationGates
}) {
  const { t } = useTranslation()
  // The carried-in filter: same normalize discipline as the resident search
  // boxes (trim + lowercase substring match) — through the SHARED directory
  // matcher (POO-586 review fix S6, one definition in lib/project-directory).
  const normalizedFilter = (filter ?? '').trim().toLocaleLowerCase()
  const filterActive = normalizedFilter.length > 0
  const filtered = filterActive
    ? entries.filter(entry => projectDirectoryMatchesQuery(entry, normalizedFilter))
    : entries
  const clearFilterButton = onClearFilter && (
    <button
      type="button"
      data-testid="archived-filter-clear"
      className="inline-flex min-h-[26px] items-center whitespace-nowrap rounded-lg px-[8px] text-[12px] font-medium text-accent outline-none hover:bg-foreground-5 focus-visible:text-accent"
      onClick={onClearFilter}
    >
      {t('home.projects.archivedFilterClear')}
    </button>
  )
  return (
    <main
      data-testid="archived-projects-page"
      aria-label={t('home.projects.archivedPageTitle')}
      className="mx-auto w-full max-w-[1260px] px-[18px] pb-[50px] pt-[30px] text-[15px] text-foreground min-[761px]:px-[26px] min-[761px]:pb-[58px] min-[761px]:pt-[36px] min-[1081px]:px-[44px] min-[1081px]:pb-[72px] min-[1081px]:pt-[46px]"
    >
      <div className="mb-[18px] flex items-start gap-[18px]">
        <PageBackLink label={backLabel ?? t('home.projects.archivedPageBack')} onClick={onBack} testId="archived-projects-back" />
        <div className="min-w-0 flex-1">
          <h1
            data-testid="archived-projects-title"
            className="m-0 text-[22px] font-bold leading-[1.25] tracking-[-0.03em]"
          >
            {t('home.projects.archivedPageTitle')}
          </h1>
        </div>
      </div>

      {/* POO-586: the carried-in filter is never silent — the pill names the
      word, ONE 清除筛选 outlet is visible at a time (the pill row's while
      matches exist; the no-matches face owns it on a zero-hit filter), and
      the grid answers with exactly the matching archived cards. */}
      {filterActive && (
        <div className="mb-[16px] flex flex-wrap items-center gap-[10px]" data-testid="archived-filter-row">
          <span
            data-testid="archived-filter-pill"
            className="inline-flex min-h-[26px] items-center whitespace-nowrap rounded-full border border-border bg-surface px-[10px] text-[12px] font-medium text-foreground-70"
          >
            {t('home.projects.archivedFilterLabel', { query: (filter ?? '').trim() })}
          </span>
          {filtered.length > 0 && clearFilterButton}
        </div>
      )}

      {!filterActive && entries.length === 0 ? (
        <div
          className="rounded-2xl border border-dashed border-border px-[20px] py-[30px] text-center text-[13px] text-muted-foreground"
          data-testid="archived-projects-empty"
        >
          {t('home.projects.archivedEmpty')}
        </div>
      ) : filtered.length === 0 ? (
        <div
          className="flex flex-col items-center gap-[12px] rounded-2xl border border-dashed border-border px-[20px] py-[30px] text-center text-[13px] text-muted-foreground"
          data-testid="archived-projects-no-matches"
        >
          <p className="m-0">{t('home.projects.archivedNoMatches')}</p>
          {clearFilterButton}
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-[16px] min-[761px]:grid-cols-2 min-[1081px]:grid-cols-3">
          {filtered.map(entry => (
            <ArchivedProjectCard
              key={entry.id}
              entry={entry}
              entering={enteringFor(entry)}
              canManage={projectArchiveRoleCanManage(entry.role)}
              handlers={handlers}
              activation={activation}
              onUnarchive={onUnarchive}
              unarchiveBusy={unarchiveBusyId === entry.id}
            />
          ))}
        </div>
      )}
    </main>
  )
}
