/**
 * POO-304 U1 (D1) — the seven-step markdown link target classifier and the
 * `polo-file://` link builder/parser. These tests pin the conversation
 * file-link contract: order of the steps, the returned shapes, and the
 * boundary cases called out in the Plan (drive letters in both slash styles,
 * `file://`, session-relative paths, `#anchors`, unregistered schemes,
 * `polo-file://` without an id).
 */

import { describe, it, expect } from 'bun:test'
import {
  buildPoloFileLink,
  classifyMarkdownLinkTarget,
  decodeFileLinkTarget,
  parsePoloFileLink,
  resolveFileUrlPath,
} from '../markdown-link-target.ts'

describe('classifyMarkdownLinkTarget — ① polo-file://', () => {
  it('classifies a project-file link with a version', () => {
    expect(classifyMarkdownLinkTarget('polo-file://project/ast_123?v=2')).toEqual({
      kind: 'project-file',
      assetId: 'ast_123',
      version: '2',
    })
  })

  it('classifies a fact-entry link; ?v= may be absent', () => {
    expect(classifyMarkdownLinkTarget('polo-file://entry/e1?v=7')).toEqual({
      kind: 'fact-entry',
      entryId: 'e1',
      version: '7',
    })
    expect(classifyMarkdownLinkTarget('polo-file://entry/e1')).toEqual({
      kind: 'fact-entry',
      entryId: 'e1',
      version: null,
    })
  })

  it('is case-insensitive on the scheme and decodes percent-encoded ids', () => {
    expect(classifyMarkdownLinkTarget('POLO-FILE://project/%E9%9C%80%E6%B1%82id')).toEqual({
      kind: 'project-file',
      assetId: '需求id',
      version: null,
    })
  })

  it('renders a polo-file:// target without an id as none (never external)', () => {
    expect(classifyMarkdownLinkTarget('polo-file://project/').kind).toBe('none')
    expect(classifyMarkdownLinkTarget('polo-file://entry').kind).toBe('none')
    expect(classifyMarkdownLinkTarget('polo-file://').kind).toBe('none')
  })

  it('POO-304 复查 P2-2/P3: a `//`-less polo-file: form is caught by the guard — never external', () => {
    for (const target of ['polo-file:abc', 'polo-file:/project/x', 'POLO-FILE:entry/e1']) {
      expect(classifyMarkdownLinkTarget(target).kind).toBe('none')
    }
  })

  it('POO-304 复查 P3: an id that decodes to a path-like or traversal shape is rejected (none)', () => {
    // `..%2F..%2Fetc` decodes to `../../etc` — ids are single segments, and a
    // traversal shape must never reach a filesystem consumer.
    expect(classifyMarkdownLinkTarget('polo-file://project/..%2F..%2Fetc').kind).toBe('none')
    expect(parsePoloFileLink('polo-file://project/..%2F..%2Fetc')).toBeNull()
    expect(classifyMarkdownLinkTarget('polo-file://project/a/b').kind).toBe('none')
    expect(parsePoloFileLink('polo-file://entry/a/..')).toBeNull()
    // Normal encoded ids still round-trip.
    expect(parsePoloFileLink('polo-file://project/ast%5F1')).toEqual({
      kind: 'project-file',
      assetId: 'ast_1',
      version: null,
    })
  })
})

describe('classifyMarkdownLinkTarget — ② file://', () => {
  it('resolves a unix file URL to a local path', () => {
    expect(classifyMarkdownLinkTarget('file:///Users/tester/report.xlsx')).toEqual({
      kind: 'file',
      path: '/Users/tester/report.xlsx',
      relativeToSession: false,
    })
  })

  it('decodes percent-encoded file URLs and strips fragments', () => {
    expect(classifyMarkdownLinkTarget('file:///Users/tester/report%20final.pdf')).toEqual({
      kind: 'file',
      path: '/Users/tester/report final.pdf',
      relativeToSession: false,
    })
    expect(classifyMarkdownLinkTarget('file:///Users/tester/doc.md#page=2')).toEqual({
      kind: 'file',
      path: '/Users/tester/doc.md',
      relativeToSession: false,
    })
  })

  it('normalizes windows drive-letter file URLs (/C:/ → C:/)', () => {
    expect(classifyMarkdownLinkTarget('file:///C:/Users/Tester/Deck.pptx')).toEqual({
      kind: 'file',
      path: 'C:/Users/Tester/Deck.pptx',
      relativeToSession: false,
    })
  })
})

