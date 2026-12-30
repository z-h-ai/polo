import { describe, expect, it } from 'bun:test'
import { applySmartTypography } from '../smart-typography'

/**
 * Smart-typography replacement table. POO-619 COR-05 定案: `--` and `!=`
 * were REMOVED (they rewrote CLI/technical drafts like `git log --oneline `),
 * while the arrows and the ellipsis survive. The removed rows are the card's
 * decision — these tests pin the new behavior, they are not a rollback guard.
 */

/** Drives one "type a space after the pattern" step and returns the result. */
function type(text: string) {
  return applySmartTypography(text, text.length)
}

describe('smart-typography — POO-619 COR-05 removals', () => {
  it('does NOT replace `-- ` (CLI flags stay intact)', () => {
    const result = type('git log --oneline ')
    expect(result.replaced).toBe(false)
    expect(result.text).toBe('git log --oneline ')
    expect(type('a -- b').text).toBe('a -- b')
    expect(type('git commit -- ').text).toBe('git commit -- ')
  })

  it('does NOT replace `!= ` (inequality stays intact)', () => {
    const result = type('a != b ')
    expect(result.replaced).toBe(false)
    expect(result.text).toBe('a != b ')
    expect(type('if x != ').text).toBe('if x != ')
  })

  it('still replaces `-> ` (arrow replacements survive the removals)', () => {
    const result = type('hello -> ')
    expect(result.replaced).toBe(true)
    expect(result.text).toBe('hello → ')
    expect(result.cursor).toBe('hello → '.length)
    // POO-619 COR-04: the result reports the replaced span for the
    // editor's undo-able local-edit path.
    expect(result.start).toBe('hello '.length)
    expect(result.end).toBe('hello ->'.length)
    expect(result.replacement).toBe('→')
  })
})

describe('smart-typography — surviving patterns', () => {
  it('replaces <-, <->, =>, <=>, ... in order (longer patterns first)', () => {
    expect(type('a <- ').text).toBe('a ← ')
    expect(type('a <-> ').text).toBe('a ↔ ')
    expect(type('a => ').text).toBe('a ⇒ ')
    expect(type('a <=> ').text).toBe('a ⇔ ')
    expect(type('wait ... ').text).toBe('wait … ')
  })

  it('does not replace without a trailing space', () => {
    expect(type('hello->').replaced).toBe(false)
    expect(type('a--').replaced).toBe(false)
  })

  it('skips transforms inside an open inline-code span and a triple-backtick block', () => {
    // One backtick before the pattern = inside code.
    expect(type('`code -> ').replaced).toBe(false)
    // An odd triple count = inside a fenced block.
    expect(type('```\nls -> ').replaced).toBe(false)
    // A closed inline span is NOT code for the text after it.
    expect(type('`code` -> ').replaced).toBe(true)
  })
})
