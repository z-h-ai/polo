import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Check, ChevronDown, ChevronRight, FolderUp, Loader2, X } from 'lucide-react'
import { cn } from '../../lib/utils'
import { Checkbox } from '../ui/Checkbox'

/**
 * POO-215 U1/U3, POO-261 C5 — the distillation checklist card.
 *
 * Rendered from a completed `project_context_suggest` tool result: the model
 * proposed distilled fact entries, and NOTHING is written until the user
 * ticks entries and confirms (adjudication Q5 — model suggests, user
 * disposes; automatic deposit is never done). Selection semantics follow the
 * POO-210 batch-upload checklist (default all-selected, per-row toggle locked
 * while submitting, entries stay listed with their outcome), plus the U3
 * per-entry expandable preview that the upload checklist does not have.
 *
 * POO-261: each suggestion carries an open-time precheck badge —「与 N 条已有
 * 事实相近」— filled by the host's `onLoadRelated` (a parallel
 * related-entries query per suggestion). Clicking the badge (or the row)
 * expands a comparison area listing the near entries; their full text is
 * fetched on demand through `onLoadRelatedEntry`. A failed or timed-out
 * precheck simply hides the badge and never blocks confirming.
 *
 * This component is deliberately pure UI: the deposit round-trip
 * (pcCreateEntry per confirmed suggestion) and the related lookups live in
 * the host renderer. When no handler is provided (non-project or
 * non-Electron surface) the card renders inert instead of promising an
 * action it cannot keep.
 */

export interface DistillSuggestion {
  id: string
  title: string
  body: string
}

/** One near existing fact under a suggestion's comparison area (title +
 * snippet from the precheck; the body rides on demand). */
export interface DistillRelatedItem {
  entryId: string
  title: string
  snippet: string
}

/** The open-time precheck answer for ONE suggestion. */
export interface DistillRelatedSummary {
  count: number
  items: DistillRelatedItem[]
}

/** Per-entry deposit outcome handed back by the host's `onConfirm`. */
export interface DistillEntryResult {
  id: string
  status: 'success' | 'failed'
  /** i18n key for a known failure class (the pc_* → copy map); absent when
   * the failure is an unclassified message. */
  errorKey?: string
  errorDetail?: string
}

type RelatedStatus = 'loading' | 'ready' | 'failed'
interface RelatedState {
  status: RelatedStatus
  items: DistillRelatedItem[]
}

type CompareStatus = 'loading' | 'ready' | 'failed'
interface CompareState {
  status: CompareStatus
  title?: string
  body?: string
}

interface DistillSuggestionCardProps {
  suggestions: DistillSuggestion[]
  /** Deposit round-trip; resolves with one result per submitted entry. */
  onConfirm?: (entries: DistillSuggestion[]) => Promise<DistillEntryResult[]>
  /** Open-time precheck: near existing facts for ONE suggestion. Rejections
   * (transport failure, timeout) just hide that row's badge. */
  onLoadRelated?: (entry: DistillSuggestion) => Promise<DistillRelatedSummary>
  /** Full text of one near fact, fetched when its comparison row expands. */
  onLoadRelatedEntry?: (entryId: string) => Promise<{ title: string; body: string }>
  /** POO-358 (POL-379 rule 16): the viewer can no longer write project
   * facts (仅管理员可编辑). The card STAYS VISIBLE (history is not rewritten)
   * but every write affordance disables and a note names the reason — the
   * honest dead card instead of a click-then-fail. */
  writeDisabled?: boolean
}

