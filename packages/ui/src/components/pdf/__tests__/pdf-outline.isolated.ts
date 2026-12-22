/**
 * POO-449 U5 — pdf-outline flattening rules against a fake pdf.js proxy:
 * nested trees flatten depth-first in document order; a missing/empty
 * outline yields []; named (string) destinations resolve through
 * getDestination; raw `"n g R"` ref strings parse; broken destinations stay
 * `pageNumber: null`; the active chain (entry + ancestors) highlights.
 *
 * Run per-file: `bun test ./packages/ui/src/components/pdf/__tests__/pdf-outline.isolated.ts`
 */

import { describe, expect, it } from 'bun:test'
import {
  computeActiveOutlineIndices,
  flattenPdfOutline,
  type PdfOutlineNode,
  type PdfOutlineSource,
} from '../pdf-outline'

interface FakeDocOptions {
  outline?: PdfOutlineNode[] | null
  namedDests?: Record<string, Array<unknown>>
  pageIndexByNum?: Record<number, number>
  outlineThrows?: boolean
}

function fakeDoc({
  outline,
  namedDests = {},
  pageIndexByNum = {},
  outlineThrows = false,
}: FakeDocOptions): PdfOutlineSource & { getPageIndexCalls: Array<{ num: number; gen: number }> } {
  return {
    getOutline: async () => {
      if (outlineThrows) throw new Error('corrupt xref')
      return outline ?? null
    },
    getDestination: async (id: string) => namedDests[id] ?? null,
    getPageIndex: async ({ num, gen }) => {
      const mapped = pageIndexByNum[num]
      return mapped ?? gen * 0 + num - 1 // default: page index = num - 1 (1-based numbering)
    },
    getPageIndexCalls: [],
  }
}

describe('flattenPdfOutline (POO-449 U5)', () => {
  it('returns [] when the document has no outline', async () => {
    expect(await flattenPdfOutline(fakeDoc({ outline: null }))).toEqual([])
    expect(await flattenPdfOutline(fakeDoc({ outline: [] }))).toEqual([])
  })

  it('returns [] when getOutline throws', async () => {
    expect(await flattenPdfOutline(fakeDoc({ outlineThrows: true }))).toEqual([])
  })

  it('flattens a multi-level tree depth-first with depths', async () => {
    const doc = fakeDoc({
      outline: [
        {
          title: 'Start',
          dest: [{ num: 1, gen: 0 }],
          items: [
            {
              title: 'Setup',
              dest: [{ num: 2, gen: 0 }],
              items: [{ title: 'Advanced setup', dest: [{ num: 3, gen: 0 }], items: null }],
            },
            { title: 'Usage', dest: [{ num: 4, gen: 0 }] },
          ],
        },
        { title: 'Appendix', dest: [{ num: 5, gen: 0 }] },
      ],
    })

    const entries = await flattenPdfOutline(doc)

    expect(entries.map((entry) => [entry.title, entry.depth, entry.pageNumber])).toEqual([
      ['Start', 0, 1],
      ['Setup', 1, 2],
      ['Advanced setup', 2, 3],
      ['Usage', 1, 4],
      ['Appendix', 0, 5],
    ])
  })

  it('resolves a NAMED (string) destination through getDestination', async () => {
    const doc = fakeDoc({
      outline: [
        { title: 'Named', dest: 'chapter-two' },
        { title: 'Missing name', dest: 'no-such-dest' },
      ],
      namedDests: { 'chapter-two': [{ num: 7, gen: 0 }] },
    })

    const entries = await flattenPdfOutline(doc)

    expect(entries[0]?.pageNumber).toBe(7)
    expect(entries[1]?.pageNumber).toBeNull()
  })

  it('parses a raw `"n g R"` string ref inside the dest array', async () => {
    const doc = fakeDoc({
      outline: [{ title: 'Raw ref', dest: ['12 0 R', 'XYZ'] }],
      pageIndexByNum: { 12: 9 }, // page index 9 → pageNumber 10
    })

    const entries = await flattenPdfOutline(doc)

    expect(entries[0]?.pageNumber).toBe(10)
  })

  it('keeps entries with broken/absent destinations as pageNumber null', async () => {
    const doc = fakeDoc({
      outline: [
        { title: 'No dest', dest: null },
        { title: 'Empty array', dest: [] },
        { title: 'Bad raw ref', dest: ['not-a-ref'] },
        { title: 'URL only', dest: undefined, items: [] },
      ],
    })

    const entries = await flattenPdfOutline(doc)

    expect(entries.map((entry) => entry.pageNumber)).toEqual([null, null, null, null])
    expect(entries.map((entry) => entry.title)).toEqual(['No dest', 'Empty array', 'Bad raw ref', 'URL only'])
  })
})

describe('computeActiveOutlineIndices (POO-449 U5)', () => {
  const entries = [
    { depth: 0, title: 'A', pageNumber: 1 },
    { depth: 1, title: 'A.1', pageNumber: 2 },
    { depth: 1, title: 'A.2', pageNumber: 4 },
    { depth: 0, title: 'B', pageNumber: 6 },
    { depth: 1, title: 'B.1', pageNumber: 7 },
  ]

  it('highlights a match and its ancestor chain', () => {
    // Entry 4 (B.1, depth 1) → itself + entry 3 (B, depth 0).
    expect(computeActiveOutlineIndices(entries, 7)).toEqual(new Set([3, 4]))
    // Entry 2 (A.2, depth 1) → itself + entry 0 (A, depth 0).
    expect(computeActiveOutlineIndices(entries, 4)).toEqual(new Set([0, 2]))
  })

  it('highlights every match independently', () => {
    expect(computeActiveOutlineIndices(entries, 1)).toEqual(new Set([0]))
  })

  it('returns empty for null or unmatched pages', () => {
    expect(computeActiveOutlineIndices(entries, null)).toEqual(new Set())
    expect(computeActiveOutlineIndices(entries, 99)).toEqual(new Set())
  })
})
