/**
 * UEV-08/09 — Markdown outline (U7) and code/text copy (U4+U8) on
 * fixtures/outline-notes.md and fixtures/sample-code.ts, REAL input:
 *
 * UEV-08: 大纲笔记.md shows the outline toggle (the document HAS headings);
 * the panel lists the H1/H2/H3 entries in document order with per-level
 * depth; a REAL click on an entry lands the target heading INSIDE the scroll
 * container's visible area (复查口径修正 P1-2 ④: the fixture document is
 * SHORT — the last heading cannot scroll to the container top because there
 * is no content below it, so the honest reachable contract is「进入可视区」,
 * measured against the heading's nearest scrollable ancestor — NOT the pane
 * root, whose 48px header used to skew the math). 复查弱点段: the click also
 * must PROVE it scrolled — scrollTop is snapshotted before the click and the
 * run fails unless it strictly increased (the fixture overflows the scroller
 * of the fixed 900px window, so reaching the last heading has to move it).
 *
 * UEV-09: 示例代码.ts shows the unified copy button (code-preview-copy, the
 * shared CopyButton); a REAL click copies the FULL file text into the REAL
 * clipboard (read back through navigator.clipboard) and surfaces the REAL
 * success signal (复查口径修正 P1-2 ④: CopyButton has NO overlay-header-copied
 * testid — its aria-live span flips to the localized 「已复制」 and the
 * button title follows).
 *
 * Run: POO449_SCENARIOS=UEV-08 bun apps/electron/e2e/poo449-pane-view/run.mjs
 */
import { readFileSync } from 'node:fs'
import type { Scenario } from './types'
import {
  FIXTURE_MD,
  FIXTURE_TS,
  clickVisibleReal,
  domCount,
  domText,
  openFileTab,
  paneProbe,
  waitFor,
} from './helpers'

type Ctx = Parameters<Scenario['run']>[0]

/** The markdown scroller's scrollTop, discovered the same way the in-view
 * assertion walks it: the target (last) heading's nearest scrollable
 * ancestor. Null = the walk found no scroller (the check records it). */
const scrollerScrollTop = (ctx: Ctx) =>
  ctx.js<number | null>(`(() => {
    const pane = document.querySelector('[data-testid="file-preview-pane"]')
    const headings = Array.from(pane?.querySelectorAll('h1, h2, h3, h4, h5, h6') ?? [])
    const target = headings[headings.length - 1]
    if (!target) return null
    let scroller = target.parentElement
    while (scroller && scroller !== document.body) {
      const cs = getComputedStyle(scroller)
      if (/(auto|scroll)/.test(cs.overflowY)) break
      scroller = scroller.parentElement
    }
    if (!scroller || scroller === document.body) return null
    return scroller.scrollTop
  })()`)

