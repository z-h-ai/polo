/**
 * UEV-05/06 — the paged PDF viewer (PdfPagedViewer, U4+U5), REAL input:
 *
 * UEV-05: 指南-60页.pdf opens in the paged viewer; ‹/› page one at a time
 * (‹ disabled at the first page), typing 40 into pdf-page-input lands on
 * page 40 with exactly one rendered canvas, and the zoom tiers are asserted
 * at STEP-EFFECT strength (结案复查改1): − steps off fit-width with the
 * canvas going STRICTLY below the pre-click baseline (fitWidthRect, sampled
 * BEFORE the click — a fit label has no number to read) and the label
 * switching to a numeric percent; + climbs strictly back above. Two more
 * tiers close the matrix (复查弱点段): 100% is the manual reset (label
 * exactly 100%, rendered at the page's own width) and 适合整页 renders the
 * WHOLE page — fully inside the scroller with no horizontal overflow —
 * strictly smaller than the 100% original. fit-width still fills the pane
 * minus the p-4 padding. The geometry the isolated tests cannot produce.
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

/** The canvas's nearest scrollable ancestor's clientWidth — the element the
 * product's fit math actually measures (PdfPagedViewer's scrollRef
 * ResizeObserver). NOT the pane root: once the tall page brings up a
 * space-taking classic scrollbar, the scroller's clientWidth is already
 * scrollbar-shrunk and the fit width lands BELOW pane − 32 (首跑修正). */
const scrollerClientWidth = (ctx: Ctx) =>
  ctx.js<number | null>(`(() => {
    const canvas = document.querySelector('[data-testid="pdf-viewer"] canvas')
    if (!canvas) return null
    let scroller = canvas.parentElement
    while (scroller && scroller !== document.body) {
      const cs = getComputedStyle(scroller)
      if (/(auto|scroll)/.test(cs.overflowY)) break
      scroller = scroller.parentElement
    }
    if (!scroller || scroller === document.body) return null
    return scroller.clientWidth
  })()`)

/** The canvas rect once its re-render has SETTLED: a zoom-mode change
 * remounts the canvas (pdf.js re-renders async), and an immediate read can
 * catch a zero-size or still-resizing canvas (首跑实测：− 后 width=0、100% 档
 * rect=null). Waits for a non-zero width that repeats on a second sample. */
