import { describe, it, expect, mock } from 'bun:test'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown'
import { classifyMarkdownLinkTarget, isOpenableMarkdownLinkText, resolveMarkdownLinkTarget } from '../link-target'
import { markdownUrlTransform } from '../url-transform'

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

describe('classifyMarkdownLinkTarget', () => {
  it('classifies absolute unix file paths as file', () => {
    expect(classifyMarkdownLinkTarget('/Users/balintorosz/.polo-ai/sessions/abc/image.jpg')).toBe('file')
  })

  it('classifies file URLs as file', () => {
    expect(classifyMarkdownLinkTarget('file:///Users/tester/report.xlsx')).toBe('file')
  })

  it('classifies https links as url', () => {
    expect(classifyMarkdownLinkTarget('https://example.com/image.jpg')).toBe('url')
  })

  it('classifies mailto links as url', () => {
    expect(classifyMarkdownLinkTarget('mailto:test@example.com')).toBe('url')
  })
})

describe('isOpenableMarkdownLinkText (POO-172 CITE-02, narrowed by POO-304 D1)', () => {
  it('accepts filesystem paths and URLs with an explicit scheme', () => {
    expect(isOpenableMarkdownLinkText('/Users/tester/report.pdf')).toBe(true)
    expect(isOpenableMarkdownLinkText('file:///Users/tester/report.pdf')).toBe(true)
    expect(isOpenableMarkdownLinkText('https://example.com/source')).toBe(true)
    expect(isOpenableMarkdownLinkText('mailto:test@example.com')).toBe(true)
  })

  it('accepts polo-file references (routed to the reference openers)', () => {
    expect(isOpenableMarkdownLinkText('polo-file://project/ast_1?v=2')).toBe(true)
  })

  it('rejects only `none` targets: empty, #anchors and dangerous schemes', () => {
    expect(isOpenableMarkdownLinkText('')).toBe(false)
    expect(isOpenableMarkdownLinkText('javascript:alert(1)')).toBe(false)
    expect(isOpenableMarkdownLinkText('data:text/html,<b>x</b>')).toBe(false)
    expect(isOpenableMarkdownLinkText('#anchor')).toBe(false)
  })

  it('POO-304 D1 (deliberate change): step-④ catch-all makes bare text and schemeless domains openable session-relative files', () => {
    // The old CITE-02 guard treated these as unopenable prose. The locked
    // POO-304 decision (D1: "按新分类，none 不可开", plus 需产品拍板点 4)
    // makes the classifier deterministic — any no-scheme target is a
    // session-relative file, so these now resolve (and a wrong guess ends in
    // the not-found tab, not an error).
    expect(isOpenableMarkdownLinkText('Source 1')).toBe(true)
    expect(isOpenableMarkdownLinkText('见来源 A')).toBe(true)
    expect(isOpenableMarkdownLinkText('example.com')).toBe(true)
  })
})

describe('Markdown empty-href anchors render as non-links (POO-172 CITE-02)', () => {
  function renderWithCallbacks(markdown: string): string {
    return renderToStaticMarkup(React.createElement(Markdown, { mode: 'minimal' }, markdown))
  }

  it('POO-304 D1 (deliberate change): a plain-text citation reference fallback renders as a href-less link anchor', () => {
    // Was: non-interactive <span> (CITE-02 heuristic). The deterministic
    // classifier resolves bare text as a session-relative file, so the
    // anchor stays keyboard-operable but carries NO DOM href and no
    // dangerous target — a wrong guess lands in the not-found tab (U2).
    const html = renderWithCallbacks('See [Source 1]() for details.')
    expect(html).toContain('<a')
    expect(html).not.toContain('href=')
    expect(html).toContain('role="link"')
    expect(html).toContain('tabindex="0"')
    expect(html).toContain('Source 1')
  })

  it('POO-304 D1 (deliberate change): a schemeless domain fallback renders as a href-less link anchor', () => {
    const html = renderWithCallbacks('Read [example.com]() next.')
    expect(html).toContain('<a')
    expect(html).not.toContain('href=')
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
