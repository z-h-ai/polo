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
    })
  })

  it('classifies a home-relative path', () => {
    expect(classifyMarkdownLinkTarget('~/src/app.ts')).toEqual({
      kind: 'file',
      path: '~/src/app.ts',
      relativeToSession: false,
    })
  })

  it('classifies windows drive letters in both slash styles', () => {
    expect(classifyMarkdownLinkTarget('C:\\Users\\我\\文档\\需求 v2.docx')).toEqual({
      kind: 'file',
      path: 'C:\\Users\\我\\文档\\需求 v2.docx',
      relativeToSession: false,
    })
    expect(classifyMarkdownLinkTarget('C:/Users/Tester/Deck.pptx')).toEqual({
      kind: 'file',
      path: 'C:/Users/Tester/Deck.pptx',
      relativeToSession: false,
    })
    expect(classifyMarkdownLinkTarget('d:\\data\\file.cmd')).toEqual({
      kind: 'file',
      path: 'd:\\data\\file.cmd',
      relativeToSession: false,
    })
  })

  it('classifies a UNC path', () => {
    expect(classifyMarkdownLinkTarget('\\\\server\\share\\report.docx')).toEqual({
      kind: 'file',
      path: '\\\\server\\share\\report.docx',
      relativeToSession: false,
    })
  })

  it('marks ./ and ../ paths as session-relative and strips fragments', () => {
    expect(classifyMarkdownLinkTarget('./README.md')).toEqual({
      kind: 'file',
      path: './README.md',
      relativeToSession: true,
    })
    expect(classifyMarkdownLinkTarget('../downloads/assets/screenshot.png#thumb')).toEqual({
      kind: 'file',
      path: '../downloads/assets/screenshot.png',
      relativeToSession: true,
    })
  })

  it('POO-304 复查 P3: fragment stripping also drops the trailing whitespace it leaves behind', () => {
    expect(classifyMarkdownLinkTarget('</tmp/计划 #2.md>')).toEqual({
      kind: 'file',
      path: '/tmp/计划',
      relativeToSession: false,
    })
    expect(classifyMarkdownLinkTarget('/tmp/report.md#page=2')).toEqual({
      kind: 'file',
      path: '/tmp/report.md',
      relativeToSession: false,
    })
  })
})

describe('classifyMarkdownLinkTarget — ④ no scheme header', () => {
  it('treats bare names and relative paths as session-relative files', () => {
    expect(classifyMarkdownLinkTarget('docs/brief.docx')).toEqual({
      kind: 'file',
      path: 'docs/brief.docx',
      relativeToSession: true,
    })
    expect(classifyMarkdownLinkTarget('README.md')).toEqual({
      kind: 'file',
      path: 'README.md',
      relativeToSession: true,
    })
  })

  it('keeps inner whitespace (an unwrapped spaced target is still a file)', () => {
    expect(classifyMarkdownLinkTarget('/Users/me/文档/需求 v2.md')).toEqual({
      kind: 'file',
      path: '/Users/me/文档/需求 v2.md',
      relativeToSession: false,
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
