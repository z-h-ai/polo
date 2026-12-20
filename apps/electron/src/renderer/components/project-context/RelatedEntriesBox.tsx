import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronDown, ChevronRight } from 'lucide-react'
import type { PcEntryDto, PcRelatedEntriesResponse } from '@polo-ai/shared/protocol'
import { factsErrorKey, type PcScope } from './useProjectFacts'
import { useRelatedEntries } from './useRelatedEntries'

/**
 * POO-261 D13/Spec 规则 06: the ALWAYS-PRESENT 相关条目 box under the entry
 * editor. While the user writes, the current title+body are checked against
 * existing facts (500ms pause, never when both are empty) and up to 5
 * nearest matches list with title + snippet. Each match expands in place —
 * the full body is fetched on demand (`pcGetEntry`) so the author can
 * compare before saving. A failed/timeout check shows its own copy and
 * NEVER blocks saving (the box has no write path).
 */

export interface RelatedEntriesBoxProps {
  scope: PcScope
  title: string
  body: string
  /** The entry being edited; absent when creating. */
  excludeEntryId?: string
}

export function RelatedEntriesBox({ scope, title, body, excludeEntryId }: RelatedEntriesBoxProps) {
  const { t } = useTranslation()
  const { status, items } = useRelatedEntries({ scope, title, body, excludeEntryId })
  const [expandedId, setExpandedId] = React.useState<string | null>(null)
  const [expandedEntry, setExpandedEntry] = React.useState<PcEntryDto | null>(null)
  const [expandedErrorKey, setExpandedErrorKey] = React.useState<string | null>(null)
  const [expandedLoading, setExpandedLoading] = React.useState(false)

  // A new query invalidates the open comparison — its baseline moved.
  React.useEffect(() => {
    setExpandedId(null)
    setExpandedEntry(null)
    setExpandedErrorKey(null)
  }, [status, items])

  const toggle = (hit: PcRelatedEntriesResponse['related'][number]) => {
    if (expandedId === hit.entryId) {
      setExpandedId(null)
      setExpandedEntry(null)
      setExpandedErrorKey(null)
      return
    }
    setExpandedId(hit.entryId)
    setExpandedEntry(null)
    setExpandedErrorKey(null)
    setExpandedLoading(true)
    window.electronAPI.pcGetEntry({
      workspaceId: scope.workspaceId,
      productSpaceId: scope.productSpaceId,
      projectId: scope.projectId,
      entryId: hit.entryId,
    }).then((response) => {
      setExpandedEntry(response.entry)
    }).catch((error: unknown) => {
      setExpandedErrorKey(factsErrorKey(error))
    }).finally(() => {
      setExpandedLoading(false)
    })
  }

  return (
    <div
      className="rounded-[10px] border border-border px-3 py-2"
      data-testid="pc-related-box"
      data-status={status}
    >
      <p className="m-0 text-[12px] font-medium text-foreground" data-testid="pc-related-title">
        {t('projectContext.related.title')}
      </p>

      {status === 'failed' && (
        <p className="m-0 mt-1 text-[12px] text-muted-foreground" role="alert" data-testid="pc-related-failed">
          {t('projectContext.related.failed')}
        </p>
      )}

      {status === 'ready' && items.length === 0 && (
        <p className="m-0 mt-1 text-[12px] text-muted-foreground" data-testid="pc-related-empty">
          {t('projectContext.related.empty')}
        </p>
      )}

      {items.length > 0 && (
        <div className="mt-1 flex flex-col gap-1" data-testid="pc-related-list">
          {items.map((hit) => (
            <div key={hit.entryId} className="rounded-[8px] bg-foreground/[0.03] px-2 py-1.5" data-testid={`pc-related-item-${hit.entryId}`}>
              <button
                type="button"
                className="flex w-full items-center gap-1.5 border-0 bg-transparent p-0 text-left"
                onClick={() => toggle(hit)}
                aria-expanded={expandedId === hit.entryId}
                data-testid={`pc-related-toggle-${hit.entryId}`}
              >
                {expandedId === hit.entryId
                  ? <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  : <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />}
                <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-foreground" title={hit.title}>
                  {hit.title}
                </span>
              </button>
              {hit.snippet && expandedId !== hit.entryId && (
                <p className="m-0 mt-0.5 line-clamp-2 text-[11px] text-muted-foreground">{hit.snippet}</p>
              )}
              {expandedId === hit.entryId && (
                <div className="mt-1" data-testid={`pc-related-detail-${hit.entryId}`}>
                  {expandedLoading && (
                    <p className="m-0 text-[11px] text-muted-foreground" role="status">{t('projectContext.facts.loading')}</p>
                  )}
                  {expandedErrorKey && (
                    <p className="m-0 text-[11px] text-destructive" role="alert">{t(expandedErrorKey)}</p>
                  )}
                  {expandedEntry && (
                    <div className="flex flex-col gap-1">
                      {expandedEntry.body && (
                        <p className="m-0 whitespace-pre-wrap break-words text-[11px] leading-[1.6] text-foreground-70">
                          {expandedEntry.body}
                        </p>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
