import * as React from 'react'
import type { PcCapabilitiesCompat } from '@polo-ai/shared/protocol'
import type { DistillEntryResult, DistillRelatedItem, DistillRelatedSummary, DistillSuggestion } from '@polo-ai/ui'
import { isPcError, refetchProjectCapabilities } from './useProjectAssets'
import { useOptionalProductSpaceContext } from '@/context/ProductSpaceContext'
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
  // POO-358 review round 2 (必改 2): the space facts the refusal-copy
  // judgment needs (a read-only enterprise space must keep the GENERIC
  // copy, never be labeled 仅管理员可编辑). Read live through refs — the
  // confirm callback stays stable.
  const productSpace = useOptionalProductSpaceContext()
  const spaceReadOnlyRef = React.useRef(productSpace?.activeProductSpace?.accessMode === 'read_only')
  spaceReadOnlyRef.current = productSpace?.activeProductSpace?.accessMode === 'read_only'
  const spacePersonalRef = React.useRef(productSpace?.activeProductSpace?.kind === 'personal')
  spacePersonalRef.current = productSpace?.activeProductSpace?.kind === 'personal'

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
    // The refreshed verdict, fetched ONCE per queue: every refused row in one
    // confirm batch is judged against the SAME fresh answer (a batch cannot
    // change the policy between its own rows, and one wire read serves all).
    let refreshedCaps: PcCapabilitiesCompat | null | undefined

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
        // POO-358 review fix (B3 + round 2 必改 2): a `pc_forbidden` deposit
        // is the policy verdict changing under us — invalidate the shared
        // capability store unconditionally (same rule as every write on the
        // surface) and AWAIT the refreshed answer; the row's copy is judged
        // by that NEW verdict: the precise 仅管理员可编辑 key only for a
        // member without write permission on a writable space, else the
        // shared facts table (e.g. an enterprise read-only space keeps the
        // generic copy — the remedy there is NOT the project policy).
        let errorKey = factsErrorKey(error)
        if (isPcError(error, 'pc_forbidden')) {
          if (refreshedCaps === undefined) refreshedCaps = await refetchProjectCapabilities(activeScope)
          if (!spacePersonalRef.current
            && !spaceReadOnlyRef.current
            && refreshedCaps?.role === 'member'
            && refreshedCaps?.canShare === false) {
            errorKey = 'projectContext.errors.fileEditPolicyForbidden'
          }
        }
        results.push({
          id: entry.id,
          status: 'failed',
          errorKey,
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
