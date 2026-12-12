import * as React from 'react'
import {
  buildChatTransferRowModels,
  type ChatTransferRowModel,
  type ChatTransferRowSourceMessage,
} from './chat-transfer-result'

/**
 * POO-331 S5 (D7 可替换接缝) — the ONE adapter seam between the turn's
 * activities and the transfer result row: activities in, view models out.
 * ChatTransferRow stays a pure display component over this model; swapping
 * the data source (e.g. POO-332's live progress snapshots for the upload
 * form) means replacing this hook, not the row.
 *
 * Memoized on the activities identity — TurnCard already re-derives on every
 * activities change, and the memo comparator additionally guards the
 * in-place-rewrite case via chatTransferMemoSignature.
 */
export function useChatTransferRows(activities: readonly ChatTransferRowSourceMessage[] | undefined | null): ChatTransferRowModel[] {
  return React.useMemo(
    () => buildChatTransferRowModels(activities),
    [activities],
  )
}