describe('classifyMarkdownLinkTarget — ③ path prefixes', () => {
  it('classifies an absolute unix path', () => {
    expect(classifyMarkdownLinkTarget('/Users/balintorosz/sessions/abc/image.jpg')).toEqual({
      kind: 'file',
      path: '/Users/balintorosz/sessions/abc/image.jpg',
      relativeToSession: false,
      raw: '/Users/balintorosz/sessions/abc/image.jpg',
    })
  })

  it('classifies a home-relative path', () => {
    expect(classifyMarkdownLinkTarget('~/src/app.ts')).toEqual({
      kind: 'file',
      path: '~/src/app.ts',
      relativeToSession: false,
      raw: '~/src/app.ts',
    })
  })

  it('classifies windows drive letters in both slash styles', () => {
    expect(classifyMarkdownLinkTarget('C:\\Users\\我\\文档\\需求 v2.docx')).toEqual({
      kind: 'file',
      path: 'C:\\Users\\我\\文档\\需求 v2.docx',
      relativeToSession: false,
      raw: 'C:\\Users\\我\\文档\\需求 v2.docx',
    })
    expect(classifyMarkdownLinkTarget('C:/Users/Tester/Deck.pptx')).toEqual({
      kind: 'file',
      path: 'C:/Users/Tester/Deck.pptx',
      relativeToSession: false,
      raw: 'C:/Users/Tester/Deck.pptx',
    })
    expect(classifyMarkdownLinkTarget('d:\\data\\file.cmd')).toEqual({
      kind: 'file',
      path: 'd:\\data\\file.cmd',
      relativeToSession: false,
      raw: 'd:\\data\\file.cmd',
    })
  })

  it('classifies a UNC path', () => {
    expect(classifyMarkdownLinkTarget('\\\\server\\share\\report.docx')).toEqual({
      kind: 'file',
      path: '\\\\server\\share\\report.docx',
      relativeToSession: false,
      raw: '\\\\server\\share\\report.docx',
    })
  })

  it('marks ./ and ../ paths as session-relative and strips fragments', () => {
    expect(classifyMarkdownLinkTarget('./README.md')).toEqual({
      kind: 'file',
      path: './README.md',
      relativeToSession: true,
      raw: './README.md',
    })
    expect(classifyMarkdownLinkTarget('../downloads/assets/screenshot.png#thumb')).toEqual({
      kind: 'file',
      path: '../downloads/assets/screenshot.png',
      relativeToSession: true,
      raw: '../downloads/assets/screenshot.png',
    })
  })

  it('POO-304 复查 P3: fragment stripping also drops the trailing whitespace it leaves behind', () => {
    expect(classifyMarkdownLinkTarget('</tmp/计划 #2.md>')).toEqual({
      kind: 'file',
      path: '/tmp/计划',
      relativeToSession: false,
      raw: '/tmp/计划',
    })
    expect(classifyMarkdownLinkTarget('/tmp/report.md#page=2')).toEqual({
      kind: 'file',
      path: '/tmp/report.md',
      relativeToSession: false,
      raw: '/tmp/report.md',
    })
  })
})

