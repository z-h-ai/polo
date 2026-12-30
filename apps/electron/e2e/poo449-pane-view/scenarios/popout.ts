/**
 * UEV-13 — the standalone window carrier (U3/U5/U6b/U8 interplay):
 * popOut with the file tabs open, then drive the viewers INSIDE the carrier
 * page (poo368's carrier discipline: no __harness bridge there —
 * trusted DOM clicks through executeJavaScript, REAL ⌘F through the
 * carrier webContents' input pipeline):
 *
 * - PDF: › pages (pdf-page-input flips), zoom −/+ steps the canvas rect;
 * - PPT: real ⌘F in the carrier opens the search panel (U3's routing runs
 *   in the carrier's own React root);
 * - code: copy rides the carrier's clipboard (full text).
 *
 * Run: POO449_SCENARIOS=UEV-13 bun apps/electron/e2e/poo449-pane-view/run.mjs
 */
import { readFileSync } from 'node:fs'
import type { Scenario } from './types'
import {
  FIXTURE_PDF_60P,
  FIXTURE_PPTX,
  FIXTURE_TS,
  carrierClick,
  carrierEval,
  clickVisibleReal,
  openFileTab,
  paneProbe,
  popOut,
  popoutWindows,
  carrierProbe,
  waitFor,
} from './helpers'

type Ctx = Parameters<Scenario['run']>[0]

/** Activate a tab INSIDE the carrier by its title. */
const carrierActivateTab = async (ctx: Ctx, title: string): Promise<boolean> =>
  (await carrierEval<boolean>(ctx, `(() => {
    const tab = Array.from(document.querySelectorAll('[role="tab"][data-tab-id]'))
      .find(el => (el.textContent ?? '').trim() === ${JSON.stringify(title)})
    if (!tab) return false
    tab.click()
    return true
  })()`)) === true

const carrierCount = async (ctx: Ctx, selector: string): Promise<number> =>
  (await carrierEval<number>(ctx, `document.querySelectorAll(${JSON.stringify(selector)}).length`)) ?? 0

const carrierInputValue = async (ctx: Ctx, selector: string): Promise<number | null> =>
  (await carrierEval<number | null>(ctx, `(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    return el ? (Number(el.value) || null) : null
  })()`))

