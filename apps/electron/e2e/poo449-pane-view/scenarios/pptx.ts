/**
 * UEV-07 — PPT chrome (U6a+U6b), REAL input where real input is possible:
 *
 * - the thumbnail toggle opens the rail (office-thumb-rail) with 12 items;
 *   a REAL click on thumb #3 flips the header to 「3 / 12」;
 * - the search toggle opens the inline panel; the query rides the bridge's
 *   React-native input setter (sendInputEvent cannot inject CJK — the REAL
 *   typing contract is covered by the ASCII page-input in UEV-05); the
 *   debounced results list slides 3 and 7 (「第 N 页 · k 处」);
 * - clicking the first hit navigates to slide 3 and the highlight overlay
 *   (.polo-pptx-search-hit) appears on the rendered frame;
 * - closing the panel clears the highlights and unmounts the panel.
 *
 * The committed fixture fixtures/deck-budget-12.pptx guarantees 「预算」 on
 * slides 3 and 7.
 *
 * Run: POO449_SCENARIOS=UEV-07 bun apps/electron/e2e/poo449-pane-view/run.mjs
 */
import type { Scenario } from './types'
import {
  FIXTURE_PPTX,
  clickVisibleReal,
  domCount,
  domText,
  openFileTab,
  paneProbe,
  visibleRectOf,
  waitFor,
} from './helpers'

type Ctx = Parameters<Scenario['run']>[0]

