import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { BadgeCheck, Bookmark, Download, Eye, FileText, FolderDown, History, MoreHorizontal, RefreshCw, RotateCcw, RotateCw, Trash2 } from 'lucide-react'
import type { PcAssetDto } from '@polo-ai/shared/protocol'
import { fileExtensionOf, isTextClassFile } from '@polo-ai/shared/protocol'
import { i18n } from '@polo-ai/shared/i18n'
import { isPreviewableFileName } from '@polo-ai/ui'
import {
  DropdownMenu,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import {
  StyledDropdownMenuContent,
  StyledDropdownMenuItem,
  StyledDropdownMenuSeparator,
} from '@/components/ui/styled-dropdown'
import { cn } from '@/lib/utils'
import { prepDeadlineAt } from './useProjectAssets'

/**
 * One project-asset row (POO-196, POO-261 D13): the main line is the file
 * name — a BUTTON whose ::after spans the whole row as the click entry
 * (POO-368 rule 09; the caller's onPreview IS the row activation, and the
 * activation outline rides `activeInPane`) — plus the second provenance line
 * 「谁放的 · 时间 · 来源」 (member upload, or the conversation a share came
 * from), the 「事实源」 light badge beside the name (POO-368 rule 08), the
 * row-end bookmark that marks the CURRENT version as a fact source (solid =
 * fact source; one click toggles it — every member may, D4) and the row
 * action menu carrying the rest (版本记录 instead of the removed pin/tag
 * entries). Shared by the files list and, in trash mode with reduced actions
 * and no click entry, the trash view.
 */

export interface AssetStatusBadgeInfo {
  label: string
  className: string
  /** Optional hover copy for the badge (the 仅存储 state explains itself). */
  hintKey?: string
  /** POO-383: interpolation for the hint copy (the {{format}} of 仅存储). */
  hintParams?: Record<string, unknown>
}

/** The 剩余-countdown window under which the badge counts seconds (POO-384
 * U6a: above it the copy switches to minutes). */
const BADGE_SECONDS_WINDOW_MS = 120_000

/**
 * POO-384 U6a: the options behind the per-asset 处理中 copy — the countdown
 * is computed off the row's OWN deadline (`prepDeadlineAt`:
 * createdAt + expectedParsingSeconds + 15s grace), not off a static budget:
 * ≤120s remaining counts seconds, above it minutes, the 「可能需要几分钟」
 * face when the parsing block is absent, and 「超时」 (minutes OVER the
 * deadline) only when the hook has marked the row timed out — the recheck
 * grace keeps the countdown honest in between. F3 review fix: the timed-out
 * marking is judged BEFORE the no-parsing early return, so the 超时 face
 * (and its recheck exit) stays reachable without a capabilities parsing
 * block — the minutes then quote the 300s default budget. F4 review fix:
 * `deadlineFloorAt` (the hook's first-seen floor) lifts the effective
 * deadline so a locally-fast clock cannot show a countdown that the hook
 * would never have marked expired.
 */
export interface AssetStatusBadgeOptions {
  expectedParsingSeconds?: number | null
  /** The hook's timed-out marking (timedOutIds) — the authority for the
   * 超时 face; the minutes it quotes come from the row's own deadline. */
  prepTimedOut?: boolean
  /** F4 review fix: the hook's first-seen deadline floor for THIS row
   * (prepDeadlineFloors.get(id)) — the effective deadline is
   * max(prepDeadlineAt(createdAt), floor). */
  deadlineFloorAt?: number | null
  /** POO-384 U6b: capabilities.parsing.storeOnly — a format ON the list
   * names itself in the 仅存储 hint; an unknown extension (or a missing
   * parsing block) degrades to `storeOnlyHintUnknown`. */
  storeOnlyFormats?: readonly string[] | null
  /** Test seam: the clock the countdown reads (defaults to Date.now()). */
  now?: number
}

/** POO-261: only the states that need attention render a badge — 处理中 /
 * 失败可重试 / 仅存储 (hover for the hint). `indexed` is the healthy default
 * and shows nothing. */
export function assetStatusBadge(asset: PcAssetDto, t: (key: string, options?: Record<string, unknown>) => string, options?: AssetStatusBadgeOptions): AssetStatusBadgeInfo | null {
  switch (asset.current.processing) {
    case 'processing': {
      const className = 'bg-info/12 text-info-text'
      const seconds = options?.expectedParsingSeconds
      const deadlineAt = Math.max(
        prepDeadlineAt(asset.current.createdAt, seconds),
        options?.deadlineFloorAt ?? 0,
      )
      const remainingMs = deadlineAt - (options?.now ?? Date.now())
      // F3 review fix: the timed-out face is judged FIRST — a hook-marked
      // 超时 must never hide behind the no-parsing / inside-grace early
      // returns (the recheck exit rides it).
      if (options?.prepTimedOut === true) {
        // 超期 (Q4): the minutes OVER the row's own deadline, at least 1.
        return {
          label: t('projectContext.status.prepTimedOut', { minutes: Math.max(1, Math.ceil(-remainingMs / 60_000)) }),
          className: 'bg-info/15 text-info-text',
        }
      }
      if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) {
        return { label: t('projectContext.status.processingUnknown'), className }
      }
      if (remainingMs <= 0) {
        // Inside the recheck grace (hook not marking yet): the honest face
        // for an already-long wait, not a countdown that went negative.
        return { label: t('projectContext.status.processingUnknown'), className }
      }
      if (remainingMs <= BADGE_SECONDS_WINDOW_MS) {
        return { label: t('projectContext.status.processing', { seconds: Math.ceil(remainingMs / 1000) }), className }
      }
      return { label: t('projectContext.status.processingMinutes', { minutes: Math.ceil(remainingMs / 60_000) }), className }
    }
    case 'failed':
      return { label: t('projectContext.status.failedRetryable'), className: 'bg-destructive/10 text-destructive' }
    case 'unsupported': {
      // POO-384 U6b (裁决 3): a TEXT-CLASS file NEVER shows 仅存储 — a
      // server-side mislabel keeps the row badge-free (diagnostics only).
      // Stored and downloadable, never full-text searchable — the hover hint
      // says exactly that (D13 视觉定案); it names the format when the
      // extension is on capabilities.parsing.storeOnly, and degrades to the
      // format-less copy (`storeOnlyHintUnknown`) when it is not.
      if (isTextClassFile(asset.name, asset.current.mime)) return null
      // F8 review fix: the extension reader is the SHARED one
      // (shared/protocol/upload-mime's fileExtensionOf) — the local
      // storeOnlyFormatOf duplicate is gone, so the 仅存储 hint and the
      // upload path can never disagree about a name's extension.
      const format = fileExtensionOf(asset.name)
      const knownFormat = format !== '' && (options?.storeOnlyFormats ?? []).includes(format)
      return {
        label: t('projectContext.row.storeOnly'),
        className: 'bg-foreground/8 text-foreground-70',
        ...(knownFormat
          ? { hintKey: 'projectContext.row.storeOnlyHint', hintParams: { format } }
          : { hintKey: 'projectContext.row.storeOnlyHintUnknown' }),
      }
    }
    default:
      return null
  }
}

