/**
 * POO-450 (U10) — markdown-editability.isolated: the WYSIWYG guard's
 * construction set. PASS = files the editing editor can store losslessly
 * (the guard's normalized form must be a round-trip FIXED POINT);
 * FAIL = constructs the editor's node set cannot represent (raw HTML,
 * footnotes, frontmatter, GFM tables — a pipe table flattens to `ab12`),
 * each provable BEFORE any write. Also: the per-file downgrade memory,
 * source-coordinate line/col helper and the shared parse surface's
 * idempotency.
 *
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/components/file-editor/__tests__/markdown-editability.isolated.ts`
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') {
  GlobalRegistrator.register({})
}

import {
  __disposeMarkdownGuardForTests,
  __resetMarkdownDowngradesForTests,
  isMarkdownDowngraded,
  lineColFromOffset,
  markdownRoundTrip,
  markMarkdownDowngraded,
  runMarkdownGuard,
  scanMarkdownConstructs,
  visibleTextMatches,
} from '../markdown-editability'

beforeEach(() => {
  __resetMarkdownDowngradesForTests()
})

afterEach(() => {
  __disposeMarkdownGuardForTests()
  __resetMarkdownDowngradesForTests()
})

describe('POO-450 U10 guard: construct whitelist scan', () => {
  it('flags raw HTML, footnotes, frontmatter and pipe tables outside code', () => {
    expect(scanMarkdownConstructs('<table><tr><td>x</td></tr></table>')).toEqual(['html@L1'])
    expect(scanMarkdownConstructs('Hello <span style="color:red">red</span> world.')).toEqual(['html@L1'])
    expect(scanMarkdownConstructs('before <!-- secret --> after')).toEqual(['html@L1'])
    expect(scanMarkdownConstructs('Text[^1]\n\n[^1]: note')).toEqual(['footnote@L1', 'footnote@L3'])
    expect(scanMarkdownConstructs('---\ntitle: hi\n---\n\nBody.')).toContain('frontmatter@L1')
    expect(scanMarkdownConstructs('| a | b |\n| --- | --- |\n| 1 | 2 |')).toEqual([
      'table@L1',
      'table@L2',
      'table@L3',
    ])
  })

  it('P2 review: ordinary generics and autolinks are NOT html (paired or known tags only)', () => {
    // The old regex matched any <Letter…> shape — both of these are prose.
    expect(scanMarkdownConstructs('the map is Map<String, Int> here')).toEqual([])
    expect(scanMarkdownConstructs('see <https://example.com/docs> for details')).toEqual([])
    expect(scanMarkdownConstructs('List<Int> and Map<K,V> stay plain')).toEqual([])
    // A KNOWN tag name still hits without any pairing.
    expect(scanMarkdownConstructs('plain <div> text')).toEqual(['html@L1'])
    expect(scanMarkdownConstructs('plain </div> text')).toEqual(['html@L1'])
    // An arbitrary-name fragment hits when it PAIRS.
    expect(scanMarkdownConstructs('<foo>bar</foo>')).toEqual(['html@L1'])
    expect(scanMarkdownConstructs('<foo>line one\n</foo>')).toEqual(['html@L1'])
    // …but an unpaired stray does not.
    expect(scanMarkdownConstructs('a <foo> b')).toEqual([])
    // Comments and doctypes stay hits.
    expect(scanMarkdownConstructs('before <!-- secret --> after')).toEqual(['html@L1'])
    expect(scanMarkdownConstructs('<!DOCTYPE html>')).toEqual(['html@L1'])
  })

  it('ignores lookalike constructs inside fenced and inline code', () => {
    expect(scanMarkdownConstructs('```\n<div>not real</div>\n| a | b |\n```')).toEqual([])
    expect(scanMarkdownConstructs('Use `<div>` tags and `| a |` pipes.')).toEqual([])
    // A "~" line is not a fence; HTML below it is still flagged.
    expect(scanMarkdownConstructs('~~strike~~\n<br/>')).toEqual(['html@L2'])
  })
})

describe('POO-450 U10 guard: full verdicts', () => {
  const PASS_CASES: Array<[string, string]> = [
    ['plain paragraph', 'Hello world.\n'],
    ['headings + emphasis', '# Title\n\nSome **bold** and _italic_ text.\n'],
    ['lists', '- one\n- two\n  - nested\n\n1. first\n2. second\n'],
    ['task list', '- [x] done\n- [ ] todo\n'],
    ['code fence', '```ts\nconst a = 1;\n```\n'],
    ['blockquote', '> quoted line\n'],
    ['link', 'See [docs](https://example.com) here.\n'],
    ['reference link (canonicalizes inline)', 'A [ref][1] link.\n\n[1]: https://example.com\n'],
    ['image', '![alt](https://example.com/a.png)\n'],
    ['mermaid fence', '```mermaid\ngraph TD; A-->B;\n```\n'],
    ['math block', '$$\nE=mc^2\n$$\n'],
    ['inline math', 'Value $x^2$ inline.\n'],
    ['setext heading (canonicalizes ATX)', 'Setext Title\n============\n\nBody.\n'],
    ['hard break', 'line one  \nline two\n'],
    ['strikethrough', '~~struck~~ text\n'],
    ['entities', 'AT&amp;T and &lt;tag&gt;\n'],
    ['autolink', 'Visit https://example.com now.\n'],
    ['hr', 'Above.\n\n---\n\nBelow.\n'],
    ['empty file', ''],
  ]

  for (const [name, source] of PASS_CASES) {
    it(`passes: ${name}`, () => {
      const verdict = runMarkdownGuard(source)
      expect(verdict.ok).toBe(true)
      expect(verdict.failure).toBeNull()
    })
  }

  const FAIL_CASES: Array<[string, string, 'construct' | 'unstable' | 'text-drift']> = [
    ['gfm table', '| a | b |\n| --- | --- |\n| 1 | 2 |\n', 'construct'],
    ['html table', '<table><tr><td>x</td></tr></table>\n', 'construct'],
    ['inline html', 'Hello <span style="color:red">red</span> world.\n', 'construct'],
    ['footnote', 'Text[^1]\n\n[^1]: note\n', 'construct'],
    ['frontmatter', '---\ntitle: hi\n---\n\nBody here.\n', 'construct'],
  ]

  for (const [name, source, check] of FAIL_CASES) {
    it(`fails on ${name} (before any write)`, () => {
      const verdict = runMarkdownGuard(source)
      expect(verdict.ok).toBe(false)
      expect(verdict.failure?.check).toBe(check)
      expect(verdict.normalized).toBe('')
    })
  }

  it('normalizes once and the normalized form is a fixed point (基线 = ser(parse(src)))', () => {
    const source = 'Setext Title\n============\n\nA [ref][1] link.\n\n[1]: https://example.com\n'
    const verdict = runMarkdownGuard(source)
    expect(verdict.ok).toBe(true)
    // The canonical form drops the trailing newline, turns setext into ATX
    // and inlines the reference link — exactly once.
    expect(verdict.normalized).not.toBe(source)
    expect(markdownRoundTrip(verdict.normalized)).toBe(verdict.normalized)
  })

  it('a silent parse loss trips text-drift even without a scan hit', () => {
    // Simulate: the source survives the scan but the first serialization
    // loses a word — the reconciliation must catch it. Build the scenario by
    // feeding mismatched sides to the pure comparator directly.
    expect(visibleTextMatches('Keep this word.', 'Keep  word.')).toBe(false)
    expect(visibleTextMatches('alpha beta', 'beta alpha')).toBe(true)
    expect(visibleTextMatches('a1b2', 'a1b2')).toBe(true)
  })
})

describe('POO-450 U10: per-file downgrade memory + helpers', () => {
  it('remembers a downgrade across the module table (该文件记住降级)', () => {
    expect(isMarkdownDowngraded('/tmp/a.md')).toBe(false)
    markMarkdownDowngraded('/tmp/a.md')
    expect(isMarkdownDowngraded('/tmp/a.md')).toBe(true)
    expect(isMarkdownDowngraded('/tmp/b.md')).toBe(false)
  })

  it('maps string offsets to 1-based source line/col', () => {
    expect(lineColFromOffset('abc', 0)).toEqual({ line: 1, col: 1 })
    expect(lineColFromOffset('abc', 2)).toEqual({ line: 1, col: 3 })
    expect(lineColFromOffset('one\ntwo\nthree', 4)).toEqual({ line: 2, col: 1 })
    expect(lineColFromOffset('one\ntwo\nthree', 6)).toEqual({ line: 2, col: 3 })
    // Out-of-range clamps to the end.
    expect(lineColFromOffset('one\ntwo', 99)).toEqual({ line: 2, col: 4 })
  })
})
