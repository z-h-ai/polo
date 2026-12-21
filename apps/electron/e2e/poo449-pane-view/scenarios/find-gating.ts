/**
 * UEV-11 — ⌘F gating (U3), REAL ⌘F through the OS input pipeline (Main's
 * before-input-event interception → the renderer's find routing):
 *
 * - PDF / code (application) tabs: no BrowserFindBar, no find receiver;
 * - PPT tabs: the pptx branch opens the inline search panel and focuses
 *   its input;
 * - web tabs: BrowserFindBar appears (the pre-existing web path).
 *
 * Focus discipline: Main only intercepts ⌘F when the focus sits inside the
 * right-pane root, so every leg starts with a REAL click into the pane.
 *
 * Run: POO449_SCENARIOS=UEV-11 bun apps/electron/e2e/poo449-pane-view/run.mjs
 */
import type { Scenario } from './types'
import {
  SESSION_PROJECT,
  clickVisibleReal,
  domCount,
  openFileTab,
  openWebTab,
  paneProbe,
  pressChord,
  waitFor,
  waitForGone,
} from './helpers'

type Ctx = Parameters<Scenario['run']>[0]

/** REAL focus into the pane, then REAL ⌘F. */
async function realFind(ctx: Ctx, clickTarget: string) {
  ctx.check('UEV-11 步骤：真实点击查看器获得焦点', await clickVisibleReal(ctx, clickTarget), null)
  await new Promise(r => setTimeout(r, 200))
  await pressChord(ctx, { key: 'f', meta: true })
  await new Promise(r => setTimeout(r, 500))
}

export const FIND_GATING: Scenario = {
  id: 'UEV-11',
  title: '⌘F 门控：应用页签不出 FindBar；PPT 页签开搜索面板并聚焦；网页页签出 FindBar',
  unit: 'U3',
  status: 'implemented',
  async run(ctx) {
    // ── application (PDF) tab: no find receiver ────────────────────────────
    await openFileTab(ctx, `${ctx.workspace}/fixtures/指南-60页.pdf`)
    await ctx.until(async () => (await paneProbe(ctx)).contentFile)
    await waitFor(ctx, '[data-testid="pdf-viewer"]')
    await realFind(ctx, '[data-testid="pdf-viewer"]')
    ctx.check('UEV-11：PDF 页签 ⌘F 后无 BrowserFindBar', (await domCount(ctx, '[data-testid="browser-area-find-bar"]')) === 0, null)
    ctx.check('UEV-11：PDF 页签 ⌘F 后无搜索面板', (await domCount(ctx, '[data-testid="office-search-panel"]')) === 0, null)

    // ── PPT tab: the search panel branch ──────────────────────────────────
    await openFileTab(ctx, `${ctx.workspace}/fixtures/预算汇报-12页.pptx`)
    await ctx.until(async () => (await paneProbe(ctx)).contentFile)
    await waitFor(ctx, '[data-testid="office-page-indicator"]')
    await realFind(ctx, '[data-testid="office-preview"]')
    await waitFor(ctx, '[data-testid="office-search-panel"]')
    ctx.check('UEV-11：PPT 页签 ⌘F 打开搜索面板', (await domCount(ctx, '[data-testid="office-search-panel"]')) === 1, null)
    const focusedIsSearch = await ctx.js<boolean>(`document.activeElement === document.querySelector('[data-testid="office-search-input"]')`)
    ctx.check('UEV-11：焦点落在搜索输入框', focusedIsSearch, { activeElement: await ctx.js<string | null>(`document.activeElement?.getAttribute('data-testid') ?? null`) })
    await ctx.capture('UEV-11-pptx-find')
    // Close it again for the next leg.
    await pressChord(ctx, { key: 'Escape' })
    await waitForGone(ctx, '[data-testid="office-search-panel"]')

    // ── web tab: the pre-existing find bar ────────────────────────────────
    await openWebTab(ctx, ctx.fixtureServer.url('/local-html/index.html'), SESSION_PROJECT)
    await ctx.until(async () => (await paneProbe(ctx)).contentWeb)
    // The guest webview owns the focus after activation — the ⌘F routes by
    // the ACTIVE TAB's kind, so the nudge happens regardless of which pane
    // element was clicked; click the tab strip chrome to keep the focus in
    // the pane root without touching the guest.
    await clickVisibleReal(ctx, '[data-testid="browser-area-tab-strip"]')
    await pressChord(ctx, { key: 'f', meta: true })
    await waitFor(ctx, '[data-testid="browser-area-find-bar"]')
    ctx.check('UEV-11：网页页签 ⌘F 出现 BrowserFindBar', (await domCount(ctx, '[data-testid="browser-area-find-bar"]')) === 1, null)
    await ctx.capture('UEV-11-web-find')
  },
}
