/**
 * UEV-05/06 — the paged PDF viewer (PdfPagedViewer, U4+U5), REAL input:
 *
 * UEV-05: 指南-60页.pdf opens in the paged viewer; ‹/› page one at a time
 * (‹ disabled at the first page), typing 40 into pdf-page-input lands on
 * page 40 with exactly one rendered canvas, and the zoom steps are asserted
 * at STEP-EFFECT strength (复查口径修正): − drops the rendered percent
 * strictly below the pre-click value and the canvas rect follows; + climbs
 * strictly back above — fit-width still fills the pane minus the p-4
 * padding. The geometry the isolated tests cannot produce.
 *
 * UEV-06: 指南-带目录.pdf shows the outline toggle → panel lists the 3-level
 * bookmarks (12 entries, make-fixtures.py) → clicking an entry jumps to its
 * page; 指南-60页.pdf has NO toggle.
 *
 * Run: POO449_SCENARIOS=UEV-05 bun apps/electron/e2e/poo449-pane-view/run.mjs
 */
import type { Scenario } from './types'
import {
  FIXTURE_PDF_60P,
  FIXTURE_PDF_TOC,
  clickSelectorReal,
  clickVisibleReal,
  domCount,
  domRect,
  domText,
  openFileTab,
  paneProbe,
  pressChord,
  visibleRectOf,
  waitFor,
} from './helpers'

type Ctx = Parameters<Scenario['run']>[0]

/** The zoom-menu testids ride the ZoomControl default prefix. */
const ZOOM_TOGGLE = '[data-testid="viewer-zoom-menu-toggle"]'
const zoomItem = (name: string) => `[data-testid="viewer-zoom-${name}"]`

async function openPdfTab(ctx: Ctx, fixtureName: string) {
  const path = `${ctx.workspace}/fixtures/${fixtureName}`
  await openFileTab(ctx, path)
  await ctx.until(async () => (await paneProbe(ctx)).contentFile)
  await waitFor(ctx, '[data-testid="pdf-viewer"]')
  return path
}

/** The current page number as the header's controlled input reports it. */
const pageInputValue = (ctx: Ctx) =>
  ctx.js<number | null>(`(() => {
    const el = document.querySelector('[data-testid="pdf-page-input"]')
    return el ? (Number(el.value) || null) : null
  })()`)

/** The ZoomControl middle's rendered percent (null when the menu button is
 * collapsed away on a mini header). */
const zoomPercent = (ctx: Ctx) =>
  ctx.js<number | null>(`(() => {
    const el = document.querySelector('[data-testid="viewer-zoom-menu-toggle"]')
    if (!el) return null
    const m = /(\\d+)\\s*%/.exec(el.textContent ?? '')
    return m ? Number(m[1]) : null
  })()`)

