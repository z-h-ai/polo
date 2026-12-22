/**
 * POO-450 (U13, mechanism 6): the line-based THREE-WAY merge for a Markdown
 * / text project file that changed on both sides — the local copy was edited
 * (mine) while someone else published a newer version (theirs), both from
 * the same base.
 *
 * Semantics (Plan U13 决定): a region both sides touched keeps 「我的」 and is
 * LISTED as a conflict; everything else interleaves cleanly. The result is a
 * pure function of the three inputs — no I/O, no clock — so the renderer can
 * run it in a Worker for large files (>256KB) and tests can drive it
 * byte-for-byte.
 *
 * Model: LCS diffs base→mine and base→theirs produce replacement hunks over
 * the base. Hunks from both sides are merged into INTERSECTING GROUPS walked
 * in base order; each region of the output is the MINE or THEIRS projection
 * of that base range (their own cursor arithmetic), an overlap keeps mine.
 */

/** A region both sides changed — kept 「我的」, listed in the card. */
export interface MergeThreeWayConflict {
  /** 1-based, inclusive, in the MERGED output. */
  startLine: number
  endLine: number
  /** 1-based, inclusive, in the BASE the two sides diverged from. */
  baseStartLine: number
  baseEndLine: number
}

export type MergeThreeWayResult = {
  status: 'merged'
  /** LF-normalized merged content. */
  content: string
  /** 1-based end line of the merged content. */
  lineCount: number
  conflicts: MergeThreeWayConflict[]
} | {
  /** The base is not a usable common ancestor (one side replaced it
   * wholesale) — a merge would guess. The caller falls back to publishing
   * mine as a new version on top of theirs (Plan: 把我的编辑作为新版本再发). */
  status: 'not-mergeable'
}

interface LineHunk {
  /** 0-based, half-open [start, end) in the BASE lines this hunk replaces. */
  baseStart: number
  baseEnd: number
  /** The replacement lines (may be empty — a deletion). */
  lines: string[]
}

function splitLines(text: string): string[] {
  if (text === '') return []
  return text.split('\n')
}

function sameLines(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((line, index) => line === b[index])
}

/** LCS cell-count guard: past it the diff degrades to a whole-file
 * replacement (the merge stays CORRECT — mine wins — just not minimal). */
const MAX_LCS_CELLS = 64_000_000

/**
 * LCS diff of `from` → `to` as replacement hunks: every maximal changed run
 * becomes one hunk (equal runs collapse away).
 */
export function diffLineHunks(from: readonly string[], to: readonly string[]): LineHunk[] {
  const n = from.length
  const m = to.length
  if (sameLines(from, to)) return []
  if (n * m > MAX_LCS_CELLS) return [{ baseStart: 0, baseEnd: n, lines: [...to] }]

  const lcs = new Uint32Array((n + 1) * (m + 1))
  const at = (i: number, j: number): number => i * (m + 1) + j
  const lcsAt = (i: number, j: number): number => lcs[at(i, j)] ?? 0
  for (let i = n - 1; i >= 0; i--) {
    const fromLine = from[i]
    for (let j = m - 1; j >= 0; j--) {
      lcs[at(i, j)] = fromLine !== undefined && fromLine === to[j]
        ? lcsAt(i + 1, j + 1) + 1
        : Math.max(lcsAt(i + 1, j), lcsAt(i, j + 1))
    }
  }
  const hunks: LineHunk[] = []
  let i = 0
  let j = 0
  while (i < n || j < m) {
    const fromLine = i < n ? from[i] : undefined
    const toLine = j < m ? to[j] : undefined
    if (fromLine !== undefined && toLine !== undefined && fromLine === toLine) {
      i += 1
      j += 1
      continue
    }
    const hunkStart = i
    const lines: string[] = []
    while (i < n || j < m) {
      const walkFrom = i < n ? from[i] : undefined
      const walkTo = j < m ? to[j] : undefined
      if (walkFrom !== undefined && walkTo !== undefined && walkFrom === walkTo) break
      if (i >= n) {
        lines.push(to[j] as string)
        j += 1
      } else if (j >= m) {
        i += 1
      } else if (lcsAt(i + 1, j) >= lcsAt(i, j + 1)) {
        i += 1
      } else {
        lines.push(to[j] as string)
        j += 1
      }
    }
    hunks.push({ baseStart: hunkStart, baseEnd: i, lines })
  }
  return hunks
}

