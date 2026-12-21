/**
 * POO-449 U7 — collectHeadings / activeHeadingIndex, isolated: the markdown
 * outline's pure DOM functions.
 *
 * - document order, h1..h6 levels, trimmed text;
 * - headings inside fenced/inline code blocks are IGNORED (the rendered DOM
 *   never makes them h1..h6 — the collection also guards against exotic
 *   host markup by skipping anything inside pre/code);
 * - empty headings are skipped;
 * - activeHeadingIndex marks the LAST heading whose top has passed the
 *   container's top edge (+ the 8px scroll margin), −1 before the first.
 *
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/components/browser/__tests__/markdown-outline.isolated.ts`
 */

import { afterEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') GlobalRegistrator.register()

import { activeHeadingIndex, collectHeadings, type MarkdownHeading } from '../markdown-outline'

/** A container mimicking the rendered markdown body. */
function buildDocumentHtml(): HTMLElement {
  const container = document.createElement('div')
  container.innerHTML = `
    <h1>总体说明</h1>
    <p>intro</p>
    <h2>安装</h2>
    <pre><code>## 这不是标题（代码块里的井号）</code></pre>
    <h3>依赖版本</h3>
    <p>use <code>## 内联代码</code> carefully</p>
    <h2>使用</h2>
    <h4></h4>
    <h4>   </h4>
    <h5>高级配置</h5>
    <h6>附录</h6>
  `
  document.body.appendChild(container)
  return container
}

afterEach(() => {
  document.body.innerHTML = ''
})

describe('collectHeadings (POO-449 U7)', () => {
  it('collects h1..h6 in document order with levels and trimmed text', () => {
    const headings = collectHeadings(buildDocumentHtml())
    expect(headings.map((heading) => heading.text)).toEqual([
      '总体说明',
      '安装',
      '依赖版本',
      '使用',
      '高级配置',
      '附录',
    ])
    expect(headings.map((heading) => heading.level)).toEqual([1, 2, 3, 2, 5, 6])
  })

  it('ignores fenced/inline code-block pseudo headings and empty headings', () => {
    const headings = collectHeadings(buildDocumentHtml())
    for (const heading of headings) {
      expect(heading.text).not.toContain('代码块')
      expect(heading.text).not.toContain('内联代码')
    }
    expect(headings.length).toBe(6)
    // The elements are the REAL heading nodes — scrollIntoView targets.
    expect(headings[0]!.el.tagName).toBe('H1')
  })

  it('returns [] for a container without headings and tolerates a detached root', () => {
    const empty = document.createElement('div')
    empty.innerHTML = '<p>只有正文</p>'
    expect(collectHeadings(empty)).toEqual([])
    expect(collectHeadings(null as unknown as HTMLElement)).toEqual([])
  })
})

describe('activeHeadingIndex (POO-449 U7)', () => {
  it('marks the LAST heading whose top has passed the container top edge', () => {
    const container = buildDocumentHtml()
    const headings: MarkdownHeading[] = collectHeadings(container)
    // happy-dom reports all rects at 0 — everything has 「passed」 the top
    // edge, so the last heading is active.
    expect(activeHeadingIndex(headings, container)).toBe(headings.length - 1)

    // Geometry stub: only the first three headings are above the edge line
    // (container top at 100, margins model a mid-document scroll).
    const tops = [40, 90, 150, 260, 400, 500]
    const realGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      const index = headings.findIndex((heading) => heading.el === this)
      const top = index >= 0 ? tops[index]! : 100
      return { top, bottom: top + 24, x: 0, y: top, left: 0, right: 300, width: 300, height: 24, toJSON: () => ({}) } as DOMRect
    } as typeof HTMLElement.prototype.getBoundingClientRect
    try {
      // Edge at 100 (+8 margin): 安装(90) passed, 依赖版本(150) not yet.
      expect(activeHeadingIndex(headings, container)).toBe(1)
      // Scroll on: 依赖版本(150) and 使用(260) passed too.
      tops[2] = 105
      tops[3] = 106
      expect(activeHeadingIndex(headings, container)).toBe(3)
      // Nothing passed yet → −1.
      for (const [index] of headings.entries()) tops[index] = 200 + index * 10
      expect(activeHeadingIndex(headings, container)).toBe(-1)
    } finally {
      HTMLElement.prototype.getBoundingClientRect = realGetBoundingClientRect
    }
  })
})