export const PDF_60P: Scenario = {
  id: 'UEV-05',
  title: '60 页 PDF：上一页/下一页、输入页码 40、缩放步进（−/＋ 各自严格生效）与适合宽度（真实键鼠 + rect）',
  unit: 'U5',
  status: 'implemented',
  async run(ctx) {
    await openPdfTab(ctx, FIXTURE_PDF_60P)
    // The header renders the paged chrome.
    await waitFor(ctx, '[data-testid="pdf-page-input"]')
    await waitFor(ctx, '[data-testid="pdf-page-total"]')
    // 复查口径修正（P1-2 ④）: the total span renders the literal "/ 60"
    // prefix — the raw textContent is NOT a bare 60.
    const total = await domText(ctx, '[data-testid="pdf-page-total"]')
    ctx.check('UEV-05 前置：60 页文档装进分页查看器（总页数文本「/ 60」）', total === '/ 60', { total })
    ctx.check('UEV-05 前置：初始页为第 1 页', (await pageInputValue(ctx)) === 1, { page: await pageInputValue(ctx) })

    // ‹ disabled on page 1; › pages forward exactly once.
    const prevDisabledAtStart = await ctx.js<boolean>(`document.querySelector('[data-testid="pdf-prev"]').disabled`)
    ctx.check('UEV-05：第 1 页时 ‹ 禁用', prevDisabledAtStart, null)
    ctx.check('UEV-05 步骤：真实点击 › 下一页', await clickVisibleReal(ctx, '[data-testid="pdf-next"]'), null)
    await ctx.until(async () => (await pageInputValue(ctx)) === 2, 8000)
    ctx.check('UEV-05：› 后当前页 = 2', (await pageInputValue(ctx)) === 2, { page: await pageInputValue(ctx) })
    ctx.check('UEV-05 步骤：真实点击 ‹ 上一页', await clickVisibleReal(ctx, '[data-testid="pdf-prev"]'), null)
    await ctx.until(async () => (await pageInputValue(ctx)) === 1, 8000)
    ctx.check('UEV-05：‹ 后回到第 1 页', (await pageInputValue(ctx)) === 1, { page: await pageInputValue(ctx) })

    // Page input: real click → real digit keys → Enter commits page 40.
    ctx.check('UEV-05 步骤：真实点击页码输入框', await clickVisibleReal(ctx, '[data-testid="pdf-page-input"]'), null)
    await pressChord(ctx, { key: '4' })
    await pressChord(ctx, { key: '0' })
    await pressChord(ctx, { key: 'Enter' })
    await ctx.until(async () => (await pageInputValue(ctx)) === 40, 8000)
    ctx.check('UEV-05：输入 40 + Enter 后当前页 = 40', (await pageInputValue(ctx)) === 40, { page: await pageInputValue(ctx) })
    // Single-page mode: exactly one rendered page canvas at any time.
    const canvases = await domCount(ctx, '[data-testid="pdf-viewer"] canvas')
    ctx.check('UEV-05：单页渲染（恰一个画布）', canvases === 1, { canvases })
    await ctx.capture('UEV-05-page-40')

    // Zoom with REAL rects: −/+ step the manual scale; fit-width fills the
    // pane's inner width minus the p-4 padding (review P2-6's contract).
    const widthAt100 = (await visibleRectOf(ctx, '[data-testid="pdf-viewer"] canvas'))?.width ?? 0
    ctx.check('UEV-05 步骤：真实点击缩放菜单', await clickVisibleReal(ctx, ZOOM_TOGGLE), null)
    ctx.check('UEV-05 步骤：点「适合宽度」', await clickVisibleReal(ctx, zoomItem('fit-width')), null)
    await new Promise(r => setTimeout(r, 400))
    const fitWidthRect = await domRect(ctx, '[data-testid="pdf-viewer"] canvas')
    const paneRect = await domRect(ctx, '[data-right-sidebar-pane="true"]')
    ctx.check(
      'UEV-05：适合宽度下画布宽 = 栏内宽 − 32（p-4 内边距，P2-6）',
      Boolean(fitWidthRect && paneRect && Math.abs(fitWidthRect.width - (paneRect.width - 32)) <= 2),
      { fitWidth: fitWidthRect, paneWidth: paneRect?.width },
    )
    ctx.check('UEV-05 步骤：真实点击缩放 −', await clickVisibleReal(ctx, '[data-testid="viewer-zoom-out"]'), null)
    // 复查口径修正（P1-2 ④）: step EFFECT is the contract — the rendered
    // percent must go strictly BELOW the pre-click value (and the canvas
    // with it), not merely「smaller than the 100% fit width」which a dead
    // button could satisfy by luck of the fit computation.
    const percentBeforeMinus = await zoomPercent(ctx)
    await ctx.until(async () => {
      const p = await zoomPercent(ctx)
      return p !== null && percentBeforeMinus !== null && p < percentBeforeMinus
    }, 8000)
    const percentAfterMinus = await zoomPercent(ctx)
    const widthStepped = (await visibleRectOf(ctx, '[data-testid="pdf-viewer"] canvas'))?.width ?? 0
    ctx.check(
      'UEV-05：− 步进生效（scale 严格小于 − 前，画布同步变小）',
      percentBeforeMinus !== null && percentAfterMinus !== null && percentAfterMinus < percentBeforeMinus && widthStepped < widthAt100,
      { percentBeforeMinus, percentAfterMinus, widthAt100, widthStepped },
    )
    // And the reverse step: + must climb strictly ABOVE the post−− value.
    ctx.check('UEV-05 步骤：真实点击缩放 +', await clickVisibleReal(ctx, '[data-testid="viewer-zoom-in"]'), null)
    await ctx.until(async () => {
      const p = await zoomPercent(ctx)
      return p !== null && percentAfterMinus !== null && p > percentAfterMinus
    }, 8000)
    const percentAfterPlus = await zoomPercent(ctx)
    ctx.check(
      'UEV-05：+ 步进生效（scale 严格大于 − 后）',
      percentAfterMinus !== null && percentAfterPlus !== null && percentAfterPlus > percentAfterMinus,
      { percentAfterMinus, percentAfterPlus },
    )
    await ctx.capture('UEV-05-zoom-stepped')

    ctx.check('UEV-05 收尾：页签仍为文件页签', (await paneProbe(ctx)).contentFile, null)
  },
}

export const PDF_TOC: Scenario = {
  id: 'UEV-06',
  title: 'PDF 目录：带目录.pdf 列出书签并跳页；60 页无目录开关',
  unit: 'U5',
  status: 'implemented',
  async run(ctx) {
    await openPdfTab(ctx, FIXTURE_PDF_TOC)
    await waitFor(ctx, '[data-testid="pdf-toc-toggle"]')
    // The fixture's outline carries 12 entries across 3 levels.
    ctx.check('UEV-06 步骤：真实点击目录开关', await clickVisibleReal(ctx, '[data-testid="pdf-toc-toggle"]'), null)
    await waitFor(ctx, '[data-testid="pdf-toc"]')
    const items = await domCount(ctx, '[data-testid="pdf-toc"] [data-testid^="pdf-toc-item-"]')
    ctx.check('UEV-06：目录列出 12 条书签', items === 12, { items })
    await ctx.capture('UEV-06-toc-open')

    // Clicking an entry jumps: bookmark #8 (「2.2 Reviews」) targets page 7
    // (make-fixtures.py's outline table).
    ctx.check('UEV-06 步骤：真实点击书签条目 8', await clickSelectorReal(ctx, '[data-testid="pdf-toc-item-7"]'), null)
    await ctx.until(async () => (await pageInputValue(ctx)) === 7, 8000)
    ctx.check('UEV-06：点击书签跳到第 7 页', (await pageInputValue(ctx)) === 7, { page: await pageInputValue(ctx) })

    // The no-outline document must NOT offer the toggle.
    await openPdfTab(ctx, FIXTURE_PDF_60P)
    await waitFor(ctx, '[data-testid="pdf-page-input"]')
    const tocToggleOn60p = await domCount(ctx, '[data-testid="pdf-toc-toggle"]')
    ctx.check('UEV-06：60 页文档无目录开关', tocToggleOn60p === 0, { tocToggleOn60p })
  },
}