export function DistillSuggestionCard({ suggestions, onConfirm, onLoadRelated, onLoadRelatedEntry, writeDisabled = false }: DistillSuggestionCardProps) {
  const { t } = useTranslation()
  const [selected, setSelected] = React.useState<Set<string>>(
    () => new Set(suggestions.map(suggestion => suggestion.id)),
  )
  const [expanded, setExpanded] = React.useState<Set<string>>(() => new Set())
  const [confirming, setConfirming] = React.useState(false)
  const [results, setResults] = React.useState<Map<string, DistillEntryResult>>(() => new Map())
  const [dismissed, setDismissed] = React.useState(false)
  const [related, setRelated] = React.useState<Map<string, RelatedState>>(() => new Map())
  const [compare, setCompare] = React.useState<Map<string, CompareState>>(() => new Map())

  const settled = results.size > 0 && !confirming
  const failedIds = React.useMemo(
    () => suggestions
      .map(suggestion => suggestion.id)
      .filter(id => results.get(id)?.status === 'failed'),
    [suggestions, results],
  )
  const successCount = React.useMemo(
    () => suggestions.filter(suggestion => results.get(suggestion.id)?.status === 'success').length,
    [suggestions, results],
  )

  // Open-time precheck: one parallel related-entries query per suggestion.
  // Failure (or timeout) is not an error state — the badge just never shows.
  //
  // POO-261 review fix (F2): the effect keys on a CONTENT SIGNATURE (plus
  // handler availability), not on prop references — a parent re-render hands
  // the card a fresh `suggestions` array (TurnCard re-parses the tool result
  // on every activities change) and often a fresh handler closure too, and
  // keying on references re-sent the whole precheck volley every time. The
  // live values are read through refs.
  const suggestionsSignature = suggestions.map(suggestion => `${suggestion.id}:${suggestion.title}:${suggestion.body}`).join('|')
  const suggestionsRef = React.useRef(suggestions)
  suggestionsRef.current = suggestions
  const onLoadRelatedRef = React.useRef(onLoadRelated)
  onLoadRelatedRef.current = onLoadRelated
  const precheckAvailable = typeof onLoadRelated === 'function'

  React.useEffect(() => {
    const loadRelated = onLoadRelatedRef.current
    if (!loadRelated) return
    let cancelled = false
    const current = suggestionsRef.current
    setRelated(new Map(current.map(suggestion => [suggestion.id, { status: 'loading' as const, items: [] }])))
    for (const suggestion of current) {
      loadRelated(suggestion)
        .then(summary => {
          if (cancelled) return
          setRelated(prev => {
            const next = new Map(prev)
            next.set(suggestion.id, { status: 'ready', items: summary.items })
            return next
          })
        })
        .catch(() => {
          if (cancelled) return
          setRelated(prev => {
            const next = new Map(prev)
            next.set(suggestion.id, { status: 'failed', items: [] })
            return next
          })
        })
    }
    return () => { cancelled = true }
  }, [precheckAvailable, suggestionsSignature])

  const checkable = (id: string) => !!onConfirm && !confirming && !writeDisabled && results.get(id)?.status !== 'success'

  const toggleEntry = (id: string) => {
    if (!checkable(id)) return
    setSelected(prev => {
      const next = new Set(prev)
      if (next.has(id)) {
        next.delete(id)
      } else {
        next.add(id)
      }
      return next
    })
  }

  const toggleAll = (select: boolean) => {
    if (confirming || writeDisabled) return
    setSelected(new Set(select ? suggestions.map(suggestion => suggestion.id) : []))
  }

  const toggleExpanded = (id: string) => {
    setExpanded(prev => {
      const next = new Set(prev)
      if (next.has(id)) {
        next.delete(id)
      } else {
        next.add(id)
      }
      return next
    })
  }

  const toggleCompare = (entryId: string) => {
    if (!onLoadRelatedEntry) return
    const isOpen = compare.has(entryId)
    setCompare(prev => {
      const next = new Map(prev)
      if (isOpen) {
        next.delete(entryId)
      } else {
        next.set(entryId, { status: 'loading' })
      }
      return next
    })
    if (isOpen) return
    onLoadRelatedEntry(entryId)
      .then(entryData => {
        setCompare(prev => {
          const next = new Map(prev)
          next.set(entryId, { status: 'ready', title: entryData.title, body: entryData.body })
          return next
        })
      })
      .catch(() => {
        setCompare(prev => {
          const next = new Map(prev)
          next.set(entryId, { status: 'failed' })
          return next
        })
      })
  }

  const submitEntries = async (pending: DistillSuggestion[]) => {
    if (!onConfirm || confirming || writeDisabled || pending.length === 0) return
    setConfirming(true)
    try {
      const outcomes = await onConfirm(pending)
      setResults(prev => {
        const next = new Map(prev)
        for (const outcome of outcomes) next.set(outcome.id, outcome)
        return next
      })
    } finally {
      setConfirming(false)
    }
  }

  const confirm = () => submitEntries(suggestions.filter(suggestion => selected.has(suggestion.id)))

  const retryFailed = () => {
    setSelected(new Set(failedIds))
    return submitEntries(suggestions.filter(suggestion => failedIds.includes(suggestion.id)))
  }

  if (dismissed) return null

  const allSelected = selected.size === suggestions.length
  const confirmCount = selected.size

  return (
    <div
      className="mt-2 rounded-lg border border-border bg-background/60 px-3 py-2.5"
      data-testid="pc-distill-card"
      data-status={settled ? 'settled' : confirming ? 'uploading' : 'review'}
    >
      <div className="flex items-center gap-2">
        <FolderUp className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="text-sm font-medium" data-testid="pc-distill-title">
          {t('projectContext.distill.factsTitle')}
        </span>
      </div>
      <p className="mt-1 text-xs text-muted-foreground" data-testid="pc-distill-description">
        {t('projectContext.distill.factsDescription')}
      </p>
      {writeDisabled && (
        <p className="mt-1 text-xs text-muted-foreground" data-testid="pc-distill-write-disabled">
          {t('projectContext.distill.writeDisabled')}
        </p>
      )}

      <div className="mt-2 flex items-center justify-between">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => toggleAll(true)}
            disabled={confirming || writeDisabled || allSelected}
            className="text-xs text-muted-foreground hover:text-foreground disabled:opacity-50 disabled:hover:text-muted-foreground"
            data-testid="pc-distill-select-all"
          >
            {t('projectContext.distill.selectAll')}
          </button>
          <button
            type="button"
            onClick={() => toggleAll(false)}
            disabled={confirming || writeDisabled || selected.size === 0}
            className="text-xs text-muted-foreground hover:text-foreground disabled:opacity-50 disabled:hover:text-muted-foreground"
            data-testid="pc-distill-select-none"
          >
            {t('projectContext.distill.selectNone')}
          </button>
        </div>
        {!settled && (
          <button
            type="button"
            onClick={() => setDismissed(true)}
            disabled={confirming}
            className="text-xs text-muted-foreground hover:text-foreground disabled:opacity-50"
            data-testid="pc-distill-dismiss"
          >
            {t('projectContext.distill.dismiss')}
          </button>
        )}
      </div>

      <ul className="mt-1.5 space-y-1">
        {suggestions.map((suggestion) => {
          const result = results.get(suggestion.id)
          const isOpen = expanded.has(suggestion.id)
          const relatedState = related.get(suggestion.id)
          return (
            <li
              key={suggestion.id}
              className="rounded-md border border-border/60 bg-background px-2 py-1.5"
              data-testid={`pc-distill-entry-${suggestion.id}`}
              data-status={result?.status ?? 'pending'}
            >
              <div className="flex items-start gap-2">
                <Checkbox
                  className="mt-0.5"
                  checked={selected.has(suggestion.id) || result?.status === 'success'}
                  disabled={!checkable(suggestion.id)}
                  onChange={() => toggleEntry(suggestion.id)}
                  aria-label={suggestion.title}
                  data-testid={`pc-distill-entry-check-${suggestion.id}`}
                />
                <button
                  type="button"
                  onClick={() => toggleExpanded(suggestion.id)}
                  className="flex min-w-0 flex-1 items-start gap-1 text-left"
                  aria-expanded={isOpen}
                  data-testid={`pc-distill-entry-toggle-${suggestion.id}`}
                >
                  {isOpen
                    ? <ChevronDown className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                    : <ChevronRight className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />}
                  <span className="min-w-0 flex-1">
                    <span className={cn('block truncate text-sm', result?.status === 'success' && 'text-muted-foreground line-through')}>
                      {suggestion.title}
                    </span>
                  </span>
                </button>
                {relatedState?.status === 'ready' && relatedState.items.length > 0 && (
                  <button
                    type="button"
                    onClick={() => toggleExpanded(suggestion.id)}
                    className="mt-0.5 shrink-0 rounded-sm bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground hover:text-foreground"
                    title={t('projectContext.related.title')}
                    data-testid={`pc-distill-related-badge-${suggestion.id}`}
                  >
                    {t('projectContext.related.matchCount', { count: relatedState.items.length })}
                  </button>
                )}
                {confirming && selected.has(suggestion.id) && (
                  <Loader2 className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin text-muted-foreground" aria-hidden="true" />
                )}
                {result?.status === 'success' && (
                  <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-600" aria-hidden="true" />
                )}
                {result?.status === 'failed' && (
                  <X className="mt-0.5 h-3.5 w-3.5 shrink-0 text-destructive" aria-hidden="true" />
                )}
              </div>
              {isOpen && (
                <>
                  <pre className="mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap rounded-sm bg-muted/50 px-2 py-1.5 text-xs text-foreground/90">
                    {suggestion.body}
                  </pre>
                  {relatedState?.status === 'ready' && relatedState.items.length > 0 && (
                    <div
                      className="mt-1.5 rounded-md bg-muted/30 px-2 py-1.5"
                      data-testid={`pc-distill-related-list-${suggestion.id}`}
                    >
                      <p className="m-0 text-[11px] font-medium text-muted-foreground">
                        {t('projectContext.related.title')}
                      </p>
                      <div className="mt-1 flex flex-col gap-1">
                        {relatedState.items.map((item) => {
                          const detail = compare.get(item.entryId)
                          return (
                            <div
                              key={item.entryId}
                              className="rounded-md bg-background px-2 py-1"
                              data-testid={`pc-distill-related-item-${suggestion.id}-${item.entryId}`}
                            >
                              <button
                                type="button"
                                onClick={() => toggleCompare(item.entryId)}
                                className="flex w-full items-center gap-1 border-0 bg-transparent p-0 text-left"
                                aria-expanded={!!detail}
                                data-testid={`pc-distill-related-toggle-${suggestion.id}-${item.entryId}`}
                              >
                                {detail
                                  ? <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                                  : <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />}
                                <span className="min-w-0 flex-1 truncate text-[11px] font-medium text-foreground" title={item.title}>
                                  {item.title}
                                </span>
                              </button>
                              {!detail && item.snippet && (
                                <p className="m-0 mt-0.5 line-clamp-2 pl-4 text-[10px] text-muted-foreground">{item.snippet}</p>
                              )}
                              {detail?.status === 'loading' && (
                                <p className="m-0 pl-4 text-[10px] text-muted-foreground" role="status">
                                  {t('projectContext.facts.loading')}
                                </p>
                              )}
                              {detail?.status === 'failed' && (
                                <p className="m-0 pl-4 text-[10px] text-destructive" role="alert">
                                  {t('projectContext.errors.generic')}
                                </p>
                              )}
                              {detail?.status === 'ready' && (
                                <div
                                  className="mt-0.5 pl-4"
                                  data-testid={`pc-distill-related-detail-${suggestion.id}-${item.entryId}`}
                                >
                                  <p className="m-0 max-h-32 overflow-auto whitespace-pre-wrap break-words text-[10px] leading-[1.6] text-foreground/80">
                                    {detail.body}
                                  </p>
                                </div>
                              )}
                            </div>
                          )
                        })}
                      </div>
                    </div>
                  )}
                </>
              )}
              {result?.status === 'failed' && (
                <p className="mt-1 text-xs text-destructive" data-testid={`pc-distill-entry-error-${suggestion.id}`}>
                  {result.errorKey ? t(result.errorKey) : result.errorDetail || t('projectContext.errors.generic')}
                </p>
              )}
            </li>
          )
        })}
      </ul>

      <div className="mt-2 flex items-center justify-between gap-2">
        <span className="text-xs text-muted-foreground" data-testid="pc-distill-selection-count">
          {settled
            ? t('projectContext.distill.settledSummary', { success: successCount, count: successCount })
            : t('projectContext.distill.selectedCount', { count: confirmCount })}
        </span>
        <div className="flex items-center gap-2">
          {settled && failedIds.length > 0 && onConfirm && !writeDisabled && (
            <button
              type="button"
              onClick={() => { void retryFailed() }}
              className="text-xs text-muted-foreground hover:text-foreground"
              data-testid="pc-distill-retry"
            >
              {t('projectContext.distill.retryFailed', { count: failedIds.length })}
            </button>
          )}
          {!settled && onConfirm && (
            <button
              type="button"
              onClick={() => { void confirm() }}
              disabled={confirming || writeDisabled || confirmCount === 0}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium',
                'bg-accent text-accent-foreground hover:opacity-90',
                'disabled:cursor-not-allowed disabled:opacity-50',
              )}
              data-testid="pc-distill-confirm"
            >
              {confirming
                ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                : <FolderUp className="h-3.5 w-3.5" aria-hidden="true" />}
              {confirming ? t('projectContext.distill.confirming') : t('projectContext.distill.confirm', { count: confirmCount })}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

/**
 * Parse a completed `project_context_suggest` tool result into card data.
 * Returns null for anything that is not the marker-tagged envelope (older
 * shapes, error text, truncated streams) — the caller renders nothing rather
 * than a broken card. Legacy tag fields (POO-215 envelopes) are ignored.
 */
export function parseDistillSuggestions(content: string | undefined): DistillSuggestion[] | null {
  if (!content) return null
  const markerIndex = content.indexOf('"marker"')
  if (markerIndex < 0) return null
  // The envelope is the whole (single-line) tool result; find the JSON object
  // bounds defensively in case a backend prepends or appends plain text.
  // POO-260 review 修-B: the envelope may carry a PREFIX that itself contains
  // braces (update_user_preferences 的 remember 指引 `remember:[{"text":…}]`、
  // 或记忆文本含花括号)——从 `"marker"` 之前最近的 `{` 起解析，而不是全文
  // 第一个 `{`（那会截到前缀的花括号→null 或错对象）。
  const start = content.lastIndexOf('{', markerIndex)
  const end = content.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    const parsed = JSON.parse(content.slice(start, end + 1)) as {
      marker?: unknown
      suggestions?: unknown
    }
    if (parsed.marker !== 'PC_DISTILL_SUGGESTIONS_V1' || !Array.isArray(parsed.suggestions)) return null
    const suggestions: DistillSuggestion[] = []
    for (const raw of parsed.suggestions) {
      const candidate = raw as { id?: unknown; title?: unknown; body?: unknown }
      if (typeof candidate.id !== 'string' || candidate.id.length === 0) return null
      if (typeof candidate.title !== 'string' || candidate.title.length === 0) return null
      if (typeof candidate.body !== 'string' || candidate.body.length === 0) return null
      suggestions.push({ id: candidate.id, title: candidate.title, body: candidate.body })
    }
    return suggestions.length > 0 ? suggestions : null
  } catch {
    return null
  }
}

/** Tool-name predicate shared with the renderer: registry tools surface under
 * both the bare name and the session MCP prefix. */
export function isDistillSuggestToolName(name: string | undefined): boolean {
  return name === 'project_context_suggest' || name === 'mcp__session__project_context_suggest'
}

/**
 * POO-260 U-C6 review P0-6: the share:true 转发 rides update_user_preferences —
 * its result carries the SAME PC_DISTILL_SUGGESTIONS_V1 envelope (prefixed by
 * the remember summary, which the parser tolerates). The确认卡片 must be
 * REACHABLE from that call too: this predicate opens the distill-group
 * rendering to it (the confirm action is data-driven — onDistillConfirm takes
 * only the entries — so no other wiring changes).
 */
export function isDistillCapableActivity(toolName: string | undefined, content: string | undefined): boolean {
  if (isDistillSuggestToolName(toolName)) return true
  if (toolName === 'update_user_preferences' || toolName === 'mcp__session__update_user_preferences') {
    return typeof content === 'string' && content.includes('"marker"') && content.includes('PC_DISTILL_SUGGESTIONS_V1')
  }
  return false
}
