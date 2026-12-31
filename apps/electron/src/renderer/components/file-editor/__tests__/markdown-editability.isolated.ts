/**
 * POO-450 (U10) — markdown-editability.isolated: the WYSIWYG guard's
 * construction set. PASS = files the editing editor can store losslessly
 * (the guard's normalized form must be a round-trip FIXED POINT);
 * FAIL = constructs the editor's node set cannot represent (footnotes,
 * frontmatter, GFM tables — a pipe table flattens to `ab12`), each provable
 * BEFORE any write. POO-585 (plan §1-⑨): raw HTML is no longer a FAIL — the
 * rawHtmlBlock/rawHtmlInline nodes carry it losslessly (round-trip evidence
 * in tiptap-raw-html.isolated.tsx). Also: the per-file downgrade memory,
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
  scanPasteConstructs,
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
  it('flags footnotes, frontmatter and pipe tables outside code', () => {
    expect(scanMarkdownConstructs('Text[^1]\n\n[^1]: note')).toEqual(['footnote@L1', 'footnote@L3'])
    expect(scanMarkdownConstructs('---\ntitle: hi\n---\n\nBody.')).toContain('frontmatter@L1')
    expect(scanMarkdownConstructs('| a | b |\n| --- | --- |\n| 1 | 2 |')).toEqual([
      'table@L1',
      'table@L2',
      'table@L3',
    ])
  })

  it('POO-585 (plan §1-⑨): raw HTML is NO LONGER a construct hit — the rawHtml nodes carry it', () => {
    expect(scanMarkdownConstructs('<table><tr><td>x</td></tr></table>')).toEqual([])
    expect(scanMarkdownConstructs('Hello <span style="color:red">red</span> world.')).toEqual([])
    expect(scanMarkdownConstructs('before <!-- secret --> after')).toEqual([])
    expect(scanMarkdownConstructs('plain <div> text')).toEqual([])
    expect(scanMarkdownConstructs('<foo>bar</foo>')).toEqual([])
    expect(scanMarkdownConstructs('<!DOCTYPE html>')).toEqual([])
    expect(scanMarkdownConstructs('<script>window.__pwned=1</script>\n')).toEqual([])
    // Judgment per line: a table row with html inside still reports its table.
    expect(scanMarkdownConstructs('| a | <b>c</b> |')).toEqual(['table@L1'])
  })

  it('P2 review: ordinary generics and autolinks are NOT constructs (plain prose)', () => {
    expect(scanMarkdownConstructs('the map is Map<String, Int> here')).toEqual([])
    expect(scanMarkdownConstructs('see <https://example.com/docs> for details')).toEqual([])
    expect(scanMarkdownConstructs('List<Int> and Map<K,V> stay plain')).toEqual([])
    // An unpaired stray is prose.
    expect(scanMarkdownConstructs('a <foo> b')).toEqual([])
  })

  it('ignores lookalike constructs inside fenced and inline code', () => {
    expect(scanMarkdownConstructs('```\n<div>not real</div>\n| a | b |\n```')).toEqual([])
    expect(scanMarkdownConstructs('Use `<div>` tags and `| a |` pipes.')).toEqual([])
    // A "~" line is not a fence; the HTML below it is prose-level (and no
    // longer a construct hit at all — POO-585).
    expect(scanMarkdownConstructs('~~strike~~\n<br/>')).toEqual([])
  })
})

describe('POO-585 U5 guard: PASTE scan keeps html interception (the paste pipeline cannot carry it)', () => {
  it('raw HTML still downgrades a PASTE (block HTML would be silently dropped by parseSlice)', () => {
    expect(scanPasteConstructs('<table><tr><td>x</td></tr></table>')).toEqual(['html@L1'])
    expect(scanPasteConstructs('Hello <span style="color:red">red</span> world.')).toEqual(['html@L1'])
    expect(scanPasteConstructs('before <!-- secret --> after')).toEqual(['html@L1'])
    expect(scanPasteConstructs('<script>window.__pwned=1</script>')).toEqual(['html@L1'])
  })

  it('the P2 false-positive protections carry over — generics and autolinks paste clean', () => {
    expect(scanPasteConstructs('the map is Map<String, Int> here')).toEqual([])
    expect(scanPasteConstructs('see <https://example.com/docs> for details')).toEqual([])
    expect(scanPasteConstructs('a <foo> b')).toEqual([])
    // Paired arbitrary fragments and known tags still hit.
    expect(scanPasteConstructs('<foo>bar</foo>')).toEqual(['html@L1'])
  })

  it('footnote/table hits and html hits co-exist in the paste scan', () => {
    expect(scanPasteConstructs('| a | b |\n| --- | --- |\n| 1 | 2 |')).toEqual([
      'table@L1',
      'table@L2',
      'table@L3',
    ])
    expect(scanPasteConstructs('Use `<div>` tags only.')).toEqual([])
    // fenced html stays exempt on the paste path too
    expect(scanPasteConstructs('```\n<div>not real</div>\n```')).toEqual([])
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
    // POO-585 (plan §1-⑨): raw HTML passes — the rawHtml nodes round-trip it.
    ['html block', '<div class="box">hello</div>\n\nworld\n'],
    ['html table', '<table><tr><td>x</td></tr></table>\n'],
    ['inline html', 'Hello <span style="color:red">red</span> world.\n'],
    ['html comment', '<!-- a note -->\n'],
    ['inline html comment', 'before <!-- secret --> after\n'],
    ['script block (inert source node)', '<script>window.__pwned=1</script>\n'],
    ['html + markdown mixed', 'text\n\n<br/>\n\nmore\n'],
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