export const MARKDOWN_OUTLINE: Scenario = {
  id: 'UEV-08',
  title: 'Markdown 大纲：面板列各级标题，点击滚到容器顶（rect 断言）',
  unit: 'U7',
  status: 'implemented',
  async run(ctx) {
    const path = `${ctx.workspace}/fixtures/${FIXTURE_MD}`
    await openFileTab(ctx, path)
    await ctx.until(async () => (await paneProbe(ctx)).contentFile)
    await waitFor(ctx, '[data-testid="file-preview-pane"]')
    // The fixture has headings → the toggle exists.
    await waitFor(ctx, '[data-testid="markdown-outline-toggle"]')
    ctx.check('UEV-08 步骤：真实点击大纲开关', await clickVisibleReal(ctx, '[data-testid="markdown-outline-toggle"]'), null)
    await waitFor(ctx, '[data-testid="markdown-outline"]')
    // outline-notes.md carries H1 ×1, H2 ×4, H3 ×3 (make-fixtures.py).
    const items = await domCount(ctx, '[data-testid^="markdown-outline-item-"]')
    ctx.check('UEV-08：大纲列出 8 条标题', items === 8, { items })
    await ctx.capture('UEV-08-outline-open')

    // Click the LAST entry (「park」 H2) — the reachable contract (short
    // document): the target heading must END UP fully inside the scroll
    // container's visible area. REAL rect math against the heading's nearest
    // scrollable ancestor (the markdown scroller), NOT the pane root.
    // 复查弱点段: a pre-click scrollTop snapshot + a strict「it moved」check —
    // the in-view assertion alone would pass even on a click that never
    // scrolled (a short document with the heading already visible). The
    // fixture overflows the fixed 900px window's scroller, so jumping to the
    // last heading MUST change scrollTop from the fresh-open 0.
    const scrollTopBefore = await scrollerScrollTop(ctx)
    ctx.check('UEV-08 步骤：真实点击最后一条大纲项', await clickVisibleReal(ctx, '[data-testid^="markdown-outline-item-"]:last-of-type'), null)
    await new Promise(r => setTimeout(r, 900))
    const scrollTopAfter = await scrollerScrollTop(ctx)
    ctx.check(
      'UEV-08：点击前 scrollTop 快照有变化（大纲跳转真实滚动了容器）',
      Boolean(scrollTopBefore !== null && scrollTopAfter !== null && scrollTopAfter > scrollTopBefore),
      { scrollTopBefore, scrollTopAfter },
    )
    const inView = await ctx.js<{
      containerTop: number; containerBottom: number
      headingTop: number; headingBottom: number; headingText: string
    } | null>(`(() => {
      const pane = document.querySelector('[data-testid="file-preview-pane"]')
      const headings = Array.from(pane?.querySelectorAll('h1, h2, h3, h4, h5, h6') ?? [])
      const target = headings[headings.length - 1]
      if (!target) return null
      let scroller = target.parentElement
      while (scroller && scroller !== document.body) {
        const cs = getComputedStyle(scroller)
        if (/(auto|scroll)/.test(cs.overflowY)) break
        scroller = scroller.parentElement
      }
      if (!scroller || scroller === document.body) return null
      const c = scroller.getBoundingClientRect()
      const h = target.getBoundingClientRect()
      return {
        containerTop: Math.round(c.top),
        containerBottom: Math.round(c.bottom),
        headingTop: Math.round(h.top),
        headingBottom: Math.round(h.bottom),
        headingText: (target.textContent ?? '').trim().slice(0, 40),
      }
    })()`)
    ctx.check(
      'UEV-08：点击后目标标题进入滚动容器可视区（完整可见，±12px 容差）',
      Boolean(inView && inView.headingTop >= inView.containerTop - 12 && inView.headingBottom <= inView.containerBottom + 12),
      inView,
    )
    await ctx.capture('UEV-08-after-click')
  },
}

export const CODE_COPY: Scenario = {
  id: 'UEV-09',
  title: '代码复制：真实剪贴板等于全文 + 「已复制」可见反馈',
  unit: 'U8',
  status: 'implemented',
  async run(ctx) {
    const path = `${ctx.workspace}/fixtures/${FIXTURE_TS}`
    await openFileTab(ctx, path)
    await ctx.until(async () => (await paneProbe(ctx)).contentFile)
    await waitFor(ctx, '[data-testid="code-preview-copy"]')
    const expected = readFileSync(path, 'utf8')

    await ctx.capture('UEV-09-before-copy')
    ctx.check('UEV-09 步骤：真实点击复制按钮', await clickVisibleReal(ctx, '[data-testid="code-preview-copy"]'), null)

    // 复查口径修正（P1-2 ④）: the code viewer's copy rides the SHARED
    // CopyButton — there is no overlay-header-copied testid here. The REAL
    // success signal: the button's aria-live span flips to the localized
    // 「已复制」(visible) and the button title follows.
    const copyFeedback = () => ctx.js<{ found: boolean; expected: string; spanText: string | null; spanVisible: boolean; title: string | null } | null>(`(() => {
      const btn = document.querySelector('[data-testid="code-preview-copy"]')
      if (!btn) return null
      const span = btn.parentElement?.querySelector('span[aria-live="polite"]') ?? null
      const cs = span ? getComputedStyle(span) : null
      return {
        found: true,
        expected: window.__harness.t('common.copied'),
        spanText: span?.textContent ?? null,
        spanVisible: Boolean(cs && cs.opacity === '1' && cs.width !== '0px'),
        title: btn.getAttribute('title'),
      }
    })()`)
    await ctx.until(async () => {
      const fb = await copyFeedback()
      return Boolean(fb && fb.found && fb.spanVisible && fb.spanText === fb.expected)
    }, 8000)
    const feedback = await copyFeedback()
    ctx.check(
      'UEV-09：出现「已复制」反馈（CopyButton aria-live 翻转可见）',
      Boolean(feedback && feedback.spanVisible && feedback.spanText === feedback.expected),
      feedback,
    )

    // The REAL clipboard carries the FULL text (Electron host page grants
    // navigator.clipboard to its own renderer).
    const clip = await ctx.js<string | null>(`navigator.clipboard.readText().then(t => t).catch(() => null)`)
    ctx.check('UEV-09：剪贴板 = 文件全文', clip === expected, { clipLength: clip?.length, expectedLength: expected.length })
    await ctx.capture('UEV-09-after-copy')
  },
}