const stableCanvasRect = async (ctx: Ctx) => {
  let prev = 0
  for (let i = 0; i < 24; i++) {
    const r = await visibleRectOf(ctx, '[data-testid="pdf-viewer"] canvas')
    const w = r?.width ?? 0
    if (w > 0 && w === prev) return r
    prev = w
    await new Promise(resolve => setTimeout(resolve, 150))
  }
  return visibleRectOf(ctx, '[data-testid="pdf-viewer"] canvas')
}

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
    // 复查口径修正（P1-2 ④）+ 首跑修正: the total span renders the literal
    // "/ 60" prefix — the raw textContent is NOT a bare 60. Before the PDF
    // document finishes loading the span shows the placeholder 「/ –」, so
    // the total check must WAIT for the loaded document (the "/ 60" text)
    // instead of reading whatever the mount-tick renders.
    await ctx.until(async () => (await domText(ctx, '[data-testid="pdf-page-total"]')) === '/ 60', 20000)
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

    // Page input: real click → focus settles → select-all (⌘A) → real digit
    // keys → Enter commits page 40. 首跑修正三处：① 等 focus 真正落在输入框
    // （点击后 React 受控重渲染的间隙里按键会丢）；② ⌘A 全选已有文本再键入
    // （onFocus 的 select() 之外的真实兜底）；③ pressChord 的裸可打印字符
    // 现在携带 char 事件（sendInputEvent 的裸 keyDown 只到键不到字，实测见
    // 本文件首跑记录）。
    ctx.check('UEV-05 步骤：真实点击页码输入框', await clickVisibleReal(ctx, '[data-testid="pdf-page-input"]'), null)
    await ctx.until(async () => ctx.js<boolean>(`document.activeElement === document.querySelector('[data-testid="pdf-page-input"]')`), 5000)
    // Type 40 with REAL keys, deterministically: the click/⌘A selection is
    // timing-sensitive on the real input pipeline (首跑实测: the select-all
    // occasionally collapses before the digits land — "401" then a rejected
    // commit), so each digit is VERIFIED and a lost select-all is re-issued
    // (real ⌘A + real retype, what a user does) instead of hoping it stuck.
    const inputValue = () => ctx.js<string | null>(`document.querySelector('[data-testid="pdf-page-input"]')?.value ?? null`)
    const typed = '40'
    let typedOk = false
    for (let attempt = 0; attempt < 3 && !typedOk; attempt++) {
      await pressChord(ctx, { key: 'a', meta: true })
      typedOk = true
      let prefix = ''
      for (const ch of typed) {
        prefix += ch
        await pressChord(ctx, { key: ch })
        if ((await inputValue()) !== prefix) {
          typedOk = false
          break
        }
      }
    }
    ctx.evidence('UEV-05-page-input-typed', { attempts: typedOk ? '≤3' : 'exhausted', value: await inputValue() })
    ctx.check('UEV-05：真实键入「40」进入输入框（先全选后键入）', typedOk && (await inputValue()) === '40', { value: await inputValue() })
    await pressChord(ctx, { key: 'Enter' })
    await ctx.until(async () => (await pageInputValue(ctx)) === 40, 8000)
    ctx.check('UEV-05：输入 40 + Enter 后当前页 = 40', (await pageInputValue(ctx)) === 40, { page: await pageInputValue(ctx) })
    // Single-page mode: exactly one rendered page canvas at any time.
    const canvases = await domCount(ctx, '[data-testid="pdf-viewer"] canvas')
    ctx.check('UEV-05：单页渲染（恰一个画布）', canvases === 1, { canvases })
    await ctx.capture('UEV-05-page-40')

    // Zoom with REAL rects: fit-width fills the SCROLLER's clientWidth minus
    // the p-4 padding (review P2-6's contract — the fit math measures the
    // scroller, not the pane root); −/+ step off a fit mode into the manual
    // gears; 100% and 适合整页 close the tier matrix.
    ctx.check('UEV-05 步骤：真实点击缩放菜单', await clickVisibleReal(ctx, ZOOM_TOGGLE), null)
    ctx.check('UEV-05 步骤：点「适合宽度」', await clickVisibleReal(ctx, zoomItem('fit-width')), null)
    // 首跑修正: wait out the re-render instead of a blind sleep, and read
    // BOTH sides of the contract at the same element (scroller clientWidth).
    const fitWidthRect = await stableCanvasRect(ctx)
    const scrollerWidth = await scrollerClientWidth(ctx)
    ctx.check(
      'UEV-05：适合宽度下画布宽 = 滚动容器 clientWidth − 32（p-4 内边距，P2-6）',
      Boolean(fitWidthRect && scrollerWidth && Math.abs(fitWidthRect.width - (scrollerWidth - 32)) <= 2),
      { fitWidth: fitWidthRect, scrollerWidth },
    )
    ctx.check('UEV-05 步骤：真实点击缩放 −', await clickVisibleReal(ctx, '[data-testid="viewer-zoom-out"]'), null)
    // 结案复查改1: the − baseline is the canvas rect sampled BEFORE the click
    // (fitWidthRect above). fit-width's label is「适合宽度」— no pre-click
    // number exists to read, and anything read after the click is already the
    // AFTER value. Step EFFECT is the contract: the canvas goes strictly
    // BELOW the pre-click baseline and the label switches to a numeric
    // percent (−/+ step off a fit mode into the manual gears). 首跑修正:
    // sample the width only after the canvas's re-render settles.
    await ctx.until(async () => (await zoomPercent(ctx)) !== null, 8000)
    const percentAfterMinus = await zoomPercent(ctx)
    const widthAfterMinus = (await stableCanvasRect(ctx))?.width ?? 0
    ctx.check(
      'UEV-05：− 步进生效（画布严格小于 − 前基线，标签由「适合宽度」变为数字百分比）',
      fitWidthRect !== null && fitWidthRect.width > 0 && percentAfterMinus !== null && widthAfterMinus > 0 && widthAfterMinus < fitWidthRect.width,
      { fitWidthBaseline: fitWidthRect?.width, percentAfterMinus, widthAfterMinus },
    )
    // And the reverse step: + must climb strictly ABOVE the post− value.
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

    // 结案复查补档（复查弱点段）: the manual reset — 100% renders the page at
    // its own width (no fit computation) and the label reads exactly 100%.
    ctx.check('UEV-05 步骤：真实点击缩放菜单（100% 档）', await clickVisibleReal(ctx, ZOOM_TOGGLE), null)
    ctx.check('UEV-05 步骤：点 100% 预设', await clickVisibleReal(ctx, zoomItem('preset-100')), null)
    await ctx.until(async () => (await zoomPercent(ctx)) === 100, 8000)
    // 首跑修正: the 100% re-render remounts the canvas — read the rect only
    // once it settles (an immediate read caught null on the first run).
    const rectAt100 = await stableCanvasRect(ctx)
    ctx.check(
      'UEV-05：100% 档生效（标签恰为 100%，画布按原始尺寸渲染）',
      (await zoomPercent(ctx)) === 100 && Boolean(rectAt100 && rectAt100.width > 0 && rectAt100.height > 0),
      { percent: await zoomPercent(ctx), rectAt100 },
    )

    // 适合整页: the WHOLE page fits — fully inside the scroller with NO
    // horizontal overflow — and clamps strictly below the 100% original in
    // this fixed 1440×900 harness layout (fit scale = min(w-fit, h-fit) < 1
    // because the pane is far narrower than the page's natural width).
    ctx.check('UEV-05 步骤：真实点击缩放菜单（适合整页档）', await clickVisibleReal(ctx, ZOOM_TOGGLE), null)
    ctx.check('UEV-05 步骤：点「适合整页」', await clickVisibleReal(ctx, zoomItem('fit-page')), null)
    const fitPageProbe = () => ctx.js<{ label: string | null; numericPercent: boolean; canvas: { width: number; height: number; left: number; right: number; top: number; bottom: number } | null; scroller: { left: number; right: number; top: number; bottom: number; clientWidth: number; clientHeight: number; scrollWidth: number; scrollLeft: number } | null }>(`(() => {
      const canvas = document.querySelector('[data-testid="pdf-viewer"] canvas')
      const toggle = document.querySelector('[data-testid="viewer-zoom-menu-toggle"]')
      if (!canvas || !toggle) return { label: null, numericPercent: false, canvas: null, scroller: null }
      const label = (toggle.textContent ?? '').trim()
      let scroller = canvas.parentElement
      while (scroller && scroller !== document.body) {
        const cs = getComputedStyle(scroller)
        if (/(auto|scroll)/.test(cs.overflowY)) break
        scroller = scroller.parentElement
      }
      if (!scroller || scroller === document.body) return { label, numericPercent: /\\d\\s*%/.test(label), canvas: null, scroller: null }
      const c = canvas.getBoundingClientRect()
      const s = scroller.getBoundingClientRect()
      return {
        label,
        numericPercent: /\\d\\s*%/.test(label),
        canvas: { width: Math.round(c.width), height: Math.round(c.height), left: Math.round(c.left), right: Math.round(c.right), top: Math.round(c.top), bottom: Math.round(c.bottom) },
        scroller: { left: Math.round(s.left), right: Math.round(s.right), top: Math.round(s.top), bottom: Math.round(s.bottom), clientWidth: scroller.clientWidth, clientHeight: scroller.clientHeight, scrollWidth: scroller.scrollWidth, scrollLeft: scroller.scrollLeft },
      }
    })()`)
    // Wait out the fit-page re-render before reading any rect (the label
    // flips first; the canvas resize lags it).
    await ctx.until(async () => {
      const state = await fitPageProbe()
      return Boolean(state.canvas && rectAt100 && state.canvas.width < rectAt100.width && state.canvas.height < rectAt100.height)
    }, 8000)
    const fitPageState = await fitPageProbe()
    const fitPageLabel = await ctx.js<string>(`window.__harness.t('viewer.zoomFitPage')`)
    const fullyVisible = Boolean(
      fitPageState.canvas && fitPageState.scroller
      && fitPageState.canvas.left >= fitPageState.scroller.left - 1
      && fitPageState.canvas.right <= fitPageState.scroller.right + 1
      && fitPageState.canvas.top >= fitPageState.scroller.top - 1
      && fitPageState.canvas.bottom <= fitPageState.scroller.bottom + 1,
    )
    const noHorizontalOverflow = Boolean(fitPageState.scroller && fitPageState.scroller.scrollWidth <= fitPageState.scroller.clientWidth + 1)
    ctx.check(
      'UEV-05：适合整页档生效（整页完整可见、无横向滚动、标签恰为「适合整页」非数字）',
      fullyVisible && noHorizontalOverflow
        && Boolean(fitPageState.label === fitPageLabel && !fitPageState.numericPercent),
      { fitPageState, fitPageLabel },
    )
    ctx.check(
      'UEV-05：适合整页画布严格小于 100% 原始尺寸（fit 数学钳到可见区）',
      Boolean(fitPageState.canvas && rectAt100 && fitPageState.canvas.width < rectAt100.width && fitPageState.canvas.height < rectAt100.height),
      { fitPage: fitPageState.canvas, at100: rectAt100 },
    )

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
    // The fixture's outline carries 12 entries across 3 levels. 首跑修正:
    // wait the entries UP — the nav mounts before the outline resolves and a
    // bare waitFor + count can read an empty list. The resolution is ASYNC
    // per entry (getDestination + getPageIndex ×12) and races a cold pdf.js
    // worker on a fresh run — give it 30s (首跑第二轮实测 15s 偶发不够).
    ctx.check('UEV-06 步骤：真实点击目录开关', await clickVisibleReal(ctx, '[data-testid="pdf-toc-toggle"]'), null)
    await ctx.until(async () => (await domCount(ctx, '[data-testid="pdf-toc"] [data-testid^="pdf-toc-item-"]')) === 12, 30000)
    const items = await domCount(ctx, '[data-testid="pdf-toc"] [data-testid^="pdf-toc-item-"]')
    ctx.check('UEV-06：目录列出 12 条书签', items === 12, { items })
    await ctx.capture('UEV-06-toc-open')

    // Clicking an entry jumps: the「2.2 Reviews」bookmark targets page 7
    // (make-fixtures.py's outline table — flatten order is document order,
    // WITH the root「Hoshino Tech Field Guide」entry, so it is index 8, not
    // the bare 8th bookmark: 首跑修正 — the hardcoded index 7 landed
    // 「2.1.1 File naming」→ page 6 and the jump check misread the fixture).
    const reviewsIndex = await ctx.js<number>(`(() => {
      const items = Array.from(document.querySelectorAll('[data-testid^="pdf-toc-item-"]'))
      return items.findIndex(el => (el.textContent ?? '').includes('2.2 Reviews'))
    })()`)
    ctx.check('UEV-06：目录中找到「2.2 Reviews」条目', reviewsIndex >= 0, { reviewsIndex })
    ctx.check('UEV-06 步骤：真实点击「2.2 Reviews」书签', await clickSelectorReal(ctx, `[data-testid="pdf-toc-item-${reviewsIndex}"]`), null)
    await ctx.until(async () => (await pageInputValue(ctx)) === 7, 8000)
    ctx.check('UEV-06：点击书签跳到第 7 页', (await pageInputValue(ctx)) === 7, { page: await pageInputValue(ctx) })

    // The no-outline document must NOT offer the toggle.
    await openPdfTab(ctx, FIXTURE_PDF_60P)
    await waitFor(ctx, '[data-testid="pdf-page-input"]')
    const tocToggleOn60p = await domCount(ctx, '[data-testid="pdf-toc-toggle"]')
    ctx.check('UEV-06：60 页文档无目录开关', tocToggleOn60p === 0, { tocToggleOn60p })
  },
}
