import { Checkbox } from '@polo-ai/ui/ui/checkbox'
import { WorkbenchSelect } from '@/components/ui/workbench-controls'
import { clientWorkbenchFocusClassName, useClientWorkbenchStyle, clientWorkbenchDialogClassName, clientWorkbenchOverlayClassName, clientWorkbenchPrimaryClassName, clientWorkbenchButtonClassName, clientWorkbenchDestructiveClassName } from '@/components/ui/client-workbench'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { AlertTriangle, ChevronRight, CloudOff, EyeOff, LayoutGrid, LoaderCircle, MoreHorizontal, Pencil, Pin, Plug, Plus, Settings2, Shapes, ShieldQuestion, Trash2, UserRoundPlus, X } from 'lucide-react'
import type { TFunction } from 'i18next'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@polo-ai/ui'
import { readRpcErrorCode } from '../../../shared/rpc-error-bridge'
import type { HomeAppUsageRecord } from '@/lib/home-app-usage'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import type { CatalogApp } from '@polo-ai/shared/admin'
import { MemberAppCard } from './MemberAppCard'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { DropdownMenu, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { StyledDropdownMenuItem } from '@/components/ui/styled-dropdown'
import { WorkbenchMenuContent } from '@/components/ui/workbench-controls'
import { useMemberCatalog } from '@/context/MemberCatalogContext'
import { useOptionalMemberCircles } from '@/context/MemberCircleResourceContext'
import { useOptionalClientPage } from '@/context/ClientPageContext'
import { useOptionalAppShellContext } from '@/context/AppShellContext'
import { navigate, routes } from '@/lib/navigate'
import {
  isMemberAppBundleLaunch,
  useMemberAppActions,
} from '@/hooks/useMemberAppActions'
import {
  useMyApps,
  type MyAppsErrorCode,
} from '@/hooks/useMyApps'
import type { MyAppSummary, PmListProjectsInputR2 } from '@polo-ai/shared/protocol'
import { HomeSpaceContext, type HomeSpaceCategory } from '@/components/product-space/HomeSpaceContext'
import { useProductSpaceAppLaunchHandoff, useOptionalProductSpaceContext } from '@/context/ProductSpaceContext'
import { useAtomValue, useStore } from 'jotai'
import { enterProjectLightweight } from '@/components/projects/enter-project'
import { defaultProjectEntryStateAtom, type DefaultProjectEntryState } from '@/atoms/default-project-entry'
import { clearProjectPanelIntent, enqueueProjectPanelIntent, type ProjectPanelIntentFocus } from '@/atoms/project-panel-intents'
import { homeProjectSessionIndexAtom } from '@/atoms/home-session-index'
import { createProductSpaceContextKey } from '@/lib/product-space-storage'
import { getActiveProjectFor } from '@/components/projects/projects-bus'
import { reconcileOpenProjectTabs } from '@/components/projects/reconcile'
import { isPersonalProjectsUnsupportedError, toLightweightProjectInput } from '@/components/projects/projects-api'
import {
  pinProject,
  readProjectDirectoryCache,
  readProjectPins,
  readProjectVisitCount,
  readProjectVisitOrder,
  rememberProjectDirectory,
  rememberProjectPurposes,
  sortProjectDirectory,
  unpinProject,
  type ProjectDirectoryEntry,
  type ProjectPinRecord,
  type ProjectVisitRecord,
} from '@/lib/project-directory'
import {
  markHomeOnboardingActed,
  markHomeOnboardingClosed,
  readHomeOnboardingState,
} from '@/lib/home-onboarding'
import { formatHomeGreetingName, greetingKeyForHour } from '@/lib/home-greeting'
import { useSelfIdentity } from '@/hooks/useSelfIdentity'
import { CONNECTOR_APP_DEFINITION } from '../../../shared/tab-browser-types'
import { countProjectVisibleSessions, resolveProjectLastSession, type ProjectLastSession } from '@/lib/project-last-session'
import { formatHomeRelativeTime } from '@/lib/relative-time'
import { tileColorForName, tileInitialForName } from '@/lib/project-visuals'
import { useTabShell } from '@/context/TabShellContext'
import {
  catalogStateMessage,
  homeAppErrorPresentation,
} from '@/lib/home-app-errors'
import { pinnedCanvasAppLabel, selectPinnedCanvasApps } from '@/lib/pinned-apps'
import { HomeAppErrorToastDescription } from './HomeAppErrorToastDescription'
import {
  hasOnlyLostCircleSources,
  selectHomeAppDirectory,
  type HomeAppDirectory,
  type HomeAppDirectoryEntry,
} from '@/lib/home-app-directory'
import { useMemberCircleClock } from '@/hooks/useMemberCircleClock'
import { selectLostCircleAuthorizationIds } from '@/lib/member-circle-view'
import {
  formatBytes,
  loadHomeAppUsage,
  recordHomeAppUsage,
} from '@/lib/home-app-usage'
import {
  hideHomeApp,
  loadHomeHiddenApps,
  restoreHomeApp,
} from '@/lib/home-app-hidden'
import { createHomeQuickAccessContextKey } from '@/lib/home-quick-access'

// Re-exported for the established test/import surface (implementation lives
// in the H3 lib layer).
export { formatBytes }

/**
 * POO-196 R3 / POO-70 H3 (P70-HOME-01/02/03) — the 首页 (Home) page.
 *
 * R3 (consensus P1) page order: hero → 「项目」区域 → fixed canvas →
 * 「应用」分区标题 + search/source/sort toolbar + app grid (POO-430 U2: the
 * static page title became the greeting hero and the old poo70.h3.home.title
 * / lead keys were retired from the locales); search, source and sort
 * keep their APP-ONLY scope — the project section above carries its own
 * name search and never participates in the app filters.
 *
 * Since this card the home IS the complete directory: the H1 projection
 * (`selectHomeAppDirectory`) supplies the FULL authorized directory of the
 * active ProductSpace (no frequently-used cap, no pinning, no
 * add/remove-from-home). POO-205 Catalog v2: no built-in cards remain — the
 * Polo assistant is a base capability and the knowledge base retired into the
 * project shared-file area; the directory splits into the 「我的应用」
 * partition (the member's own saved apps, with the enterprise-only publish /
 * withdraw actions). C11 (R15) IA order: hero → 项目区 (enterprise only) →
 * fixed canvas → 「应用」segment (title → toolbar → banners →
 * shared grid → restore/vacuum faces, all adjacent) → 「我的应用」 (AFTER the
 * shared grid); with both partitions empty ONE merged empty state speaks for
 * both. The former quick-access main
 * flow (writer registry, manage dialog, pin/prune, the nested All-Apps view
 * and the page-internal MemberCatalogProvider mount) is retired from this
 * page: the single `useAppCatalog` instance now lives in the App-level
 * `MemberCatalogProvider` (lifted by this card next to ClientPageProvider)
 * and is consumed here through `useMemberCatalog()`.
 *
 * POO-430 U4: the apps region splits into TWO in-home views. The DEFAULT
 * view is the icon strip — the「应用」title + hint with the「全部应用」
 * text link (only while ANY app exists), a horizontally scrollable icon
 * row (space apps first; a「我的」group with the device-local and
 * space-saved rows last; hover tooltips name the app) and the honest
 * strip-empty face when BOTH partitions are verifiably empty. The
 * COMPLETE directory — toolbar, the denied/offline/stale banners, the
 * shared grid with its restore/vacuum faces, the「我的应用」partition and
 * the confirm dialogs — expands in place behind「全部应用」and collapses
 * back WITHOUT resetting the search/filter state (the strip keeps reading
 * the full, unfiltered directory).
 *
 * POO-430 U5: two additions. (1) HOME2-07 — the one-shot three-step
 * onboarding guide card between the continue card and the 项目 section,
 * shown while the device has seen <3 committed project entries and the U1
 * one-shot state is untouched; every step acks first (actedAt) then opens
 * the create dialog or enters the directory's first project. (2) The
 * directory loading tile and the load-failed retry tile became the SHARED
 * `directoryPhaseFace` rendered in BOTH apps views — in the default view
 * they sit above the strip and SUPPRESS it (loading/failed are never
 * painted as the strip-empty claim, P4).
 *
 * State contract (P70-HOME-03): loading / vacuum / error / denied / offline /
 * ready come from the H1 `phase`. Per the H1 reviewer contract the phase is
 * consumed TOGETHER with `rejections.length` (a fully-rejected directory is
 * NOT a vacuum) and cached rows are NEVER launchable while
 * denied/offline/error — the open handler fails closed here and the
 * authoritative grant stays with `resolveLaunch` inside the shared action.
 * A REFRESH failure over a retained cache renders the stale rows under an
 * explicit stale banner with retry (a background sync failure must never
 * silently blank the directory); a failure with NO cache keeps the retry
 * tile. Retry is always explicit; nothing auto-executes.
 *
 * Local surfaces (P70-HOME-01 保留最近使用和本机隐藏恢复): the recent/frequent
 * sort ranks REAL open records and every row carries a local HIDE control —
 * both are per-account+space device preferences persisted through
 * `@/lib/home-app-usage` / `@/lib/home-app-hidden` (fail-closed degradation),
 * and hidden works are restored from the in-page section below the grid. The
 * lib contracts are shared so the circle views can record opens too.
 */

// ─── Pure directory search / source-filter / sort (P70-HOME-01) ─────────────

export type HomeAppSortMode = 'recent' | 'frequent' | 'name'

/**
 * Sorts directory entries using ONLY fields that actually exist: `recent`
 * and `frequent` rank the page's REAL open records (never invented data),
 * and entries without records use the confirmed stable name fallback.
 * Equal usage ranks also sort by name; equal names preserve catalog order.
 */
export function sortHomeAppDirectory(
  entries: readonly HomeAppDirectoryEntry[],
  mode: HomeAppSortMode,
  usage: ReadonlyMap<string, HomeAppUsageRecord>,
): HomeAppDirectoryEntry[] {
  const decorated = entries.map((entry, index) => ({ entry, index }))
  decorated.sort((left, right) => {
    if (mode === 'name') {
      const byName = left.entry.app.name.localeCompare(right.entry.app.name)
      if (byName !== 0) return byName
      return left.index - right.index
    }
    const leftRecord = usage.get(left.entry.identityKey)
    const rightRecord = usage.get(right.entry.identityKey)
    if (mode === 'recent') {
      const leftAt = leftRecord?.lastUsedAt ?? -1
      const rightAt = rightRecord?.lastUsedAt ?? -1
      if (leftAt !== rightAt) return rightAt - leftAt
    } else {
      const leftCount = leftRecord?.openCount ?? 0
      const rightCount = rightRecord?.openCount ?? 0
      if (leftCount !== rightCount) return rightCount - leftCount
    }
    return left.entry.app.name.localeCompare(right.entry.app.name) || left.index - right.index
  })
  return decorated.map(item => item.entry)
}

/** Stable source label of one catalog source (display name, kind fallback). */
function homeAppSourceLabel(source: { kind: string; name?: string }): string {
  return (typeof source.name === 'string' ? source.name.trim() : '') || source.kind
}

function catalogSourcesOf(entry: HomeAppDirectoryEntry): Array<{ kind: string; name?: string }> {
  return entry.app.catalogSources?.length
    ? [...entry.app.catalogSources]
    : (entry.app.sourceNames ?? []).map(name => ({ kind: '', name }))
}

/**
 * Source filter options derived from the CURRENT directory's actual sources
 * (never a fixed list): first-appearance order, deduplicated by label.
 */
export function collectHomeAppSourceOptions(
  entries: readonly HomeAppDirectoryEntry[],
): Array<{ key: string; label: string }> {
  const labels: string[] = []
  const seen = new Set<string>()
  for (const entry of entries) {
    for (const source of catalogSourcesOf(entry)) {
      const label = homeAppSourceLabel(source)
      if (!label || seen.has(label)) continue
      seen.add(label)
      labels.push(label)
    }
  }
  return labels.map(label => ({ key: label, label }))
}

export function homeAppMatchesSource(
  entry: HomeAppDirectoryEntry,
  sourceKey: string,
  options?: { literal?: boolean },
): boolean {
  if (sourceKey === 'all' && !options?.literal) return true
  return catalogSourcesOf(entry).some(source => homeAppSourceLabel(source) === sourceKey)
}

/** Case-insensitive search over name, description, creator and source names. */
export function homeAppMatchesQuery(
  entry: HomeAppDirectoryEntry,
  normalizedQuery: string,
): boolean {
  if (!normalizedQuery) return true
  return [
    entry.app.name,
    entry.app.description,
    entry.app.creatorName,
    ...catalogSourcesOf(entry).map(source => homeAppSourceLabel(source)),
  ].some(value => value?.toLocaleLowerCase().includes(normalizedQuery))
}

// ─── The home project directory (POO-205, Spec Q1/Q3/Q8) ────────────────────

/**
 * The card-minimum contract: stable PROJECT id (the POO-205 entity, no
 * longer a product-space id), name, the caller's project role and the
 * optional purpose/member-count facts pm:listProjects carries. Missing facts
 * are OMITTED downstream (P4: 人数未知则省略该行，never a fabricated 0).
 * `organizationProductSpaceId` stamps the owning organization space so the
 * click can tell the lightweight entry (committed org matches) from the
 * legacy space-switch transaction.
 *
 * POO-245: the definition itself lives in `@/lib/project-directory` (the
 * directory cache persists the SAME wire shape); re-exported here so the
 * established HomePage import surface keeps working unchanged.
 */
export type { ProjectDirectoryEntry } from '@/lib/project-directory'

/**
 * P4 state truthfulness: loading / failure / stale cache are distinct and
 * must never render as the empty state — 「还没有项目」is reserved for a
 * VERIFIED-empty ready collection, nothing else.
 *
 * POO-269 D18 (UI-3): a third failure reason, `personal-unsupported` — the
 * connected background does not serve PERSONAL projects (D8's verdict codes;
 * only a committed-personal space can classify into it). It reads its own
 * face, never the empty state, and never the stale degradation.
 */
export type ProjectDirectoryState =
  | { status: 'loading' }
  | { status: 'error'; reason?: 'generic' | 'version' | 'personal-unsupported' }
  | { status: 'ready'; stale?: boolean }

/**
 * POO-245: the mounted directory entries PLUS their owning scope. The page
 * keeps one snapshot in state; at render time a `scopeKey` mismatch means
 * the snapshot belongs to ANOTHER account/space (or nothing mounted yet) and
 * is replaced by `projectDirectoryFallbackSnapshot` — a switch can never
 * leak the previous scope's rows.
 */
type ProjectsDirectorySnapshot = {
  scopeKey: string | null
  entries: ProjectDirectoryEntry[]
  state: ProjectDirectoryState
  /** POO-240: the entry-decision object this Home had observed when the wire
   * read that produced these rows was issued. Absent when the rows were
   * promoted from the device cache or reset to loading — provenance unknown.
   * `defaultProjectMissingFromDirectory` compares it with the CURRENT decision
   * by identity: a read issued before that decision was observed cannot vouch
   * for 「还没有项目」. */
  entryDecisionAtRead?: DefaultProjectEntryState
}

type ProjectsRefreshResult =
  | { kind: 'ok'; entries: ProjectDirectoryEntry[] }
  | { kind: 'generic-error' }
  | { kind: 'version-unsupported' }
  | { kind: 'personal-unsupported' }
  | { kind: 'cancelled' }

type ProjectsRefreshInFlight = {
  scopeKey: string
  promise: Promise<ProjectsRefreshResult>
}

export const PROJECT_ENTER_REFRESH_WAIT_MS = 3_000
let projectEnterRefreshWaitMs = PROJECT_ENTER_REFRESH_WAIT_MS

/** Test-only: override the bounded wait for an in-flight directory refresh on card click. */
export function __setProjectEnterRefreshWaitMsForTests(ms: number | null): void {
  projectEnterRefreshWaitMs = ms ?? PROJECT_ENTER_REFRESH_WAIT_MS
}

/**
 * The first frame of a scope, straight from the device cache (HOME-UI-02):
 * cached rows paint ready — no skeleton flash — and a cached EMPTY array is
 * equally verified (an empty `[]` is truthy here): it paints the honest
 * 「还没有项目」 face directly. Only a MISSING store keeps the loading
 * skeleton (HOME-UI-04). Reads localStorage EVERY call; there is
 * deliberately no in-memory layer (tests and the e2e harness clear the
 * cache by deleting the key).
 */
function projectDirectoryFallbackSnapshot(
  scope: { accountId: string; productSpaceId: string } | null,
): ProjectsDirectorySnapshot {
  if (!scope) return { scopeKey: null, entries: [], state: { status: 'ready' } }
  const scopeKey = `${scope.accountId}:${scope.productSpaceId}`
  const cached = readProjectDirectoryCache(scope.accountId, scope.productSpaceId)
  return cached
    ? { scopeKey, entries: cached, state: { status: 'ready' } }
    : { scopeKey, entries: [], state: { status: 'loading' } }
}

/** Case-insensitive name search over the project directory (app-scoped
 * search stays app-only; this one serves the expanded project list). */
export function projectDirectoryMatchesQuery(
  entry: ProjectDirectoryEntry,
  normalizedQuery: string,
): boolean {
  if (!normalizedQuery) return true
  return entry.name.toLocaleLowerCase().includes(normalizedQuery)
}

/**
 * POO-430 U2 — the「上次」line shared by the continue card and every work
 * card: 「{lastPrefix} {title} · {relative time}」. A session without a
 * usable timestamp renders the title only (a fabricated 「刚刚」 would be a
 * lie); an empty title degrades to the bare prefix. Pure — clock and
 * translator are parameters.
 */
export function formatHomeLastSessionLine(
  lastSession: ProjectLastSession,
  now: number,
  translate: (key: string, values?: Record<string, unknown>) => string,
  locale?: string,
): string {
  const head = lastSession.title
    ? `${translate('home.continue.lastPrefix')} ${lastSession.title}`
    : translate('home.continue.lastPrefix')
  const time = lastSession.timestamp !== null
    ? formatHomeRelativeTime(lastSession.timestamp, now, translate, { locale })
    : ''
  return time ? `${head} · ${time}` : head
}

// ─── POO-430 U3 — the card ⋯ menu ───────────────────────────────────────────

/**
 * POO-430 Fix-A (review): the whole-card activation yields to a nested
 * interactive element. Both project cards (continue + work) run this against
 * `event.target` in their onClick/onKeyDown: a click or keypress on the ⋯
 * menu, a menu item, the 继续/开始 button, or any link/form control belongs
 * to THAT element — the card handler returns and the element's own
 * activation (native button click, menu select) proceeds. Key events on
 * nested controls are no longer preventDefault-ed, so they bubble to the
 * window-level shortcuts (TabShell ⌘W/⌘T/⌘1-9, DismissibleLayer Escape).
 */
function cardActivationTargetsNestedControl(event: { target: unknown }): boolean {
  const el = event.target as Element | null
  return Boolean(el && el.closest('button, a, input, textarea, select, [role="menuitem"], [role="menu"]'))
}

/**
 * The hover/keyboard-revealed ⋯ menu of a home project card — the continue
 * card and every work card share this ONE component. Workbench-styled Radix
 * DropdownMenu (the HeaderMenu composition shape: trigger asChild +
 * WorkbenchMenuContent), floated over the card's top-right corner.
 *
 * POO-430 Fix-A (review): no propagation fence. The cards' own
 * onClick/onKeyDown discriminate the event target (any nested interactive
 * element — menu items included — keeps the event; the card handler returns),
 * so a menu activation no longer enters the project AND menu keyboard events
 * bubble to the window-level shortcuts again (the former blanket
 * stopPropagation blocked ⌘W/⌘T/⌘1-9 and Escape while the menu or trigger
 * held focus).
 *
 * Menu contents (POO-430 Fix-B review adjudication: the「我在这个项目是
 * {{role}}」header row is GONE — role display is deferred to the upcoming
 * background member avatar card, and the composed sentence does not survive
 * every locale's grammar; `home.card.menu.roleMine` was removed):
 * - 置顶/取消置顶 writes through the U1 lib (pinProject/unpinProject) and the
 *   caller re-reads the pin order (the directory re-sorts, pins first);
 * - 重命名 enters the project carrying the `settings` panel intent with
 *   focus: 'name' (the sidebar's settings dialog opens with the name input
 *   focused); 项目设置 carries the same intent WITHOUT the focus hint —
 *   the project tab sidebar opens its existing settings dialog (POO-205
 *   C8 R8: the sidebar gear is the one settings surface; the home card kept
 *   no dialog of its own);
 * - 成员 (STRICTLY enterprise — the same gate the ChatPage consumer applies;
 *   a null space kind cannot vouch for a roster and the intent would land
 *   unconsumed) enters carrying the `members` intent; the ChatPage members
 *   panel consumes it.
 */
function ProjectCardMenu({ entry, spaceKind, pinned, onTogglePin, onPanelIntent }: {
  entry: ProjectDirectoryEntry
  /** The ACTIVE space kind. The 成员 item — and the intent behind it —
   * requires the VERIFIED enterprise kind (the ChatPage consumer gates on
   * exactly that); a personal kind only omits the item. */
  spaceKind: 'enterprise' | 'personal' | null
  pinned: boolean
  onTogglePin: (entry: ProjectDirectoryEntry) => void
  onPanelIntent: (entry: ProjectDirectoryEntry, intent: 'settings' | 'members', options?: { focus?: ProjectPanelIntentFocus }) => void
}) {
  const { t } = useTranslation()
  const enterprise = spaceKind !== 'personal'
  const membersAllowed = spaceKind === 'enterprise'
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
        </WorkbenchMenuContent>
      </DropdownMenu>
    </div>
  )
}