export function formatAssetDate(iso: string | null): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return new Intl.DateTimeFormat(i18n.resolvedLanguage, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  }).format(date)
}

export interface AssetRowActionHandlers {
  onPreview?: (asset: PcAssetDto) => void
  onDownload?: (asset: PcAssetDto) => void
  onReplace?: (asset: PcAssetDto) => void
  /** POO-261: toggle the CURRENT version's fact-source state. Every member
   * may (D4) — the caller decides whether to offer it at all. */
  onSetConfirmed?: (asset: PcAssetDto, confirmed: boolean) => void
  /** POO-261 D13: open the version-history overlay for this row. */
  onShowVersions?: (asset: PcAssetDto) => void
  /** POO-261 C6 拍板点 2: fetch the CURRENT version into the on-device
   * project folder and reveal it there (distinct from 下载, which keeps
   * saving to ~/Downloads). Offered when the caller can name the session. */
  onFetchToLocal?: (asset: PcAssetDto) => void
  onDelete?: (asset: PcAssetDto) => void
  onRestore?: (asset: PcAssetDto) => void
  /** S-05: ask the admin to re-run the whole space's index build. Only shown
   * for a failed current version — and only when the caller can act on it. */
  onRebuild?: (asset: PcAssetDto) => void
  /** POO-215 U5: retry THIS asset's failed index build — the per-file remedy
   * behind the failed state (`POST …/assets/{assetId}/index-retry`),
   * deliberately not the space-wide rebuild. Shown for a failed version. */
  onIndexRetry?: (asset: PcAssetDto) => void
}

