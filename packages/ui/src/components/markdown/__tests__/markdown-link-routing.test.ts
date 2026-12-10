import { describe, it, expect, mock } from 'bun:test'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown'
import { resolveMarkdownLinkTarget } from '../link-target'
import { markdownUrlTransform } from '../url-transform'
import { preprocessLinks } from '../linkify'

// The full Markdown tree pulls pdf.js via Vite's `?url` suffix, which bun
// cannot resolve — stub the viewer modules before importing the component.
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: 'data:application/pdf' }))
mock.module('react-pdf', () => ({
  Document: () => null,
  Page: () => null,
  pdfjs: { GlobalWorkerOptions: { workerSrc: '' } },
}))
const { Markdown } = await import('../Markdown')

describe('resolveMarkdownLinkTarget', () => {
  it('resolves absolute unix file paths as file targets', () => {
    expect(resolveMarkdownLinkTarget('/Users/balintorosz/.polo-ai/sessions/abc/image.jpg')).toEqual({
      kind: 'file',
      path: '/Users/balintorosz/.polo-ai/sessions/abc/image.jpg',
    })
  })

  it('resolves parent-relative file paths as file targets', () => {
    expect(resolveMarkdownLinkTarget('../downloads/assets/screenshot.png')).toEqual({
      kind: 'file',
      path: '../downloads/assets/screenshot.png',
    })
  })

  it('resolves repo-relative file paths as file targets', () => {
    expect(resolveMarkdownLinkTarget('apps/electron/resources/docs/browser-tools.md')).toEqual({
      kind: 'file',
      path: 'apps/electron/resources/docs/browser-tools.md',
    })
  })

  it('resolves unix file URLs as file targets', () => {
    expect(resolveMarkdownLinkTarget('file:///Users/tester/report.xlsx')).toEqual({
      kind: 'file',
      path: '/Users/tester/report.xlsx',
    })
  })

  it('decodes percent-encoded unix file URLs', () => {
    expect(resolveMarkdownLinkTarget('file:///Users/tester/report%20final.pdf')).toEqual({
      kind: 'file',
      path: '/Users/tester/report final.pdf',
    })
  })

  it('normalizes windows drive-letter file URLs to local paths', () => {
    expect(resolveMarkdownLinkTarget('file:///C:/Users/Tester/Deck.pptx')).toEqual({
      kind: 'file',
      path: 'C:/Users/Tester/Deck.pptx',
    })
  })

  it('resolves https links as url targets', () => {
    expect(resolveMarkdownLinkTarget('https://example.com/image.jpg')).toEqual({
      kind: 'url',
      url: 'https://example.com/image.jpg',
    })
  })

  it('resolves mailto links as url targets', () => {
    expect(resolveMarkdownLinkTarget('mailto:test@example.com')).toEqual({
      kind: 'url',
      url: 'mailto:test@example.com',
    })
  })
})

describe('markdownUrlTransform', () => {
  it('preserves dangerous anchor hrefs for custom click routing', () => {
    const anchorNode = { tagName: 'a' }
    expect(markdownUrlTransform('file:///tmp/test.md', 'href', anchorNode as never)).toBe('file:///tmp/test.md')
    expect(markdownUrlTransform('javascript:alert(1)', 'href', anchorNode as never)).toBe('javascript:alert(1)')
  })

  it('still sanitizes dangerous non-anchor URL attributes', () => {
    const imageNode = { tagName: 'img' }
    expect(markdownUrlTransform('javascript:alert(1)', 'src', imageNode as never)).toBe('')
  })

  it('keeps safe anchor hrefs unchanged', () => {
    const anchorNode = { tagName: 'a' }
    expect(markdownUrlTransform('https://example.com', 'href', anchorNode as never)).toBe('https://example.com')
  })
})

describe('ReactMarkdown anchor rendering with markdownUrlTransform', () => {
  function render(markdown: string): string {
    return renderToStaticMarkup(React.createElement(ReactMarkdown, {
      urlTransform: markdownUrlTransform,
      components: {
        a: ({ href, children }) => React.createElement('a', {
          href: href ? defaultUrlTransform(href) || undefined : undefined,
          'data-raw-href': href,
        }, children),
      },
      children: markdown,
    }))
  }

  it('lets file links reach the custom anchor while keeping the DOM href sanitized', () => {
    const html = render('[report](file:///Users/tester/report.pdf)')
    expect(html).toContain('data-raw-href="file:///Users/tester/report.pdf"')
    expect(html).not.toContain('<a href="file:///Users/tester/report.pdf"')
  })

  it('lets javascript links reach the custom anchor while keeping the DOM href sanitized', () => {
    const html = render('[boom](javascript:alert(1))')
    expect(html).toContain('data-raw-href="javascript:alert(1)"')
    expect(html).not.toContain('<a href="javascript:alert')
  })

  it('keeps safe web links in the DOM href for normal browser affordances', () => {
    const html = render('[site](https://example.com/path)')
    expect(html).toContain('href="https://example.com/path"')
  })
})