// ─── POO-430 U4 — the default-view icon strip ───────────────────────────────

/**
 * One icon-strip entry (space app, device-local app or space-saved row):
 * a 42px icon tile over a two-line clamped name, the whole button opening
 * the app through the caller's existing action. A Radix Tooltip floats the
 * name + description (the name alone when no description exists); the tile
 * chrome (iconUrl image, letter tile or glyph) is the caller's decision —
 * the strip only owns the shared shape.
 *
 * POO-430 Fix-B (review): `disabledTitle` present renders the unavailable
 * look (aria-disabled, muted, default cursor) with the reason as the title.
 * The CLICK PATH IS UNCHANGED — the strip never launches anything itself;
 * the caller's open handler keeps its gate (the existing toast), so the
 * disabled look is presentation over the same fail-closed behavior.
 */
function HomeAppStripItem({ testId, name, description, tile, onOpen, disabledTitle }: {
  testId: string
  name: string
  description?: string | null
  tile: ReactNode
  onOpen: () => void
  /** Reason copy when the entry is not launchable; absent = normal look. */
  disabledTitle?: string | null
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          data-testid={testId}
          aria-disabled={disabledTitle ? true : undefined}
          title={disabledTitle ?? undefined}
          className={'group flex w-[76px] shrink-0 flex-col items-center gap-[6px] rounded-xl p-[4px] outline-none transition-colors duration-150 hover:bg-foreground-5 focus-visible:bg-foreground-5' + (disabledTitle ? ' cursor-default opacity-60' : '')}
          onClick={onOpen}
        >
          <span className="grid size-[42px] flex-none place-items-center overflow-hidden rounded-[13px]"> {/* uio3-exempt: Q14-A 应用图标 tile，13px 角是图标形状组成部分 */}
            {tile}
          </span>
          <span className="line-clamp-2 w-full text-center text-[12px] leading-[1.4] text-foreground-70">
            {name}
          </span>
        </button>
      </TooltipTrigger>
      <TooltipContent side="bottom" className="max-w-[240px]">
        <p className="m-0 font-medium">{name}</p>
        {description ? <p className="m-0 mt-[2px] opacity-80">{description}</p> : null}
      </TooltipContent>
    </Tooltip>
  )
}

// ─── The page ────────────────────────────────────────────────────────────────

/** POO-430 U5 (HOME2-07): the guide card's three steps — literal i18n keys
 * (the typed t() surface), the ordinal IS the step number the click acts on. */
const HOME_GUIDE_STEPS = [
  { step: 1, titleKey: 'home.guide.step1.title', descKey: 'home.guide.step1.desc' },
  { step: 2, titleKey: 'home.guide.step2.title', descKey: 'home.guide.step2.desc' },
  { step: 3, titleKey: 'home.guide.step3.title', descKey: 'home.guide.step3.desc' },
] as const