export const PPTX_CHROME: Scenario = {
  id: 'UEV-07',
  title: 'PPT：缩略图跳第 3 页（3 / 12）、搜索「预算」第 3/7 页、点命中跳页 + 高亮',
  unit: 'U6',
  status: 'implemented',
  async run(ctx) {
    const path = `${ctx.workspace}/fixtures/${FIXTURE_PPTX}`
    await openFileTab(ctx, path)
    await ctx.until(async () => (await paneProbe(ctx)).contentFile)
    // The office chrome mounts with the viewer. POO-585: the controls now
    // mount through the row-2 outlet portal and the pill's text fills AFTER
    // the deck resolves (placeholder face at mount) — wait the TEXT up, not
    // just the element.
    await waitFor(ctx, '[data-testid="office-page-indicator"]')
    await ctx.until(async () => Boolean(await domText(ctx, '[data-testid="office-page-indicator"]')), 15000)
    const idleIndicator = await domText(ctx, '[data-testid="office-page-indicator"]')
    ctx.check('UEV-07 前置：页码指示器出现', Boolean(idleIndicator), { idleIndicator })

    // ── thumbnails ────────────────────────────────────────────────────────
    // 首跑修正: the office chrome mounts progressively — the page indicator
    // can exist while the header actions are still laying out, so wait for
    // the toggle to be VISIBLE before the real click (a bare waitFor+
    // clickVisibleReal raced its own mount and returned false on the
    // second run).
    await ctx.until(async () => Boolean(await visibleRectOf(ctx, '[data-testid="office-thumbs-toggle"]')), 15000)
    ctx.check('UEV-07 步骤：真实点击缩略图开关', await clickVisibleReal(ctx, '[data-testid="office-thumbs-toggle"]'), null)
    await waitFor(ctx, '[data-testid="office-thumb-rail"]')
    // The rail lazily renders all 12 (the serial queue drains quickly on a
    // synthetic single-slide stub only in unit tests — the REAL deck here
    // renders on demand; wait the count up).
    await ctx.until(async () => (await domCount(ctx, '[data-testid="office-thumb-rail"] [data-testid^="office-thumb-"]')) === 12, 20000)
    ctx.check('UEV-07：缩略图栏列出 12 张', (await domCount(ctx, '[data-testid="office-thumb-rail"] [data-testid^="office-thumb-"]')) === 12, null)
    await ctx.capture('UEV-07-thumb-rail')

    // REAL click on the 3rd thumbnail → the indicator flips to 3 / 12.
    ctx.check('UEV-07 步骤：真实点击第 3 张缩略图', await clickVisibleReal(ctx, '[data-testid="office-thumb-2"]'), null)
    await ctx.until(async () => (await domText(ctx, '[data-testid="office-page-indicator"]'))?.includes('3 / 12') === true, 10000)
    ctx.check('UEV-07：指示器 = 3 / 12', (await domText(ctx, '[data-testid="office-page-indicator"]'))?.includes('3 / 12') === true, { indicator: await domText(ctx, '[data-testid="office-page-indicator"]') })

    // ── search ────────────────────────────────────────────────────────────
    ctx.check('UEV-07 步骤：真实点击搜索开关', await clickVisibleReal(ctx, '[data-testid="office-search-toggle"]'), null)
    await waitFor(ctx, '[data-testid="office-search-panel"]')
    await waitFor(ctx, '[data-testid="office-search-input"]')
    // CJK query via the React-native setter (real typing cannot inject CJK
    // through sendInputEvent's accelerator vocabulary).
    ctx.check('UEV-07 步骤：输入「预算」', await ctx.js<boolean>(`window.__harness.setInputValue('[data-testid="office-search-input"]', '预算')`), null)
    // Debounced 200ms — wait for the grouped rows.
    await ctx.until(async () => (await domCount(ctx, '[data-testid="office-search-results"] [data-testid^="office-search-hit-"]')) === 2, 10000)
    const rowSlides = await ctx.js<string[]>(`Array.from(document.querySelectorAll('[data-testid="office-search-results"] [data-testid^="office-search-hit-"]')).map(el => el.getAttribute('data-slide'))`)
    ctx.check('UEV-07：「预算」命中第 3、7 页（0 基 2、6）', JSON.stringify(rowSlides) === JSON.stringify(['2', '6']), { rowSlides })
    const rowText = await domText(ctx, '[data-testid="office-search-results"]')
    ctx.check('UEV-07：结果行带页码 + 次数（「第 N 页」口径）', Boolean(rowText && rowText.includes('第 3 页') && rowText.includes('第 7 页')), { rowText: rowText?.slice(0, 120) })
    await ctx.capture('UEV-07-search-results')

    // Clicking the first hit navigates AND paints the highlight overlay on
    // the rendered frame.
    ctx.check('UEV-07 步骤：真实点击第一条命中', await clickVisibleReal(ctx, '[data-testid="office-search-results"] [data-testid^="office-search-hit-"]'), null)
    await ctx.until(async () => (await domCount(ctx, '.polo-pptx-search-hit')) > 0, 10000)
    const hits = await domCount(ctx, '.polo-pptx-search-hit')
    ctx.check('UEV-07：跳转后帧上出现高亮覆盖（≥1）', hits >= 1, { hits })
    const hitRect = await visibleRectOf(ctx, '.polo-pptx-search-hit')
    ctx.check('UEV-07：高亮覆盖可见（rect 非零）', Boolean(hitRect && hitRect.width > 0 && hitRect.height > 0), { hitRect })
    await ctx.capture('UEV-07-highlight')

    // Closing clears the highlights and unmounts the panel.
    ctx.check('UEV-07 步骤：真实点击搜索关闭', await clickVisibleReal(ctx, '[data-testid="office-search-close"]'), null)
    // 首跑修正: the close contract is「the panel is GONE and STAYS gone」—
    // poll with a VERIFIED window (each poll's outcome recorded; a rejection
    // or a re-mount shows up in the evidence) instead of a bare waitForGone,
    // whose silent error-swallowing turned the 首跑 failure into an
    // undiagnosable 15s timeout while the panel was provably absent.
    const pollLog: Array<{ i: number; panel: boolean; err: string | null; ms: number }> = []
    let verifiedGone = false
    let sawReturn = false
    for (let i = 0; i < 24; i++) {
      const t0 = Date.now()
      try {
        const present = await ctx.js<boolean>(`Boolean(document.querySelector('[data-testid="office-search-panel"]'))`)
        pollLog.push({ i, panel: present, err: null, ms: Date.now() - t0 })
        if (present) sawReturn = true
        // Gone on two consecutive samples ≥400ms apart = verified unmount.
        if (!present && pollLog.length >= 2 && pollLog[pollLog.length - 2].panel === false) {
          verifiedGone = true
          break
        }
      } catch (err) {
        pollLog.push({ i, panel: false, err: String(err).slice(0, 200), ms: Date.now() - t0 })
      }
      await new Promise(r => setTimeout(r, 400))
    }
    ctx.evidence('UEV-07-close-poll', { verifiedGone, sawReturn, polls: pollLog })
    ctx.check('UEV-07：关闭后搜索面板卸载且不再出现', verifiedGone && !sawReturn, { verifiedGone, sawReturn })
    await ctx.until(async () => (await domCount(ctx, '.polo-pptx-search-hit')) === 0, 8000)
    ctx.check('UEV-07：关闭后高亮清空', (await domCount(ctx, '.polo-pptx-search-hit')) === 0, null)
  },
}
