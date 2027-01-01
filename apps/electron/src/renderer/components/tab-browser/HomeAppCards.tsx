import {
  ArrowLeftRight,
  BarChart3,
  BookOpen,
  Brain,
  Boxes,
  Calculator,
  CalendarCheck,
  ClipboardCheck,
  ClipboardList,
  FileSearch,
  FileText,
  FolderClosed,
  Gamepad2,
  Gift,
  Handshake,
  Languages,
  ListChecks,
  ListTree,
  MapPin,
  MapPinned,
  MessagesSquare,
  MonitorPlay,
  NotebookPen,
  Plug,
  ReceiptText,
  ScanSearch,
  ScrollText,
  Sparkles,
  Target,
  TrendingDown,
  TrendingUp,
  UserSearch,
  Users,
  type LucideIcon,
} from 'lucide-react'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import type { HomeAppUsageRecord } from '@/lib/home-app-usage'
import {
  homeAppIconToneClass,
  isHomeAppIconSpec,
} from '@/lib/home-app-icon'
import { tileColorForName, tileInitialForName } from '@/lib/project-visuals'

/**
 * POO-538 (D4/D5/D6, spec §Design) — the shared home-app card faces.
 *
 * ONE horizontal mid card serves 「全部应用」 and 「我做的应用」 (D6: 卡和
 * D5 的横向中卡同一种): icon tile left (iconUrl image → fixed-library glyph
 * on its pastel ground → letter fallback), name (one truncated line) +
 * at most two description lines right, the WHOLE card opens the app. The
 * same tile renders in the collapsed icon strip, so one app looks the same
 * in all three places (HOME5-S-08).
 */

/** The fixed-library glyph ids → their lucide components (named imports only;
 * the ids are the model-facing contract — see lib/home-app-icon.ts). */
const HOME_APP_ICON_GLYPHS: Record<string, LucideIcon> = {
  ArrowLeftRight,
  BarChart3,
  BookOpen,
  Boxes,
  Calculator,
  CalendarCheck,
  ClipboardCheck,
  ClipboardList,
  FileSearch,
  FileText,
  FolderClosed,
  Gamepad2,
  Gift,
  Handshake,
  Languages,
  ListChecks,
  ListTree,
  MapPin,
  MapPinned,
  MessagesSquare,
  MonitorPlay,
  NotebookPen,
  ReceiptText,
  ScanSearch,
  ScrollText,
  Sparkles,
  Target,
  TrendingDown,
  TrendingUp,
  UserSearch,
  Users,
}

/** The connector's fixed tile (POO-486): the market's Plug glyph on the
 * accent-soft ground — its established face in every surface. */
export function ConnectorAppIconTile() {
  return (
    <span className="grid size-[42px] flex-none place-items-center rounded-[13px] bg-[var(--accent-soft)] text-accent"> {/* uio3-exempt: Q14-A 应用图标 tile */}
      <Plug className="size-[18px]" aria-hidden="true" />
    </span>
  )
}

/** POO-260 U-C11: the memory built-in's fixed tile — the Brain glyph on the
 * accent-soft ground, the same face family as the connector tile (one app
 * looks the same in the strip and the grid). */
export function MemoryAppIconTile() {
  return (
    <span className="grid size-[42px] flex-none place-items-center rounded-[13px] bg-[var(--accent-soft)] text-accent"> {/* uio3-exempt: Q14-A 应用图标 tile */}
      <Brain className="size-[18px]" aria-hidden="true" />
    </span>
  )
}

/** The 42px icon tile shared by the strip and the mid cards. Priority:
 * iconUrl image (an admin-set picture) → fixed-library glyph on its pastel
 * ground (Q13-A) → the letter tile every home surface has always painted. */
export function HomeAppIconTile({ name, iconUrl, iconSpec }: {
  name: string
  iconUrl?: string | null
  iconSpec?: unknown
}) {
  if (iconUrl) {
    return (
      <span className="grid size-[42px] flex-none place-items-center overflow-hidden rounded-[13px]"> {/* uio3-exempt: Q14-A 应用图标 tile，13px 角是图标形状组成部分 */}
        <img src={iconUrl} alt="" className="size-full object-cover" />
      </span>
    )
  }
  if (isHomeAppIconSpec(iconSpec)) {
    const Glyph = HOME_APP_ICON_GLYPHS[iconSpec.glyph]
    if (Glyph) {
      return (
        <span className={'grid size-[42px] flex-none place-items-center rounded-[13px] ' + homeAppIconToneClass(iconSpec.palette)}> {/* uio3-exempt: Q14-A 应用图标 tile */}
          <Glyph className="size-[19px]" aria-hidden="true" />
        </span>
      )
    }
  }
  return (
    <span className={'grid size-[42px] flex-none place-items-center overflow-hidden rounded-[13px] text-[17px] font-semibold text-white ' + tileColorForName(name)}> {/* uio3-exempt: Q14-A 应用图标 tile */}
      {tileInitialForName(name)}
    </span>
  )
}

/** One sortable home-app row: `usageKey` is the key the open action records
 * (directory identity key / member appId) and `connector` pins the row
 * first (D4: 连接器固定第一). */
export interface HomeAppCardModel {
  key: string
  name: string
  description?: string | null
  iconUrl?: string | null
  iconSpec?: unknown
  usageKey: string
  /** D5: cards never name their maker — EXCEPT when two rows share a name
   * and would be indistinguishable; the page sets this then. */
  creatorLine?: string | null
}

export type HomeAppCardSortMode = 'recent' | 'frequent' | 'name'