describe('classifyMarkdownLinkTarget — ④ no scheme header', () => {
  it('treats bare names and relative paths as session-relative files', () => {
    expect(classifyMarkdownLinkTarget('docs/brief.docx')).toEqual({
      kind: 'file',
      path: 'docs/brief.docx',
      relativeToSession: true,
      raw: 'docs/brief.docx',
    })
    expect(classifyMarkdownLinkTarget('README.md')).toEqual({
      kind: 'file',
      path: 'README.md',
      relativeToSession: true,
      raw: 'README.md',
    })
  })

  it('keeps inner whitespace (an unwrapped spaced target is still a file)', () => {
    expect(classifyMarkdownLinkTarget('/Users/me/文档/需求 v2.md')).toEqual({
      kind: 'file',
      path: '/Users/me/文档/需求 v2.md',
      relativeToSession: false,
      raw: '/Users/me/文档/需求 v2.md',
    })
  })
})

describe('classifyMarkdownLinkTarget — ⑤ http(s) and ⑥ other schemes', () => {
  it('classifies http/https as url', () => {
    expect(classifyMarkdownLinkTarget('https://example.com/image.jpg?a=1')).toEqual({
      kind: 'url',
      url: 'https://example.com/image.jpg?a=1',
    })
    expect(classifyMarkdownLinkTarget('http://example.com')).toEqual({
      kind: 'url',
      url: 'http://example.com',
    })
  })

  it('POO-304 复查修订 (2026-12-09): the external allowlist is CLOSED — only mailto:/tel: and poloai: stay external', () => {
    expect(classifyMarkdownLinkTarget('mailto:test@example.com')).toEqual({
      kind: 'external',
      url: 'mailto:test@example.com',
    })
    expect(classifyMarkdownLinkTarget('tel:+8613800000000')).toEqual({
      kind: 'external',
      url: 'tel:+8613800000000',
    })
    expect(classifyMarkdownLinkTarget('poloai://settings')).toEqual({
      kind: 'external',
      url: 'poloai://settings',
    })
  })

  it('renders UNREGISTERED schemes as none — plain text, never an external open (FP-05 口径)', () => {
    for (const target of ['foo:bar', 'obsidian://open?vault=mine', 'unknown-app://x']) {
      expect(classifyMarkdownLinkTarget(target)).toEqual({ kind: 'none' })
    }
  })

  it('routes poloai: deep links through external (unchanged deep-link behavior)', () => {
    expect(classifyMarkdownLinkTarget('poloai://settings')).toEqual({
      kind: 'external',
      url: 'poloai://settings',
    })
  })

  it('renders dangerous schemes as none (never clickable, never an error)', () => {
    expect(classifyMarkdownLinkTarget('javascript:alert(1)').kind).toBe('none')
    expect(classifyMarkdownLinkTarget('data:text/html,<b>x</b>').kind).toBe('none')
    expect(classifyMarkdownLinkTarget('vbscript:msgbox(1)').kind).toBe('none')
    expect(classifyMarkdownLinkTarget('blob:https://example.com/abc').kind).toBe('none')
  })
})

describe('classifyMarkdownLinkTarget — ⑦ anchors and unparsable input', () => {
  it('renders #anchors as none', () => {
    expect(classifyMarkdownLinkTarget('#锚点')).toEqual({ kind: 'none' })
    expect(classifyMarkdownLinkTarget('#section-2')).toEqual({ kind: 'none' })
  })

  it('trims whitespace and unwraps angle brackets before classifying', () => {
    expect(classifyMarkdownLinkTarget('  </Users/me/文档/需求 v2.md>  ')).toEqual({
      kind: 'file',
      path: '/Users/me/文档/需求 v2.md',
      relativeToSession: false,
      raw: '/Users/me/文档/需求 v2.md',
    })
    expect(classifyMarkdownLinkTarget('<https://example.com/a b>')).toEqual({
      kind: 'url',
      url: 'https://example.com/a b',
    })
    expect(classifyMarkdownLinkTarget('   ')).toEqual({ kind: 'none' })
  })

  it('does not mistake a drive letter for a scheme header', () => {
    // `C:` alone must reach step ③, not the scheme steps.
    expect(classifyMarkdownLinkTarget('C:\\x.md').kind).toBe('file')
  })
})