export interface AssetRowProps extends AssetRowActionHandlers {
  asset: PcAssetDto
  mode?: 'active' | 'trash'
  canManage?: boolean
  canReplace?: boolean
  /** POO-261 D4: the viewer may act on this row's per-file retry (every
   * member now may — the admin re-checks authoritatively). */
  canIndexRetry?: boolean
  canDownload?: boolean
  /** Row-level pending flag while this asset's in-flight mutation resolves. */
  busy?: boolean
  /**
   * True when the row's own processing deadline ran out (POO-384 U6a:
   * createdAt + expectedParsingSeconds + 15s) and the poll stopped waiting:
   * the badge names the timeout and clicking re-checks, so a beginner can
   * tell 「慢」 from 「卡死」 instead of an eternal 正在准备.
   */
  prepTimedOut?: boolean
  /**
   * POO-384 U6a: the server-advertised parse budget the per-asset 处理中
   * countdown quotes (「预计还需约 {{seconds}}/{{minutes}} …」 off the row's
   * own deadline); absent → the 「可能需要几分钟」 face. Wire it from
   * `capabilities.parsing` where the caller has it; the trash view (no
   * capabilities in hand) omits it.
   */
  expectedParsingSeconds?: number | null
  /**
   * F4 review fix: the hook's first-seen deadline floor for this row
   * (`prepDeadlineFloors.get(asset.id)`) — the countdown's effective
   * deadline is max(prepDeadlineAt(createdAt, budget), floor), so a
   * locally-fast clock never shows an already-expired countdown for a
   * freshly-tracked row.
   */
  deadlineFloorAt?: number | null
  /**
   * POO-384 U6b: `capabilities.parsing.storeOnly` — the formats the server
   * stores without content parsing. A row's extension ON this list names
   * itself in the 仅存储 hover hint; anything else (or a missing parsing
   * block) degrades to `storeOnlyHintUnknown`.
   */
  storeOnlyFormats?: readonly string[] | null
  /**
   * Row-level recheck exit (re-fetch this one asset). Also makes a FAILED
   * badge clickable — the same 「re-pull the truth」 semantics for the failure
   * terminal state (e.g. someone else's rebuild landed).
   */
  onRecheck?: (asset: PcAssetDto) => void
  /**
   * POO-261 C7/D12: the 「参考了」 jump highlight — the referenced row gets
   * an outline and scrolls into view, so the file is findable in a long list.
   */
  highlight?: boolean
  /**
   * POO-368 rule 09 (Q8): the ACTIVATION highlight, derived by the caller
   * from the right-pane mirror — true only while THIS file's preview tab is
   * the area's active tab AND the pane is expanded (a tab close/switch or a
   * pane collapse clears it from the caller side). FIX3 复查 (P2-9) chose a
   * `ring` (box-shadow) so it could coexist VISIBLY with the 「参考了」 info
   * highlight's `outline` — the two used to fight over the one outline
   * property and only the later class survived. FIX10 (真机走查 FAIL#1): the
   * packaged build's legacy utilities layer still ships `.ring-1,.ring-2,…`
   * rules whose values lean on a bare fallback-less `var(--tw-ring-inset)`
   * (the @property has no initial-value) — they override TW4's `.ring-2` and
   * the ring computes to box-shadow:none, so the highlight now dyes the
   * row's OWN border (`border-accent`) plus a self-contained 1px inset
   * shadow (color baked into the arbitrary value, no ring/shadow variable
   * chain): 2px accent stroke, and the outline stays reserved for the info
   * highlight.
   */
  activeInPane?: boolean
  /**
   * FIX3 复查 (P1-2): the borrow-degraded state from the caller (the list's
   * `listDegraded`). The row is INERT — `pointer-events:none` inherits into
   * every child (the name button's row-spanning ::after included), the row
   * carries `aria-busy` + `data-degraded`, and the click handler returns
   * before anything fires. Previously the name button's
   * `after:pointer-events-auto` re-enabled hit-testing on the spanning
   * pseudo-element, so a degraded row still opened previews.
   */
  degraded?: boolean
}