/** The side's content as segments over the base: equal runs (whose lines
 * ARE the base lines) plus its replacement hunks, in base order. */
interface SideSegment {
  kind: 'equal' | 'hunk'
  start: number
  end: number
  lines: readonly string[]
}

function segmentsOf(hunks: readonly LineHunk[], baseLength: number): SideSegment[] {
  const segments: SideSegment[] = []
  let position = 0
  for (const hunk of hunks) {
    if (hunk.baseStart > position) {
      segments.push({ kind: 'equal', start: position, end: hunk.baseStart, lines: [] })
    }
    segments.push({ kind: 'hunk', start: hunk.baseStart, end: hunk.baseEnd, lines: hunk.lines })
    position = Math.max(position, hunk.baseEnd)
  }
  if (position < baseLength) {
    segments.push({ kind: 'equal', start: position, end: baseLength, lines: [] })
  }
  return segments
}

/**
 * The side's own projection of base range [start, end): the equal-run lines
 * (sliced by BASE coordinates) plus every hunk inside the region. A
 * zero-width region [p, p) carries only zero-width hunks AT p — insertions
 * — which is how same-gap insertions survive the walk.
 */
function projectionOf(baseLines: readonly string[], hunks: readonly LineHunk[], start: number, end: number): string[] {
  const out: string[] = []
  for (const segment of segmentsOf(hunks, baseLines.length)) {
    if (segment.kind === 'equal') {
      const from = Math.max(segment.start, start)
      const to = Math.min(segment.end, end)
      if (to > from) out.push(...baseLines.slice(from, to))
      continue
    }
    if (segment.start === segment.end) {
      // Insertion — included when the region names its exact gap, or when it
      // sits strictly INSIDE the region (a zero-width change inside a wider
      // overlap group).
      if ((start === end && segment.start === start) || (segment.start > start && segment.start < end)) {
        out.push(...segment.lines)
      }
      continue
    }
    if (segment.start >= start && segment.end <= end) {
      out.push(...segment.lines)
    }
  }
  return out
}

/**
 * The three-way merge. `base`/`mine`/`theirs` are LF-normalized texts.
 */
