/**
 * UEV-08/09 — Markdown outline (U7) and code/text copy (U4+U8) on
 * fixtures/outline-notes.md and fixtures/sample-code.ts, REAL input:
 *
 * UEV-08: 大纲笔记.md shows the outline toggle (the document HAS headings);
 * the panel lists the H1/H2/H3 entries in document order with per-level
 * depth; a REAL click on an entry scrolls that heading to the container top
 * (REAL rects: heading top ≈ container top).
 *
 * UEV-09: 示例代码.ts shows the unified copy button (code-preview-copy); a
 * REAL click copies the FULL file text into the REAL clipboard (read back
 * through navigator.clipboard) and surfaces the visible 「已复制」 feedback.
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

    // Click the LAST entry (「park」 H2) — it must scroll to the container
    // top. REAL rect math: heading top lands within a small window of the
    // scroll container's top (scroll-margin-top 8px allowance).
    ctx.check('UEV-08 步骤：真实点击最后一条大纲项', await clickVisibleReal(ctx, '[data-testid^="markdown-outline-item-"]:last-of-type'), null)
    await new Promise(r => setTimeout(r, 900))
    const scroll = await ctx.js<{ containerTop: number; headingTop: number } | null>(`(() => {
      const container = document.querySelector('[data-testid="file-preview-pane"]')
      const headings = Array.from(container?.querySelectorAll('h1, h2, h3, h4, h5, h6') ?? [])
      const target = headings[headings.length - 1]
      if (!container || !target) return null
      return {
        containerTop: Math.round(container.getBoundingClientRect().top),
        headingTop: Math.round(target.getBoundingClientRect().top),
      }
    })()`)
    ctx.check(
      'UEV-08：目标标题滚到容器顶（|Δ| ≤ 24px）',
      Boolean(scroll && Math.abs(scroll.headingTop - scroll.containerTop) <= 24),
      scroll,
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

    // The visible feedback flips on (aria-live region).
    await ctx.until(async () => {
      const copied = await domText(ctx, '[data-testid="overlay-header-copied"]')
      return copied !== null && copied.length > 0
    }, 8000)
    ctx.check('UEV-09：出现「已复制」反馈', ((await domText(ctx, '[data-testid="overlay-header-copied"]')) ?? '').length > 0, null)

    // The REAL clipboard carries the FULL text (Electron host page grants
    // navigator.clipboard to its own renderer).
    const clip = await ctx.js<string | null>(`navigator.clipboard.readText().then(t => t).catch(() => null)`)
    ctx.check('UEV-09：剪贴板 = 文件全文', clip === expected, { clipLength: clip?.length, expectedLength: expected.length })
    await ctx.capture('UEV-09-after-copy')
  },
}