export function AssetRow({
  asset,
  mode = 'active',
  canManage = false,
  canReplace = false,
  canIndexRetry = false,
  canDownload = true,
  busy = false,
  prepTimedOut = false,
  expectedParsingSeconds = null,
  deadlineFloorAt = null,
  storeOnlyFormats = null,
  highlight = false,
  activeInPane = false,
  degraded = false,
  onRecheck,
  onPreview,
  onDownload,
  onReplace,
  onSetConfirmed,
  onShowVersions,
  onFetchToLocal,
  onDelete,
  onRestore,
  onRebuild,
  onIndexRetry,
}: AssetRowProps) {
  const { t } = useTranslation()
  const status = assetStatusBadge(asset, t, { expectedParsingSeconds, prepTimedOut, deadlineFloorAt, storeOnlyFormats })
  // POO-304 (D10 / FP-17): the preview ITEM is offered for every previewable
  // type (image / markdown / code+HTML / text / JSON / PDF / new Office) —
  // name-based, decided BEFORE anything is fetched; archives, audio/video,
  // other binaries and the legacy .doc/.xls/.ppt (rule 12) stay without it.
  const previewable = isPreviewableFileName(asset.name)
  const currentConfirmed = asset.current.confirmedAt !== null
  const trashed = mode === 'trash'
  // The clickable-badge exit: a budgeted-out prep poll (explicit 「超时」 copy)
  // or a failed version (same re-pull-the-truth semantics). Trash rows have
  // no poll and no recheck.
  const recheckable = !trashed && !!onRecheck
    && (asset.current.processing === 'failed'
      || (asset.current.processing === 'processing' && prepTimedOut))
  // POO-261 D13: the provenance source line — a session share names the
  // conversation it came from (the note), everything else is a member upload.
  // POO-261 review fix (F11): a share with no note renders the bare 「来自对话」
  // copy — never an empty 《》 pair.
  const sourceNote = asset.source.kind === 'session' ? (asset.source.note ?? '').trim() : ''
  const sourceLabel = asset.source.kind === 'session'
    ? (sourceNote
      ? t('projectContext.row.sourceSession', { title: sourceNote })
      : t('projectContext.row.sourceSessionNoTitle'))
    : asset.source.kind === 'connector'
      // POO-486: connector-filed assets carry the bundle note (「来自飞书」).
      ? ((asset.source.note ?? '').trim() || t('projectContext.row.sourceConnector'))
      : t('projectContext.row.sourceUploaded')

  // POO-261 C7: the 「参考了」 jump highlight rides the same outline language
  // as the chat's latest-turn highlight, plus one nearest-block scroll so the
  // row is visible in a long list.
  const rowRef = React.useRef<HTMLDivElement | null>(null)
  React.useEffect(() => {
    if (highlight) rowRef.current?.scrollIntoView({ block: 'nearest' })
  }, [highlight])

  // POO-368 rule 09: the row's click entry is the NAME button whose ::after
  // spans the whole row (the row div is the positioned ancestor, so the
  // pseudo-element stretches to the row bounds without any row-level
  // role=button). A text-selection drag must not fire the preview — the
  // mousedown→mouseup displacement plus a live selection guard it.
  const namePointerDownRef = React.useRef<{ x: number; y: number } | null>(null)

  return (
    <div
      ref={rowRef}
      className={cn(
        'relative flex items-center gap-3 rounded-xl border border-border bg-surface px-3 py-2 transition-colors hover:bg-foreground/[0.03]',
        busy && 'opacity-60',
        highlight && 'outline outline-2 outline-info outline-offset-2',
        // POO-368 rule 09 + FIX3 复查 (P2-9) → FIX10 (真机走查 FAIL#1): the
        // activation highlight is the row's OWN BORDER dyed accent, doubled
        // to the old ring-2 weight by a 1px arbitrary-value inset shadow.
        // Both declarations are self-contained (border-color + a literal
        // box-shadow with the color baked in as var(--accent) — the packaged
        // CSS defines it, same style as the skills panel's inset marker
        // shadow): the legacy `.ring-*` utilities that kill the ring chain
        // never match here, and the 「参考了」 info outline keeps the outline
        // property, so when both ride the same row each stays visible.
        // eslint-disable-next-line craft-styles/no-nonstandard-shadows -- FIX10 deliberate arbitrary-value inset ring: ring-* and outline-* chains are broken in the packaged legacy CSS (see above); the literal is pinned by AssetRow.interaction.isolated.ts.
        activeInPane && 'border-accent shadow-[inset_0_0_0_1px_var(--accent)]',
      )}
      data-testid={`pc-asset-row-${asset.id}`}
      data-highlighted={highlight ? 'true' : undefined}
      data-active-in-pane={activeInPane ? 'true' : undefined}
      data-degraded={degraded ? 'true' : undefined}
      aria-busy={degraded ? 'true' : undefined}
      data-confirmed={currentConfirmed ? 'true' : 'false'}
      data-processing={asset.current.processing}
    >
      <FileText className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />

      <div className="min-w-0 flex-1">
        {/* Main line: the file name + the 「事实源」 light badge (POO-368
            rule 08: Bookmark icon + text; the badge carries NO title — it
            must not borrow the row-end bookmark's action copy). */}
        <div className="flex items-center gap-1.5">
          {trashed ? (
            <span className="truncate text-[13px] font-medium text-foreground" title={asset.name}>
              {asset.name}
            </span>
          ) : (
            <button
              type="button"
              onMouseDown={(event) => { namePointerDownRef.current = { x: event.clientX, y: event.clientY } }}
              onClick={(event) => {
                // FIX3 复查 (P1-2): a degraded (borrowed) row never activates.
                if (degraded) return
                // FIX3 复查 (P2-8): a KEYBOARD activation (Enter/Space fires
                // click with detail 0) has no mousedown pair — pass it
                // straight through instead of tripping the drag guards.
                if (event.detail === 0) {
                  onPreview?.(asset)
                  return
                }
                const down = namePointerDownRef.current
                namePointerDownRef.current = null
                if (down && Math.abs(event.clientX - down.x) + Math.abs(event.clientY - down.y) > 4) return
                if ((window.getSelection()?.toString() ?? '').length > 0) return
                onPreview?.(asset)
              }}
              data-testid={`pc-asset-name-${asset.id}`}
              // The ::after overlays the WHOLE row (containing block = the
              // positioned row div); the row-end controls stay above it via
              // their own `relative`, and their clicks never reach the name
              // button. Keyboard focus keeps the standard visible ring. NO
              // `after:pointer-events-auto` — the pseudo-element must inherit
              // the caller's degraded `pointer-events:none` (P1-2), which the
              // explicit auto used to defeat.
              className="min-w-0 cursor-pointer truncate text-left text-[13px] font-medium text-foreground after:absolute after:inset-0 after:rounded-xl after:content-[''] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              {asset.name}
            </button>
          )}
          {currentConfirmed && (
            <span
              className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-accent/10 px-1.5 py-px text-[11px] font-medium text-accent"
              data-testid={`pc-asset-factsource-${asset.id}`}
            >
              <Bookmark className="h-3 w-3" aria-hidden="true" fill="currentColor" />
              {t('projectContext.badges.factSource')}
            </span>
          )}
        </div>
        {/* Second line: 谁放的 · 时间 · 来源 (+ the trash retention hint). */}
        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground">
          <span className="truncate">
            {asset.uploaderDisplayName ?? asset.uploaderUserId}
          </span>
          <span aria-hidden="true">·</span>
          <span>{formatAssetDate(asset.updatedAt)}</span>
          <span aria-hidden="true">·</span>
          <span className="truncate">{sourceLabel}</span>
          {trashed && asset.trashExpiresAt && (
            <>
              <span aria-hidden="true">·</span>
              <span>{t('projectContext.trash.expires', { date: formatAssetDate(asset.trashExpiresAt) })}</span>
            </>
          )}
        </div>
      </div>

      {recheckable ? (
        <button
          type="button"
          onClick={() => onRecheck?.(asset)}
          className={cn(
            // `relative` lifts the row-end controls above the name button's
            // row-spanning ::after (POO-368 rule 09) — their clicks never
            // trigger the row preview.
            'relative shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium transition-opacity hover:opacity-80',
            asset.current.processing === 'processing'
              ? 'bg-info/15 text-info-text'
              : 'bg-destructive/10 text-destructive',
          )}
          data-testid={`pc-asset-status-${asset.id}`}
          data-recheckable="true"
        >
          {status?.label}
        </button>
      ) : status && (
        <span
          className={cn('relative shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium', status.className)}
          data-testid={`pc-asset-status-${asset.id}`}
          title={status.hintKey ? t(status.hintKey, status.hintParams) : undefined}
        >
          {status.label}
        </span>
      )}

      {/* Row-end bookmark: solid = the current version IS a fact source. One
          click toggles it — the same setConfirmed write the menu item runs. */}
      {!trashed && onSetConfirmed && (
        <button
          type="button"
          aria-pressed={currentConfirmed}
          aria-label={t(currentConfirmed ? 'projectContext.actions.unmarkFactSource' : 'projectContext.actions.markFactSource')}
          title={t(currentConfirmed ? 'projectContext.actions.unmarkFactSource' : 'projectContext.actions.markFactSource')}
          disabled={busy}
          onClick={() => onSetConfirmed(asset, !currentConfirmed)}
          className={cn(
            'relative shrink-0 rounded-lg p-1 transition-colors hover:bg-foreground/5 disabled:cursor-not-allowed disabled:opacity-60',
            currentConfirmed ? 'text-accent' : 'text-muted-foreground hover:text-foreground',
          )}
          data-testid={`pc-asset-bookmark-${asset.id}`}
        >
          <Bookmark
            className="h-4 w-4"
            fill={currentConfirmed ? 'currentColor' : 'none'}
          />
        </button>
      )}

      {trashed ? (
        onRestore && (
          <button
            type="button"
            className="relative shrink-0 rounded-lg border border-border px-2 py-1 text-[12px] text-foreground transition-colors hover:bg-foreground/5 disabled:cursor-not-allowed disabled:opacity-60"
            disabled={busy}
            data-testid={`pc-asset-restore-${asset.id}`}
            onClick={() => onRestore(asset)}
          >
            {t('projectContext.trash.restore')}
          </button>
        )
      ) : (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={t('projectContext.row.actionsAria', { name: asset.name })}
              data-testid={`pc-asset-menu-${asset.id}`}
              disabled={busy}
              className="relative shrink-0 rounded-lg p-1 text-muted-foreground transition-colors hover:bg-foreground/5 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-60"
            >
              <MoreHorizontal className="h-4 w-4" />
            </button>
          </DropdownMenuTrigger>
          <StyledDropdownMenuContent align="end" sideOffset={6}>
            {onPreview && previewable && (
              <StyledDropdownMenuItem onClick={() => onPreview(asset)} data-testid={`pc-asset-action-preview-${asset.id}`}>
                <Eye className="h-3.5 w-3.5" />
                <span className="flex-1">{t('projectContext.actions.preview')}</span>
              </StyledDropdownMenuItem>
            )}
            {onDownload && canDownload && (
              <StyledDropdownMenuItem
                onClick={() => onDownload(asset)}
                data-testid={`pc-asset-action-download-${asset.id}`}
                title={t('projectContext.actions.downloadHint')}
              >
                <Download className="h-3.5 w-3.5" />
                <span className="flex-1">{t('projectContext.actions.download')}</span>
              </StyledDropdownMenuItem>
            )}
            {/* POO-261 拍板点 2 + POO-304 FP-24: the entry is now named
                「下载到本机」 (was 取到本机) — the CURRENT version lands in
                the on-device project folder and is revealed there; the
                hover hint states the destination so it stays distinct from
                the plain 下载 (~/Downloads) entry above, whose own hint is
                `projectContext.actions.downloadHint`. */}
            {onFetchToLocal && (
              <StyledDropdownMenuItem
                onClick={() => onFetchToLocal(asset)}
                data-testid={`pc-asset-action-fetch-local-${asset.id}`}
                title={t('projectContext.actions.fetchToLocalHint')}
              >
                <FolderDown className="h-3.5 w-3.5" />
                <span className="flex-1">{t('projectContext.actions.fetchToLocal')}</span>
              </StyledDropdownMenuItem>
            )}
            {onReplace && canReplace && (
              <StyledDropdownMenuItem onClick={() => onReplace(asset)} data-testid={`pc-asset-action-replace-${asset.id}`}>
                <RefreshCw className="h-3.5 w-3.5" />
                <span className="flex-1">{t('projectContext.actions.replace')}</span>
              </StyledDropdownMenuItem>
            )}
            {/* POO-215 U5: the per-file retry behind a failed version — the
                admin re-queues exactly this asset's CURRENT version (every
                member now may, D4; re-checked server-side).
                POO-358 review fix (B2): the entry rides the WRITE permission
                like every other mutation affordance — `canIndexRetry` gates
                it (the library passes canShare), so a read-only viewer's
                failed row offers re-check/versions only, never a retry that
                can only answer pc_forbidden. */}
            {onIndexRetry && canIndexRetry && asset.current.processing === 'failed' && (
              <StyledDropdownMenuItem onClick={() => onIndexRetry(asset)} data-testid={`pc-asset-action-index-retry-${asset.id}`}>
                <RotateCcw className="h-3.5 w-3.5" />
                <span className="flex-1">{t('projectContext.actions.indexRetry')}</span>
              </StyledDropdownMenuItem>
            )}
            {/* S-05: the space-wide rebuild stays a manager-only remedy — a
                space-level index fault. It states the scope and stays visible
                (disabled with who must act) for members without the right. */}
            {onRebuild && asset.current.processing === 'failed' && (
              canManage ? (
                <StyledDropdownMenuItem onClick={() => onRebuild(asset)} data-testid={`pc-asset-action-rebuild-${asset.id}`}>
                  <RotateCw className="h-3.5 w-3.5" />
                  <span className="flex-1">{t('projectContext.actions.rebuild')}</span>
                </StyledDropdownMenuItem>
              ) : (
                <StyledDropdownMenuItem
                  disabled
                  data-testid={`pc-asset-action-rebuild-${asset.id}`}
                  data-rebuild-blocked="true"
                >
                  <RotateCw className="h-3.5 w-3.5" />
                  <span className="flex-1">{t('projectContext.actions.rebuildNeedsManager')}</span>
                </StyledDropdownMenuItem>
              )
            )}
            {/* POO-261 D13: the version history overlay. */}
            {onShowVersions && (
              <StyledDropdownMenuItem onClick={() => onShowVersions(asset)} data-testid={`pc-asset-action-versions-${asset.id}`}>
                <History className="h-3.5 w-3.5" />
                <span className="flex-1">{t('projectContext.actions.viewVersions')}</span>
              </StyledDropdownMenuItem>
            )}
            {/* POO-261 D4: confirming is a member action now — no canManage
                gate, the admin re-checks authoritatively. */}
            {onSetConfirmed && (
              <StyledDropdownMenuItem
                onClick={() => onSetConfirmed(asset, !currentConfirmed)}
                data-testid={`pc-asset-action-confirm-${asset.id}`}
              >
                <BadgeCheck className="h-3.5 w-3.5" />
                <span className="flex-1">
                  {currentConfirmed ? t('projectContext.actions.unsetConfirmed') : t('projectContext.actions.setConfirmed')}
                </span>
              </StyledDropdownMenuItem>
            )}
            {onDelete && (
              <>
                <StyledDropdownMenuSeparator />
                <StyledDropdownMenuItem onClick={() => onDelete(asset)} variant="destructive" data-testid={`pc-asset-action-delete-${asset.id}`}>
                  <Trash2 className="h-3.5 w-3.5" />
                  <span className="flex-1">{t('projectContext.actions.delete')}</span>
                </StyledDropdownMenuItem>
              </>
            )}
          </StyledDropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  )
}
