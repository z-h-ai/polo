import type { PcAssetDto } from '@polo-ai/shared/protocol'
import type { FactItem } from './useProjectFacts'

/**
 * POO-328 D4: the watermark merge behind the merged files+facts list. The two
 * wire lists are each cursor-paginated and each sorted newest-first by the
 * server (files by update time, entries by last-edit time — polo-admin
 * `service.ts`/`entries.ts`), but they know nothing about each other's
 * pagination state. Concatenating and sorting the loaded rows would surface a
 * PREFIX of each source that is not an order guarantee: a source's next page
 * may still hold rows newer than rows already displayed from the other one,
 * so 加载更多 could INSERT rows into the middle of the list. The watermark
 * closes that hole:
 *
 * - every loaded row carries its sort time (file = `updatedAt`, entry =
 *   `lastEditedAt`, falling back to `createdAt`);
 * - rows sort newest-first, ties put the FILE first and stay stable;
 * - the watermark is the OLDEST last-row time among the sources that still
 *   have an unshown page — rows strictly older than it may be hiding newer
 *   company on the wire, so they are held back until their source's next page
 *   arrives;
 * - with no source paginating (or a source paginating with zero loaded rows)
 *   there is no watermark and everything loaded is shown.
 *
 * Below the watermark nothing is LOST — the next 加载更多 (one page per still
 * paginating source, re-merged afterwards) extends both lists and the rows
 * re-join in order. Projects where either side fits in one page (≤50 rows,
 * `PC_LIST_LIMIT_DEFAULT`) get the complete, exact order on the first screen.
 */

/** The list item the facts hook hands over for an ENTRY row (entries only —
 * the merged page's files come from useProjectAssets as AssetRows). */
export type FactEntryItem = Extract<FactItem, { kind: 'entry' }>

export type MergedLibraryRow =
  | { kind: 'asset'; at: number; asset: PcAssetDto }
  | { kind: 'entry'; at: number; fact: FactEntryItem }

export interface MergedLibraryPage {
  /** The displayed prefix: newest-first, trimmed to the watermark. */
  rows: MergedLibraryRow[]
  /** True while EITHER source still has an unshown page (加载更多 visible). */
  hasMore: boolean
}

export interface MergedLibrarySources {
  /** Whether the ASSET source still has an unshown page. */
  assetsHasMore: boolean
  /** Whether the ENTRY source still has an unshown page. */
  entriesHasMore: boolean
}

const assetTimeOf = (asset: PcAssetDto): number => Date.parse(asset.updatedAt) || 0
const entryTimeOf = (entry: FactEntryItem['entry']): number => Date.parse(entry.lastEditedAt || entry.createdAt) || 0

export function mergeLibraryRows(
  assets: readonly PcAssetDto[],
  entries: readonly FactEntryItem[],
  sources: MergedLibrarySources,
): MergedLibraryPage {
  const rows: MergedLibraryRow[] = [
    ...assets.map((asset) => ({ kind: 'asset' as const, at: assetTimeOf(asset), asset })),
    ...entries.map((fact) => ({ kind: 'entry' as const, at: entryTimeOf(fact.entry), fact })),
  ]
  // Newest first; ties put the file first (files feed before entries into the
  // array, and Array#sort is stable — the explicit kind comparison keeps that
  // contract independent of input order).
  rows.sort((a, b) => b.at - a.at || (a.kind === 'asset' ? -1 : b.kind === 'asset' ? 1 : 0))

  // Watermark: the oldest last-row time among the sources that still paginate
  // AND have rows loaded. A paginating source with nothing loaded cannot bound
  // the merge — its whole range is still unknown.
  const pendingTimes: number[] = []
  if (sources.assetsHasMore && assets.length > 0) {
    pendingTimes.push(Math.min(...assets.map(assetTimeOf)))
  }
  if (sources.entriesHasMore && entries.length > 0) {
    pendingTimes.push(Math.min(...entries.map((fact) => entryTimeOf(fact.entry))))
  }
  const watermark = pendingTimes.length > 0 ? Math.min(...pendingTimes) : null

  return {
    rows: watermark === null ? rows : rows.filter((row) => row.at >= watermark),
    hasMore: sources.assetsHasMore || sources.entriesHasMore,
  }
}
