import { describe, expect, it } from 'bun:test'
import type { PcAssetDto } from '@polo-ai/shared/protocol'

/**
 * POO-328 D4 — the watermark merge is the most fragile piece of the merged
 * library (a wrong watermark hides rows or lets 加载更多 insert into the
 * middle), so the pure function is pinned table-driven here. Run per-file:
 * `bun test ./apps/electron/src/renderer/components/project-context/__tests__/merge-library-rows.test.ts`
 */

const { mergeLibraryRows } = await import('../merge-library-rows')
type FactEntryItem = import('../merge-library-rows').FactEntryItem

const T0 = Date.parse('2026-12-01T00:00:00.000Z')
const HOUR = 3_600_000

function asset(id: string, hoursAgo: number): PcAssetDto {
  return {
    id,
    name: `File ${id}`,
    updatedAt: new Date(T0 - hoursAgo * HOUR).toISOString(),
  } as PcAssetDto
}

function entryItem(id: string, hoursAgo: number, overrides: Record<string, unknown> = {}): FactEntryItem {
  return {
    kind: 'entry',
    entry: {
      id,
      title: `Entry ${id}`,
      lastEditedAt: new Date(T0 - hoursAgo * HOUR).toISOString(),
      createdAt: new Date(T0 - hoursAgo * HOUR - HOUR).toISOString(),
      ...overrides,
      // The merge only reads id/lastEditedAt/createdAt — the rest of the
      // summary DTO is inert for this table.
    } as unknown as FactEntryItem['entry'],
  }
}

const labelsOf = (rows: ReturnType<typeof mergeLibraryRows>['rows']) =>
  rows.map((row) => (row.kind === 'asset' ? `asset:${row.asset.id}` : `entry:${row.fact.entry.id}`))
const timesOf = (rows: ReturnType<typeof mergeLibraryRows>['rows']) => rows.map((row) => row.at)

describe('mergeLibraryRows (POO-328 D4 watermark merge)', () => {
  it('both sources exhausted: every loaded row shows, newest first', () => {
    const page = mergeLibraryRows(
      [asset('f-old', 9), asset('f-new', 2)],
      [entryItem('e-mid', 5), entryItem('e-new', 1)],
      { assetsHasMore: false, entriesHasMore: false },
    )
    expect(labelsOf(page.rows)).toEqual(['entry:e-new', 'asset:f-new', 'entry:e-mid', 'asset:f-old'])
    expect(timesOf(page.rows)).toEqual(timesOf(page.rows).slice().sort((a, b) => b - a))
    expect(page.hasMore).toBe(false)
  })

  it('only the asset source still paginates: entries older than its watermark are held back', () => {
    // Files loaded down to hour 7 (and more may exist below); an entry at hour
    // 8 may still gain newer siblings on the files' next page — held back.
    const page = mergeLibraryRows(
      [asset('f-new', 2), asset('f-last', 7)],
      [entryItem('e-kept', 4), entryItem('e-hidden', 8)],
      { assetsHasMore: true, entriesHasMore: false },
    )
    expect(labelsOf(page.rows)).toEqual(['asset:f-new', 'entry:e-kept', 'asset:f-last'])
    expect(page.hasMore).toBe(true)
  })

  it('only the entry source still paginates: assets older than its watermark are held back', () => {
    const page = mergeLibraryRows(
      [asset('f-kept', 3), asset('f-hidden', 10)],
      [entryItem('e-new', 1), entryItem('e-last', 6)],
      { assetsHasMore: false, entriesHasMore: true },
    )
    expect(labelsOf(page.rows)).toEqual(['entry:e-new', 'asset:f-kept', 'entry:e-last'])
    expect(page.hasMore).toBe(true)
  })

  it('both sources paginate: the watermark is the SMALLER of the two last-row times, so no loaded row is trimmed', () => {
    // Files bottom out at hour 6, entries at hour 9 → the binding (smaller,
    // older) watermark is hour 9, and no loaded row is older than its own
    // source's last row — everything loaded stays visible while the merge
    // waits for both next pages.
    const page = mergeLibraryRows(
      [asset('f-1', 2), asset('f-2', 6)],
      [entryItem('e-1', 3), entryItem('e-2', 9)],
      { assetsHasMore: true, entriesHasMore: true },
    )
    expect(labelsOf(page.rows)).toEqual(['asset:f-1', 'entry:e-1', 'asset:f-2', 'entry:e-2'])
    expect(page.hasMore).toBe(true)
  })

  it('a tie puts the FILE first and stays stable across equal keys', () => {
    const page = mergeLibraryRows(
      [asset('f-tie', 4), asset('f-later', 1)],
      [entryItem('e-tie-a', 4), entryItem('e-tie-b', 4)],
      { assetsHasMore: false, entriesHasMore: false },
    )
    // Files were fed before entries, and Array#sort is stable: among the three
    // hour-4 rows the file leads and the two entries keep their order.
    expect(labelsOf(page.rows)).toEqual(['asset:f-later', 'asset:f-tie', 'entry:e-tie-a', 'entry:e-tie-b'])
  })

  it('one side empty: the other side shows through unfiltered (with its own pagination state)', () => {
    const filesOnly = mergeLibraryRows(
      [asset('f-1', 2), asset('f-2', 5)],
      [],
      { assetsHasMore: true, entriesHasMore: false },
    )
    expect(labelsOf(filesOnly.rows)).toEqual(['asset:f-1', 'asset:f-2'])
    expect(filesOnly.hasMore).toBe(true)

    const entriesOnly = mergeLibraryRows(
      [],
      [entryItem('e-1', 3)],
      { assetsHasMore: false, entriesHasMore: true },
    )
    expect(labelsOf(entriesOnly.rows)).toEqual(['entry:e-1'])
    expect(entriesOnly.hasMore).toBe(true)
  })

  it('a paginating source with ZERO loaded rows sets no watermark (its range is unknown)', () => {
    const page = mergeLibraryRows(
      [],
      [entryItem('e-only', 9)],
      { assetsHasMore: true, entriesHasMore: false },
    )
    expect(labelsOf(page.rows)).toEqual(['entry:e-only'])
    expect(page.hasMore).toBe(true)
  })

  it('an entry with no lastEditedAt falls back to createdAt; unparsable times sort as oldest', () => {
    const page = mergeLibraryRows(
      [asset('f-bad', 0)],
      [
        entryItem('e-created', 2, { lastEditedAt: '', createdAt: new Date(T0 - 2 * HOUR).toISOString() }),
        entryItem('e-bad', 0, { lastEditedAt: 'not-a-date', createdAt: '' }),
      ],
      { assetsHasMore: false, entriesHasMore: false },
    )
    // f-bad carries updatedAt = now (hour 0, the newest), e-created falls back
    // to createdAt (hour 2), e-bad's unparsable stamps degrade to 0 (oldest).
    expect(labelsOf(page.rows)).toEqual(['asset:f-bad', 'entry:e-created', 'entry:e-bad'])
  })
})