describe('buildPoloFileLink / parsePoloFileLink', () => {
  it('builds a project link with a numeric version', () => {
    expect(buildPoloFileLink('project-file', 'ast_1', 3)).toBe('polo-file://project/ast_1?v=3')
    expect(buildPoloFileLink('fact-entry', 'e_1', 12)).toBe('polo-file://entry/e_1?v=12')
  })

  it('omits the ?v= segment when the version is missing', () => {
    expect(buildPoloFileLink('project-file', 'ast_1')).toBe('polo-file://project/ast_1')
    expect(buildPoloFileLink('project-file', 'ast_1', null)).toBe('polo-file://project/ast_1')
  })

  it('encodes ids with encodeURIComponent plus ( ) ! * \'', () => {
    expect(buildPoloFileLink('project-file', 'id with space(v2)')).toBe(
      'polo-file://project/id%20with%20space%28v2%29'
    )
    expect(buildPoloFileLink('project-file', 'id!*_\'x')).toBe(
      'polo-file://project/id%21%2A_%27x'
    )
    expect(buildPoloFileLink('project-file', '需求编号')).toBe(
      'polo-file://project/%E9%9C%80%E6%B1%82%E7%BC%96%E5%8F%B7'
    )
  })

  it('round-trips through parsePoloFileLink', () => {
    const link = buildPoloFileLink('project-file', 'ast (1)!?', 4)
    expect(parsePoloFileLink(link)).toEqual({
      kind: 'project-file',
      assetId: 'ast (1)!?',
      version: '4',
    })
  })

  it('returns null for non-polo-file targets', () => {
    expect(parsePoloFileLink('https://example.com')).toBeNull()
    expect(parsePoloFileLink('/Users/x.md')).toBeNull()
    expect(parsePoloFileLink('polo-other://project/x')).toBeNull()
    expect(parsePoloFileLink('polo-file://project/')).toBeNull()
  })
})

describe('resolveFileUrlPath (moved from ui/link-target)', () => {
  it('returns null for non-file URLs', () => {
    expect(resolveFileUrlPath('https://example.com')).toBeNull()
    expect(resolveFileUrlPath('/Users/x.md')).toBeNull()
  })

  it('resolves file URLs with a hostname to UNC-style paths', () => {
    expect(resolveFileUrlPath('file://server/share/doc.md')).toBe('//server/share/doc.md')
  })
})