export function mergeThreeWay(base: string, mine: string, theirs: string): MergeThreeWayResult {
  const baseLines = splitLines(base)
  const mineLines = splitLines(mine)
  const theirsLines = splitLines(theirs)

  if (sameLines(mineLines, theirsLines)) {
    return { status: 'merged', content: mine, lineCount: mineLines.length, conflicts: [] }
  }
  if (sameLines(baseLines, mineLines)) {
    return { status: 'merged', content: theirs, lineCount: theirsLines.length, conflicts: [] }
  }
  if (sameLines(baseLines, theirsLines)) {
    return { status: 'merged', content: mine, lineCount: mineLines.length, conflicts: [] }
  }

  const mineHunks = diffLineHunks(baseLines, mineLines)
  const theirsHunks = diffLineHunks(baseLines, theirsLines)

  // A side with NO usable common line against the base (one whole-file
  // replacement hunk; a trailing empty line — the final newline — does not
  // count as an anchor) cannot be interleaved — the merge would guess.
  const replacesWholesale = (hunks: readonly LineHunk[]): boolean => {
    const first = hunks[0]
    return baseLines.length > 1
      && hunks.length === 1
      && first !== undefined
      && first.baseStart === 0
      && first.baseEnd >= baseLines.length - 1
  }
  // No base lines at all — the two sides share no ancestor.
  if (baseLines.length === 0 && mineLines.length > 0 && theirsLines.length > 0) {
    return { status: 'not-mergeable' }
  }
  const mineRewrote = replacesWholesale(mineHunks)
  const theirsRewrote = replacesWholesale(theirsHunks)
  if (mineRewrote || theirsRewrote) return { status: 'not-mergeable' }

  // Union of both sides' hunks → intersecting groups walked in base order.
  const events: Array<{ start: number; side: 'mine' | 'theirs' }> = []
  for (const hunk of mineHunks) events.push({ start: hunk.baseStart, side: 'mine' })
  for (const hunk of theirsHunks) events.push({ start: hunk.baseStart, side: 'theirs' })
  events.sort((a, b) => a.start - b.start || (a.side === 'mine' ? -1 : 1))

  const mineByStart = new Map<number, LineHunk>()
  for (const hunk of mineHunks) mineByStart.set(hunk.baseStart, hunk)
  const theirsByStart = new Map<number, LineHunk>()
  for (const hunk of theirsHunks) theirsByStart.set(hunk.baseStart, hunk)

  const out: string[] = []
  const conflicts: MergeThreeWayConflict[] = []
  let basePos = 0
  let index = 0
  while (index < events.length) {
    // Gather the intersecting group starting at events[index].
    const head = events[index]
    if (head === undefined) break
    const firstHunk = head.side === 'mine' ? mineByStart.get(head.start) : theirsByStart.get(head.start)
    if (!firstHunk) break
    let groupStart = firstHunk.baseStart
    let groupEnd = firstHunk.baseEnd
    let groupHasMine = head.side === 'mine'
    let groupHasTheirs = head.side === 'theirs'
    let scan = index + 1
    while (scan < events.length) {
      const next = events[scan]
      if (next === undefined || next.start >= groupEnd) break
      const hunk = next.side === 'mine' ? mineByStart.get(next.start) : theirsByStart.get(next.start)
      if (!hunk) break
      groupEnd = Math.max(groupEnd, hunk.baseEnd)
      if (next.side === 'mine') groupHasMine = true
      else groupHasTheirs = true
      scan += 1
    }
    index = scan

    // Equal-run gap before the group (no hunk of either side lives here —
    // equal lines ARE the base lines).
    if (groupStart > basePos) {
      out.push(...baseLines.slice(basePos, groupStart))
    }

    if (groupHasMine && groupHasTheirs) {
      // Both sides touched the region — keep 「我的」, list the conflict.
      const region = projectionOf(baseLines, mineHunks, groupStart, groupEnd)
      const startLine = out.length + 1
      out.push(...region)
      conflicts.push({
        startLine,
        endLine: out.length,
        baseStartLine: groupStart + 1,
        baseEndLine: groupEnd,
      })
    } else if (groupHasMine) {
      out.push(...projectionOf(baseLines, mineHunks, groupStart, groupEnd))
    } else {
      // Theirs-only: splice their region in place of the equal run.
      out.push(...projectionOf(baseLines, theirsHunks, groupStart, groupEnd))
    }
    basePos = groupEnd
  }

  // Trailing equal-run region.
  if (baseLines.length > basePos) {
    out.push(...baseLines.slice(basePos))
  }

  return { status: 'merged', content: out.join('\n'), lineCount: out.length, conflicts }
}

/** Build a unified diff body (hunk headers + +/- lines) for the 差别 view. */
export function buildUnifiedDiff(before: string, after: string, contextLines = 3): string {
  const beforeLines = splitLines(before)
  const afterLines = splitLines(after)
  const hunks = diffLineHunks(beforeLines, afterLines)
  if (hunks.length === 0) return ''
  const parts: string[] = []
  for (const hunk of hunks) {
    const from = Math.max(0, hunk.baseStart - contextLines)
    const equalPrefix = beforeLines.slice(from, hunk.baseStart)
    const deleted = beforeLines.slice(hunk.baseStart, hunk.baseEnd)
    const equalSuffixFrom = hunk.baseEnd
    const equalSuffix = beforeLines.slice(equalSuffixFrom, Math.min(beforeLines.length, equalSuffixFrom + contextLines))
    const inserted = hunk.lines
    parts.push(`@@ -${from + 1},${equalPrefix.length + deleted.length} +${from + 1},${equalPrefix.length + inserted.length} @@`)
    for (const line of equalPrefix) parts.push(` ${line}`)
    for (const line of deleted) parts.push(`-${line}`)
    for (const line of inserted) parts.push(`+${line}`)
    for (const line of equalSuffix) parts.push(` ${line}`)
  }
  return `${parts.join('\n')}\n`
}