describe('bare-text linkify regressions (POO-304 U1 修复批)', () => {
  function renderWithCallbacks(markdown: string): string {
    return renderToStaticMarkup(React.createElement(Markdown, { mode: 'minimal' }, markdown))
  }

  it('复查 P1-1: inline HTML closing tags are NEVER rewritten into file links (regression: </strong>)', () => {
    // Pre-fix: `<strong>重要</strong> 普通文本` linkified `</strong>` into a
    // /strong file link and swallowed the following prose into the tag.
    const html = renderWithCallbacks('<strong>重要</strong> 普通文本')
    expect(html).toContain('重要</strong>')
    expect(html).toContain('普通文本')
    expect(html).not.toContain('[/strong]')
    expect(html).not.toContain('href="/strong"')
  })

  for (const tag of ['</details>', '</summary>', '</a>', '</p>', '</sub>']) {
    it(`复查 P1-1: the closing tag ${tag} is protected markup, never a file link`, () => {
      const input = `正文 ${tag} 后续内容`
      expect(preprocessLinks(input)).toBe(input)
    })
  }

  it('复查 P1-1: an unpaired closing tag does not break the following prose', () => {
    // The tag itself stays markup; a REAL path next to it still linkifies.
    expect(preprocessLinks('见 </details> 说明与 /tmp/report.md'))
      .toBe('见 </details> 说明与 [/tmp/report.md](/tmp/report.md)')
    const html = renderWithCallbacks('见 </details> 说明与 /tmp/report.md')
    expect(html).toContain('说明与')
    expect(html).toContain('/tmp/report.md')
    expect(html).not.toContain('[/details](')
  })

  it('复查 P1-2: a titled link is handed to CommonMark untouched (no rewrite)', () => {
    // Pre-fix the rewrite folded the title into the target, `new URL` threw,
    // and the link died as a <span>. The source passes through unchanged and
    // CommonMark parses it natively.
    const input = '[文档](https://example.com "标题")'
    expect(preprocessLinks(input)).toBe(input)
    const html = renderWithCallbacks(input)
    expect(html).toContain('href="https://example.com"')
    expect(html).toContain('文档')
  })

  it('复查 P1-2: a titled IMAGE is handed to CommonMark untouched (no rewrite)', () => {
    expect(preprocessLinks('![图](/tmp/pic v2.png "图题")')).toBe('![图](/tmp/pic v2.png "图题")')
  })

  it('复查修订: a bare path stops at CJK sentence punctuation (，不吞后半句)', () => {
    expect(preprocessLinks('已保存到 /tmp/需求.md，请查看。'))
      .toBe('已保存到 [/tmp/需求.md](/tmp/需求.md)，请查看。')
  })

  it('复查 P2-1: a full-width ）comes off the target (（见 /tmp/a.sh）)', () => {
    expect(preprocessLinks('（见 /tmp/a.sh）')).toContain('[/tmp/a.sh](/tmp/a.sh)')
  })

  it('复查修订: a www. address stops at the CJK full stop 。', () => {
    const html = renderWithCallbacks('见 www.example.com。请查看')
    expect(html).toContain('href="https://www.example.com"')
    expect(html).toContain('请查看')
    expect(html).not.toContain('href="https://www.example.com。')
  })

  it('复查 P3⑥: WWW.EXAMPLE.COM、**www.example.com**、（www.example.com）识别恢复', () => {
    const upper = renderWithCallbacks('访问 WWW.EXAMPLE.COM 获取')
    expect(upper).toContain('href="https://WWW.EXAMPLE.COM"')
    const bold = renderWithCallbacks('见 **www.example.com** 说明')
    expect(bold).toContain('href="https://www.example.com"')
    expect(bold).not.toContain('href="https://www.example.com**"')
    const full = renderWithCallbacks('（www.example.com）')
    expect(full).toContain('href="https://www.example.com"')
  })
})

describe('Markdown empty-href anchors render as plain text (POO-172 CITE-02; 复查裁决 2026-12-09)', () => {
  function renderWithCallbacks(markdown: string): string {
    return renderToStaticMarkup(React.createElement(Markdown, { mode: 'minimal' }, markdown))
  }

  it('复查裁决 (2026-12-09): a plain-text citation reference renders as PLAIN TEXT again (POO-172/CITE-02)', () => {
    // The U1 interim resolved bare anchor text as a session-relative FILE
    // (a fake link with reveal/copy context menu). The locked revision
    // restores POO-172: an empty-href anchor may only stand in for a
    // genuinely openable web target — no file-link fallback from bare text.
    const html = renderWithCallbacks('See [Source 1]() for details.')
    expect(html).not.toContain('<a')
    expect(html).not.toContain('role="link"')
    expect(html).not.toContain('data-state="closed"')
    expect(html).toContain('Source 1')
  })

  it('复查裁决 (2026-12-09): a schemeless domain fallback renders as plain text', () => {
    const html = renderWithCallbacks('Read [example.com]() next.')
    expect(html).not.toContain('<a')
    expect(html).toContain('example.com')
  })

  it('renders #anchor and dangerous-scheme targets as plain text (FP-05)', () => {
    const anchorHtml = renderWithCallbacks('Jump to [top](#top).')
    expect(anchorHtml).not.toContain('<a')
    const jsHtml = renderWithCallbacks('[boom](javascript:alert(1))')
    expect(jsHtml).not.toContain('<a')
    expect(jsHtml).toContain('boom')
  })

  it('keeps an anchor-text URL fallback clickable without a DOM href', () => {
    const html = renderWithCallbacks('Read [https://example.com/source]() next.')
    expect(html).toContain('<a')
    // R1 fix (CITE-FALLBACK-KEYBOARD): the href-less fallback anchor gets real
    // link semantics so keyboard users can focus and activate it.
    expect(html).toContain('tabindex="0"')
    expect(html).toContain('role="link"')
  })

  it('keeps normal markdown links clickable', () => {
    const html = renderWithCallbacks('Read [site](https://example.com/path) next.')
    expect(html).toContain('href="https://example.com/path"')
    // A real link keeps its native focus/activation behavior — no manual
    // tabindex/role injection.
    expect(html).not.toContain('tabindex=')
    expect(html).not.toContain('role="link"')
  })
})
