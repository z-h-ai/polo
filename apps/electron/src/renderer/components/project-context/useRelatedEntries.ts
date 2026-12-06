import * as React from 'react'
import type { PcRelatedEntriesResponse } from '@polo-ai/shared/protocol'
import type { PcScope } from './useProjectAssets'

/**
 * POO-261 Spec 规则 06: the save-time related-entries precheck. While the
 * user writes, the CURRENT title+body are queried against existing facts;
 * the query fires only after a 500ms pause (停顿大约半秒才查一次), never when
 * BOTH fields are empty, and it never blocks saving — a failed or timed-out
 * check just flips the box to its failure copy.
 */

/** The pause the query waits for (Spec 规则 06: 停顿大约半秒). Deliberately
 * longer than the list search's 300ms — keystrokes here are mid-thought. */
export const PC_RELATED_DEBOUNCE_MS = 500

export type RelatedEntriesStatus = 'idle' | 'loading' | 'ready' | 'failed'

export interface UseRelatedEntriesResult {
  /** idle = both inputs empty (nothing queried); loading = a query is in
   * flight (the previous answer stays visible); ready = a fresh answer;
   * failed = the check could not run (its own copy, save unaffected). */
  status: RelatedEntriesStatus
  items: PcRelatedEntriesResponse['related']
}

interface UseRelatedEntriesOptions {
  scope: PcScope
  title: string
  body: string
  /** The entry being edited (never compares against itself); absent for
   * creates. */
  excludeEntryId?: string
}

export function useRelatedEntries({ scope, title, body, excludeEntryId }: UseRelatedEntriesOptions): UseRelatedEntriesResult {
  const [status, setStatus] = React.useState<RelatedEntriesStatus>('idle')
  const [items, setItems] = React.useState<PcRelatedEntriesResponse['related']>([])

  const scopeKey = `${scope.workspaceId}::${scope.productSpaceId}::${scope.projectId}`
  const trimmedTitle = title.trim()
  const trimmedBody = body.trim()
  const hasInput = trimmedTitle.length > 0 || trimmedBody.length > 0
  const seqRef = React.useRef(0)

  // Latest-value holders: the debounced chain reads the live scope/values
  // through refs so re-typing never re-arms the effect per keystroke.
  const scopeRef = React.useRef(scope)
  scopeRef.current = scope
  const queryRef = React.useRef({ title: trimmedTitle, body: trimmedBody, excludeEntryId })
  queryRef.current = { title: trimmedTitle, body: trimmedBody, excludeEntryId }

  React.useEffect(() => {
    if (!hasInput) {
      // 输入为空时不查 (Spec 规则 06) — the box settles back to idle.
      seqRef.current += 1
      setStatus('idle')
      setItems([])
      return
    }
    const seq = ++seqRef.current
    const timer = setTimeout(() => {
      if (seq !== seqRef.current) return
      setStatus('loading')
      const currentScope = scopeRef.current
      const query = queryRef.current
      window.electronAPI.pcRelatedEntries({
        workspaceId: currentScope.workspaceId,
        productSpaceId: currentScope.productSpaceId,
        projectId: currentScope.projectId,
        input: {
          title: query.title,
          body: query.body,
          excludeEntryId: query.excludeEntryId,
        },
      }).then((response) => {
        if (seq !== seqRef.current) return
        setItems(response.related)
        setStatus('ready')
      }).catch(() => {
        if (seq !== seqRef.current) return
        // 查询失败不拦保存 — the box only says the check is unavailable.
        setItems([])
        setStatus('failed')
      })
    }, PC_RELATED_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [hasInput, scopeKey, trimmedTitle, trimmedBody, excludeEntryId])

  return { status, items }
}