describe('decodeFileLinkTarget — POO-366 percent-decoding matrix', () => {
  it('decodes a Chinese file name in an absolute path', () => {
    expect(decodeFileLinkTarget('/Users/%E4%BC%9A%E8%AF%9D/md_1219_%E7%AD%96%E5%88%92.md')).toBe(
      '/Users/会话/md_1219_策划.md'
    )
  })

  it('decodes spaces (%20) back to literal spaces', () => {
    expect(decodeFileLinkTarget('/Users/me/%E6%96%87%E6%A1%A3/%E9%9C%80%E6%B1%82%20v2.md')).toBe(
      '/Users/me/文档/需求 v2.md'
    )
  })

  it('decodes a literal % once (%25 → %), never recursively', () => {
    expect(decodeFileLinkTarget('/tmp/50%25off.md')).toBe('/tmp/50%off.md')
    // `%25E7` → `%E7` (one pass), NOT `策` (two passes).
    expect(decodeFileLinkTarget('/tmp/%25E7%25AD%2596.md')).toBe('/tmp/%E7%AD%96.md')
  })

  it('decodes mixed Chinese/Latin names in nested subdirectories', () => {
    expect(decodeFileLinkTarget('/Users/me/docs/%E8%A7%84%E5%88%92%20v2/POO-366%20%E8%AE%A1%E5%88%92.md')).toBe(
      '/Users/me/docs/规划 v2/POO-366 计划.md'
    )
  })

  it('decodes Windows drive paths whose backslashes arrive encoded (%5C)', () => {
    expect(decodeFileLinkTarget('C:%5CUsers%5C%E6%88%91%5C%E6%96%87%E6%A1%A3%5C%E9%9C%80%E6%B1%82%20v2.docx')).toBe(
      'C:\\Users\\我\\文档\\需求 v2.docx'
    )
  })

  it('decodes per segment: a backslash separator survives, an illegal % sequence stays raw in ITS segment only', () => {
    // `100%.md` has an illegal `%` sequence — the segment keeps its raw text
    // while the sibling segments still decode.
    expect(decodeFileLinkTarget('/tmp/%E4%BC%9A%E8%AF%9D/100%.md')).toBe('/tmp/会话/100%.md')
    expect(decodeFileLinkTarget('/tmp/a%ZZ b/%E7%AD%96%E5%88%92.md')).toBe('/tmp/a%ZZ b/策划.md')
    // A dangling `%` at the end of the string is illegal too.
    expect(decodeFileLinkTarget('/tmp/report%.md')).toBe('/tmp/report%.md')
    expect(decodeFileLinkTarget('/tmp/a%2.md')).toBe('/tmp/a%2.md')
  })

  it('passes an already-decoded string through unchanged (no second decode)', () => {
    expect(decodeFileLinkTarget('/Users/会话/md_1219_策划.md')).toBe('/Users/会话/md_1219_策划.md')
    expect(decodeFileLinkTarget('/Users/me/docs/规划 v2/POO-366 计划.md')).toBe(
      '/Users/me/docs/规划 v2/POO-366 计划.md'
    )
    // `+` is a literal plus in a path (decodeURIComponent never maps it to a space).
    expect(decodeFileLinkTarget('/tmp/a+b.md')).toBe('/tmp/a+b.md')
  })

  it('decodes ONE pass only: a name whose text really contains %XX decodes once and stops', () => {
    // One pass: `%2520` → `%20` (the literal text), never a space.
    expect(decodeFileLinkTarget('/tmp/a%2520b.md')).toBe('/tmp/a%20b.md')
    // A name that really contains `%20` text is itself a legal sequence, so a
    // single decode DOES turn it into a space — the main process recovers that
    // disk spelling via its raw-spelling retry (POO-366 DEC-03), not by
    // re-decoding here.
    expect(decodeFileLinkTarget('/tmp/a%20b.md')).toBe('/tmp/a b.md')
  })

  it('preserves empty segments and separator style (UNC, trailing slash)', () => {
    expect(decodeFileLinkTarget('\\\\server%5Cshare%5C%E6%8A%A5%E5%91%8A.docx')).toBe(
      '\\\\server\\share\\报告.docx'
    )
    expect(decodeFileLinkTarget('/tmp/%E7%AD%96%E5%88%92/')).toBe('/tmp/策划/')
    expect(decodeFileLinkTarget('')).toBe('')
  })
})

