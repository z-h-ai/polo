import * as React from 'react'
import type { DistillEntryResult, DistillRelatedItem, DistillRelatedSummary, DistillSuggestion } from '@polo-ai/ui'
import { isPcError, invalidateProjectCapabilities } from './useProjectAssets'
import { factsErrorKey, type PcScope } from './useProjectFacts'

/**
 * POO-261 C5 (D11) — the deposit round-trip behind the distillation checklist
 * card. One confirmed suggestion becomes ONE project fact entry through the
 * entry contract — no .md file, no upload, no confirm RPC anymore:
 *
 *   confirm(entry)    → pcCreateEntry({ title, body,
 *                          source: { kind: 'session', title: 会话标题 } })
 *   loadRelated(entry) → pcRelatedEntries({ title, body }) — the card's
 *                        open-time precheck; count + items for the
 *                        compare-with-existing-facts badge/area
 *   loadEntry(id)      → pcGetEntry — on-demand full text behind the
 *                        comparison rows
 *
 * Per-row failures CONTINUE the queue (the POO-210 batch semantics), and each
 * outcome is reported back so the card can render per-entry state — a failed
 * row never silently drops, and a successful one is never re-sent by a retry.
 * The related precheck NEVER blocks confirming: a failed or timed-out check
 * just hides the badge (the card treats a rejection as "no signal").
 */

/** The precheck must not hang the card: past this the badge hides and the
 * confirm flow goes on untouched (spec: 失败/超时不拦确认). */
export const PC_DISTILL_RELATED_TIMEOUT_MS = 6000

interface DistillScope {
  workspaceId: string
  productSpaceId: string
  projectId: string
}

export interface DistillEntriesController {
  /** Creates one fact entry per given suggestion, serially in input order;
   * resolves with one result per entry — a failing row never stops the rest. */
  confirm: (entries: DistillSuggestion[]) => Promise<DistillEntryResult[]>
  /** The open-time related-entries precheck for ONE suggestion. Rejects on
   * transport failure or timeout — the card hides the badge either way. */
  loadRelated: (entry: DistillSuggestion) => Promise<DistillRelatedSummary>
  /** Full text of one related entry (compare area expands it on demand). */
  loadEntry: (entryId: string) => Promise<{ title: string; body: string }>
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('pc_related_timeout')), timeoutMs)
    promise.then(
      value => { clearTimeout(timer); resolve(value) },
      error => { clearTimeout(timer); reject(error) },
    )
  })
}

export function useDistillEntries(input: {
  scope: DistillScope | null
  sessionTitle?: string | null
  /** Test seam; production rides PC_DISTILL_RELATED_TIMEOUT_MS. */
  relatedTimeoutMs?: number
}): DistillEntriesController {
  const { scope, sessionTitle, relatedTimeoutMs = PC_DISTILL_RELATED_TIMEOUT_MS } = input
  const scopeRef = React.useRef(scope)
  scopeRef.current = scope
  const sessionTitleRef = React.useRef(sessionTitle)
  sessionTitleRef.current = sessionTitle
  const timeoutRef = React.useRef(relatedTimeoutMs)
  timeoutRef.current = relatedTimeoutMs

  const confirm = React.useCallback(async (entries: DistillSuggestion[]): Promise<DistillEntryResult[]> => {
    const activeScope = scopeRef.current
    const results: DistillEntryResult[] = []
    if (!activeScope) {
      // Fail closed: without the project scope nothing can deposit. Every
      // entry reports the same honest outcome — none is silently dropped.
      const errorKey = 'projectContext.errors.libraryNotReady'
      return entries.map(entry => ({ id: entry.id, status: 'failed' as const, errorKey }))
    }
    const rawTitle = sessionTitleRef.current?.trim()
    const source = { kind: 'session' as const, title: rawTitle ? rawTitle : null }

    for (const entry of entries) {
      try {
        await window.electronAPI.pcCreateEntry({
          workspaceId: activeScope.workspaceId,
          productSpaceId: activeScope.productSpaceId,
          projectId: activeScope.projectId,
          input: { title: entry.title, body: entry.body, source },
        })
        results.push({ id: entry.id, status: 'success' })
      } catch (error) {
        // POO-358 review fix (B3): a `pc_forbidden` deposit is the policy
        // verdict changing under us — invalidate the shared capability store
        // unconditionally (same rule as every write on the surface), so the
        // file page AND this conversation's own capability read converge on
        // the refreshed answer.
        if (isPcError(error, 'pc_forbidden')) invalidateProjectCapabilities(activeScope)
        results.push({
          id: entry.id,
          status: 'failed',
          errorKey: factsErrorKey(error),
          errorDetail: error instanceof Error ? error.message : String(error),
        })
      }
    }
    return results
  }, [])

  // POO-261 review fix (F2): the open-time precheck rides a result cache —
  // the same (project, title, body) question never re-rides the transport
  // even when the card's effect re-fires on fresh props references from a
  // parent re-render. Successes only: a failed or timed-out check stays
  // retryable (the badge just hides on failure).
  const relatedCacheRef = React.useRef(new Map<string, DistillRelatedSummary>())

  const loadRelated = React.useCallback(async (entry: DistillSuggestion): Promise<DistillRelatedSummary> => {
    const activeScope = scopeRef.current
    if (!activeScope) {
      throw new Error('pc_library_not_ready')
    }
    const cacheKey = `${activeScope.projectId}|${entry.title}|${entry.body}`
    const cached = relatedCacheRef.current.get(cacheKey)
    if (cached) return cached
    const response = await withTimeout(window.electronAPI.pcRelatedEntries({
      workspaceId: activeScope.workspaceId,
      productSpaceId: activeScope.productSpaceId,
      projectId: activeScope.projectId,
      input: { title: entry.title, body: entry.body },
    }), timeoutRef.current)
    const items: DistillRelatedItem[] = response.related.map(hit => ({
      entryId: hit.entryId,
      title: hit.title,
      snippet: hit.snippet,
    }))
    const summary: DistillRelatedSummary = { count: items.length, items }
    relatedCacheRef.current.set(cacheKey, summary)
    return summary
  }, [])

  const loadEntry = React.useCallback(async (entryId: string): Promise<{ title: string; body: string }> => {
    const activeScope = scopeRef.current
    if (!activeScope) {
      throw new Error('pc_library_not_ready')
    }
    const response = await window.electronAPI.pcGetEntry({
      workspaceId: activeScope.workspaceId,
      productSpaceId: activeScope.productSpaceId,
      projectId: activeScope.projectId,
      entryId,
    })
    return { title: response.entry.title, body: response.entry.body }
  }, [])

  return { confirm, loadRelated, loadEntry }
}
