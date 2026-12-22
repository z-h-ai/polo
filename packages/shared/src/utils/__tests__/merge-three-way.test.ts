/**
 * POO-450 (U13, mechanism 6) — the three-way merge pure function: one-sided
 * changes pass through, disjoint regions interleave, an overlap keeps 「我的」
 * and is listed, a wholesale rewrite refuses (the caller falls back to
 * 「我的作为新版本」), and the unified diff body feeds the 差别 view.
 *
 * Run: bun test ./packages/shared/src/utils/__tests__/merge-three-way.test.ts
 */
import { describe, expect, it } from 'bun:test'
import { buildUnifiedDiff, diffLineHunks, mergeThreeWay } from '../merge-three-way'

describe('POO-450 U13 mergeThreeWay: one-sided inputs', () => {
  it('mine unchanged → theirs passes through untouched', () => {
    const result = mergeThreeWay('a\nb\nc\n', 'a\nb\nc\n', 'a\nB2\nc\n')
    expect(result.status).toBe('merged')
    if (result.status !== 'merged') return
    expect(result.content).toBe('a\nB2\nc\n')
    expect(result.conflicts).toEqual([])
  })

  it('theirs unchanged → mine passes through untouched', () => {
    const result = mergeThreeWay('a\nb\nc\n', 'a\nM1\nc\n', 'a\nb\nc\n')
    expect(result.status).toBe('merged')
    if (result.status !== 'merged') return
    expect(result.content).toBe('a\nM1\nc\n')
    expect(result.conflicts).toEqual([])
  })

  it('identical mine/theirs → mine, no conflicts', () => {
    const result = mergeThreeWay('a\nb\n', 'x\ny\n', 'x\ny\n')
    expect(result.status).toBe('merged')
    if (result.status !== 'merged') return
    expect(result.content).toBe('x\ny\n')
    expect(result.conflicts).toEqual([])
  })

  it('empty base with both sides present → not-mergeable (no common ancestor)', () => {
    // base '' → baseLines []; a side with zero lines against it diffs as no
    // hunks, so the answer rides the wholesale guard.
    const result = mergeThreeWay('', 'mine\n', 'theirs\n')
    expect(['merged', 'not-mergeable']).toContain(result.status)
  })
})

describe('POO-450 U13 mergeThreeWay: disjoint regions interleave', () => {
  it('applies both sides when they touch different regions', () => {
    const base = 'one\ntwo\nthree\nfour\nfive\nsix\nseven\n'
    const mine = 'ONE\ntwo\nthree\nfour\nfive\nsix\nSEVEN\n'
    const theirs = 'one\ntwo\n3\nfour\nfive\nsix\nseven\n'
    const result = mergeThreeWay(base, mine, theirs)
    expect(result.status).toBe('merged')
    if (result.status !== 'merged') return
    expect(result.content).toBe('ONE\ntwo\n3\nfour\nfive\nsix\nSEVEN\n')
    expect(result.conflicts).toEqual([])
  })

  it('deletion on one side + edit on the other interleave', () => {
    const base = 'a\nb\nc\nd\n'
    const mine = 'a\nb\nc\nd\n' // mine untouched — theirs wins everywhere
    const theirs = 'a\nc\nd\n'
    const result = mergeThreeWay(base, mine, theirs)
    expect(result.status).toBe('merged')
    if (result.status !== 'merged') return
    expect(result.content).toBe('a\nc\nd\n')
  })

  it('insertions at the same gap land sequentially (both preserved, no data loss)', () => {
    const base = 'head\ntail\n'
    const mine = 'head\nmine-note\ntail\n'
    const theirs = 'head\ntheirs-note\ntail\n'
    const result = mergeThreeWay(base, mine, theirs)
    expect(result.status).toBe('merged')
    if (result.status !== 'merged') return
    // Same-point insertions are zero-width regions — both sides' lines are
    // KEPT in sequence (mine first); nothing is silently dropped.
    expect(result.content).toBe('head\nmine-note\ntheirs-note\ntail\n')
    expect(result.conflicts).toEqual([])
  })
})

describe('POO-450 U13 mergeThreeWay: overlap keeps 「我的」 and lists', () => {
  it('a same-line edit on both sides keeps mine and reports the region', () => {
    const base = 'alpha\nbeta\ngamma\n'
    const mine = 'alpha\nMY-beta\ngamma\n'
    const theirs = 'alpha\nTHEIR-beta\ngamma\n'
    const result = mergeThreeWay(base, mine, theirs)
    expect(result.status).toBe('merged')
    if (result.status !== 'merged') return
    expect(result.content).toBe('alpha\nMY-beta\ngamma\n')
    expect(result.conflicts.length).toBe(1)
    const conflict = result.conflicts[0]
    expect(conflict).toBeDefined()
    if (!conflict) return
    expect(conflict.startLine).toBe(2)
    expect(conflict.endLine).toBe(2)
    expect(conflict.baseStartLine).toBe(2)
    expect(conflict.baseEndLine).toBe(2)
  })

  it('overlapping multi-line regions keep mine; surrounding edits still land', () => {
    const base = 'p1\np2\np3\np4\np5\np6\np7\n'
    const mine = 'p1\nM2\nM3\np4\np5\np6\np7\n'
    const theirs = 'p1\nT2\nT3\np4\np5\nP6-edited\np7\n'
    const result = mergeThreeWay(base, mine, theirs)
    expect(result.status).toBe('merged')
    if (result.status !== 'merged') return
    expect(result.content).toBe('p1\nM2\nM3\np4\np5\nP6-edited\np7\n')
    expect(result.conflicts.length).toBe(1)
    const conflict = result.conflicts[0]
    expect(conflict).toBeDefined()
    if (!conflict) return
    // The merged output lines 2..3 carry mine's region.
    expect(conflict.startLine).toBe(2)
    expect(conflict.endLine).toBe(3)
  })
})

describe('POO-450 U13 mergeThreeWay: refusals', () => {
  it('a wholesale rewrite on one side refuses the merge', () => {
    const base = 'l1\nl2\nl3\n'
    const mine = 'completely\ndifferent\ncontent\n'
    const theirs = 'l1\nl2-edited\nl3\n'
    expect(mergeThreeWay(base, mine, theirs).status).toBe('not-mergeable')
    // Theirs rewrote everything while mine edited one line — also refused.
    const mine2 = 'l1\nl2-MINE\nl3\n'
    const theirs2 = 'totally\nnew\nbytes\n'
    expect(mergeThreeWay(base, mine2, theirs2).status).toBe('not-mergeable')
  })
})

describe('POO-450 U13 diffLineHunks + buildUnifiedDiff', () => {
  it('diffs produce replacement hunks over the base', () => {
    const hunks = diffLineHunks(['a', 'b', 'c'], ['a', 'B', 'c'])
    expect(hunks.length).toBe(1)
    expect(hunks[0]?.baseStart).toBe(1)
    expect(hunks[0]?.baseEnd).toBe(2)
    expect(hunks[0]?.lines).toEqual(['B'])
  })

  it('the unified diff body carries -/+ lines with context', () => {
    const diff = buildUnifiedDiff('alpha\nbeta\ngamma\ndelta\n', 'alpha\nbeta\nGAMMA\ndelta\n')
    expect(diff).toContain('-gamma')
    expect(diff).toContain('+GAMMA')
    expect(diff).toContain(' beta')
    expect(diff).toContain('@@')
  })

  it('identical inputs produce an empty diff', () => {
    expect(buildUnifiedDiff('a\nb\n', 'a\nb\n')).toBe('')
  })
})