/** The RESIDENT rows — always-present entries pinned ahead of every
 * usage-ordered row, in the caller's array order (comparator: both resident
 * → array index). M3 (复查): usage records must never bury a resident door.
 * POO-582: the brain library resident retired from the UI; POO-260 U-C11
 * adds the memory manage page as the second resident (条带第二槽位——
 * workbench r2 落位). */
const RESIDENT_HOME_APP_KEYS: ReadonlySet<string> = new Set(['connector', 'memory'])

/**
 * The D4 order over generic rows: the resident row (the connector) first,
 * then most-recently-used first, unused rows by name (the toolbar's
 * recent/frequent/name modes share the same comparator; a new device with
 * no records degrades to name order — HOME5-S-11). Pure.
 */
export function sortHomeAppCards<T extends HomeAppCardModel>(
  rows: readonly T[],
  mode: HomeAppCardSortMode,
  usage: ReadonlyMap<string, HomeAppUsageRecord>,
): T[] {
  const decorated = rows.map((row, index) => ({ row, index }))
  decorated.sort((left, right) => {
    const leftResident = RESIDENT_HOME_APP_KEYS.has(left.row.key)
    const rightResident = RESIDENT_HOME_APP_KEYS.has(right.row.key)
    if (leftResident || rightResident) {
      if (leftResident && rightResident) return left.index - right.index
      return leftResident ? -1 : 1
    }
    if (mode === 'name') {
      const byName = left.row.name.localeCompare(right.row.name)
      if (byName !== 0) return byName
      return left.index - right.index
    }
    const leftRecord = usage.get(left.row.usageKey)
    const rightRecord = usage.get(right.row.usageKey)
    if (mode === 'recent') {
      const leftAt = leftRecord?.lastUsedAt ?? -1
      const rightAt = rightRecord?.lastUsedAt ?? -1
      if (leftAt !== rightAt) return rightAt - leftAt
    } else {
      const leftCount = leftRecord?.openCount ?? 0
      const rightCount = rightRecord?.openCount ?? 0
      if (leftCount !== rightCount) return rightCount - leftCount
    }
    return left.row.name.localeCompare(right.row.name) || left.index - right.index
  })
  return decorated.map(item => item.row)
}

/** Nested-control gate for the whole-card activation (the POO-430 Fix-A
 * semantics, local to this card face): a click on a button/link/input inside
 * the card belongs to THAT element. */
function cardActivationHitsNestedControl(event: { target: unknown }): boolean {
  const el = event.target as Element | null
  return Boolean(el && el.closest('button, a, input, textarea, select, [role="menuitem"], [role="menu"]'))
}

/** Enter/Space on the card itself activates it; a nested control's keypress
 * keeps its native behavior. */
function cardKeyActivation(event: { key: string; preventDefault(): void; target: unknown }): boolean {
  if (event.key !== 'Enter' && event.key !== ' ') return false
  if (cardActivationHitsNestedControl(event)) return false
  event.preventDefault()
  return true
}

/**
 * The horizontal mid card (D5/D6): icon left, name + ≤2-line description
 * right, whole card opens. `actions` rides the right edge (the mine card's
 * 「发布到本空间」 button and the hover 「…」 menus); a click there never
 * triggers the card open. `disabledTitle` renders the honest non-launchable
 * look over the same fail-closed open gate.
 */
export function HomeAppMidCard({ model, testId, identityKey, onOpen, disabledTitle, actions, ariaBusy }: {
  model: HomeAppCardModel
  testId: string
  /** The directory row's stable UI identity (never folded into the test id);
   * absent for connector/own rows. */
  identityKey?: string
  onOpen: () => void
  disabledTitle?: string | null
  actions?: ReactNode
  ariaBusy?: boolean
}) {
  const { t } = useTranslation()
  return (
    <article
      data-testid={testId}
      data-identity-key={identityKey}
      role="button"
      tabIndex={0}
      aria-label={model.name}
      aria-busy={ariaBusy || undefined}
      title={disabledTitle ?? undefined}
      aria-disabled={disabledTitle ? true : undefined}
      onClick={event => {
        if (cardActivationHitsNestedControl(event)) return
        onOpen()
      }}
      onKeyDown={event => {
        if (!cardKeyActivation(event)) return
        onOpen()
      }}
      className={'group relative flex h-full cursor-pointer items-center gap-[14px] rounded-2xl border border-border bg-surface client-material-card p-[16px] outline-none transition-colors duration-200 focus-visible:border-accent ' + (disabledTitle ? ' cursor-default opacity-60 hover:border-border' : ' hover:border-foreground-20')}
    >
      {model.key === 'connector'
        ? <ConnectorAppIconTile />
        : <HomeAppIconTile name={model.name} iconUrl={model.iconUrl} iconSpec={model.iconSpec} />}
      <div className="flex min-w-0 flex-1 flex-col gap-[4px]">
        <div className="flex min-w-0 items-baseline gap-[8px]">
          <h3 className="m-0 min-w-0 truncate text-[16px] font-bold leading-[1.35]">{model.name}</h3>
          {model.creatorLine ? (
            <span className="whitespace-nowrap text-[12px] font-medium leading-[1.4] text-muted-foreground">
              {t('home.apps.byMaker', { maker: model.creatorLine })}
            </span>
          ) : null}
        </div>
        {model.description ? (
          <p className="m-0 line-clamp-2 text-[13px] leading-[1.5] text-muted-foreground">
            {model.description}
          </p>
        ) : null}
      </div>
      {actions ? (
        <div className="flex flex-none items-center gap-[8px]">
          {actions}
        </div>
      ) : null}
    </article>
  )
}