export const POPOUT_CARRIER: Scenario = {
  id: 'UEV-13',
  title: '独立窗口：carrier 内 PDF 翻页/缩放、PPT ⌘F 搜索、代码复制',
  unit: 'U13',
  status: 'implemented',
  async run(ctx) {
    const pdfPath = `${ctx.workspace}/fixtures/${FIXTURE_PDF_60P}`
    const pptxPath = `${ctx.workspace}/fixtures/${FIXTURE_PPTX}`
    const codePath = `${ctx.workspace}/fixtures/${FIXTURE_TS}`
    await openFileTab(ctx, pdfPath)
    await openFileTab(ctx, pptxPath)
    await openFileTab(ctx, codePath)
    await ctx.until(async () => (await paneProbe(ctx)).contentFile)
    // POO-585: the code viewer's copy button teleported into the ⋯ menu
    // (the header is suppressed in the tabbed host) — the viewer's own mount
    // signal is its zoom wrapper, not the (menu-resident) copy testid.
    await waitFor(ctx, '[data-testid="overlay-zoom-wrapper"]')

    // Pop out; the carrier mirrors the tab set.
    await popOut(ctx)
    await ctx.until(async () => (await carrierProbe(ctx)).row1Buttons.length >= 2, 20000)
    ctx.check('UEV-13 前置：独立窗口已弹出', (await carrierProbe(ctx)).closed === false, null)
    await ctx.capture('UEV-13-carrier-open')

    // ── PDF paging + zoom inside the carrier ──────────────────────────────
    ctx.check('UEV-13 步骤：carrier 内切到 PDF 页签', await carrierActivateTab(ctx, FIXTURE_PDF_60P), null)
    await ctx.until(async () => (await carrierCount(ctx, '[data-testid="pdf-viewer"]')) === 1, 15000)
    ctx.check('UEV-13 步骤：carrier 内点击 ›', await carrierClick(ctx, '[data-testid="pdf-next"]'), null)
    await ctx.until(async () => (await carrierInputValue(ctx, '[data-testid="pdf-page-input"]')) === 2, 8000)
    ctx.check('UEV-13：carrier 内翻页生效（页码 = 2）', (await carrierInputValue(ctx, '[data-testid="pdf-page-input"]')) === 2, null)

    // The zoom baseline must be the SETTLED fit-width canvas — a fresh carrier
    // tab switch can still be mid-render (首跑修正, UEV-05's stableCanvasRect
    // discipline): wait for a non-zero width that repeats on a second sample.
    const carrierCanvasWidth = async (): Promise<number> =>
      (await carrierEval<{ width: number } | null>(ctx, `(() => {
      const el = document.querySelector('[data-testid="pdf-viewer"] canvas')
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { width: Math.round(r.width) }
    })()`))?.width ?? 0
    await ctx.until(async () => {
      const a = await carrierCanvasWidth()
      if (a <= 0) return false
      await new Promise(r => setTimeout(r, 200))
      return (await carrierCanvasWidth()) === a
    }, 15000)
    const canvasWidthBefore = await carrierCanvasWidth()
    ctx.check('UEV-13 步骤：carrier 内点击缩放 −', await carrierClick(ctx, '[data-testid="viewer-zoom-out"]'), null)
    await ctx.until(async () => {
      const w = await carrierCanvasWidth()
      return w > 0 && w < canvasWidthBefore
    }, 8000)
    const canvasWidthAfter = await carrierCanvasWidth()
    ctx.check('UEV-13：carrier 内缩放 − 生效（画布变小）', canvasWidthAfter > 0 && canvasWidthAfter < canvasWidthBefore, { canvasWidthBefore, canvasWidthAfter })

    // ── PPT ⌘F inside the carrier (REAL input to the carrier webContents) ─
    ctx.check('UEV-13 步骤：carrier 内切到 PPT 页签', await carrierActivateTab(ctx, FIXTURE_PPTX), null)
    await ctx.until(async () => (await carrierCount(ctx, '[data-testid="office-page-indicator"]')) === 1, 15000)
    const carrierWc = popoutWindows(ctx)[0]?.webContents
    if (!carrierWc) throw new Error('carrier vanished before the ⌘F leg')
    carrierWc.sendInputEvent({ type: 'keyDown', keyCode: 'f', modifiers: ['meta'] } as unknown as Electron.KeyboardInputEvent)
    carrierWc.sendInputEvent({ type: 'keyUp', keyCode: 'f', modifiers: ['meta'] } as unknown as Electron.KeyboardInputEvent)
    await ctx.until(async () => (await carrierCount(ctx, '[data-testid="office-search-panel"]')) === 1, 10000)
    ctx.check('UEV-13：carrier 内 ⌘F 打开 PPT 搜索面板', (await carrierCount(ctx, '[data-testid="office-search-panel"]')) === 1, null)

    // ── code copy inside the carrier ──────────────────────────────────────
    // POO-585: the copy rides the ⋯ menu's published 「全部复制」 item (it
    // keeps the code-preview-copy testid but only exists while the menu is
    // open) — open the carrier's ⋯ first, then click the item.
    ctx.check('UEV-13 步骤：carrier 内切到代码页签', await carrierActivateTab(ctx, FIXTURE_TS), null)
    await ctx.until(async () => (await carrierCount(ctx, '[data-testid="browser-area-file-menu"]')) === 1, 15000)
    ctx.check('UEV-13 步骤：carrier 内点击 ⋯ 菜单', await carrierClick(ctx, '[data-testid="browser-area-file-menu"]'), null)
    await ctx.until(async () => (await carrierCount(ctx, '[data-testid="code-preview-copy"]')) === 1, 15000)
    ctx.check('UEV-13 步骤：carrier 内点击「全部复制」', await carrierClick(ctx, '[data-testid="code-preview-copy"]'), null)
    const expected = readFileSync(codePath, 'utf8')
    await ctx.until(async () =>
      (await carrierEval<string | null>(ctx, `navigator.clipboard.readText().then(t => t).catch(() => null)`)) === expected, 8000)
    const carrierClip = await carrierEval<string | null>(ctx, `navigator.clipboard.readText().then(t => t).catch(() => null)`)
    ctx.check('UEV-13：carrier 剪贴板 = 文件全文', carrierClip === expected, { clipLength: carrierClip?.length })

    await ctx.capture('UEV-13-carrier-driven')
    // Return to the sidebar (the carrier closes; the pane re-embeds).
    ctx.check('UEV-13 收尾：点「放回主窗口」', await carrierClick(ctx, '[data-testid="browser-area-return-to-sidebar"]'), null)
    await ctx.until(async () => (await carrierProbe(ctx)).closed, 10000)
    ctx.check('UEV-13 收尾：独立窗口已收回', (await carrierProbe(ctx)).closed, null)
  },
}
