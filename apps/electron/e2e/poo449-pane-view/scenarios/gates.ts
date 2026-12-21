/**
 * UEV-16 — the render gates stay shut (U5/U6b/U10 bounds), runtime sparse
 * fixtures main.ts truncates at startup (never committed):
 *
 * - too-large-101mb.pdf (>100MB mirror): the 「文件过大」 face; NONE of the
 *   new viewer testids (pdf-viewer / office chrome) ever mount;
 * - too-large-26mib.xlsx (>25MiB library cap): the TEXT version face (the
 *   bounded extractor), not the grid;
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
  title: '渲染门：101MB pdf 出 too-large；26MiB xlsx 走文字版；新查看器 testid 不出现；无 console error',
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

    // ── the 25MiB xlsx pre-check takes the text version ────────────────────
    await openFileTab(ctx, `${ctx.workspace}/fixtures/too-large-26mib.xlsx`)
    await ctx.until(async () => (await paneProbe(ctx)).contentFile)
    // The xlsx over its LIBRARY cap (25 MiB) skips the grid and reads the
    // text version through the bounded extractor.
    await waitFor(ctx, '[data-testid="browser-area-file-office-text-loading"]')
    await waitFor(ctx, '[data-testid="office-text-version-notice"]')
    ctx.check('UEV-16：26MiB xlsx → 文字版（说明条出现）', (await domCount(ctx, '[data-testid="office-text-version-notice"]')) === 1, null)
    ctx.check('UEV-16：xlsx 不挂网格查看器', (await domCount(ctx, '[data-testid="xlsx-viewer-stub"], .office-xlsx-grid')) === 0, null)
    await ctx.capture('UEV-16-xlsx-text')

    // The extraction is bounded — its face resolves (notice) with no error.
    const consoleErrors = ctx.guestConsoleErrors()
    ctx.check('UEV-16：无 console error', consoleErrors.length === 0, consoleErrors.slice(0, 5))
  },
}