export function HomePage({ onEnterProject }: {
  /**
   * Optional host-provided entry override (isolated test mounts). Production
   * (POO-205, Spec Q8) enters through the LIGHTWEIGHT path below — publish
   * the active project, land the conversation layout, open the project home;
   * never a space-switch transaction. While absent (tests), the card click
   * is deliberately inert (a silent no-op, never a fake navigation).
   */
  onEnterProject?: (productSpaceId: string) => void
}) {
  const { t, i18n } = useTranslation()
  const workbenchStyle = useClientWorkbenchStyle()
  const launchHandoff = useProductSpaceAppLaunchHandoff()
  // R3 (P11): the home project section reaches the EXISTING ProductSpace
  // context instance (the same provider the launch handoff above reads) —
  // never a second one. onOpenCreateProject is hosted by App.
  const spaceContext = useOptionalProductSpaceContext()
  // H3 (card step 4): the catalog instance is owned by the App-level
  // MemberCatalogProvider — this page CONSUMES the shared surface instead of
  // creating its own useAppCatalog instance.
  const catalog = useMemberCatalog()
  // POO-70 visual review R1 F2: the C2 relations (optional — isolated mounts
  // without the provider simply project no lost circles) feed the H1
  // directory's `lostCircleIds`, so a work whose EVERY circle source was
  // lost to a leave/revocation renders as UNAVAILABLE here instead of as a
  // normal launchable card. Same authority the circle list/detail read.
  const circlesResource = useOptionalMemberCircles()
  // N1 navigation contract: the personal "my circles" entry navigates the
  // client-page route stack. Optional: surfaces mounted without the App's
  // provider tree (isolated tests) fall back to the local circles card.
  const clientPage = useOptionalClientPage()
  // U4: the version-unsupported error face offers a「检查客户端更新」shortcut
  // through the App shell's existing settings navigation ONLY when the host
  // provides it (the AppShell context owner). Without it the face keeps just
  // the expandable local guide — never a dead navigation button.
  // POO-430 U2: the same context also carries the signed-in account identity
  // (currentAdminUser) the hero greeting addresses the member by — the same
  // source the TopBar account menu reads.
  const appShellContext = useOptionalAppShellContext()
  const settingsNavigationAvailable = appShellContext !== null
  // POO-487: greeting = personal-context display chain (displayName → masked
  // phone); never the username (乱码退场).
  const selfIdentity = useSelfIdentity()
  const homeGreetingName = selfIdentity.personalLabel
  // POO-205 C9 (R12): the reconciliation needs the jotai store (tab atoms)
  // and the workspace scope (the per-project last-selected cleanup). Read
  // once at the top; the successful directory read below is the authority.
  const appShellForReconcile = useOptionalAppShellContext()
  // U4: expand/collapse state of the in-place version guide (「查看更新指引」
  // → service/admin explanation + optional client-update shortcut). Local and
  // transient: a fresh error face starts collapsed.
  const [versionGuideOpen, setVersionGuideOpen] = useState(false)
  const [showCirclesCard, setShowCirclesCard] = useState(false)
  const [uninstallTarget, setUninstallTarget] = useState<CatalogApp | null>(null)
  const [preserveData, setPreserveData] = useState(true)
  // C12 (R14): publish and delete are EXPLICIT confirmed steps on the
  // 我的应用 rows — publish makes the app space-visible, delete removes the
  // row (and withdraws the shared entry with it). Local and transient.
  const [publishConfirmTarget, setPublishConfirmTarget] = useState<MyAppSummary | null>(null)
  const [deleteConfirmTarget, setDeleteConfirmTarget] = useState<MyAppSummary | null>(null)
  // Directory toolbar state: search, source filter and sort.
  const [query, setQuery] = useState('')
  const [sourceFilter, setSourceFilter] = useState('all')
  const [sortMode, setSortMode] = useState<HomeAppSortMode>('recent')
  // Local hide/restore updates the current directory immediately; usage
  // ranking stays fixed until the member returns to Home.
  const [hiddenVersion, setHiddenVersion] = useState(0)
  // POO-430 U4: the apps region's view state — the DEFAULT view is the icon
  // strip; the complete directory (toolbar/grid/我的应用 partition) expands
  // in-home behind the「全部应用」link. Local and transient (not persisted —
  // every mount lands on the strip), and toggling NEVER resets the
  // search/filter state (the strip reads the full unfiltered directory; the
  // expanded toolbar keeps its query).
  const [appsDirectoryExpanded, setAppsDirectoryExpanded] = useState(false)

  const activeProductSpace = catalog.productSpace?.activeProductSpace
  const spaceKind = activeProductSpace?.kind ?? null
  const usageContextKey = createHomeQuickAccessContextKey(
    catalog.productSpace?.productSpaceContextKey,
  )
  const usageContextKeyRef = useRef(usageContextKey)
  usageContextKeyRef.current = usageContextKey

  // H1 projection: the authoritative full directory of the CURRENT space,
  // with loading/vacuum/error/denied/offline as distinct phases. F2: the C2
  // restricted-circle ids mark the corresponding creator_circle sources lost
  // (the leave/revocation projection of §13.5: only the LAST valid source
  // failing blocks a work).
  const entitlementNow = useMemberCircleClock(circlesResource?.memberships ?? circlesResource?.circles ?? [])
  const lostCircleIds = useMemo(
    () => selectLostCircleAuthorizationIds(
      circlesResource?.circles ?? [],
      circlesResource?.memberships ?? [],
      entitlementNow,
    ),
    [circlesResource?.circles, circlesResource?.memberships, entitlementNow],
  )
  const directory = useMemo<HomeAppDirectory>(
    () => selectHomeAppDirectory(catalog.state.catalog, {
      accountId: catalog.productSpace?.accountId ?? null,
      productSpaceId: catalog.productSpace?.activeProductSpaceId ?? null,
      spaceKind,
      loading: catalog.state.loading,
      errorCode: catalog.state.errorCode,
      accessMode: catalog.state.accessMode,
      // POO-205: the trusted projection's member-row index splits the
      // 我的应用 entries into their own partition.
      memberCatalogEntryIds: new Set(Object.keys(catalog.state.memberCatalogEntryIds ?? {})),
      lostCircleIds,
    }),
    [
      catalog.productSpace?.accountId,
      catalog.productSpace?.activeProductSpaceId,
      catalog.state.accessMode,
      catalog.state.catalog,
      catalog.state.errorCode,
      catalog.state.loading,
      catalog.state.memberCatalogEntryIds,
      lostCircleIds,
      spaceKind,
    ],
  )
  const phase = directory.phase

  // ── The project directory (POO-205 Spec Q1/Q3/Q8) ────────────────────────
  // A project is a LIGHTWEIGHT entity inside ONE organization: the directory
  // is the CURRENT committed organization's projects (pm:listProjects) —
  // enterprise spaces are organizations now, and the old "enterprise space
  // with enterpriseKind==='project'" projection is gone. On a personal home
  // there is no project scope: the section renders the honest org-required
  // face instead of a directory that could only fail. Loading, failure and
  // the version-unsupported face stay distinct states and NEVER render as
  // 「还没有项目」 (P4).
  //
  // POO-245 HOME-UI-02…05: the LAST successful directory is persisted per
  // account+space (`lib/project-directory`), so a mount renders the cached
  // cards FIRST (no skeleton flash) and refreshes against the wire in the
  // background; a failed refresh over retained entries shows them under the
  // stale banner instead of the error face. The snapshot carries its
  // scopeKey so an account/space switch can never leak the previous scope's
  // rows — a mismatch falls back to THIS scope's cache (or the skeleton).
  const projectsAccountId = catalog.productSpace?.accountId ?? spaceContext?.accountId ?? null
  const committedSpace = spaceContext?.activeProductSpace ?? catalog.productSpace?.activeProductSpace ?? null
  // POO-269 U7a (PSP-02): the directory scope is EITHER committed space —
  // an enterprise space keeps the r1 organization envelope verbatim; a
  // personal space addresses the account's own projects with the strict
  // {accountId, productSpaceId} scope (no organizationEnterpriseId key).
  const projectsOrgScope = useMemo<PmListProjectsInputR2 | null>(() => (
    projectsAccountId && committedSpace
      ? (committedSpace.kind === 'enterprise'
        ? {
          accountId: projectsAccountId,
          productSpaceId: committedSpace.id,
          organizationEnterpriseId: committedSpace.enterpriseId,
        }
        : {
          accountId: projectsAccountId,
          productSpaceId: committedSpace.id,
        })
      : null
  ), [committedSpace, projectsAccountId])
  // Render-time scope guard: entries+state of ANOTHER account/space never
  // paint, not even for the frame before the effect below promotes the
  // current scope into the snapshot state. The fallback reads the store
  // fresh every time (no in-memory layer — tests and the harness clear the
  // cache by deleting the localStorage key).
  const projectsScopeKey = projectsOrgScope
    ? `${projectsOrgScope.accountId}:${projectsOrgScope.productSpaceId}`
    : null
  const [projectsSnapshot, setProjectsSnapshot] = useState<ProjectsDirectorySnapshot>({
    scopeKey: null,
    entries: [],
    state: { status: 'ready' },
  })
  const [projectsRefreshing, setProjectsRefreshing] = useState(false)
  const projectsView = projectsSnapshot.scopeKey === projectsScopeKey
    ? projectsSnapshot
    : projectDirectoryFallbackSnapshot(projectsOrgScope)
  const { entries: projectEntries, state: projectsState } = projectsView
  const jotaiStore = useStore()
  // POO-240 U3 (P6): the empty state waits for the default-project ENTRY
  // decision of THIS account+space (both space kinds — the key derivation is
  // scope-generic; personal spaces never go pending in this build, the
  // enterprise first entry may still be reading the marker / creating the
  // default project). While it runs, a verified-empty directory keeps the
  // loading skeleton instead of flashing 「还没有项目」.
  const projectsEntryContextKey = projectsAccountId && committedSpace
    ? createProductSpaceContextKey(projectsAccountId, committedSpace.id)
    : null
  // M1 (review): useAtomValue only SUBSCRIBES in a passive effect, so the
  // atom value read during the FIRST render always predates the entry hook's
  // layout-phase `pending` write — in production both mount in ONE commit
  // with TabShell already hydrated, and React paints before the passive
  // subscription could re-render: a cached-empty scope flashed 「还没有项目」
  // for one frame. The first commit of a COMMITTED scope therefore treats the
  // decision as RUNNING by default, and the layout effect below re-renders
  // right after the layout phase (the store read then lands AFTER the hook's
  // layout-phase write, still before the first paint).
  // U5 (real Electron, create-failed): the gate must never LATCH. The earlier
  // version armed from a single layout-effect read that only re-ran on a key
  // change — a Home that mounted while the entry was pending (AppShell mounts
  // the hook first, the home tab later) stayed armed forever and the skeleton
  // never released when the entry settled `aborted`. The decision is now read
  // from the store on EVERY render; `entryGateConfirmedKey` only covers the
  // first commit of a key (blind until its layout phase has finished), and
  // the subscription below re-renders on every settle.
  const defaultProjectEntryStates = useAtomValue(defaultProjectEntryStateAtom)
  // POO-240: the decision of THIS scope. Assigned to the ref during render (the
  // same render-time-ref idiom as `latestProjectsScopeKeyRef`) so the directory
  // effect stamps every wire read with the decision observed when it is issued.
  const scopeEntryDecision = projectsEntryContextKey !== null
    ? defaultProjectEntryStates[projectsEntryContextKey]
    : undefined
  const latestEntryDecisionRef = useRef<DefaultProjectEntryState | undefined>(undefined)
  latestEntryDecisionRef.current = scopeEntryDecision
  const [entryGateConfirmedKey, setEntryGateConfirmedKey] = useState<string | null>(null)
  const defaultProjectEntryPending = projectsEntryContextKey !== null && (
    entryGateConfirmedKey !== projectsEntryContextKey
    || jotaiStore.get(defaultProjectEntryStateAtom)[projectsEntryContextKey]?.status === 'pending'
  )
  useLayoutEffect(() => {
    setEntryGateConfirmedKey(projectsEntryContextKey)
  }, [projectsEntryContextKey])
  // One skeleton face, shared by the P4 loading gate and the entry-pending
  // window above.
  const projectLoadingSkeleton = (
    <div
      className="grid grid-cols-1 gap-[16px] min-[761px]:grid-cols-2 min-[1081px]:grid-cols-3"
      data-testid="home-project-loading"
    >
      {[0, 1].map(index => (
        <div
          key={index}
          aria-hidden="true"
          className="h-[96px] animate-pulse rounded-2xl border border-foreground/10 bg-surface client-material-card motion-reduce:animate-none"
        />
      ))}
    </div>
  )
  const isMountedRef = useRef(true)
  useEffect(() => {
    isMountedRef.current = true
    return () => { isMountedRef.current = false }
  }, [])
  const latestProjectsScopeKeyRef = useRef<string | null>(projectsScopeKey)
  latestProjectsScopeKeyRef.current = projectsScopeKey
  const projectsScopeEpochRef = useRef(0)
  // POO-245 R3: advance the epoch ONLY on real scope transitions (or unmount),
  // NEVER on same-scope directory re-fetches (e.g. background
  // refreshProductSpaces creating a fresh activeProductSpace reference).
  useEffect(() => {
    projectsScopeEpochRef.current += 1
    return () => { projectsScopeEpochRef.current += 1 }
  }, [projectsScopeKey])
  // U14: the negotiated summary's display kind PER SPACE (`enterpriseKind`),
  // verbatim from the R3 wire type — the identity bar classifies the CURRENT
  // committed space from this map and NEVER from the name. (POO-205: after
  // the one-shot migration every enterprise is an organization; the R3
  // metadata remains the switcher/identity-bar source.)
  const [spaceKindsById, setSpaceKindsById] = useState<Record<string, 'organization' | 'project'>>({})
  const [projectsReloadTick, setProjectsReloadTick] = useState(0)
  const reloadProjects = useCallback(() => setProjectsReloadTick(tick => tick + 1), [])
  // U14 identity classification keeps its account-scoped negotiated read.
  useEffect(() => {
    if (!projectsAccountId) {
      setSpaceKindsById({})
      return
    }
    let cancelled = false
    void (async () => {
      try {
        const response = await window.electronAPI.pmListProductSpacesR3({ accountId: projectsAccountId })
        if (cancelled) return
        const kinds: Record<string, 'organization' | 'project'> = {}
        for (const summary of response.enterpriseSummaries) {
          kinds[summary.productSpaceId] = summary.enterpriseKind
        }
        setSpaceKindsById(kinds)
      } catch {
        if (cancelled) return
        // Fail closed on the identity classification: a failed read leaves
        // the committed space UNCLASSIFIED (neutral face), never a stale
        // guess.
        setSpaceKindsById({})
      }
    })()
    return () => { cancelled = true }
  }, [projectsAccountId])
  // POO-245 review (adjudicated & R2): the refresh promise is tagged with its
  // owning scopeKey so a card click only awaits the CURRENT scope's in-flight
  // read, and resolves with a discriminated result so cancelled or
  // version-unsupported reads abort entry instead of entering with stale rows.
  const projectsRefreshInFlightRef = useRef<ProjectsRefreshInFlight | null>(null)
  // POO-240: the decision object under which the LATEST directory read of this
  // mount was issued — the companion effect below issues a read only while no
  // read has been issued under the current decision.
  const latestReadEntryDecisionRef = useRef<DefaultProjectEntryState | undefined>(undefined)
  // The directory itself: the committed organization's projects. Cache-first
  // (POO-245 HOME-UI-02/03): the first frame for a scope already painted from
  // the render-time fallback above; this effect only PROMOTES that value into
  // the snapshot state, then refreshes against the wire WITHOUT flipping a
  // mounted list back to loading (no skeleton flash over live cards). A
  // generic failed refresh over device truth (ready state, including verified
  // empty `[]`) keeps it under the stale banner; the version-unsupported face
  // and a failure with no cached/verified truth keep the explicit error faces.
  useEffect(() => {
    if (!projectsOrgScope) {
      projectsRefreshInFlightRef.current = null
      setProjectsRefreshing(false)
      setProjectsSnapshot({ scopeKey: null, entries: [], state: { status: 'ready' } })
      return
    }
    const scopeKey = `${projectsOrgScope.accountId}:${projectsOrgScope.productSpaceId}`
    let cancelled = false
    let resolveCancelled!: (result: ProjectsRefreshResult) => void
    const cancelledPromise = new Promise<ProjectsRefreshResult>(resolve => {
      resolveCancelled = resolve
    })
    // POO-245 review: read the store OUTSIDE the updater — one shared
    // initial serves BOTH a scope switch and a fresh-error retry, and a
    // state updater never touches localStorage.
    const initial = projectDirectoryFallbackSnapshot(projectsOrgScope)
    setProjectsSnapshot(current => {
      if (current.scopeKey !== scopeKey) return initial
      // Same-scope re-fetch: live faces keep their rows/state — EXCEPT an
      // error face, which retries from the honest loading skeleton (the old
      // face sat frozen over a hung request and its retry button could fire
      // repeats). An error snapshot holds no rows.
      if (current.state.status === 'error') {
        return { scopeKey, entries: [], state: { status: 'loading' } }
      }
      return current
    })
    setProjectsRefreshing(true)
    const entryDecisionAtRead = latestEntryDecisionRef.current
    latestReadEntryDecisionRef.current = entryDecisionAtRead
    // Assigned right after the read is issued (the IIFE may even finish
    // synchronously on a throwing bridge, hence the late binding).
    let inFlight: ProjectsRefreshInFlight | null = null
    const refresh = (async (): Promise<ProjectsRefreshResult> => {
      try {
        const response = await window.electronAPI.pmListProjects(projectsOrgScope)
        if (cancelled) return { kind: 'cancelled' }
        // POO-269 D11: every wire row — enterprise or personal — enters
        // renderer state through the ONE normalization; the directory row
        // only adds memberCount on top of it.
        const entries: ProjectDirectoryEntry[] = response.projects.map(project => {
          const normalized = toLightweightProjectInput(project, projectsOrgScope.productSpaceId)
          return {
            id: normalized.id,
            name: normalized.name,
            role: normalized.myRole,
            purpose: normalized.purpose,
            instructions: normalized.instructions,
            memberCount: project.memberCount,
            organizationEnterpriseId: normalized.organizationEnterpriseId,
            organizationProductSpaceId: normalized.organizationProductSpaceId,
            // POL-379 (POO-358): an r3 answer's policy travels with the row
            // (the settings view renders the 单选项 from it). `null` (the r1
            // normalization) and `undefined` (a personal row) both drop the
            // key — the directory row speaks "unknown" through ABSENCE.
            ...(normalized.fileEditPolicy
              ? { fileEditPolicy: normalized.fileEditPolicy }
              : {}),
          }
        })
        setProjectsSnapshot({ scopeKey, entries, state: { status: 'ready' }, entryDecisionAtRead })
        // HOME-UI-02/05: persist the verified directory — an EMPTY result is
        // ALSO verified (the projects were really deleted / the member was
        // really removed) and must OVERWRITE the cache. Skipping the write
        // would leave the old rows on disk, and every following mount would
        // flash them until the refresh returned — exactly the flicker this
        // cache exists to kill.
        rememberProjectDirectory(projectsOrgScope.accountId, projectsOrgScope.productSpaceId, entries)
        // P12-5: cache the fetched introductions so the session-creation path
        // can attach the SAME authoritative purpose to new project sessions
        // (POO-205: keyed by the PROJECT id — the sessions' immutable
        // binding).
        if (projectsAccountId) {
          rememberProjectPurposes(projectsAccountId, entries)
        }
        // POO-205 C9 (R12): a SUCCESSFUL read is the directory authority —
        // every open project tab the list no longer carries closes here with
        // one toast (deleted or no-longer-a-member; not distinguished). A
        // failed read never reaches this, so a network blip cannot strip tabs.
        reconcileOpenProjectTabs(jotaiStore, {
          visibleProjects: response.projects,
          workspaceId: appShellForReconcile?.activeWorkspaceId ?? null,
        })
        return { kind: 'ok', entries }
      } catch (error) {
        if (cancelled) return { kind: 'cancelled' }
        const code = readRpcErrorCode(error)
        // POO-269 D18 (UI-3): the personal-unsupported verdict is decided
        // BEFORE the version face — `contract_version_unsupported` is BOTH
        // the legacy version-face trigger and one of D8's verdict codes, and
        // in a PERSONAL space it means the background does not serve personal
        // projects (not a client-version problem). The new reason exists ONLY
        // for a committed-personal scope, so the enterprise classification is
        // byte-for-byte what it was. The verdict is per-call truth: no
        // localStorage directory write rides it (and this catch never writes).
        const personalUnsupported = projectsOrgScope !== null
          && !('organizationEnterpriseId' in projectsOrgScope)
          && isPersonalProjectsUnsupportedError(code)
        const versionUnsupported = !personalUnsupported && code === 'contract_version_unsupported'
        setProjectsSnapshot(current => {
          if (current.scopeKey !== scopeKey) return current
          // Adjudicated (review R1 & R2): the VERSION face is its own truthful
          // state and WINS over the cache degradation — retrying the same
          // wire cannot fix an unsupported negotiation (P4/U4). A generic
          // failure over a ready directory (cached or previously wire-verified,
          // including an empty `[]` org) degrades to the stale banner instead;
          // a cold-start/retry loading state has no verified truth and lands on
          // the explicit error face with cleared entries.
          // POO-269 D18: the personal-unsupported verdict sits at the VERSION
          // face's level and beats the cache degradation too — cached cards
          // never render under it (the verdict is per-call, not transient).
          if (!personalUnsupported && !versionUnsupported && current.state.status === 'ready') {
            return {
              scopeKey,
              entries: current.entries,
              state: { status: 'ready', stale: true },
              entryDecisionAtRead: current.entryDecisionAtRead,
            }
          }
          return {
            scopeKey,
            entries: [],
            state: {
              status: 'error',
              reason: personalUnsupported
                ? 'personal-unsupported'
                : versionUnsupported
                  ? 'version'
                  : 'generic',
            },
          }
        })
        return personalUnsupported
          ? { kind: 'personal-unsupported' }
          : versionUnsupported
            ? { kind: 'version-unsupported' }
            : { kind: 'generic-error' }
      } finally {
        if (!cancelled && isMountedRef.current) {
          setProjectsRefreshing(false)
        }
        // POO-240: release the slot SYNCHRONOUSLY — the companion effect below
        // runs in the commit that observes `projectsRefreshing === false` and
        // must already see that no read is in flight (the promise's own
        // `finally` lands a microtask later).
        if (inFlight !== null && projectsRefreshInFlightRef.current === inFlight) {
          projectsRefreshInFlightRef.current = null
        }
      }
    })()
    inFlight = { scopeKey, promise: Promise.race([refresh, cancelledPromise]) }
    projectsRefreshInFlightRef.current = inFlight
    void inFlight.promise.finally(() => {
      if (projectsRefreshInFlightRef.current === inFlight) {
        projectsRefreshInFlightRef.current = null
      }
    })
    return () => {
      cancelled = true
      resolveCancelled({ kind: 'cancelled' })
      if (projectsRefreshInFlightRef.current === inFlight) {
        projectsRefreshInFlightRef.current = null
      }
    }
  }, [projectsAccountId, projectsOrgScope, projectsReloadTick])
  // U14: the identity-bar category of the CURRENT committed space. Personal
  // spaces classify from the space kind itself; enterprise spaces classify
  // strictly from the negotiated summary (organization aggregate vs project)
  // — anything the summary does not verify stays the neutral「当前空间」face.
  const spaceCategory: HomeSpaceCategory = spaceKind === 'personal'
    ? 'personal'
    : (() => {
        const activeSpaceId = spaceContext?.activeProductSpaceId
          ?? catalog.productSpace?.activeProductSpaceId
          ?? null
        const verifiedKind = activeSpaceId === null ? undefined : spaceKindsById[activeSpaceId]
        return verifiedKind === 'organization' || verifiedKind === 'project' ? verifiedKind : 'unknown'
      })()
  // Device-local visit order (P3): most recent successful entry first. Read
  // per mounted account; a successful entry writes through
  // recordProjectVisit (B4b/project-entry), so the order refreshes on the
  // next mount of the page.
  const projectVisits = useMemo<ProjectVisitRecord[]>(
    () => (projectsAccountId ? readProjectVisitOrder(projectsAccountId) : []),
    [projectsAccountId],
  )
  // POO-430 U1: the device pin order reorders the directory (a USER
  // preference only) — the continue card and the grid share the same order.
  // POO-430 U3: a ⋯-menu pin/unpin writes through the lib and bumps
  // `projectPinsVersion`, so the re-read below recomputes WITHOUT a remount —
  // the same bump-and-reread state idiom `projectsReloadTick` uses for the
  // wire directory.
  const [projectPinsVersion, setProjectPinsVersion] = useState(0)
  const projectPins = useMemo<ProjectPinRecord[]>(
    () => (projectsAccountId ? readProjectPins(projectsAccountId) : []),
    [projectPinsVersion, projectsAccountId],
  )
  // The pinned id set the card menus read for their 置顶/取消置顶 label.
  const projectPinnedIds = useMemo(
    () => new Set(projectPins.map(pin => pin.productSpaceId)),
    [projectPins],
  )
  const sortedProjects = useMemo(
    () => sortProjectDirectory(projectEntries, projectVisits, i18n.language, projectPins),
    [i18n.language, projectEntries, projectVisits, projectPins],
  )
  // POO-430 Fix-B (review): the「继续上次」card reads the visit-order LEADER —
  // a pin is a USER display preference for the work-card grid, it must not
  // monopolize "continue last" (a pinned month-old project is not what the
  // member was last working on). Same sort discipline as the grid, WITHOUT
  // the pin table (the `pins` parameter is optional — omitting it yields the
  // pure visit-recency order).
  const visitOrderedProjects = useMemo(
    () => sortProjectDirectory(projectEntries, projectVisits, i18n.language),
    [i18n.language, projectEntries, projectVisits],
  )
  // POO-430 Fix-A (review): the session facts SUBSCRIBE through the derived
  // per-project index (atoms/home-session-index.ts) instead of the U2
  // mount-time snapshot — the home mounts under the App splash BEFORE the
  // session list lands, and the frozen snapshot painted every card as
  // 「0 个对话」/「还没有对话」 until the member left and came back. The index
  // re-derives on every meta-map write (a message tick re-renders the home
  // with current facts — the accepted trade), pre-groups per project so the
  // per-card read is a bucket lookup, and keeps the not-yet-fed map reading
  // as "no sessions" without latching. The resolvers stay in
  // lib/project-last-session.ts — ONE shared definition serves the continue
  // card and every work card.
  const homeSessionIndex = useAtomValue(homeProjectSessionIndexAtom)
  const sessionFactsFor = useCallback((projectId: string): { lastSession: ProjectLastSession | null; chatsCount: number } => {
    const metas = homeSessionIndex.get(projectId) ?? []
    return {
      lastSession: resolveProjectLastSession(metas, projectId),
      chatsCount: countProjectVisibleSessions(metas, projectId),
    }
  }, [homeSessionIndex])
  // POO-430 U2 — the「继续上次」card: the FIRST entry of the visit-ordered
  // directory (Fix-B: pins re-order the GRID only, never this card), with
  // its most recent real conversation. Rendered between the hero and the
  // projects section whenever the directory is non-empty; the section query
  // does not affect it (the card speaks for the directory, not the
  // search-filtered view).
  const continueEntry = visitOrderedProjects.length > 0 ? visitOrderedProjects[0]! : null
  const continueFacts = continueEntry ? sessionFactsFor(continueEntry.id) : null
  const continueLastSession = continueFacts?.lastSession ?? null
  const continueTargetSessionId = continueLastSession?.sessionId ?? undefined
  // POO-240 (U5 real-Electron evidence): a Home mounted after the default
  // project was created painted the CACHED empty directory as 「还没有项目」
  // for the frames before its own wire read returned — the entry decision had
  // already settled, so the「判定中」skeleton no longer covered that window.
  // A directory read issued BEFORE this Home observed the settled decision (or
  // promoted from the cache — provenance unknown) cannot vouch for
  // 「还没有项目」 when the decision says this scope HAS a default project
  // (`targetProjectId`): with zero rows such a snapshot is stale BY PROVENANCE
  // and holds the loading skeleton instead. Provenance is the IDENTITY of the
  // decision object observed when the read was issued — never the clock, which
  // can step backwards. A read issued under the current decision is
  // authoritative even when it comes back empty (the default project was
  // deleted) — so this never latches.
  const defaultProjectMissingFromDirectory = sortedProjects.length === 0
    && projectsState.status === 'ready'
    && scopeEntryDecision?.status === 'settled'
    && scopeEntryDecision.targetProjectId !== null
    && projectsView.entryDecisionAtRead !== scopeEntryDecision
  useEffect(() => {
    if (!defaultProjectMissingFromDirectory || !projectsScopeKey) return
    // A read was already issued under THIS decision: whatever it returns is
    // the authoritative directory (empty included) — nothing more to issue.
    if (latestReadEntryDecisionRef.current === scopeEntryDecision) return
    // An earlier read is still in flight: re-run when it ends (the
    // `projectsRefreshing` dependency) instead of racing it.
    if (projectsRefreshInFlightRef.current?.scopeKey === projectsScopeKey) return
    reloadProjects()
  }, [defaultProjectMissingFromDirectory, scopeEntryDecision, projectsScopeKey, projectsRefreshing, reloadProjects])
  const [projectsExpanded, setProjectsExpanded] = useState(false)
  const [projectQuery, setProjectQuery] = useState('')
  const normalizedProjectQuery = projectQuery.trim().toLocaleLowerCase()
  // U9: an active (non-blank) query shows EVERY match over the full
  // authorized set — the two-row capacity truncation and the expand/collapse
  // controls are suspended for the duration (and nothing may implicitly
  // erase the query; only clearing it does).
  const projectQueryActive = normalizedProjectQuery.length > 0
  // U9: the project query belongs to ONE account's directory — an account
  // change clears it. The expand/collapse preference is a device display
  // preference and is deliberately NOT touched here.
  const previousProjectsAccountIdRef = useRef(projectsAccountId)
  useEffect(() => {
    if (previousProjectsAccountIdRef.current !== projectsAccountId) {
      previousProjectsAccountIdRef.current = projectsAccountId
      setProjectQuery('')
    }
  }, [projectsAccountId])
  const filteredProjects = useMemo(
    () => sortedProjects.filter(entry => projectDirectoryMatchesQuery(entry, normalizedProjectQuery)),
    [normalizedProjectQuery, sortedProjects],
  )
  // Capacity (P3): two rows of cards at the frozen breakpoints — 2×(1|2|3)
  // columns. Collapsed overflow hides via the SAME responsive classes the
  // grid uses, so no JS breakpoint listener can drift from the layout. U9:
  // an active query suspends the truncation — every match renders.
  const cardVisibilityClass = (index: number): string => {
    if (projectQueryActive || projectsExpanded || index < 2) return ''
    // C11 collapse fix: the visibility variants restore `flex` (the card's
    // own display), never `block` — a `:block` variant overrode the card's
    // base `flex` at ≥761px and collapsed the flex-col card (title/meta rows
    // stacked as blocks). Truncation semantics and breakpoints unchanged.
    if (index < 4) return 'hidden min-[761px]:flex'
    return 'hidden min-[761px]:hidden min-[1081px]:flex'
  }
  const projectsOverflow = sortedProjects.length > 2
  const expandRowClass = sortedProjects.length > 6
    ? ''
    : sortedProjects.length > 4
      ? 'min-[1081px]:hidden'
      : 'min-[761px]:hidden'

  /**
   * POO-205 (Spec Q8): entering a project of the CURRENT committed
   * organization is a LIGHTWEIGHT navigation — publish the active project,
   * land the conversation layout, open the project home (detail). Never a
   * space-switch transaction: the directory only lists the committed
   * organization's projects, so `onRequestSwitch` has nothing to do here.
   * The host-provided override (isolated test mounts) keeps its shape.
   */
  const [enteringProject, setEnteringProject] = useState<{ scopeKey: string; projectId: string } | null>(null)
  // POO-430 U2 — the continue card's derived faces (read at render time,
  // same rules as the grid cards below): the「已打开」dot rides the ENTERED
  // project (the active-project bus), the busy face is the TARGET card only,
  // and the relative-time clock is captured once per render so every「上次」
  // row on the page reads the same instant.
  const continueNow = Date.now()
  const continueIsCurrent = continueEntry !== null
    && projectsOrgScope !== null
    && getActiveProjectFor(projectsAccountId ?? '', projectsOrgScope.productSpaceId)?.projectId === continueEntry.id
  const continueCardEntering = continueEntry !== null
    && enteringProject !== null
    && enteringProject.scopeKey === projectsScopeKey
    && enteringProject.projectId === continueEntry.id
  // React state is presentation only: two clicks can arrive before re-render
  // (mirroring useMemberAppActions' inFlight ref guard).
  const enteringProjectRef = useRef<{ token: symbol; projectId: string; scopeKey: string } | null>(null)
  // POO-205 C8 (R8): the home card's settings button is retired — the ONE
  // settings entry is the project tab sidebar's gear (ProjectTabSidebar), so
  // an edited project is re-read by the tab that is already open.
  const handleEnterProject = useCallback((entry: ProjectDirectoryEntry, options?: { targetSessionId?: string; panelIntent?: 'settings' | 'members'; panelIntentFocus?: ProjectPanelIntentFocus }) => {
    if (onEnterProject) {
      onEnterProject(entry.id)
      return
    }
    const accountId = projectsAccountId
    if (!accountId || projectsOrgScope === null) return
    const clickedScopeKey = `${accountId}:${projectsOrgScope.productSpaceId}`
    if (enteringProjectRef.current !== null && enteringProjectRef.current.scopeKey === clickedScopeKey) return
    const clickedEpoch = projectsScopeEpochRef.current
    const enterToken = Symbol('enter-project')
    enteringProjectRef.current = { token: enterToken, projectId: entry.id, scopeKey: clickedScopeKey }
    setEnteringProject({ scopeKey: clickedScopeKey, projectId: entry.id })
    // POO-245 review (adjudicated, R2 & R3): a cached card can lag an IN-FLIGHT
    // refresh — its name/purpose/instructions/role are snapshot-ed into the
    // project tab on entry. The busy face shows immediately; wait (under one
    // shared deadline) only for matching-scope refreshes, following a
    // same-scope replacement refresh when the prior one is superseded, and
    // aborting on unmount, real scope/epoch change, version-unsupported, or
    // personal-unsupported (POO-269 D18). A generic failure or timeout falls
    // back to the cached copy; any rejection is contained and busy state
    // always clears in finally.
    const inFlight = projectsRefreshInFlightRef.current
    let currentInFlight: ProjectsRefreshInFlight | null =
      inFlight && inFlight.scopeKey === clickedScopeKey ? inFlight : null
    void (async () => {
      try {
        let targetRow = entry
        const deadline = Date.now() + projectEnterRefreshWaitMs
        while (currentInFlight) {
          const remainingMs = deadline - Date.now()
          if (remainingMs <= 0) break
          let timeoutId: ReturnType<typeof setTimeout> | undefined
          const timeoutPromise = new Promise<{ kind: 'timeout' }>(resolve => {
            timeoutId = setTimeout(() => { resolve({ kind: 'timeout' }) }, remainingMs)
          })
          let refreshResult: ProjectsRefreshResult | { kind: 'timeout' }
          try {
            refreshResult = await Promise.race([currentInFlight.promise, timeoutPromise])
          } finally {
            if (timeoutId !== undefined) clearTimeout(timeoutId)
          }
          if (
            !isMountedRef.current
            || latestProjectsScopeKeyRef.current !== clickedScopeKey
            || projectsScopeEpochRef.current !== clickedEpoch
          ) {
            return
          }
          if (refreshResult.kind === 'version-unsupported' || refreshResult.kind === 'personal-unsupported') {
            // POO-269 D18: the personal-unsupported verdict aborts entry like
            // the version one — a cached card must not enter a project the
            // background says it cannot serve.
            return
          }
          if (refreshResult.kind === 'ok') {
            targetRow = refreshResult.entries.find(candidate => candidate.id === entry.id) ?? entry
            break
          }
          if (refreshResult.kind === 'generic-error' || refreshResult.kind === 'timeout') {
            break
          }
          // Same scope & epoch cancellation: follow a same-scope replacement
          // refresh under the shared deadline; otherwise fall back to cache.
          const nextInFlight = projectsRefreshInFlightRef.current
          if (
            nextInFlight
            && nextInFlight !== currentInFlight
            && nextInFlight.scopeKey === clickedScopeKey
            && deadline - Date.now() > 0
          ) {
            currentInFlight = nextInFlight
            continue
          }
          break
        }
        // POO-430 Fix-A (review): the panel intent is enqueued ONLY here —
        // every guard above passed and the entry is about to execute. The
        // former "enqueue first, enter after" order left a residue whenever an
        // entry aborted silently (no scope, in-flight guard, unmount, epoch
        // change, version/personal-unsupported, a null lightweight entry): no
        // consumer would ever see it, and the SAME session entering that
        // project later popped a surprise panel. An enqueue past this point
        // rides a live entry; the null/throw paths below clear it.
        if (options?.panelIntent) {
          enqueueProjectPanelIntent(jotaiStore, targetRow.id, options.panelIntent, options.panelIntentFocus ? { focus: options.panelIntentFocus } : undefined)
        }
        const enteredRef = await enterProjectLightweight(accountId, {
          id: targetRow.id,
          organizationProductSpaceId: targetRow.organizationProductSpaceId,
          name: targetRow.name,
          ...(targetRow.purpose ? { purpose: targetRow.purpose } : {}),
          ...(targetRow.instructions ? { instructions: targetRow.instructions } : {}),
          // POO-269 D11: the directory row carries the enterprise id only for
          // an enterprise project; a personal row omits the key.
          ...(targetRow.organizationEnterpriseId !== undefined
            ? { organizationEnterpriseId: targetRow.organizationEnterpriseId }
            : {}),
          // POL-379 (POO-358): the row's policy rides the entry — without it
          // the tab payload and the active ref lose the key on every re-enter
          // and the settings view falls back to its read-only posture.
          ...(targetRow.fileEditPolicy !== undefined
            ? { fileEditPolicy: targetRow.fileEditPolicy }
            : {}),
          myRole: targetRow.role,
        },
        // POO-430 U2: the continue card forces the landing to the most recent
        // real conversation (one-shot, consumed by the landing invariant);
        // plain card entries keep the stored-selection semantics.
        jotaiStore,
        options?.targetSessionId ? { targetSessionId: options.targetSessionId } : undefined)
        // A null entry (the lightweight guard refused: account/space identity
        // gap) aborted AFTER the enqueue — clear so no consumer ever opens a
        // panel for an entry that never landed.
        if (enteredRef === null && options?.panelIntent) {
          clearProjectPanelIntent(jotaiStore)
        }
      } catch {
        // Fail closed: keep rejection contained so card clicks never leak
        // unhandled rejections; the finally block restores idle UI state.
        // The entry never landed — clear any intent enqueued for it.
        if (options?.panelIntent) {
          clearProjectPanelIntent(jotaiStore)
        }
      } finally {
        if (enteringProjectRef.current?.token === enterToken) {
          enteringProjectRef.current = null
          if (isMountedRef.current) {
            setEnteringProject(previous =>
              previous && previous.scopeKey === clickedScopeKey && previous.projectId === entry.id
                ? null
                : previous)
          }
        }
      }
    })()
  }, [jotaiStore, onEnterProject, projectsAccountId, projectsOrgScope])

  // POO-430 U3 — the ⋯ menu handlers, shared by the continue card and every
  // work card.
  // 置顶/取消置顶: the U1 lib write is the ONLY effect (a USER preference that
  // reorders the cards); the version bump above re-reads the pin order and the
  // sorted directory recomputes in the same commit.
  const handleToggleProjectPin = useCallback((entry: ProjectDirectoryEntry) => {
    if (!projectsAccountId) return
    if (projectPinnedIds.has(entry.id)) {
      unpinProject(projectsAccountId, entry.id)
    } else {
      pinProject(projectsAccountId, entry.id)
    }
    setProjectPinsVersion(version => version + 1)
  }, [projectPinnedIds, projectsAccountId])
  // 重命名/项目设置/成员: enter through the SAME plain path a card click
  // takes (no targetSessionId — the stored selection lands), carrying the
  // panel intent in options. POO-430 Fix-A (review): the intent is enqueued
  // inside handleEnterProject ONLY once every guard passed, immediately
  // before the lightweight entry (and cleared when the entry aborts) — the
  // menu no longer enqueues on its own behalf. The intent survives the
  // navigation in the atom; the entered project's own surface consumes it
  // (ProjectTabSidebar for settings, ChatPage for members). When the project
  // tab is ALREADY open its consumer is mounted and consumes the intent in
  // the same pass it observes. POO-430 Fix-B (review): 重命名 rides the
  // focus: 'name' hint (the settings dialog opens with the name input
  // focused); 项目设置 carries no focus hint.
  const handleCardPanelIntent = useCallback((entry: ProjectDirectoryEntry, intent: 'settings' | 'members', options?: { focus?: ProjectPanelIntentFocus }) => {
    handleEnterProject(entry, {
      panelIntent: intent,
      ...(options?.focus ? { panelIntentFocus: options.focus } : {}),
    })
  }, [handleEnterProject])

  // ── POO-430 U5 (HOME2-07) — the three-step onboarding guide card ──────────
  // A one-shot FIRST-RUN surface: it rides between the continue card and the
  // 项目 section while this device has seen FEWER than 3 committed project
  // entries AND the guide was neither closed nor acted on (U1 lib, device
  // local — the same one-shot precedent as whatsNewLastSeenVersion).
  // POO-430 Fix-B (review): the two localStorage reads are memoized per
  // account (NOT read on every render — the pins idiom stays a version tick
  // because pin/unpin must reorder live; the guide is one-shot, so a
  // same-mount write only needs the presentation-only immediate-hide below).
  // Accepted trade: within one mount the guide state is not re-read (a
  // write from elsewhere in the app would only refresh on the next mount) —
  // the card's own close/step clicks hide it in the same commit via
  // `homeGuideHidden`.
  const [homeGuideHidden, setHomeGuideHidden] = useState(false)
  const homeGuideState = useMemo(() => ({
    onboardingState: readHomeOnboardingState(),
    visitCount: projectsAccountId !== null ? readProjectVisitCount(projectsAccountId) : 0,
  }), [projectsAccountId])
  const homeOnboardingState = homeGuideState.onboardingState
  const homeGuideVisitCount = homeGuideState.visitCount
  const homeGuideVisible = homeGuideVisitCount < 3
    && homeOnboardingState.closedAt === undefined
    && homeOnboardingState.actedAt === undefined
    && !homeGuideHidden
  // Close = one-shot dismissal WITHOUT any follow-up action.
  const handleHomeGuideClose = useCallback(() => {
    markHomeOnboardingClosed()
    setHomeGuideHidden(true)
  }, [])
  // A step click records actedAt FIRST, then performs the step:
  // - step1 opens the SAME hosted create-project dialog the「创建项目」
  //   button drives (spaceContext.onOpenCreateProject — no second entry);
  // - step2/3 enter the directory's FIRST project through the SAME entry the
  //   continue card performs (visit-order leader, latest-conversation
  //   landing); an empty directory degrades to the create dialog.
  // POO-430 Fix-B (review): a step whose ONLY follow-up is the create dialog
  // is conservative about actedAt — when the hosted create entry is absent
  // (an isolated mount without the provider callback) the click is a no-op:
  // no storage write, card stays, the member can try again later. A step
  // that CAN act (the create dialog exists, or step2/3 with a directory to
  // enter) always lands the write.
  const handleHomeGuideStep = useCallback((step: 1 | 2 | 3) => {
    const degradeToCreate = step === 1 || !continueEntry
    if (degradeToCreate && typeof spaceContext?.onOpenCreateProject !== 'function') return
    markHomeOnboardingActed()
    setHomeGuideHidden(true)
    if (degradeToCreate) {
      spaceContext?.onOpenCreateProject?.()
      return
    }
    handleEnterProject(continueEntry, continueTargetSessionId ? { targetSessionId: continueTargetSessionId } : undefined)
  }, [continueEntry, continueTargetSessionId, handleEnterProject, spaceContext])

  // H2 shared actions: open / prepare / permission feedback through the SAME
  // trusted flow, driven by the shared catalog instance.
  const memberActions = useMemberAppActions({
    context: { spaceKind, launchHandoff },
    catalog,
  })

  // POO-205 (Q7/Q11): the CURRENT space's 我的应用 — list/create/publish/
  // withdraw through the committed-scope myapps_* RPCs. The publish entry is
  // enterprise-only (a personal space never renders it; the admin wire
  // refuses it anyway — double safeguard).
  const myApps = useMyApps()

  // POO-340: the device-local apps (保存到本机, the POO-154 list) now render
  // INSIDE the 我的应用 grid, before the space rows. The list is a local fact
  // independent of the catalog phases, so it is read straight from the tab
  // shell exactly like the former standalone section did.
  const { installedApps, openApp, removeApp } = useTabShell()
  const localApps = useMemo(() => selectPinnedCanvasApps(installedApps), [installedApps])
  // POO-340 review: non-empty ⇒ the merged grid renders REGARDLESS of the
  // space list's phase — the loading / failure faces below describe the
  // space-saved rows only and must never hide device-local tiles.
  const hasLocalApps = localApps.length > 0

  const usage = useMemo(
    () => new Map(loadHomeAppUsage(usageContextKey)),
    [usageContextKey],
  )
  // Local hidden set (本机隐藏): the display preference of THIS device for
  // THIS account+space context. Hidden works drop out of the grid and appear
  // in the in-page restore section (P70-HOME-01 保留本机隐藏恢复).
  const hiddenApps = loadHomeHiddenApps(usageContextKey)
  const matchableEntries = useMemo(
    () => directory.entries.filter(entry => !hiddenApps.has(entry.identityKey)),
    // `hiddenVersion` re-derives after a local hide/restore; `hiddenApps` is
    // the stable module-level cache the mutation writes into.
    [directory.entries, hiddenApps, hiddenVersion],
  )
  const hiddenVisibleEntries = useMemo(
    () => directory.entries.filter(entry => hiddenApps.has(entry.identityKey)),
    [directory.entries, hiddenApps, hiddenVersion],
  )
  const sourceOptions = useMemo(
    () => collectHomeAppSourceOptions(matchableEntries).map(option => ({ ...option, key: `catalog:${option.key}` })),
    [matchableEntries],
  )
  const normalizedQuery = query.trim().toLocaleLowerCase()
  const filteredEntries = useMemo(
    () => matchableEntries.filter(entry =>
      homeAppMatchesQuery(entry, normalizedQuery)
      && (sourceFilter === 'all' || (sourceFilter.startsWith('catalog:') && homeAppMatchesSource(entry, sourceFilter.slice('catalog:'.length), { literal: true })))),
    [matchableEntries, normalizedQuery, sourceFilter],
  )
  const visibleEntries = useMemo(
    () => sortHomeAppDirectory(filteredEntries, sortMode, usage),
    // Take a stable ordering for this visit. Successful shared opens update
    // the stored records; returning to Home mounts a fresh directory order.
    [filteredEntries, sortMode, usage],
  )
  // POO-430 U4: the strip reads the FULL directory (hidden rows excluded via
  // `matchableEntries`) WITHOUT the toolbar's query/source filters — a
  // leftover search from the expanded view must never shrink the default
  // view's icons. Same sort discipline as the grid (usage ranks, name
  // fallback) so the two views tell one consistent order.
  const stripSpaceEntries = useMemo(
    () => sortHomeAppDirectory(matchableEntries, sortMode, usage),
    [matchableEntries, sortMode, usage],
  )

  // Open handler: the fail-closed gate demanded by the H1 reviewer contract.
  // A cached row NEVER carries launch authority: offline/denied/error phases
  // and per-row launchBlocked facts stop HERE with visible feedback (the
  // card stays in place, nothing navigates, nothing auto-executes). The
  // authoritative grant stays with resolveLaunch inside the shared action.
  const handleOpenApp = useCallback((entry: HomeAppDirectoryEntry) => {
    if (phase !== 'ready') {
      toast.error(
        phase === 'offline'
          ? t('homeApps.organization.offlineWarning')
          : t('homeApps.errors.unavailable'),
      )
      return
    }
    if (entry.launchBlocked) {
      toast.error(t('homeApps.errors.unavailable'))
      return
    }
    void memberActions.open(entry.app)
  }, [memberActions, phase, t])

  // POO-430 Fix-B (review): the strip's unavailable look rides the SAME
  // reasons the open gate above toasts (lib/home-app-directory launchBlocked
  // facts + the phase): a non-ready directory names itself (offline keeps
  // its own copy), a blocked row names the per-row reason (a work whose
  // every circle source was lost reads the specific copy, matching the
  // expanded grid's reason line). The click path stays the gated toast.
  const stripUnavailableTitleFor = useCallback((entry: HomeAppDirectoryEntry): string | null => {
    if (phase !== 'ready') {
      return phase === 'offline' ? t('homeApps.organization.offlineWarning') : t('homeApps.errors.unavailable')
    }
    if (entry.launchBlocked) {
      return hasOnlyLostCircleSources(entry) ? t('poo70.h3.home.sourceLostReason') : t('homeApps.errors.unavailable')
    }
    return null
  }, [phase, t])

  // Local hide (本机隐藏): a display preference of THIS device — never an
  // uninstall, never an authorization change. The work leaves the grid and
  // appears in the in-page restore section.
  const handleHideApp = useCallback((entry: HomeAppDirectoryEntry) => {
    hideHomeApp(usageContextKeyRef.current, entry.identityKey)
    setHiddenVersion(version => version + 1)
  }, [])

  const handleRestoreApp = useCallback((entry: HomeAppDirectoryEntry) => {
    restoreHomeApp(usageContextKeyRef.current, entry.identityKey)
    setHiddenVersion(version => version + 1)
  }, [])

  // ── POO-205 我的应用 partition (C12, R14) ─────────────────────────────────
  // The partition renders the myapps:list rows DIRECTLY — each row IS a
  // MyAppSummary, the count IS the list length. The former
  // catalog-member-row index + name correlation is retired here: two
  // independent sources drifted (a count>0 empty grid, missing badges in
  // personal spaces), and the list alone carries everything the row needs
  // (publishedEntryId drives the badge/withdraw flip).

  /** Localizes a myapps_* failure for toasts (code carries over the bridge). */
  const myAppsErrorText = useCallback((error: unknown): string => {
    const code = (error instanceof Error ? error.message : String(error)) as MyAppsErrorCode
    switch (code) {
      case 'myapps_signin_required':
        return t('poo205.myApps.errors.signinRequired')
      case 'myapps_scope_changed':
        return t('poo205.myApps.errors.scopeChanged')
      case 'myapps_service_unavailable':
        return t('poo205.myApps.errors.serviceUnavailable')
      case 'myapps_publish_unavailable_in_personal':
        return t('poo205.myApps.errors.unavailableInPersonal')
      // POO-205 A3b: the space write gate (409) refuses saves AND publishes.
      case 'myapps_space_restricted':
        return t('poo205.myApps.errors.spaceRestricted')
      default:
        return t('poo205.myApps.errors.generic')
    }
  }, [t])

  // Open by the member-app id DIRECTLY (C12, R14): the A3a admin launch
  // branch keys on `member_app.id + owner`, so the appId itself is the
  // launch key — no catalog-row resolution, no artifact/catalogVersion
  // re-derivation that goes staleContext on a lagging cache. An uninstalled
  // (or stale-versioned) row takes the shared install-and-launch step
  // (POO-237: no confirmation dialog); an installed one publishes the
  // fresh grant as-is.
  const handleOpenMyApp = useCallback(async (app: MyAppSummary) => {
    if (phase !== 'ready') {
      toast.error(
        phase === 'offline'
          ? t('homeApps.organization.offlineWarning')
          : t('homeApps.errors.unavailable'),
      )
      return
    }
    const organizationId = catalog.state.catalog?.organizationId
      ?? catalog.productSpace?.activeProductSpaceId
      ?? null
    if (!organizationId) {
      toast.error(t('homeApps.errors.unavailable'))
      return
    }
    try {
      const result = await window.electronAPI.productSpaceResolveLaunch(organizationId, app.appId)
      if (!result.success) {
        // Same copyable-code failure surface as the shared-grid open (U5).
        const launchError = new Error(result.message)
        Object.assign(launchError, { code: result.errorCode, errorCode: result.errorCode })
        toast.error(t('homeApps.errors.openTitle', { name: app.name }), {
          description: (
            <HomeAppErrorToastDescription
              presentation={homeAppErrorPresentation(t, launchError, 'open', spaceKind)}
            />
          ),
        })
        return
      }
      const launch = result.launch
      if (!isMemberAppBundleLaunch(launch)) {
        // Fail closed: a member app always resolves to a bundle delivery;
        // anything else is a foreign projection and never launches.
        toast.error(t('homeApps.errors.unavailable'))
        return
      }
      const accountId = catalog.state.catalog?.accountId
        ?? catalog.productSpace?.accountId
        ?? null
      if (!accountId) {
        toast.error(t('homeApps.errors.staleContext'))
        return
      }
      // The row may lag (a re-save bumps the version and refreshes ONLY the
      // my-apps list): re-sync before the install so it installs the
      // version the fresh grant actually carries.
      let catalogRow = catalog.state.catalog?.apps.find(
        candidate => candidate.catalogEntryId === app.appId,
      ) ?? null
      if (!catalogRow || catalogRow.catalogVersion?.version !== launch.subject.version) {
        await catalog.sync(true)
        catalogRow = catalog.state.catalog?.apps.find(
          candidate => candidate.catalogEntryId === app.appId,
        ) ?? null
      }
      if (!catalogRow) {
        toast.error(t('homeApps.errors.staleContext'))
        return
      }
      const installState = catalog.getInstallState(catalogRow)
      if (installState?.state === 'installed' && installState.currentVersion === launch.subject.version) {
        // Installed at the granted version: hand off the FRESH launch —
        // never a re-resolve through the row.
        launchHandoff.publish(accountId, launch)
        if (usageContextKeyRef.current) {
          recordHomeAppUsage(usageContextKeyRef.current, app.appId)
        }
        return
      }
      await memberActions.installAndOpen(catalogRow)
    } catch (error) {
      toast.error(t('homeApps.errors.openTitle', { name: app.name }), {
        description: (
          <HomeAppErrorToastDescription
            presentation={homeAppErrorPresentation(t, error, 'open', spaceKind)}
          />
        ),
      })
    }
  }, [catalog, launchHandoff, memberActions, phase, spaceKind, t])

  const handlePublishMyApp = useCallback(async (app: MyAppSummary) => {
    setPublishConfirmTarget(null)
    try {
      await myApps.publish(app.appId)
      toast.success(t('poo205.myApps.toast.published', { name: app.name }))
      // Surface the new shared entry in the space directory immediately.
      await catalog.sync(true)
    } catch (error) {
      toast.error(t('poo205.myApps.errors.publishFailedTitle', { name: app.name }), {
        description: myAppsErrorText(error),
      })
    }
  }, [catalog, myApps, myAppsErrorText, t])

  const handleWithdrawMyApp = useCallback(async (app: MyAppSummary) => {
    try {
      await myApps.withdraw(app.appId)
      toast.success(t('poo205.myApps.toast.withdrawn', { name: app.name }))
      await catalog.sync(true)
    } catch (error) {
      toast.error(t('poo205.myApps.errors.withdrawFailedTitle', { name: app.name }), {
        description: myAppsErrorText(error),
      })
    }
  }, [catalog, myApps, myAppsErrorText, t])

  // Delete removes the member-app row entirely; the admin side withdraws a
  // published app in the same transaction, so the shared entry disappears
  // for every member — hence the explicit confirmation (C12, R14).
  const handleDeleteMyApp = useCallback(async (app: MyAppSummary) => {
    setDeleteConfirmTarget(null)
    try {
      await myApps.delete(app.appId)
      toast.success(t('poo205.myApps.toast.deleted', { name: app.name }))
      // A published row's shared entry is gone too — refresh the directory.
      await catalog.sync(true)
    } catch (error) {
      toast.error(t('poo205.myApps.errors.deleteFailedTitle', { name: app.name }), {
        description: myAppsErrorText(error),
      })
    }
  }, [catalog, myApps, myAppsErrorText, t])

  const confirmUninstall = async () => {
    const app = uninstallTarget
    if (!app) return
    setUninstallTarget(null)
    try {
      await catalog.uninstallProductSpaceBundle(app, preserveData)
      toast.success(t('homeApps.toast.uninstalled', { name: app.name }))
    } catch (error) {
      toast.error(t('homeApps.errors.uninstallTitle', { name: app.name }), {
        // product-closure U5: copyable code badge on artifact-unavailability.
        description: <HomeAppErrorToastDescription presentation={homeAppErrorPresentation(t, error, 'uninstall', spaceKind)} />,
      })
    } finally {
      setPreserveData(true)
    }
  }

  // Runtime status for a directory card (prototype 运行中 badge): looked up
  // through the runtime scope key, never the UI identity key. A failed scope
  // derivation simply means "no badge".
  const runtimeStatusFor = (app: CatalogApp) => {
    try {
      return catalog.state.statuses[catalog.scopeKeyForApp(app)] ?? null
    } catch {
      return null
    }
  }

  // Grid body phases. The work-App slots render rows when the projection is
  // authoritative (ready), explains retained rows (denied/offline), or a
  // REFRESH failed over the retained cache (P70-HOME-03: a background sync
  // failure must never silently blank the directory — the stale cache stays
  // visible, non-launchable, under an explicit stale banner with retry). A
  // first load keeps the dedicated loading tile; a failure with NO cache
  // keeps the explicit retry tile (P70-HOME-03: never synthesize, never
  // auto-run).
  const hasCachedCatalog = catalog.state.catalog !== null
  const showDirectoryRows = phase === 'ready'
    || phase === 'denied'
    || phase === 'offline'
    || (phase === 'error' && hasCachedCatalog)
  const directoryEmpty = phase === 'empty'
  // A fully-rejected directory is NOT a vacuum (H1 reviewer contract): the
  // empty phase must be consumed together with rejections.length.
  const directoryRejected = directoryEmpty && directory.rejections.length > 0
  // C11 (R15): the MERGED vacuum — when both partitions are verifiably empty
  // the page renders ONE empty state (in the shared-grid section) speaking
  // for BOTH. The 我的应用 partition counts as verifiably empty only when its
  // own load finished without an error: loading and failure keep their own
  // faces and never merge into an honest-vacuum claim.
  const myAppsReady = !myApps.state.loading && !myApps.state.errorCode
  // POO-340: device-local items count as partition rows too — a non-empty
  // local list keeps the page out of the merged vacuum.
  const bothPartitionsEmpty = directoryEmpty && !directoryRejected
    && myAppsReady && myApps.state.apps.length === 0 && localApps.length === 0
  // POO-430 U4: the「全部应用」link renders only while the directory holds
  // ANY app (space app, device-local or space-saved) — an empty strip speaks
  // through the strip-empty face and needs no directory to expand into. The
  // strip-empty face is the default-view twin of the merged vacuum below:
  // the same verified-empty contract (an honest claim only, never over a
  // loading/failed/rejected partition), with the merged component itself
  // kept for the expanded view.
  const hasAnyAppsForStrip = matchableEntries.length > 0
    || localApps.length > 0
    || myApps.state.apps.length > 0
  // POO-430 Fix-A (review): the link is the COMPLETE directory's only door —
  // it must also open when the strip is empty but the expanded view has
  // something honest to show: a fully locally-hidden directory (its restore
  // section), a rejected directory (its face + explicit retry), or a failed
  // 我的应用 load (its error face + retry). Without this the default view had
  // FOUR dead ends (all-hidden / rejected / empty+myApps-failed /
  // productSpace-gap with local apps): no face, no entry, no way out.
  const openAllReachable = hasAnyAppsForStrip
    || hiddenVisibleEntries.length > 0
    || directoryRejected
    || !myAppsReady

  // POO-340 re-review: the space list's loading / failure faces render in TWO
  // spots — before the grid for the no-local case and after it (in the space
  // rows' place) when device-local tiles are present — differing only in a
  // top margin, so both spots render through THIS helper. On failure the copy
  // follows the spot: with tiles visible only the SPACE part failed, so the
  // after-grid face names the space rows (spaceRowsLoadFailed) while the
  // no-local face keeps the whole-partition copy (loadFailed).
  const renderSpaceRowsPhaseFace = (phase: 'loading' | 'error', afterGrid: boolean) => {
    if (phase === 'loading') {
      return (
        <div
          className={`${afterGrid ? 'mt-[16px] ' : ''}flex min-h-[120px] items-center justify-center rounded-2xl border border-foreground/10 bg-surface client-material-card`}
          data-testid="home-my-apps-loading"
        >
          <LoaderCircle className="size-5 animate-spin text-muted-foreground" />
        </div>
      )
    }
    return (
      <div
        className={`${afterGrid ? 'mt-[16px] ' : ''}grid justify-items-center gap-[8px] rounded-2xl border border-dashed border-border px-[20px] py-[24px] text-center`}
        data-testid="home-my-apps-error"
      >
        <CloudOff className="size-[18px] text-muted-foreground" aria-hidden="true" />
        <p className="m-0 text-[13px] text-muted-foreground">
          {afterGrid ? t('poo205.myApps.spaceRowsLoadFailed') : t('poo205.myApps.loadFailed')}
        </p>
        <button
          type="button"
          data-testid="home-my-apps-retry"
          className="inline-flex min-h-[28px] items-center justify-center whitespace-nowrap rounded-lg border border-border bg-transparent px-[10px] text-[12px] font-medium text-foreground hover:bg-foreground-5"
          onClick={() => { void myApps.refresh() }}
        >
          {t('homeApps.actions.tryAgain')}
        </button>
      </div>
    )
  }

  // POO-430 U4: the app-directory state banners (denied / offline / the
  // stale-catalog refresh warning) render in BOTH views — above the icon
  // strip in the default view, between the toolbar and the grid in the
  // expanded directory, exactly where they sat pre-U4.
  const directoryBanners = (
    <>
      {phase === 'denied' && (
        <div
          className="mt-[24px] rounded-xl border border-destructive/25 bg-destructive/8 px-4 py-3 text-xs text-destructive"
          data-testid="home-restricted-banner"
        >
          <span>{t('homeApps.organization.accessError')}</span>
          <button
            type="button"
            data-testid="home-directory-denied-retry"
            className="ml-[12px] inline-flex min-h-[28px] items-center rounded-lg border border-border px-[12px] font-medium text-foreground hover:bg-foreground-5"
            disabled={catalog.state.refreshing}
            onClick={() => { void catalog.sync(true) }}
          >
            {t('homeApps.actions.tryAgain')}
          </button>
        </div>
      )}
      {phase === 'offline' && (
        <div
          className="mt-[24px] rounded-xl border border-info/20 bg-info/8 px-4 py-3 text-xs text-info-text"
          data-testid="home-directory-offline-banner"
        >
          <span>{t('homeApps.organization.offlineWarning')}</span>
          <button
            type="button"
            data-testid="home-directory-offline-retry"
            className="ml-[12px] inline-flex min-h-[28px] items-center rounded-lg border border-border px-[12px] font-medium text-foreground hover:bg-foreground-5"
            disabled={catalog.state.refreshing}
            onClick={() => { void catalog.sync(true) }}
          >
            {t('homeApps.actions.tryAgain')}
          </button>
        </div>
      )}
      {phase === 'error' && hasCachedCatalog && (
        /* P70-HOME-03: a failed refresh over the retained cache must never
        silently blank the directory — the stale-catalog banner explains the
        state and carries the explicit retry. */
        <div
          className="mt-[24px] flex flex-wrap items-center justify-between gap-[10px] rounded-xl border border-info/20 bg-info/8 px-4 py-3 text-xs text-info-text"
          data-testid="home-directory-stale-banner"
        >
          <span>{t('homeApps.organization.refreshWarning')}</span>
          <button
            type="button"
            data-testid="home-directory-stale-retry"
            className="inline-flex min-h-[28px] shrink-0 items-center justify-center whitespace-nowrap rounded-lg border border-border bg-transparent px-[12px] text-[14px] font-medium text-foreground hover:bg-foreground-5"
            onClick={() => { void catalog.sync(true) }}
          >
            {t('homeApps.actions.tryAgain')}
          </button>
        </div>
      )}
    </>
  )

  // POO-430 U5 — the directory's honest PHASE faces, shared by BOTH apps
  // views: a first load keeps the loading tile and a failure with NO cache
  // keeps the explicit retry tile (P4: 绝不把 loading/error 画成空态). U4
  // confined both tiles to the expanded grid, so the DEFAULT view had no
  // honest face (no「全部应用」link over an empty strip, and a failed first
  // read degraded into silence below the header). Now both tiles render in
  // the default view too — same layer as the banners, BEFORE the strip — and
  // a phase face active in the default view SUPPRESSES the strip entirely
  // (header included): an unverified directory must neither claim emptiness
  // nor invite expansion. Null when the directory phase is neither of the
  // two (ready/empty/denied/offline/error-over-cache keep their own faces).
  const directoryPhaseFace = (phase === 'loading' && !hasCachedCatalog)
    ? (
        <div
          className="flex min-h-[210px] min-[1081px]:min-h-[222px] items-center justify-center rounded-2xl border border-foreground/10 bg-surface client-material-card"
          data-testid="home-directory-loading"
        >
          <LoaderCircle className="size-5 animate-spin text-muted-foreground" />
        </div>
      )
    : ((phase === 'error' && !hasCachedCatalog)
      ? (
          <div
            className="flex min-h-[210px] min-[1081px]:min-h-[222px] flex-col items-center justify-center rounded-2xl border border-foreground/10 bg-surface client-material-card px-[24px] text-center"
            data-testid="home-directory-load-failed"
          >
            <CloudOff className="mb-2 size-5 text-muted-foreground" />
            <p className="text-sm font-medium">{t('homeApps.allApps.loadFailed')}</p>
            <p className="mt-1 max-w-md text-xs text-muted-foreground">
              {catalogStateMessage(t, catalog.state.errorCode, 'error', spaceKind)}
            </p>
            {/* Explicit retry only — a failure never auto-executes. */}
            <button
              type="button"
              className="mt-3 inline-flex min-h-[32px] items-center justify-center rounded-lg border border-border bg-transparent px-[12px] text-[14px] font-medium text-foreground hover:bg-foreground-5"
              onClick={() => { void catalog.sync(true) }}
            >
              {t('homeApps.actions.tryAgain')}
            </button>
          </div>
        )
      : null)

  return (
    // Frozen POO-41 `.main` mirror: the centered 1260px column with the
    // breakpoint paddings INSIDE it, content-sized exactly like the frozen
    // `.main` element. Scrolling is owned by the DEDICATED wrapper above
    // (h-full min-h-0 overflow-y-auto): html/body/#root are overflow-hidden
    // globally and the region element must stay content-sized, so the
    // wrapper — never the region — owns viewport-bounded scrolling. Every
    // launcher row and directory row below the fold stays reachable
    // (R39/R40 review). The `home-quick-access-section` test id is the
    // long-standing HOME-SURFACE marker consumed by the narrow-window guard
    // and scope-isolation tests — it marks the home content region, not the
    // retired quick-access feature.
    <div className="h-full min-h-0 overflow-y-auto">
    <main
      style={workbenchStyle}
        className={clientWorkbenchFocusClassName + " mx-auto w-full max-w-[1260px] px-[18px] pb-[50px] pt-[30px] text-[15px] text-foreground min-[761px]:px-[26px] min-[761px]:pb-[58px] min-[761px]:pt-[36px] min-[1081px]:px-[44px] min-[1081px]:pb-[72px] min-[1081px]:pt-[46px]"}
      data-testid="home-app-hub"
    >
      {/* Prototype `.r14-home .home-hero`: the time-of-day greeting + the
      account display name at left (POO-430 U2 — replaces the static 首页
      title + space lead; the lead keys stay in the locales), the personal
      circles context link bottom-aligned at desktop and stacked full-width
      under the text at ≤760px. Enterprise homes never mix in the circles
      entry (P70-HOME-02). The test id is the long-standing HOME-SURFACE
      marker (see the note above). */}
      <div
        className="flex flex-col items-start justify-between mb-[32px] gap-[16px] min-[761px]:flex-row min-[761px]:items-center min-[851px]:gap-[28px]"
        data-testid="home-quick-access-section"
      >
        <div className="min-w-0">
          <h1
            data-testid="home-directory-title"
            className="m-0 text-[26px] font-semibold leading-[1.25] tracking-normal"
          >
            {formatHomeGreetingName(
              t(greetingKeyForHour(new Date().getHours())),
              // POO-487: the greeting is a personal-context surface — the
              // chain is displayName → masked phone; never the username.
              homeGreetingName,
              i18n.language,
            )}
          </h1>
        </div>
        {catalog.productSpace && spaceKind === 'personal' && (
          <button
            type="button"
            data-testid="home-circles-link"
            onClick={() => {
              if (clientPage) {
                // N1 (POO-89) navigation contract: the circles route is a
                // typed navigation candidate; the real circles page mounts
                // through POO-100.
                clientPage.navigate({ kind: 'circles' })
                return
              }
              // Isolated-mount fallback (tests/probes without the App's
              // provider tree): the local circles card instead of a silent
              // no-op.
              setShowCirclesCard(value => !value)
            }}
            className="grid w-full min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-[10px] rounded-xl px-[10px] py-[9px] text-left text-foreground-70 hover:bg-foreground-5 hover:text-foreground min-[761px]:w-auto min-[761px]:min-w-[210px]"
          >
            <UserRoundPlus className="size-4 text-accent" aria-hidden="true" />
            <span className="grid gap-[3px]">
              <strong className="text-[14px] font-semibold">{t('homeSpace.context.myCircles')}</strong>
              {/* Review #6: readable 11px metadata — muted token (AA-compliant). */}
              <small className="text-[14px] text-muted-foreground">
                {t('homeSpace.context.circlesCount', { count: catalog.creatorCircles?.length ?? 0 })}
              </small>
            </span>
            {/* Decorative affordance (aria-hidden) — fg-40 intentionally kept
                below AA per the review's decorative-semantics exemption. */}
            <ChevronRight className="size-3.5 text-foreground-40" aria-hidden="true" />
          </button>
        )}
      </div>

      {/* POO-204: enterprise no longer renders the space-context hint block —
      the space name already lives in the TopBar's CurrentProductSpaceLabel and
      the description duplicated the hero lead above. The personal render below
      (circles card fallback) is the block's only remaining mount. */}

      {/* POO-430 U2 — the「继续上次」card: the FIRST entry of the visit-ordered
      directory (Fix-B: 置顶只重排网格，不垄断继续卡) with its most recent real
      conversation. Rendered between the hero and the projects section only
      while the directory has projects; the section query never affects it.
      Whole card activates
      (click / Enter / Space) exactly like the primary button — entering
      FORCES the landing to the latest real conversation (one-shot target),
      or the project's own empty state when it has none. POO-430 U3: the
      hover/keyboard-revealed ⋯ menu rides the top-right corner (pin / rename
      / settings / members). POO-430 Fix-A (review): the whole-card
      activation discriminates the target — a nested control's events stay
      its own (no fence, no preventDefault hijack); only events the card
      itself receives enter the project. */}
      {continueEntry && (
        <article
          data-testid="home-continue-card"
          data-product-space-id={continueEntry.id}
          role="button"
          tabIndex={0}
          aria-label={continueEntry.name}
          aria-busy={(continueCardEntering || undefined)}
          onClick={event => {
            if (cardActivationTargetsNestedControl(event)) return
            handleEnterProject(continueEntry, continueTargetSessionId ? { targetSessionId: continueTargetSessionId } : undefined)
          }}
          onKeyDown={event => {
            if (event.key !== 'Enter' && event.key !== ' ') return
            if (cardActivationTargetsNestedControl(event)) return
            event.preventDefault()
            handleEnterProject(continueEntry, continueTargetSessionId ? { targetSessionId: continueTargetSessionId } : undefined)
          }}
          className="group relative mb-[32px] flex cursor-pointer items-center gap-[14px] rounded-2xl border border-border bg-surface client-material-card p-[16px] outline-none transition-colors duration-200 hover:border-foreground-20 focus-visible:border-accent"
        >
          <ProjectCardMenu
            entry={continueEntry}
            spaceKind={spaceKind}
            pinned={projectPinnedIds.has(continueEntry.id)}
            onTogglePin={handleToggleProjectPin}
            onPanelIntent={handleCardPanelIntent}
          />
          {/* POO-434 U2 (Q14-A): 项目不要图标 — the 40px color tile is gone
          entirely (no initial block, no substitute icon). */}
          <div className="min-w-0 flex-1">
            <p className="m-0 text-[12px] font-semibold leading-[1.5] text-accent">
              {t('home.continue.kicker')}
            </p>
            <p className="m-0 mt-[2px] truncate text-[16px] font-bold leading-[1.35]">
              {continueEntry.name}
            </p>
            <p
              data-testid="home-continue-last"
              className="m-0 mt-[2px] truncate text-[12px] leading-[1.5] text-muted-foreground"
            >
              {continueLastSession
                ? formatHomeLastSessionLine(continueLastSession, continueNow, t, i18n.language)
                : t('home.continue.empty')}
            </p>
          </div>
          {/* 复审 M6: in this horizontal card the top-right corner is the
          primary button's, so the「已打开」dot rides IN FLOW between the text
          block and the right cluster — the card's gap keeps real spacing on
          both sides instead of pressing on the button (the absolute corner
          spot the work cards use would land on the button here). */}
          {continueIsCurrent && (
            <span
              data-testid="home-project-current"
              aria-hidden="true"
              className="size-[8px] shrink-0 self-center rounded-full bg-accent ring-2 ring-surface"
            />
          )}
          <div className="flex shrink-0 items-center gap-[12px]">
            {/* The member fallback (enterprise rows only, and only when the
            directory actually knows a >1 count — a lone member learns nothing
            from 「1 位成员」). */}
            {spaceKind !== 'personal' && typeof continueEntry.memberCount === 'number' && continueEntry.memberCount > 1 && (
              <span className="whitespace-nowrap text-[12px] text-muted-foreground">
                {t('home.projects.memberCount', { count: continueEntry.memberCount })}
              </span>
            )}
            <button
              type="button"
              data-testid="home-continue-action"
              className={clientWorkbenchPrimaryClassName + ' inline-flex items-center justify-center whitespace-nowrap'}
              onClick={() => {
                // POO-430 Fix-A (review): no per-button stopPropagation — the
                // card's target discrimination keeps this activation off the
                // whole-card entry; the button performs the same enter.
                handleEnterProject(continueEntry, continueTargetSessionId ? { targetSessionId: continueTargetSessionId } : undefined)
              }}
            >
              {continueLastSession ? t('home.continue.resume') : t('home.continue.start')}
            </button>
          </div>
        </article>
      )}

      {/* POO-430 U5 (HOME2-07) — the three-step onboarding guide card.
      Position: after the continue card, BEFORE the 项目 section (when no
      continue card exists it sits directly under the hero). One horizontal
      card: title (bold) + hint (muted) at left, the one-shot close (X) at
      right, and the three steps below in the home's established responsive
      columns (1 → 2 → 3). EVERY step is one whole clickable surface that
      acks (actedAt) first and then performs the step — see
      handleHomeGuideStep. Enterprise and personal homes render the SAME
      card (no space-kind gate): the display condition is purely the device
      visit count + the U1 one-shot state. */}
      {homeGuideVisible && (
        <section
          data-testid="home-guide-card"
          className="mb-[32px] rounded-2xl border border-border bg-surface p-[16px] client-material-card"
        >
          <div className="flex items-start justify-between gap-[12px]">
            <div className="min-w-0">
              <p className="m-0 text-[16px] font-bold leading-[1.35] tracking-[-0.01em]">
                {t('home.guide.title')}
              </p>
              <p className="m-0 mt-[2px] text-[12px] leading-[1.5] text-muted-foreground">
                {t('home.guide.hint')}
              </p>
            </div>
            <button
              type="button"
              data-testid="home-guide-close"
              aria-label={t('home.guide.close')}
              onClick={handleHomeGuideClose}
              className="grid size-[26px] shrink-0 place-items-center rounded-lg text-foreground-40 outline-none transition-colors hover:bg-foreground-5 hover:text-foreground focus-visible:border-accent"
            >
              <X className="size-[14px]" aria-hidden="true" />
            </button>
          </div>
          <div className="mt-[14px] grid grid-cols-1 gap-[10px] min-[761px]:grid-cols-2 min-[1081px]:grid-cols-3">
            {HOME_GUIDE_STEPS.map(guideStep => (
              <button
                key={guideStep.step}
                type="button"
                data-testid={`home-guide-step-${guideStep.step}`}
                onClick={() => handleHomeGuideStep(guideStep.step)}
                className="flex items-start gap-[10px] rounded-xl border border-border bg-transparent px-[12px] py-[10px] text-left outline-none transition-colors hover:bg-foreground-5 focus-visible:border-accent"
              >
                <span className="grid size-[22px] shrink-0 place-items-center rounded-full bg-[var(--accent-soft)] text-[12px] font-semibold leading-none text-accent">
                  {guideStep.step}
                </span>
                <span className="min-w-0">
                  <span className="block text-[14px] font-semibold leading-[1.4]">
                    {t(guideStep.titleKey)}
                  </span>
                  <span className="mt-[2px] block text-[12px] leading-[1.5] text-muted-foreground">
                    {t(guideStep.descKey)}
                  </span>
                </span>
              </button>
            ))}
          </div>
        </section>
      )}

      {/* POO-196 R3 (P1/P2): the「项目」区域 — always present between the hero
      and the fixed canvas on committed homes. POO-205 C11 (R15) scoped it to
      ENTERPRISE spaces; POO-269 UI-2b (D12) renders it on personal homes too
      (a personal space addresses the account's own project directory with the
      strict {accountId, productSpaceId} scope). Header = title left + the U9
      RESIDENT name search middle + the ONLY create entry right (P11); the
      app toolbar below is untouched (search/source/sort stay app-scoped).
      When the container cannot fit all three, the search wraps onto its own
      full-width row — it never degrades into an unlabeled icon. */}
      {/* POO-269 UI-2b (D12, Q5 定案 A): the proposal renders the project
      section in the PERSONAL space too (spaceKind gate dropped); the section
      title picks the personal 「我的项目」 and the description line below it
      shows for enterprise spaces ONLY. */}
      {spaceContext && (
        <section data-testid="home-projects" className="mb-[36px]">
          <div className="mb-[16px] flex flex-wrap items-end justify-between gap-[12px]">
            <div className="min-w-0">
              {/* POO-430 U2: the title keeps its two-way split, and the former
              enterprise-only description line becomes the ONE section hint
              beside the title for BOTH space kinds. */}
              <div className="flex flex-wrap items-baseline gap-x-[10px] gap-y-[2px]">
                <h2 className="m-0 text-[20px] font-[720] tracking-[-0.03em]">
                  {spaceKind === 'personal'
                    ? t('home.projects.titlePersonal')
                    : t('home.projects.title')}
                </h2>
                <span
                  className="text-[12px] leading-[1.5] text-foreground-60"
                  data-testid="home-projects-hint"
                >
                  {t('home.projects.sectionHint')}
                </span>
              </div>
            </div>
            {/* U9: the project name search is RESIDENT — every loaded
            directory (including the verified-empty one) offers it, fully
            decoupled from the expand/collapse preference. The no-match hint
            sits DIRECTLY below the input (never above it, never in the app
            region) and only ever speaks for a VERIFIED-ready directory —
            loading/failure keep their own faces. */}
            <div className="min-w-[220px] flex-1">
              <input
                type="search"
                value={projectQuery}
                onChange={event => setProjectQuery(event.target.value)}
                placeholder={t('home.projects.searchPlaceholder')}
                aria-label={t('home.projects.searchPlaceholder')}
                data-testid="home-project-search"
                className="min-h-[34px] w-full appearance-none rounded-lg border border-border bg-surface client-material-card px-[12px] py-[7px] text-[13px] text-foreground outline-none focus-visible:border-accent [&::-webkit-search-cancel-button]:appearance-none"
              />
              {projectsState.status === 'ready' && sortedProjects.length > 0 && projectQueryActive && filteredProjects.length === 0 && (
                <p
                  className="m-0 mt-[6px] text-[12px] leading-[1.5] text-muted-foreground"
                  data-testid="home-project-no-matches"
                >
                  {t('home.projects.noMatches')}
                </p>
              )}
            </div>
            {/* P11: the sole create entry in the whole client. Rendered only
            while the hosted-dialog callback exists (an isolated mount without
            it must not show a dead button). POO-269 D18: the rendered
            personal-unsupported FACE hides it — the create submit would fail
            with the same verdict code, so the entry must not pretend
            otherwise (the sole entry hidden = the entry closed). The
            「判定中」window keeps the entry visible (POO-240: 可见且无害). */}
            {typeof spaceContext.onOpenCreateProject === 'function'
              && !(projectsState.status === 'error'
                && projectsState.reason === 'personal-unsupported'
                && !defaultProjectEntryPending) && (
              /* C11 (R15): aligned with the client-workbench primary-button
              spec (text-[14px] / rounded-lg — POO-452 batch 2 follows the
              shared constant as it tightens the scale) — POO-430 U2 raises the
              height to min-h-[38px] (the shared constant keeps its own 32px;
              the appended utility wins, same idiom ProductSpaceSelectScreen
              uses for its 40px face). */
              <button
                type="button"
                data-testid="home-project-create"
                /* POO-245 HOME-UI-01: the bare button needs the layout leg the
                shared <Button> chrome normally provides — preflight's
                `svg{display:block}` would otherwise push the + icon onto its
                own line. The shared constant stays untouched (a dozen <Button>
                consumers rely on it as-is). */
                className={clientWorkbenchPrimaryClassName + ' inline-flex min-h-[38px] items-center justify-center shrink-0 whitespace-nowrap'}
                onClick={() => spaceContext.onOpenCreateProject?.()}
              >
                <Plus className="size-[14px]" aria-hidden="true" />
                {t('home.projects.create')}
              </button>
            )}
          </div>

          {/* P4 state truthfulness: loading = skeletons, failure = an explicit
          in-section reload surface, stale cache = a「可能不是最新」marker —
          none of them ever render as「还没有项目」. */}
          {projectsState.status === 'loading' ? (
            projectLoadingSkeleton
          ) : projectsState.status === 'error' && projectsState.reason === 'personal-unsupported' && defaultProjectEntryPending ? (
            /* POO-269 D18 × POO-240 U3: the first-entry decision of this scope
            is still RUNNING — the「判定中」skeleton outranks the unsupported
            face for the whole pending window (the hook owns that state and
            never writes home state; when it settles, this section's own
            directory verdict — already recorded here — renders the face). */
            projectLoadingSkeleton
          ) : projectsState.status === 'error' ? (
            <div
              className="grid justify-items-center gap-[8px] rounded-2xl border border-dashed border-border px-[20px] py-[30px] text-center"
              data-testid="home-project-error"
            >
              <CloudOff className="size-[20px] text-muted-foreground" aria-hidden="true" />
              {/* P4: the version face is distinct — retrying the same wire
              cannot fix an unsupported negotiation, so it gets copy plus an
              expandable service guide (U4) instead of a retry button. The
              guide never claims a retry/refresh could fix it and never
              reports an update as done (客户端更新不等于服务已更新).
              POO-269 D18: the personal-unsupported face names the verdict and
              keeps a retry (a later call can succeed once the background
              opens personal projects); the enterprise faces are unchanged. */}
              <p className="m-0 text-[13px] font-medium">
                {projectsState.reason === 'personal-unsupported'
                  ? t('home.projects.personalUnavailable')
                  : projectsState.reason === 'version'
                    ? t('home.projects.versionUnsupported')
                    : t('home.projects.loadFailed')}
              </p>
              {projectsState.reason === 'personal-unsupported' && (
                <p className="m-0 max-w-[420px] text-[12px] leading-[1.55] text-muted-foreground">
                  {t('home.projects.personalUnavailableHint')}
                </p>
              )}
              {projectsState.reason === 'version' && (
                <>
                  <button
                    type="button"
                    data-testid="home-project-update-guide"
                    aria-expanded={versionGuideOpen}
                    className="mt-[2px] inline-flex min-h-[30px] items-center justify-center whitespace-nowrap rounded-lg border border-accent bg-accent px-[12px] text-[12px] font-medium text-white shadow-minimal transition-[background-color,box-shadow] duration-200 hover:bg-accent/90"
                    onClick={() => setVersionGuideOpen(open => !open)}
                  >
                    {versionGuideOpen ? t('home.projects.collapse') : t('home.projects.updateGuideAction')}
                  </button>
                  {versionGuideOpen && (
                    <div data-testid="home-project-update-guide-body" className="flex flex-col items-center gap-[8px] text-[12px] leading-[1.55]">
                      <p className="m-0 max-w-[420px] text-muted-foreground">
                        {t('home.projects.updateGuideBody')}
                      </p>
                      {settingsNavigationAvailable && (
                        <>
                          <button
                            type="button"
                            data-testid="home-project-client-update"
                            className="inline-flex min-h-[30px] items-center justify-center whitespace-nowrap rounded-lg border border-border bg-transparent px-[12px] text-[12px] font-medium text-foreground hover:bg-foreground-5"
                            onClick={() => navigate(routes.view.settings('about'))}
                          >
                            {t('home.projects.clientUpdateAction')}
                          </button>
                          <p className="m-0 text-[11px] leading-[1.45] text-muted-foreground">
                            {t('home.projects.clientUpdateNote')}
                          </p>
                        </>
                      )}
                    </div>
                  )}
                </>
              )}
              {projectsState.reason !== 'version' && (
                <button
                  type="button"
                  data-testid="home-project-error-retry"
                  className="mt-[2px] inline-flex min-h-[30px] items-center justify-center whitespace-nowrap rounded-lg border border-border bg-transparent px-[12px] text-[12px] font-medium text-foreground hover:bg-foreground-5"
                  onClick={reloadProjects}
                >
                  {t('homeApps.actions.tryAgain')}
                </button>
              )}
            </div>
          ) : (
            <>
              {projectsState.stale && (
                /* POO-245 HOME-UI-03: the stale marker is now the same
                horizontal banner as the app-directory one (left: the warning
                copy, right: the explicit retry). It stays up for the whole
                refresh (the reload keeps the ready state), and disappears on
                success. */
                <div
                  className="mb-[12px] flex flex-wrap items-center justify-between gap-[10px] rounded-xl border border-info/20 bg-info/8 px-4 py-3 text-xs text-info-text"
                  data-testid="home-project-stale"
                >
                  <span className="inline-flex items-center gap-[6px]">
                    <AlertTriangle className="size-[12px]" aria-hidden="true" />
                    {t('home.projects.stale')}
                  </span>
                  <button
                    type="button"
                    data-testid="home-project-stale-retry"
                    disabled={projectsRefreshing}
                    className="inline-flex min-h-[30px] shrink-0 items-center justify-center whitespace-nowrap rounded-lg border border-border bg-transparent px-[12px] text-[12px] font-medium text-foreground hover:bg-foreground-5"
                    onClick={reloadProjects}
                  >
                    {t('homeApps.actions.tryAgain')}
                  </button>
                </div>
              )}
              {sortedProjects.length === 0 && (defaultProjectEntryPending || defaultProjectMissingFromDirectory) ? (
                /* POO-240 U3 (P6): the entry decision of THIS scope is still
                running — the empty face would flash before the default
                project is created and opened (or the outcome settles), so
                the P4 loading skeleton holds the section a little longer.
                POO-240 (U5 evidence): the same skeleton covers a directory
                that predates a settled decision naming a default project —
                the cached empty list is stale, not 「还没有项目」. */
                projectLoadingSkeleton
              ) : sortedProjects.length === 0 ? (
                /* P4: the single verified-empty state — the header's create
                button above is the ONE primary action; no second same-weight
                button inside the dashed card. POO-430 U2: the copy now
                POINTS at the create entry (home.projects.emptyPointer). */
                <div
                  className="rounded-2xl border border-dashed border-border px-[20px] py-[30px] text-center text-[13px] text-muted-foreground"
                  data-testid="home-project-empty"
                >
                  {t('home.projects.emptyPointer')}
                </div>
              ) : (
                <>
                  <div className="grid grid-cols-1 gap-[16px] min-[761px]:grid-cols-2 min-[1081px]:grid-cols-3">
                    {filteredProjects.map((entry, index) => {
                      // POO-205: a project is "current" when it is the
                      // ENTERED project (the active-project bus), not when a
                      // space id matches — projects are no longer spaces.
                      const isCurrent = projectsOrgScope !== null
                        && getActiveProjectFor(projectsAccountId ?? '', projectsOrgScope.productSpaceId)?.projectId === entry.id
                      // POO-430 U2: this card's session facts from the ONE
                      // snapshot (the「上次」row and the chats count).
                      const entryFacts = sessionFactsFor(entry.id)
                      // Lightweight entry is a quick local navigation: only
                      // the TARGET card shows the busy face; a failed history
                      // read still lands the project home (never a dead card),
                      // so no persistent per-card error face is needed.
                      const cardEntering = enteringProject !== null
                        && enteringProject.scopeKey === projectsScopeKey
                        && enteringProject.projectId === entry.id
                      return (
                        <article
                          key={entry.id}
                          data-testid="home-project-card"
                          data-product-space-id={entry.id}
                          role="button"
                          tabIndex={0}
                          aria-label={entry.name}
                          aria-busy={cardEntering || undefined}
                          onClick={event => {
                            if (cardActivationTargetsNestedControl(event)) return
                            handleEnterProject(entry)
                          }}
                          onKeyDown={event => {
                            if (event.key !== 'Enter' && event.key !== ' ') return
                            if (cardActivationTargetsNestedControl(event)) return
                            event.preventDefault()
                            handleEnterProject(entry)
                          }}
                          className={cardVisibilityClass(index) + ' group relative flex cursor-pointer flex-col gap-[8px] rounded-2xl border border-border bg-surface client-material-card p-[18px] outline-none transition-colors duration-200 hover:border-foreground-20 focus-visible:border-accent'}
                        >
                          {/* POO-430 U3: the hover/keyboard-revealed ⋯ menu
                          (pin / rename / settings / members) — the same
                          component the continue card rides. The card's hover
                          chrome is now the quiet-paper border tint (POO-434
                          U2: no lift, no shadow); the card's target
                          discrimination keeps menu activations off the
                          whole-card entry. */}
                          <ProjectCardMenu
                            entry={entry}
                            spaceKind={spaceKind}
                            pinned={projectPinnedIds.has(entry.id)}
                            onTogglePin={handleToggleProjectPin}
                            onPanelIntent={handleCardPanelIntent}
                          />
                          {/* POO-434 U2 (Q14-A): 项目不要图标 — the 40px color
                          tile is gone entirely (no initial block, no
                          substitute icon). The「已打开」dot moves to the
                          CARD's top-right corner, beside (not under) the ⋯
                          menu (the menu occupies right-[10px..38px]
                          top-[10px..38px]; the dot sits at right-[44px],
                          vertically centered with it at top-[20px]). The
                          card's aria-label stays the pure project name.
                          复审 M6: the title row reserves the right band
                          (pr-[44px]) so a long first line ends before the
                          dot — and before the hover-revealed ⋯ menu. */}
                          {isCurrent && (
                            <span
                              data-testid="home-project-current"
                              aria-hidden="true"
                              className="absolute right-[44px] top-[20px] size-[8px] rounded-full bg-accent ring-2 ring-surface"
                            />
                          )}
                          <div className="flex items-start gap-[10px]">
                            <div className="min-w-0 flex-1">
                              <h3 className="m-0 line-clamp-2 pr-[44px] text-[15px] font-bold leading-[1.35]">
                                {entry.name}
                              </h3>
                              {/* The purpose line: whatever the directory
                              carries (one line, truncated); an equal-height
                              placeholder keeps every card's rows aligned when
                              the background introduction is absent (Q5). */}
                              <p
                                data-testid="home-project-purpose"
                                className="m-0 mt-[2px] min-h-[18px] truncate text-[12px] leading-[1.5] text-muted-foreground"
                              >
                                {entry.purpose ?? ''}
                              </p>
                            </div>
                          </div>
                          {cardEntering && (
                            <div
                              data-testid="home-project-entering"
                              className="flex items-center gap-[6px] text-[12px] font-medium text-accent"
                            >
                              <LoaderCircle className="size-[13px] shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                              <span>{t('home.projects.entering')}</span>
                            </div>
                          )}
                          {/* The「上次」row renders ONLY when the project has a
                          real conversation (the same selector the landing
                          invariant uses) — no fabricated history. */}
                          {entryFacts.lastSession && (
                            <p
                              data-testid="home-project-last"
                              className="m-0 truncate text-[11px] leading-[1.5] text-muted-foreground"
                            >
                              {formatHomeLastSessionLine(entryFacts.lastSession, continueNow, t, i18n.language)}
                            </p>
                          )}
                          <div className="mt-auto flex items-center justify-between gap-[6px] pt-[4px] text-[11px] text-muted-foreground">
                            {/* POO-430 U2: chats count ALWAYS renders (a
                            verified 0 tells the member the project is empty
                            just as honestly as a positive count tells them it
                            is not). POO-269 UI-2b (D12) still holds: the
                            member count renders for enterprise spaces only,
                            and only when the source knows it (P4). The U2
                            rewrite REMOVED the role badge and the constant
                            「进入项目」 label — the whole card is the single
                            activation target; the role returns only with the
                            U3 hover menu. */}
                            <span data-testid="home-project-chats">
                              {t('home.card.chatsCount', { count: entryFacts.chatsCount })}
                            </span>
                            <div className="flex min-w-0 items-center gap-[6px]">
                              {spaceKind !== 'personal' && typeof entry.memberCount === 'number' && (
                                <span className="whitespace-nowrap">
                                  {t('home.projects.memberCount', { count: entry.memberCount })}
                                </span>
                              )}
                              {/* POO-430 U3: the hover/keyboard-revealed
                              继续/开始 text button — the SAME forced landing a
                              continue-card click takes (targetSessionId when a
                              real conversation exists, plain entry when not).
                              POO-430 Fix-A (review): no per-button
                              stopPropagation and no card-level keydown hijack —
                              the card's target discrimination keeps this
                              button's activations (click, native Enter/Space)
                              off the whole-card path, and focused Enter/Space
                              here activates THIS button with its target. */}
                              <button
                                type="button"
                                data-testid="home-project-resume"
                                className="inline-flex min-h-[24px] shrink-0 items-center whitespace-nowrap rounded-md px-[6px] text-[11px] font-medium text-accent outline-none opacity-0 transition-opacity duration-200 hover:bg-foreground-5 focus-visible:bg-foreground-5 focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100"
                                onClick={() => {
                                  handleEnterProject(entry, entryFacts.lastSession
                                    ? { targetSessionId: entryFacts.lastSession.sessionId }
                                    : undefined)
                                }}
                              >
                                {entryFacts.lastSession ? t('home.continue.resume') : t('home.continue.start')}
                              </button>
                            </div>
                          </div>
                        </article>
                      )
                    })}
                  </div>
                  {/* U9: the expand/collapse row exists ONLY while the query
                  is empty — with an active query every match already shows,
                  so both controls would be meaningless. Neither control ever
                  touches the query (implicit erasure is impossible: the
                  collapse path flips the preference and nothing else; the
                  clearing gesture belongs to the input alone). */}
                  {sortedProjects.length > 0 && !projectQueryActive && (
                    projectsExpanded ? (
                      <div className="mt-[12px] flex flex-wrap items-center gap-[10px]">
                        <button
                          type="button"
                          data-testid="home-project-collapse"
                          className="inline-flex min-h-[30px] items-center justify-center whitespace-nowrap rounded-lg border border-border bg-transparent px-[12px] text-[12px] font-medium text-foreground hover:bg-foreground-5"
                          onClick={() => setProjectsExpanded(false)}
                        >
                          {t('home.projects.collapse')}
                        </button>
                      </div>
                    ) : (
                      projectsOverflow && (
                        /* P3: expand in place — the control's own visibility
                        tracks the current breakpoint (2×columns), so a wide
                        window that already shows every card shows no control.
                        POO-430 U2: the former bordered「查看全部（N）」button
                        is now an accent text link 「全部 N 个 ›」; the collapse
                        semantics and the active-query suspension are
                        unchanged. */
                        <div className={expandRowClass + ' mt-[12px]'}>
                          <button
                            type="button"
                            data-testid="home-project-expand"
                            className="inline-flex min-h-[30px] items-center gap-[2px] whitespace-nowrap rounded-lg text-[13px] font-medium text-accent outline-none hover:text-accent focus-visible:text-accent"
                            onClick={() => setProjectsExpanded(true)}
                          >
                            {t('home.projects.showAllLink', { count: sortedProjects.length })}
                            <ChevronRight className="size-[14px]" aria-hidden="true" />
                          </button>
                        </div>
                      )
                    )
                  )}
                </>
              )}
            </>
          )}
        </section>
      )}

      {/* POO-340: the standalone device-local section (POO-154) is merged
      into the 我的应用 grid below — the local items render there FIRST, still
      read from the tab shell (a local fact, independent of the catalog
      phases). */}

      {/* ── POO-430 U4 — the apps region, default view ─────────────────────
      The「应用」icon strip: title + hint with the「全部应用」text link
      (rendered whenever the expanded view has something to offer — any app,
      the hidden-restore rows, a rejected directory or a failed 我的应用
      load), then the horizontally scrollable icon row (space apps first; a
     「我的」group with the device-local and space-saved rows behind a
      vertical rule; personal spaces render the「我的」group only). The
      honest strip-empty face replaces the merged vacuum here; the merged
      component itself stays with the expanded directory. POO-245
      (HOME-UI-06): the former manage-skills header entry stays hidden by
      product decision (2026-12-02). POO-430 Fix-A (review): the strip no
      longer dies with the space catalog — a signed-out home (no
      productSpace) that still holds device-local or space-saved rows keeps
      its strip and its re-open entry (the POO-340 promise); the space group
      is naturally empty there. */}
      {!appsDirectoryExpanded && directoryBanners}

      {/* POO-430 U5: the shared phase faces render in the default view too —
      same layer as the banners, BEFORE the strip. While a face is up the
      strip (and its empty claim) stays out entirely: loading and load-failed
      are never painted as 「还没有应用」 (P4). */}
      {!appsDirectoryExpanded && directoryPhaseFace}

      {(catalog.productSpace || hasAnyAppsForStrip) && !appsDirectoryExpanded && !directoryPhaseFace && (
        <section className="mb-[36px]" data-testid="home-apps-strip">
          <div className="mb-[16px] flex flex-wrap items-center justify-between gap-[12px]">
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-[10px] gap-y-[2px]">
              {/* The strip header keeps the long-standing home-apps-title
              marker; the old home.apps.title key was retired (the
              sectionTitle/sectionHint pair replaced it). */}
              <h2
                className="m-0 text-[20px] font-[720] tracking-[-0.03em]"
                data-testid="home-apps-title"
              >
                {t('home.apps.sectionTitle')}
              </h2>
              <span className="text-[12px] leading-[1.5] text-foreground-60">
                {t('home.apps.sectionHint')}
              </span>
            </div>
            {openAllReachable && (
              <button
                type="button"
                data-testid="home-apps-open-all"
                className="inline-flex min-h-[30px] shrink-0 items-center gap-[2px] whitespace-nowrap rounded-lg text-[13px] font-medium text-accent outline-none hover:text-accent focus-visible:text-accent"
                onClick={() => setAppsDirectoryExpanded(true)}
              >
                {t('home.apps.openAll')}
                <ChevronRight className="size-[14px]" aria-hidden="true" />
              </button>
            )}
          </div>
          {bothPartitionsEmpty ? (
            /* The verified-empty claim (never over a loading/failed/
            rejected partition, never with a banner active — those phases
            are mutually exclusive with the empty phase this reads). */
            <p
              className="m-0 rounded-2xl border border-dashed border-border px-[20px] py-[24px] text-center text-[13px] text-muted-foreground"
              data-testid="home-apps-strip-empty"
            >
              {t('home.apps.stripEmpty')}
            </p>
          ) : hasAnyAppsForStrip && (
            <TooltipProvider delayDuration={300}>
              <div className="-mx-[4px] flex items-start gap-[8px] overflow-x-auto px-[4px] pb-[4px] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                {spaceKind !== 'personal' && stripSpaceEntries.map((entry) => (
                  <HomeAppStripItem
                    key={entry.identityKey}
                    testId={`home-apps-strip-item-${entry.app.id}`}
                    name={entry.app.name}
                    description={entry.app.description}
                    tile={entry.app.iconUrl
                      ? <img src={entry.app.iconUrl} alt="" className="size-full object-cover" />
                      : (
                        <span className={'grid size-full place-items-center text-[17px] font-semibold text-white ' + tileColorForName(entry.app.name)}>
                          {tileInitialForName(entry.app.name)}
                        </span>
                      )}
                    disabledTitle={stripUnavailableTitleFor(entry)}
                    onOpen={() => handleOpenApp(entry)}
                  />
                ))}
                {(localApps.length > 0 || myApps.state.apps.length > 0) && (
                  <div className="flex shrink-0 items-start gap-[8px] border-l border-border pl-[12px]">
                    <span
                      className="whitespace-nowrap pt-[14px] text-[12px] leading-[1.4] text-muted-foreground"
                      data-testid="home-apps-strip-mine-label"
                    >
                      {t('home.apps.mineGroup')}
                    </span>
                    {/* The mine group keeps each row's OWN established face:
                    the device-local Shapes glyph tile and the space-saved
                    letter tile (both on the accent-soft ground their cards
                    use), sized exactly like the space-app tiles. Fix-B: the
                    letter tile uses the SHARED initial rule (CJK verbatim /
                    Latin upper-cased) — a lowercase latin name no longer
                    paints a lowercase tile while every other home tile paints
                    upper. Device-local rows keep their glyph and their
                    always-open behavior (a device fact, independent of the
                    space catalog); the space-saved rows take the same
                    unavailable look as the space group when the directory is
                    not ready (their open gate toasts identically). */}
                    {/* POO-486: the connector market's fixed app tile — the
                    builtin's open door (openApp delegates to the singleton
                    connector tab). Same strip face as the mine-group tiles;
                    first position so the market is discoverable without any
                    catalog or catalog-ready state. */}
                    <HomeAppStripItem
                      testId="home-apps-strip-item-connector"
                      name={t('connector.tabTitle')}
                      description={t('connector.market.subtitle')}
                      tile={(
                        <span className="grid size-full place-items-center bg-[var(--accent-soft)] text-accent">
                          <Plug className="size-[18px]" aria-hidden="true" />
                        </span>
                      )}
                      onOpen={() => openApp(CONNECTOR_APP_DEFINITION)}
                    />
                    {localApps.map((app) => (
                      <HomeAppStripItem
                        key={`local-${app.id}`}
                        testId={`home-apps-strip-item-${app.id}`}
                        name={pinnedCanvasAppLabel(app, t)}
                        tile={(
                          <span className="grid size-full place-items-center bg-[var(--accent-soft)] text-accent">
                            <Shapes className="size-[18px]" aria-hidden="true" />
                          </span>
                        )}
                        onOpen={() => openApp(app)}
                      />
                    ))}
                    {myApps.state.apps.map((app) => (
                      <HomeAppStripItem
                        key={app.appId}
                        testId={`home-apps-strip-item-${app.appId}`}
                        name={app.name}
                        tile={(
                          <span className="grid size-full place-items-center bg-[var(--accent-soft)] text-accent">
                            <span className="text-[17px] font-semibold">{tileInitialForName(app.name)}</span>
                          </span>
                        )}
                        disabledTitle={phase !== 'ready'
                          ? (phase === 'offline' ? t('homeApps.organization.offlineWarning') : t('homeApps.errors.unavailable'))
                          : null}
                        onOpen={() => { void handleOpenMyApp(app) }}
                      />
                    ))}
                  </div>
                )}
              </div>
            </TooltipProvider>
          )}
        </section>
      )}

      {/* ── POO-430 U4 — the apps region, expanded in-home directory ──────
      The complete directory view behind「全部应用」: header (collapse link
      back to the strip) → toolbar → banners → shared grid with its
      restore/vacuum faces → 「我的应用」 partition → confirm dialogs.
      Everything below keeps its pre-U4 JSX and semantics verbatim; the
      expansion never resets the search/filter state. */}
      {catalog.productSpace && appsDirectoryExpanded && (
        <div className="mb-[16px] flex flex-wrap items-center justify-between gap-[12px]">
          <h2
            className="m-0 text-[20px] font-[720] tracking-[-0.03em]"
            data-testid="home-all-apps-title"
          >
            {t('home.allApps.title')}
          </h2>
          <button
            type="button"
            data-testid="home-apps-collapse"
            className="inline-flex min-h-[30px] shrink-0 items-center gap-[2px] whitespace-nowrap rounded-lg text-[13px] font-medium text-accent outline-none hover:text-accent focus-visible:text-accent"
            onClick={() => setAppsDirectoryExpanded(false)}
          >
            {t('home.apps.collapseAll')}
          </button>
        </div>
      )}

      {/* Prototype `.r14-toolbar`: search + source filter + sort. Hidden when
      the directory cannot be verified AND nothing cached is retained (a
      refresh failure over a retained cache keeps the toolbar usable over the
      stale rows), matching the prototype LOAD-FAIL state. U4: expanded-view
      only — the strip above reads the full unfiltered directory. */}
      {catalog.productSpace && appsDirectoryExpanded && (phase !== 'error' || hasCachedCatalog) && (
        <div
          className="mb-[24px] flex flex-wrap items-end gap-[16px]"
          data-testid="home-directory-toolbar"
        >
          <label className="grid min-w-[220px] flex-1 gap-[6px] text-[14px] text-muted-foreground">
            <span>{t('poo70.h3.home.searchLabel')}</span>
            <input
              type="search"
              value={query}
              onChange={event => setQuery(event.target.value)}
              placeholder={t('poo70.h3.home.searchPlaceholder')}
              data-testid="home-directory-search"
              className="min-h-[38px] w-full appearance-none rounded-lg border border-border bg-surface client-material-card px-[12px] py-[9px] text-[15px] text-foreground outline-none focus-visible:border-accent [&::-webkit-search-cancel-button]:appearance-none"
            />
          </label>
          <label className="grid gap-[6px] text-[14px] text-muted-foreground">
            <span>{t('homeApps.allApps.sourceLabel')}</span>
            <WorkbenchSelect
              value={sourceFilter}
              onValueChange={setSourceFilter}
              aria-label={t('homeApps.allApps.sourceLabel')}
              data-testid="home-directory-source"
              options={[{ value: 'all', label: t('poo70.h3.home.sourceAll') }, ...sourceOptions.map(option => ({ value: option.key, label: option.label }))]}
            />
          </label>
          <label className="grid gap-[6px] text-[14px] text-muted-foreground">
            <span>{t('poo70.h3.home.sortLabel')}</span>
            <WorkbenchSelect<HomeAppSortMode>
              value={sortMode}
              onValueChange={setSortMode}
              aria-label={t('poo70.h3.home.sortLabel')}
              data-testid="home-directory-sort"
              options={[
                { value: 'recent', label: t('poo70.h3.home.sortRecent') },
                { value: 'frequent', label: t('poo70.h3.home.sortFrequent') },
                { value: 'name', label: t('poo70.h3.home.sortName') },
              ]}
            />
          </label>
        </div>
      )}

      {appsDirectoryExpanded && directoryBanners}

      {appsDirectoryExpanded && (
      <section>
        <div className="grid grid-cols-1 gap-[16px] min-[761px]:grid-cols-2 min-[1081px]:grid-cols-3">
          {/* POO-205 Catalog v2: no built-in cards here anymore — the Polo
          assistant is a base capability (opened from chat) and the enterprise
          knowledge base retired into the project shared-file area. The grid
          renders ONLY catalog rows (shared apps/skills). */}
          {/* POO-430 U5: the loading/load-failed tiles are the SHARED
          `directoryPhaseFace` now (same JSX and testids as before — only the
          owner changed). The expanded grid keeps its original spot for them;
          the default view renders the same element above the strip. */}
          {directoryPhaseFace ?? (
            <>
              {showDirectoryRows && visibleEntries.map((entry) => {
                // POO-70 visual review R1 F2: a work whose every recorded
                // source is a lost circle authorization renders UNAVAILABLE —
                // disabled open (§13.11 不可用需明确原因) + the reason/rejoin
                // guidance under the card (the C4 不可用作品说明 pattern).
                // Rows with any remaining valid source keep the normal card.
                const sourceLost = hasOnlyLostCircleSources(entry)
                return (
                  /* POO-245 HOME-UI-07: the grid stretches THIS cell, so the
                  flex column hands the row height down to the card (h-full)
                  for equal-height rows. The 不可用 reason line below stays a
                  cell sibling — it may raise its own row, never one card. */
                  <div key={entry.identityKey} className="group relative flex flex-col">
                    <MemberAppCard
                      variant="home"
                      app={entry.app}
                      runtimeStatus={runtimeStatusFor(entry.app)}
                      identityKey={entry.identityKey}
                      busy={Boolean(memberActions.operationStates[entry.identityKey])}
                      testId="home-directory-app"
                      openDisabled={entry.launchBlocked}
                      onOpen={() => handleOpenApp(entry)}
                    />
                    {entry.launchBlocked && (
                      <p
                        className="m-0 mt-[6px] px-[2px] text-[14px] leading-[1.5] text-muted-foreground"
                        data-testid={`home-directory-app-unavailable-${entry.identityKey}`}
                      >
                        {sourceLost
                          ? t('poo70.h3.home.sourceLostReason')
                          : t('homeApps.errors.unavailable')}
                      </p>
                    )}
                    {/* P70-HOME-01 保留本机隐藏恢复: a local hide control on
                    every row — a display preference of THIS device, never an
                    uninstall or an authorization change. The work moves to the
                    in-page restore section below the grid. Rendered on ready
                    rows only (a cached denied/offline/error row must not invite
                    preference writes over a non-authoritative view). */}
                    {phase === 'ready' && (
                      <button
                        type="button"
                        data-testid={`home-directory-hide-${entry.identityKey}`}
                        aria-label={t('poo70.h3.home.hideAction')}
                        title={t('poo70.h3.home.hideAction')}
                        onClick={() => handleHideApp(entry)}
                        className="absolute right-[10px] top-[10px] grid size-[26px] place-items-center rounded-lg text-foreground-40 opacity-0 transition-opacity hover:bg-foreground-5 hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100"
                      >
                        <EyeOff className="size-[13px]" aria-hidden="true" />
                      </button>
                    )}
                    {/* Retained local management: a work App installed on THIS
                    device keeps its uninstall entry even when the directory row
                    is not launchable (withdrawn tombstone / blocked row). The
                    entry is page-level UI on the existing uninstall flow; it
                    sits beside the hide control when both are present. */}
                    {catalog.getInstallState(entry.app)?.state === 'installed' && (
                      <button
                        type="button"
                        data-testid={`home-directory-uninstall-${entry.identityKey}`}
                        aria-label={t('homeApps.actions.uninstall')}
                        title={t('homeApps.actions.uninstall')}
                        onClick={() => setUninstallTarget(entry.app)}
                        className={
                          phase === 'ready'
                            ? 'absolute right-[40px] top-[10px] grid size-[26px] place-items-center rounded-lg text-foreground-40 opacity-0 transition-opacity hover:bg-foreground-5 hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100'
                            : 'absolute right-[10px] top-[10px] grid size-[26px] place-items-center rounded-lg text-foreground-40 opacity-0 transition-opacity hover:bg-foreground-5 hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100'
                        }
                      >
                        <Trash2 className="size-[13px]" aria-hidden="true" />
                      </button>
                    )}
                  </div>
                )
              })}
            </>
          )}
        </div>

        {showDirectoryRows && hiddenVisibleEntries.length > 0 && (
          /* P70-HOME-01 保留本机隐藏恢复: the in-page restore surface —
          everything THIS device hid from THIS account+space context, each
          with an explicit restore action back into the directory. */
          <div
            className="mt-[16px] rounded-2xl border border-dashed border-border px-[20px] py-[18px]"
            data-testid="home-directory-hidden-section"
          >
            <div className="flex items-center gap-[8px]">
              <EyeOff className="size-[14px] text-muted-foreground" aria-hidden="true" />
              <h2 className="m-0 text-[14px] font-semibold tracking-[-0.01em] text-muted-foreground">
                {t('poo70.h3.home.hiddenSectionTitle')}
              </h2>
              <span className="inline-flex min-h-[18px] items-center rounded-full bg-foreground/6 px-[7px] text-[14px] font-medium text-muted-foreground">
                {hiddenVisibleEntries.length}
              </span>
            </div>
            <ul className="m-0 mt-[10px] grid list-none gap-[6px] p-0">
              {hiddenVisibleEntries.map(entry => (
                <li
                  key={entry.identityKey}
                  className="flex min-h-[34px] items-center justify-between gap-[12px] rounded-xl px-[10px] hover:bg-foreground-4"
                  data-testid={`home-directory-hidden-item-${entry.identityKey}`}
                >
                  <span className="min-w-0 truncate text-[14px] text-foreground-70">{entry.app.name}</span>
                  <button
                    type="button"
                    data-testid={`home-directory-hidden-restore-${entry.identityKey}`}
                    className="inline-flex min-h-[26px] shrink-0 items-center justify-center whitespace-nowrap rounded-lg border border-border bg-transparent px-[10px] text-[14px] font-medium text-foreground hover:bg-foreground-5"
                    onClick={() => handleRestoreApp(entry)}
                  >
                    {t('poo70.h3.home.hiddenRestore')}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}

        {directoryRejected && (
          <div
            className="mt-[16px] grid justify-items-center gap-[10px] rounded-2xl border border-dashed border-destructive/30 px-[20px] py-[34px] text-center"
            data-testid="home-directory-rejected"
          >
            <span className="grid size-[52px] place-items-center rounded-2xl bg-destructive/10 text-destructive">
              <ShieldQuestion className="size-[25px]" aria-hidden="true" />
            </span>
            <h2 className="m-0 text-[18px] font-bold tracking-[-0.02em]">
              {t('poo70.h3.home.rejectedTitle')}
            </h2>
            <p className="m-0 max-w-[460px] text-[14px] leading-[1.5] text-muted-foreground">
              {t('poo70.h3.home.rejectedHint')}
            </p>
            <button
              type="button"
              className="mt-[4px] inline-flex min-h-[32px] items-center justify-center whitespace-nowrap rounded-lg border border-border bg-transparent px-[12px] text-[14px] font-medium text-foreground hover:bg-foreground-5"
              onClick={() => { void catalog.sync(true) }}
            >
              {t('homeApps.actions.tryAgain')}
            </button>
          </div>
        )}
        {directoryEmpty && !directoryRejected && catalog.productSpace && (
          /* Honest vacuum (P70-HOME-03) + C11 (R15) merged vacuum: personal
          spaces invite the circles join path, enterprise spaces say plainly
          that nothing has been distributed yet — never a generic "no
          results". With BOTH partitions verifiably empty this is the page's
          ONE empty state and the hint speaks for both (saved AND shared
          apps); the enterprise/personal faces keep their distinct guidance.
          A 我的应用 partition still loading/failed never merges — its own
          face renders in its section instead. */
          <div
            className="mt-[16px] grid justify-items-center gap-[10px] rounded-2xl border border-dashed border-border px-[20px] py-[34px] text-center"
            data-testid={spaceKind === 'enterprise'
              ? 'home-directory-empty-enterprise'
              : 'home-directory-empty-personal'}
          >
            {spaceKind === 'enterprise' ? (
              <>
                <h2 className="m-0 text-[18px] font-bold tracking-[-0.02em]">
                  {t('homeApps.allApps.empty')}
                </h2>
                <p className="m-0 max-w-[460px] text-[14px] leading-[1.5] text-muted-foreground">
                  {bothPartitionsEmpty
                    ? t('home.appsSection.emptyMergedEnterprise')
                    : t('poo70.h3.home.emptyEnterprise')}
                </p>
              </>
            ) : (
              <>
                <span className="grid size-[52px] place-items-center rounded-2xl bg-info/10 text-info">
                  <LayoutGrid className="size-[25px]" aria-hidden="true" />
                </span>
                <h2 className="m-0 text-[18px] font-bold tracking-[-0.02em]">
                  {t('poo70.h3.home.emptyPersonalTitle')}
                </h2>
                <p className="m-0 max-w-[460px] text-[14px] leading-[1.5] text-muted-foreground">
                  {bothPartitionsEmpty
                    ? t('home.appsSection.emptyMergedPersonal')
                    : t('poo70.h3.home.emptyPersonalHint')}
                </p>
              </>
            )}
          </div>
        )}
        {showDirectoryRows && phase === 'ready' && directory.entries.length === 0 && myApps.state.apps.length > 0 && (
          /* POO-205: the space holds ONLY member rows — the shared grid is
          honestly empty while the 我的应用 partition above carries the rows
          (the phase counts both partitions, so this face must exist). */
          <div
            className="mt-[16px] grid justify-items-center gap-[10px] rounded-2xl border border-dashed border-border px-[20px] py-[34px] text-center"
            data-testid="home-directory-shared-empty"
          >
            <h2 className="m-0 text-[18px] font-bold tracking-[-0.02em]">
              {t('homeApps.allApps.empty')}
            </h2>
            <p className="m-0 max-w-[460px] text-[14px] leading-[1.5] text-muted-foreground">
              {t('poo70.h3.home.emptyEnterprise')}
            </p>
          </div>
        )}
        {phase === 'ready' && matchableEntries.length > 0 && visibleEntries.length === 0 && (
          /* Prototype `[data-library-empty]`: the search/filter vacuum —
          distinct from the directory vacuum above, with the explicit clear
          action. Fully-hidden directories do NOT show this: the restore
          section below is the accurate feedback for that state. */
          <div
            className="mt-[16px] grid justify-items-center gap-[8px] rounded-2xl border border-dashed border-border px-[20px] py-[30px] text-center"
            data-testid="home-directory-no-match"
          >
            <h2 className="m-0 text-[16px] font-bold tracking-[-0.02em]">
              {t('poo70.h3.home.noMatch')}
            </h2>
            <p className="m-0 text-[14px] leading-[1.5] text-muted-foreground">
              {t('poo70.h3.home.noMatchHint')}
            </p>
            <button
              type="button"
              className="mt-[2px] inline-flex min-h-[30px] items-center justify-center whitespace-nowrap rounded-lg border border-border bg-transparent px-[12px] text-[14px] font-medium text-foreground hover:bg-foreground-5"
              onClick={() => {
                setQuery('')
                setSourceFilter('all')
              }}
            >
              {t('poo70.h3.home.clearFilters')}
            </button>
          </div>
        )}
      </section>
      )}

      {/* POO-205 (Q7/Q11) 「我的应用」分区 — AFTER the shared directory
      (C11/R15 IA order): the partition sits AFTER the shared app grid so
      the toolbar-filtered grid stays adjacent to its toolbar in one
      segment. POO-340: ONE merged list — the device-local apps (保存到本机)
      render FIRST, then the space-saved rows, each row marked 「仅本机」 /
      「已保存到空间」. The space rows keep the open action and (enterprise
      spaces only) the explicit publish / withdraw actions. The partition
      carries its own title, vacuum and failure faces; a personal space
      renders the same partition WITHOUT the publish entry. C12 (R14): the
      space rows gate on the LIST's committed scope — the member apps render
      in personal AND enterprise spaces alike; only the publish entry stays
      enterprise-only. POO-340 visibility: the partition renders when the
      member is signed in to a space OR at least one device-local app
      exists (signed-out homes keep their local re-open entry).
      POO-430 U4: the partition is EXPANDED-view content — the default
      view's strip carries the same rows as its「我的」group (title and
      count badge stay here). */}
      {appsDirectoryExpanded && (myApps.scope || localApps.length > 0) && (
        <section className="mb-[36px]" data-testid="home-my-apps">
          <div className="mb-[16px] flex flex-wrap items-center justify-between gap-[12px]">
            <div className="flex min-w-0 items-center gap-[10px]">
              <h2
                className="m-0 text-[20px] font-[720] tracking-[-0.03em]"
                data-testid="home-my-apps-title"
              >
                {t('poo205.myApps.title')}
              </h2>
              <span
                className="inline-flex min-h-[20px] items-center rounded-full bg-foreground-5 px-[8px] text-[12px] font-medium text-muted-foreground"
                data-testid="home-my-apps-count"
              >
                {localApps.length + myApps.state.apps.length}
              </span>
            </div>
            <p className="m-0 min-w-0 flex-1 text-[13px] leading-[1.5] text-foreground-60">
              {/* POO-269 UI-2b (D12): a PERSONAL space cannot publish, so the
              subtitle swaps to the personal key without the publish clause;
              enterprise keeps the production key. POO-340: a signed-out home
              (no space kind) reads the personal key too — there is no space
              to publish into. */}
              {spaceKind === 'enterprise' ? t('poo205.myApps.subtitle') : t('poo205.myApps.subtitlePersonal')}
            </p>
          </div>
          {/* POO-340 review: the loading / failure faces belong to the SPACE
          rows only, so they gate on `!hasLocalApps` — with device-local tiles
          present the merged grid below always renders and these faces show
          after it instead (in the space rows' place). */}
          {!hasLocalApps && myApps.state.loading
            ? renderSpaceRowsPhaseFace('loading', false)
            : !hasLocalApps && myApps.state.errorCode
              ? renderSpaceRowsPhaseFace('error', false)
              : myApps.state.apps.length === 0 && localApps.length === 0 && !bothPartitionsEmpty ? (
            /* C11 (R15): this own vacuum only renders when the shared
            directory still has rows — with BOTH partitions empty the page's
            single merged empty state (in the shared-grid section above)
            speaks for both, so the partition keeps just its header row.
            POO-340: device-local items count as rows here too. */
            <div
              className="rounded-2xl border border-dashed border-border px-[20px] py-[24px] text-center text-[13px] text-muted-foreground"
              data-testid="home-my-apps-empty"
            >
              {t('poo205.myApps.empty')}
            </div>
          ) : (
            <div
              className="grid grid-cols-1 gap-[16px] min-[761px]:grid-cols-2 min-[1081px]:grid-cols-3"
              data-testid="home-myapp-grid"
            >
              {/* POO-340: the device-local apps FIRST (the POO-154 tile
              treatment — name, 「仅本机」 badge, open, remove — now inside the
              merged grid). Open/remove go through the same TabShell paths the
              standalone section used, so the transcript card's saved-state
              mirror stays one truth. */}
              {localApps.map((app) => {
                const label = pinnedCanvasAppLabel(app, t)
                return (
                  <div key={app.id} className="group relative flex flex-col">
                    <article
                      data-testid={`home-myapp-local-${app.id}`}
                      className="flex h-full min-h-[210px] min-[1081px]:min-h-[222px] cursor-pointer flex-col rounded-2xl border border-border bg-surface client-material-card p-[18px] transition-colors duration-200 hover:border-foreground-20 min-[1081px]:p-[20px]"
                      onClick={() => openApp(app)}
                    >
                      <div className="mb-[18px] flex items-start justify-between gap-[8px]">
                        {/* Device-local rows carry no iconUrl either — the
                        Shapes glyph tile is the local face (ex POO-154). */}
                        <span className="grid size-[42px] flex-none place-items-center rounded-[13px] bg-[var(--accent-soft)] text-accent"> {/* uio3-exempt: Q14-A 应用图标 tile */}
                          <Shapes className="size-[18px]" aria-hidden="true" />
                        </span>
                        <span className="inline-flex shrink-0 items-center whitespace-nowrap rounded-full bg-foreground-5 px-[8px] py-[1px] text-[11px] font-semibold leading-[1.6] text-muted-foreground">
                          {t('poo205.myApps.badge.local')}
                        </span>
                      </div>
                      <h3 className="m-0 min-w-0 truncate text-[16px] font-bold leading-[normal]" title={label}>{label}</h3>
                      <div className="mt-auto flex items-center justify-end gap-[7px] pt-[14px]">
                        <button
                          type="button"
                          data-testid={`home-myapp-local-remove-${app.id}`}
                          className="inline-flex min-h-[30px] items-center justify-center whitespace-nowrap rounded-lg border border-border bg-transparent px-[12px] text-[13px] font-medium text-foreground hover:bg-foreground-5"
                          onClick={(event) => {
                            event.stopPropagation()
                            void removeApp(app.id)
                          }}
                        >
                          {t('poo205.myApps.removeLocalAction')}
                        </button>
                        <button
                          type="button"
                          data-testid={`home-myapp-local-open-${app.id}`}
                          className="inline-flex min-h-[30px] items-center justify-center whitespace-nowrap rounded-lg border border-accent bg-accent px-[12px] text-[13px] font-semibold text-white shadow-minimal transition-[background-color,box-shadow] duration-200 hover:bg-accent/90"
                          onClick={(event) => {
                            event.stopPropagation()
                            openApp(app)
                          }}
                        >
                          {t('homeApps.canvas.open')}
                        </button>
                      </div>
                    </article>
                  </div>
                )
              })}
              {/* C12 (R14): each row IS a myapps:list entry — no catalog-row
              correlation. The published badge and the withdraw entry read
              `publishedEntryId` straight off the row; open keys on the
              member-app id DIRECTLY. POO-340: every row here is also a
              saved-to-space app, so it carries the 「已保存到空间」 marker
              next to the publish state. */}
              {myApps.state.apps.map((app) => {
                const publishing = myApps.state.publishingAppIds.has(app.appId)
                const withdrawing = myApps.state.withdrawingAppIds.has(app.appId)
                const deleting = myApps.state.deletingAppIds.has(app.appId)
                const published = Boolean(app.publishedEntryId)
                return (
                  /* POO-245 HOME-UI-07: same equal-height rule as the shared
                  grid — the cell is a flex column, the card fills it. */
                  <div key={app.appId} className="group relative flex flex-col">
                    <article
                      data-testid="home-myapp-card"
                      data-identity-key={app.appId}
                      aria-busy={publishing || withdrawing || deleting || undefined}
                      className="flex h-full min-h-[210px] min-[1081px]:min-h-[222px] flex-col rounded-2xl border border-border bg-surface client-material-card p-[18px] transition-colors duration-200 hover:border-foreground-20 min-[1081px]:p-[20px]"
                    >
                      <div className="mb-[18px] flex items-start justify-between gap-[8px]">
                        {/* myapps:list rows carry no iconUrl (admin wire
                        has none) — the letter tile is the only face. */}
                        <span className="grid size-[42px] flex-none place-items-center overflow-hidden rounded-[13px] bg-[var(--accent-soft)] text-accent"> {/* uio3-exempt: Q14-A 应用图标 tile */}
                          <span className="text-[17px] font-semibold">{app.name.slice(0, 1)}</span>
                        </span>
                        {/* POO-340: the space-saved marker distinguishes the
                        row from the device-local items rendered first; the
                        published state reads the ROW (C12, R14): a non-null
                        publishedEntryId IS published — no pairing with the
                        catalog projection. POO-340 re-review: the pair needs
                        more width than the card leaves next to the tile in
                        de/pl around the 1081–1100px window, so the pair may
                        shrink and the badges wrap onto a second line (small
                        row gap); each badge itself stays one line. */}
                        <div className="flex min-w-0 flex-wrap items-center gap-x-[6px] gap-y-[4px]">
                          <span
                            data-testid={`home-myapp-badge-saved-${app.appId}`}
                            className="inline-flex shrink-0 items-center whitespace-nowrap rounded-full bg-foreground-5 px-[8px] py-[1px] text-[11px] font-semibold leading-[1.6] text-muted-foreground"
                          >
                            {t('poo205.myApps.badge.saved')}
                          </span>
                          <span
                            data-testid={`home-myapp-badge-${app.appId}`}
                            className={
                              published
                                ? 'inline-flex shrink-0 items-center whitespace-nowrap rounded-full bg-success/10 px-[8px] py-[1px] text-[11px] font-semibold leading-[1.6] text-success'
                                : 'inline-flex shrink-0 items-center whitespace-nowrap rounded-full bg-foreground-5 px-[8px] py-[1px] text-[11px] font-semibold leading-[1.6] text-muted-foreground'
                            }
                          >
                            {published
                              ? t('poo205.myApps.badge.published')
                              : t('poo205.myApps.badge.unpublished')}
                          </span>
                        </div>
                      </div>
                      <h3 className="m-0 min-w-0 truncate text-[16px] font-bold leading-[normal]">{app.name}</h3>
                      <p className="mt-[17px] line-clamp-3 min-h-[4.8em] text-[14px] leading-[1.6] text-muted-foreground">
                        {app.description || t('homeApps.noDescription')}
                      </p>
                      <div className="mt-auto flex items-center justify-end gap-[7px] pt-[14px]">
                        {/* Publish (enterprise only) / withdraw / delete —
                        publish and delete route through their explicit
                        confirmations; withdraw is reversible and stays
                        one-click. A personal space never renders publish. */}
                        {myApps.canPublish && !published && (
                          <button
                            type="button"
                            data-testid={`home-myapp-publish-${app.appId}`}
                            disabled={publishing}
                            className="inline-flex min-h-[30px] items-center justify-center whitespace-nowrap rounded-lg border border-border bg-transparent px-[12px] text-[13px] font-medium text-foreground hover:bg-foreground-5 disabled:opacity-60"
                            onClick={() => { setPublishConfirmTarget(app) }}
                          >
                            {publishing
                              ? t('poo205.myApps.publishingAction')
                              : t('poo205.myApps.publishAction')}
                          </button>
                        )}
                        {published && (
                          <button
                            type="button"
                            data-testid={`home-myapp-withdraw-${app.appId}`}
                            disabled={withdrawing}
                            className="inline-flex min-h-[30px] items-center justify-center whitespace-nowrap rounded-lg border border-border bg-transparent px-[12px] text-[13px] font-medium text-foreground hover:bg-foreground-5 disabled:opacity-60"
                            onClick={() => { void handleWithdrawMyApp(app) }}
                          >
                            {withdrawing
                              ? t('poo205.myApps.withdrawingAction')
                              : t('poo205.myApps.withdrawAction')}
                          </button>
                        )}
                        <button
                          type="button"
                          data-testid={`home-myapp-delete-${app.appId}`}
                          disabled={deleting}
                          className="inline-flex min-h-[30px] items-center justify-center whitespace-nowrap rounded-lg border border-transparent bg-transparent px-[12px] text-[13px] font-medium text-destructive hover:bg-destructive/10 disabled:opacity-60"
                          onClick={() => { setDeleteConfirmTarget(app) }}
                        >
                          {deleting
                            ? t('poo205.myApps.deletingAction')
                            : t('poo205.myApps.deleteAction')}
                        </button>
                        {/* Open keys on the member-app id DIRECTLY (C12,
                        R14): resolve-launch by appId through the A3a admin
                        branch, then the SAME install-confirmation/handoff
                        flow as the shared grid. */}
                        <button
                          type="button"
                          data-testid={`home-myapp-open-${app.appId}`}
                          disabled={deleting}
                          className="inline-flex min-h-[30px] items-center justify-center whitespace-nowrap rounded-lg border border-accent bg-accent px-[12px] text-[13px] font-semibold text-white shadow-minimal transition-[background-color,box-shadow] duration-200 hover:bg-accent/90 disabled:cursor-not-allowed disabled:opacity-60"
                          onClick={() => { void handleOpenMyApp(app) }}
                        >
                          {t('common.open')}
                        </button>
                      </div>
                    </article>
                  </div>
                )
              })}
            </div>
          )}
          {/* POO-340 review: with device-local tiles present the space list's
          phase faces render AFTER the merged grid, in the space rows' place —
          the tiles above stay visible while the space list loads or fails
          (retry re-issues myapps:list only). The `!hasLocalApps` branches of
          the chain above keep the same faces for the no-local case. */}
          {hasLocalApps && myApps.state.loading && renderSpaceRowsPhaseFace('loading', true)}
          {hasLocalApps && myApps.state.errorCode && renderSpaceRowsPhaseFace('error', true)}
        </section>
      )}

      {catalog.productSpace && spaceKind === 'personal' && showCirclesCard && (
        <HomeSpaceContext
          spaceName={activeProductSpace?.name
            || t('homeApps.organization.current')}
          spaceKind="personal"
          spaceCategory={spaceCategory}
          creatorCircles={catalog.creatorCircles}
          spaceKey={catalog.productSpace.productSpaceContextKey}
        />
      )}

      {/* POO-205 C12: the publish confirmation — publishing makes the app
      visible to the WHOLE organization's space directory, so the click only
      stages; cancel stages nothing. */}
      <Dialog open={Boolean(publishConfirmTarget)} onOpenChange={(open) => {
        if (!open) setPublishConfirmTarget(null)
      }}>
        <DialogContent style={workbenchStyle} overlayStyle={workbenchStyle} overlayClassName={clientWorkbenchOverlayClassName} className={clientWorkbenchDialogClassName}>
          <DialogHeader>
            <DialogTitle data-testid="home-myapp-publish-confirm-title">
              {t('poo205.myApps.publishConfirmTitle', {
                name: publishConfirmTarget?.name ?? t('homeApps.appFallback'),
              })}
            </DialogTitle>
            <DialogDescription>
              {t('poo205.myApps.publishConfirmBody')}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              className={clientWorkbenchButtonClassName}
              type="button"
              variant="secondary"
              data-testid="home-myapp-publish-confirm-cancel"
              onClick={() => setPublishConfirmTarget(null)}
            >
              {t('common.cancel')}
            </Button>
            <Button
              className={clientWorkbenchPrimaryClassName}
              type="button"
              data-testid="home-myapp-publish-confirm-action"
              onClick={() => { if (publishConfirmTarget) void handlePublishMyApp(publishConfirmTarget) }}
            >
              {t('poo205.myApps.publishConfirmAction')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* POO-205 C12: the delete confirmation — deleting removes the member
      app AND (admin-side, same transaction) withdraws a published app, so
      the shared directory entry disappears for every member; the copy says
      so for published rows. Cancel stages nothing. */}
      <Dialog open={Boolean(deleteConfirmTarget)} onOpenChange={(open) => {
        if (!open) setDeleteConfirmTarget(null)
      }}>
        <DialogContent style={workbenchStyle} overlayStyle={workbenchStyle} overlayClassName={clientWorkbenchOverlayClassName} className={clientWorkbenchDialogClassName}>
          <DialogHeader>
            <DialogTitle data-testid="home-myapp-delete-confirm-title">
              {t('poo205.myApps.deleteConfirmTitle', {
                name: deleteConfirmTarget?.name ?? t('homeApps.appFallback'),
              })}
            </DialogTitle>
            <DialogDescription data-testid="home-myapp-delete-confirm-body">
              {deleteConfirmTarget?.publishedEntryId
                ? t('poo205.myApps.deleteConfirmPublishedBody')
                : t('poo205.myApps.deleteConfirmBody')}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              className={clientWorkbenchButtonClassName}
              type="button"
              variant="secondary"
              data-testid="home-myapp-delete-confirm-cancel"
              onClick={() => setDeleteConfirmTarget(null)}
            >
              {t('common.cancel')}
            </Button>
            <Button
              className={clientWorkbenchButtonClassName}
              type="button"
              variant="destructive"
              data-testid="home-myapp-delete-confirm-action"
              onClick={() => { if (deleteConfirmTarget) void handleDeleteMyApp(deleteConfirmTarget) }}
            >
              {t('poo205.myApps.deleteConfirmAction')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={Boolean(uninstallTarget)} onOpenChange={(open) => {
        if (!open) {
          setUninstallTarget(null)
          setPreserveData(true)
        }
      }}>
        <DialogContent style={workbenchStyle} overlayStyle={workbenchStyle} overlayClassName={clientWorkbenchOverlayClassName} className={clientWorkbenchDialogClassName}>
          <DialogHeader>
            <DialogTitle>
              {t('homeApps.uninstall.title', {
                name: uninstallTarget?.name ?? t('homeApps.appFallback'),
              })}
            </DialogTitle>
            <DialogDescription>
              {t('homeApps.uninstall.description')}
            </DialogDescription>
          </DialogHeader>
          <div className="px-[20px] pb-[18px]">
          <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-foreground/10 p-3 text-sm">
            <Checkbox
              className="mt-0.5"
              checked={preserveData}
              onChange={event => setPreserveData(event.target.checked)}
            />
            <span>
              <span className="block font-medium">
                {t('homeApps.uninstall.keepData')}
              </span>
              <span className="mt-0.5 block text-xs text-muted-foreground">
                {t('homeApps.uninstall.keepDataDescription')}
              </span>
            </span>
          </label>
          </div>
          <DialogFooter>
            <Button className={clientWorkbenchButtonClassName} type="button" variant="secondary" onClick={() => setUninstallTarget(null)}>
              {t('common.cancel')}
            </Button>
            <Button className={clientWorkbenchDestructiveClassName} type="button" variant="destructive" onClick={() => { void confirmUninstall() }}>
              {t('homeApps.actions.uninstall')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

    </main>
    </div>
  )
}