describe('classifyMarkdownLinkTarget — POO-366 steps ③④ decode percent-encoded targets', () => {
  it('step ③ decodes a Chinese/space absolute path (DEC-01)', () => {
    expect(
      classifyMarkdownLinkTarget('/Users/%E4%BC%9A%E8%AF%9D/data/md_1219_%E7%AD%96%E5%88%92.md')
    ).toEqual({
      kind: 'file',
      path: '/Users/会话/data/md_1219_策划.md',
      relativeToSession: false,
      raw: '/Users/%E4%BC%9A%E8%AF%9D/data/md_1219_%E7%AD%96%E5%88%92.md',
    })
    expect(classifyMarkdownLinkTarget('/Users/me/%E6%96%87%E6%A1%A3/%E9%9C%80%E6%B1%82%20v2.md')).toEqual({
      kind: 'file',
      path: '/Users/me/文档/需求 v2.md',
      relativeToSession: false,
      raw: '/Users/me/%E6%96%87%E6%A1%A3/%E9%9C%80%E6%B1%82%20v2.md',
    })
  })

  it('step ③ decodes a `~/` home path (DEC-01); raw drive paths keep working', () => {
    expect(classifyMarkdownLinkTarget('~/Docs/%E9%9C%80%E6%B1%82%20v2.md')).toEqual({
      kind: 'file',
      path: '~/Docs/需求 v2.md',
      relativeToSession: false,
      raw: '~/Docs/%E9%9C%80%E6%B1%82%20v2.md',
    })
    // A RAW Windows drive path (both slash styles) is untouched by the decode —
    // the existing contract holds.
    expect(classifyMarkdownLinkTarget('C:\\Users\\我\\文档\\需求 v2.docx')).toEqual({
      kind: 'file',
      path: 'C:\\Users\\我\\文档\\需求 v2.docx',
      relativeToSession: false,
      raw: 'C:\\Users\\我\\文档\\需求 v2.docx',
    })
  })

  it('POO-366 known boundary: an ENCODED Windows drive href (C:%5C…) still hits the scheme branch (none)', () => {
    // react-markdown encodes `\` as `%5C`, so the raw spelling `C:%5CUsers…`
    // matches SCHEME_RE before step ③'s drive detection runs. The Plan decodes
    // at steps ③④ RETURNS only (step matching stays on the raw spelling), so
    // this stays plain text — pinned here as the documented boundary, not a
    // regression (it behaved the same before the card).
    expect(classifyMarkdownLinkTarget('C:%5CUsers%5C%E6%88%91%5C%E6%96%87%E6%A1%A3%5C%E9%9C%80%E6%B1%82%20v2.docx').kind).toBe('none')
  })

  it('step ④ decodes a schemeless session-relative path (DEC-02)', () => {
    expect(classifyMarkdownLinkTarget('data/md_1219_%E7%AD%96%E5%88%92.md')).toEqual({
      kind: 'file',
      path: 'data/md_1219_策划.md',
      relativeToSession: true,
      raw: 'data/md_1219_%E7%AD%96%E5%88%92.md',
    })
    expect(classifyMarkdownLinkTarget('%E7%AD%96%E5%88%92.md')).toEqual({
      kind: 'file',
      path: '策划.md',
      relativeToSession: true,
      raw: '%E7%AD%96%E5%88%92.md',
    })
  })

  it('steps ③④ decode a literal % once and never twice (%25, DEC-03/06)', () => {
    expect(classifyMarkdownLinkTarget('/tmp/50%25off.md')).toEqual({
      kind: 'file',
      path: '/tmp/50%off.md',
      relativeToSession: false,
      raw: '/tmp/50%25off.md',
    })
    // `%2520` → `%20` (one pass), NOT a space (two passes).
    expect(classifyMarkdownLinkTarget('/tmp/a%2520b.md')).toEqual({
      kind: 'file',
      path: '/tmp/a%20b.md',
      relativeToSession: false,
      raw: '/tmp/a%2520b.md',
    })
  })

  it('steps ③④ keep an illegal % sequence as-is (DEC-06)', () => {
    expect(classifyMarkdownLinkTarget('/tmp/%E4%BC%9A%E8%AF%9D/100%.md')).toEqual({
      kind: 'file',
      path: '/tmp/会话/100%.md',
      relativeToSession: false,
      raw: '/tmp/%E4%BC%9A%E8%AF%9D/100%.md',
    })
    expect(classifyMarkdownLinkTarget('100%.md')).toEqual({
      kind: 'file',
      path: '100%.md',
      relativeToSession: true,
      raw: '100%.md',
    })
  })

  it('step ③ cuts the fragment on the RAW spelling — an encoded %23 is a name character, not a fragment', () => {
    expect(classifyMarkdownLinkTarget('/tmp/%E7%AD%96%E5%88%92.md#page=2')).toEqual({
      kind: 'file',
      path: '/tmp/策划.md',
      relativeToSession: false,
      raw: '/tmp/%E7%AD%96%E5%88%92.md',
    })
    expect(classifyMarkdownLinkTarget('/tmp/a%23b.md')).toEqual({
      kind: 'file',
      path: '/tmp/a#b.md',
      relativeToSession: false,
      raw: '/tmp/a%23b.md',
    })
  })

  it('steps ①② stay single-decode — polo-file:// and file:// regress nothing (DEC-04)', () => {
    // ① polo-file:// keeps its existing one-shot id decode.
    expect(classifyMarkdownLinkTarget('polo-file://project/%E9%9C%80%E6%B1%82id')).toEqual({
      kind: 'project-file',
      assetId: '需求id',
      version: null,
    })
    // ② file:// keeps its existing one-shot pathname decode: `%2520` → `%20`.
    expect(classifyMarkdownLinkTarget('file:///tmp/a%2520b.md')).toEqual({
      kind: 'file',
      path: '/tmp/a%20b.md',
      relativeToSession: false,
    })
    expect(classifyMarkdownLinkTarget('file:///tmp/%E7%AD%96%E5%88%92.md')).toEqual({
      kind: 'file',
      path: '/tmp/策划.md',
      relativeToSession: false,
    })
  })

  it('POO-366: steps ③④ carry `raw` (the undecoded spelling); steps ①② do not', () => {
    // ③ — `raw` is the fragment-stripped UNDECODED spelling the decode ran on.
    const step3 = classifyMarkdownLinkTarget('/Users/%E4%BC%9A%E8%AF%9D/data/md_1219_%E7%AD%96%E5%88%92.md')
    expect(step3.kind).toBe('file')
    if (step3.kind === 'file') {
      expect(step3.path).toBe('/Users/会话/data/md_1219_策划.md')
      expect(step3.raw).toBe('/Users/%E4%BC%9A%E8%AF%9D/data/md_1219_%E7%AD%96%E5%88%92.md')
    }
    // ④ — same contract on the session-relative branch.
    const step4 = classifyMarkdownLinkTarget('data/md_1219_%E7%AD%96%E5%88%92.md')
    expect(step4.kind).toBe('file')
    if (step4.kind === 'file') {
      expect(step4.path).toBe('data/md_1219_策划.md')
      expect(step4.raw).toBe('data/md_1219_%E7%AD%96%E5%88%92.md')
    }
    // The fragment cut precedes `raw` — the fragment is display metadata and
    // never part of either spelling.
    const fragmented = classifyMarkdownLinkTarget('/tmp/%E7%AD%96%E5%88%92.md#page=2')
    expect(fragmented.kind).toBe('file')
    if (fragmented.kind === 'file') {
      expect(fragmented.path).toBe('/tmp/策划.md')
      expect(fragmented.raw).toBe('/tmp/%E7%AD%96%E5%88%92.md')
    }
    // An illegal % sequence: `raw` keeps the original segment text.
    const illegal = classifyMarkdownLinkTarget('/tmp/%E4%BC%9A%E8%AF%9D/100%.md')
    expect(illegal.kind).toBe('file')
    if (illegal.kind === 'file') {
      expect(illegal.path).toBe('/tmp/会话/100%.md')
      expect(illegal.raw).toBe('/tmp/%E4%BC%9A%E8%AF%9D/100%.md')
    }
    // ① polo-file:// decodes by its own contract — no `raw` rides.
    const polo = classifyMarkdownLinkTarget('polo-file://project/ast%5F1')
    expect('raw' in polo).toBe(false)
    // ② file:// likewise.
    const fileUrl = classifyMarkdownLinkTarget('file:///tmp/a%2520b.md')
    expect('raw' in fileUrl).toBe(false)
  })
})
