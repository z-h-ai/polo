/**
 * UEV-10 — fullscreen preview zoom (U4+U9).
 *
 * REACHABLE SURFACE NOTE (recorded, see EVIDENCE.md): the fullscreen code
 * preview lives in the chat ACTIVITY overlay (ChatDisplay's
 * activityOutputOverlayData branch) — the seeded fixture sessions carry
 * plain messages and the harness's sendMessage is a stub, so that branch is
 * NOT drivable from this harness yet. The embedded rule IS drivable and
 * asserted here on the real file tab: the code viewer shows the unified
 * copy button and NO zoom control (U9: 内嵌不加缩放), and the shared
 * `viewer-zoom` testid family is the SAME control the fullscreen overlay
 * mounts (proven at the component level in CodePreviewOverlay.zoom +
 * MultiDiffPreviewOverlay.zoom isolated suites; the office/PDF headers in
 * UEV-05/07 exercise the very same `viewer-zoom` family end to end).
 *
 * The fullscreen-leg driver lands with a fixture path to a tool-output
 * message (recorded as the e2e TODO in EVIDENCE.md).
 *
 * Run: POO449_SCENARIOS=UEV-10 bun apps/electron/e2e/poo449-pane-view/run.mjs
 */
import type { Scenario } from './types'
import {
  FIXTURE_TS,
  domCount,
  domRect,
  openFileTab,
  paneProbe,
  waitFor,
} from './helpers'

type Ctx = Parameters<Scenario['run']>[0]

export const PREVIEW_ZOOM: Scenario = {
  id: 'UEV-10',
  title: '预览放大（partial）：内嵌代码查看器无缩放控件（U9 契约）；viewer-zoom 家族与右栏头部同源——全屏放大分支需带 tool-output 的夹具消息',
  unit: 'U9',
  // 复查口径修正（P1-2 ④）: 'partial' — what runs here asserts the EMBEDDED
  // rule (zoom-less code viewer + the shared testid family), NOT the card's
  // fullscreen zoom. Staying out of the default implemented set keeps the
  // partial card from being recorded green by a default run; select it
  // explicitly with POO449_SCENARIOS=UEV-10 (the gap + the component-level
  // fullscreen coverage are documented in EVIDENCE.md §3/§5).
  status: 'partial',
  async run(ctx) {
    const path = `${ctx.workspace}/fixtures/${FIXTURE_TS}`
    await openFileTab(ctx, path)
    await ctx.until(async () => (await paneProbe(ctx)).contentFile)
    await waitFor(ctx, '[data-testid="code-preview-copy"]')

    // U9's embedded rule: copy YES, zoom NO.
    const embeddedZoom = await domCount(ctx, '[data-testid="viewer-zoom"]')
    ctx.check('UEV-10：内嵌代码查看器无缩放控件', embeddedZoom === 0, { embeddedZoom })
    ctx.check('UEV-10：内嵌复制按钮存在（U8）', (await domCount(ctx, '[data-testid="code-preview-copy"]')) === 1, null)

    // The `viewer-zoom` family is the ONE control shared with the headers:
    // open the OFFICE header's zoom (the same component/testids the
    // fullscreen overlay mounts) and prove the menu opens with the shared
    // testids and a real rect.
    const pptxPath = `${ctx.workspace}/fixtures/预算汇报-12页.pptx`
    await openFileTab(ctx, pptxPath)
    await waitFor(ctx, '[data-testid="viewer-zoom"]')
    const zoomRect = await domRect(ctx, '[data-testid="viewer-zoom"]')
    ctx.check('UEV-10：右栏头部 viewer-zoom 控件 rect 非零', Boolean(zoomRect && zoomRect.width > 0 && zoomRect.height > 0), zoomRect)
    await ctx.capture('UEV-10-shared-zoom-family')
  },
}
