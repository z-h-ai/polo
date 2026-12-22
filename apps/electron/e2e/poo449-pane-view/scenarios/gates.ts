/**
 * UEV-16 — the render gates stay shut (U5/U6b/U10 bounds), runtime sparse
 * fixtures main.ts truncates at startup (never committed):
 *
 * - too-large-101mb.pdf (>100MB mirror): the 「文件过大」 face; NONE of the
 *   new viewer testids (pdf-viewer / office chrome) ever mount;
 * - too-large-26mib.xlsx (>25MiB library cap): skips the grid pre-read; the
 *   text extraction then answers UNSUPPORTED on this harness (main.ts's
 *   fixture channel only answers text-ish files), so the product lands the
 *   CANNOT-PREVIEW face (复查口径修正 P1-2 ④: the text-version notice never
 *   appears here, and the old `.office-xlsx-grid` selector names an element
 *   the product does not have — an empty assertion);
 * - no console errors across the whole leg.
 *
 * Run: POO449_SCENARIOS=UEV-16 bun apps/electron/e2e/poo449-pane-view/run.mjs
 */
import type { Scenario } from './types'
import {
  domCount,
  domText,
  openFileTab,
  paneProbe,
  waitFor,
} from './helpers'

type Ctx = Parameters<Scenario['run']>[0]

const VIEWER_TESTIDS = [
  '[data-testid="pdf-viewer"]',
  '[data-testid="pdf-page-input"]',
  '[data-testid="office-page-indicator"]',
  '[data-testid="office-thumb-rail"]',
  '[data-testid="office-search-panel"]',
  '[data-testid="viewer-zoom"]',
]

export const RENDER_GATES: Scenario = {
  id: 'UEV-16',
  title: '渲染门：101MB pdf 出 too-large；26MiB xlsx 走 cannot-preview（harness 文本通道不支持 xlsx）；新查看器 testid 不出现；无 console error',
  unit: 'U5',
  status: 'implemented',
  async run(ctx) {
    // ── the 100MB pdf gate ──────────────────────────────────────────────────
    await openFileTab(ctx, `${ctx.workspace}/fixtures/too-large-101mb.pdf`)
    await ctx.until(async () => (await paneProbe(ctx)).contentFile)
    await waitFor(ctx, '[data-testid="browser-area-file-too-large"]')
    ctx.check('UEV-16：101MB pdf → 「文件过大」面', (await domCount(ctx, '[data-testid="browser-area-file-too-large"]')) === 1, { face: await domText(ctx, '[data-testid="browser-area-file-too-large"]') })
    for (const testid of VIEWER_TESTIDS) {
      ctx.check(`UEV-16：超大 pdf 不挂新查看器（${testid} 不存在）`, (await domCount(ctx, testid)) === 0, null)
    }
    await ctx.capture('UEV-16-pdf-gate')

    // ── the 25MiB xlsx gate: pre-read skipped, extraction unsupported here ─
    await openFileTab(ctx, `${ctx.workspace}/fixtures/too-large-26mib.xlsx`)
    await ctx.until(async () => (await paneProbe(ctx)).contentFile)
    // The xlsx over its LIBRARY cap (25 MiB) skips the grid pre-read; the
    // bounded extractor then answers `unsupported` on this harness — the
    // product's terminal face is cannot-preview (with the OS exits), NOT the
    // text version.
    await waitFor(ctx, '[data-testid="browser-area-file-office-cannot-preview"]', 30000)
    ctx.check('UEV-16：26MiB xlsx → cannot-preview 面（harness 文本通道不支持 xlsx）', (await domCount(ctx, '[data-testid="browser-area-file-office-cannot-preview"]')) === 1, { face: await domText(ctx, '[data-testid="browser-area-file-office-cannot-preview"]') })
    ctx.check('UEV-16：文字版说明条不出现（unsupported 走不到文字版）', (await domCount(ctx, '[data-testid="office-text-version-notice"]')) === 0, null)
    // No viewer chrome on the gate face either.
    for (const testid of ['[data-testid="office-page-indicator"]', '[data-testid="office-thumb-rail"]', '[data-testid="office-search-panel"]', '[data-testid="viewer-zoom"]']) {
      ctx.check(`UEV-16：xlsx 门内不挂查看器（${testid} 不存在）`, (await domCount(ctx, testid)) === 0, null)
    }
    await ctx.capture('UEV-16-xlsx-cannot-preview')

    // The gate faces resolve with no production-surface console error.
    const consoleErrors = ctx.guestConsoleErrors()
    ctx.check('UEV-16：无 console error', consoleErrors.length === 0, consoleErrors.slice(0, 5))
  },
}
